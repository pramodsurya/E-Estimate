const assert = require('node:assert/strict')
const fs = require('node:fs')
const Module = require('node:module')
const path = require('node:path')
const { execFileSync, spawnSync } = require('node:child_process')
const ts = require('typescript')

const root = path.resolve(__dirname, '..')
const rateAnalysisSource = fs.readFileSync(
  path.join(root, 'src/renderer/src/lib/rateAnalysis.ts'),
  'utf8'
)
const storedSsrLinesSource = /function storedSsrLines\([\s\S]*?\n\}/.exec(rateAnalysisSource)?.[0] ?? ''
assert.doesNotMatch(
  storedSsrLinesSource,
  /resolveSorInputRate|linkedRate:/,
  'Published SSR rows must not be replaced by zoned SOR reference rates'
)
assert.match(
  rateAnalysisSource,
  /sectionHeading:\s*textValue\(row\.section_heading\)\.trim\(\)\s*\|\|\s*undefined/,
  'SSR recipe loading must preserve the published section heading'
)
assert.match(
  rateAnalysisSource,
  /seig_code:\s*canonicalSeigniorageCode\(/,
  'SSR recipe loading must canonicalize stale fine-aggregate seigniorage codes'
)
const rateTableSource = fs.readFileSync(
  path.join(root, 'src/renderer/src/components/rateanalysis/RateAnalysisTable.tsx'),
  'utf8'
)
assert.doesNotMatch(
  rateTableSource,
  /SOR reference \{line\.linkedRate\.year\}/,
  'SSR tables must not print repeated SOR reference captions under values'
)
assert.match(
  rateTableSource,
  /rate-source-section-heading[\s\S]*?recipe\.sectionHeading/,
  'SSR DATA sheets must display a published section heading when the backend supplies one'
)
assert.match(
  rateTableSource,
  /<SorDataSheet[\s\S]*?leadApplications=\{leadApplications\}[\s\S]*?leadVariants=\{leadVariants\}/,
  'SOR DATA sheets must receive the Lead applications linked to the selected item'
)
assert.match(
  rateTableSource,
  /catalogueSource\?\.pipeLead && leadApplications\.length === 0[\s\S]*?Pipe conveyance Lead is not applied yet/,
  'Linked RCC pipe DATA must explain when conveyance Lead has not been applied'
)
assert.match(
  rateTableSource,
  /<LeadAdditions[\s\S]*?applications=\{leadApplications\}[\s\S]*?baseFinalAmount=\{adoptedRate \* outputQuantity\}/,
  'SOR DATA sheets must render applied Lead separately from the rate including contractor profit'
)
const sorSheetStart = rateTableSource.indexOf('function SorDataSheet(')
const sorSheetEnd = rateTableSource.indexOf('function PublishedRateBlocks', sorSheetStart)
const sorSheetSource =
  sorSheetStart >= 0 && sorSheetEnd > sorSheetStart
    ? rateTableSource.slice(sorSheetStart, sorSheetEnd)
    : ''
assert.match(
  sorSheetSource,
  /rate-sheet-code">SOR DATA/,
  'The on-screen SOR sheet heading must not duplicate the description printed in its table row'
)

function loadTsModule(filePath, mocks = {}) {
  const source = fs.readFileSync(filePath, 'utf8')
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022
    },
    fileName: filePath
  })
  const loadedModule = new Module(filePath, module)
  loadedModule.filename = filePath
  loadedModule.paths = Module._nodeModulePaths(path.dirname(filePath))
  loadedModule.require = (request) => request in mocks ? mocks[request] : /(?:morthMaterialLead|morthLeadMaterials|morthLeadPricing|morthTransport)$/.test(request) ? loadTsModule(path.resolve(path.dirname(filePath), request + '.ts'), mocks) : request === './miscellaneousCosts' ? loadTsModule(path.join(root,'src/renderer/src/lib/miscellaneousCosts.ts'), {'./morthAppendices':loadTsModule(path.join(root,'src/renderer/src/lib/morthAppendices.ts'))}) : require(request)
  loadedModule._compile(outputText, filePath)
  return loadedModule.exports
}

