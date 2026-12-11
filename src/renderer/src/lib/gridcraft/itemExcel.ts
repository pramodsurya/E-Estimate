import type { EestimateProject, GridCraftDocument, ProjectNode } from '../../types/project'
import type { GridCell, GridMerge, GridRichRun } from '../excel-output/detailGrid'
import { excelPrintSettings, resolveItemExcelDocumentSettings } from '../excel-output/excelDocumentSettings'
import { cellToA1 } from '../finalNumber'
import { itemSheetScopeKey } from '../typist-output/itemTypst'
import { restoreExcelRichText } from './excelRichText'
import { gridCraftPageSetup, prepareGridCraftWorkbook, readGridCraftRange } from './layout'
import { gridCraftItemHeading } from './masterPage'
import { isMultiItemSheet } from './scope'
import { encodeWorkbook, runGridCraft, workbookBytes, type GridCraftStep } from './native'

export const EXCEL_ROW_LIMIT = 1_048_576

interface NativeCell { row: number; col: number }
interface SheetDrawing {
  anchor: { cell: NativeCell; dx: number; dy: number; width: number; height: number }
}

interface SheetDimensions {
  name: string
  default_col_width: number
  default_row_height: number
  cols: Record<string, { size: number; hidden: boolean }>
  rows: Record<string, { size: number; hidden: boolean }>
  comments?: Record<string, unknown>
  hyperlinks?: Record<string, unknown>
  cell_pictures?: Array<[{ row: number; col: number }, unknown]>
  validations?: Array<{ ranges: Array<{ end: { row: number; col: number } }> }>
  charts?: SheetDrawing[]
  images?: SheetDrawing[]
  shapes?: SheetDrawing[]
  tables?: Array<{ name: string; range: { end: NativeCell }; table_type?: string | null; connection_id?: number | null }>
  cond_formats?: unknown[]
  sparklines?: Array<{ cell: NativeCell }>
  pivots?: unknown[]
  slicers?: SheetDrawing[]
  controls?: SheetDrawing[]
  autofilter?: unknown
  protection?: unknown
}

export function decodeGridCraftSheetDimensions(result: unknown, name: string): SheetDimensions {
  if (!result || typeof result !== 'object' || !('base64' in result) || typeof result.base64 !== 'string') {
    throw new Error('GridCraft did not return the measurement dimensions.')
  }
  const bytes = Uint8Array.from(atob(result.base64), (char) => char.charCodeAt(0))
  const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { sheets: SheetDimensions[] }
  const sheet = parsed.sheets?.find((candidate) => candidate.name === name)
  if (!sheet?.rows || !sheet.cols || !Number.isFinite(sheet.default_row_height) || !Number.isFinite(sheet.default_col_width)) {
    throw new Error('GridCraft could not read the measurement dimensions.')
  }
  return sheet
}

function descriptionRows(runs: GridRichRun[], charactersPerLine: number): GridRichRun[][] {
  const maxLines = Math.min(24, Math.floor(32_000 / charactersPerLine))
  const rows: GridRichRun[][] = [[]]
  let line = 1
  let length = 0
  for (const run of runs) {
    for (const word of run.text.match(/[^\s]+|[^\S\n]+|\n/g) ?? []) {
      if (word === '\n' || (length && length + word.length > charactersPerLine)) {
        line += 1
        length = 0
      }
      if (line > maxLines) {
        rows.push([])
        line = 1
      }
      const current = rows.at(-1)!
      const last = current.at(-1)
      if (last?.style === run.style) last.text += word
      else current.push({ text: word, style: run.style })
      if (word !== '\n') length += word.length
    }
  }
  return rows
}

export function gridCraftExcelHeading(
  project: EestimateProject,
  item: ProjectNode,
  row: number,
  firstCol: number,
  lastCol: number,
  widthPx: number
): { cells: GridCell[]; merges: GridMerge[]; heights: number[] } {
  const { title, unit, description } = gridCraftItemHeading(project, item)
  const { fontName, fontSizePt } = excelPrintSettings(resolveItemExcelDocumentSettings(project, itemSheetScopeKey(item), item))
  const sizePt = fontSizePt ?? 11
  const titleSize = Math.max(12, sizePt)
  const style = { fontName, sizePt }
  const hasUnitCell = Boolean(unit) && firstCol < lastCol
  const titleEnd = hasUnitCell ? lastCol - 1 : lastCol
  const cells: GridCell[] = [{
    r: row, c: firstCol, value: unit && !hasUnitCell ? `${title}   Unit: ${unit}` : title,
    style: { ...style, sizePt: titleSize, bold: true, valign: 'middle' }
  }]
  const merges: GridMerge[] = []
  if (titleEnd > firstCol) merges.push({ r1: row, c1: firstCol, r2: row, c2: titleEnd })
  if (hasUnitCell) cells.push({ r: row, c: lastCol, value: `Unit: ${unit}`, style: { ...style, align: 'right', valign: 'middle' } })
  const heights = [Math.max(22, titleSize + 8)]
  const charactersPerLine = Math.max(4, Math.min(2_000, Math.floor(widthPx / (sizePt * 0.78)) - 1))
  const runs = description.map((run) => ({
    text: run.text, style: { ...style, bold: run.bold, italic: run.italic, underline: run.underline }
  }))
  for (const block of descriptionRows(runs, charactersPerLine)) {
    const text = block.map((run) => run.text).join('')
    if (!text.trim()) continue
    const r = row + heights.length
    if (lastCol > firstCol) merges.push({ r1: r, c1: firstCol, r2: r, c2: lastCol })
    cells.push({ r, c: firstCol, style: { ...style, wrap: true, valign: 'top' }, runs: block })
    const lines = text.split('\n').reduce((total, line) => total + Math.max(1, Math.ceil(line.length / charactersPerLine)), 0)
    heights.push(Math.min(409, Math.max(22, (sizePt + 4) * lines + 7)))
  }
  return { cells, merges, heights }
}

