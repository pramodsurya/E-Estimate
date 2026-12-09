import type {
  CompiledDataDashboardEntry,
  CompiledDataScope,
  CompiledLeadDashboardEntry,
  DashboardDataSnapshot,
  EestimateProject,
  LeadApplication,
  ProjectNode
} from '../types/project'
import type { RateAnalysisRecipe } from '../types/rateAnalysis'
import { mergeSavedRecipe } from './recipeMerge'
import { morthQuantityForLead, morthLeadIssues, morthLeadVariantSignature, morthFinalRate, morthLeadPricingReady, morthRecipeAtPath, morthLeadApplicability, morthScopeFactor, normalizeMorthLeadApplications } from './morthMaterialLead'
import { priceMorthLead } from './morthLeadPricing'
import {
  calculateLeadVariantChargeFromRows,
  fetchLeadRates,
  fetchSsrLeadApplicability,
  type LeadRateRow
} from './lead'
import { basisForData, handlingModeForData, parseLeadInfo } from './leadApplicability'
import {
  projectItemDisplayName,
  projectItemKey,
  projectNodePath,
  rateAnalysisOverrideForNode,
  rateAnalysisOverrideResolution
} from './projectItems'
import {
  projectDataForNode,
  projectDataHasLead,
  projectDataLeadApplicability,
  projectDataRate,
  projectDataRecipe
} from './projectData'
import { scopedLeadRateAddition } from './leadApplications'
import { calculateRateAnalysis, fetchRateAnalysis, prepareRateAnalysis } from './rateAnalysis'
import { NativeRateAnalysisError } from './nativeRateAnalysis'
import { fetchGstRateRules } from './projectTax'
import {
  fetchSeigniorageCharges,
  fetchSeignioragePolicies,
  projectSeigniorageItemCodes
} from './seigniorage'
import { componentItemsTotal, readFinalValueFromSnapshot } from './finalNumber'
import {
  allowanceGroupKey,
  componentAllowanceAudit,
  effectiveAllowanceForNode
} from './componentAllowance'
import {
  fetchPipeLeadQuote,
  fetchPipeLeadQuoteForMaterial,
  pipeLeadQuoteBreakdown
} from './pipeLead'

export interface DashboardItemData {
  rates: Record<string, number>
  recipes: Record<string, RateAnalysisRecipe>
}

interface DashboardItemFetchRow {
  id: string
  rate: number | null
  recipe: RateAnalysisRecipe | null
  sourceFailure?: {
    code: string
    message: string
  }
}

function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/**
 * Stable digest of the project's material rate overrides. Editing a cement or steel
 * rate must invalidate every compiled dashboard, otherwise the old rate keeps showing.
 */
export function materialRateSignature(project: EestimateProject): string {
  const overrides = project.meta.materialRateOverrides ?? {}
  const codes = Object.keys(overrides).sort()
  if (!codes.length && !project.meta.materialRateAsOf && !Object.keys(project.meta.individualCosts ?? {}).length && !project.meta.morthParameters && !Object.keys(project.meta.miscellaneousCosts ?? {}).length) return ''
  return JSON.stringify({
    individualCosts: Object.entries(project.meta.individualCosts ?? {}).sort(([a],[b])=>a.localeCompare(b)),
    miscellaneousCosts: project.meta.miscellaneousCosts,
    morthParameters: project.meta.morthParameters,
    asOf: project.meta.materialRateAsOf ?? '',
    overrides: codes.map((code) => ({
      code,
      rate: overrides[code].rate,
      source: overrides[code].source,
      effectiveFrom: overrides[code].effectiveFrom ?? '',
      label: overrides[code].label ?? ''
    }))
  })
}

export function dashboardContext(project: EestimateProject): DashboardDataSnapshot['context'] {
  return {
    sorYear: project.meta.sorYear ?? '',
    sorZone: project.meta.sorZone ?? 'zone_3',
    areaAllowancePercent: project.meta.areaAllowancePercent ?? 0,
    areaAllowanceLabel: project.meta.areaAllowanceLabel,
    materialRateSignature: materialRateSignature(project)
  }
}

export function dashboardContextMatches(
  snapshot: DashboardDataSnapshot | undefined,
  project: EestimateProject
): boolean {
  if (!snapshot) return false
  const context = dashboardContext(project)
  return (
    snapshot.context.sorYear === context.sorYear &&
    snapshot.context.sorZone === context.sorZone &&
    snapshot.context.areaAllowancePercent === context.areaAllowancePercent &&
    snapshot.context.areaAllowanceLabel === context.areaAllowanceLabel &&
    (snapshot.context.materialRateSignature ?? '') ===
      (context.materialRateSignature ?? '')
  )
}

export function collectDashboardItems(node: ProjectNode): ProjectNode[] {
  const items: ProjectNode[] = []
  const visit = (current: ProjectNode): void => {
    if (current.kind === 'item') {
      items.push(current)
      return
    }
    current.children.forEach(visit)
  }
  node.children.forEach(visit)
  return items
}

export function dashboardItemSignature(item: ProjectNode): string {
  return JSON.stringify({
    // Refresh older SSR caches after fixing allowance adoption and unlabelled
    // subtotals; both the sheet and project totals need the rebuilt abstract.
    sourceShapeVersion: item.itemSource === 'SSR' ? 3 : item.itemSource === 'MORTH' ? 8 : 3,
    projectDataId: item.projectDataId ?? '',
    itemCode: item.itemCode ?? '',
    categoryKey: item.categoryKey ?? '',
    itemSource: item.itemSource ?? '',
    unit: item.unit ?? '',
    dataVariant: item.dataVariant ?? null,
    morth: item.morth,
    sorCatalogue: item.sorCatalogue
      ? {
          selectionKey: item.sorCatalogue.selectionKey,
          year: item.sorCatalogue.year,
          zone: item.sorCatalogue.zone
        }
      : null
  })
}

export function dashboardItemIsSynced(
  snapshot: DashboardDataSnapshot | undefined,
  item: ProjectNode
): boolean {
  return Boolean(
    snapshot?.syncedItemIds.includes(item.id) &&
      snapshot.itemSignatures?.[item.id] === dashboardItemSignature(item)
  )
}

export function dashboardItemsSignature(items: ProjectNode[]): string {
  return items
    .map((item) => `${item.id}:${dashboardItemSignature(item)}`)
    .sort()
    .join('|')
}

/** DATA identity/rate state plus the fixed quantities represented by a Component Sync. */
export function dashboardComponentCompileSignature(
  project: EestimateProject,
  items: ProjectNode[]
): string {
  return JSON.stringify({
    data: dashboardDataCompileSignature(project, items),
    quantities: items
      .map((item) => ({ id: item.id, quantity: readFinalValueFromSnapshot(item) }))
      .sort((left, right) => left.id.localeCompare(right.id))
  })
}

