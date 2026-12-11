import type { ProjectNode } from '../../types/project'
import { flattenSheet, sanitizeSheetName, type SheetSnapshotInput } from '../excel-output/detailGrid'
import { readSavedMeasurements } from '../univerSpreadsheet'

/** Open a workbook from an older project through the existing XLSX writer. */
export async function importMeasurements(item: ProjectNode): Promise<{ workbook: string; sheet: string }> {
  if (!item.spreadsheet) throw new Error('This item has no saved measurement workbook.')
  const source = readSavedMeasurements(item.spreadsheet)
  const sourceSheets = source.sheets ?? {}
  const order = [...new Set([...(source.sheetOrder ?? []), ...Object.keys(sourceSheets)])]
  const names = new Set<string>()
  const sheets = order.flatMap((id, index) => {
    const sheet = sourceSheets[id]
    if (!sheet) return []
    const base = sanitizeSheetName(sheet.name || 'Measurements')
    let name = base
    let count = 2
    while (names.has(name.toLowerCase())) {
      const suffix = `_${count++}`
      name = base.slice(0, 31 - suffix.length) + suffix
    }
    names.add(name.toLowerCase())
    const input = {
      ...sheet,
      styles: source.styles,
      defaultColW: sheet.defaultColumnWidth ?? 88,
      defaultRowH: sheet.defaultRowHeight ?? 24,
      defaultStyle: sheet.defaultStyle ?? source.defaultStyle
    } as SheetSnapshotInput
    const final = index === 0 ? item.finalCell : undefined
    const range = { startRow: 0, startColumn: 0, endRow: final?.row ?? 0, endColumn: final?.column ?? 0 }
    for (const [row, cells] of Object.entries(input.cellData ?? {})) {
      for (const [column, cell] of Object.entries(cells ?? {})) {
        if (!cell || (cell.v == null && !cell.f && !cell.p?.body?.dataStream)) continue
        range.endRow = Math.max(range.endRow, Number(row))
        range.endColumn = Math.max(range.endColumn, Number(column))
      }
    }
    for (const merge of sheet.mergeData ?? []) {
      range.endRow = Math.max(range.endRow, merge.endRow)
      range.endColumn = Math.max(range.endColumn, merge.endColumn)
    }
    return { name, input, range }
  })
  const sheetNames = sheets.map((sheet) => sheet.name)
  const [first, ...extraSheets] = sheets.map(({ name, input, range }) => ({
    name,
    grid: flattenSheet(input, range, { sheetName: name, extraSheets: sheetNames })
  }))
  if (!first) throw new Error('This saved measurement workbook contains no sheets.')
  const result = await window.api.excel.compile({
    kind: 'page',
    page: { ...first, landscape: item.print?.orientation === 'landscape', extraSheets }
  })
  if (!result.ok || !result.data) throw new Error(result.error || 'Excel could not open the saved measurements.')
  return { workbook: result.data, sheet: first.name }
}
