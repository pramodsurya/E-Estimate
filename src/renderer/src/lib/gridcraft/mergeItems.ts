import type { EestimateProject, ProjectNode } from '../../types/project'
import { cellToA1, colLabel } from '../finalNumber'
import { applyGridCraftDetails, planGridCraftDetailSheets } from './componentExcel'
import { gridCraftHeadingSteps } from './itemExcel'
import {
  GRIDCRAFT_SHEET_NAME, GRIDCRAFT_SHEET_NAME_MARKER, gridCraftAbsoluteReference, gridCraftFinalName,
  gridCraftPageSetup, type GridCraftLayout
} from './layout'
import { storeWorkbook, workbookBytes, type GridCraftStep } from './native'

// A native size command accepts a whole span of adjacent rows or columns.
function dimensions(sizes: Array<number | null>, columns: boolean, offset = 0): GridCraftStep[] {
  const steps: GridCraftStep[] = []
  for (let start = 0; start < sizes.length;) {
    let end = start + 1
    while (end < sizes.length && sizes[end] === sizes[start]) end++
    const size = sizes[start]
    if (size !== null) {
      if (columns) {
        const cols = `${colLabel(start)}:${colLabel(end - 1)}`
        steps.push(size === 0 ? { command: 'home.hideColumns', params: { cols } }
          : { command: 'home.columnWidth', params: { cols, width: size } })
      } else {
        steps.push({ command: 'home.rowHeight', params: { rows: `${offset + start + 1}:${offset + end}`, points: size } })
      }
    }
    start = end
  }
  return steps
}

export async function mergeGridCraftItems(
  project: EestimateProject,
  items: ProjectNode[],
  sharedSheetId: string,
  sharedSheetName: string
) {
  const destination = items.find((item) => item.sharedSheetId === sharedSheetId)
  const [plan] = await planGridCraftDetailSheets(GRIDCRAFT_SHEET_NAME, project, { directNodes: items }, {
    merge: true, destinationId: destination?.sharedSheetId
  })
  if (!plan || plan.blocks.length < 2) throw new Error('Select at least two measurement sheets to merge.')
  const { grid, qtyRefs } = plan.detailed
  const sheet = plan.detailed.name
  const retained = plan.blocks.find((block) => block.retained)
  const firstNewRow = retained ? retained.lastRow + 1 : 0
  const widths = grid.colWidthsPx!
  const heights = grid.rowHeightsPt
  const range = `A1:${cellToA1(firstNewRow + heights.length - 1, widths.length - 1)}`
  const layout: GridCraftLayout = {
    sheet, range, titleRows: retained && plan.firstLayout.titleRows ? '1:1' : null,
    ...(retained && plan.firstLayout.printRange ? { printRange: range } : { nativePrintArea: true }),
    pageSize: plan.firstLayout.pageSize, orientation: plan.firstLayout.orientation, margins: plan.firstLayout.margins
  }
  const defineName = (name: string, cell: string): GridCraftStep => ({
    command: 'formulas.defineName', params: { name, scope: 'Workbook', refersTo: gridCraftAbsoluteReference(sheet, cell) }
  })
  const setup: GridCraftStep[] = [
    retained ? { command: 'sheet.activate', params: { sheet } } : { command: 'sheet.rename', params: { name: sheet } },
    ...dimensions(widths.map((width, col) => retained?.retained?.columns.has(col) ? null : width), true),
    ...dimensions(heights, false, firstNewRow),
    ...gridCraftHeadingSteps(sheet, grid.cells.filter((cell) => cell.value || cell.runs), grid.merges),
    { command: 'pageLayout.pageSetup', params: retained
      ? { sheet, printArea: layout.nativePrintArea ? null : range, titleRows: layout.titleRows }
      : gridCraftPageSetup(layout, { gridlines: true }) }
  ]
  if (!retained) setup.push(defineName(GRIDCRAFT_SHEET_NAME_MARKER, 'A1'))
  const values = new Map(plan.blocks.flatMap((block) => block.quantities.map(({ index, quantity }) => [index, quantity] as const)))
  const members = items.map((item, index) => {
    const ref = qtyRefs[index]
    const finalCell = ref ? { row: ref.r, column: ref.c } : undefined
    const quantityName = gridCraftFinalName({ id: item.id, sharedSheetId })
    if (ref) setup.push(defineName(quantityName, cellToA1(ref.r, ref.c)))
    return { item, finalCell, quantityName, finalValue: values.get(index) ?? null }
  })
  const combined = await applyGridCraftDetails(retained?.workbook, [plan], [], setup)
  const stored = await storeWorkbook(await workbookBytes(combined))
  const richDescriptions = plan.blocks.some((block) => block.richText) ||
    grid.cells.some(({ runs }) => runs?.some(({ style }) => style.bold || style.italic || style.underline))
  const patches = new Map<string, Partial<ProjectNode>>()
  for (const { item, finalCell, quantityName, finalValue } of members) {
    patches.set(item.id, {
      sharedSheetId, sharedSheetName, finalCell, spreadsheet: undefined,
      gridcraft: { ...stored, measurementVersion: 1, layout, quantityName, finalValue,
        ...(richDescriptions && { richDescriptions: true }) },
      print: { ...(destination ?? items[0]).print, range: undefined, pageSize: layout.pageSize,
        orientation: layout.orientation, repeatHeaderRows: layout.titleRows ? 1 : 0 }
    })
  }
  return patches
}
