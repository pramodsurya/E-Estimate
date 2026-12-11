import type { GridCraftDocument, ProjectNode } from '../../types/project'
import { cellToA1 } from '../finalNumber'
import { DOCUMENT_MARGIN_PRESETS } from '../typist-output/documentSettings'
import { type GridCraftStep, type GridCraftWorkbookSource, runGridCraft, workbookSource } from './native'
import { DEFAULT_GRIDCRAFT_PAGE_SIZE, isGridCraftPageSize, type GridCraftPageSize } from './paper'
export { DEFAULT_GRIDCRAFT_PAGE_SIZE, GRIDCRAFT_PAGE_SIZES, type GridCraftPageSize } from './paper'

export const GRIDCRAFT_SHEET_NAME = 'Measurements'
export const GRIDCRAFT_SHEET_NAME_MARKER = '_EEstimateMeasurementSheet'
export const GRIDCRAFT_FINAL_NAME = '_EEstimateFinalQuantity'
export const PREVIOUS_HEADER_NAME = '_EEstimateMeasurementHeader'
const PREVIOUS_HEADER_ROWS = 2

export interface GridCraftLayout {
  sheet: string
  range: string
  printRange?: string
  nativePrintArea?: true
  titleRows?: string | null
  pageSize?: GridCraftPageSize
  orientation: 'portrait' | 'landscape'
  /** Print margins in inches. The master description is reserved for the first page separately. */
  margins: { top: number; right: number; bottom: number; left: number }
}

export const GRIDCRAFT_MARGIN_PRESETS = Object.entries(DOCUMENT_MARGIN_PRESETS).map(([name, { top, right, bottom, left }]) => ({
  name,
  margins: { top: top / 25.4, right: right / 25.4, bottom: bottom / 25.4, left: left / 25.4 }
}))

export function sameGridCraftMargins(left: GridCraftLayout['margins'], right: GridCraftLayout['margins']): boolean {
  return (['top', 'right', 'bottom', 'left'] as const).every((side) => Math.abs(left[side] - right[side]) < 0.0001)
}

export interface GridCraftCell {
  row: number
  column: number
}

export interface GridCraftMemberFinal {
  cell?: GridCraftCell
  value: number | null
}

export interface GridCraftInspection {
  title: string
  dirty: boolean
  activeSheet: number
  activeCell: string
  selection: string
  sheets: Array<{ name: string; usedRange: string | null; merges: string[]; zoom: number; tables?: Array<{ name: string }> }>
  names: Array<{ name: string; refersTo: string; scope: number | null }>
}

interface LayoutOptions {
  sheet?: string
  printRange?: string | null
  nativePrintArea?: boolean
  repeatFirstRow?: boolean
  pageSize?: GridCraftPageSize
  orientation?: GridCraftLayout['orientation']
  margins?: GridCraftLayout['margins']
}

export function readGridCraftCell(address: string): GridCraftCell | null {
  const match = /^\$?([A-Z]{1,3})\$?([1-9]\d*)$/i.exec(address)
  if (!match) return null
  const column = [...match[1].toUpperCase()].reduce((n, char) => n * 26 + char.charCodeAt(0) - 64, 0) - 1
  const row = Number(match[2]) - 1
  return row < 1_048_576 && column < 16_384 ? { row, column } : null
}

export function readGridCraftRange(address?: string | null): { start: GridCraftCell; end: GridCraftCell } | null {
  if (!address) return null
  const [first, last = first, ...extra] = address.split(':')
  const start = readGridCraftCell(first)
  const end = readGridCraftCell(last)
  if (extra.length || !start || !end || end.row < start.row || end.column < start.column) return null
  return { start, end }
}

export function gridCraftHasName(inspection: GridCraftInspection, name: string): boolean {
  return inspection.names.some((entry) => entry.scope === null && entry.name.toLowerCase() === name.toLowerCase())
}

