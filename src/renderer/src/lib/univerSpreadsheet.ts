import type { ICellData, IWorkbookData, IWorksheetData } from '@univerjs/core'
import type { LegacySpreadsheetDocument, SpreadsheetDocument } from '../types/project'
import { parseCellA1 } from './itemCellRef'

export function isUniverWorkbookData(
  spreadsheet: SpreadsheetDocument | undefined
): spreadsheet is IWorkbookData {
  return Boolean(spreadsheet && 'sheetOrder' in spreadsheet && Array.isArray(spreadsheet.sheetOrder) && spreadsheet.sheets)
}

/** Read retired workbook formats for a one-time import into GridCraft. */
export function readSavedMeasurements(spreadsheet: SpreadsheetDocument): Partial<IWorkbookData> {
  if (isUniverWorkbookData(spreadsheet)) return spreadsheet

  const legacy = spreadsheet as LegacySpreadsheetDocument
  const cellData: IWorksheetData['cellData'] = {}
  for (const [ref, cell] of Object.entries(legacy.cells ?? {})) {
    const position = parseCellA1(ref)
    if (!position) continue
    const formula = cell.formula?.trim()
    if (!formula && (cell.value === undefined || cell.value === '')) continue
    const data: ICellData = { v: cell.value }
    if (formula) data.f = formula.startsWith('=') ? formula : '=' + formula
    const row = cellData[position.row] ??= {}
    row[position.column] = data
  }
  return {
    sheetOrder: ['Measurements'],
    sheets: { Measurements: { name: 'Measurements', cellData } }
  }
}
