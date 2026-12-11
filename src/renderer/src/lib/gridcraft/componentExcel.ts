import type { EestimateProject, PaperSize, ProjectNode } from '../../types/project'
import type { ComponentDetailedSheet } from '../excel-output/componentExcel'
import type { PreparedComponentExcel } from '../excel-output/componentDetailPrep'
import { sanitizeSheetName, type GridCell } from '../excel-output/detailGrid'
import { cellToA1 } from '../finalNumber'
import { restoreExcelRichText, type RichTextSource } from './excelRichText'
import type { ExcelObjectSource } from './excelObjects'
import { decodeGridCraftSheetDimensions, EXCEL_ROW_LIMIT, gridCraftExcelHeading } from './itemExcel'
import { DEFAULT_GRIDCRAFT_PAGE_SIZE, gridCraftFinalName, gridCraftSavedCell, prepareGridCraftWorkbook, readGridCraftCell, readGridCraftQuantity, readGridCraftRange, type GridCraftCell, type GridCraftInspection, type GridCraftLayout } from './layout'
import { runGridCraft, workbookSource, type GridCraftStep, type GridCraftWorkbookSource } from './native'
import { hasGridCraftMeasurements, isMultiItemSheet, resolveMeasurementSource, usesGridCraftMeasurement } from './scope'

export const GRIDCRAFT_DETAIL_NAME = 'Detailed Estimate'
const DEFAULT_MARGINS_MM = { top: 20, right: 15, bottom: 20, left: 25 }

interface MeasurementSource {
  item: ProjectNode
  layout: GridCraftLayout
  workbook: GridCraftWorkbookSource
  sheet: string
  lastRow: number
  lastColumn: number
  quantities: Array<{ index: number; final: GridCraftCell; quantity: number | null }>
  dimensions: ReturnType<typeof decodeGridCraftSheetDimensions>
  names: GridCraftInspection['names']
  includeHeading: boolean
  drawings: boolean
  richText?: RichTextSource
  workbookTableNames: string[]
  workbookNameKeys: string[]
}

interface DetailGroup {
  sharedSheetId?: string
  pageSize: PaperSize
  orientation: GridCraftLayout['orientation']
  measurements: MeasurementSource[]
}

interface ItemBlock {
  name: string
  workbook: GridCraftWorkbookSource
  sheet: string
  offset: number
  lastRow: number
  lastColumn: number
  quantities: Array<{ index: number; final: { r: number; c: number }; quantity: number | null }>
  hiddenRows: number[]
  hasCustomNames: boolean
  drawings: boolean
  tableNames: string[]
  nameKeys: string[]
  retained?: { names: GridCraftInspection['names']; columns: ReadonlySet<number>; tableNames: string[] }
  richText?: RichTextSource
}

export interface GridCraftDetailPlan {
  firstLayout: GridCraftLayout
  sharedSheetId?: string
  pageSize: PaperSize
  detailed: ComponentDetailedSheet
  blocks: ItemBlock[]
}

function customNames(inspection: GridCraftInspection) {
  return inspection.names.filter(({ name }) =>
    !/^_EEstimate(?:MeasurementSheet$|FinalQuantity(?:_|$))|^(?:_xlnm\.)?(?:Print_Area|Print_Titles|_FilterDatabase)$/i.test(name))
}

function lastCoveredLine(start: number, pixels: number, sizes: MeasurementSource['dimensions']['rows'], defaultSize: number, limit: number) {
  let line = start
  while (line < limit - 1) {
    const dimension = sizes[line]
    const size = dimension?.hidden ? 0 : dimension?.size ?? defaultSize
    if (pixels <= size) break
    pixels -= size
    line++
  }
  return line
}

