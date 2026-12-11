/** Editable Excel export for the Introduction and item documents. */
import type { EestimateProject, ProjectNode } from '../../types/project'
import { nodeDisplayName } from '../../components/nodeVisual'
import {
  buildItemSheetRenderData,
  type ItemMediaItem
} from '../typist-output/itemTypst'
import {
  extractDocumentMedia,
  parseDocumentToTypstData
} from '../typist-output/documentTypst'
import {
  measureImageDimensions,
  sanitizeSheetName,
  splitDataUrl,
  type DetailGrid,
  type GridCell,
  type GridImageInput
} from './detailGrid'
import { buildComponentDetailSheets, type ComponentDetailSheet, type PreparedDetailInput } from './componentExcel'
import { findNode } from '../tree'
import { pxToChars } from './univerResolve'
import { excelPrintSettings, resolveItemExcelDocumentSettings } from './excelDocumentSettings'
import { itemSheetScopeKey } from '../typist-output/itemTypst'
import { PAPER_MM, PX_PER_MM } from '../printRender'

export interface PageExcelPayload {
  name: string
  grid: DetailGrid
  landscape: boolean
}

/**
 * Shared image measurer (DOM decode for true pixel size). Referenced images
 * fail loudly when their bytes or dimensions cannot be resolved. Also used by
 * the component dashboard — single source, not a copy.
 */
export async function measureMediaImages(
  images: ItemMediaItem[],
  shadowFiles: Record<string, string>
): Promise<GridImageInput[]> {
  const out: GridImageInput[] = []
  for (const img of images) {
    const direct = img.previewUrl ? splitDataUrl(img.previewUrl) : null
    const stored = !direct && shadowFiles[img.path] ? splitDataUrl(shadowFiles[img.path], 'image/png') : null
    const parts = direct ?? stored
    if (!parts) {
      throw new Error(`Excel export could not resolve image '${img.path || img.previewUrl || 'unnamed image'}'.`)
    }
    const dims = await measureImageDimensions(`data:${parts.mime};base64,${parts.dataBase64}`)
    if (!dims) {
      throw new Error(`Excel export could not decode image '${img.path || img.previewUrl || 'unnamed image'}'.`)
    }
    out.push({
      relLeftPx: img.relLeftPx ?? img.left ?? 0,
      relTopPx: img.relTopPx ?? img.top ?? 0,
      widthPx: img.width,
      heightPx: img.height,
      origWPx: dims.w,
      origHPx: dims.h,
      dataBase64: parts.dataBase64,
      mime: parts.mime
    })
  }
  return out
}

/** Convert a document page into the input used by the Excel writer. */
export async function preparePageDetailInput(
  node: ProjectNode
): Promise<PreparedDetailInput> {
  const hint = nodeDisplayName(node)
  const documentData = node.documentData ?? (node.document?.trim()
    ? (await import('../univerDocument')).createUniverDocumentData(node)
    : undefined)
  const doc = parseDocumentToTypstData(documentData, node.documentPrintArea, node.documentFinal)
  const media = extractDocumentMedia(node)
  return { kind: 'document', doc, images: await measureMediaImages(media.images, media.shadowFiles), sheetNameHint: hint }
}

function shiftGrid(grid: DetailGrid, rows: number): DetailGrid {
  return {
    cells: grid.cells.map((c) => ({ ...c, r: c.r + rows })),
    merges: grid.merges.map((m) => ({ ...m, r1: m.r1 + rows, r2: m.r2 + rows })),
    colWidthsChars: grid.colWidthsChars,
    ...(grid.colWidthsPx ? { colWidthsPx: grid.colWidthsPx } : {}),
    rowHeightsPt: grid.rowHeightsPt,
    images: grid.images.map((i) => ({ ...i, r: i.r + rows })),
    rowBreaks: grid.rowBreaks.map((b) => b + rows)
  }
}