export function gridCraftHeadingSteps(sheet: string, cells: GridCell[], merges: GridMerge[]): GridCraftStep[] {
  const steps: GridCraftStep[] = [
    ...merges.map(({ r1, c1, r2, c2 }) => ({
      command: 'home.mergeCells', params: { sheet, range: `${cellToA1(r1, c1)}:${cellToA1(r2, c2)}` }
    }))
  ]
  for (const { r, c, value, runs, style } of cells) {
    const range = cellToA1(r, c)
    // Codes and descriptions, including leading zeros and equals signs, are literal text.
    steps.push({ command: 'home.numberFormat', params: { sheet, range, code: '@' } },
      { command: 'cell.set', params: { sheet, cell: range, input: runs?.map((run) => run.text).join('') ?? value } })
    if (style?.fontName) steps.push({ command: 'home.fontName', params: { sheet, range, name: style.fontName } })
    if (style?.sizePt) steps.push({ command: 'home.fontSize', params: { sheet, range, size: style.sizePt } })
    if (style?.bold) steps.push({ command: 'home.bold', params: { sheet, range, on: true } })
    if (style?.wrap) steps.push({ command: 'home.wrapText', params: { sheet, range, on: true } })
    steps.push(
      { command: style?.align === 'right' ? 'home.alignRight' : 'home.alignLeft', params: { sheet, range } },
      { command: style?.valign === 'top' ? 'home.alignTop' : 'home.alignMiddle', params: { sheet, range } }
    )
  }
  return steps
}

/** Add a description to an export copy so the measurement workbook keeps its original row numbers. */
export async function exportGridCraftItemWorkbook(
  project: EestimateProject,
  item: ProjectNode,
  document: GridCraftDocument
): Promise<string> {
  const { workbook, layout } = await prepareGridCraftWorkbook(item, document)
  if (isMultiItemSheet(project.root, item)) {
    return typeof workbook === 'string' ? workbook : encodeWorkbook(await workbookBytes(workbook))
  }
  const range = readGridCraftRange(layout.range)
  if (!range) throw new Error('Excel could not find the measurement print area.')
  const { sheet } = layout
  const { results } = await runGridCraft({ workbook, steps: [{ command: 'file.saveBytes', params: { format: 'json' } }] })
  const dimensions = decodeGridCraftSheetDimensions(results[0]?.result, sheet)
  const { start, end } = range
  let width = 0
  for (let col = start.column; col <= end.column; col++) {
    const dimension = dimensions.cols[col]
    width += dimension?.hidden ? 0 : dimension?.size ?? dimensions.default_col_width
  }
  const heading = gridCraftExcelHeading(project, item, start.row, start.column, end.column, width)
  const totalRows = heading.heights.length
  if (end.row + totalRows >= EXCEL_ROW_LIMIT) throw new Error('Adding the item description would exceed the Excel row limit.')
  const steps: GridCraftStep[] = [
    { command: 'sheet.activate', params: { sheet } },
    { command: 'home.insertRows', params: { rows: `${start.row + 1}:${start.row + totalRows}` } },
    ...gridCraftHeadingSteps(sheet, heading.cells, heading.merges)
  ]
  heading.heights.forEach((points, index) => {
    const row = start.row + index + 1
    steps.push({ command: 'home.rowHeight', params: { sheet, rows: `${row}:${row}`, points } })
  })
  const firstMeasurement = start.row + totalRows + 1
  steps.push(
    { command: 'pageLayout.pageSetup', params: gridCraftPageSetup(layout, {
      printArea: `${cellToA1(start.row, start.column)}:${cellToA1(end.row + totalRows, end.column)}`,
      titleRows: layout.titleRows ? `${firstMeasurement}:${firstMeasurement}` : ''
    }) },
    { command: 'view.normal', params: { sheet } },
    { command: 'edit.goTo', params: { reference: cellToA1(start.row, start.column) } }
  )
  const output = await runGridCraft({ workbook, steps, save: true })
  if (!output.workbook) throw new Error('GridCraft did not return the item workbook.')
  return restoreExcelRichText(output.workbook, [{ name: sheet, cells: heading.cells }])
}