async function verifyHeadlessProjectCosts(nativeCalculator) {
  const { loadTs, supabase } = require('./mcp/ts-loader.cjs')
  const ops = require('./mcp/estimate-core-ops.cjs')
  const { computeProjectPrintInputs } = loadTs('src/renderer/src/lib/projectPrintInputs.ts')
  const { tariffs } = require('./fixtures/reviewed-lead.json')
  const tariff = tariffs.find((row) => row.year === '2026-27' && row.status === 'published_numeric')
  const rows = {
    SOR_Recipie: [tariff], SOR_Year: [tariff], SOR_Lead_Rule: [],
    ssr_item: [], gst_rate: [], seigniorage_charge: []
  }
  const { from, rpc } = supabase
  const previousWindow = global.window
  const previousCli = process.env.RATE_ANALYSIS_CLI
  delete global.window
  process.env.RATE_ANALYSIS_CLI = nativeCalculator
  supabase.from = (table) => {
    assert.ok(Object.hasOwn(rows, table), `Unexpected headless catalogue request for ${table}`)
    return {
      select() { return this },
      eq() { return this },
      in() { return this },
      order() { return this },
      then(resolve, reject) {
        return Promise.resolve({ data: rows[table], error: null }).then(resolve, reject)
      }
    }
  }
  supabase.rpc = async (name, { p_year: year, p_zone: zone }) => {
    assert.equal(name, 'morth_pricing_snapshot')
    const rate = typeof tariff.rate === 'number' ? tariff.rate : tariff.rate[zone]
    return { data: { year, zone, quotes: [{
      recipe_code: tariff.recipe_code,
      quote: { ...tariff, year, zone, rate, status: 'priced' }
    }] }, error: null }
  }

  try {
    const { prepareMorthRecipe } = loadTs('src/renderer/src/lib/morthEstimate.ts')
    const morth = await prepareMorthRecipe(require('./fixtures/morth-slab-appendix.json'))
    assert.equal(typeof morth.morth.startingSummary.costReady, 'boolean', 'MoRTH also uses the headless calculator')

    const project = ops.createProject({ name: 'Headless estimate' })
    project.meta.taxSettings = { mode: 'manual', recipientType: 'CENTRAL_STATE_UT_LOCAL', manualRate: 12 }
    project.chargeSettings = { nacPercent: 1, labourCessPercent: 2 }
    project.miscellaneousItems = [{ id: 'fee', name: 'Survey fee', cost: 11.5, createdAt: project.createdAt }]
    const parent = ops.createCustomComponent(project, { name: 'Component' })
    const sub = ops.createCustomComponent(project, { name: 'Subcomponent', parentId: parent.id, isSubcomponent: true })
    const { definition } = await ops.createProjectData(project, {
      description: 'Custom rate', overheadPercent: 0,
      sections: [{ key: 'labour', lines: [{ description: 'Labour', quantity: 2, rate: 100, unit: 'day' }] }]
    })
    const item = ops.addItem(project, {
      componentId: sub.id, name: 'Custom item', projectDataId: definition.id, computedQuantity: 3
    })
    const summary = await ops.syncProjectCosts(project)
    const { abstract } = computeProjectPrintInputs(project)
    assert.equal(summary.projectRates[item.id], 200, 'Custom DATA calculates through Rust without a desktop bridge')
    assert.equal(summary.totalCivilCost, 600, 'Nested component totals are counted once')
    assert.equal(summary.gstPercent, 12, 'Project GST replaces the fixed 18%')
    assert.equal(summary.gstAmount, 75.54, 'GST includes project charges and miscellaneous costs')
    assert.equal(summary.totalWithGst, 706, 'The grand total rounds up as in the abstract')
    assert.equal(summary.totalWithGst, abstract.grandTotal)
    assert.equal(ops.projectCostSummary(project).totalCivilCost, summary.totalCivilCost)

    const saved = project.dashboardSnapshot
    const pending = ops.syncProjectCosts(project)
    project.miscellaneousItems[0].cost = 18
    await assert.rejects(pending, /Project changed during cost sync/)
    assert.equal(project.dashboardSnapshot, saved, 'A rejected sync preserves the last snapshot')

    process.env.RATE_ANALYSIS_CLI = nativeCalculator + '.missing'
    await assert.rejects(ops.syncProjectCosts(project), /Build the native rate calculator/)
    assert.equal(project.dashboardSnapshot, saved, 'A failed calculator leaves the project snapshot untouched')
  } finally {
    supabase.from = from
    supabase.rpc = rpc
    global.window = previousWindow
    if (previousCli === undefined) delete process.env.RATE_ANALYSIS_CLI
    else process.env.RATE_ANALYSIS_CLI = previousCli
  }
  console.log('Headless cost sync passed: native DATA, nested costs, project taxes, rounding and stale results')
}

const {
  auditPublishedRateAnalysis,
  calculateBaseRateAnalysis,
  calculateRateAnalysis,
  labourRowsForDisplay,
  publishedRateBlocks,
  recalculateRateAnalysis,
  prepareRateAnalysis,
  rateAnalysisNeedsRecalculation,
  updateRateAnalysisLine
} = loadTsModule(
  path.join(root, 'src/renderer/src/lib/rateAnalysis.ts'),
  {
    './nativeRateAnalysis': loadTsModule(path.join(root, 'src/renderer/src/lib/nativeRateAnalysis.ts')),
    './supabase': { supabase: {} },
    './dataVariants': { applyDataVariantToRecipe: (recipe) => recipe, buildDataVariantSpec: () => ({}) },
    './pipeLead': { pipeLeadSourceFromContext: () => undefined },
    './individualCosts':{applyIndividualCosts:async r=>r}, './morthEstimate':{}, './sorSource': {},
    './sorEstimate': {},
    './materialRates': {
      applyMaterialRateOverrides: (recipe) => ({ recipe, applications: [] }),
      fetchMaterialAliases: async () => new Map(),
      fetchMonthlyMaterials: async () => []
    },
    './projectItems': { projectItemKey: () => 'test' },
    './rateAnalysisVisibility': { parseRateAnalysisVisibility: () => ({}) },
    './seigniorageClassification': { canonicalSeigniorageCode: (code) => code },
  }
)

