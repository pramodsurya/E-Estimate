import { convertFileSrc } from '@tauri-apps/api/core'
import { PDFDocument, type PDFPage } from 'pdf-lib'
import type { EestimateProject, ProjectNode } from '../../types/project'
import type { RateAnalysisRecipe } from '../../types/rateAnalysis'
import { sortScheduleItems } from '../itemOrder'
import { auditPrintContent, auditShadowFiles, preparePrintAudit, type PrintIssue } from '../typist-output/printContentAudit'
import { assembleComponentPrintWithItems } from '../typist-output/projectPrintBook'
import { prepareBundCompileInputs } from '../typist-output/bund/bundCompileWorker'
import { gridCraftPageSetup, prepareGridCraftWorkbook, sameGridCraftMargins, type GridCraftLayout } from './layout'
import { runGridCraft, type GridCraftStep, type GridCraftWorkbookSource } from './native'
import { componentGridCraftItems as measurementItems, isMultiItemSheet, resolveMeasurementSource } from './scope'
import { compileGridCraftMasterPage, POINTS_PER_INCH as INCH_IN_POINTS, type GridCraftMasterPage } from './masterPage'

const ITEM_GAP_PT = 16

interface CellRange {
  firstColumn: string
  lastColumn: string
  firstRow: number
  lastRow: number
}

interface DetailTail {
  page: PDFPage
  bodyBottom: number
  layout: GridCraftLayout
  canPack: boolean
}

function cellRange(value: string): CellRange {
  const match = /^\$?([a-z]+)\$?(\d+)(?::\$?([a-z]+)\$?(\d+))?$/i.exec(value)
  if (!match) throw new Error(`GridCraft returned an invalid print range “${value}”.`)
  return {
    firstColumn: match[1]!.toUpperCase(),
    firstRow: Number(match[2]),
    lastColumn: (match[3] ?? match[1]!).toUpperCase(),
    lastRow: Number(match[4] ?? match[2])
  }
}

function pdfBytes(base64: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
}

function pageRanges(result: unknown): string[] {
  if (!result || typeof result !== 'object' || !('pageList' in result) || !Array.isArray(result.pageList)) {
    throw new Error('GridCraft did not return its print pagination.')
  }
  return result.pageList.map((page) => {
    if (typeof page?.range !== 'string') throw new Error('GridCraft returned a page without a print range.')
    return page.range
  })
}

function verifyLastPage(ranges: string[], expected: string): void {
  const last = ranges.at(-1)
  if (!last) throw new Error('GridCraft did not return any print pages.')
  const lastPage = cellRange(last)
  const end = cellRange(expected)
  if (lastPage.lastRow !== end.lastRow || lastPage.lastColumn !== end.lastColumn) {
    throw new Error(`GridCraft pagination ended at ${last} before the end of print range ${expected}.`)
  }
}

function canPackPageSettings(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false
  const settings = result as Record<string, unknown>
  // Running headers and footers belong to a separate page. Keep their numbering and layout together.
  return settings.center_v === false && (settings.fit_to === null ||
      (Array.isArray(settings.fit_to) && settings.fit_to[1] === 0)) &&
    ['header', 'footer', 'first_header', 'first_footer', 'even_header', 'even_footer']
      .every((key) => settings[key] === '')
}

async function readBodyBottom(bytes: Uint8Array<ArrayBuffer>, layout: GridCraftLayout): Promise<number> {
  const [{ GlobalWorkerOptions, getDocument }, { default: workerUrl }] = await Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url')
  ])
  GlobalWorkerOptions.workerSrc = workerUrl
  // PDF.js transfers its input to the worker. Keep the caller's bytes available for vector embedding.
  const task = getDocument({ data: bytes.slice(), isEvalSupported: false })
  try {
    const pdf = await task.promise
    const page = await pdf.getPage(pdf.numPages)
    const scale = 2
    const viewport = page.getViewport({ scale })
    const canvas = document.createElement('canvas')
    canvas.width = Math.ceil(viewport.width)
    canvas.height = Math.ceil(viewport.height)
    const context = canvas.getContext('2d', { willReadFrequently: true })
    if (!context) throw new Error('Could not measure the printed GridCraft page.')
    await page.render({ canvasContext: context, viewport, background: '#ffffff' }).promise
    const top = Math.max(0, Math.floor(layout.margins.top * INCH_IN_POINTS * scale) - 2)
    const bottom = Math.min(canvas.height, Math.ceil(viewport.height - layout.margins.bottom * INCH_IN_POINTS * scale) + 2)
    const pixels = context.getImageData(0, top, canvas.width, bottom - top).data
    const stride = canvas.width * 4
    // Only the last printed page needs measuring. The PDF itself remains vector artwork.
    for (let y = bottom - top - 1; y >= 0; y -= 1) {
      for (let i = y * stride; i < (y + 1) * stride; i += 4) {
        if (pixels[i]! < 250 || pixels[i + 1]! < 250 || pixels[i + 2]! < 250) return (top + y + 1) / scale
      }
    }
    return layout.margins.top * INCH_IN_POINTS
  } finally {
    await task.destroy()
  }
}

