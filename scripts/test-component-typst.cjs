// Regression test for Component Print Studio & Typst rendering engine.
// Verifies:
// 1. Component Report compilation with Abstract of Estimate and child items.
// 2. Document details flow with the Abstract or use their own page settings.
// 3. Document Settings block parsing and bidirectional live injection.

const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const ts = require('typescript')
const { NodeCompiler } = require('@myriaddreamin/typst-ts-node-compiler')
const { PDFDocument } = require('pdf-lib')

const rawModule = require('node:module')
const originalLoad = rawModule._load
rawModule._load = function (request, parent, isMain) {
  if (request.endsWith('?raw')) {
    return fs.readFileSync(path.resolve(path.dirname(parent.filename), request.slice(0, -4)), 'utf8')
  }
  if (request.endsWith('?inline')) {
    const file = path.resolve(path.dirname(parent.filename), request.slice(0, -7))
    const ext = path.extname(file).toLowerCase()
    const mime = ext === '.png' ? 'image/png' : ext === '.svg' ? 'image/svg+xml' : 'application/octet-stream'
    return `data:${mime};base64,${fs.readFileSync(file).toString('base64')}`
  }
  if (request.endsWith('?url')) {
    return path.resolve(path.dirname(parent.filename), request.slice(0, -4))
  }
  if (request.includes('.png')) {
    return 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
  }
  if (request.includes('nodeVisual')) {
    return { nodeDisplayName: (node) => node.name || node.itemCode || 'Item' }
  }
  if (request.includes('projectItems')) {
    return { rateAnalysisOverrideForNode: () => null, projectNodePath: () => [] }
  }
  if (request.includes('supabase')) {
    return { supabase: {} }
  }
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

const componentApi = loadTsModule(path.join(root, 'src/renderer/src/lib/typist-output/componentTypst.ts'), {
  '../../components/nodeVisual': { nodeDisplayName: (node) => node.name || node.itemCode || 'Item' },
  '../finalNumber': {
    componentItemsTotal: () => 216800,
    getItemFinal: (_p, item) => ({
      qty: item.id === 'item-1' ? 450 : 380,
      rate: item.id === 'item-1' ? 220 : 310,
      amount: item.id === 'item-1' ? 99000 : 117800,
      unit: 'cum'
    })
  },
  '../nodeSettings': {
    resolveNodeSettingsOverrides: () => ({}),
    resolveNodeSettings: () => ({
      pageSize: 'A4',
      orientation: 'portrait',
      margins: { top: 20, right: 15, bottom: 20, left: 25 }
    })
  },
  '../signatureFooter': {
    resolveSignatureFooter: () => ({ enabled: false, rows: [] }),
    printableSignatureRows: (settings) => settings.rows
  },
  '../dashboardSync': {
    dashboardContextMatches: () => false,
    dashboardItemIsSynced: () => false
  }
})

const settingsApi = require('../src/renderer/src/lib/typist-output/documentSettings.ts')

async function run() {
  console.log('Testing Component Typst pipeline...')

  // 1. Check Scope Key & Default Template
  const specHeading = 'General Requirements'
  const specText = 'Compaction shall be carried out with 8-10 ton vibratory rollers to achieve 98% Proctor density.'
  const specStart = specHeading.length + 1
  const mockNode = {
    id: 'comp-101',
    name: 'Earthwork & Cross Drainage',
    itemCode: 'COMP-01',
    kind: 'component',
    children: [
      {
        id: 'item-1',
        name: 'Excavation in hard soil',
        itemCode: 'EW-01',
        kind: 'item',
        itemEditorType: 'spreadsheet',
        itemDescription: 'Excavation in all classes of soil including shoring and strutting',
        unit: 'cum',
        spreadsheet: {
          id: 'wb-1',
          sheetOrder: ['s-1'],
          styles: {
            'bold-h': { bl: 1, fs: 11, cl: { rgb: '#0b3d5c' } },
            'num': { fs: 10 }
          },
          sheets: {
            's-1': {
              id: 's-1',
              name: 'Measurement',
              rowCount: 5,
              columnCount: 4,
              cellData: {
                '0': {
                  '0': { v: 'No.', s: 'bold-h' },
                  '1': { v: 'Particulars', s: 'bold-h' },
                  '2': { v: 'Quantity', s: 'bold-h' },
                  '3': { v: 'Unit', s: 'bold-h' }
                },
                '1': {
                  '0': { v: '1', s: 'num' },
                  '1': { v: 'Main canal reach 0 to 100m', s: 'num' },
                  '2': { v: 450, s: 'num' },
                  '3': { v: 'cum', s: 'num' }
                }
              },
              rowData: {
                '0': { h: 25 },
                '1': { h: 20 }
              },
              columnData: {
                '0': { w: 50 },
                '1': { w: 250 },
                '2': { w: 80 },
                '3': { w: 60 }
              }
            }
          }
        },
        print: {
          range: { startRow: 0, startColumn: 0, endRow: 1, endColumn: 3 },
          repeatHeaderRows: 1
        },
        children: []
      },
      {
        id: 'item-2',
        name: 'Technical Specifications & Quality Criteria',
        itemCode: 'SPEC-01',
        kind: 'item',
        itemEditorType: 'document',
        itemDescription: 'Standard specifications as per MoRTH Section 300',
        unit: 'LS',
        documentData: {
          id: 'doc-1',
          body: {
            dataStream: `${specHeading}\r${specText}\r`,
            textRuns: [
              { st: 0, ed: specHeading.length, ts: { bl: 1, fs: 12, cl: { rgb: '#0b3d5c' } } },
              { st: specStart, ed: specStart + specText.length, ts: { fs: 10, it: 1 } }
            ],
            paragraphs: [
              { startIndex: specHeading.length },
              { startIndex: specStart + specText.length }
            ]
          }
        },
        children: []
      }
    ]
  }

  const mockProject = {
    meta: { name: 'Main Canal Modernization' },
    root: { id: 'root', children: [mockNode] }
  }

  const scopeKey = componentApi.componentScopeKey(mockNode)
  assert.equal(scopeKey, 'component-comp-101')
  console.log('✓ Scope key verified:', scopeKey)

  // 2. Build Render Data
  const renderData = componentApi.buildComponentRenderData(mockProject, mockNode)
  assert.equal(renderData.component.name, 'Earthwork & Cross Drainage')
  assert.equal(renderData.abstract.length, 2)
  assert.equal(renderData.abstract[0].sl, '1')
  assert.equal(renderData.abstract[0].code, 'EW-01')
  assert.equal(renderData.abstract[0].heading, 'Excavation in hard soil')
  assert.equal(renderData.abstract[0].unit, 'cum')
  assert.equal(renderData.items.length, 1)
  assert.equal(renderData.items[0].editorType, 'document')
  console.log('✓ Render data verified: two Abstract rows and one document detail')

  // 3. Document Settings Bidirectional Parsing & Live Injection
  const defaultTemplate = componentApi.defaultComponentTypstSource()
  const initialSettings = settingsApi.parseDocumentSettingsFromTypst(defaultTemplate)
  assert.ok(initialSettings, 'Initial document settings parsed from template')
  assert.equal(initialSettings.pageSize, 'A4')
  assert.equal(initialSettings.orientation, 'portrait')

  const modifiedSettings = {
    ...initialSettings,
    pageSize: 'A4',
    orientation: 'landscape',
    fontSizePt: 10.5
  }
  const injectedSource = settingsApi.applyDocumentSettingsToTypst(defaultTemplate, modifiedSettings)
  const parsedBack = settingsApi.parseDocumentSettingsFromTypst(injectedSource)
  assert.equal(parsedBack.orientation, 'landscape')
  assert.equal(parsedBack.fontSizePt, 10.5)
  console.log('✓ Document Settings bidirectional parsing verified')

  // 4. Compile Component PDF with NodeCompiler
  const prelude = componentApi.componentCompilePrelude()
  const fullSource = `${prelude}\n${defaultTemplate}`

  const compiler = NodeCompiler.create({
    workspace: root
  })

  const compileInputs = {
    'ee-data': JSON.stringify(renderData)
  }

  const pdfBytes = compiler.pdf({
    mainFileContent: fullSource,
    inputs: compileInputs
  })

  assert.ok(pdfBytes, 'PDF compilation succeeded')
  const auditApi = loadTsModule(path.join(root, 'src/renderer/src/lib/typist-output/printContentAudit.ts'), {})
  const audit = auditApi.preparePrintAudit(compileInputs)
  assert.deepEqual(auditApi.auditPrintContent(audit.obligations, compiler.query({ mainFileContent: fullSource, inputs: audit.inputs }, { selector: 'metadata', field: 'value' })), [], 'default component satisfies current content obligations')
  assert.ok(pdfBytes.length > 5000, `Generated PDF is valid (${pdfBytes.length} bytes)`)
  console.log(`✓ Real Component PDF compiled successfully (${pdfBytes.length} bytes)!`)

  // 5. Verify pagination through the same component assembly used by Print Studio.
  const bookApi = loadTsModule(path.join(root, 'src/renderer/src/lib/typist-output/projectPrintBook.ts'), {
    './componentTypst': componentApi,
    '../projectPrintInputs': {},
    '../dataSheets': {},
    '../dataSheetPrint': {},
    './coverTypst': {},
    './bund/bundCompileWorker': {},
    './dataTypst': {},
    './leadTypst': {},
    './seigniorageTypst': {},
    './projectTypst': {},
    './individualItemsTypst': {}
  })
  async function compileStudio(project, component, source, expectedPageCount) {
    const assembled = bookApi.assembleComponentPrintWithItems(project, component, source, {}, () => undefined)
    const prepared = auditApi.preparePrintAudit(assembled.inputs)
    const files = auditApi.auditShadowFiles(prepared.inputs, assembled.shadowFiles)
    const studioCompiler = NodeCompiler.create({ workspace: root })
    for (const [file, bytes] of Object.entries(files)) {
      studioCompiler.mapShadow(path.join(root, file), Buffer.from(bytes, 'base64'))
    }
    const input = { mainFileContent: assembled.mainContent, inputs: prepared.inputs }
    const pdf = await PDFDocument.load(studioCompiler.pdf(input))
    assert.equal(pdf.getPageCount(), expectedPageCount, 'unexpected number of pages in the component PDF')
    const printed = studioCompiler.query(input, { selector: 'metadata', field: 'value' })
    assert.deepEqual(auditApi.auditPrintContent(prepared.obligations, printed), [], 'no item or measurement content is lost')
    return { assembled, pdf }
  }

  const standard = await compileStudio(mockProject, mockNode, defaultTemplate, 2)
  assert.deepEqual(standard.assembled.parts.map((part) => part.kind), ['component'])
  assert.equal(JSON.parse(standard.assembled.parts[0].inputs['ee-data']).items.length, 1)
  const legacyLoop = '#for item in EE.items [ #pagebreak() #render-component-item(item) ]'
  assert.equal(
    componentApi.migrateComponentItemFlow(legacyLoop),
    '#if EE.items.len() > 0 { pagebreak(weak: true) }\n#for item in EE.items [\n  #render-component-item(item) ]'
  )

  const legacyTemplate = defaultTemplate.replace('#if EE.items.len() > 0 { pagebreak(weak: true) }', '#pagebreak()')
  const separateComponent = {
    ...mockNode,
    children: [mockNode.children[0], { ...mockNode.children[1], print: { orientation: 'landscape' } }]
  }
  const separateProject = {
    ...mockProject,
    root: { ...mockProject.root, children: [separateComponent] },
    printStudioDocuments: {
      [scopeKey]: legacyTemplate
    }
  }
  const separate = await compileStudio(separateProject, separateComponent, legacyTemplate, 2)
  assert.deepEqual(separate.assembled.parts.map((part) => part.kind), ['component', 'item'])
  assert.equal(JSON.parse(separate.assembled.parts[0].inputs['ee-data']).items.length, 0)
  const savedComponent = componentApi.resolveComponentPrintPart(separateProject, separateComponent)
  assert.ok(savedComponent.source.includes('#if EE.items.len() > 0 { pagebreak(weak: true) }'))
  const landscape = separate.pdf.getPage(1)
  assert.ok(landscape.getWidth() > landscape.getHeight(), 'the separate document keeps its landscape setup')

  const emptyComponent = { ...mockNode, children: [] }
  const emptyProject = { ...mockProject, root: { ...mockProject.root, children: [emptyComponent] } }
  await compileStudio(emptyProject, emptyComponent, defaultTemplate, 1)
  console.log('✓ Standard details share a page, separate layouts retain their setup, and empty detail sections skip the break')

  console.log('\nAll Component Print Studio regression tests passed!')
}

run().catch((err) => {
  console.error('Test failed:', err)
  process.exit(1)
})