/** Reserve worksheet positions for measurements with the same paper and orientation. */
export async function planGridCraftDetailSheets(
  name: string,
  project: EestimateProject,
  parts: Pick<PreparedComponentExcel, 'directNodes'>,
  { marginsMm = DEFAULT_MARGINS_MM, existingSharedSheets, merge = false, destinationId }: {
    marginsMm?: typeof DEFAULT_MARGINS_MM
    existingSharedSheets?: ReadonlyMap<string, string>
    merge?: boolean
    destinationId?: string
  } = {}
): Promise<GridCraftDetailPlan[]> {
  const workbooks = new Map<string, Array<{ item: ProjectNode; index: number }>>()
  for (const [index, node] of parts.directNodes.entries()) {
    if (!usesGridCraftMeasurement(node)) continue
    if (node.sharedSheetId && existingSharedSheets?.has(node.sharedSheetId)) continue
    const item = resolveMeasurementSource(project.root, node)
    if (!merge && !hasGridCraftMeasurements(item)) continue
    const key = item.sharedSheetId ?? item.id
    const members = workbooks.get(key) ?? []
    members.push({ item, index })
    workbooks.set(key, members)
  }

  const groups = new Map<string, DetailGroup>()
  for (const members of workbooks.values()) {
    const item = members[0].item
    const label = item.sharedSheetName || item.itemCode || item.name
    const { workbook, layout, finalCell, finalValue } = await prepareGridCraftWorkbook(item)
    const { results } = await runGridCraft({ workbook, steps: [{ command: 'document.inspect' }, {
      command: 'file.saveBytes', params: { format: 'json' }
    }] })
    const inspection = results.find((row) => row.command === 'document.inspect')?.result as GridCraftInspection | undefined
    const sheet = inspection?.sheets.find((candidate) => candidate.name === layout.sheet)
    if (!inspection || !sheet) throw new Error(`GridCraft could not find the measurements for ${label}.`)
    const retained = !!destinationId && item.sharedSheetId === destinationId
    if (!retained && inspection.sheets.some((candidate) => candidate.name !== layout.sheet && candidate.usedRange)) {
      throw new Error(`${label} has content on more than one worksheet. Move it onto the measurement sheet before combining.`)
    }

    const finals = members.flatMap(({ item: member, index }) => {
      const fallback = member.id === item.id ? finalCell : member.finalCell
      const final = gridCraftSavedCell(inspection, layout.sheet, fallback, gridCraftFinalName(member))
      if (!final) {
        if (merge) return []
        throw new Error(`Set the final quantity for ${member.itemCode || member.name} before exporting the estimate.`)
      }
      return [{ final, index, member }]
    })
    let quantities: MeasurementSource['quantities']
    if (item.sharedSheetId || merge) {
      const reads = finals.length ? await runGridCraft({ workbook, steps: finals.map(({ final }) => ({
        command: 'sheet.read', params: { sheet: layout.sheet, range: cellToA1(final.row, final.column) }
      })) }) : { results: [] }
      quantities = finals.map(({ final, index, member }, i) => {
        const result = reads.results[i]?.result as { values?: unknown[][] } | undefined
        const quantity = readGridCraftQuantity(result?.values?.[0]?.[0])
        if (!merge && quantity === null) throw new Error(`Set a numeric final quantity for ${member.itemCode || member.name} before exporting the estimate.`)
        return { final, index, quantity }
      })
    } else {
      if (!merge && finalValue === null) throw new Error(`Set a numeric final quantity for ${label} before exporting the estimate.`)
      quantities = finals.map(({ final, index }) => ({ final, index, quantity: finalValue }))
    }

    const dimensions = decodeGridCraftSheetDimensions(results.find((row) => row.command === 'file.saveBytes')?.result, layout.sheet)
    const drawings = Boolean(dimensions.charts?.length || dimensions.images?.length || dimensions.shapes?.length)
    const used = readGridCraftRange(sheet.usedRange)
    const printed = readGridCraftRange(layout.range)
    let lastRow = Math.max(printed?.end.row ?? 0, used?.end.row ?? 0, ...quantities.map(({ final }) => final.row))
    let lastColumn = Math.max(printed?.end.column ?? 0, used?.end.column ?? 0, ...quantities.map(({ final }) => final.column))
    const include = (row: number, column: number) => {
      lastRow = Math.max(lastRow, row)
      lastColumn = Math.max(lastColumn, column)
    }
    for (const address of sheet.merges) {
      const end = readGridCraftRange(address)?.end
      if (end) include(end.row, end.column)
    }
    if (merge) {
      const unsupported = [
        dimensions.tables?.some((table) => table.table_type || table.connection_id != null) && 'externally linked tables',
        dimensions.cond_formats?.length && 'conditional formatting', dimensions.sparklines?.length && 'sparklines',
        dimensions.pivots?.length && 'pivot tables', dimensions.slicers?.length && 'slicers',
        dimensions.controls?.length && 'form controls', dimensions.autofilter && 'a sheet filter',
        dimensions.protection && 'sheet protection'
      ].filter(Boolean)
      if (!retained && unsupported.length) throw new Error(`${label} contains ${unsupported.join(', ')} that GridCraft cannot move into the shared sheet.`)
      for (const address of [...Object.keys(dimensions.comments ?? {}), ...Object.keys(dimensions.hyperlinks ?? {})]) {
        const cell = readGridCraftCell(address)
        if (cell) include(cell.row, cell.column)
      }
      for (const [cell] of dimensions.cell_pictures ?? []) include(cell.row, cell.col)
      for (const rule of dimensions.validations ?? []) {
        for (const { end } of rule.ranges) include(end.row, end.col)
      }
      if (retained) {
        for (const spark of dimensions.sparklines ?? []) include(spark.cell.row, spark.cell.col)
      }
    }
    for (const table of dimensions.tables ?? []) include(table.range.end.row, table.range.end.col)
    for (const collection of [dimensions.charts, dimensions.images, dimensions.shapes, dimensions.controls, dimensions.slicers]) {
      for (const { anchor } of collection ?? []) {
        include(lastCoveredLine(anchor.cell.row, anchor.dy + anchor.height, dimensions.rows, dimensions.default_row_height, EXCEL_ROW_LIMIT),
          lastCoveredLine(anchor.cell.col, anchor.dx + anchor.width, dimensions.cols, dimensions.default_col_width, 16384))
      }
    }
    const pageSize = layout.pageSize ?? DEFAULT_GRIDCRAFT_PAGE_SIZE
    const { orientation } = layout
    const sharedSheetId = isMultiItemSheet(project.root, item) ? item.sharedSheetId : undefined
    const key = merge ? name : sharedSheetId ?? `${pageSize} ${orientation}`
    const group: DetailGroup = groups.get(key) ?? { sharedSheetId: merge ? undefined : sharedSheetId, pageSize, orientation, measurements: [] }
    const doc = item.gridcraft
    const source: MeasurementSource = {
      item, layout, workbook, sheet: layout.sheet, lastRow, lastColumn, quantities, dimensions, drawings,
      names: merge ? customNames(inspection) : [], includeHeading: !sharedSheetId,
      workbookTableNames: inspection.sheets.flatMap((sheet) => sheet.tables?.map((table) => table.name) ?? []),
      workbookNameKeys: inspection.names.map(({ name }) => name.toLowerCase()),
      ...(doc?.richDescriptions && { richText: { workbook: workbookSource(doc), sheet: doc.layout?.sheet ?? layout.sheet } })
    }
    if (retained) {
      group.measurements.unshift(source)
      group.pageSize = pageSize
      group.orientation = orientation
    } else group.measurements.push(source)
    groups.set(key, group)
  }

  const mixedLayouts = Array.from(groups.values()).filter((group) => !group.sharedSheetId).length > 1
  return Array.from(groups.values(), (group) => {
    const suffix = mixedLayouts ? ` ${group.pageSize} ${group.orientation === 'landscape' ? 'Landscape' : 'Portrait'}` : ''
    const base = suffix && name === GRIDCRAFT_DETAIL_NAME ? 'Details' : name
    const sheetName = group.sharedSheetId
      ? sanitizeSheetName(`Shared ${group.sharedSheetId.slice(-8)} ${group.measurements[0].item.sharedSheetName || 'Measurements'}`)
      : sanitizeSheetName(`${base.slice(0, 31 - suffix.length).trimEnd()}${suffix}`)
    return planDetailGroup(destinationId ? group.measurements[0].sheet : sheetName, project, group, parts.directNodes.length, marginsMm, destinationId)
  })
}