export function gridCraftNamedRange(inspection: GridCraftInspection, name: string): { sheet: string; range: string } | null {
  const value = inspection.names.find((entry) => entry.scope === null && entry.name.toLowerCase() === name.toLowerCase())?.refersTo
  if (!value) return null
  const qualifier = value.lastIndexOf('!')
  if (qualifier < 0) return null
  const rawSheet = value.slice(1, qualifier)
  const sheet = rawSheet.startsWith("'") ? rawSheet.slice(1, -1).replace(/''/g, "'") : rawSheet
  return { sheet, range: value.slice(qualifier + 1) }
}

export function gridCraftAbsoluteReference(sheet: string, range: string): string {
  return "='" + sheet.replace(/'/g, "''") + "'!" + range.replace(/([A-Z]+)(\d+)/g, '$$$1$$$2')
}

export function readGridCraftQuantity(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || value.trim() === '') return null
  const quantity = Number(value.replace(/,/g, ''))
  return Number.isFinite(quantity) ? quantity : null
}

export function gridCraftPageSetup(layout: GridCraftLayout, overrides?: Record<string, unknown>): Record<string, unknown> {
  return {
    sheet: layout.sheet,
    paper: layout.pageSize ?? DEFAULT_GRIDCRAFT_PAGE_SIZE,
    orientation: layout.orientation,
    margins: layout.margins,
    printArea: layout.nativePrintArea ? null : layout.range,
    titleRows: layout.titleRows ?? '',
    titleCols: '',
    headings: false,
    rowBreaks: [],
    colBreaks: [],
    fitWidth: 1,
    fitHeight: 0,
    ...overrides
  }
}

function measureSheet(inspection: GridCraftInspection, previous?: GridCraftLayout, importedSheet?: string) {
  const marked = gridCraftNamedRange(inspection, GRIDCRAFT_SHEET_NAME_MARKER)?.sheet
  const name = marked || previous?.sheet || importedSheet || GRIDCRAFT_SHEET_NAME
  return inspection.sheets.find((sheet) => sheet.name === name)
    ?? (gridCraftHasName(inspection, GRIDCRAFT_SHEET_NAME_MARKER) && inspection.sheets.length === 1 ? inspection.sheets[0] : undefined)
}

export function planGridCraftLayout(
  node: ProjectNode,
  inspection: GridCraftInspection,
  previous?: GridCraftLayout,
  options: LayoutOptions = {}
): { steps: GridCraftStep[]; layout: GridCraftLayout } {
  const current = measureSheet(inspection, previous, options.sheet)
  if (!current) throw new Error('Open the measurement sheet to continue.')
  const sheet = current.name
  const used = readGridCraftRange(current.usedRange)
  const oldRange = previous ? undefined : node.print?.range
  const oldSelection = oldRange && `${cellToA1(oldRange.startRow, oldRange.startColumn)}:${cellToA1(oldRange.endRow, oldRange.endColumn)}`
  const selected = readGridCraftRange(options.printRange === undefined ? previous?.printRange ?? oldSelection : options.printRange)
  const start = selected?.start ?? { row: 0, column: 0 }
  const end = selected?.end ?? {
    row: Math.max(used?.end.row ?? 0, node.finalCell?.row ?? 0),
    column: Math.max(used?.end.column ?? 4, node.finalCell?.column ?? 0)
  }
  const range = `${cellToA1(start.row, start.column)}:${cellToA1(end.row, end.column)}`
  const repeatFirstRow = options.repeatFirstRow ?? (previous ? previous.titleRows !== null : node.print?.repeatHeaderRows !== 0)
  const firstRow = start.row + 1
  const layout: GridCraftLayout = {
    sheet,
    range,
    ...(selected ? { printRange: range } : (options.nativePrintArea ?? previous?.nativePrintArea) && { nativePrintArea: true }),
    margins: options.margins ?? previous?.margins ?? (node.print?.margins ? {
      top: node.print.margins.top / 25.4,
      right: node.print.margins.right / 25.4,
      bottom: node.print.margins.bottom / 25.4,
      left: node.print.margins.left / 25.4
    } : GRIDCRAFT_MARGIN_PRESETS[0].margins),
    pageSize: options.pageSize ?? (isGridCraftPageSize(node.print?.pageSize) ? node.print.pageSize : previous?.pageSize) ?? DEFAULT_GRIDCRAFT_PAGE_SIZE,
    orientation: options.orientation ?? node.print?.orientation ?? previous?.orientation ?? 'portrait',
    titleRows: repeatFirstRow ? `${firstRow}:${firstRow}` : null
  }
  const steps: GridCraftStep[] = []
  if (!gridCraftHasName(inspection, GRIDCRAFT_SHEET_NAME_MARKER)) {
    steps.push({ command: 'formulas.defineName', params: {
      name: GRIDCRAFT_SHEET_NAME_MARKER, scope: 'Workbook', refersTo: gridCraftAbsoluteReference(sheet, 'A1')
    } })
  }
  // JSON property order can change on a desktop save. Compare the actual paper settings.
  const sameLayout = previous && previous.sheet === sheet && previous.range === range &&
    previous.printRange === layout.printRange && previous.nativePrintArea === layout.nativePrintArea && previous.pageSize === layout.pageSize &&
    previous.orientation === layout.orientation && previous.titleRows === layout.titleRows &&
    sameGridCraftMargins(previous.margins, layout.margins)
  if (options.printRange !== undefined || !sameLayout) {
    steps.push({ command: 'pageLayout.pageSetup', params: gridCraftPageSetup(layout) })
  }
  return { steps, layout }
}