export function dashboardRecipeForNode(
  project: EestimateProject,
  snapshot: DashboardDataSnapshot | undefined,
  item: ProjectNode
): RateAnalysisRecipe | undefined {
  const source = dashboardItemIsSynced(snapshot, item) ? snapshot?.recipes[item.id] : undefined
  const saved = rateAnalysisOverrideForNode(project, item)
  if (!source) return saved ?? undefined
  if (!saved) return source
  return mergeSavedRecipe(source, saved)
}

export async function fetchDashboardItemData(
  project: EestimateProject,
  items: ProjectNode[]
): Promise<DashboardItemData> {
  const context = dashboardContext(project)
  const sourceGroups = new Map<string, { items: ProjectNode[]; percent: number; label: string }>()
  for (const item of items) {
    const effective = effectiveAllowanceForNode(project, item.id)
    const sourceKey = `${dashboardItemSignature(item)}::allowance:${allowanceGroupKey(effective)}`
    const group = sourceGroups.get(sourceKey) ?? {
      items: [],
      percent: effective.percent,
      label: effective.label
    }
    group.items.push(item)
    sourceGroups.set(sourceKey, group)
  }
  const groups = Array.from(sourceGroups.values())
  const groupedRows = await mapWithConcurrency<
    { items: ProjectNode[]; percent: number; label: string },
    DashboardItemFetchRow[]
  >(
    groups,
    8,
    (group) =>
      fetchDashboardSourceGroup(project, context, group.items, {
        percent: group.percent,
        label: group.label
      })
  )
  const rows = groupedRows.flat()
  assertDashboardSourcesLoaded(rows, context.sorYear)

  const rates: Record<string, number> = {}
  const recipes: Record<string, RateAnalysisRecipe> = {}
  for (const row of rows) {
    if (typeof row.rate === 'number') rates[row.id] = row.rate
    if (row.recipe) recipes[row.id] = leanSnapshotRecipe(row.recipe)
  }
  return { rates, recipes }
}

async function fetchDashboardSourceGroup(
  project: EestimateProject,
  context: DashboardDataSnapshot['context'],
  group: ProjectNode[],
  allowance: { percent: number; label: string }
): Promise<DashboardItemFetchRow[]> {
  const representative = group[0]
  const projectData = projectDataForNode(project.projectData, representative)
  if (representative.projectDataId) {
    if (!projectData) {
      return group.map((item) => ({
        id: item.id,
        rate: null,
        recipe: null,
        sourceFailure: {
          code: item.itemCode?.trim() || item.name,
          message: 'The linked project DATA definition no longer exists.'
        }
      }))
    }
    return Promise.all(
      group.map(async (item) => {
        const recipe = await projectDataRecipe(
          projectData,
          item,
          context.sorYear,
          context.sorZone,
          project.meta.materialRateOverrides,
          { percent: allowance.percent, label: allowance.label },
          project.meta.individualCosts,
          project.meta.miscellaneousCosts
        )
        return {
          id: item.id,
          rate: await dashboardRateFromRecipe(recipe),
          recipe
        }
      })
    )
  }
  let fetchedRecipe: RateAnalysisRecipe | null = null
  let fetchFailure: string | null = null
  try {
    fetchedRecipe = await fetchRateAnalysis(representative, context.sorYear, {
      refreshReviewedSnapshot: true,
      zone: context.sorZone,
      areaAllowancePercent: allowance.percent,
      areaAllowanceLabel: allowance.label,
      individualCosts: project.meta.individualCosts,
      miscellaneousCosts: project.meta.miscellaneousCosts,
      morthParameters: project.meta.morthParameters,
      materialRateOverrides: project.meta.materialRateOverrides
    })
  } catch (reason) {
    fetchFailure = errorMessage(reason)
  }
  const fetchedRate = fetchedRecipe ? await dashboardRateFromRecipe(fetchedRecipe) : null
  return Promise.all(group.map(async (item) => {
    const saved = rateAnalysisOverrideForNode(project, item)
    let recipe = fetchedRecipe ?? saved
    if (recipe?.itemSource === 'SSR' && saved && fetchedRecipe) {
      recipe = await prepareRateAnalysis({ ...mergeSavedRecipe(fetchedRecipe, saved), recalculation: undefined, calculationStale: true })
    }
    if (recipe?.morth) {
      if (saved && fetchedRecipe) recipe = mergeSavedRecipe(fetchedRecipe, saved)
      const key = projectItemKey(item)
      const applications = (project.leadChart?.applications ?? []).filter(app => app.itemKey === key && (app.itemNodeId ? app.itemNodeId === item.id : group[0].id === item.id))
      recipe = await priceMorthLead(recipe, applications, project.leadChart?.variants ?? [])
    }
    const adjustedRate = recipe?.itemSource === 'SSR' && saved
      ? await dashboardRateFromRecipe(recipe)
      : fetchedRecipe && saved && (fetchedRecipe.miscellaneousDefaults || saved.miscellaneousDefaults)
        ? await dashboardRateFromRecipe(mergeSavedRecipe(fetchedRecipe, saved)) : fetchedRate
    const sourceFailure =
      fetchFailure && (item.itemSource === 'SSR' || item.itemSource === 'SOR' || item.itemSource === 'MORTH')
        ? {
            code: item.itemCode?.trim() || item.name,
            message: fetchFailure
          }
        : undefined
    return {
      id: item.id,
      rate: recipe?.morth ? recipe.morth.startingSummary?.ratePerUnit ?? null : adjustedRate,
      recipe,
      sourceFailure
    }
  }))
}

function assertDashboardSourcesLoaded(rows: DashboardItemFetchRow[], sorYear: string): void {
  const failuresBySource = new Map<string, NonNullable<DashboardItemFetchRow['sourceFailure']>>()
  for (const { sourceFailure } of rows) {
    if (sourceFailure) {
      failuresBySource.set(`${sourceFailure.code}:${sourceFailure.message}`, sourceFailure)
    }
  }
  const failures = Array.from(failuresBySource.values())
  if (failures.length === 0) return

  const examples = failures
    .slice(0, 4)
    .map((failure) => `${failure.code}: ${failure.message}`)
    .join('; ')
  const remaining = failures.length > 4 ? `; and ${failures.length - 4} more` : ''
  throw new Error(
    `Could not prepare ${failures.length} source DATA entr${
      failures.length === 1 ? 'y' : 'ies'
    } for SOR ${sorYear}. ${examples}${remaining}`
  )
}

