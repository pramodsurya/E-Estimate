import { contentHash, createBoundedCache } from '../typist-output/compileCache'
import type { EestimateProject, ProjectNode } from '../../types/project'
import type { RateAnalysisTextRun } from '../../types/rateAnalysis'
import { PAPER_MM } from '../printRender'
import { printedItemCode, printedItemDescription } from '../sorPresentation'
import { FONT_STACKS } from '../typist-output/documentSettings'
import { resolveItemDescriptionRuns, resolveItemSheetDocumentSettings } from '../typist-output/itemTypst'
import { DEFAULT_GRIDCRAFT_PAGE_SIZE, type GridCraftLayout } from './layout'

export const POINTS_PER_INCH = 72

export function gridCraftPaper(layout: GridCraftLayout): { width: number; height: number } {
  const paper = PAPER_MM[layout.pageSize ?? DEFAULT_GRIDCRAFT_PAGE_SIZE]
  const width = paper.w / 25.4 * POINTS_PER_INCH
  const height = paper.h / 25.4 * POINTS_PER_INCH
  return layout.orientation === 'landscape'
    ? { width: height, height: width }
    : { width, height }
}

export function gridCraftItemHeading(project: EestimateProject, item: ProjectNode): { title: string; unit: string; description: RateAnalysisTextRun[] } {
  const data = project.projectData?.find((definition) => definition.id === item.projectDataId)
  const description = resolveItemDescriptionRuns(project, item)
  const plain = description.map((run) => run.text).join('').trim()
  const name = item.name.trim()
  return {
    title: printedItemCode(item) || data?.code || (name !== plain ? name : 'Measurements'),
    unit: item.unit || data?.unit || '',
    description: description.length ? description : [{ text: printedItemDescription(item), bold: false, italic: false, underline: false }]
  }
}

// The item master uses the same typography and title/description spacing as the item report.
const MASTER = `
#let item = json(bytes(sys.inputs.at("ee-item-master")))
#grid(
  columns: (1fr, auto),
  gutter: 8pt,
  align: (left + bottom, right + bottom),
  [#text(1.18em, weight: "bold", item.title)],
  [#if item.unit != "" [#text(0.86em)[Unit: #item.unit]]],
)
#if item.description.len() > 0 [
  #v(4pt)
  #text(0.95em)[#for run in item.description {
    let phrase = text(
      weight: if run.at("bold", default: false) { "bold" } else { "regular" },
      style: if run.at("italic", default: false) { "italic" } else { "normal" },
      run.text,
    )
    if run.at("underline", default: false) { underline(phrase) } else { phrase }
  }]
]
#v(8pt)
`

export interface GridCraftMasterPage {
  bytes: Uint8Array<ArrayBuffer>
  width: number
  height: number
}

const masters = createBoundedCache<GridCraftMasterPage>({ maxEntries: 48, maxBytes: 4 * 1024 * 1024 })
const compiling = new Map<string, Promise<GridCraftMasterPage>>()

async function renderMaster(source: string, inputs: Record<string, string>, width: number, key: string): Promise<GridCraftMasterPage> {
  const [result, { PDFDocument }] = await Promise.all([
    window.api.typst.compile(source, inputs, undefined, { contentHash: key }),
    import('pdf-lib')
  ])
  if (!result.ok || !result.data) throw new Error(result.error || 'E-Estimate could not lay out the item description.')
  const bytes = Uint8Array.from(atob(result.data), (char) => char.charCodeAt(0))
  const pdf = await PDFDocument.load(bytes)
  const master = { bytes, width, height: pdf.getPage(0).getHeight() }
  masters.set(key, master, bytes.byteLength)
  return master
}

export async function compileGridCraftMasterPage(
  project: EestimateProject,
  item: ProjectNode,
  layout: GridCraftLayout
): Promise<GridCraftMasterPage> {
  const paper = gridCraftPaper(layout)
  const width = paper.width - (layout.margins.left + layout.margins.right) * POINTS_PER_INCH
  const settings = resolveItemSheetDocumentSettings(project, item)
  const source = `#set page(width: ${width}pt, height: auto, margin: 0pt)\n` +
    `#set text(font: ${FONT_STACKS[settings.fontFamily]}, size: ${settings.fontSizePt}pt)\n` + MASTER
  const inputs = { 'ee-item-master': JSON.stringify(gridCraftItemHeading(project, item)) }
  const key = contentHash({ mainContent: source, inputs, shadowFiles: {} })
  let master = masters.get(key)
  if (!master) {
    let pending = compiling.get(key)
    if (!pending) {
      pending = renderMaster(source, inputs, width, key).finally(() => compiling.delete(key))
      compiling.set(key, pending)
    }
    master = await pending
  }
  if (master.height > paper.height - (layout.margins.top + layout.margins.bottom) * POINTS_PER_INCH - 72) {
    throw new Error('The item description leaves too little room for measurements on this paper size.')
  }
  return master
}
