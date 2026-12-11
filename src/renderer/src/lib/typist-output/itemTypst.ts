/** Typst rendering for the Introduction and item documents. */
import defaultItemDocTemplate from './itemdoc.typ?raw'
import univerDocPrelude from './univerDoc.typ?raw'
import type { EestimateProject, Margins, ProjectNode } from '../../types/project'
import {
  extractDocumentMedia,
  parseDocumentToTypstData,
  type TypstDocData
} from './documentTypst'
import { PAPER_MM } from '../printRender'
import { nodeDisplayName } from '../../components/nodeVisual'
import { printedItemDescription } from '../sorPresentation'
import { getItemRate, readFinalValueFromSnapshot } from '../finalNumber'
import {
  applyDocumentSettingsToTypst,
  normalizeDocumentSettings,
  resolveProjectDocumentSettings,
  type DocumentSettings
} from './documentSettings'
import { resolveNodeSettings } from '../nodeSettings'
import { resolveSignatureFooter } from '../signatureFooter'
import { rateAnalysisOverrideForNode } from '../projectItems'
import { descriptionRunsForDisplay, plainTextRun } from '../rateAnalysisVisibility'
import { dashboardContextMatches, dashboardItemIsSynced } from '../dashboardSync'
import type { RateAnalysisTextRun } from '../../types/rateAnalysis'

/* ------------------------------------------------------------------ */
/* Data contract                                                       */
/* ------------------------------------------------------------------ */

/** Typst `#set page(...)` geometry, exposed as data so the layout owns the page. */
export interface ItemSheetSetupData {
  /** Lower-cased Typst paper name, e.g. "a4". */
  paper: string
  /** True for landscape (Typst's `flipped`). */
  flipped: boolean
  /** Margins in millimetres. */
  marginTop: number
  marginRight: number
  marginBottom: number
  marginLeft: number
  /** Effective printable (content) width in millimetres. */
  contentWidthMm: number
  /** Base body size in points. */
  fontSizePt: number
  /** Resolved font family (a stack Typst `font(...)` accepts). */
  fontFamily: string[]
}

export interface ItemMediaItem {
  id: string
  name: string
  path: string
  left: number
  top: number
  relLeftPx: number
  relTopPx: number
  width: number
  height: number
  type: 'drawing' | 'chart'
  typstSnippet: string
  previewUrl?: string
}

export interface ExtractedMedia {
  shadowFiles: Record<string, string>
  images: ItemMediaItem[]
  gallery: ItemMediaItem[]
}

/** Item identity + signature, the variable content a restyled layout keeps. */
export interface ItemSheetRenderData {
  project: string
  /** The item's display name (its heading). */
  item: string
  code: string
  unit: string
  description: string
  /** Rich formatting runs (bold, italic, underline) from rate analysis recipe or parsed rich text */
  descriptionRuns: RateAnalysisTextRun[]
  /** The item's fixed final number (kept as data; the default layout need not show it). */
  final: {
    qty: string
    rate: string
    amount: string
    unit: string
  }
  /** Page geometry — variable, so the layout code controls the page too. */
  setup: ItemSheetSetupData
  signature: Array<{ designation: string; office: string }>
  /** Parsed Univer document representation for native Typst rendering */
  document?: TypstDocData
  /** Document drawings for the layout. */
  images: ItemMediaItem[]
  /** Media gallery for user inspection and AI prompt generation in Print Studio */
  gallery: ItemMediaItem[]
}

export function itemSheetScopeKey(node: ProjectNode): string {
  return node.itemEditorType === 'document' || node.kind === 'page'
    ? `item-doc-${node.id}`
    : `item-sheet-${node.id}`
}

function fmtQty(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 3 })
}

