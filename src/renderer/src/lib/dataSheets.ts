/**
 * Resolution of the exact DATA sheet an individual SSR/SOR code dashboard
 * shows. The DATA Dashboard print flow reuses this so the printed sheets are
 * the same sheets — no second calculation is ever performed for printing.
 */

import { mergeSavedRecipe } from './recipeMerge'
import { collectProjectItemGroups, type ProjectItemGroup } from './projectItems'
import { dashboardContextMatches, dashboardItemIsSynced } from './dashboardSync'
import { findNode } from './tree'
import type {
  CompiledDataDashboardEntry,
  EestimateProject,
  LeadApplication,
  LeadVariant,
  ProjectNode
} from '../types/project'
import type { RateAnalysisRecipe, RateAnalysisSummary } from '../types/rateAnalysis'
import { calculateRateAnalysis, prepareRateAnalysis, rateAnalysisNeedsRecalculation } from './rateAnalysis'
import { priceMorthLead } from './morthLeadPricing'

/** One resolved code sheet, exactly as the individual DATA dashboard renders it. */
export interface DataSheet {
  /** Stable DATA identity, including the scope of any edited rate. */
  id: string
  itemKey: string
  itemNode: ProjectNode
  usageNodeIds?: string[]
  group: ProjectItemGroup | null
  scopeNode: ProjectNode | null
  scopeName?: string
  usagePath?: string
  scope?: string
  recipe: RateAnalysisRecipe
  /** Native calculation result consumed by both Typst and Excel renderers. */
  calculatedSummary?: RateAnalysisSummary
  leadApplications: LeadApplication[]
  leadVariants: LeadVariant[]
  /** Resolved SOR row values consumed unchanged by the flowing print table. */
  sorPrintRate: SorDataPrintRate | null
}

/**
 * Attach the one authoritative native calculation to every SSR/other DATA
 * sheet before an output driver renders it.  The renderers stay synchronous
 * and format-only; they never grow a second JavaScript calculation path.
 */
export async function calculateDataSheets(sheets: DataSheet[]): Promise<DataSheet[]> {
  return Promise.all(sheets.map(async (sheet) => {
    if (sheet.recipe.morth) {
      const recipe = await priceMorthLead(sheet.recipe, sheet.leadApplications, sheet.leadVariants)
      return { ...sheet, recipe, calculatedSummary: recipe.morth?.startingSummary }
    }
    if (sheet.recipe.itemSource === 'SOR' || (sheet.calculatedSummary && !rateAnalysisNeedsRecalculation(sheet.recipe))) return sheet
    try {
      const recipe = await prepareRateAnalysis(sheet.recipe)
      return { ...sheet, recipe, calculatedSummary: await calculateRateAnalysis(recipe) }
    } catch (reason: unknown) {
      const code = sheet.recipe.itemCode?.trim() || sheet.itemKey || 'DATA'
      const detail = reason instanceof Error ? reason.message : String(reason)
      throw new Error(`Could not calculate DATA ${code} for export: ${detail}`)
    }
  }))
}

export interface SorDataPrintRate {
  hasNumericRate: boolean
  baseRate: number
  leadRate: number
  finalRate: number
  hasLead: boolean
  rateText: string
}

function resolveSorDataPrintRate(
  recipe: RateAnalysisRecipe,
  applications: LeadApplication[]
): SorDataPrintRate | null {
  if (recipe.itemSource !== 'SOR') return null
  const sourceSection = recipe.sections.find((section) => section.lines.length > 0)
  const sourceRate = sourceSection?.lines[0]?.rate
  const numericRate = recipe.publishedRate ?? sourceRate
  const hasNumericRate =
    typeof numericRate === 'number' && Number.isFinite(numericRate)
  const baseRate = hasNumericRate ? numericRate : 0
  const profitRate = Math.round(baseRate * Math.max(0, recipe.overheadPercent || 0)) / 100
  const outputQuantity = recipe.outputQuantity || 1
  const leadAmount = applications.reduce(
    (total, application) => total + application.grossAmount,
    0
  )
  const leadRate = leadAmount / outputQuantity
  return {
    hasNumericRate,
    baseRate,
    leadRate,
    finalRate: baseRate + profitRate + leadRate,
    hasLead: leadAmount > 0,
    rateText: recipe.publishedRateText?.trim() ?? ''
  }
}

export function cloneRecipe(recipe: RateAnalysisRecipe): RateAnalysisRecipe {
  return JSON.parse(JSON.stringify(recipe)) as RateAnalysisRecipe
}