async function main() {
const build = spawnSync('cargo', [
  'build', '--quiet', '--manifest-path', path.join(root, 'src-tauri/estimate-core/Cargo.toml'),
  '--bin', 'rate_analysis_cli'
], { cwd: root, stdio: 'inherit' })
if (build.status !== 0) throw new Error('Could not build the native Rate Analysis test calculator')
const nativeCalculator = path.join(root, 'src-tauri/target/debug', process.platform === 'win32' ? 'rate_analysis_cli.exe' : 'rate_analysis_cli')
global.window = {
  api: {
    rateAnalysis: {
      calculate: async (recipe) => JSON.parse(execFileSync(nativeCalculator, {
        input: JSON.stringify(recipe), encoding: 'utf8'
      })),
      calculateBase: async (recipe) => JSON.parse(execFileSync(nativeCalculator, ['--base'], {
        input: JSON.stringify(recipe), encoding: 'utf8'
      }))
    }
  }
}

const sorWithProfit = {
  schemaVersion: 1,
  itemKey: 'SOR:labour:ELEC',
  itemSource: 'SOR',
  categoryKey: 'labour',
  itemCode: 'ELEC',
  description: 'Electrician (Licensed)',
  unit: 'Day',
  outputQuantity: 1,
  year: '2026-27',
  overheadPercent: 13.615,
  sections: [{
    key: 'labour', label: 'Labour', lines: [{
      id: 'labour-0', slNo: '1', description: 'Electrician (Licensed)', unit: 'Day',
      quantity: 1, rate: 815, amount: 815
    }]
  }],
  publishedRate: 815
}
assert.deepEqual(
  {
    cost: (await calculateRateAnalysis(sorWithProfit)).baseCost,
    profit: (await calculateRateAnalysis(sorWithProfit)).overheadAmount,
    rate: (await calculateRateAnalysis(sorWithProfit)).ratePerUnit
  },
  { cost: 815, profit: 110.96, rate: 925.96 },
  'SOR contractor profit must be added to cost to form the adopted rate'
)
assert.equal(
  (await calculateRateAnalysis({ ...sorWithProfit, overheadPercent: 0 })).ratePerUnit,
  815,
  'Deleting the SOR contractor-profit line must make cost the adopted rate'
)
assert.equal(
  (await calculateRateAnalysis({ ...sorWithProfit, unit: 'litres', publishedRate: 0.104, overheadPercent: 0 })).ratePerUnit,
  0.104,
  'SOR tariffs normalized from a 1,000-unit basis must retain precision before multiplication by quantity'
)

const abstract = [
  { label: 'A. Cost of Materials', amount: '3977420.45' },
  { label: 'B. Hire charges of Machinery', amount: '129608.40' },
  { label: 'C. Cost of Labour', amount: '381955.86' },
  { label: '', unit: 'Total', amount: '4488984.71' },
  { label: 'D. Add for excise duty', unit: '0.00%', percent: '0.00%', amount: '0.00' },
  { label: '(on 75 percent cost excluding cost of materials)', unit: 'Total', amount: '4488984.71' },
  { label: 'E. Add for transportation upto work site @', unit: '3%', percent: '3%', amount: '119322.61' },
  { label: '', unit: 'Total', amount: '4608307.32' },
  { label: "F. Add for contractor's profit and overheads on", amount: '' },
  { label: '', basis: '13.615%', percent: '13.615%', amount: '' },
  { label: '(A+B+C+D+E)', amount: '627421.04' },
  { label: 'Add 2 leads', amount: '' },
  { label: 'Add 1 km lead charges for fabricated parts', unit: 'Rs. 29.00', amount: '895.52' },
  { label: 'Unloading charges of fabricated parts Rs', unit: '135.30', amount: '4178.064' },
  { label: 'Total cost for', basis: '15.440', unit: 'tonne wt', amount: '5240801.94' },
  { label: '', basis: '90.00', unit: 't capacity', amount: '' },
  { label: '', basis: 'Rate per', unit: 'tonne wt', amount: '339430.20' },
  { label: 'Rate per tonne capacity of hoist', amount: '58231.10' }
].map((row) => ({ value: '', basis: '', unit: '', percent: '', ...row }))

const reconstructedDualBlocks = publishedRateBlocks(
  {
    base_rate: '58231.10',
    rate_values: [
      { label: 'Rate per tonne wt', value: '339430.20' },
      { label: 'Rate per tonne capacity of hoist', value: '58231.10' }
    ]
  },
  abstract,
  15.44,
  'tonne wt'
)
assert.equal(reconstructedDualBlocks.length, 2)
assert.deepEqual(
  reconstructedDualBlocks.map((block) => [block.outputQuantity, block.unit, block.rate, block.totalCost]),
  [
    [15.44, 'tonne wt', 339430.2, 5240801.94],
    [90, 't capacity', 58231.1, 5240801.94]
  ]
)
assert.equal(reconstructedDualBlocks[1].primary, true)

const recipe = {
  schemaVersion: 1,
  itemKey: 'test',
  itemSource: 'SSR',
  categoryKey: 'ssr_item',
  itemCode: 'IRR-GAW-1-3',
  description: 'Radial gate rope drum hoist',
  unit: 't capacity',
  outputQuantity: 90,
  year: '2026-27',
  overheadPercent: 13.615,
  sections: [
    {
      key: 'materials',
      label: 'A. Materials',
      lines: [{
        id: 'material-total', slNo: '1', description: 'Published materials', unit: 'LS',
        quantity: 1, rate: 3977420.45, amount: 3977420.45
      }]
    },
    { key: 'machinery', label: 'B. Machinery', lines: [] },
    { key: 'labour', label: 'C. Labour', lines: [] }
  ],
  storedValues: {
    sectionTotals: {
      materials: '3977420.45', machinery: '129608.40', labour: '381955.86'
    },
    labourExtract: [
      { label: 'labour component/unit qty', value: '4244.00', basis: '', unit: '', percent: '', amount: '' },
      { label: "Add contractor's profit and overhead charges", value: '577.80', basis: '', unit: '', percent: '13.615%', amount: '' },
      { label: "labour component/unit qty (including contractor's profit)", value: '4821.80', basis: '', unit: '', percent: '', amount: '' }
    ],
    abstract
  },
  publishedRate: 58231.1,
  publishedRateBlocks: [
    {
      key: 'weight', label: 'Rate per tonne wt', outputQuantity: 15.44,
      unit: 'tonne wt', totalCost: 5240801.94, rate: 339430.2,
      abstractEndIndex: 16, primary: false
    },
    {
      key: 'capacity', label: 'Rate per tonne capacity of hoist', outputQuantity: 90,
      unit: 't capacity', totalCost: 5240801.94, rate: 58231.1,
      abstractEndIndex: 17, primary: true
    }
  ],
  multiRateClassification: {
    kind: 'dual_measurement_basis', label: 'Dual measurement basis', adoptedRate: 58231.1,
    sourceRates: [339430.2, 58231.1], note: 'One cost expressed on two bases.',
    sourceQuantity: 15.44, sourceUnit: 'tonne wt'
  }
}

const published = await calculateRateAnalysis(recipe)
assert.equal(published.sectionTotals.materials, 3977420.45)
assert.equal(published.sectionTotals.machinery, 129608.4)
assert.equal(published.sectionTotals.labour, 381955.86)
assert.equal(published.totalCost, 5240801.94)
assert.equal(published.ratePerUnit, 58231.1)

const recalculated = await recalculateRateAnalysis(recipe)
assert.equal(recalculated.recalculation.sectionTotals.materials, '3977420.45')
assert.equal(recalculated.recalculation.sectionTotals.machinery, '129608.40')
assert.equal(recalculated.recalculation.sectionTotals.labour, '381955.86')
assert.equal(recalculated.recalculation.subtotal, '4488984.71')
assert.equal(recalculated.recalculation.finalCost, '5240801.94')
assert.equal(recalculated.recalculation.calculatedRate, '58231.10')

const rateRows = recalculated.recalculation.abstract.filter((row) =>
  /rate\s+per/i.test(`${row.label} ${row.basis} ${row.unit}`)
)
assert.equal(rateRows[0].amount, '339430.20')
assert.equal(rateRows[1].amount, '58231.10')

const publishedFirstRecipe = {
  schemaVersion: 1,
  itemKey: 'published-first',
  itemSource: 'SSR',
  categoryKey: 'ssr_item',
  itemCode: 'TEST-SSR-1',
  description: 'Published-first arithmetic test',
  unit: 'unit',
  outputQuantity: 10,
  year: '2026-27',
  overheadPercent: 10,
  sections: [
    {
      key: 'materials',
      label: 'A. Materials',
      lines: [
        {
          id: 'material-1', slNo: '1', description: 'Printed mismatch', unit: 'No.',
          quantity: 2, rate: 100, amount: 205,
          sourceValues: { quantity: '2.00', rate: '100.00', amount: '205.00' }
        },
        {
          id: 'material-2', slNo: '2', description: 'Printed match', unit: 'No.',
          quantity: 1, rate: 95, amount: 95,
          sourceValues: { quantity: '1.00', rate: '95.00', amount: '95.00' }
        }
      ]
    },
    {
      key: 'machinery',
      label: 'B. Machinery',
      lines: [{
        id: 'machine-1', slNo: '1', description: 'Machine', unit: 'Hour',
        quantity: 2, rate: 250, amount: 500,
        sourceValues: { quantity: '2.00', rate: '250.00', amount: '500.00' }
      }]
    },
    {
      key: 'labour',
      label: 'C. Labour',
      lines: [{
        id: 'labour-1', slNo: '1', description: 'Labour', unit: 'Day',
        quantity: 7, rate: 100, amount: 700,
        sourceValues: { quantity: '7.00', rate: '100.00', amount: '700.00' }
      }]
    }
  ],
  storedValues: {
    sectionTotals: { materials: '300.00', machinery: '500.00', labour: '700.00' },
    labourExtract: [],
    abstract: [
      { label: 'A. Cost of Materials', value: '', basis: '', unit: '', percent: '', amount: '300.00' },
      { label: 'B. Hire charges of Machinery', value: '', basis: '', unit: '', percent: '', amount: '500.00' },
      { label: 'C. Cost of Labour', value: '', basis: '', unit: '', percent: '', amount: '700.00' },
      { label: 'Total', value: '', basis: '', unit: 'Total', percent: '', amount: '1500.00' },
      { label: "D. Add contractor's profit and overheads", value: '', basis: '', unit: '', percent: '10%', amount: '150.00' },
      { label: 'Total cost for', value: '', basis: '10', unit: 'unit', percent: '', amount: '1650.00' },
      { label: 'Rate per unit', value: '', basis: '', unit: '', percent: '', amount: '165.00' }
    ]
  },
  publishedRate: 165
}

const noEdit = await recalculateRateAnalysis(publishedFirstRecipe)
assert.deepEqual(noEdit.recalculation.affectedSections, [])
assert.equal(noEdit.recalculation.sectionTotals.materials, '300.00')
assert.equal(noEdit.recalculation.sectionTotals.machinery, '500.00')
assert.equal(noEdit.recalculation.sectionTotals.labour, '700.00')
assert.equal(noEdit.recalculation.finalCost, '1650.00')
assert.equal(noEdit.recalculation.calculatedRate, '165.00')

const audit = auditPublishedRateAnalysis(publishedFirstRecipe)
const materialAudit = audit.sections.find((section) => section.section === 'materials')
const machineryAudit = audit.sections.find((section) => section.section === 'machinery')
assert.equal(materialAudit.publishedTotal, 300)
assert.equal(materialAudit.recalculatedTotal, 300)
assert.equal(materialAudit.difference, 0)
assert.equal(materialAudit.mismatchedRows, 1)
assert.equal(machineryAudit.publishedTotal, 500)
assert.equal(machineryAudit.recalculatedTotal, 500)
assert.equal(audit.rows.find((row) => row.lineId === 'material-1').status, 'mismatch')

const structuredRuleRecipe = {
  ...publishedFirstRecipe,
  itemCode: 'STRUCTURED-RULES',
  sections: [
    {
      key: 'materials', label: 'A. Materials',
      lines: [{
        id: 'material-adjusted', slNo: '1', description: 'Base material', unit: 'LS',
        quantity: 1, rate: 100, amount: 100, groupId: 'materials_1',
        sourceValues: { quantity: '1', rate: '100', amount: '100.00' }
      }]
    },
    {
      key: 'machinery', label: 'B. Machinery',
      lines: [{
        id: 'machine-apportioned', slNo: '1', description: 'Shared machinery', unit: 'Hour',
        quantity: 1, rate: 200, amount: 200, groupId: 'machinery_1',
        sourceValues: { quantity: '1', rate: '200', amount: '200.00' }
      }]
    },
    { key: 'labour', label: 'C. Labour', lines: [] }
  ],
  sectionRules: [
    {
      id: 'materials_1_adjustment_1', kind: 'percentage_addition', section: 'materials',
      groupId: 'materials_1', percent: 10, label: 'Add scaffolding @ 10%'
    },
    {
      id: 'machinery_1_factor', kind: 'apportionment_percent', section: 'machinery',
      groupId: 'machinery_1', factor: 0.9, label: 'Apportioned machinery @ 90%'
    }
  ],
  storedValues: {
    sectionTotals: { materials: '110.00', machinery: '180.00', labour: '0.00' },
    labourExtract: [],
    abstract: []
  }
}
const structuredAudit = auditPublishedRateAnalysis(structuredRuleRecipe)
assert.equal(structuredAudit.sections.find((section) => section.section === 'materials').recalculatedTotal, 110)
assert.equal(structuredAudit.sections.find((section) => section.section === 'machinery').recalculatedTotal, 180)
const structuredEdit = await recalculateRateAnalysis(updateRateAnalysisLine(
  structuredRuleRecipe, 'materials', 'material-adjusted', { quantity: 2 }
))
assert.equal(structuredEdit.recalculation.sectionTotals.materials, '220.00')
assert.match(structuredEdit.recalculation.trace.map((row) => row.formula).join('\n'), /10% of current materials_1/)

const quantityEdited = updateRateAnalysisLine(
  publishedFirstRecipe,
  'materials',
  'material-1',
  { quantity: 3 }
)
const edited = await recalculateRateAnalysis(quantityEdited)
assert.deepEqual(edited.recalculation.affectedSections, ['materials'])
assert.deepEqual(edited.sections[0].lines[0].editedFields, ['quantity'])
assert.equal(edited.sections[0].lines[0].amount, 300)
assert.equal(edited.sections[0].lines[1].amount, 95)
assert.equal(edited.recalculation.sectionTotals.materials, '395.00')
assert.equal(edited.recalculation.sectionTotals.machinery, '500.00')
assert.equal(edited.recalculation.sectionTotals.labour, '700.00')
assert.equal(edited.recalculation.finalCost, '1754.50')
assert.equal(edited.recalculation.calculatedRate, '175.45')

const withAddedRow = {
  ...publishedFirstRecipe,
  sections: publishedFirstRecipe.sections.map((section) => section.key !== 'materials'
    ? section
    : {
        ...section,
        lines: [...section.lines, {
          id: 'material-added', slNo: '3', description: 'User addition', unit: 'No.',
          quantity: 1, rate: 20, amount: 0, sourceValues: {}, userAdded: true,
          editedFields: ['description', 'unit', 'quantity', 'rate']
        }]
      })
}
const added = await recalculateRateAnalysis(withAddedRow)
assert.equal(added.sections[0].lines[0].amount, 205)
assert.equal(added.sections[0].lines[1].amount, 95)
assert.equal(added.sections[0].lines[2].amount, 20)
assert.equal(added.recalculation.sectionTotals.materials, '320.00')

const allowanceOnly = await recalculateRateAnalysis({
  ...publishedFirstRecipe,
  areaAllowancePercent: 40,
  areaAllowanceLabel: 'Test area allowance'
})
assert.deepEqual(allowanceOnly.recalculation.affectedSections, ['labour'])
assert.equal(allowanceOnly.recalculation.sectionTotals.labour, '700.00')
const allowanceSummary = await calculateRateAnalysis(allowanceOnly)
assert.equal(allowanceSummary.labourBaseCost, 700)
assert.equal(allowanceSummary.areaAllowanceAmount, 280)
assert.equal(allowanceSummary.sectionTotals.labour, 980)

const np3Recipe = {
  ...publishedFirstRecipe,
  publishedRate: 609.5,
  dataVariant: {
    kind: 'type', key: 'type:np3-class', label: 'NP3 Class',
    rate: 670.45, baseRate: 609.5, rateMultiplier: 1.1,
    addOnRate: 60.95, addPercent: 10, baseVariantLabel: 'NP2 Class', postRate: true
  },
  storedValues: {
    ...publishedFirstRecipe.storedValues,
    abstract: publishedFirstRecipe.storedValues.abstract.map((row) =>
      row.label === 'Total cost for' ? { ...row, amount: '7967.30' } : row
    )
  }
}
const calculatedNp2 = await calculateBaseRateAnalysis(np3Recipe)
const adoptedNp3 = await calculateRateAnalysis(np3Recipe)
assert.equal(calculatedNp2.totalCost, 7967.3)
assert.equal(calculatedNp2.ratePerUnit, 796.73)
assert.equal(adoptedNp3.totalCost, 8764.03)
assert.equal(adoptedNp3.ratePerUnit, 876.4)
assert.notEqual(adoptedNp3.ratePerUnit, 670.45, 'historical NP3 rupee rate must not be adopted')

const recalculatedNp3 = await calculateRateAnalysis({ ...edited, dataVariant: np3Recipe.dataVariant })
assert.equal(recalculatedNp3.totalCost, 1929.95)
assert.equal(recalculatedNp3.ratePerUnit, 193)

const missingDerivedRate = await calculateBaseRateAnalysis({
  ...publishedFirstRecipe,
  outputQuantity: 10,
  recalculation: {
    sectionTotals: { materials: '1244.54', machinery: '0.00', labour: '5068.00' },
    subtotal: '6469.84', finalCost: '7350.71', calculatedRate: '',
    publishedBaseRate: '609.50', labourExtract: [], abstract: [], trace: [],
    warnings: [], affectedSections: ['labour']
  }
})
assert.equal(missingDerivedRate.ratePerUnit, 735.07)

const ccdwNp3WithAreaAllowance = await recalculateRateAnalysis({
  ...publishedFirstRecipe,
  itemCode: 'IRR-CCDW-6-1',
  unit: 'JOINTS',
  outputQuantity: 10,
  overheadPercent: 13.615,
  areaAllowancePercent: 40,
  sections: [
    {
      key: 'materials', label: 'A. Materials',
      lines: [{ id: 'm', description: 'Joint materials', unit: 'LS', quantity: 1, rate: 701.84, amount: 701.84 }]
    },
    { key: 'machinery', label: 'B. Machinery', lines: [] },
    {
      key: 'labour', label: 'C. Labour',
      lines: [{ id: 'l', description: 'Joint labour', unit: 'LS', quantity: 1, rate: 4120, amount: 4120 }]
    }
  ],
  storedValues: {
    sectionTotals: { materials: '701.84', machinery: '0.00', labour: '4120.00' },
    labourExtract: [],
    abstract: [
      { label: 'A. Cost of Materials', amount: '701.84' },
      { label: 'B. Hire charges of Machinery', amount: '0.00' },
      { label: 'C. Cost of Labour', amount: '4120.00' },
      { label: '', amount: '4821.84' },
      { label: "D. Add for contractor's profit and overheads on (A+B+C)", percent: '13.615%', amount: '656.49' },
      { label: 'Total cost for', basis: '10.00', unit: 'Joints', amount: '5478.33' },
      { label: 'Rate per Joint', basis: '(A+B+C+D)/10.0', amount: '547.80' },
      { label: 'NP3 source derivation only', amount: '' },
      { label: 'Add for source variant @', percent: '10%', amount: '54.78' }
    ].map((row) => ({ value: '', unit: '', basis: '', percent: '', ...row }))
  },
  dataVariant: {
    kind: 'type', key: 'type:np3-class', label: 'NP3 Class', rate: 602.58,
    baseRate: 547.8, addPercent: 10, postRate: true, postRateMultiplier: 1.1,
    baseVariantLabel: 'NP2 Class'
  }
})
const ccdwBase = await calculateBaseRateAnalysis(ccdwNp3WithAreaAllowance)
const ccdwNp3 = await calculateRateAnalysis(ccdwNp3WithAreaAllowance)
assert.equal(ccdwBase.totalCost, 7350.71)
assert.equal(ccdwBase.ratePerUnit, 735.07)
assert.equal(ccdwNp3.ratePerUnit, 808.58)
assert.equal(ccdwNp3WithAreaAllowance.recalculation.abstract.length, 7)
assert.equal(
  ccdwNp3WithAreaAllowance.recalculation.abstract.some((row) => /source variant/i.test(row.label)),
  false
)

const dawDepthRecipe = {
  ...publishedFirstRecipe,
  publishedRate: 346,
  dataVariant: {
    kind: 'quantity_band', key: 'band:12:18', label: 'Beyond 12 m up to 18 m',
    rate: 346, baseRate: 285.9, postRate: true,
    postRateStepPercent: 10, postRateSteps: 2,
    baseVariantLabel: 'Up to 6 m'
  },
  recalculation: {
    sectionTotals: { materials: '400.00', machinery: '300.00', labour: '180.00' },
    subtotal: '880.00', finalCost: '1000.00', calculatedRate: '100.00',
    publishedBaseRate: '285.90', labourExtract: [], abstract: [], trace: [],
    warnings: [], affectedSections: ['materials']
  },
  storedValues: {
    ...publishedFirstRecipe.storedValues,
    abstract: publishedFirstRecipe.storedValues.abstract.map((row) =>
      row.label === 'Total cost for' ? { ...row, amount: '1000.00' } : row
    )
  }
}
const calculatedDawBase = await calculateBaseRateAnalysis(dawDepthRecipe)
const adoptedDawDepth = await calculateRateAnalysis(dawDepthRecipe)
assert.equal(calculatedDawBase.ratePerUnit, 100)
assert.equal(adoptedDawDepth.totalCost, 1210)
assert.equal(adoptedDawDepth.ratePerUnit, 121)
assert.notEqual(adoptedDawDepth.ratePerUnit, 346, 'historical DAW depth-band rate must not be adopted')

const dawFourSteps = await calculateRateAnalysis({
  ...dawDepthRecipe,
  outputQuantity: 96,
  dataVariant: {
    ...dawDepthRecipe.dataVariant,
    key: 'band:24:30', label: 'Beyond 24 m up to 30 m',
    rate: 418.7, postRateSteps: 4
  },
  recalculation: {
    ...dawDepthRecipe.recalculation,
    finalCost: '30750.72', calculatedRate: '320.32'
  }
})
assert.equal(dawFourSteps.ratePerUnit, 468.99)
assert.equal(dawFourSteps.totalCost, 45023.04)

const recalculatedDawSteps = await recalculateRateAnalysis({
  ...publishedFirstRecipe,
  itemCode: 'IRR-DAW-1-10',
  unit: 'Rm',
  outputQuantity: 10,
  overheadPercent: 0,
  sections: [
    {
      key: 'materials', label: 'A. Materials',
      lines: [{
        id: 'daw-material', description: 'Changed drilling input', unit: 'LS',
        quantity: 1, rate: 1000, amount: 1000, editedFields: ['amount']
      }]
    },
    { key: 'machinery', label: 'B. Machinery', lines: [] },
    { key: 'labour', label: 'C. Labour', lines: [] }
  ],
  storedValues: {
    sectionTotals: { materials: '900.00', machinery: '0.00', labour: '0.00' },
    labourExtract: [],
    abstract: [
      { label: 'A. Cost of Materials', amount: '900.00' },
      { label: 'B. Hire charges of Machinery', amount: '0.00' },
      { label: 'C. Cost of Labour', amount: '0.00' },
      { label: '', unit: 'Total', amount: '900.00' },
      { label: 'Total cost for', basis: '10.00', unit: 'Rm', amount: '900.00' },
      { label: 'Rate per Rm', amount: '90.00' },
      { label: 'Upto 6 m from surface', amount: '90.00' },
      { label: 'Beyond 6 m upto 12 m from surface', amount: '' },
      { label: 'Upto 6 m from surface', basis: 'Rate per', unit: 'Rm', amount: '90.00' },
      { label: 'Add for redrilling through partially set grout / additional', amount: '' },
      { label: 'extension rods / reduction in rate of drilling etc @', percent: '10%', amount: '9.00' },
      { label: 'Beyond 6 m upto 12 m from surface', unit: 'Rate / Rm', amount: '99.00' },
      { label: 'Beyond 12 m upto 18 m from surface', amount: '' },
      { label: 'For 6 m to 12 m from surface', basis: 'Rate per', unit: 'Rm', amount: '99.00' },
      { label: 'Add for redrilling through partially set grout / additional', amount: '' },
      { label: 'extension rods / reduction in rate of drilling etc @', percent: '10%', amount: '9.90' },
      { label: 'Beyond 12 m upto 18 m from surface', unit: 'Rate / Rm', amount: '108.90' }
    ].map((row) => ({ value: '', unit: '', basis: '', percent: '', ...row }))
  },
  dataVariant: {
    kind: 'quantity_band', key: 'band:12:18', label: 'Beyond 12 m up to 18 m',
    rate: 108.9, baseRate: 90, postRate: true,
    postRateStepPercent: 10, postRateSteps: 2,
    baseVariantLabel: 'Up to 6 m'
  }
})
const dawStepAmounts = recalculatedDawSteps.recalculation.abstract
  .filter((row) => /reduction in rate of drilling|Beyond (?:6|12) m.*Rate \/ Rm/i.test(`${row.label} ${row.unit}`))
  .map((row) => Number(row.amount))
assert.deepEqual(dawStepAmounts, [10, 110, 11, 121])
assert.equal(recalculatedDawSteps.recalculation.calculatedRate, '100.00')

const cawAddonRecipe = {
  ...publishedFirstRecipe,
  itemCode: 'IRR-CAW-8-1',
  unit: 'sqm',
  outputQuantity: 100,
  overheadPercent: 13.615,
  publishedRate: 423,
  storedValues: {
    ...publishedFirstRecipe.storedValues,
    abstract: publishedFirstRecipe.storedValues.abstract.map((row) =>
      row.label === 'Total cost for' ? { ...row, amount: '33013.96' } : row
    )
  },
  dataVariant: {
    kind: 'optional_addition', key: 'addon:murum_bed_15cm',
    label: 'If 15 cm thick Murum bed is provided', rate: 423,
    baseRate: 330.1, addOnRate: 92.9, addonId: 'murum_bed_15cm',
    additionAnalysis: {
      outputQuantity: 100,
      unit: 'sqm',
      overheadPercent: 13.615,
      sections: [
        {
          key: 'materials', label: 'A. Materials',
          lines: [{ id: 'm', slNo: '1', description: 'Murum', unit: 'cum', quantity: 18, rate: 313, amount: 5634 }]
        },
        { key: 'machinery', label: 'B. Machinery', lines: [] },
        {
          key: 'labour', label: 'C. Labour',
          lines: [{ id: 'l', slNo: '1', description: 'Mazdoor', unit: 'Day', quantity: 4, rate: 635, amount: 2540 }]
        }
      ]
    }
  }
}
const calculatedCawBase = await calculateBaseRateAnalysis(cawAddonRecipe)
const adoptedCaw = await calculateRateAnalysis(cawAddonRecipe)
assert.equal(calculatedCawBase.ratePerUnit, 330.14)
assert.equal(adoptedCaw.totalCost, 42300.85)
assert.equal(adoptedCaw.ratePerUnit, 423.01)
assert.notEqual(adoptedCaw.ratePerUnit, 423, 'historical combined CAW rate must not be adopted')

{
  const misc = loadTsModule(path.join(root,'src/renderer/src/lib/miscellaneousCosts.ts'),{'./morthAppendices':loadTsModule(path.join(root,'src/renderer/src/lib/morthAppendices.ts'))})
  const merge = loadTsModule(path.join(root,'src/renderer/src/lib/recipeMerge.ts'))
  const storedRow=(label,amount,percent='')=>({label,amount:String(amount),percent,value:'',unit:'',basis:''})
  const base={schemaVersion:1,itemSource:'SSR',itemKey:'SSR:percentage',itemCode:'SSR:percentage',description:'Published percentage test',year:'2026-27',unit:'cum',outputQuantity:1,overheadPercent:14,publishedRate:114,sections:[{key:'materials',label:'Materials',lines:[{id:'cement',slNo:'1',description:'Cement',unit:'kg',quantity:1,rate:100,amount:100,sourceValues:{quantity:'1',rate:'100',amount:'100'}}]},{key:'machinery',label:'Machinery',lines:[]},{key:'labour',label:'Labour',lines:[]}],storedValues:{sectionTotals:{materials:'100',machinery:'0',labour:'0'},labourExtract:[],abstract:[storedRow('A. Cost of materials',100),storedRow('B. Hire charges of machinery',0),storedRow('C. Cost of Labour',0),storedRow('Total',100),storedRow('Add contractor profit and overheads',14,'14%'),storedRow('Total cost for',114),storedRow('Rate per cum',114)]}}
  const key=misc.miscellaneousDefinitions(base)[0].key
  const source=await recalculateRateAnalysis(misc.applyMiscellaneousCosts(base,{[key]:{percent:12,updatedAt:''}}))
  assert.equal((await calculateRateAnalysis(source)).ratePerUnit,112,'Percentage-only changes must bypass the published-rate shortcut')
  assert.equal(source.recalculation.abstract.find(r=>r.label.includes('contractor')).percent,'12%')
  const saved=structuredClone(base);saved.sections[0].lines[0]={...saved.sections[0].lines[0],quantity:2,amount:200,editedFields:['quantity']};saved.recalculation={sectionTotals:{materials:'200',machinery:'0',labour:'0'},subtotal:'200',finalCost:'228',calculatedRate:'228',abstract:[],trace:[],warnings:[]}
  const merged=merge.mergeSavedRecipe(source,saved);assert.equal(merged.calculationStale,true);assert.equal(merged.recalculation,undefined)
  assert.equal((await calculateRateAnalysis(merged)).ratePerUnit,224,'A saved local quantity must retain its edit and use the new shared percentage')
  const sheetsApi=loadTsModule(path.join(root,'src/renderer/src/lib/dataSheets.ts'),{'./recipeMerge':merge,'./projectItems':{},'./dashboardSync':{},'./tree':{},'./rateAnalysis':{calculateRateAnalysis,recalculateRateAnalysis,prepareRateAnalysis,rateAnalysisNeedsRecalculation}})
  const [sheet]=await sheetsApi.calculateDataSheets([{recipe:merged,calculatedSummary:{ratePerUnit:228}}]);assert.equal(sheet.calculatedSummary.ratePerUnit,224);assert.equal(sheet.recipe.recalculation.abstract.find(r=>r.label.includes('contractor')).percent,'12%','Export must use the refreshed abstract rather than a stale saved cache')
  const exported=await recalculateRateAnalysis(merged);assert.equal(exported.recalculation.abstract.find(r=>r.label.includes('contractor')).percent,'12%')
  assert.equal((await calculateRateAnalysis(merge.mergeSavedRecipe(base,{...saved,overheadPercent:12,miscellaneousDefaults:{overheadPercent:14}}))).ratePerUnit,228,'Restoring the source percentage must refresh saved edits too')
  console.log('SSR shared percentages passed: published source, saved local quantity, abstract refresh and source restore')
}
console.log('Rate-analysis published-first, audit, and dual-measurement tests passed.')

// DATA layouts are fixed .typ assets; changing JSON must never regenerate source.
{
  const templatePath = path.join(root, 'src/renderer/src/lib/typist-output/data.typ')
  const template = fs.readFileSync(templatePath, 'utf8')
  const visibilityMock = {
    defaultRateAnalysisLayout: () => ({
      codeVisible: true, descriptionVisible: true, unitQuantityVisible: true,
      sections: { materials: { visible: true }, machinery: { visible: true }, labour: { visible: true } },
      labourSummary: { visible: true }, abstract: { visible: true }, descriptionRuns: []
    }),
    descriptionRunsForDisplay: (text, runs) => runs && runs.length ? runs : [{ text, bold: false, italic: false, underline: false }]
  }
  const documentSettingsModule = loadTsModule(
    path.join(root, 'src/renderer/src/lib/typist-output/documentSettings.ts')
  )
  const dataPresentation = loadTsModule(
    path.join(root, 'src/renderer/src/lib/dataPresentation.ts'),
    {
      './rateAnalysis': {
        calculateBaseRateAnalysis,
        calculateRateAnalysis,
        labourRowsForDisplay
      },
      './leadApplicability': { parseLeadInfo: () => ({}), addonLeadRuleForVariant: () => null },
      './rateAnalysisVisibility': visibilityMock
    }
  )
  const dataOutput = loadTsModule(path.join(root, 'src/renderer/src/lib/typist-output/dataTypst.ts'), {
    './data.typ?raw': template,
    '../rateAnalysis': { calculateRateAnalysis, prepareRateAnalysis },
    '../morthAppendices': loadTsModule(path.join(root,'src/renderer/src/lib/morthAppendices.ts')),
    '../rateAnalysisVisibility': visibilityMock,
    '../dataPresentation': dataPresentation,
    './documentSettings': documentSettingsModule,
    '../signatureFooter': {
      DATA_SIGNATURE_SCOPE: 'data',
      printableSignatureRows: (settings) => settings.rows,
      resolveSignatureFooter: () => ({ enabled: true, placement: 'subject_end', rows: [] })
    }
  })
  const { NodeCompiler } = require('@myriaddreamin/typst-ts-node-compiler')
  const compiler = NodeCompiler.create({ workspace: root })
  assert.equal(dataOutput.dataTypstTemplate(), template)
  const sampleRecipe = {
    ...recipe, itemCode: 'DATA #1 [literal]', description: 'Template test & material values',
    storedValues: undefined, publishedRateBlocks: undefined, multiRateClassification: undefined,
    outputQuantity: 1, overheadPercent: 14,
    sections: [
      { key: 'materials', label: 'Materials', lines: [{ id: 'm', slNo: '1', description: 'New sand material', unit: 'cum', quantity: 2, rate: 100, amount: 200 }] },
      { key: 'machinery', label: 'Machinery', lines: [] },
      { key: 'labour', label: 'Labour', lines: [] }
    ]
  }
  const input = await dataOutput.rateAnalysisCompileInputs(sampleRecipe, null)
  const readText = (inputs) => compiler.svg({ mainFileContent: template, inputs }).replace(/<[^>]*>/g, '')
  const text = readText(input)
  assert(text.includes('New sand material'))
  assert(!text.includes('B. MACHINERY') && !text.includes('C. LABOUR'))
  assert(!text.includes('LEAD &amp; CONVEYANCE BREAKDOWN'))
  const withExtras = { ...sampleRecipe, areaAllowancePercent: 10, sections: [
    sampleRecipe.sections[0],
    { key: 'machinery', label: 'Machinery', lines: [{ id: 'machine', description: 'Concrete mixer', unit: 'hour', quantity: 1, rate: 50, amount: 50 }] },
    { key: 'labour', label: 'Labour', lines: [{ id: 'worker', description: 'Mason labour', unit: 'day', quantity: 1, rate: 80, amount: 80 }] }
  ] }
  const refreshed = await dataOutput.rateAnalysisCompileInputs(withExtras, null, [{ variantId: 'v1', itemCode: 'Sand source', quantity: 2, unit: 'cum', grossRate: 10, grossAmount: 20 }], [])
  const refreshedText = readText(refreshed)
  for (const value of ['Concrete mixer', 'Mason labour', 'Area allowance', 'Sand source']) assert(refreshedText.includes(value), value)
  assert.equal(dataOutput.dataTypstTemplate(), template)
  assert(compiler.pdf({ mainFileContent: template, inputs: refreshed }).length > 4000)
  const sorInputs = dataOutput.dataSheetsCompileInputs([{ recipe: { ...sampleRecipe, itemSource: 'SOR' }, sorPrintRate: { hasNumericRate: false, rateText: 'As quoted by supplier' }, leadApplications: [], leadVariants: [] }])
  assert(readText(sorInputs).includes('As quoted by supplier'))
  assert(compiler.pdf({ mainFileContent: template, inputs: dataOutput.dataSheetsCompileInputs([]) }).length > 1000)
  const settings = loadTsModule(path.join(root, 'src/renderer/src/lib/typist-output/documentSettings.ts'))
  for (const name of ['lead', 'seigniorage', 'data']) {
    const layout = fs.readFileSync(path.join(root, 'src/renderer/src/lib/typist-output/' + name + '.typ'), 'utf8')
    const changed = settings.applyDocumentSettingsToTypst(layout, { ...settings.DEFAULT_DOCUMENT_SETTINGS, pageSize: 'A3', orientation: 'landscape', fontSizePt: 12 })
    const parsed = settings.parseDocumentSettingsFromTypst(changed)
    assert.equal(parsed.pageSize, 'A3'); assert.equal(parsed.orientation, 'landscape'); assert.equal(parsed.fontSizePt, 12)
  }
  console.log('DATA/SOR native templates: live rows, optional sections, literal text, PDF compilation and two-way settings passed')
}
await verifyHeadlessProjectCosts(nativeCalculator)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