/** Use the printed page's line width for the editable Introduction. */
function styleIntroduction(
  grid: DetailGrid,
  setup: ReturnType<typeof buildItemSheetRenderData>['setup']
): DetailGrid {
  const paper = PAPER_MM[grid.pageSetup?.paperSize ?? 'A4']
  const width = (setup.flipped ? paper.h : paper.w) - setup.marginLeft - setup.marginRight
  const colCount = grid.colWidthsChars.length
  const columnWidth = Math.min(1785, Math.max(20, Math.floor(width * PX_PER_MM / colCount)))
  const fontName = setup.fontFamily?.[0] ?? 'Times New Roman'
  const bodySize = setup.fontSizePt ?? 11
  const colWidthsPx = grid.colWidthsChars.map(() => columnWidth)
  const rowHeightsPt = [...grid.rowHeightsPt]
  const mergedWidths = new Map(grid.merges.map(({ r1, c1, c2 }) => [`${r1}:${c1}`, c2 - c1 + 1]))
  const cells = grid.cells.map((cell): GridCell => {
    const title = cell.r === 0
    const sizePt = title ? Math.max(18, bodySize * 1.6) : cell.style?.sizePt ?? bodySize
    const style: GridCell['style'] = {
      ...cell.style, fontName, sizePt, wrap: true, valign: 'top',
      align: title ? 'center' : cell.style?.align ?? 'left'
    }
    const runs = cell.runs?.map((run) => ({ ...run, style: { fontName, sizePt, ...run.style } }))
    const text = runs?.map((run) => run.text).join('') ?? String(cell.value ?? '')
    const largestFont = Math.max(sizePt, ...(runs?.map((run) => run.style.sizePt) ?? []))
    const columns = mergedWidths.get(`${cell.r}:${cell.c}`) ?? 1
    const lineLength = Math.max(1, Math.floor((columns * columnWidth - 8) / (largestFont * 0.82)))
    const lines = text.split('\n').reduce((count, line) => count + Math.max(1, Math.ceil(line.length / lineLength)), 0)
    const height = Math.min(409, lines * largestFont * 1.4 + (title ? 12 : 7))
    rowHeightsPt[cell.r] = Math.max(rowHeightsPt[cell.r] ?? 0, height)
    return { ...cell, style, runs }
  })
  return { ...grid, cells, colWidthsPx, colWidthsChars: colWidthsPx.map(pxToChars), rowHeightsPt, hideGridlines: true }
}

/**
 * Build the page payload: identity header rows, then the detail grid, then
 * one signature row per signatory. Header strings come from
 * `buildItemSheetRenderData`, so the Excel header reads exactly what the
 * Typst studio shows. The Introduction can also be exported as a blank
 * document page with its title.
 */
export function buildPageExcelPayload(
  project: EestimateProject,
  node: ProjectNode,
  detail: ComponentDetailSheet | null,
  nameOverride?: string
): PageExcelPayload | null {
  const introduction = node.pageTemplate === 'introduction'
  if (!detail) {
    if (!introduction) return null
    detail = {
      name: 'Introduction', qtyRef: null, landscape: false,
      grid: { cells: [], merges: [], colWidthsChars: [28], rowHeightsPt: [], images: [], rowBreaks: [] }
    }
  }
  const renderData = buildItemSheetRenderData(project, node)
  const width = Math.max(1, detail.grid.colWidthsChars.length)
  const lastCol = width - 1
  const title = introduction ? 'Introduction'
    : renderData.code && !renderData.item.startsWith(renderData.code)
      ? `${renderData.code} — ${renderData.item}`
      : renderData.item
  const hasDescription = Boolean(renderData.description && renderData.description !== renderData.item)
  const header: GridCell[] = [
    { r: 0, c: 0, value: title, style: { bold: true, sizePt: 14 } }
  ]
  const headerMerges: DetailGrid['merges'] = []
  if (introduction && lastCol > 0 && !renderData.unit) {
    headerMerges.push({ r1: 0, c1: 0, r2: 0, c2: lastCol })
  } else if (lastCol > 0) {
    if (lastCol > 1) headerMerges.push({ r1: 0, c1: 0, r2: 0, c2: lastCol - 1 })
    header.push({ r: 0, c: lastCol, value: renderData.unit ? `Unit: ${renderData.unit}` : '', style: { align: 'right' } })
  } else if (renderData.unit) {
    header[0]!.value = `${title}    Unit: ${renderData.unit}`
  }
  let detailOffset = 2
  if (hasDescription) {
    const rich = (renderData.descriptionRuns ?? []).filter((run) => run.text)
    header.push(rich.length
      ? {
          r: 1,
          c: 0,
          style: { wrap: true },
          runs: rich.map((run) => ({
            text: run.text,
            style: { bold: run.bold, italic: run.italic, underline: run.underline }
          }))
        }
      : { r: 1, c: 0, value: renderData.description, style: { wrap: true } })
    if (lastCol > 0) headerMerges.push({ r1: 1, c1: 0, r2: 1, c2: lastCol })
    detailOffset = 3
  }
  const shifted = shiftGrid(detail.grid, detailOffset)
  const contentMax = Math.max(
    detailOffset - 1,
    ...shifted.cells.map((c) => c.r),
    ...shifted.merges.map((m) => m.r2),
    ...shifted.images.map((i) => i.r)
  )
  const sigStart = contentMax + 3
  const sigCells: GridCell[] = []
  const sigMerges: DetailGrid['merges'] = []
  const signatureGroups = renderData.signature.length > width
    ? Array.from({ length: width }, (_, column) => ({
        column,
        signatures: renderData.signature.filter((_, index) => index % width === column)
      })).filter((group) => group.signatures.length)
    : renderData.signature.map((signature, index) => ({
        column: Math.floor(index * width / renderData.signature.length),
        signatures: [signature]
      }))
  signatureGroups.forEach((group, i) => {
    const c1 = group.column
    const c2 = renderData.signature.length > width
      ? c1
      : Math.max(c1, Math.floor((i + 1) * width / signatureGroups.length) - 1)
    sigCells.push({
      r: sigStart,
      c: c1,
      value: group.signatures
        .map((sig) => sig.office ? `${sig.designation} — ${sig.office}` : sig.designation)
        .join('     '),
      style: { bold: true, align: 'center', wrap: true },
      border: { top: { style: 'thin', colorRgb: '273B47' } }
    })
    if (c2 > c1) sigMerges.push({ r1: sigStart, c1, r2: sigStart, c2 })
  })
  const rowHeightsPt: Array<number | null> = [22]
  if (hasDescription) rowHeightsPt.push(null)
  rowHeightsPt.push(8, ...detail.grid.rowHeightsPt)
  while (rowHeightsPt.length <= sigStart) rowHeightsPt.push(null)
  if (renderData.signature.length) rowHeightsPt[sigStart] = 34
  const grid: DetailGrid = {
    cells: [...header, ...shifted.cells, ...sigCells],
    merges: [...headerMerges, ...shifted.merges, ...sigMerges],
    colWidthsChars: detail.grid.colWidthsChars,
    rowHeightsPt,
    images: shifted.images,
    rowBreaks: shifted.rowBreaks,
    pageSetup: {
      paperSize: renderData.setup.paper === 'a2'
        ? 'A2'
        : renderData.setup.paper === 'a3'
          ? 'A3'
          : renderData.setup.paper === 'us-letter'
            ? 'Letter'
            : renderData.setup.paper === 'us-legal'
              ? 'Legal'
              : 'A4',
      marginsMm: {
        top: renderData.setup.marginTop,
        right: renderData.setup.marginRight,
        bottom: renderData.setup.marginBottom,
        left: renderData.setup.marginLeft
      }
    }
  }
  return {
    name: nameOverride ?? (introduction ? 'Introduction' : detail.name),
    landscape: renderData.setup.flipped,
    grid: introduction ? styleIntroduction(grid, renderData.setup) : grid
  }
}