export function gridCraftFinalName(item: Pick<ProjectNode, 'id' | 'sharedSheetId'>): string {
  return item.sharedSheetId ? `${GRIDCRAFT_FINAL_NAME}_${item.id.replace(/[^a-zA-Z0-9]/g, '_')}` : GRIDCRAFT_FINAL_NAME
}

export function gridCraftSavedCell(inspection: GridCraftInspection, sheet: string, fallback?: GridCraftCell, name = GRIDCRAFT_FINAL_NAME): GridCraftCell | undefined {
  if (!gridCraftHasName(inspection, name)) return fallback
  const final = gridCraftNamedRange(inspection, name)
  return (final?.sheet === sheet && readGridCraftCell(final.range)) || undefined
}

function inspectionResult(results: { command: string; result: unknown }[]): GridCraftInspection {
  const inspection = results.find((item) => item.command === 'document.inspect')?.result as GridCraftInspection | undefined
  if (!inspection) throw new Error('GridCraft did not return the workbook layout.')
  return inspection
}

/** Only a snapshot normalized for this item and its current paper settings can skip inspection. */
export function isPreparedMeasurement(node: ProjectNode, doc?: GridCraftDocument): doc is GridCraftDocument & { layout: GridCraftLayout } {
  return !!doc?.layout && doc.measurementVersion === 1 && doc.quantityName === gridCraftFinalName(node) &&
    (!isGridCraftPageSize(node.print?.pageSize) || node.print.pageSize === doc.layout.pageSize) &&
    (!node.print?.orientation || node.print.orientation === doc.layout.orientation)
}

