/** Prepare the document details that accompany a component’s native measurements. */
import { buildComponentRenderData, directComponentItems, type ComponentRenderData } from '../typist-output/componentTypst'
import {
  buildComponentDetailedSheet,
  buildComponentDetailSheets,
  resolveDetailedHeaders,
  type ComponentDetailedSheet,
  type ComponentDetailSheet,
  type DetailedItemHeader,
  type PreparedDetailInput
} from './componentExcel'
import { measureMediaImages } from './pageExcel'
import { sortScheduleItems } from '../itemOrder'
import { extractDocumentMedia, parseDocumentToTypstData } from '../typist-output/documentTypst'
import { resolveItemDescriptionRuns } from '../typist-output/itemTypst'
import { resolveDocumentFinal } from '../documentFinal'
import { resolveNodeSettings } from '../nodeSettings'
import { nodeDisplayName } from '../../components/nodeVisual'
import { printedItemDescription } from '../sorPresentation'
import type { EestimateProject, ProjectNode } from '../../types/project'
import type { RateAnalysisRecipe } from '../../types/rateAnalysis'

export interface PreparedComponentExcel {
  renderData: ComponentRenderData
  /** Direct item nodes in abstract order (index-aligned with details). */
  directNodes: ProjectNode[]
  headers: DetailedItemHeader[]
  details: Array<ComponentDetailSheet | null>
  /** Single Detailed sheet, or null when nothing is printable. */
  detailed: ComponentDetailedSheet | null
}

export async function prepareComponentExcelParts(
  project: EestimateProject,
  section: ProjectNode,
  recipes: Record<string, RateAnalysisRecipe>,
  rateOf: (node: ProjectNode) => number | undefined
): Promise<PreparedComponentExcel> {
  const renderData = buildComponentRenderData(project, section, recipes, rateOf)
  const directNodes = sortScheduleItems(directComponentItems(section))
  const detailInputs: PreparedDetailInput[] = []
  for (const itemNode of directNodes) {
    const hint = itemNode.itemCode || nodeDisplayName(itemNode)
    const settings = resolveNodeSettings(project.root, itemNode.id)
    const landscape = (itemNode.print?.orientation ?? settings.orientation ?? 'portrait') === 'landscape'
    const pageSetup = {
      paperSize: itemNode.print?.pageSize ?? settings.pageSize,
      marginsMm: itemNode.print?.margins ?? settings.margins
    }
    if (itemNode.templateGenerated || itemNode.itemEditorType !== 'document') {
      detailInputs.push({ kind: null, sheetNameHint: hint })
      continue
    }
    const final = resolveDocumentFinal(itemNode)
    if (final.value === null) {
      throw new Error(`Component Excel: item '${hint}' has no fixed final quantity. Use Fix Final Quantity in the document.`)
    }
    if (final.needsRefix) {
      throw new Error(`Component Excel: item '${hint}' final quantity moved or is no longer numeric-only. Use Fix Final Quantity again.`)
    }
    const doc = parseDocumentToTypstData(itemNode.documentData, itemNode.documentPrintArea, itemNode.documentFinal)
    const media = extractDocumentMedia(itemNode)
    detailInputs.push({
      kind: 'document',
      doc,
      images: await measureMediaImages(media.images, media.shadowFiles),
      documentFinal: {
        startIndex: itemNode.documentFinal?.startIndex ?? 0,
        endIndex: itemNode.documentFinal?.endIndex ?? 0,
        value: final.value,
        text: final.currentText ?? itemNode.documentFinal?.capturedText ?? ''
      },
      landscape,
      pageSetup,
      sheetNameHint: hint
    })
  }
  const details = buildComponentDetailSheets(detailInputs)
  // Single Detailed sheet in Typst item order (null = no printable detail
  // anywhere, keeps the legacy sheets). Header facts prefer the node, then
  // fall back to the Abstract's own direct rows — recipe items often carry
  // code/description only there, and the Abstract is what the estimator sees.
  const directAbstract = renderData.abstract.filter((row) => !row.sl.startsWith('S'))
  const headers = resolveDetailedHeaders(directNodes.map((itemNode, i) => ({
    itemCode: itemNode.itemSource === 'SOR' ? '' : itemNode.itemCode,
    displayName: itemNode.itemSource === 'SOR' ? printedItemDescription(itemNode) : nodeDisplayName(itemNode),
    unit: itemNode.unit,
    itemDescription: itemNode.itemSource === 'SOR' ? printedItemDescription(itemNode) : itemNode.itemDescription,
    descriptionRuns: resolveItemDescriptionRuns(project, itemNode).map((run) => ({
      text: run.text,
      style: {
        bold: run.bold || undefined,
        italic: run.italic || undefined,
        underline: run.underline || undefined,
        sizePt: 10,
        fontName: 'Trebuchet MS'
      }
    })),
    abstractCode: itemNode.itemSource === 'SOR' ? '' : directAbstract[i]?.code,
    abstractHeading: directAbstract[i]?.heading,
    abstractUnit: directAbstract[i]?.unit,
    abstractDescription: directAbstract[i]?.description
  })))
  const detailed = buildComponentDetailedSheet(
    renderData.component.name,
    headers,
    details
  )
  if (detailed) {
    const settings = resolveNodeSettings(project.root, section.id)
    detailed.grid.pageSetup = { paperSize: settings.pageSize, marginsMm: settings.margins }
  }
  return { renderData, directNodes, headers, details, detailed }
}