/**
 * Drop the per-line calculation trace before a recipe is stored in the dashboard
 * snapshot. The trace is display-only audit detail, but the snapshot is serialized
 * into the .eestimate file on every save, and carrying it makes each recalculated
 * recipe ~2.4x larger. The Rate Analysis audit view rebuilds it on demand.
 */
function leanSnapshotRecipe(recipe: RateAnalysisRecipe): RateAnalysisRecipe {
  if (!recipe.recalculation?.trace?.length) return recipe
  return {
    ...recipe,
    recalculation: { ...recipe.recalculation, trace: [] }
  }
}

async function dashboardRateFromRecipe(recipe: RateAnalysisRecipe): Promise<number | null> {
  const usesAdjustedInputs = Boolean(recipe.miscellaneousDefaults || recipe.calculationStale || recipe.removedLines?.length) || recipe.sections.some((section) =>
    section.lines.some((line) => Boolean(line.linkedRate || line.rateOverride || line.individualCost || line.userAdded || line.editedFields?.length))
  )
  const isUnadjusted =
    !usesAdjustedInputs &&
    !(typeof recipe.areaAllowancePercent === 'number' && recipe.areaAllowancePercent > 0) &&
    !recipe.dataVariant?.postRate &&
    !(
      recipe.dataVariant?.kind === 'optional_addition' &&
      recipe.dataVariant.additionAnalysis !== undefined
    )
  // A published rate is authoritative when nothing adjusts the recipe (no linked
  // rates, overrides, area allowance, add-ons or data variants). Preferring it
  // avoids recomputing the abstract and keeps SOR catalogue and SSR consistent.
  if (isUnadjusted && typeof recipe.publishedRate === 'number' && Number.isFinite(recipe.publishedRate)) {
    return recipe.publishedRate
  }
  try {
    const summary = await calculateRateAnalysis(recipe)
    const rate = summary.ratePerUnit
    return Number.isFinite(rate) ? rate : null
  } catch (reason) {
    if (reason instanceof NativeRateAnalysisError) throw reason
    return null
  }
}

async function mapWithConcurrency<T, R>(
  values: T[],
  limit: number,
  mapper: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length)
  let nextIndex = 0
  const workers = Array.from(
    { length: Math.min(Math.max(limit, 1), values.length) },
    async () => {
      while (nextIndex < values.length) {
        const index = nextIndex
        nextIndex += 1
        results[index] = await mapper(values[index])
      }
    }
  )
  await Promise.all(workers)
  return results
}

function emptySnapshot(project: EestimateProject): DashboardDataSnapshot {
  return {
    syncedAt: new Date().toISOString(),
    context: dashboardContext(project),
    syncedItemIds: [],
    itemSignatures: {},
    rates: {},
    recipes: {},
    gstRules: [],
    seigniorageCharges: [],
    seignioragePolicies: {}
  }
}

export function mergeDashboardItemData(
  project: EestimateProject,
  items: ProjectNode[],
  data: DashboardItemData
): DashboardDataSnapshot {
  const previous = dashboardContextMatches(project.dashboardSnapshot, project)
    ? project.dashboardSnapshot
    : undefined
  const next = previous ? { ...previous } : emptySnapshot(project)
  const rates = { ...next.rates }
  const recipes = { ...next.recipes }
  const syncedItemIds = new Set(next.syncedItemIds)
  const itemSignatures = { ...(next.itemSignatures ?? {}) }

  for (const item of items) {
    delete rates[item.id]
    delete recipes[item.id]
    syncedItemIds.add(item.id)
    itemSignatures[item.id] = dashboardItemSignature(item)
  }

  return {
    ...next,
    syncedAt: new Date().toISOString(),
    context: dashboardContext(project),
    syncedItemIds: Array.from(syncedItemIds),
    itemSignatures,
    rates: { ...rates, ...data.rates },
    recipes: { ...recipes, ...data.recipes }
  }
}

function structuralPathLabel(project: EestimateProject, item: ProjectNode): string {
  const names = projectNodePath(project.root, item.id)
    .filter((node) => node.kind === 'component' || node.kind === 'subcomponent')
    .map((node) => node.name)
  return names.length ? names.join(' / ') : project.meta.name || project.root.name
}

/**
 * Signature of the local project state that changes effective DATA identities
 * or rates. Backend rows are versioned separately by the snapshot timestamp.
 */