/** Prepare older workbooks for export and migrate the original two managed title rows. */
export async function prepareGridCraftWorkbook(
  node: ProjectNode,
  document = node.gridcraft
): Promise<{ workbook: GridCraftWorkbookSource; layout: GridCraftLayout; finalCell?: GridCraftCell; finalValue: number | null }> {
  if (isPreparedMeasurement(node, document)) {
    return { workbook: workbookSource(document), layout: document.layout, finalCell: node.finalCell, finalValue: document.finalValue }
  }
  const imported = !document && node.spreadsheet
    ? await (await import('./importMeasurements')).importMeasurements(node)
    : undefined
  const start: GridCraftStep[] = document || imported ? [] : [
    { command: 'sheet.rename', params: { name: GRIDCRAFT_SHEET_NAME } },
    { command: 'home.columnWidth', params: { cols: 'A:E', width: 128 } },
    { command: 'pageLayout.pageSetup', params: { gridlines: true } }
  ]
  let workbook = document ? workbookSource(document) : imported?.workbook
  let previous = document?.layout
  let finalCell = node.finalCell
  let finalValue = document?.finalValue ?? null
  const finalName = gridCraftFinalName(node)
  let inspection = inspectionResult((await runGridCraft({ workbook, steps: [...start, { command: 'document.inspect' }] })).results)
  const header = gridCraftNamedRange(inspection, PREVIOUS_HEADER_NAME)
  if (workbook && header) {
    const range = readGridCraftRange(header.range)
    if (!range || range.start.row !== 0 || range.end.row !== 1 || range.start.column !== 0) {
      throw new Error('Restore the old item heading to rows 1 and 2 before opening this measurement sheet.')
    }
    const converted = await runGridCraft({ workbook, save: true, steps: [
      { command: 'sheet.activate', params: { sheet: header.sheet } },
      { command: 'formulas.deleteName', params: { name: PREVIOUS_HEADER_NAME, scope: 'Workbook' } },
      { command: 'home.deleteRows', params: { rows: '1:2' } },
      { command: 'document.inspect' }
    ] })
    if (!converted.workbook) throw new Error('GridCraft did not remove the old item heading.')
    workbook = converted.workbook
    inspection = inspectionResult(converted.results)
    const fallback = finalCell && finalCell.row >= PREVIOUS_HEADER_ROWS
      ? { ...finalCell, row: finalCell.row - PREVIOUS_HEADER_ROWS }
      : undefined
    finalCell = gridCraftSavedCell(inspection, header.sheet, fallback, finalName)
    if (previous) {
      const selected = readGridCraftRange(previous.printRange)
      let printRange: string | undefined
      if (selected && selected.end.row >= PREVIOUS_HEADER_ROWS) {
        const start = cellToA1(Math.max(0, selected.start.row - PREVIOUS_HEADER_ROWS), selected.start.column)
        const end = cellToA1(selected.end.row - PREVIOUS_HEADER_ROWS, selected.end.column)
        printRange = `${start}:${end}`
      }
      previous = { ...previous, sheet: header.sheet, printRange }
    }
    finalValue = null
  }
  const planned = planGridCraftLayout({ ...node, finalCell }, inspection, previous, { sheet: imported?.sheet })
  const missingFinal = finalCell && !gridCraftHasName(inspection, finalName)
  const sharedWithSingleItemFinal = node.sharedSheetId && gridCraftHasName(inspection, GRIDCRAFT_FINAL_NAME)
  if (workbook && !header && !planned.steps.length && !missingFinal && !sharedWithSingleItemFinal) {
    return { workbook, layout: planned.layout, finalCell, finalValue }
  }
  const steps = [...start, ...planned.steps, { command: 'view.normal', params: { sheet: planned.layout.sheet } }]
  if (sharedWithSingleItemFinal) {
    steps.push({ command: 'formulas.deleteName', params: { name: GRIDCRAFT_FINAL_NAME, scope: 'Workbook' } })
  }
  if (finalCell && (header || missingFinal)) {
    const range = cellToA1(finalCell.row, finalCell.column)
    steps.push(
      { command: 'formulas.defineName', params: { name: finalName, scope: 'Workbook', refersTo: gridCraftAbsoluteReference(planned.layout.sheet, range) } },
      { command: 'sheet.read', params: { sheet: planned.layout.sheet, range } }
    )
  }
  const saved = await runGridCraft({ workbook, steps, save: true })
  if (!saved.workbook) throw new Error('GridCraft did not return the measurement workbook.')
  const read = saved.results.find((entry) => entry.command === 'sheet.read')?.result as { values?: unknown[][] } | undefined
  if (read) finalValue = readGridCraftQuantity(read.values?.[0]?.[0])
  return { workbook: saved.workbook, layout: planned.layout, finalCell, finalValue }
}