/**
 * Merge a saved project edit onto the compiled Supabase recipe. Published
 * source data (year, zone, layout, figures, rate blocks) always stays with the
 * compiled recipe; only user-owned values come from the saved edit.
 */
export function adoptSavedRecipe(
  loaded: RateAnalysisRecipe,
  saved: RateAnalysisRecipe
): RateAnalysisRecipe {
  // Row by row and field by field, so an edited rate does not hold back the
  // rest of the sheet — see `recipeMerge.ts`.
  const merged = mergeSavedRecipe(loaded, saved)
  return cloneRecipe(
    merged.itemSource === 'SOR'
      ? {
          ...merged,
          areaAllowancePercent: undefined,
          areaAllowanceLabel: undefined,
          recalculation: undefined,
          calculationStale: false
        }
      : { ...merged, recalculation: undefined, calculationStale: true }
  )
}

/** The Lead rows the individual DATA dashboard shows for one item usage. */
export function leadApplicationsForSheet(
  project: EestimateProject,
  itemKey: string,
  itemNode: ProjectNode,
  group: ProjectItemGroup | null
): LeadApplication[] {
  return (project.leadChart?.applications ?? []).filter(
    (application) =>
      application.itemKey === itemKey &&
      (application.itemNodeId
        ? application.itemNodeId === itemNode.id
        : group?.usages[0]?.node.id === itemNode.id)
  )
}

/**
 * Resolve one code sheet the way the individual DATA dashboard does: the
 * compiled snapshot recipe, with the component-scoped edit taking precedence
 * over the shared project edit.
 */
export function resolveDataSheet(
  project: EestimateProject,
  selection: { itemKey: string; itemNodeId: string; scopeNodeId?: string },
  groups?: ProjectItemGroup[]
): DataSheet | null {
  const itemNode = findNode(project.root, selection.itemNodeId)
  if (!itemNode || itemNode.kind !== 'item') return null

  const allGroups = groups ?? collectProjectItemGroups(project.root)
  const group = allGroups.find((candidate) => candidate.key === selection.itemKey) ?? null
  const scopeNode = selection.scopeNodeId ? findNode(project.root, selection.scopeNodeId) : null

  const loaded =
    dashboardContextMatches(project.dashboardSnapshot, project) &&
    dashboardItemIsSynced(project.dashboardSnapshot, itemNode)
      ? (project.dashboardSnapshot?.recipes[itemNode.id] ?? null)
      : null
  const globalOverride = project.rateAnalysisOverrides?.[selection.itemKey] ?? null
  const scopedOverride = selection.scopeNodeId
    ? (project.rateAnalysisScopedOverrides?.[selection.scopeNodeId]?.[selection.itemKey] ?? null)
    : null
  const override = scopedOverride ?? globalOverride

  const recipe = loaded
    ? override
      ? adoptSavedRecipe(loaded, override)
      : cloneRecipe(loaded)
    : override
      ? cloneRecipe(override)
      : null
  if (!recipe) return null
  const leadApplications = leadApplicationsForSheet(
    project,
    selection.itemKey,
    itemNode,
    group
  )

  return {
    id: selection.scopeNodeId
      ? `${selection.itemKey}::${selection.scopeNodeId}`
      : selection.itemKey,
    itemKey: selection.itemKey,
    itemNode,
    group,
    scopeNode: scopeNode ?? null,
    recipe,
    leadApplications,
    leadVariants: project.leadChart?.variants ?? [],
    sorPrintRate: resolveSorDataPrintRate(recipe, leadApplications)
  }
}

/** Resolve every compiled DATA Dashboard row into its own code sheet, in list order. */
export function collectDataSheets(
  project: EestimateProject,
  entries: CompiledDataDashboardEntry[]
): DataSheet[] {
  const groups = collectProjectItemGroups(project.root)
  return entries.flatMap((entry) => {
    const sheet = resolveDataSheet(
      project,
      {
        itemKey: entry.baseKey,
        itemNodeId: entry.representativeNodeId,
        scopeNodeId: entry.scopeNodeId
      },
      groups
    )
    if (!sheet) return []
    return [{
      ...sheet,
      id: entry.key || sheet.id,
      scopeName: entry.scopeName,
      usagePath: entry.usages?.[0]?.path,
      usageNodeIds: entry.usages?.map((usage) => usage.nodeId),
      scope: entry.scope
    }]
  })
}