function activate(layout: GridCraftLayout): GridCraftStep {
  return { command: 'sheet.activate', params: { sheet: layout.sheet } }
}

function printPreview(range: string): GridCraftStep {
  return { command: 'file.printPreview', params: { sheets: 'active', range } }
}

function printPdf(range: string | undefined, name: string): GridCraftStep {
  return { command: 'file.exportPdf', params: { sheets: 'active', path: `$pdf:${name}`, ...(range && { range }) } }
}

function measurementPageSetup(layout: GridCraftLayout, top = layout.margins.top): GridCraftStep {
  return { command: 'pageLayout.pageSetup', params: gridCraftPageSetup(layout, { margins: { ...layout.margins, top } }) }
}

function canSharePage(tail: DetailTail, layout: GridCraftLayout): boolean {
  return tail.canPack && tail.layout.pageSize === layout.pageSize && tail.layout.orientation === layout.orientation &&
    sameGridCraftMargins(tail.layout.margins, layout.margins)
}

async function appendNormalDetail(
  target: PDFDocument,
  workbook: GridCraftWorkbookSource,
  layout: GridCraftLayout,
  range: string,
  measureTail: boolean
): Promise<DetailTail> {
  const { results, pdfs } = await runGridCraft({
    workbook,
    steps: [activate(layout), measurementPageSetup(layout), printPreview(range), printPdf(range, 'detail')],
    pdfs: ['detail']
  })
  const ranges = pageRanges(results.find((step) => step.command === 'file.printPreview')?.result)
  verifyLastPage(ranges, range)
  if (!pdfs.detail) throw new Error('GridCraft did not return the measurement PDF.')
  const bytes = pdfBytes(pdfs.detail)
  const source = await PDFDocument.load(bytes)
  if (source.getPageCount() !== ranges.length) throw new Error('GridCraft exported a different page count from its print layout.')
  const pages = await target.copyPages(source, source.getPageIndices())
  for (const page of pages) target.addPage(page)
  const last = pages[pages.length - 1]!
  const canPack = measureTail && canPackPageSettings(results.find((step) => step.command === 'pageLayout.pageSetup')?.result)
  return { page: last, bodyBottom: canPack ? await readBodyBottom(bytes, layout) : 0, layout, canPack }
}

async function appendFirstBand(
  target: PDFDocument,
  tail: DetailTail | null,
  workbook: GridCraftWorkbookSource,
  layout: GridCraftLayout,
  master: GridCraftMasterPage | null,
  measureTail: boolean
): Promise<DetailTail | null> {
  if (tail && !canSharePage(tail, layout)) return null
  const headerTop = tail ? tail.bodyBottom + ITEM_GAP_PT : layout.margins.top * INCH_IN_POINTS
  const top = headerTop + (master?.height ?? 0)
  const bottom = layout.margins.bottom * INCH_IN_POINTS
  if (tail && tail.page.getHeight() - bottom - top < 36) return null

  const setup = measurementPageSetup(layout, top / INCH_IN_POINTS)
  const { results } = await runGridCraft({ workbook, steps: [activate(layout), setup, printPreview(layout.range)] })
  const canPack = canPackPageSettings(results.find((step) => step.command === setup.command)?.result)
  if (tail && !canPack) return null
  const first = pageRanges(results.find((step) => step.command === 'file.printPreview')?.result)[0]
  if (!first) throw new Error('GridCraft did not return the first measurement page.')
  const complete = cellRange(layout.range)
  const band = cellRange(first)
  // Keep the description and the first measurement row with any repeated worksheet heading.
  const titleEnd = layout.titleRows ? Number(layout.titleRows.split(':').at(-1)) : 0
  const firstData = Math.min(complete.lastRow, Math.max(complete.firstRow, titleEnd + 1))
  if (tail && (band.firstColumn !== complete.firstColumn || band.lastColumn !== complete.lastColumn || band.lastRow < firstData)) return null
  const firstRange = `${complete.firstColumn}${band.firstRow}:${complete.lastColumn}${band.lastRow}`

  const { pdfs } = await runGridCraft({
    workbook,
    steps: [activate(layout), setup, printPdf(firstRange, 'first')],
    pdfs: ['first']
  })
  if (!pdfs.first) throw new Error('GridCraft did not return the first measurement page.')
  const bytes = pdfBytes(pdfs.first)
  const source = await PDFDocument.load(bytes)
  const firstPage = source.getPage(0)
  let firstTarget: PDFPage
  let lastTarget: PDFPage
  if (tail) {
    const pageHeight = tail.page.getHeight()
    if (source.getPageCount() !== 1 || Math.abs(firstPage.getHeight() - pageHeight) > 0.1 ||
      Math.abs(firstPage.getWidth() - tail.page.getWidth()) > 0.1 || firstPage.node.Annots()?.size()) return null
    const cropBottom = Math.max(0, bottom - 1)
    const crop = await target.embedPage(firstPage, {
      left: 0, right: firstPage.getWidth(), bottom: cropBottom, top: pageHeight - top + 1
    })
    tail.page.drawPage(crop, { x: 0, y: cropBottom })
    firstTarget = lastTarget = tail.page
  } else {
    const pages = await target.copyPages(source, source.getPageIndices())
    for (const page of pages) target.addPage(page)
    firstTarget = pages[0]!
    lastTarget = pages.at(-1)!
  }
  if (master) {
    const [header] = await target.embedPdf(master.bytes, [0])
    firstTarget.drawPage(header!, {
      x: layout.margins.left * INCH_IN_POINTS,
      y: firstTarget.getHeight() - top
    })
  }

  if (band.lastRow < complete.lastRow) {
    const remaining = `${complete.firstColumn}${band.lastRow + 1}:${complete.lastColumn}${complete.lastRow}`
    // Start the next native page with normal top margin and the worksheet's repeated title rows.
    return appendNormalDetail(target, workbook, layout, remaining, measureTail)
  }
  const bodyBottom = measureTail && canPack
    ? Math.max(top, await readBodyBottom(bytes, { ...layout, margins: { ...layout.margins, top: top / INCH_IN_POINTS } }))
    : 0
  return { page: lastTarget, bodyBottom, layout, canPack: measureTail && canPack }
}