function planDetailGroup(
  name: string,
  project: EestimateProject,
  { pageSize, orientation, measurements, sharedSheetId }: DetailGroup,
  itemCount: number,
  marginsMm: typeof DEFAULT_MARGINS_MM,
  destinationId?: string
): GridCraftDetailPlan {
  const widths: number[] = []
  for (const { lastColumn, dimensions } of measurements) {
    for (let col = 0; col <= lastColumn; col++) {
      const dimension = dimensions.cols[col]
      const width = dimension?.hidden ? 0 : dimension?.size ?? dimensions.default_col_width
      widths[col] = Math.max(widths[col] ?? 0, width)
    }
  }
  const retained = destinationId ? measurements[0] : undefined
  const retainedColumns = new Set<number>()
  if (retained) {
    for (let col = 0; col < widths.length; col++) {
      const dim = retained.dimensions.cols[col]
      if (dim || col <= retained.lastColumn) {
        retainedColumns.add(col)
        widths[col] = dim?.hidden ? 0 : dim?.size ?? retained.dimensions.default_col_width
      }
    }
  }
  if (!sharedSheetId && widths.length < 2) widths.push(128)
  const lastCol = widths.length - 1
  const width = widths.reduce((sum, column) => sum + column, 0)
  const heights: number[] = []
  const firstNewRow = retained ? retained.lastRow + 1 : 0
  const grid: ComponentDetailedSheet['grid'] = {
    cells: [], merges: [], images: [], rowBreaks: [], rowHeightsPt: heights,
    colWidthsPx: widths, colWidthsChars: widths.map((column) => column / 7),
    pageSetup: { paperSize: pageSize, marginsMm }
  }
  const qtyRefs: ComponentDetailedSheet['qtyRefs'] = Array.from({ length: itemCount }, () => null)
  const blocks: ItemBlock[] = []
  for (const source of measurements) {
    const { item, workbook, sheet, lastRow, lastColumn, quantities, dimensions, names } = source
    if (source.includeHeading && source !== retained) {
      const heading = gridCraftExcelHeading(project, item, firstNewRow + heights.length, 0, lastCol, width)
      grid.cells.push(...heading.cells)
      grid.merges.push(...heading.merges)
      heights.push(...heading.heights)
    }
    const offset = source === retained ? 0 : firstNewRow + heights.length
    if (lastRow + offset >= EXCEL_ROW_LIMIT) throw new Error('The combined measurements exceed the Excel row limit.')
    const hiddenRows: number[] = []
    if (source !== retained) {
      for (let row = 0; row <= lastRow; row++) {
        const dimension = dimensions.rows[row]
        if (dimension?.hidden) hiddenRows.push(offset + row + 1)
        heights.push((dimension?.size ?? dimensions.default_row_height) * 72 / 96)
      }
    }
    heights.push(10)
    const shifted = quantities.map(({ index, final, quantity }) => {
      const cell = { r: final.row + offset, c: final.column }
      qtyRefs[index] = cell
      return { index, final: cell, quantity }
    })
    blocks.push({ name: item.sharedSheetName || item.itemCode || item.name, workbook, sheet, offset,
      lastRow, lastColumn, quantities: shifted, hiddenRows, hasCustomNames: names.length > 0, drawings: source.drawings,
      tableNames: dimensions.tables?.map((table) => table.name) ?? [], nameKeys: source.workbookNameKeys,
      ...(source.richText && { richText: { ...source.richText, rowOffset: offset } }),
      ...(source === retained && { retained: { names, columns: retainedColumns, tableNames: source.workbookTableNames } }) })
  }
  heights.pop()
  // Reserve the last body row for the existing writer's signature placement and print area.
  grid.cells.push({ r: firstNewRow + heights.length - 1, c: lastCol, value: '' })
  return { firstLayout: measurements[0].layout, pageSize, sharedSheetId, detailed: { name, grid, landscape: orientation === 'landscape', qtyRefs }, blocks }
}