function fmtMoney(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '—'
  return value.toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/** Typst `font(...)` stacks for each DocumentSettings font family. */
const FONT_STACKS: Record<DocumentSettings['fontFamily'], string[]> = {
  times: ['Times New Roman', 'Liberation Serif', 'Noto Serif'],
  sans: ['Calibri', 'Arial', 'Liberation Sans', 'Helvetica'],
  arial: ['Arial', 'Liberation Sans', 'Helvetica'],
  georgia: ['Georgia', 'Liberation Serif', 'Noto Serif'],
  'source-sans': ['Source Sans 3', 'Source Sans Pro', 'Arial', 'Liberation Sans'],
  'source-serif': ['Source Serif 4', 'Source Serif Pro', 'Times New Roman', 'Liberation Serif']
}

/** Derive the page-geometry data the layout owns, from effective settings. */
function setupFromSettings(settings: DocumentSettings): ItemSheetSetupData {
  const paper = PAPER_MM[settings.pageSize]
  const flipped = settings.orientation === 'landscape'
  const contentWidthMm =
    (flipped ? paper.h : paper.w) - settings.margins.left - settings.margins.right
  return {
    paper: settings.pageSize.toLowerCase(),
    flipped,
    marginTop: settings.margins.top,
    marginRight: settings.margins.right,
    marginBottom: settings.margins.bottom,
    marginLeft: settings.margins.left,
    contentWidthMm,
    fontSizePt: settings.fontSizePt,
    fontFamily: FONT_STACKS[settings.fontFamily]
  }
}

export function itemSheetShadowFiles(item: ProjectNode): Record<string, string> {
  return extractDocumentMedia(item).shadowFiles
}

export function stripRichFormatting(input: string): string {
  if (!input) return ''
  return input
    .replace(/<[^>]*>/g, '')
    .replace(/\*\*|__|\*|_/g, '')
    .trim()
}

export function parseDescriptionToRuns(input: string): RateAnalysisTextRun[] {
  if (!input) return []

  // Check if string contains HTML tags
  if (/<[a-z][\s\S]*>/i.test(input)) {
    const runs: RateAnalysisTextRun[] = []
    const regex = /<\/?([a-z]+)[^>]*>|[^<]+/gi
    let match: RegExpExecArray | null
    let bold = false
    let italic = false
    let underline = false

    while ((match = regex.exec(input)) !== null) {
      const token = match[0]
      if (token.startsWith('<')) {
        const isClosing = token.startsWith('</')
        const tag = (match[1] || '').toLowerCase()
        if (tag === 'b' || tag === 'strong') bold = !isClosing
        else if (tag === 'i' || tag === 'em') italic = !isClosing
        else if (tag === 'u') underline = !isClosing
        else if (tag === 'br') {
          runs.push({ text: '\n', bold, italic, underline })
        }
      } else {
        runs.push({ text: token, bold, italic, underline })
      }
    }
    return runs.filter((r) => r.text.length > 0)
  }

  // Check if string contains Markdown **bold** or *italic*
  if (/\*\*|__|\*|_/.test(input)) {
    const runs: RateAnalysisTextRun[] = []
    const mdRegex = /(\*\*|__)(.*?)\1|(\*|_)(.*?)\3|([^*_]+)/gs
    let match: RegExpExecArray | null
    while ((match = mdRegex.exec(input)) !== null) {
      if (match[2] !== undefined) {
        runs.push({ text: match[2], bold: true, italic: false, underline: false })
      } else if (match[4] !== undefined) {
        runs.push({ text: match[4], bold: false, italic: true, underline: false })
      } else if (match[5] !== undefined) {
        runs.push({ text: match[5], bold: false, italic: false, underline: false })
      }
    }
    return runs.filter((r) => r.text.length > 0)
  }

  return [plainTextRun(input)]
}

export function resolveItemDescriptionRuns(
  project: EestimateProject,
  item: ProjectNode
): RateAnalysisTextRun[] {
  if (item.itemSource === 'SOR') return parseDescriptionToRuns(printedItemDescription(item))
  // 1. Check if rate analysis recipe provides published/edited description runs (e.g. government SSR with bold clauses)
  const recipe =
    rateAnalysisOverrideForNode(project, item) ??
    (dashboardContextMatches(project.dashboardSnapshot, project) &&
    dashboardItemIsSynced(project.dashboardSnapshot, item)
      ? project.dashboardSnapshot?.recipes[item.id]
      : undefined)

  if (recipe?.layout?.descriptionRuns && recipe.layout.descriptionRuns.length > 0) {
    return descriptionRunsForDisplay(recipe.description, recipe.layout.descriptionRuns)
  }

  // 2. Check if projectData or node has description
  const projectDataDef = item.projectDataId
    ? project.projectData?.find((d) => d.id === item.projectDataId)
    : undefined

  const rawText =
    projectDataDef?.description ||
    item.itemDescription ||
    nodeDisplayName(item)

  return parseDescriptionToRuns(rawText)
}

/** Build the document content and page settings for the print template. */
export function buildItemSheetRenderData(
  project: EestimateProject,
  item: ProjectNode
): ItemSheetRenderData {
  const qty = readFinalValueFromSnapshot(item)
  const rate = getItemRate(project, item)
  const amount = qty != null && rate != null ? qty * rate : null
  const signature = resolveSignatureFooter(project, item.id)
  const settings = resolveItemSheetDocumentSettings(project, item)
  const media = extractDocumentMedia(item)
  const isDocument = item.itemEditorType === 'document' || item.kind === 'page'
  const docData = isDocument
    ? parseDocumentToTypstData(item.documentData, item.documentPrintArea, item.documentFinal)
    : undefined

  const projectDataDef = item.projectDataId
    ? project.projectData?.find((d) => d.id === item.projectDataId)
    : undefined
  const resolvedCode = item.itemSource === 'SOR' ? '' : item.itemCode || projectDataDef?.code || ''
  const resolvedUnit = item.unit || projectDataDef?.unit || ''
  const resolvedDesc = item.itemSource === 'SOR' ? printedItemDescription(item) :
    projectDataDef?.description ||
    item.itemDescription ||
    nodeDisplayName(item)

  const descriptionRuns = resolveItemDescriptionRuns(project, item)
  const cleanDescription = stripRichFormatting(resolvedDesc)

  return {
    project: project.meta.name || project.root.name || 'Detailed Estimate',
    item: item.itemSource === 'SOR' ? cleanDescription : nodeDisplayName(item),
    code: resolvedCode,
    unit: resolvedUnit,
    description: cleanDescription,
    descriptionRuns,
    setup: setupFromSettings(settings),
    final: {
      qty: fmtQty(qty),
      rate: rate != null ? fmtMoney(rate) : '—',
      amount: amount != null ? fmtMoney(amount) : '—',
      unit: item.unit || ''
    },
    signature: signature?.enabled
      ? signature.rows.map((row) => ({ designation: row.designation, office: row.office }))
      : [],
    document: docData,
    images: media.images,
    gallery: media.gallery
  }
}

export function itemSheetCompileInputs(project: EestimateProject, item: ProjectNode): Record<string, string> {
  return { 'ee-data': JSON.stringify(buildItemSheetRenderData(project, item)) }
}

/* ------------------------------------------------------------------ */
/* Stable user template & helpers                                      */
/* ------------------------------------------------------------------ */

export const EE_ITEM_TABLE_PRELUDE = `// Signature rows share the same flat-cell + spread pattern: each row is one cell.
#let signature-cells(rows) = {
  let cells = ()
  for s in rows {
    cells.push([
      #text(weight: "bold")[#s.designation]
      #linebreak()
      #s.office
    ])
  }
  cells
}

// Shared low-ink sign-off rail. A single fractional-height block reserves the
// remaining page area and bottom-aligns the rail without consuming the page
// first (a separate v(1fr) would push the rail onto a blank page).
#let signature-footer(rows) = if rows.len() > 0 {
  block(width: 100%, height: 1fr, breakable: false)[
    #align(bottom)[
      #line(length: 100%, stroke: 0.65pt + rgb("#6f7d85"))
      #v(3mm)
      #grid(
        columns: (1fr,) * rows.len(), gutter: 10mm, align: center,
        ..rows.map(signatory => [
          #v(11mm)
          #line(length: 82%, stroke: 0.7pt + rgb("#273b47"))
          #v(2mm)
          #text(9pt, weight: "bold", fill: rgb("#172f3d"))[#signatory.designation]
          #if signatory.office != "" [#linebreak() #text(8pt, fill: rgb("#596a73"))[#signatory.office]]
        ]))
    ]
  ]
}

// Renders rich text runs (bold, italic, underline, linebreaks) preserving formatting from DATA
#let render-runs(runs) = {
  for r in runs {
    let t = r.text
    let lines = t.split("\\n")
    for (i, line) in lines.enumerate() {
      if i > 0 { linebreak() }
      let c = [#line]
      if r.at("bold", default: false) { c = strong(c) }
      if r.at("italic", default: false) { c = emph(c) }
      if r.at("underline", default: false) { c = underline(c) }
      c
    }
  }
}

// Renders WhatsApp-style markup (*bold*, _italic_, *_bold-italic_*, <u>underline</u>) directly in Typst
#let render-markup(t) = {
  if t == none or t == "" { return [] }
  let str-val = str(t)
  let lines = str-val.split("\\n")
  for (line-idx, line) in lines.enumerate() {
    if line-idx > 0 { linebreak() }
    let pos = 0
    let matches = line.matches(regex("(\\*_[^*_\\n]+_\\*|_\\*[^*_\\n]+\\*_|_([^_\\n]+)_|\\*([^*\\n]+)\\*|<u>([^<\\n]+)<\\/u>)"))
    if matches.len() == 0 {
      [#line]
    } else {
      for m in matches {
        if m.start > pos {
          [#line.slice(pos, m.start)]
        }
        let matched-text = m.text
        if (matched-text.starts-with("*_") and matched-text.ends-with("_*")) or (matched-text.starts-with("_*") and matched-text.ends-with("*_")) {
          strong(emph(matched-text.slice(2, -2)))
        } else if matched-text.starts-with("*") and matched-text.ends-with("*") {
          strong(matched-text.slice(1, -1))
        } else if matched-text.starts-with("_") and matched-text.ends-with("_") {
          emph(matched-text.slice(1, -1))
        } else if matched-text.starts-with("<u>") and matched-text.ends-with("</u>") {
          underline(matched-text.slice(3, -4))
        } else {
          [#matched-text]
        }
        pos = m.end
      }
      if pos < line.len() {
        [#line.slice(pos)]
      }
    }
  }
}

// Renders the item description with all rich formatting (bolds, underlines, italics) from DATA
#let render-description(ee) = {
  let runs = ee.at("descriptionRuns", default: ())
  if runs.len() > 0 {
    render-runs(runs)
  } else if ee.at("description", default: "") != "" {
    render-markup(ee.description)
  }
}

${univerDocPrelude}
`

/** Default Typst layout for document pages and item notes. */
export function itemSheetTypstTemplate(_project?: EestimateProject, _item?: ProjectNode): string {
  return defaultItemDocTemplate
}

/* ------------------------------------------------------------------ */
/* Document settings                                                   */
/* ------------------------------------------------------------------ */

export function resolveItemSheetDocumentSettings(
  project: EestimateProject,
  item: ProjectNode
): DocumentSettings {
  const base = resolveProjectDocumentSettings(project.projectPrintSettings)
  const nodeSettings = resolveNodeSettings(project.root, item.id)
  return normalizeDocumentSettings(
    {
      pageSize: item.print?.pageSize ?? nodeSettings.pageSize,
      orientation: item.print?.orientation ?? nodeSettings.orientation,
      margins: (item.print?.margins ?? nodeSettings.margins) as Margins
    },
    base
  )
}

/**
 * Returns the effective Typst source for an item sheet, prepending the hidden
 * app-owned prelude so the user template stays clean. The page setup is directly
 * injected into the template as concrete Typst settings (#set page / #set text).
 */
export function resolvedItemSheetTypstSource(
  project: EestimateProject,
  item: ProjectNode
): string {
  const scopeKey = itemSheetScopeKey(item)
  const saved = project.printStudioDocuments?.[scopeKey]
  const settings = resolveItemSheetDocumentSettings(project, item)
  const source = saved ?? applyDocumentSettingsToTypst(itemSheetTypstTemplate(project, item), settings)
  return `${EE_ITEM_TABLE_PRELUDE}\n${source}`
}
