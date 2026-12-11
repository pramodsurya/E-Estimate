// Validates Typst rendering of item documents and their print settings.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const ts = require('typescript')
const { NodeCompiler } = require('@myriaddreamin/typst-ts-node-compiler')

// Vite query imports in Node's standalone regression runner. Every branch
// resolves relative to the IMPORTING file
// (`path.dirname(parent.filename)`): `?raw` returns file text; `?inline`
// assets return a data URI; `?url` assets return the absolute file path;
// `.png?` returns a 1px placeholder.
const rawModule = require('node:module')
const originalLoad = rawModule._load
rawModule._load = function (request, parent, isMain) {
  if (request.endsWith('?raw')) return fs.readFileSync(path.resolve(path.dirname(parent.filename), request.slice(0, -4)), 'utf8')
  if (request.endsWith('?inline')) {
    const file = path.resolve(path.dirname(parent.filename), request.slice(0, -7))
    const ext = path.extname(file).toLowerCase()
    const mime = ext === '.png' ? 'image/png' : ext === '.svg' ? 'image/svg+xml' : 'application/octet-stream'
    return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`
  }
  if (request.endsWith('?url')) return path.resolve(path.dirname(parent.filename), request.slice(0, -4))
  if (request.includes('.png?')) return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  return originalLoad.call(this, request, parent, isMain)
}

const root = path.resolve(__dirname, '..')

require.extensions['.ts'] = function (module, filename) {
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022
    },
    fileName: filename
  })
  module._compile(outputText, filename)
}

function loadTsModule(filePath, mocks) {
  const loaded = new Module(filePath, module)
  loaded.filename = filePath
  loaded.paths = Module._nodeModulePaths(path.dirname(filePath))
  const localRequire = Module.createRequire(filePath)
  loaded.require = (request) =>
    request in mocks ? mocks[request] : localRequire(request)
  const { outputText } = ts.transpileModule(fs.readFileSync(filePath, 'utf8'), {
    compilerOptions: { esModuleInterop: true, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    fileName: filePath
  })
  loaded._compile(outputText, filePath)
  return loaded.exports
}

const api = loadTsModule(path.join(root, 'src/renderer/src/lib/typist-output/itemTypst.ts'), {
  '../../components/nodeVisual': { nodeDisplayName: (node) => node.name || node.itemCode || 'Item' },
  '../finalNumber': {
    readFinalValueFromSnapshot: (node) => node.finalCell ?? node.computedQuantity ?? 10.5,
    getItemRate: () => 185.5
  },
  '../nodeSettings': {
    resolveNodeSettings: () => ({ pageSize: 'A4', orientation: 'portrait', margins: { top: 20, right: 15, bottom: 20, left: 25 } })
  },
  '../signatureFooter': {
    resolveSignatureFooter: (project) => project.signatureFooter
  },
  '../projectItems': {
    rateAnalysisOverrideForNode: () => null
  },
  '../dashboardSync': {
    dashboardContextMatches: () => false,
    dashboardItemIsSynced: () => false
  }
})
const documentTypstApi = require(path.join(root, 'src/renderer/src/lib/typist-output/documentTypst.ts'))

const project = {
  id: 'proj-1',
  meta: { name: 'Tank Restoration Project' },
  root: { name: 'Root' },
  signatureFooter: {
    enabled: true,
    rows: [{ designation: 'Assistant Engineer', office: 'Sub-Division 1' }]
  }
}

// SOR headings use the book's printable wording without the catalogue key,
// including when a previously saved template still references EE.code.
const sorItem = {
  itemEditorType: 'document', id: 'sor-item', itemSource: 'SOR', itemCode: 'SOR-P01-T01-R0090',
  name: 'Old catalogue name', itemDescription: 'Old catalogue description',
  sorCatalogue: { annual: { item_code: '96', to_be_printed: { description: 'Benching old embankment slopes 0.45 X 0.45 M' } } }
}
const sorData = api.buildItemSheetRenderData(project, sorItem)
assert.equal(sorData.code, '', 'SOR codes are not prefixed to measurement headings')
assert.equal(sorData.item, sorItem.sorCatalogue.annual.to_be_printed.description)
assert.equal(sorData.description, sorData.item, 'published heading is not repeated as a subtitle')
assert.equal(sorData.descriptionRuns.map(run => run.text).join(''), sorData.item)
assert.equal(sorItem.itemCode, 'SOR-P01-T01-R0090', 'lookup identity is preserved')
const sorCompiler = NodeCompiler.create({ workspace: root })
try {
  const sorSvg = sorCompiler.svg({
    mainFileContent: api.resolvedItemSheetTypstSource(project, sorItem),
    inputs: api.itemSheetCompileInputs(project, sorItem)
  })
  const sorText = sorSvg.replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/g, ' ')
  assert(sorText.includes('Benching old embankment slopes'), 'published wording reaches the PDF renderer')
  assert(!sorText.includes('SOR-P01-T01-R0090'), 'internal SOR key is absent from the printed sheet')
  assert(!sorText.includes('Old catalogue'), 'old catalogue wording is absent')
} finally { sorCompiler.resetShadow() }
console.log('SOR printed heading: published wording, no catalogue code, lookup identity preserved')

// 4. Test bidirectional parsing: does Document Setup know what changes were made in Typst code?
const docSettingsApi = loadTsModule(path.join(root, 'src/renderer/src/lib/typist-output/documentSettings.ts'), {})
const modifiedCode = `
// E-Estimate document settings: begin
#set page(
  paper: "a3",
  flipped: true,
  margin: (top: 12mm, right: 14mm, bottom: 12mm, left: 18mm)
)
#set text(font: ("Times New Roman", "Liberation Serif"), size: 11pt)
// E-Estimate document settings: end
`
const parsed = docSettingsApi.parseDocumentSettingsFromTypst(modifiedCode)
assert.equal(parsed.pageSize, 'A3', 'parses A3 paper size from code')
assert.equal(parsed.orientation, 'landscape', 'parses landscape orientation from flipped: true')
assert.equal(parsed.margins.top, 12, 'parses top margin from code')
assert.equal(parsed.margins.right, 14, 'parses right margin from code')
assert.equal(parsed.margins.left, 18, 'parses left margin from code')
assert.equal(parsed.fontSizePt, 11, 'parses font size from code')
assert.equal(parsed.fontFamily, 'times', 'parses times font family from code')
console.log('Bidirectional Document Setup parser: all assertions passed')

// 5. Test Univer Document item with itemdoc.typ
const docItem = {
  id: 'doc-item-1',
  name: 'Technical Specification & General Notes',
  itemCode: 'SPEC-01',
  itemDescription: 'Comprehensive technical specification and execution notes.',
  itemUnit: 'LS',
  unit: 'LS',
  itemEditorType: 'document',
  documentData: {
    id: 'doc_1',
    documentStyle: { textStyle: { ff: 'Arial', fs: 11 }, defaultTabStop: 48 },
    body: {
      dataStream: '1. SCOPE OF WORK\rThe contractor shall execute all excavation as per standard drawings.\r\b\r2. QUALITY CONTROL\rAll materials must conform to IS 456-2000.\r',
      textRuns: [
        { st: 0, ed: 16, ts: { bl: 1, fs: 12 } },
        { st: 17, ed: 87, ts: { it: 1 } },
        { st: 92, ed: 110, ts: { bl: 1, ul: { s: 1 } } }
      ],
      paragraphs: [
        { startIndex: 16, paragraphStyle: { spaceBelow: { v: 8 }, shading: { backgroundColor: { rgb: '#fffbe6' } } } },
        { startIndex: 87, paragraphStyle: { spaceBelow: { v: 12 } } },
        { startIndex: 89, paragraphStyle: { spaceBelow: { v: 6 } } },
        { startIndex: 110, paragraphStyle: { spaceBelow: { v: 6 } } },
        { startIndex: 154, paragraphStyle: { spaceBelow: { v: 10 } } }
      ],
      customBlocks: [
        { startIndex: 88, blockId: 'doc_img_1' }
      ]
    },
    drawings: {
      doc_img_1: {
        source: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        title: 'Execution Detail',
        docTransform: {
          size: { width: 120, height: 80 }
        }
      }
    }
  }
}

assert.equal(api.itemSheetScopeKey(docItem), 'item-doc-doc-item-1', 'isolated document scope key')
const docTemplate = api.itemSheetTypstTemplate(project, docItem)
assert(docTemplate.includes('render-univer-doc'), 'uses itemdoc.typ with render-univer-doc')

const docSource = api.resolvedItemSheetTypstSource(project, docItem)
assert(docSource.includes('render-univer-doc'), 'resolved source includes render-univer-doc')
assert(docSource.includes('// E-Estimate document settings: begin'), 'has document settings block')

const docShadowFiles = api.itemSheetShadowFiles(docItem)
assert(Object.keys(docShadowFiles).some(k => k.includes('doc_img_1')), 'extracts document drawings into shadow files')

const docInputs = api.itemSheetCompileInputs(project, docItem)
const docCompiler = NodeCompiler.create({ workspace: root })

for (const [vpath, b64] of Object.entries(docShadowFiles)) {
  const clean = b64.replace(/^data:[^;]+;base64,/, '')
  docCompiler.mapShadow(path.resolve(root, vpath), Buffer.from(clean, 'base64'))
}

let docSvg
let docPdf
try {
  docSvg = docCompiler.svg({ mainFileContent: docSource, inputs: docInputs })
  assert(docSvg.length > 0, 'Document SVG rendered')
  const docText = docSvg.replace(/<[^>]*>/g, '').replace(/&[a-z]+;/g, ' ')
  assert(docText.includes('Technical Specification'), 'item title in SVG')
  assert(docText.includes('SCOPE OF WORK'), 'paragraph 1 heading in SVG')
  assert(docText.includes('The contractor shall execute'), 'paragraph 1 body in SVG')
  assert(docText.includes('QUALITY CONTROL'), 'paragraph 2 heading in SVG')

  docPdf = docCompiler.pdf({ mainFileContent: docSource, inputs: docInputs })
  assert(docPdf.length > 4000, 'Document PDF rendered')
} finally {
  docCompiler.resetShadow()
}

console.log(`Document Item Typst (itemdoc.typ + rich runs + drawings): all assertions passed (${docPdf.length} bytes PDF compiled)`)

// 5b. Univer paragraph geometry and list numbering must survive conversion.
const fidelityDoc = documentTypstApi.parseDocumentToTypstData({
  id: 'spacing-list-doc',
  documentStyle: { textStyle: { ff: 'Arial', fs: 11 } },
  lists: {
    decimal: {
      listType: 'decimal',
      nestingLevel: [{
        bulletAlignment: 1,
        glyphFormat: '%1.',
        glyphType: 2,
        startNumber: 1,
        paragraphProperties: { indentStart: { v: 36 }, hanging: { v: 18 } }
      }]
    }
  },
  body: {
    dataStream: 'First\rSecond\r',
    textRuns: [{ st: 0, ed: 5, ts: { bg: { rgb: '#fff2a8' }, va: 3, sa: 1 } }],
    paragraphs: [
      { startIndex: 5, bullet: { listType: 'decimal', listId: 'list-1', nestingLevel: 0 }, paragraphStyle: { lineSpacing: 1.25 } },
      { startIndex: 12, bullet: { listType: 'decimal', listId: 'list-1', nestingLevel: 0 }, paragraphStyle: { spaceBelow: { v: 8 } } }
    ]
  }
})
assert.equal(fidelityDoc.paragraphs[0].listMarker, '1.', 'preserves first numbered-list marker')
assert.equal(fidelityDoc.paragraphs[1].listMarker, '2.', 'increments numbered-list marker')
assert.equal(fidelityDoc.paragraphs[0].indentStartPt, 27, 'preserves Univer paragraph indentation')
assert.equal(fidelityDoc.paragraphs[0].hangingPt, 13.5, 'preserves Univer hanging indentation')
assert.equal(fidelityDoc.paragraphs[0].lineSpacing, 1.25, 'preserves Univer line spacing')
assert.equal(fidelityDoc.paragraphs[1].spaceBelowPt, 6, 'preserves exact paragraph spacing')
assert.equal(fidelityDoc.paragraphs[0].runs[0].fontFamily, 'Arial', 'inherits document font family')
assert.equal(fidelityDoc.paragraphs[0].runs[0].sizePt, 11, 'inherits document font size')
assert.equal(fidelityDoc.paragraphs[0].runs[0].backgroundHex, '#fff2a8', 'preserves text highlight')
assert.equal(fidelityDoc.paragraphs[0].runs[0].baseline, 'superscript', 'preserves baseline offset')
console.log('Document paragraph spacing, indentation, and list numbering: all assertions passed')

// 5c. Univer's saved documents only carry custom lists, but bullets/numbered
// paragraphs are tagged with built-in preset IDs (BULLET_LIST, ORDER_LIST,
// ORDER_LIST_QUICK_*, CHECK_LIST, …). The converter must fall back to the
// @univerjs/core PRESET_LIST_TYPE map so those markers are rendered.
// In Univer, `paragraph.startIndex` is the position of the `\r` that closes
// the paragraph (i.e. `dataStream.length` for the last one).
const presetBulletDoc = documentTypstApi.parseDocumentToTypstData({
  id: 'preset-bullet-doc',
  documentStyle: { textStyle: { ff: 'Arial', fs: 11 } },
  // NOTE: no `lists` field — the document references a built-in preset
  body: {
    dataStream: 'Earthwork\rConcrete\rSteelwork\r',
    paragraphs: [
      { startIndex: 9,  bullet: { listType: 'BULLET_LIST', listId: 'BULLET_LIST', nestingLevel: 0 } },
      { startIndex: 18, bullet: { listType: 'BULLET_LIST', listId: 'BULLET_LIST', nestingLevel: 0 } },
      { startIndex: 28, bullet: { listType: 'BULLET_LIST', listId: 'BULLET_LIST', nestingLevel: 0 } }
    ]
  }
})
assert.equal(presetBulletDoc.paragraphs[0].listMarker, '●', 'preset BULLET_LIST resolves to its first-level glyph (●)')
assert.equal(presetBulletDoc.paragraphs[1].listMarker, '●', 'preset BULLET_LIST glyph repeats for each item')
assert.equal(presetBulletDoc.paragraphs[2].listMarker, '●', 'preset BULLET_LIST glyph on third item')

const presetOrderDoc = documentTypstApi.parseDocumentToTypstData({
  id: 'preset-order-doc',
  documentStyle: { textStyle: { ff: 'Arial', fs: 11 } },
  body: {
    dataStream: 'General\rEarthwork\rMaterials\r',
    paragraphs: [
      { startIndex: 7,  bullet: { listType: 'ORDER_LIST', listId: 'ORDER_LIST', nestingLevel: 0 } },
      { startIndex: 17, bullet: { listType: 'ORDER_LIST', listId: 'ORDER_LIST', nestingLevel: 0 } },
      { startIndex: 27, bullet: { listType: 'ORDER_LIST', listId: 'ORDER_LIST', nestingLevel: 0 } }
    ]
  }
})
assert.equal(presetOrderDoc.paragraphs[0].listMarker, '1.', 'preset ORDER_LIST starts with 1.')
assert.equal(presetOrderDoc.paragraphs[1].listMarker, '2.', 'preset ORDER_LIST increments to 2.')
assert.equal(presetOrderDoc.paragraphs[2].listMarker, '3.', 'preset ORDER_LIST increments to 3.')

const presetOrderLowerLetterDoc = documentTypstApi.parseDocumentToTypstData({
  id: 'preset-order-lower-letter-doc',
  documentStyle: { textStyle: { ff: 'Arial', fs: 11 } },
  body: {
    dataStream: 'Excavation\rFilling\rCompaction\r',
    paragraphs: [
      { startIndex: 10, bullet: { listType: 'ORDER_LIST_QUICK_3', listId: 'ORDER_LIST_QUICK_3', nestingLevel: 0 } },
      { startIndex: 18, bullet: { listType: 'ORDER_LIST_QUICK_3', listId: 'ORDER_LIST_QUICK_3', nestingLevel: 0 } },
      { startIndex: 29, bullet: { listType: 'ORDER_LIST_QUICK_3', listId: 'ORDER_LIST_QUICK_3', nestingLevel: 0 } }
    ]
  }
})
assert.equal(presetOrderLowerLetterDoc.paragraphs[0].listMarker, 'a.', 'ORDER_LIST_QUICK_3 (a.) starts with a.')
assert.equal(presetOrderLowerLetterDoc.paragraphs[1].listMarker, 'b.', 'ORDER_LIST_QUICK_3 (a.) increments to b.')
assert.equal(presetOrderLowerLetterDoc.paragraphs[2].listMarker, 'c.', 'ORDER_LIST_QUICK_3 (a.) increments to c.')

const presetOrderRomanDoc = documentTypstApi.parseDocumentToTypstData({
  id: 'preset-order-roman-doc',
  documentStyle: { textStyle: { ff: 'Arial', fs: 11 } },
  body: {
    dataStream: 'Step 1\rStep 2\rStep 3\r',
    paragraphs: [
      { startIndex: 6,  bullet: { listType: 'ORDER_LIST_QUICK_4', listId: 'ORDER_LIST_QUICK_4', nestingLevel: 0 } },
      { startIndex: 13, bullet: { listType: 'ORDER_LIST_QUICK_4', listId: 'ORDER_LIST_QUICK_4', nestingLevel: 0 } },
      { startIndex: 20, bullet: { listType: 'ORDER_LIST_QUICK_4', listId: 'ORDER_LIST_QUICK_4', nestingLevel: 0 } }
    ]
  }
})
assert.equal(presetOrderRomanDoc.paragraphs[0].listMarker, 'i.', 'ORDER_LIST_QUICK_4 (i.) starts with i.')
assert.equal(presetOrderRomanDoc.paragraphs[1].listMarker, 'ii.', 'ORDER_LIST_QUICK_4 (i.) increments to ii.')
assert.equal(presetOrderRomanDoc.paragraphs[2].listMarker, 'iii.', 'ORDER_LIST_QUICK_4 (i.) increments to iii.')

console.log('Univer preset bullet and order lists (BULLET_LIST, ORDER_LIST, ORDER_LIST_QUICK_*): all assertions passed')

// 5d. End-to-end: a Univer document with a preset bullet list and a preset
// ordered list must render the markers into the compiled PDF (not just be
// present in the intermediate JSON).
const presetListDocItem = {
  id: 'preset-list-doc-item',
  name: 'Material & Workmanship',
  itemCode: 'MW-1',
  itemDescription: 'General material and workmanship notes.',
  itemUnit: 'LS',
  unit: 'LS',
  itemEditorType: 'document',
  documentData: {
    id: 'preset-list-doc',
    documentStyle: { textStyle: { ff: 'Arial', fs: 11 }, defaultTabStop: 48 },
    // NOTE: no `lists` here — paragraphs reference built-in presets.
    // Univer strips the auto-generated "1. " / "a) " prefix from the stream
    // when a list is applied, so the stream contains only the body text.
    body: {
      dataStream: 'Earthwork\rConcrete\rSteelwork\rGeneral\rEarthwork\rMaterials\r',
      paragraphs: [
        { startIndex: 9,  bullet: { listType: 'BULLET_LIST', listId: 'BULLET_LIST', nestingLevel: 0 } },
        { startIndex: 18, bullet: { listType: 'BULLET_LIST', listId: 'BULLET_LIST', nestingLevel: 0 } },
        { startIndex: 28, bullet: { listType: 'BULLET_LIST', listId: 'BULLET_LIST', nestingLevel: 0 } },
        { startIndex: 36, bullet: { listType: 'ORDER_LIST', listId: 'ORDER_LIST', nestingLevel: 0 } },
        { startIndex: 46, bullet: { listType: 'ORDER_LIST', listId: 'ORDER_LIST', nestingLevel: 0 } },
        { startIndex: 56, bullet: { listType: 'ORDER_LIST', listId: 'ORDER_LIST', nestingLevel: 0 } }
      ]
    }
  }
}
const presetListSource = api.resolvedItemSheetTypstSource(project, presetListDocItem)
const presetListInputs = api.itemSheetCompileInputs(project, presetListDocItem)
assert(presetListInputs['ee-data'].includes('"listMarker":"●"'), 'inputs carry the bullet marker (●)')
assert(/"listMarker":"[123]\."/.test(presetListInputs['ee-data']), 'inputs carry 1./2./3. number markers')
const presetListCompiler = NodeCompiler.create({ workspace: root })
let presetListPdf
let presetListSvg
try {
  presetListSvg = presetListCompiler.svg({ mainFileContent: presetListSource, inputs: presetListInputs })
  const presetListText = presetListSvg.replace(/<[^>]*>/g, ' ').replace(/&[a-z]+;/g, ' ')
  assert(presetListText.includes('●'), 'bullet glyph (●) rendered in compiled SVG')
  assert(presetListText.includes('1.') && presetListText.includes('2.') && presetListText.includes('3.'),
    'numbered list markers 1. 2. 3. rendered in compiled SVG')
  presetListPdf = presetListCompiler.pdf({ mainFileContent: presetListSource, inputs: presetListInputs })
  assert(presetListPdf.length > 4000, 'preset list PDF rendered')
} finally {
  presetListCompiler.resetShadow()
}
console.log(`Univer preset list end-to-end PDF: all assertions passed (${presetListPdf.length} bytes PDF compiled)`)

const tableStream = '\x1a\x1b\x1cA\r\x1d\x1cB\r\x1d\x1e\x1b\x1c10\r\x1d\x1c20\r\x1d\x1e\x1f'
const tableDocumentData = {
  id: 'table-doc',
  documentStyle: { textStyle: { ff: 'Arial', fs: 10 } },
  tableSource: {
    quantities: {
      tableId: 'quantities', align: 1, indent: { v: 0 }, textWrap: 0,
      position: {}, dist: {}, size: { type: 0, width: { v: 200 } },
      tableColumns: [{ size: { type: 1, width: { v: 100 } } }, { size: { type: 1, width: { v: 100 } } }],
      tableRows: [
        { trHeight: { val: { v: 20 }, hRule: 0 }, tableCells: [{ backgroundColor: { rgb: '#eeeeee' } }, {}] },
        { trHeight: { val: { v: 20 }, hRule: 0 }, tableCells: [{}, {}] }
      ]
    }
  },
  body: {
    dataStream: tableStream,
    textRuns: [], paragraphs: [],
    tables: [{ startIndex: 0, endIndex: tableStream.length - 1, tableId: 'quantities' }]
  }
}
const parsedTableDoc = documentTypstApi.parseDocumentToTypstData(tableDocumentData)
assert.equal(parsedTableDoc.paragraphs[0].table.rows[0].cells[0].text, 'A', 'reads first Univer table cell')
assert.equal(parsedTableDoc.paragraphs[0].table.rows[1].cells[1].text, '20', 'reads last Univer table cell')
const tableItem = { ...docItem, id: 'table-item', documentData: tableDocumentData }
const tableCompiler = NodeCompiler.create({ workspace: root })
let tablePdf
try {
  tablePdf = tableCompiler.pdf({
    mainFileContent: api.resolvedItemSheetTypstSource(project, tableItem),
    inputs: api.itemSheetCompileInputs(project, tableItem)
  })
  assert(tablePdf.length > 4000, 'Univer document table compiles through Typst')
} finally {
  tableCompiler.resetShadow()
}
console.log(`Document table structure: all assertions passed (${tablePdf.length} bytes PDF compiled)`)