/** Native row insertion updates fixed and relative addresses before the cross-workbook copy. */
export async function applyGridCraftDetails(
  base: GridCraftWorkbookSource | undefined,
  plans: GridCraftDetailPlan[],
  otherSheets: Array<{ name: string; cells: GridCell[] }> = [],
  setup: GridCraftStep[] = []
): Promise<string> {
  const sources: Record<string, GridCraftWorkbookSource> = {}
  const transferredNames = new Map<string, string>()
  const retained = plans[0]?.blocks.find((block) => block.retained)
  for (const { name, refersTo } of retained?.retained?.names ?? []) transferredNames.set(name.toLowerCase(), refersTo)
  const blocks = plans.flatMap((plan) => plan.blocks)
  const occupiedTableNames = new Set([...blocks.flatMap((block) => block.nameKeys),
    ...(retained?.retained?.tableNames ?? []).map((name) => name.toLowerCase())])
  if (base && !retained && blocks.some((block) => block.tableNames.length)) {
    const { results } = await runGridCraft({ workbook: base, steps: [{ command: 'document.inspect' }] })
    const book = results[0].result as GridCraftInspection
    for (const { name } of book.names) occupiedTableNames.add(name.toLowerCase())
    for (const sheet of book.sheets) {
      for (const { name } of sheet.tables ?? []) occupiedTableNames.add(name.toLowerCase())
    }
  }
  let sourceCount = 0
  const steps: GridCraftStep[] = [...setup]
  const objectSources: ExcelObjectSource[] = []
  const checkSteps: GridCraftStep[] = []
  const checks: Array<{ name: string; quantity: number | null }> = []
  for (const { detailed, blocks } of plans) {
    const sheet = detailed.name
    for (const block of blocks) {
      if (block === retained) continue
      const id = `item-${++sourceCount}`
      sources[id] = block.workbook
      const shift: GridCraftStep[] = [{ command: 'sheet.activate', params: { sheet: block.sheet } }]
      if (block.sheet !== sheet) shift.push({ command: 'sheet.rename', params: { sheet: block.sheet, name: sheet } })
      if (block.offset) shift.push({ command: 'home.insertRows', params: { rows: `1:${block.offset}` } })
      const sourceTableNames = new Set(block.tableNames.map((name) => name.toLowerCase()))
      for (const table of block.tableNames) {
        let name = table
        for (let index = 2; occupiedTableNames.has(name.toLowerCase()) || (name !== table && sourceTableNames.has(name.toLowerCase())); index++) {
          const suffix = `_${index}`
          name = table.slice(0, 255 - suffix.length) + suffix
        }
        // A table rename updates structured references and chart formulas before the range is copied.
        if (name !== table) shift.push({ command: 'table.rename', params: { table, name } })
        occupiedTableNames.add(name.toLowerCase())
      }
      const tables = block.tableNames.length > 0
      const carryObjects = block.drawings || tables
      const shifted = carryObjects || block.hasCustomNames
        ? await runGridCraft({ workbook: block.workbook, steps: [...shift, { command: 'document.inspect' }], save: carryObjects })
        : undefined
      if (block.hasCustomNames && shifted) {
        const names = customNames(shifted.results.at(-1)!.result as GridCraftInspection)
        for (const { name, refersTo, scope } of names) {
          const key = name.toLowerCase()
          if (transferredNames.has(key) && transferredNames.get(key) !== refersTo) {
            throw new Error(`The selected sheets use “${name}” for different named ranges. Rename one of the ranges and merge again.`)
          }
          if (!transferredNames.has(key)) {
            steps.push({ command: 'formulas.defineName', params: { name, refersTo, scope: scope === null ? 'Workbook' : sheet } })
            transferredNames.set(key, refersTo)
          }
        }
      }
      if (carryObjects) {
        if (!shifted?.workbook) throw new Error(`GridCraft could not move the objects on ${block.name}.`)
        sources[id] = shifted.workbook
        objectSources.push({ workbook: shifted.workbook, sheet, label: block.name, rowOffset: block.offset, drawings: block.drawings, tables })
      }
      steps.push({ command: 'file.open', params: { path: `$source:${id}` } }, ...(carryObjects ? [] : shift))
      if (tables && block.hiddenRows.length) {
        // Copy all rows, including the rows hidden by an applied table filter.
        steps.push({ command: 'home.unhideRows', params: { rows: `${block.offset + 1}:${block.offset + block.lastRow + 1}` } })
      }
      const first = cellToA1(block.offset, 0)
      const last = cellToA1(block.offset + block.lastRow, block.lastColumn)
      steps.push({ command: 'edit.copy', params: { range: `${first}:${last}` } },
        { command: 'window.activate', params: { index: 0 } },
        { command: 'sheet.activate', params: { sheet } },
        { command: 'edit.paste', params: { at: first } })
      // The paste has copied the source cells. Keep only the destination for the next item.
      steps.push({ command: 'window.activate', params: { index: 1 } },
        { command: 'file.close', params: { document: true, force: true } })
      for (const row of block.hiddenRows) steps.push({ command: 'home.hideRows', params: { rows: `${row}:${row}` } })
    }
  }
  // Check the finished workbook, after all blocks exist, for references that would change a quantity.
  for (const { detailed, blocks } of plans) {
    for (const block of blocks) {
      for (const { final, quantity } of block.quantities) {
        checks.push({ name: block.name, quantity })
        checkSteps.push({ command: 'sheet.read', params: {
          sheet: detailed.name, range: cellToA1(final.r, final.c)
        } })
      }
    }
  }
  steps.push({ command: 'sheet.activate', params: { sheet: retained?.sheet ?? 0 } })
  if (!base) steps.push({ command: 'edit.goTo', params: { reference: 'A1' } })
  if (!objectSources.length) steps.push(...checkSteps)
  let { workbook, results } = await runGridCraft({ workbook: base, sources, steps, save: true })
  if (workbook && objectSources.length) {
    const { transferExcelObjects } = await import('./excelObjects')
    const withObjects = await transferExcelObjects(workbook, objectSources)
    const checked = await runGridCraft({ workbook: withObjects, steps: checkSteps, save: true })
    workbook = checked.workbook
    results = checked.results
  }
  if (!workbook) throw new Error('GridCraft did not return the combined workbook.')
  const values = results.filter((result) => result.command === 'sheet.read')
  checks.forEach((block, index) => {
    const got = (values[index]?.result as { values?: unknown[][] } | undefined)?.values?.[0]?.[0]
    const actual = readGridCraftQuantity(got)
    if (actual === null || block.quantity === null ? actual !== block.quantity :
        Math.abs(actual - block.quantity) > 1e-9 * Math.max(1, Math.abs(block.quantity))) {
      throw new Error(`The combined workbook changed ${block.name}'s final quantity. Check formulas that use full columns, named ranges or another worksheet.`)
    }
  })
  const details = plans.map(({ detailed, blocks }) => ({
    name: detailed.name, cells: detailed.grid.cells, sources: blocks.flatMap(({ richText }) => richText ? [richText] : [])
  }))
  return restoreExcelRichText(workbook, [...otherSheets, ...details])
}