export function pageExcelFileName(projectName: string, pageName: string): string {
  const clean = (value: string): string => value.replace(/[\\/:*?"<>|]/g, '').trim() || 'Estimate'
  return `${clean(projectName)} — ${clean(pageName)}.xlsx`
}

/** Stable project-book tab name; the node suffix prevents equal page titles colliding. */
export function projectPageSheetName(node: ProjectNode): string {
  if (node.pageTemplate === 'introduction') return 'Introduction'
  const suffix = `_P${node.id.replace(/[^A-Za-z0-9]/g, '').slice(-6) || 'page'}`
  const base = sanitizeSheetName(`Page_${nodeDisplayName(node)}`)
  return `${base.slice(0, Math.max(1, 31 - suffix.length))}${suffix}`
}

/** Shared standalone/project preparation path for one explicit page node. */
export async function preparePageExcelPayload(
  project: EestimateProject,
  node: ProjectNode,
  nameOverride?: string
): Promise<PageExcelPayload | null> {
  const details = buildComponentDetailSheets([await preparePageDetailInput(node)])
  return buildPageExcelPayload(project, node, details[0] ?? null, nameOverride)
}

/**
 * Export one page/item node through the `page` workbook: fresh tree lookup,
 * detail prep, payload, compile, save. Used by Introduction and item documents.
 */
export async function exportItemNodeExcel(project: EestimateProject, node: ProjectNode): Promise<void> {
  const sheet = findNode(project.root, node.id) ?? node
  const payload = await preparePageExcelPayload(project, sheet)
  if (!payload) throw new Error('This item has no printable content to export.')
  const result = await window.api.excel.compile({
    kind: 'page', preferPath: true, page: payload,
    printSettings: excelPrintSettings(resolveItemExcelDocumentSettings(project, itemSheetScopeKey(sheet), sheet))
  })
  if (!result || !result.ok || !result.filePath) {
    throw new Error(result?.error || 'Excel engine did not return a workbook path.')
  }
  if (typeof window.api.export.workbook !== 'function') {
    throw new Error('Excel export channel is unavailable.')
  }
  await window.api.export.workbook(
    '',
    pageExcelFileName(project.meta.name, sheet.name).replace(/\.xlsx$/i, ''),
    undefined,
    { sourcePath: result.filePath }
  )
}