export function dashboardDataCompileSignature(
  project: EestimateProject,
  items = collectDashboardItems(project.root)
): string {
  const usedProjectDataIds = new Set(
    items.map((item) => item.projectDataId).filter((id): id is string => Boolean(id))
  )
  return JSON.stringify({
    projectData: (project.projectData ?? [])
      .filter((definition) => usedProjectDataIds.has(definition.id))
      .map((definition) => ({
        id: definition.id,
        code: definition.code,
        description: definition.description,
        unit: definition.unit,
        kind: definition.kind,
        timelyRates: definition.timelyRates,
        rateSource: definition.rateSource,
        rateRefresh: definition.rateRefresh,
        timelyOverhead: definition.kind === 'ssr' ? definition.timelyOverhead : null,
        rate: projectDataRate(definition),
        outputQuantity: definition.kind === 'ssr' ? definition.outputQuantity : null,
        overheadPercent: definition.kind === 'ssr' ? definition.overheadPercent : null,
        sections: definition.kind === 'ssr' ? definition.sections : null,
        lead: definition.lead
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    items: items
      .map((item) => ({
        id: item.id,
        projectDataId: item.projectDataId ?? null,
        key: projectItemKey(item),
        signature: dashboardItemSignature(item),
        description: item.itemDescription ?? item.name,
        unit: item.unit ?? null,
        rate: item.rate ?? null
      }))
      .sort((a, b) => a.id.localeCompare(b.id)),
    shared: project.rateAnalysisOverrides ?? {},
    componentAllowances: componentAllowanceAudit(project),
    scoped: project.rateAnalysisScopedOverrides ?? {},
    lead: (project.leadChart?.applications ?? [])
      .map((application) => ({
        id: application.id,
        variantId: application.variantId,
        itemKey: application.itemKey,
        itemNodeId: application.itemNodeId,
        morthAppendixPath: application.morthAppendixPath,
        morthRootFactor: application.morthRootFactor,
        morthLeadVariantSignature: application.morthLeadVariantSignature,
        addonId: application.addonId,
        grossAmount: application.grossAmount,
        rateAddition: application.rateAddition,
        outputQuantity: application.outputQuantity
      }))
      .sort((a, b) => a.id.localeCompare(b.id))
  })
}

export function dashboardLeadCompileSignature(project: EestimateProject): string {
  const usedProjectDataIds = new Set(
    collectDashboardItems(project.root)
      .map((item) => item.projectDataId)
      .filter((id): id is string => Boolean(id))
  )
  return JSON.stringify({
    // Existing snapshots must be synced after separating SSR policy and fixing pipe zones.
    calculationVersion: 2,
    projectData: (project.projectData ?? [])
      .filter((definition) => usedProjectDataIds.has(definition.id))
      .map((definition) => ({
        id: definition.id,
        lead: projectDataLeadApplicability(definition)
      }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    variants: [...(project.leadChart?.variants ?? [])].sort((a, b) =>
      a.id.localeCompare(b.id)
    ),
    applications: [...(project.leadChart?.applications ?? [])].sort((a, b) =>
      a.id.localeCompare(b.id)
    )
  })
}

/** Local project state whose quantities and DATA classifications feed Seigniorage. */
export function dashboardSeigniorageCompileSignature(
  project: EestimateProject,
  items = collectDashboardItems(project.root)
): string {
  return JSON.stringify({
    data: dashboardDataCompileSignature(project, items),
    quantities: items
      .map((item) => ({ id: item.id, quantity: readFinalValueFromSnapshot(item) }))
      .sort((left, right) => left.id.localeCompare(right.id)),
    overrides: project.seigniorageOverrides ?? {}
  })
}

/** Compile the aggregate DATA rows represented by a dashboard snapshot. */
export function compileDataDashboardEntries(
  project: EestimateProject,
  snapshot: DashboardDataSnapshot,
  items = collectDashboardItems(project.root)
): CompiledDataDashboardEntry[] {
  const entries = new Map<string, CompiledDataDashboardEntry>()
  const firstUsageByKey = new Map<string, string>()
  for (const item of items) {
    const key = projectItemKey(item)
    if (!firstUsageByKey.has(key)) firstUsageByKey.set(key, item.id)
  }
  const applications = project.leadChart?.applications ?? []

  for (const item of items) {
    const baseKey = projectItemKey(item)
    const resolution = rateAnalysisOverrideResolution(project, item)
    const legacyTarget = firstUsageByKey.get(baseKey) === item.id
    const selectedAddonId =
      resolution.recipe?.dataVariant?.addonId ?? item.dataVariant?.addonId
    const linkedLeadApplications = applications.filter(
      (application) =>
        application.itemKey === baseKey &&
        (!application.addonId || application.addonId === selectedAddonId) &&
        (application.itemNodeId === item.id ||
          (!application.itemNodeId && legacyTarget))
    )
    const leadEdited = linkedLeadApplications.length > 0
    const manualEdited = typeof item.rate === 'number' && Number.isFinite(item.rate)
    const scope: CompiledDataScope = manualEdited || resolution.scope === 'item'
      ? 'item_edit'
      : leadEdited
        ? 'lead_edit'
        : resolution.scope === 'component'
          ? 'component_edit'
          : resolution.recipe
            ? 'shared_edit'
            : 'shared'
    const suffixes: string[] = []
    if (resolution.scopeNodeId) suffixes.push(`scope:${resolution.scopeNodeId}`)
    if (manualEdited) suffixes.push(`item:${item.id}`)
    if (leadEdited) suffixes.push(`lead:${item.id}`)
    const key = suffixes.length ? `${baseKey}::${suffixes.join('::')}` : baseKey
    const sourceRecipe = resolution.recipe ?? snapshot.recipes[item.id]
    const leadRate = scopedLeadRateAddition(
      applications,
      baseKey,
      item.id,
      legacyTarget,
      sourceRecipe?.outputQuantity ?? 0,
      selectedAddonId
    )
    let baseRate =
      dashboardItemIsSynced(snapshot, item) &&
      typeof snapshot.rates[item.id] === 'number'
        ? snapshot.rates[item.id]
        : null
    if (manualEdited) {
      baseRate = item.rate as number
    } else if (resolution.recipe) {
      // Price the edit against the year the project is now on. Calculating the
      // saved override on its own would return the rate of the year it was
      // edited in, however long ago that was — the sheet would print the
      // current year over an old number.
      const priced = dashboardRecipeForNode(project, snapshot, item) ?? resolution.recipe
      if (!priced.calculationStale && priced.recalculation?.calculatedRate != null && Number.isFinite(Number(priced.recalculation.calculatedRate))) {
        baseRate = Number(priced.recalculation.calculatedRate)
      } else if (!priced.calculationStale && !priced.miscellaneousDefaults && (priced.areaAllowancePercent ?? 0) <= 0 && typeof priced.publishedRate === 'number' && Number.isFinite(priced.publishedRate)) {
        baseRate = priced.publishedRate
      }
    }
    const recipe = dashboardRecipeForNode(project, snapshot, item)
    const leadPending = recipe?.morth && (morthLeadIssues(recipe, linkedLeadApplications, project.leadChart?.variants ?? []).length > 0 || !morthLeadPricingReady(recipe, linkedLeadApplications))
    const currentLeadRate = recipe?.morth && recipe.outputQuantity > 0
      ? ((recipe.morth.startingSummary?.totalCost ?? 0) - (recipe.morth.leadPricingBaseAmount ?? recipe.morth.startingSummary?.totalCost ?? 0)) / recipe.outputQuantity
      : leadRate
    const rate = baseRate === null || leadPending ? null : recipe?.morth
      ? morthFinalRate(recipe, !manualEdited && recipe.morth.startingSummary?.costReady === true
        ? recipe.morth.leadPricingBaseAmount ?? recipe.morth.startingSummary.totalCost : baseRate * recipe.outputQuantity, linkedLeadApplications)
      : baseRate + currentLeadRate
    const path = structuralPathLabel(project, item)
    const code = item.itemCode?.trim() || item.name
    const displayName = projectItemDisplayName(item)
    const existing = entries.get(key)
    if (existing) {
      existing.usageCount += 1
      existing.usages.push({ nodeId: item.id, path })
      existing.synced = existing.synced && dashboardItemIsSynced(snapshot, item)
      continue
    }

    entries.set(key, {
      key,
      baseKey,
      code,
      displayName,
      description: recipe?.description ?? item.itemDescription ?? item.name,
      unit: recipe?.unit ?? item.unit ?? null,
      source: item.itemSource ?? 'OTHERS',
      categoryKey: item.categoryKey ?? 'custom',
      scope,
      scopeNodeId: resolution.scopeNodeId,
      scopeName: resolution.scopeName,
      baseRate,
      leadRate: currentLeadRate,
      rate,
      usageCount: 1,
      usages: [{ nodeId: item.id, path }],
      representativeNodeId: item.id,
      synced: dashboardItemIsSynced(snapshot, item)
    })
  }

  return Array.from(entries.values()).sort((left, right) =>
    left.code.localeCompare(right.code, undefined, { numeric: true }) ||
    left.key.localeCompare(right.key)
  )
}

export function compiledDataRatesByNode(
  entries: CompiledDataDashboardEntry[]
): Record<string, number | null> {
  return Object.fromEntries(
    entries.flatMap((entry) =>
      entry.usages.map((usage) => [usage.nodeId, entry.rate] as const)
    )
  )
}

/** Compile all saved Lead variants and their exact application locations. */
export function compileLeadDashboardEntries(
  project: EestimateProject,
  snapshot: DashboardDataSnapshot
): CompiledLeadDashboardEntry[] {
  const items = collectDashboardItems(project.root)
  const itemsById = new Map(items.map((item) => [item.id, item]))
  const variants = project.leadChart?.variants ?? []
  const applications = project.leadChart?.applications ?? []
  const rates = snapshot.leadRates ?? []

  const compiled = variants
    .map((variant) => {
      let variantRate: number | null = null
      let rateUnit = ''
      let breakdown: import('../types/project').LeadRateCalculationLine[] | null = null
      let chargeBreakdown: import('./lead').LeadChargeBreakdown | undefined
      const pipeQuote = snapshot.pipeLeadQuotes?.[variant.id]
      if (variant.pipeLead && pipeQuote) {
        variantRate = pipeQuote.leadRatePerMetre
        rateUnit = pipeQuote.unit
        breakdown = [
          { label: 'Adopted rate from Public Health Table 6/7', expression: `${pipeQuote.diameterMm} mm · ${pipeQuote.pipeClassGroup.replaceAll('_', ' / ')}`, amount: pipeQuote.leadRatePerMetre }
        ]
      } else if (!variant.pipeLead && (rates.length || variant.rateSource === 'morth_transport')) {
        try {
          const calc = calculateLeadVariantChargeFromRows(rates, {
            year: project.meta.sorYear,
            zone: project.meta.sorZone ?? 'zone_3',
            conveyanceClass: variant.conveyanceClass,
            distanceKm: variant.materialName === 'Concrete delivery' ? variant.actualLeadKm ?? variant.leadKm : variant.leadKm,
            quantity: 1,
            liftM: variant.liftM,
            includedInitialLiftM: 3,
            includesAllLifts: false,
            mechanicalConveyanceReachesFinalPoint:
              variant.mechanicalConveyanceReachesFinalPoint ?? variant.leadKm > 0.15,
            handlingMode: variant.handlingMode,
            materialName: variant.materialName,
            includedBasis: 'none',
            customGrossRate:
              variant.rateSource === 'chart' ? null : variant.customGrossRate ?? null,
            chargeCode: variant.chargeCode
          })
          chargeBreakdown = calc
          variantRate = calc.grossRate
          rateUnit = calc.unit
          breakdown = calc.calculation?.rows ?? null
        } catch {
          // A stored application below is still a valid last-known cost.
        }
      }
      const linked = applications
        .filter((application) => application.variantId === variant.id)
        .map((application) => {
          const item = application.itemNodeId
            ? itemsById.get(application.itemNodeId)
            : items.find((candidate) => projectItemKey(candidate) === application.itemKey)
          return {
            applicationId: application.id,
            itemKey: application.itemKey,
            itemCode: item ? projectItemDisplayName(item) : application.itemCode,
            itemNodeId: application.itemNodeId,
            appliedAt: application.appliedAt,
            appliedPath: [item ? structuralPathLabel(project, item) : 'Shared DATA', application.morthAppendixLabel].filter(Boolean).join(' > '),
            unit: application.unit,
            quantity: application.quantity,
            variantRate: application.grossRate,
            variantAmount: application.grossAmount
          }
        })
      if (variantRate === null && linked.length) {
        variantRate = linked[0].variantRate
        rateUnit = linked[0].unit
      }
      return {
        variantId: variant.id,
        materialName: variant.materialName,
        variantName: variant.variantName?.trim() || variant.materialName,
        conveyanceClass: variant.conveyanceClass,
        active: variant.active !== false,
        leadKm: variant.rateSource === 'morth_transport' ? variant.actualLeadKm ?? variant.leadKm : variant.leadKm,
        liftM: variant.liftM,
        rateSource: variant.rateSource,
        pipeLead: variant.pipeLead,
        variantRate,
        rateUnit,
        breakdown: breakdown ?? undefined,
        chargeBreakdown,
        applications: linked
      }
    })

  // Default names: a variant's name is its material, and a second/third variant of
  // the same material becomes "Material 2", "Material 3", … A name the estimator
  // typed is kept as-is.
  const byMaterial = new Map<string, CompiledLeadDashboardEntry[]>()
  for (const entry of compiled) {
    byMaterial.set(entry.materialName, [...(byMaterial.get(entry.materialName) ?? []), entry])
  }
  const named = compiled.map((entry) => {
    if ((entry.variantName || '').trim() && entry.variantName !== entry.materialName) return entry
    const siblings = byMaterial.get(entry.materialName) ?? []
    const index = siblings.indexOf(entry)
    return index <= 0
      ? { ...entry, variantName: entry.materialName }
      : { ...entry, variantName: `${entry.materialName} ${index + 1}` }
  })

  return named
    .sort(
      (left, right) =>
        left.materialName.localeCompare(right.materialName) ||
        left.variantName.localeCompare(right.variantName)
    )
}

function projectWithLeadApplicationUpdates(
  project: EestimateProject,
  updates: LeadApplication[]
): EestimateProject {
  if (!updates.length) return project
  const byId = new Map(updates.map((application) => [application.id, application]))
  return {
    ...project,
    leadChart: {
      ...(project.leadChart ?? {
        points: [],
        assignments: [],
        itemChoices: []
      }),
      applications: (project.leadChart?.applications ?? []).map(
        (application) => byId.get(application.id) ?? application
      )
    }
  }
}

export function projectWithDashboardSnapshot(
  project: EestimateProject,
  dashboardSnapshot: DashboardDataSnapshot
): EestimateProject {
  return {
    ...projectWithLeadApplicationUpdates(project, dashboardSnapshot.leadApplicationUpdates ?? []),
    dashboardSnapshot
  }
}

/**
 * Re-price ordinary lead charges at the year being synced.
 *
 * Only the *rates* are recomputed. The quantity is the estimator's — it may
 * have been typed by hand — and the haul itself has not changed: the variant
 * still holds the same route, lift and handling. What changed is the schedule
 * those inputs are priced against.
 *
 * Current SOR tariff snapshots reprice on every explicit Sync, including the
 * same year/zone. Legacy snapshots retain their original refresh behavior.
 */
function repriceLeadApplications(
  project: EestimateProject,
  leadRates: LeadRateRow[],
  applicability: Map<string, unknown>,
  items: ProjectNode[],
  recipes: Record<string, RateAnalysisRecipe> = {}
): LeadApplication[] {
  const year = project.meta.sorYear ?? ''
  const zone = project.meta.sorZone ?? 'zone_3'
  const variants = new Map(
    (project.leadChart?.variants ?? []).map((variant) => [variant.id, variant])
  )
  const updates: LeadApplication[] = []
  for (const application of project.leadChart?.applications ?? []) {
    const variant = variants.get(application.variantId)
    // Pipe lead has its own refresh, which re-derives quantity from the quote.
    if (!variant || variant.pipeLead) continue
    const item = application.itemNodeId
      ? items.find((candidate) => candidate.id === application.itemNodeId)
      : items.find((candidate) => projectItemKey(candidate) === application.itemKey)
    if (item?.itemSource !== 'MORTH' && application.rateYear === year && application.rateZone === zone && !leadRates.some(row => row.source)) continue
    const scopeRecipe = item ? morthRecipeAtPath(recipes[item.id], application.morthAppendixPath) : undefined
    const info = parseLeadInfo(scopeRecipe?.morth ? morthLeadApplicability(scopeRecipe, true) : applicability.get(item?.itemCode?.trim() ?? ''))
    const description = `${item?.itemDescription ?? ''} ${application.itemCode}`
    try {
      const currentQuantity = scopeRecipe?.morth ? morthQuantityForLead(scopeRecipe, variant, true) : { quantity: application.quantity, unit: application.unit, source: application.quantitySource }
      const breakdown = calculateLeadVariantChargeFromRows(leadRates, {
        year,
        zone,
        conveyanceClass: variant.conveyanceClass,
        distanceKm: variant.materialName === 'Concrete delivery' ? variant.actualLeadKm ?? variant.leadKm : variant.leadKm,
        quantity: currentQuantity.quantity,
        liftM: variant.liftM,
        includedInitialLiftM: variant.includedInitialLiftM,
        includesAllLifts: variant.includesAllLifts,
        mechanicalConveyanceReachesFinalPoint:
          variant.mechanicalConveyanceReachesFinalPoint,
        handlingMode: handlingModeForData(info, variant, variant.handlingMode),
        materialName: variant.materialName,
        includedBasis: basisForData(info, variant.includedBasis, description, variant),
        customGrossRate: variant.rateSource === 'chart' ? null : variant.customGrossRate ?? null,
        chargeCode: variant.chargeCode,
        leadMultiplier: info.policy?.haulLegs ?? 1,
        leadRuleCode: info.sorRuleCode
      })
      const outputQuantity = scopeRecipe?.morth ? scopeRecipe.outputQuantity : application.outputQuantity || 0
      const rootFactor = item?.itemSource === 'MORTH' && recipes[item.id] ? morthScopeFactor(recipes[item.id], application.morthAppendixPath ?? []) : undefined
      const rootOutput = item?.itemSource === 'MORTH' ? recipes[item.id]?.outputQuantity : undefined
      updates.push({
        ...application,
        quantity: currentQuantity.quantity, unit: currentQuantity.unit, quantitySource: currentQuantity.source,
        outputQuantity,
        ...(rootFactor !== undefined && rootFactor !== null ? { morthRootFactor: rootFactor, morthRootOutputQuantity: rootOutput } : {}),
        morthLeadVariantSignature: item?.itemSource === 'MORTH' ? morthLeadVariantSignature(variant) : undefined,
        leadRate: breakdown.leadRate,
        loadingRate: breakdown.loadingRate,
        unloadingRate: breakdown.unloadingRate,
        liftRate: breakdown.liftRate,
        grossRate: breakdown.grossRate,
        grossAmount: breakdown.grossAmount,
        rateAddition:
          outputQuantity > 0 ? rootOutput ? breakdown.grossAmount * (rootFactor ?? 1) / rootOutput : breakdown.grossAmount / outputQuantity : application.rateAddition,
        netRate: breakdown.netRate,
        netAmount: breakdown.netAmount,
        calculation: breakdown.calculation,
        rateZone: zone,
        rateYear: year,
        appliedAt: new Date().toISOString()
      })
    } catch (reason) {
      // A charge this schedule cannot price keeps its stored figure and its old
      // `rateYear`, so the staleness stays visible instead of being papered over.
      if (leadRates.some(row => row.source)) {
        throw new Error(`Unable to refresh Lead for ${application.itemCode}: ${errorMessage(reason)}`)
      }
    }
  }
  return updates
}

async function refreshPipeLeadApplications(
  project: EestimateProject,
  recipes: Record<string, RateAnalysisRecipe>,
  items: ProjectNode[]
): Promise<LeadApplication[]> {
  const variants = new Map(
    (project.leadChart?.variants ?? [])
      .filter((variant) => variant.pipeLead)
      .map((variant) => [variant.id, variant])
  )
  if (!variants.size) return []
  return Promise.all(
    (project.leadChart?.applications ?? []).flatMap((application) => {
      const variant = variants.get(application.variantId)
      if (!variant?.pipeLead) return []
      const pipeLead = variant.pipeLead
      const item = application.itemNodeId
        ? items.find((candidate) => candidate.id === application.itemNodeId)
        : items.find((candidate) => projectItemKey(candidate) === application.itemKey)
      if (!item) return []
      const recipe = rateAnalysisOverrideForNode(project, item) ?? recipes[item.id]
      const materialItemCode = item.itemCode?.trim()
      if (!recipe || !materialItemCode) return []
      return [(
        async (): Promise<LeadApplication> => {
          const outputQuantity = recipe.outputQuantity || 1
          const quote = await fetchPipeLeadQuoteForMaterial({
            materialItemCode,
            sorYear: project.meta.sorYear,
            distanceKm: variant.actualLeadKm ?? variant.leadKm,
            quantity: outputQuantity,
            zone: project.meta.sorZone ?? 'zone_3',
            source: pipeLead
          })
          if (quote.pipeLeadItemCode !== pipeLead.pipeLeadItemCode) {
            throw new Error(
              `${materialItemCode} no longer maps to ${pipeLead.pipeLeadItemCode} for SOR ${project.meta.sorYear}.`
            )
          }
          const breakdown = pipeLeadQuoteBreakdown(
            quote,
            project.meta.sorZone ?? 'zone_3'
          )
          return {
            ...application,
            itemCode: projectItemDisplayName(item),
            quantity: breakdown.quantity,
            quantityManuallyEdited: false,
            quantitySource: `Published ${outputQuantity} ${quote.unit} SOR pipe-rate basis`,
            unit: breakdown.unit,
            leadRate: breakdown.leadRate,
            loadingRate: 0,
            unloadingRate: 0,
            liftRate: 0,
            grossRate: breakdown.grossRate,
            grossAmount: breakdown.grossAmount,
            outputQuantity,
            rateAddition: breakdown.grossAmount / outputQuantity,
            netRate: breakdown.netRate,
            netAmount: breakdown.netAmount,
            calculation: breakdown.calculation,
            rateZone: project.meta.sorZone ?? 'zone_3',
            rateYear: project.meta.sorYear,
            handlingWarning: undefined,
            handlingOverrideReason: undefined,
            deliveryAtSiteOverrideReason: undefined,
            deliveryAtSiteWarning: undefined,
            appliedAt: new Date().toISOString()
          }
        }
      )()]
    })
  )
}

/** DATA total Sync: refresh source rows, then recompile every effective DATA. */
export async function syncDataDashboardSnapshot(
  project: EestimateProject,
  items = collectDashboardItems(project.root)
): Promise<DashboardDataSnapshot> {
  const data = await fetchDashboardItemData(project, items)
  const merged = mergeDashboardItemData(project, items, data)
  const syncedAt = new Date().toISOString()
  return {
    ...merged,
    syncedAt,
    dataSyncedAt: syncedAt,
    dataCompileSignature: dashboardDataCompileSignature(project, items),
    dataDashboardEntries: compileDataDashboardEntries(project, merged, items),
    componentSyncedAt: {},
    projectSyncedAt: undefined
  }
}

/**
 * Refresh one logical DATA directly from its individual screen.
 *
 * Every usage of that DATA identity is passed in by the caller so its cached
 * recipe remains consistent project-wide. Aggregate DATA, Component, and
 * Project compilations are invalidated because their frozen totals still need
 * an explicit recompile after this source refresh.
 */
export async function syncIndividualDataSnapshot(
  project: EestimateProject,
  items: ProjectNode[]
): Promise<DashboardDataSnapshot> {
  const data = await fetchDashboardItemData(project, items)
  const merged = mergeDashboardItemData(project, items, data)
  return {
    ...merged,
    dataSyncedAt: undefined,
    dataCompileSignature: undefined,
    componentSyncedAt: {},
    projectSyncedAt: undefined
  }
}

function structuralDashboardNodes(sections: ProjectNode[]): ProjectNode[] {
  const nodes: ProjectNode[] = []
  const seen = new Set<string>()
  const visit = (node: ProjectNode): void => {
    if (
      (node.kind === 'component' || node.kind === 'subcomponent') &&
      !seen.has(node.id)
    ) {
      seen.add(node.id)
      nodes.push(node)
    }
    node.children.forEach(visit)
  }
  sections.forEach(visit)
  return nodes
}

/**
 * Component Sync's local compilation phase. DATA must already have been synced.
 * The resulting totals are the only component-cost inputs consumed by Project Sync.
 */
export function compileComponentDashboardSnapshots(
  project: EestimateProject,
  snapshot: DashboardDataSnapshot,
  sections: ProjectNode[]
): DashboardDataSnapshot {
  const syncedAt = new Date().toISOString()
  const compiledRates = compiledDataRatesByNode(
    snapshot.dataDashboardEntries ?? compileDataDashboardEntries(project, snapshot)
  )
  const nodes = structuralDashboardNodes(sections)
  const componentSyncedAt = { ...(snapshot.componentSyncedAt ?? {}) }
  const componentRates = { ...(snapshot.componentRates ?? {}) }
  const componentRecipes = { ...(snapshot.componentRecipes ?? {}) }
  const componentTotals = { ...(snapshot.componentTotals ?? {}) }
  const componentCompileSignatures = {
    ...(snapshot.componentCompileSignatures ?? {})
  }

  for (const node of nodes) {
    const items = collectDashboardItems(node)
    const itemIds = new Set(items.map((item) => item.id))
    const rates = Object.fromEntries(
      Object.entries(compiledRates).filter(([itemId]) => itemIds.has(itemId))
    )
    const recipes: Record<string, RateAnalysisRecipe> = Object.fromEntries(
      items.flatMap((item) => {
        const recipe = dashboardRecipeForNode(project, snapshot, item)
        return recipe ? [[item.id, recipe]] : []
      })
    )
    componentSyncedAt[node.id] = syncedAt
    componentRates[node.id] = rates
    componentRecipes[node.id] = recipes
    componentTotals[node.id] = componentItemsTotal(
      project,
      node,
      (item) => rates[item.id],
      true
    )
    componentCompileSignatures[node.id] = dashboardComponentCompileSignature(
      project,
      items
    )
  }

  return {
    ...snapshot,
    syncedAt,
    projectSyncedAt: undefined,
    componentSyncedAt,
    componentRates,
    componentRecipes,
    componentTotals,
    componentCompileSignatures
  }
}

/** Lead total Sync: refresh Lead rows and compile variants/applications. */
export async function refreshMorthLeadSnapshot(
  project: EestimateProject,
  snapshot = project.dashboardSnapshot
): Promise<DashboardDataSnapshot | undefined> {
  if (!snapshot) return snapshot
  const recipes = { ...snapshot.recipes }
  const applicationUpdates = new Map((snapshot.leadApplicationUpdates ?? []).map(application => [application.id, application]))
  let changed = false
  for (const item of collectDashboardItems(project.root)) {
    const recipe = dashboardRecipeForNode(project, snapshot, item)
    if (!recipe?.morth) continue
    const key = projectItemKey(item)
    const storedApplications = (project.leadChart?.applications ?? []).filter(app => app.itemKey === key && app.itemNodeId === item.id)
    const applications = normalizeMorthLeadApplications(recipe, storedApplications, project.leadChart?.variants ?? [])
    applications.forEach((application, index) => {
      if (application !== storedApplications[index]) {
        applicationUpdates.set(application.id, application)
        changed = true
      }
    })
    if (morthLeadPricingReady(recipe, applications)) continue
    recipes[item.id] = await priceMorthLead(recipe, applications, project.leadChart?.variants ?? [])
    changed = true
  }
  return changed ? { ...snapshot, recipes, leadApplicationUpdates: [...applicationUpdates.values()], dataCompileSignature: undefined, dataSyncedAt: undefined, componentSyncedAt: {}, projectSyncedAt: undefined } : snapshot
}

export async function syncLeadDashboardSnapshot(
  project: EestimateProject,
  items = collectDashboardItems(project.root)
): Promise<DashboardDataSnapshot> {
  const leadCodes = Array.from(
    new Set(
      items
        .filter((item) => item.itemSource === 'SSR' && item.itemCode)
        .map((item) => item.itemCode as string)
    )
  )
  const pipeVariants = project.leadChart?.variants?.filter((variant) => variant.pipeLead) ?? []
  const customLeadMetadata = Object.fromEntries(
    items.flatMap((item) => {
      const definition = projectDataForNode(project.projectData, item)
      return definition && projectDataHasLead(definition)
        ? [[definition.code, projectDataLeadApplicability(definition)] as const]
        : []
    })
  )
  const [itemData, leadRates, applicability, pipeLeadQuoteEntries] = await Promise.all([
    fetchDashboardItemData(project, items),
    fetchLeadRates(project.meta.sorYear, project.meta.sorZone ?? 'zone_3', true),
    fetchSsrLeadApplicability(leadCodes),
    Promise.all(
      pipeVariants.map(async (variant) => [
        variant.id,
        await fetchPipeLeadQuote({
          pipeLeadItemCode: variant.pipeLead!.pipeLeadItemCode,
          sorYear: project.meta.sorYear,
          distanceKm: variant.actualLeadKm ?? variant.leadKm,
          quantity: 1,
          zone: project.meta.sorZone ?? 'zone_3',
          source: variant.pipeLead
        })
      ] as const)
    )
  ])
  const merged = mergeDashboardItemData(project, items, itemData)
  const leadMetadata = new Map<string, unknown>([
    ...Array.from(applicability, ([code, row]) => [code, row.lead_applicability] as const),
    ...Object.values(merged.recipes).filter(recipe => recipe.itemSource === 'SOR' || recipe.itemSource === 'MORTH')
      .map(recipe => [recipe.itemCode, recipe.leadApplicability] as const),
    ...Object.entries(customLeadMetadata)
  ])
  const leadApplicationUpdates = [
    ...repriceLeadApplications(project, leadRates, leadMetadata, items, merged.recipes),
    ...(await refreshPipeLeadApplications(project, merged.recipes, items))
  ]
  const projectWithCurrentPipeLead = projectWithLeadApplicationUpdates(
    project,
    leadApplicationUpdates
  )
  const priced = await refreshMorthLeadSnapshot(projectWithCurrentPipeLead, merged) ?? merged
  const syncedAt = new Date().toISOString()
  const withLead: DashboardDataSnapshot = {
    ...priced,
    syncedAt,
    dataSyncedAt: undefined,
    componentSyncedAt: {},
    projectSyncedAt: undefined,
    leadSyncedAt: syncedAt,
    leadCompileSignature: dashboardLeadCompileSignature(projectWithCurrentPipeLead),
    leadRates,
    pipeLeadQuotes: Object.fromEntries(pipeLeadQuoteEntries),
    leadApplicationUpdates,
    leadApplicability: Object.fromEntries(leadMetadata)
  }
  return {
    ...withLead,
    leadDashboardEntries: compileLeadDashboardEntries(projectWithCurrentPipeLead, withLead)
  }
}

/** Total Seigniorage Dashboard Sync, shared by its own button and Project Sync. */
export async function syncSeigniorageDashboardSnapshot(
  project: EestimateProject
): Promise<DashboardDataSnapshot> {
  const previous = dashboardContextMatches(project.dashboardSnapshot, project)
    ? project.dashboardSnapshot
    : undefined
  const items = collectDashboardItems(project.root)
  const dataSignature = dashboardDataCompileSignature(project, items)
  // A Seigniorage-only Sync must still see newly added DATA. Normally Project
  // Sync has already prepared this snapshot; this fills the gap for a user who
  // opens Seigniorage directly after adding a Material/Machinery resource.
  const hasProjectData = items.some((item) => item.itemSource === 'PROJECT_DATA')
  const sourceSnapshot = hasProjectData && previous?.dataCompileSignature !== dataSignature
    ? await syncDataDashboardSnapshot(project, items)
    : previous ?? emptySnapshot(project)
  const [seigniorageCharges, seignioragePolicies] = await Promise.all([
    fetchSeigniorageCharges(),
    fetchSeignioragePolicies(projectSeigniorageItemCodes(project))
  ])
  const syncedAt = new Date().toISOString()
  return {
    ...sourceSnapshot,
    syncedAt,
    projectSyncedAt: undefined,
    seigniorageSyncedAt: syncedAt,
    seigniorageCompileSignature: dashboardSeigniorageCompileSignature(project, items),
    context: dashboardContext(project),
    seigniorageCharges,
    seignioragePolicies
  }
}

export async function syncProjectDashboardSnapshot(
  project: EestimateProject,
  items: ProjectNode[]
): Promise<DashboardDataSnapshot> {
  // Project Sync deliberately invokes the same total-dashboard operations in
  // dependency order. Each step receives the stored output of the prior step.
  // Lead feeds DATA, DATA gives the components their rates and descriptions,
  // and Seigniorage is charged on the quantities those components settle on.
  const lead = await syncLeadDashboardSnapshot(project, items)
  const afterLead = projectWithDashboardSnapshot(project, lead)
  const data = await syncDataDashboardSnapshot(afterLead, items)
  const afterData = projectWithDashboardSnapshot(afterLead, data)
  const topLevelComponents = project.root.children.filter(
    (node) => node.kind === 'component'
  )
  const components = compileComponentDashboardSnapshots(
    afterData,
    data,
    topLevelComponents
  )
  const afterComponents = projectWithDashboardSnapshot(afterData, components)
  // Carries the compiled component output forward: the seigniorage step layers
  // its charge and policy tables onto the snapshot it is given.
  const seigniorage = await syncSeigniorageDashboardSnapshot(afterComponents)
  const gstRules = await fetchGstRateRules()
  const syncedAt = new Date().toISOString()
  const projectRates = Object.assign(
    {},
    ...topLevelComponents.map((component) => components.componentRates?.[component.id] ?? {})
  ) as Record<string, number | null>
  const projectRecipes = Object.assign(
    {},
    ...topLevelComponents.map(
      (component) => components.componentRecipes?.[component.id] ?? {}
    )
  ) as Record<string, RateAnalysisRecipe>

  // `seigniorage` was built on top of the compiled component snapshot, so it
  // already carries the component output as well as the charge tables.
  return {
    ...seigniorage,
    syncedAt,
    projectSyncedAt: syncedAt,
    projectItemsSignature: dashboardItemsSignature(items),
    gstRules,
    projectRates,
    projectRecipes
  }
}