export function componentGridCraftItems(node: ProjectNode, root = node): ProjectNode[] {
  return sortScheduleItems(measurementItems(node, root))
}

/** Add native measurement pages after the Abstract. Compatible details may share a page. */
export async function appendGridCraftItemDetails(
  target: PDFDocument,
  items: ProjectNode[],
  project: EestimateProject,
  onPhase: (phase: string) => void = () => undefined
): Promise<void> {
  let tail: DetailTail | null = null
  const printedSharedSheets = new Set<string>()
  for (const [index, item] of items.entries()) {
    const shared = isMultiItemSheet(project.root, item)
    if (shared && item.sharedSheetId) {
      if (printedSharedSheets.has(item.sharedSheetId)) continue
      printedSharedSheets.add(item.sharedSheetId)
    }
    onPhase(`Rendering measurement sheet ${index + 1}/${items.length} · ${item.name}…`)
    try {
      const { workbook, layout } = await prepareGridCraftWorkbook(item)
      if (shared) {
        const steps = [activate(layout)]
        if (!layout.nativePrintArea && !layout.printRange) steps.push({ command: 'pageLayout.pageSetup', params: { sheet: layout.sheet, printArea: null } })
        steps.push(printPdf(layout.printRange, 'detail'))
        const { pdfs } = await runGridCraft({ workbook, steps, pdfs: ['detail'] })
        if (!pdfs.detail) throw new Error('GridCraft did not return the shared sheet PDF.')
        const source = await PDFDocument.load(pdfBytes(pdfs.detail))
        for (const page of await target.copyPages(source, source.getPageIndices())) target.addPage(page)
        tail = null
        continue
      }
      const master = await compileGridCraftMasterPage(project, item, layout)
      const measureTail = index + 1 < items.length
      const packed: DetailTail | null = tail ? await appendFirstBand(target, tail, workbook, layout, master, measureTail) : null
      tail = packed ?? await appendFirstBand(target, null, workbook, layout, master, measureTail)
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`${item.name}: ${detail}`, { cause })
    }
  }
}

export async function renderGridCraftItemPdf(project: EestimateProject, item: ProjectNode, document?: ProjectNode['gridcraft']): Promise<string> {
  const pdf = await PDFDocument.create()
  const source = resolveMeasurementSource(project.root, item)
  await appendGridCraftItemDetails(pdf, [document ? { ...source, gridcraft: document } : source], project)
  return pdf.saveAsBase64()
}

export async function compileGridCraftComponentPdf(
  project: EestimateProject,
  component: ProjectNode,
  source: string,
  recipes: Record<string, RateAnalysisRecipe>,
  rateOf: (item: ProjectNode) => number | undefined,
  onPhase: (phase: string) => void
): Promise<{ bytes: Uint8Array; issues: PrintIssue[] }> {
  onPhase('Rendering the component Abstract…')
  const items = componentGridCraftItems(component, project.root)
  const excludedItemIds = new Set(items.map((item) => item.id))
  const bundInputs = component.templateId === 'bund' && component.bund
    ? await prepareBundCompileInputs(project, component.id)
    : {}
  const assembled = assembleComponentPrintWithItems(project, component, source, recipes, rateOf, bundInputs, excludedItemIds)
  const { inputs, obligations } = preparePrintAudit(assembled.inputs)
  const typst = await window.api.typst.compile(assembled.mainContent, inputs, auditShadowFiles(inputs, assembled.shadowFiles), { preferPath: true })
  if (!typst.ok || !typst.pdfPath) throw new Error(typst.error || 'Typst did not return the component Abstract PDF.')
  const response = await fetch(convertFileSrc(typst.pdfPath))
  if (!response.ok) throw new Error('Could not read the component Abstract PDF.')
  const target = await PDFDocument.load(await response.arrayBuffer())
  await appendGridCraftItemDetails(target, items, project, onPhase)
  return { bytes: await target.save(), issues: auditPrintContent(obligations, typst.printedContent) }
}
