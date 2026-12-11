const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const { buildSync } = require('esbuild')

const root = path.resolve(__dirname, '..')
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8')

const modal = read('src/renderer/src/components/modals/AddItemModal.tsx')
assert.ok(modal.includes("addPreparedItemsWith('separate', null)"), 'single items get their own sheet')
assert.ok(modal.includes('existing-shared'), 'the picker can add to an existing shared sheet')
assert.ok(modal.includes('presetSharedSheet?.growFromItemId'), 'adding to a single item can turn it into a shared sheet')
const editor = read('src/renderer/src/components/editors/GridCraftItemEditor.tsx')
assert.ok(editor.includes('Add items to this sheet'))
assert.ok(editor.includes('Detach item'))

const compiled = buildSync({
  stdin: {
    contents: "export * from './src/renderer/src/lib/sharedSheet.ts'; export * from './src/renderer/src/lib/gridcraft/scope.ts'",
    resolveDir: root
  },
  bundle: true, platform: 'node', format: 'cjs', write: false
})
const mod = { exports: {} }
new Function('module', 'exports', compiled.outputFiles[0].text)(mod, mod.exports)
const { collectSharedMembers, componentGridCraftItems, findSharedContentSource, resolveMeasurementSource } = mod.exports

const first = {
  id: 'a', kind: 'item', sharedSheetId: 's1', children: [],
  finalCell: { row: 4, column: 2 },
  spreadsheet: { sheetOrder: ['s'], sheets: { s: { cellData: { 4: { 2: { v: 100 } } } } } }
}
const second = {
  id: 'b', kind: 'item', sharedSheetId: 's1', children: [],
  finalCell: { row: 9, column: 2 },
  print: { pageSize: 'A3', orientation: 'landscape', range: { startRow: 1, startColumn: 0, endRow: 9, endColumn: 4 } }
}
const documentItem = { id: 'c', kind: 'item', itemEditorType: 'document', children: [] }
const component = { id: 'comp', kind: 'component', children: [first, second, documentItem] }
assert.deepEqual(collectSharedMembers(component, 's1').map((member) => member.id), ['a', 'b'])
assert.equal(findSharedContentSource(component, 's1'), first)
assert.equal(resolveMeasurementSource(component, second).spreadsheet, first.spreadsheet)
assert.equal(resolveMeasurementSource(component, first).print, second.print)

first.gridcraft = { xlsxBase64: 'old-workbook', finalValue: 100 }
second.gridcraft = { xlsxBase64: 'shared-workbook', finalValue: 200 }
delete first.spreadsheet
delete first.gridcraft.xlsxBase64
const items = componentGridCraftItems(component)
assert.deepEqual(items.map((item) => item.gridcraft.xlsxBase64), ['shared-workbook', 'shared-workbook'])
assert.deepEqual(items.map((item) => item.gridcraft.finalValue), [100, 200])
assert.deepEqual(items.map((item) => item.finalCell), [first.finalCell, second.finalCell])
console.log('Shared measurements use one workbook and preserve each item’s final quantity.')
