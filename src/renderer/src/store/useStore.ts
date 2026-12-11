import { create } from 'zustand'
import type {
  ComponentTemplateId,
  ConveyanceClass,
  DataVariantSelection,
  DashboardDataSnapshot,
  EestimateProject,
  BundData,
  BundItemRole,
  GuideWallData,
  GuideWallMaterialRef,
  TemplateMaterialRef,
  LeadApplication,
  ItemEditorType,
  LeadAssignment,
  LeadChart,
  LeadMapDirection,
  LeadPoint,
  LeadPrintSettings,
  LeadVariant,
  PipeLeadSource,
  ProjectLocation,
  ProjectMiscellaneousItem,
  NodeSettings,
  PrintConfig,
  ProjectMeta,
  ProjectNode,
  ProjectDataDefinition,
  ProjectDataDefinitionInput,
  ProjectChargeSettings,
  DocumentFinalNumber,
  DocumentPrintArea,
  GridCraftDocument,
  CanalData,
  ProjectAreaAllowance
} from '../types/project'
import type { MasterItem } from '../lib/masterData'
import { validateSorInsertion } from '../lib/sorSource'
import { sorRecipeSnapshots } from '../lib/sorEstimate'
import { flushGridCraftEditor, hasPendingGridCraftEdits } from '../lib/gridcraft/editorSession'
import { gridCraftFinalName, type GridCraftMemberFinal } from '../lib/gridcraft/layout'
import { usesGridCraftMeasurement } from '../lib/gridcraft/scope'
import { readFinalValueFromSnapshot } from '../lib/finalNumber'
import {
  collectProjectItemGroups,
  projectItemKey
} from '../lib/projectItems'
import { PROJECT_DATA_CATEGORY } from '../lib/projectData'
import type { SlrbData } from '../types/slrb'
import { defaultSlrbData, syncAllSlrbItems } from '../lib/slrb'
import { retireDefaultCreatedData, nextProjectDataCode } from '../lib/projectDataDefaults'
import { pendingProjectDataRates, projectDataUsesTimelyRates } from '../lib/projectDataRateLinks'
import { canonicalLeadConveyanceClass } from '../lib/leadApplicability'
import {
  normalizeLeadApplications,
  upsertUniqueLeadApplication
} from '../lib/leadApplications'
import { normalizeLeadPrintSettings as normalizeLeadPrintLayoutSettings } from '../lib/leadPrintLayout'
import type { IDocumentData } from '@univerjs/core'
import type { RateAnalysisRecipe } from '../types/rateAnalysis'
import type {
  BundSimulationCaseId,
  BundSimulationData,
  BundSimulationRun
} from '../types/bundSimulation'
import { BUND_SIMULATION_CASES } from '../types/bundSimulation'
import type { RecentEntry } from '../types/eestimateApi'
import {
  addChild,
  addChildren,
  canReorderBetween,
  createDraftProject,
  createNode,
  findNode,
  findStructureNameConflict,
  findParent,
  moveNode,
  newId,
  patchNode,
  patchNodes,
  projectTreeIndex,
  removeNode,
  reorderSibling,
  resolveItemParent,
  structureNamesAreAvailable,
  type ReorderEdge
} from '../lib/tree'
import {
  defaultGuideWallData,
  materializeSections,
  polylineLengthM,
  syncGuideWallItems
} from '../lib/guideWall'
import {
  applyBundMasterMetadata,
  defaultBundData,
  migrateBundData,
  syncBundItems,
  unresolvedBundMaterialCodes,
  type BundMasterMetadata
} from '../lib/bund'
import { defaultCanalData, migrateCanalData, syncCanalItems, unresolvedCanalMaterialCodes } from '../lib/canal'
import type { ImportedComponentSpec } from '../lib/geometryImport'
import { foldsIntoPreviousEntry, MAX_HISTORY, type HistoryRun } from './history'
import { compactProjectForSave, expandLoadedProject } from '../lib/projectFile'
import { mergeBundSimulationRuns } from '../lib/bundSimulation'
import type { DocumentSettings } from '../lib/typist-output/documentSettings'
import { ensureProjectHasCoverEmblem } from '../lib/typist-output/coverTypst'
import { LEAD_MAP_IMAGE_PATH } from '../lib/leadMapGeometry'
import { mergeLeadMapShadowFiles, stripLeadMapShadowFiles } from '../lib/leadMapCapture'
import { collectSharedMembers, findSharedContentSource, findSharedOwner, findSharedPrintSource } from '../lib/sharedSheet'

const SSR_ITEM_TABLE = 'ssr_item'

function materialWithVariant<T extends TemplateMaterialRef | null | undefined>(
  ref: T,
  code: string,
  selection: DataVariantSelection
): T {
  if (!ref || ref.code !== code) return ref
  return {
    ...ref,
    unit: selection.unit ?? ref.unit,
    dataVariant: selection
  } as T
}

function guideWallWithVariant(
  data: GuideWallData,
  code: string,
  selection: DataVariantSelection
): GuideWallData {
  return {
    ...data,
    wallMaterial: materialWithVariant(data.wallMaterial, code, selection),
    baseMaterial: materialWithVariant(data.baseMaterial, code, selection),
    excavationMaterial: materialWithVariant(data.excavationMaterial, code, selection),
    sections: data.sections.map((section) => ({
      ...section,
      wallMaterial: materialWithVariant(section.wallMaterial, code, selection),
      baseMaterial: materialWithVariant(section.baseMaterial, code, selection)
    }))
  }
}

function bundWithVariant(
  data: BundData,
  code: string,
  selection: DataVariantSelection
): BundData {
  const pitchingUsesCode = data.pitchingMaterial?.code === code
  return {
    ...data,
    clearanceMaterial: materialWithVariant(data.clearanceMaterial, code, selection),
    strippingMaterial: materialWithVariant(data.strippingMaterial, code, selection),
    formationMaterial: materialWithVariant(data.formationMaterial, code, selection),
    rollingMaterial: materialWithVariant(data.rollingMaterial, code, selection),
    heartingMaterial: materialWithVariant(data.heartingMaterial, code, selection),
    heartingRollingMaterial: materialWithVariant(
      data.heartingRollingMaterial,
      code,
      selection
    ),
    turfingMaterial: materialWithVariant(data.turfingMaterial, code, selection),
    pitchingMaterial: materialWithVariant(data.pitchingMaterial, code, selection),
    pitchingBeddingMaterial:
      pitchingUsesCode && selection.addonId === 'murum_bed_15cm'
        ? null
        : materialWithVariant(data.pitchingBeddingMaterial, code, selection),
    pitchingMetalMaterial: materialWithVariant(data.pitchingMetalMaterial, code, selection),
    horizontalFilterMaterial: materialWithVariant(
      data.horizontalFilterMaterial,
      code,
      selection
    ),
    verticalFilterMaterial: materialWithVariant(data.verticalFilterMaterial, code, selection),
    rockToeMaterial: materialWithVariant(data.rockToeMaterial, code, selection),
    rockToeFilterMaterial: materialWithVariant(data.rockToeFilterMaterial, code, selection),
    rockToeExcavationMaterial: materialWithVariant(
      data.rockToeExcavationMaterial,
      code,
      selection
    ),
    chuteDrainExcavationMaterial: materialWithVariant(
      data.chuteDrainExcavationMaterial,
      code,
      selection
    ),
    chuteDrainLiningMaterial: materialWithVariant(
      data.chuteDrainLiningMaterial,
      code,
      selection
    ),
    soilBands: data.soilBands.map((band) => ({
      ...band,
      material: materialWithVariant(band.material, code, selection)
    })),
    excavationBands: Object.fromEntries(
      Object.entries(data.excavationBands).map(([role, bands]) => [
        role,
        bands.map((band) => ({
          ...band,
          material: materialWithVariant(band.material, code, selection)
        }))
      ])
    ) as BundData['excavationBands'],
    upstreamToe: {
      ...data.upstreamToe,
      excavationMaterial: materialWithVariant(
        data.upstreamToe.excavationMaterial,
        code,
        selection
      ),
      buildMaterial: materialWithVariant(data.upstreamToe.buildMaterial, code, selection)
    },
    downstreamToe: {
      ...data.downstreamToe,
      excavationMaterial: materialWithVariant(
        data.downstreamToe.excavationMaterial,
        code,
        selection
      ),
      buildMaterial: materialWithVariant(data.downstreamToe.buildMaterial, code, selection)
    }
  }
}

function normalizeNode(node: ProjectNode): ProjectNode {
  const children = node.children.map(normalizeNode)
  if (node.kind !== 'item') return { ...node, children }

  const itemCode = node.itemCode?.trim()
  const isSplit = Boolean(node.splitFromItemKey)
  const masterDescription =
    itemCode && !isSplit && node.name !== itemCode
      ? node.itemDescription ?? node.name
      : node.itemDescription

  return {
    ...node,
    children,
    name: isSplit ? node.name : itemCode || node.name,
    itemDescription: masterDescription,
    itemEditorType: node.itemEditorType ?? 'spreadsheet',
    categoryKey: node.itemSource === 'SSR' ? SSR_ITEM_TABLE : node.categoryKey,
    createdDataId: isSplit ? node.createdDataId ?? node.id : node.createdDataId
  }
}

function normalizeRateAnalysisOverrides(
  overrides: Record<string, RateAnalysisRecipe> | undefined
): Record<string, RateAnalysisRecipe> {
  const normalized: Record<string, RateAnalysisRecipe> = {}
  for (const recipe of Object.values(overrides ?? {})) {
    const next =
      recipe.itemSource === 'SSR' && !recipe.itemKey.startsWith('SPLIT:')
        ? {
            ...recipe,
            categoryKey: SSR_ITEM_TABLE,
            itemKey: recipe.dataVariant
              ? `SSR:${SSR_ITEM_TABLE}:${recipe.itemCode}:${recipe.dataVariant.kind}:${recipe.dataVariant.key}`
              : `SSR:${SSR_ITEM_TABLE}:${recipe.itemCode}`
          }
        : recipe
    normalized[next.itemKey] = next
  }
  return normalized
}

function normalizeScopedRateAnalysisOverrides(
  overrides: Record<string, Record<string, RateAnalysisRecipe>> | undefined
): Record<string, Record<string, RateAnalysisRecipe>> {
  return Object.fromEntries(
    Object.entries(overrides ?? {}).map(([scopeNodeId, recipes]) => [
      scopeNodeId,
      normalizeRateAnalysisOverrides(recipes)
    ])
  )
}

function collectSubtreeState(node: ProjectNode): { nodeIds: Set<string>; itemKeys: Set<string> } {
  const nodeIds = new Set<string>()
  const itemKeys = new Set<string>()
  const visit = (current: ProjectNode): void => {
    nodeIds.add(current.id)
    if (current.kind === 'item') itemKeys.add(projectItemKey(current))
    current.children.forEach(visit)
  }
  visit(node)
  return { nodeIds, itemKeys }
}

function withoutKeys<T>(source: Record<string, T> | undefined, keys: Set<string>): Record<string, T> {
  return Object.fromEntries(
    Object.entries(source ?? {}).filter(([key]) => !keys.has(key))
  )
}

function normalizeLeadChart(chart: LeadChart | undefined): LeadChart {
  const variants = Array.isArray(chart?.variants)
    ? chart.variants.map(normalizeLeadVariant)
    : []
  return {
    points: Array.isArray(chart?.points) ? chart.points : [],
    assignments: Array.isArray(chart?.assignments)
      ? chart.assignments.map((assignment) => ({ ...assignment, active: assignment.active !== false }))
      : [],
    itemChoices: Array.isArray(chart?.itemChoices) ? chart.itemChoices : [],
    variants,
    applications: normalizeLeadApplications(
      Array.isArray(chart?.applications) ? chart.applications : [],
      variants
    ),
    mapDirections: Array.isArray(chart?.mapDirections)
      ? chart.mapDirections.map(normalizeLeadMapDirection)
      : [],
    printSettings: normalizeLeadPrintSettings(chart?.printSettings)
  }
}

function normalizeLeadMapDirection(direction: LeadMapDirection): LeadMapDirection {
  return {
    ...direction,
    label: direction.label?.trim() || 'Lead direction',
    color: direction.color || '#0e639c',
    points: Array.isArray(direction.points)
      ? direction.points.filter(
          (point) => Number.isFinite(point.lat) && Number.isFinite(point.lon)
        )
      : [],
    active: direction.active !== false,
    createdAt: direction.createdAt || new Date().toISOString()
  }
}

function normalizeLeadPrintSettings(settings: LeadPrintSettings | undefined): LeadPrintSettings {
  return normalizeLeadPrintLayoutSettings(settings)
}

function normalizeLeadVariant(variant: LeadVariant): LeadVariant {
  const materialName = /\b(?:mur+um|mor+um)\b/i.test(variant.materialName)
    ? 'Earth'
    : variant.materialName
  return {
    ...variant,
    materialName,
    viaPointIds: Array.isArray(variant.viaPointIds)
      ? variant.viaPointIds.filter((pointId) => typeof pointId === 'string' && pointId.length > 0)
      : [],
    routeGeometry: Array.isArray(variant.routeGeometry)
      ? variant.routeGeometry.filter(
          (point) => Number.isFinite(point.lat) && Number.isFinite(point.lon)
        )
      : undefined,
    firstMileGeometry: Array.isArray(variant.firstMileGeometry)
      ? variant.firstMileGeometry.filter(
          (point) => Number.isFinite(point.lat) && Number.isFinite(point.lon)
        )
      : undefined,
    lastMileGeometry: Array.isArray(variant.lastMileGeometry)
      ? variant.lastMileGeometry.filter(
          (point) => Number.isFinite(point.lat) && Number.isFinite(point.lon)
        )
      : undefined,
    firstMileMode: variant.firstMileMode === 'manual' ? 'manual' : 'auto',
    firstMileKm: Number.isFinite(variant.firstMileKm) ? Math.max(variant.firstMileKm!, 0) : 0,
    lastMileMode: variant.lastMileMode === 'manual' ? 'manual' : 'auto',
    lastMileKm: Number.isFinite(variant.lastMileKm) ? Math.max(variant.lastMileKm!, 0) : 0,
    roadRouteKm: Number.isFinite(variant.roadRouteKm)
      ? Math.max(variant.roadRouteKm!, 0)
      : undefined,
    pipeLead: variant.pipeLead
      ? {
          ...variant.pipeLead,
          handlingIncluded: [...variant.pipeLead.handlingIncluded]
        }
      : undefined,
    conveyanceClass: canonicalLeadConveyanceClass(variant.materialName, variant.conveyanceClass),
    active: variant.active !== false
  }
}

function normalizeLeadSelection(selection: LeadSelection): LeadSelection {
  if (!selection.conveyanceClass) return selection
  const materialName = /\b(?:mur+um|mor+um)\b/i.test(selection.materialName)
    ? 'Earth'
    : selection.materialName
  return {
    ...selection,
    materialName,
    pipeLead: selection.pipeLead
      ? {
          ...selection.pipeLead,
          handlingIncluded: [...selection.pipeLead.handlingIncluded]
        }
      : undefined,
    conveyanceClass: canonicalLeadConveyanceClass(
      materialName,
      selection.conveyanceClass as ConveyanceClass
    )
  }
}

/** Backfill fields that older `.eestimate` files may lack. */
/**
 * Every project carries a Front Page and an Introduction, in that order, as the
 * first children of the Title. Applied on load as well as on creation, so
 * projects made before these pages existed pick them up when next opened.
 */
function ensurePinnedPages(root: ProjectNode): ProjectNode {
  const pinned: Array<{ template: 'front' | 'introduction'; name: string }> = [
    { template: 'front', name: 'Front Page' },
    { template: 'introduction', name: 'Introduction' }
  ]
  let children = root.children
  // Inserted back to front so the declared order above is what ends up on top.
  for (const { template, name } of [...pinned].reverse()) {
    if (children.some((child) => child.pageTemplate === template)) continue
    children = [createNode('page', name, { pageTemplate: template }), ...children]
  }
  return children === root.children ? root : { ...root, children }
}

export function ensureTemplateComponentsSynced(root: ProjectNode): ProjectNode {
  let next = root
  const visit = (node: ProjectNode): void => {
    if (node.templateId === 'guide-wall' || node.guideWall) {
      const gw = node.guideWall
      const hasLength =
        (gw?.lengthM ?? 0) > 0 ||
        (node.workingLine && node.workingLine.length >= 2) ||
        (gw?.alignment && gw.alignment.length >= 2)
      const hasItems = node.children.some((c) => c.kind === 'item')
      if (hasLength && (!hasItems || !gw?.sections?.length)) {
        next = syncGuideWallItems(next, node.id)
      }
    } else if (node.templateId === 'bund' || node.bund) {
      const bund = node.bund
      const hasLength =
        (bund?.lengthM ?? 0) > 0 ||
        (node.workingLine && node.workingLine.length >= 2) ||
        (bund?.alignment && bund.alignment.length >= 2)
      const hasItems = node.children.some((c) => c.kind === 'item')
      if (hasLength && !hasItems) {
        next = syncBundItems(next, node.id)
      }
    } else if (node.canal) {
      next = syncCanalItems(
        patchNode(next, node.id, { canal: migrateCanalData(node.canal) }),
        node.id
      )
    }
    node.children.forEach(visit)
  }
  visit(root)
  return syncAllSlrbItems(next)
}

function normalizeLoaded(rawData: EestimateProject): EestimateProject {
  // Files written compacted carry their recipe indexes as id lists; put the
  // maps back before anything reads the snapshot.
  const data = expandLoadedProject(rawData)
  const normalizedRoot = ensureTemplateComponentsSynced(normalizeNode(data.root))
  return retireDefaultCreatedData(ensureProjectHasCoverEmblem({
    ...data,
    meta: {
      ...data.meta,
      sorZone: data.meta.sorZone ?? 'zone_3',
      areaAllowancePercent: data.meta.areaAllowancePercent ?? 0,
      flags: data.meta.flags ?? [],
      taxSettings: data.meta.taxSettings ?? {
        mode: 'automatic',
        recipientType: 'CENTRAL_STATE_UT_LOCAL'
      }
    },
    id: data.id || newId(),
    root: ensurePinnedPages(normalizedRoot),
    leadChart: normalizeLeadChart(data.leadChart),
    rateAnalysisOverrides: normalizeRateAnalysisOverrides(data.rateAnalysisOverrides),
    rateAnalysisScopedOverrides: normalizeScopedRateAnalysisOverrides(
      data.rateAnalysisScopedOverrides
    ),
    miscellaneousItems: (data.miscellaneousItems ?? []).filter(
      (item) => item.name.trim() && Number.isFinite(item.cost) && item.cost >= 0
    ),
    earthworkOverrides: data.earthworkOverrides ?? {}
  }))
}

export type AppView = 'home' | 'newproject' | 'project' | 'cluster'
export type ActivityView =
  | 'explorer'
  | 'search'
  | 'lead'
  | 'data'
  | 'sourcecontrol'

export type DataDashboardSection = 'dashboard' | 'created' | 'catalogue' | 'rates' | 'individual-costs'

interface AddItemState {
  open: boolean
  parentId: string | null
  /** When set, the storage step defaults to appending into this shared sheet. */
  presetSharedSheet?: { id: string; name: string; growFromItemId?: string | null } | null
}

interface AddPageState {
  open: boolean
  parentId: string | null
}

interface AddStructureState {
  open: boolean
  kind: 'component' | 'subcomponent'
  parentId: string | null
  editNodeId?: string | null
}

interface SettingsState {
  open: boolean
  nodeId: string | null
}

export interface AnalysisSelection {
  key: string
  nodeId: string
  recipeOnly: boolean
  /** Structural branch selected from DATA. Missing means the shared DATA recipe. */
  scopeNodeId?: string
}

export interface LeadSelection {
  materialName: string
  conveyanceClass?: string
  variantId?: string
  pipeLead?: PipeLeadSource
}

export interface SeigniorageSelection {
  seigCode: string | null
  materialKey?: string | null
}

export interface BundSimulationActiveJob {
  projectId: string
  nodeId: string
  groupId: string
  caseId: BundSimulationCaseId
  sectionId: string
  chainage: number
  startedAt: string
  queuedJobs: Array<{ caseId: BundSimulationCaseId; subcase?: string }>
  totalJobs: number
  completedJobs: number
  currentRunId: string | null
  phase: BundSimulationJobPhase
  message: string
  cancelRequested: boolean
}

export type BundSimulationJobPhase =
  | 'starting'
  | 'preparing-model'
  | 'seepage-stage-1'
  | 'seepage-stage-2'
  | 'slip-search'
  | 'strength-reduction'
  | 'finalizing'

export interface BundSimulationProgressUpdate {
  runId: string
  phase: BundSimulationJobPhase
  message: string
  at: string
}

export interface BundSimulationNotice {
  id: string
  status: 'complete' | 'error' | 'cancelled'
  message: string
}

export type AppNotificationStatus =
  | 'running'
  | 'cancelling'
  | 'complete'
  | 'error'
  | 'cancelled'
  | 'update-available'
  | 'update-downloading'
  | 'update-downloaded'
  | 'update-error'

/** Ephemeral notification-centre row. It is never written into a project file. */
export interface AppNotification {
  id: string
  kind: 'simulation' | 'update' | 'map'
  status: AppNotificationStatus
  title: string
  message: string
  createdAt: string
  updatedAt: string
  read: boolean
  nodeId?: string
  caseId?: BundSimulationCaseId
  chainage?: number
  progress?: number
  version?: string
  releaseDate?: string
}

type AppNotificationInput = Omit<
  AppNotification,
  'createdAt' | 'updatedAt' | 'read'
>

interface StoreState {
  view: AppView
  activity: ActivityView
  dataDashboardSection: DataDashboardSection
  project: EestimateProject | null
  filePath: string | null
  dirty: boolean
  saveError: string | null
  selectedId: string | null
  renamingId: string | null
  expanded: Record<string, boolean>
  recent: RecentEntry[]
  globalSearch: string
  explorerFilter: string
  past: EestimateProject[]
  future: EestimateProject[]
  addItem: AddItemState
  addPage: AddPageState
  addStructure: AddStructureState
  settings: SettingsState
  analysisSelection: AnalysisSelection | null
  leadSelection: LeadSelection | null
  seigniorageSelection: SeigniorageSelection | null
  /** Ephemeral, application-level solver jobs; deliberately not project JSON. */
  bundSimulationJobs: Record<string, BundSimulationActiveJob>
  bundSimulationNotice: BundSimulationNotice | null
  appNotifications: AppNotification[]

  // lifecycle
  loadRecent: () => Promise<void>
  restoreLastSession: () => Promise<void>
  setActivity: (a: ActivityView) => void
  setDataDashboardSection: (section: DataDashboardSection) => void
  setGlobalSearch: (q: string) => void
  setExplorerFilter: (q: string) => void

  // project lifecycle
  goHome: () => void
  startNewProject: () => void
  createProject: (meta: ProjectMeta) => void
  openProjectFromDisk: () => Promise<void>
  openRecent: (path: string) => Promise<void>
  saveProject: (options?: { requireSaved?: boolean; background?: boolean }) => Promise<void>
  saveProjectAs: () => Promise<void>
  closeProject: () => void

  // tree
  select: (id: string | null) => void
  toggleExpand: (id: string) => void
  setExpanded: (id: string, value: boolean) => void
  beginRename: (id: string) => void
  cancelRename: () => void
  renameNode: (id: string, name: string) => void
  createPage: (parentId: string, name: string) => void
  addComponent: (parentId?: string) => void
  addSubcomponent: (parentId: string) => void
  createStructureNode: (
    name: string,
    location: ProjectLocation | null,
    templateId?: ComponentTemplateId,
    extra?: {
      areaAllowance?: ProjectAreaAllowance | null
      workingLine?: { lat: number; lng: number }[] | null
      manualLengthM?: number | null
    }
  ) => void
  setGuideWall: (nodeId: string, data: GuideWallData) => void
  setSlrb: (nodeId: string, data: SlrbData) => void
  setGuideWallMaterial: (
    nodeId: string,
    role: 'wall' | 'base' | 'excavation',
    item: MasterItem,
    sectionId?: string
  ) => void
  resetGuideWallSectionMaterial: (
    nodeId: string,
    role: 'wall' | 'base',
    sectionId: string
  ) => void
  setBund: (nodeId: string, data: BundData) => void
  startBundSimulationJob: (job: BundSimulationActiveJob) => boolean
  patchBundSimulationJob: (
    nodeId: string,
    patch: Partial<BundSimulationActiveJob>
  ) => void
  updateBundSimulationProgress: (progress: BundSimulationProgressUpdate) => void
  cancelBundSimulationJob: (nodeId: string) => Promise<boolean>
  finishBundSimulationJob: (
    nodeId: string,
    status: BundSimulationNotice['status'],
    message: string
  ) => void
  dismissBundSimulationNotice: () => void
  upsertAppNotification: (
    notification: AppNotificationInput,
    markUnread?: boolean
  ) => void
  markAllAppNotificationsRead: () => void
  dismissAppNotification: (id: string) => void
  clearFinishedAppNotifications: () => void
  /** Merge results into the latest node, never a run-start data snapshot. */
  appendBundSimulationRuns: (
    projectId: string,
    nodeId: string,
    fallbackSimulation: BundSimulationData,
    runs: BundSimulationRun[]
  ) => boolean
  setBundMaterial: (nodeId: string, role: BundItemRole, item: MasterItem) => void
  setCanal: (nodeId: string, data: CanalData) => void
  setNodeAreaAllowance: (nodeId: string, allowance: ProjectAreaAllowance | null) => void
  setNodeWorkingLocation: (
    nodeId: string,
    location: { lat: number; lng: number; label?: string } | null,
    workingLine?: { lat: number; lng: number }[] | null,
    allowance?: ProjectAreaAllowance | null
  ) => void
  openEditGeometry: (nodeId: string) => void
  createComponentsFromImport: (parentId: string, proposals: ImportedComponentSpec[]) => void
  createTemplatedComponentsFromImport: (
    parentId: string,
    templateId: ComponentTemplateId,
    proposals: ImportedComponentSpec[]
  ) => void
  /**
   * Fill in master metadata for every bund material still held as a bare code.
   * Returns the codes that remain unresolved so the caller can retry rather
   * than latching a one-shot guard on a lookup that may have failed.
   */
  resolveBundMaterials: (nodeId: string, masters: MasterItem[]) => string[]
  resolveCanalMaterials: (nodeId: string, masters: MasterItem[]) => string[]
  setTemplateCodeVariant: (
    nodeId: string,
    code: string,
    selection: DataVariantSelection
  ) => void
  addCustomItem: (parentId: string, name: string) => void
  addItemsFromMaster: (parentId: string, items: MasterItem[]) => void
  addSharedItemsFromMaster: (
    parentId: string,
    items: MasterItem[],
    opts: { sharedSheetId: string; sharedSheetName: string }
  ) => void
  addProjectDataItemsToSharedSheet: (
    parentId: string,
    projectDataIds: string[],
    opts: { sharedSheetId: string; sharedSheetName: string }
  ) => void
  attachItemToSharedSheet: (itemId: string, sharedSheetId: string, sharedSheetName?: string) => void
  renameSharedSheet: (sharedSheetId: string, name: string) => void
  mergeMeasurementItems: (itemIds: string[]) => Promise<void>
  detachItemFromSharedSheet: (itemId: string) => void
  createProjectData: (input: ProjectDataDefinitionInput) => ProjectDataDefinition | null
  refreshProjectDataRates: (force?: boolean) => Promise<void>
  updateProjectData: (id: string, input: ProjectDataDefinitionInput) => ProjectDataDefinition | null
  addProjectDataItems: (parentId: string, projectDataIds: string[]) => void
  deleteNode: (id: string) => void
  updateNodeSettings: (id: string, settings: NodeSettings) => void
  setItemEditorType: (id: string, editorType: ItemEditorType) => void
  setNodeDocument: (id: string, text: string) => void
  setGridCraftWorkbook: (id: string, workbook: GridCraftDocument, finalCell?: ProjectNode['finalCell'] | null, otherFinals?: Record<string, GridCraftMemberFinal>) => void
  setNodePrint: (id: string, print: PrintConfig) => void
  setNodeRate: (id: string, rate: number | null) => void
  updateMeta: (patch: Partial<ProjectMeta>) => void
  setDashboardSnapshot: (sourceProject: EestimateProject, snapshot: DashboardDataSnapshot) => boolean
  syncTemplateComponents: () => void
  setSeigniorageSlabThickness: (itemNodeId: string, thicknessMm: number | null) => void
  addMiscellaneousItem: (item: Omit<ProjectMiscellaneousItem, 'id' | 'createdAt'>) => void
  removeMiscellaneousItem: (id: string) => void
  setEarthworkOverride: (itemKey: string, value: boolean | null) => void
  upsertLeadPoint: (point: LeadPoint) => void
  removeLeadPoint: (pointId: string) => void
  upsertLeadAssignment: (assignment: LeadAssignment) => void
  removeLeadAssignment: (assignmentId: string) => void
  upsertLeadVariant: (variant: LeadVariant) => void
  removeLeadVariant: (variantId: string) => void
  upsertLeadApplication: (application: LeadApplication) => void
  removeLeadApplication: (applicationId: string) => void
  upsertLeadMapDirection: (direction: LeadMapDirection) => void
  removeLeadMapDirection: (directionId: string) => void
  updateLeadPrintSettings: (settings: LeadPrintSettings) => void
  updateChargeSettings: (settings: Partial<ProjectChargeSettings>) => void
  updateProjectPrintSettings: (settings: EestimateProject['projectPrintSettings']) => void
  updatePrintStudioDocument: (
    scopeKey: string,
    source: string,
    settings: Partial<DocumentSettings> | null
  ) => void
  commitLeadMapPrint: (payload: {
    pngDataUrl?: string
    typstSource: string
    printSettings: LeadPrintSettings
    tileFiles?: Record<string, string>
  }) => void
  clearLeadMapPrint: () => void
  updateSeignioragePrintOverrides: (
    overrides: Partial<import('../types/project').SeignioragePrintOverrides>
  ) => void
  updateLeadPrintOverrides: (
    overrides: Partial<import('../types/project').LeadPrintOverrides>
  ) => void
  updateSignatureFooter: (
    scopeKey: string,
    settings: EestimateProject['signatureFooter'] | null
  ) => void
  setNodeDocumentData: (id: string, documentData: IDocumentData, plainText: string) => void
  setNodeDocumentFinal: (id: string, documentFinal: DocumentFinalNumber | null) => void
  setNodeDocumentPrintArea: (id: string, documentPrintArea: DocumentPrintArea | null) => void
  /** Drop `dragId` just above or below its sibling `targetId`. */
  reorderNode: (dragId: string, targetId: string, edge: ReorderEdge) => void
  moveNodeUp: (id: string) => void
  moveNodeDown: (id: string) => void
  openLeadMaterial: (selection: LeadSelection) => void
  closeLeadMaterial: () => void
  openSeigniorage: (selection?: SeigniorageSelection) => void
  closeSeigniorage: () => void
  openRateAnalysis: (key: string, nodeId: string, recipeOnly?: boolean, scopeNodeId?: string) => void
  closeRateAnalysis: () => void
  saveRateAnalysis: (recipe: RateAnalysisRecipe, scopeNodeId?: string) => void
  restoreRateAnalysisDefaults: (recipe: RateAnalysisRecipe, scopeNodeId?: string) => void

  // modals
  openAddItem: (parentId: string, presetSharedSheet?: { id: string; name: string; growFromItemId?: string | null } | null) => void
  closeAddItem: () => void
  openAddPage: (parentId: string) => void
  closeAddPage: () => void
  closeAddStructure: () => void
  openSettings: (nodeId: string) => void
  closeSettings: () => void

  // undo / redo
  undo: () => void
  redo: () => void
}

const LAST_PROJECT_KEY = 'eestimate:last-project'
const PROJECT_SESSION_PREFIX = 'eestimate:session:'

export interface ProjectSession {
  selectedId: string | null
  expanded: Record<string, boolean>
  activity: ActivityView
  analysisSelection?: AnalysisSelection | null
  leadSelection?: LeadSelection | null
  seigniorageSelection?: SeigniorageSelection | null
}

function sessionKey(path: string): string {
  return `${PROJECT_SESSION_PREFIX}${path}`
}

function readProjectSession(path: string, project: EestimateProject): ProjectSession {
  const fallback: ProjectSession = {
    selectedId: project.root.id,
    expanded: { [project.root.id]: true },
    activity: 'explorer'
  }
  try {
    const parsed = JSON.parse(localStorage.getItem(sessionKey(path)) ?? '') as Partial<ProjectSession>
    return {
      selectedId:
        parsed.selectedId && findNode(project.root, parsed.selectedId)
          ? parsed.selectedId
          : project.root.id,
      expanded:
        parsed.expanded && typeof parsed.expanded === 'object'
          ? parsed.expanded
          : fallback.expanded,
      activity: ['explorer', 'search', 'lead', 'sourcecontrol'].includes(parsed.activity ?? '')
        ? (parsed.activity as ActivityView)
        : 'explorer',
      analysisSelection: parsed.analysisSelection ?? null,
      leadSelection: parsed.leadSelection ? normalizeLeadSelection(parsed.leadSelection) : null,
      seigniorageSelection: parsed.seigniorageSelection ?? null
    }
  } catch {
    return fallback
  }
}

export function persistProjectSession(path: string, session: ProjectSession): void {
  try {
    localStorage.setItem(LAST_PROJECT_KEY, path)
    localStorage.setItem(sessionKey(path), JSON.stringify(session))
  } catch {
    // Session restoration is best-effort and must never block project editing.
  }
}

function upsertNotificationRow(
  rows: AppNotification[],
  notification: AppNotificationInput,
  at: string,
  markUnread: boolean
): AppNotification[] {
  const existing = rows.find((row) => row.id === notification.id)
  const next: AppNotification = {
    ...existing,
    ...notification,
    createdAt: existing?.createdAt ?? at,
    updatedAt: at,
    read: markUnread ? false : (existing?.read ?? false)
  }
  return [next, ...rows.filter((row) => row.id !== notification.id)].slice(0, 30)
}

let projectSaveChain: Promise<void> = Promise.resolve()

function afterGridCraftSave(action: () => void): void {
  if (hasPendingGridCraftEdits()) {
    // The editor displays save errors and remains mounted so the user can retry.
    void flushGridCraftEditor().then(action, () => undefined)
  } else {
    action()
  }
}

export const useStore = create<StoreState>((set, get) => {
  /** What produced the newest history entry, and when. */
  let historyRun: HistoryRun | null = null
  let selectionRequest = 0

  async function saveActiveMeasurement(): Promise<void> {
    await flushGridCraftEditor()
    const { dirty, filePath } = get()
    if (dirty && filePath) await get().saveProject({ background: true })
  }

  /** Any edit that is not part of a run ends it, and so do undo and redo. */
  function endHistoryRun(): void {
    historyRun = null
  }

  /**
   * Apply a pure mutation to the current project, recording undo history.
   *
   * `coalesceKey` names a run of edits that belong together — pass the same key
   * for consecutive saves of one document. Successive edits under one key share
   * a single history entry, so undo returns to before the run rather than into
   * the middle of it.
   */
  function mutate(
    fn: (root: ProjectNode, project: EestimateProject) => ProjectNode,
    coalesceKey?: string
  ): void {
    set((s) => {
      if (!s.project) return s
      const nextRoot = syncAllSlrbItems(fn(s.project.root, s.project))
      const next: EestimateProject = {
        ...s.project,
        root: nextRoot,
        updatedAt: new Date().toISOString()
      }
      const now = Date.now()
      const folds = foldsIntoPreviousEntry(historyRun, coalesceKey, now, s.past.length)
      historyRun = coalesceKey ? { key: coalesceKey, at: now } : null
      return {
        project: next,
        past: folds ? s.past : [...s.past, s.project].slice(-MAX_HISTORY),
        future: [],
        dirty: true
      }
    })
  }

  function mutateProject(fn: (project: EestimateProject) => EestimateProject): void {
    endHistoryRun()
    set((s) => {
      if (!s.project) return s
      const next = {
        ...fn(s.project),
        updatedAt: new Date().toISOString()
      }
      return {
        project: next,
        past: [...s.past, s.project].slice(-MAX_HISTORY),
        future: [],
        dirty: true
      }
    })
  }

  function confirmProjectReplacementWhileSimulation(action: string): boolean {
    const jobs = Object.values(get().bundSimulationJobs)
    if (jobs.length === 0) return true
    const confirmed = window.confirm(
      `A bund simulation is still running. ${action} will cancel it and the unfinished ` +
        'result will not be saved. Continue?'
    )
    if (!confirmed) return false
    for (const job of jobs) void get().cancelBundSimulationJob(job.nodeId)
    return true
  }

  return {
    view: 'home',
    activity: 'explorer',
    dataDashboardSection: 'dashboard',
    project: null,
    filePath: null,
    dirty: false,
    saveError: null,
    selectedId: null,
    renamingId: null,
    expanded: {},
    recent: [],
    globalSearch: '',
    explorerFilter: '',
    past: [],
    future: [],
    addItem: { open: false, parentId: null, presetSharedSheet: null },
    addPage: { open: false, parentId: null },
    addStructure: { open: false, kind: 'component', parentId: null },
    settings: { open: false, nodeId: null },
    analysisSelection: null,
    leadSelection: null,
    seigniorageSelection: null,
    bundSimulationJobs: {},
    bundSimulationNotice: null,
    appNotifications: [],

    loadRecent: async () => {
      try {
        const recent = await window.api.recent.list()
        set({ recent })
      } catch {
        set({ recent: [] })
      }
    },

    restoreLastSession: async () => {
      const path = localStorage.getItem(LAST_PROJECT_KEY)
      if (!path || get().project || path.toLowerCase().endsWith('.eestimate-cluster')) return
      await get().openRecent(path)
    },

    setActivity: (a) => afterGridCraftSave(() =>
      set({
        activity: a,
        analysisSelection: null,
        leadSelection: null,
        seigniorageSelection: null
      })),
    setDataDashboardSection: (section) => set({ dataDashboardSection: section }),
    setGlobalSearch: (q) => set({ globalSearch: q }),
    setExplorerFilter: (q) => set({ explorerFilter: q }),

    goHome: () => afterGridCraftSave(() => set({ view: 'home' })),

    startNewProject: () => {
      if (!confirmProjectReplacementWhileSimulation('Starting a new project')) return
      const draft = retireDefaultCreatedData(ensureProjectHasCoverEmblem(createDraftProject()))
      set({
        view: 'newproject',
        project: draft,
        filePath: null,
        dirty: false,
        saveError: null,
        selectedId: draft.root.id,
        expanded: { [draft.root.id]: true },
        past: [],
        future: [],
        addStructure: { open: false, kind: 'component', parentId: null },
        activity: 'explorer',
        analysisSelection: null,
        leadSelection: null,
        seigniorageSelection: null
      })
    },

    createProject: (meta) => {
      const p = get().project
      if (!p) return
      // Every project opens with a Front Page and an Introduction.
      const root = ensurePinnedPages({ ...p.root, name: meta.name || 'Untitled Project' })
      const next: EestimateProject = ensureProjectHasCoverEmblem({
        ...p,
        meta,
        root,
        updatedAt: new Date().toISOString()
      })
      set({
        project: next,
        view: 'project',
        selectedId: root.id,
        expanded: { [root.id]: true },
        dirty: true,
        analysisSelection: null,
        leadSelection: null,
        seigniorageSelection: null
      })
      // Ask for a home immediately. The autosave is gated on the project having
      // a file, so until one is chosen nothing is being kept — and the moment
      // to find that out is now, with an empty project, not after an afternoon
      // of quantities. Cancelling is allowed; `UnsavedProjectNotice` then says
      // plainly that the work is not being saved.
      void get().saveProjectAs()
    },

    openProjectFromDisk: async () => {
      if (!confirmProjectReplacementWhileSimulation('Opening another project')) return
      if (hasPendingGridCraftEdits()) await saveActiveMeasurement()
      const res = await window.api.project.open()
      if (res.canceled) return
      if (res.error || !res.data) return
      const data = normalizeLoaded(res.data)
      const path = res.path ?? null
      const session = path ? readProjectSession(path, data) : null
      set({
        project: data,
        filePath: path,
        view: 'project',
        selectedId: session?.selectedId ?? data.root.id,
        expanded: session?.expanded ?? { [data.root.id]: true },
        dirty: false,
        saveError: null,
        past: [],
        future: [],
        addStructure: { open: false, kind: 'component', parentId: null },
        activity: session?.activity ?? 'explorer',
        analysisSelection: session?.analysisSelection ?? null,
        leadSelection: session?.leadSelection ?? null,
        seigniorageSelection: session?.seigniorageSelection ?? null
      })
      if (path) localStorage.setItem(LAST_PROJECT_KEY, path)
      void get().loadRecent()
    },

    openRecent: async (path) => {
      if (!confirmProjectReplacementWhileSimulation('Opening another project')) return
      if (hasPendingGridCraftEdits()) await saveActiveMeasurement()
      if (path.toLowerCase().endsWith('.eestimate-cluster')) return; const res = await window.api.project.openPath(path)
      if (res.error || !res.data) {
        if (localStorage.getItem(LAST_PROJECT_KEY) === path) {
          localStorage.removeItem(LAST_PROJECT_KEY)
        }
        void get().loadRecent()
        return
      }
      const data = normalizeLoaded(res.data)
      const session = readProjectSession(path, data)
      set({
        project: data,
        filePath: res.path ?? null,
        view: 'project',
        selectedId: session.selectedId,
        expanded: session.expanded,
        dirty: false,
        saveError: null,
        past: [],
        future: [],
        addStructure: { open: false, kind: 'component', parentId: null },
        activity: session.activity,
        analysisSelection: session.analysisSelection ?? null,
        leadSelection: session.leadSelection ?? null,
        seigniorageSelection: session.seigniorageSelection ?? null
      })
      localStorage.setItem(LAST_PROJECT_KEY, path)
      void get().loadRecent()
    },

    saveProject: async (options) => {
      const requestedProjectId = get().project?.id
      const requestedPath = get().filePath
      if (!options?.background && hasPendingGridCraftEdits()) await flushGridCraftEditor()
      const queued = projectSaveChain.then(async () => {
        const { project, filePath } = get()
        if (!project) {
          if (options?.requireSaved) throw new Error('No project is open.')
          return
        }
        if (project.id !== requestedProjectId || filePath !== requestedPath) {
          if (options?.requireSaved) throw new Error('The active project changed before it could be saved.')
          return
        }
        let savedPath: string | null
        try {
          const res = await window.api.project.save(
            compactProjectForSave(ensureProjectHasCoverEmblem(project)),
            filePath,
            project.meta.name || 'Project'
          )
          if (res.canceled) {
            if (filePath || options?.requireSaved) throw new Error('Saving was canceled.')
            return
          }
          savedPath = res.path ?? filePath
        } catch (error) {
          const current = get()
          if (filePath && current.project?.id === project.id && current.filePath === filePath) {
            set({ saveError: error instanceof Error ? error.message : String(error) })
          }
          throw error
        }
        const current = get()
        if (current.project?.id !== project.id || current.filePath !== filePath) return
        set({
          filePath: savedPath,
          dirty: current.project === project ? false : current.dirty,
          saveError: null
        })
        if (savedPath) localStorage.setItem(LAST_PROJECT_KEY, savedPath)
        void get().loadRecent()
      })
      projectSaveChain = queued.then(() => undefined, () => undefined)
      await queued
    },

    saveProjectAs: async () => {
      const { project: requestedProject, filePath } = get()
      if (!requestedProject) return
      if (hasPendingGridCraftEdits()) await flushGridCraftEditor()
      const { project, filePath: currentPath } = get()
      if (!project || project.id !== requestedProject.id || currentPath !== filePath) return
      const res = await window.api.project.saveAs(
        compactProjectForSave(ensureProjectHasCoverEmblem(project)),
        project.meta.name || 'Project'
      )
      if (res.canceled) return
      const current = get()
      if (current.project?.id !== project.id || current.filePath !== filePath) return
      const savedPath = res.path ?? null
      set({
        filePath: savedPath,
        dirty: current.project === project ? false : current.dirty,
        saveError: null
      })
      if (savedPath) localStorage.setItem(LAST_PROJECT_KEY, savedPath)
      void get().loadRecent()
    },

    closeProject: () => {
      if (!confirmProjectReplacementWhileSimulation('Closing this project')) return
      const close = (): void => set({
        view: 'home',
        project: null,
        filePath: null,
        dirty: false,
        saveError: null,
        selectedId: null,
        expanded: {},
        past: [],
        future: [],
        addItem: { open: false, parentId: null, presetSharedSheet: null },
        addPage: { open: false, parentId: null },
        addStructure: { open: false, kind: 'component', parentId: null },
        settings: { open: false, nodeId: null },
        analysisSelection: null,
        leadSelection: null,
        seigniorageSelection: null
      })
      if (hasPendingGridCraftEdits()) void saveActiveMeasurement().then(close, () => undefined)
      else close()
    },

    select: (id) => {
      const request = ++selectionRequest
      const state = get()
      if (id === state.selectedId && !state.analysisSelection && !state.leadSelection && !state.seigniorageSelection) return
      afterGridCraftSave(() => {
        if (request === selectionRequest) set({ selectedId: id, analysisSelection: null, leadSelection: null, seigniorageSelection: null })
      })
    },

    toggleExpand: (id) =>
      set((s) => ({ expanded: { ...s.expanded, [id]: !s.expanded[id] } })),

    setExpanded: (id, value) => set((s) => ({ expanded: { ...s.expanded, [id]: value } })),

    beginRename: (id) => afterGridCraftSave(() => set({ renamingId: id, selectedId: id })),
    cancelRename: () => set({ renamingId: null }),

    renameNode: (id, name) => {
      set({ renamingId: null })
      const trimmed = name.trim()
      if (!trimmed) return
      mutate((root) => patchNode(root, id, { name: trimmed }))
      // Keep project meta name in sync when the Title node is renamed.
      const p = get().project
      if (p && p.root.id === id) {
        set({ project: { ...p, meta: { ...p.meta, name: trimmed } } })
      }
    },

    createPage: (parentId, name) => afterGridCraftSave(() => {
      const trimmed = name.trim()
      if (!trimmed) return
      const page = createNode('page', trimmed, { document: '' })
      mutate((root) => addChild(root, parentId, page))
      set((s) => ({ selectedId: page.id, expanded: { ...s.expanded, [parentId]: true } }))
    }),

    addComponent: (parentId) => {
      const p = get().project
      const target = parentId ?? p?.root.id
      if (!target) return
      set({ addStructure: { open: true, kind: 'component', parentId: target } })
    },

    addSubcomponent: (parentId) => {
      set({ addStructure: { open: true, kind: 'subcomponent', parentId } })
    },

    createStructureNode: (name, location, templateId, extra) => afterGridCraftSave(() => {
      const p = get().project
      if (!p) return
      const { kind, parentId } = get().addStructure
      const parent = parentId ?? p.root.id
      const trimmed = name.trim() || (kind === 'component' ? 'New Component' : 'New Sub-component')
      if (findStructureNameConflict(p.root, trimmed)) return
      const fallbackLocation = location ?? p.meta.location ?? null

      const drawnLine = (extra?.workingLine ?? []).map((vertex) => ({
        lat: vertex.lat,
        lng: vertex.lng
      }))
      const hasDrawnLine = drawnLine.length >= 2
      const manualLengthM = Number.isFinite(extra?.manualLengthM)
        ? Math.max(0, Math.round(extra?.manualLengthM ?? 0))
        : 0
      // Creation follows edit precedence: typed design length wins over map length.
      const presetLengthM = manualLengthM > 0
        ? manualLengthM
        : hasDrawnLine ? Math.round(polylineLengthM(drawnLine)) : 0
      const hasGeometryPreset = hasDrawnLine || manualLengthM > 0
      const presetSource = hasDrawnLine ? ('map' as const) : ('manual' as const)

      const node = createNode(kind, trimmed, {
        location: fallbackLocation,
        areaAllowance: extra?.areaAllowance ?? null,
        workingLine: hasDrawnLine ? drawnLine : (extra?.workingLine ?? null),
        ...(templateId === 'slrb' ? {templateId, slrb: defaultSlrbData()} : templateId === 'guide-wall'
          ? {
              templateId,
              guideWall: hasGeometryPreset
                ? {
                    ...defaultGuideWallData(),
                    alignment: drawnLine,
                    source: presetSource,
                    lengthM: presetLengthM,
                    configured: true,
                    sections: materializeSections(
                      { ...defaultGuideWallData(), lengthM: presetLengthM },
                      []
                    )
                  }
                : defaultGuideWallData()
            }
          : templateId === 'bund'
            ? {
                templateId,
                bund: hasGeometryPreset
                  ? {
                      ...defaultBundData(),
                      alignment: drawnLine,
                      source: presetSource,
                      lengthM: presetLengthM
                    }
                  : defaultBundData()
              }
            : templateId === 'canal'
              ? {
                  templateId,
                  canal: hasGeometryPreset
                    ? {
                        ...defaultCanalData(),
                        alignment: drawnLine,
                        source: presetSource,
                        lengthM: presetLengthM
                      }
                    : defaultCanalData()
                }
            : {})
      })
      mutate((root) => {
        let next = addChild(root, parent, node)
        if (templateId === 'guide-wall' && hasGeometryPreset) {
          next = syncGuideWallItems(next, node.id)
        } else if (templateId === 'bund' && hasGeometryPreset) {
          next = syncBundItems(next, node.id)
        }
        return next
      })
      set((s) => ({
        selectedId: node.id,
        expanded: { ...s.expanded, [parent]: true },
        addStructure: { open: false, kind: 'component', parentId: null }
      }))
    }),

    setSlrb: (nodeId, data) => {
      mutate((root) => patchNode(root,nodeId,{slrb:data}), `slrb:${nodeId}`)
    },

    setGuideWall: (nodeId, data) => {
      mutate((root) => syncGuideWallItems(patchNode(root, nodeId, { guideWall: data }), nodeId))
    },

    setBund: (nodeId, data) => {
      mutate((root) => syncBundItems(patchNode(root, nodeId, { bund: data }), nodeId))
    },

    startBundSimulationJob: (job) => {
      if (Object.keys(get().bundSimulationJobs).length > 0) return false
      const now = new Date().toISOString()
      set((state) => ({
        bundSimulationJobs: { ...state.bundSimulationJobs, [job.nodeId]: job },
        bundSimulationNotice: null,
        appNotifications: upsertNotificationRow(
          state.appNotifications,
          {
            id: `simulation:${job.groupId}`,
            kind: 'simulation',
            status: 'running',
            title: `Running · ${BUND_SIMULATION_CASES[job.caseId].short}`,
            message: job.message,
            nodeId: job.nodeId,
            caseId: job.caseId,
            chainage: job.chainage
          },
          now,
          true
        )
      }))
      return true
    },

    patchBundSimulationJob: (nodeId, patch) => {
      set((state) => {
        const current = state.bundSimulationJobs[nodeId]
        if (!current) return state
        const next = { ...current, ...patch }
        const now = new Date().toISOString()
        return {
          bundSimulationJobs: {
            ...state.bundSimulationJobs,
            [nodeId]: next
          },
          appNotifications: upsertNotificationRow(
            state.appNotifications,
            {
              id: `simulation:${next.groupId}`,
              kind: 'simulation',
              status: next.cancelRequested ? 'cancelling' : 'running',
              title: `${next.cancelRequested ? 'Cancelling' : 'Running'} · ${BUND_SIMULATION_CASES[next.caseId].short}`,
              message: next.message,
              nodeId: next.nodeId,
              caseId: next.caseId,
              chainage: next.chainage
            },
            now,
            false
          )
        }
      })
    },

    updateBundSimulationProgress: (progress) => {
      set((state) => {
        const match = Object.values(state.bundSimulationJobs).find(
          (job) => job.currentRunId === progress.runId
        )
        if (!match) return state
        const next = {
          ...match,
          phase: progress.phase,
          message: progress.message
        }
        return {
          bundSimulationJobs: {
            ...state.bundSimulationJobs,
            [match.nodeId]: next
          },
          appNotifications: upsertNotificationRow(
            state.appNotifications,
            {
              id: `simulation:${next.groupId}`,
              kind: 'simulation',
              status: next.cancelRequested ? 'cancelling' : 'running',
              title: `${next.cancelRequested ? 'Cancelling' : 'Running'} · ${BUND_SIMULATION_CASES[next.caseId].short}`,
              message: next.message,
              nodeId: next.nodeId,
              caseId: next.caseId,
              chainage: next.chainage
            },
            progress.at,
            false
          )
        }
      })
    },

    cancelBundSimulationJob: async (nodeId) => {
      const job = get().bundSimulationJobs[nodeId]
      if (!job) return false
      get().patchBundSimulationJob(nodeId, {
        cancelRequested: true,
        message: 'Cancelling the analysis…'
      })
      if (!job.currentRunId) return true
      return window.api.bund.cancel(job.currentRunId)
    },

    finishBundSimulationJob: (nodeId, status, message) => {
      set((state) => {
        const { [nodeId]: finished, ...remaining } = state.bundSimulationJobs
        const now = new Date().toISOString()
        const notification = finished
          ? {
              id: `simulation:${finished.groupId}`,
              kind: 'simulation' as const,
              status,
              title:
                status === 'complete'
                  ? `Complete · ${BUND_SIMULATION_CASES[finished.caseId].short}`
                  : status === 'cancelled'
                    ? `Cancelled · ${BUND_SIMULATION_CASES[finished.caseId].short}`
                    : `Failed · ${BUND_SIMULATION_CASES[finished.caseId].short}`,
              message,
              nodeId: finished.nodeId,
              caseId: finished.caseId,
              chainage: finished.chainage
            }
          : {
              id: `simulation:${nodeId}:${Date.now()}`,
              kind: 'simulation' as const,
              status,
              title:
                status === 'complete'
                  ? 'Simulation complete'
                  : status === 'cancelled'
                    ? 'Simulation cancelled'
                    : 'Simulation failed',
              message,
              nodeId
            }
        return {
          bundSimulationJobs: remaining,
          bundSimulationNotice: {
            id: `${Date.now()}-${nodeId}`,
            status,
            message
          },
          appNotifications: upsertNotificationRow(
            state.appNotifications,
            notification,
            now,
            true
          )
        }
      })
    },

    dismissBundSimulationNotice: () => set({ bundSimulationNotice: null }),

    upsertAppNotification: (notification, markUnread = false) => {
      const now = new Date().toISOString()
      set((state) => ({
        appNotifications: upsertNotificationRow(
          state.appNotifications,
          notification,
          now,
          markUnread
        )
      }))
    },

    markAllAppNotificationsRead: () => {
      set((state) => ({
        appNotifications: state.appNotifications.map((notification) => ({
          ...notification,
          read: true
        }))
      }))
    },

    dismissAppNotification: (id) => {
      set((state) => ({
        appNotifications: state.appNotifications.filter(
          (notification) => notification.id !== id
        )
      }))
    },

    clearFinishedAppNotifications: () => {
      set((state) => ({
        appNotifications: state.appNotifications.filter((notification) =>
          ['running', 'cancelling', 'update-downloading'].includes(notification.status)
        )
      }))
    },

    appendBundSimulationRuns: (projectId, nodeId, fallbackSimulation, runs) => {
      const project = get().project
      if (!project || project.id !== projectId) return false
      mutate((root) => {
        const currentNode = findNode(root, nodeId)
        if (!currentNode?.bund) return root
        const currentSimulation = currentNode.bund.simulation
        const simulation = mergeBundSimulationRuns(
          currentSimulation,
          fallbackSimulation,
          runs
        )
        const bund = { ...currentNode.bund, simulation }
        return syncBundItems(patchNode(root, nodeId, { bund }), nodeId)
      })
      return true
    },

    setCanal: (nodeId, data) => {
      mutate((root) => syncCanalItems(patchNode(root, nodeId, { canal: data }), nodeId))
    },

    resolveCanalMaterials: (nodeId, masters) => {
      const project = get().project
      const component = project ? findNode(project.root, nodeId) : null
      if (!component?.canal) return []
      const pending = new Set(unresolvedCanalMaterialCodes(component))
      if (!pending.size) return []
      const byCode = new Map(masters.map((master) => [master.code, master]))
      mutate((root) => {
        let next = root
        for (const item of component.children) {
          const master = item.itemCode ? byCode.get(item.itemCode) : undefined
          if (!master || !pending.has(master.code) || item.kind !== 'item' || !item.templateGenerated || item.templateOwnerId !== nodeId) continue
          next = patchNode(next, item.id, {
            itemSource: master.side,
            categoryKey: master.category,
            itemDescription: master.description,
            unit: item.dataVariant?.unit ?? master.unit
          })
        }
        return next
      })
      const current = get().project
      const resolved = current ? findNode(current.root, nodeId) : null
      return resolved ? unresolvedCanalMaterialCodes(resolved) : []
    },

    setNodeAreaAllowance: (nodeId, allowance) => {
      mutate((root) => patchNode(root, nodeId, { areaAllowance: allowance }))
    },

    setNodeWorkingLocation: (nodeId, location, workingLine, allowance) => {
      mutate((root) =>
        patchNode(root, nodeId, {
          location: location ? { lat: location.lat, lng: location.lng, label: location.label } : null,
          workingLine: workingLine ?? null,
          ...(allowance !== undefined ? { areaAllowance: allowance } : {})
        })
      )
    },

    openEditGeometry: (nodeId) => {
      const project = get().project
      if (!project) return
      const node = findNode(project.root, nodeId)
      if (!node) return
      const parent = findParent(project.root, nodeId)
      set({
        addStructure: {
          open: true,
          kind: node.kind === 'subcomponent' ? 'subcomponent' : 'component',
          parentId: parent?.id ?? null,
          editNodeId: nodeId
        }
      })
    },

    createComponentsFromImport: (parentId, proposals) => {
      const p = get().project
      if (!p || proposals.length === 0) return
      if (!structureNamesAreAvailable(p.root, proposals.map((proposal) => proposal.name))) return
      mutate((root) => {
        let next = root
        const keyToId = new Map<string, string>()
        for (const spec of proposals) {
          const parentNodeId =
            spec.parentKey && keyToId.has(spec.parentKey)
              ? keyToId.get(spec.parentKey)!
              : parentId
          const node = createNode(spec.kind, spec.name, {
            location: spec.location ? { lat: spec.location.lat, lng: spec.location.lng, label: spec.name } : null,
            areaAllowance: spec.allowance ?? null,
            workingLine: spec.workingLine ?? null
          })
          keyToId.set(spec.key, node.id)
          next = addChild(next, parentNodeId, node)
        }
        return next
      })
      set({ addStructure: { open: false, kind: 'component', parentId: null } })
    },

    createTemplatedComponentsFromImport: (parentId, templateId, proposals) => {
      const p = get().project
      if (!p || proposals.length === 0) return
      if (!structureNamesAreAvailable(p.root, proposals.map((proposal) => proposal.name))) return
      const createdIds: { id: string; hasAlignment: boolean }[] = []
      mutate((root) => {
        let next = root
        const keyToId = new Map<string, string>()
        for (const spec of proposals) {
          const parentNodeId =
            spec.parentKey && keyToId.has(spec.parentKey)
              ? keyToId.get(spec.parentKey)!
              : parentId
          const alignment =
            spec.alignment && spec.alignment.length >= 2
              ? spec.alignment
              : spec.workingLine && spec.workingLine.length >= 2
                ? spec.workingLine
                : []
          const hasAlignment = alignment.length >= 2
          const lengthM = hasAlignment ? Math.round(polylineLengthM(alignment)) : 0

          let templateData: Partial<ProjectNode> = {}
          if (templateId === 'guide-wall') {
            templateData = {
              templateId,
              guideWall: hasAlignment
                ? { ...defaultGuideWallData(), alignment, source: 'map', lengthM }
                : defaultGuideWallData()
            }
          } else if (templateId === 'bund') {
            templateData = {
              templateId,
              bund: hasAlignment
                ? { ...defaultBundData(), alignment, source: 'map', lengthM }
                : defaultBundData()
            }
          } else if (templateId === 'canal') {
            templateData = {
              templateId,
              canal: hasAlignment
                ? { ...defaultCanalData(), alignment, source: 'map', lengthM }
                : defaultCanalData()
            }
          }

          const node = createNode(spec.kind, spec.name, {
            location: spec.location ? { lat: spec.location.lat, lng: spec.location.lng, label: spec.name } : null,
            areaAllowance: spec.allowance ?? null,
            workingLine: alignment.length >= 2 ? alignment : (spec.workingLine ?? null),
            ...templateData
          })
          keyToId.set(spec.key, node.id)
          createdIds.push({ id: node.id, hasAlignment })
          next = addChild(next, parentNodeId, node)
        }

        for (const { id, hasAlignment } of createdIds) {
          if (templateId === 'guide-wall' && hasAlignment) {
            next = syncGuideWallItems(next, id)
          } else if (templateId === 'bund' && hasAlignment) {
            next = syncBundItems(next, id)
          }
        }

        return next
      })
      set({ addStructure: { open: false, kind: 'component', parentId: null } })
    },

    setTemplateCodeVariant: (nodeId, code, selection) => {
      const project = get().project
      const component = project ? findNode(project.root, nodeId) : null
      if (!component) return
      if (component.guideWall) {
        const guideWall = guideWallWithVariant(component.guideWall, code, selection)
        mutate((root) =>
          syncGuideWallItems(patchNode(root, nodeId, { guideWall }), nodeId)
        )
        return
      }
      if (component.bund) {
        const bund = bundWithVariant(component.bund, code, selection)
        mutate((root) => syncBundItems(patchNode(root, nodeId, { bund }), nodeId))
        return
      }
    },

    setBundMaterial: (nodeId, role, master) => {
      const p = get().project
      const component = p ? findNode(p.root, nodeId) : null
      const data = component?.bund
      if (!data) return
      // Toe materials live nested in upstreamToe/downstreamToe and are set from
      // the dashboard directly, so they are not in this top-level map.
      const keyByRole: Partial<Record<BundItemRole, keyof BundData>> = {
        clearance: 'clearanceMaterial',
        stripping: 'strippingMaterial',
        formation: 'formationMaterial',
        rolling: 'rollingMaterial',
        casing: 'formationMaterial',
        'casing-rolling': 'rollingMaterial',
        hearting: 'heartingMaterial',
        'hearting-rolling': 'heartingRollingMaterial',
        turfing: 'turfingMaterial',
        pitching: 'pitchingMaterial',
        'pitching-bedding': 'pitchingBeddingMaterial',
        'pitching-metal': 'pitchingMetalMaterial',
        rocktoe: 'rockToeMaterial',
        'rocktoe-filter': 'rockToeFilterMaterial',
        'rocktoe-exc': 'rockToeExcavationMaterial',
        hfilter: 'horizontalFilterMaterial',
        vfilter: 'verticalFilterMaterial',
        'chute-exc': 'chuteDrainExcavationMaterial',
        'chute-lining': 'chuteDrainLiningMaterial'
      }
      const key = keyByRole[role]
      if (!key) return
      const existing = data[key] as TemplateMaterialRef | null | undefined
      const ref: TemplateMaterialRef = {
        code: master.code,
        description: master.description,
        unit: master.dataVariant?.unit ?? master.unit,
        categoryKey: master.category,
        side: master.side,
        dataVariant:
          master.dataVariant ??
          (existing?.code === master.code ? existing.dataVariant : undefined)
      }
      const selectedBund: BundData = { ...data, [key]: ref }
      const bund =
        ref.dataVariant
          ? bundWithVariant(selectedBund, ref.code, ref.dataVariant)
          : selectedBund
      mutate((root) => syncBundItems(patchNode(root, nodeId, { bund }), nodeId))
    },

    resolveBundMaterials: (nodeId, masters) => {
      const p = get().project
      const component = p ? findNode(p.root, nodeId) : null
      const data = component?.bund
      if (!data) return []

      const byCode = new Map<string, BundMasterMetadata>()
      for (const m of masters) {
        if (!byCode.has(m.code)) {
          byCode.set(m.code, {
            description: m.description,
            unit: m.dataVariant?.unit ?? m.unit,
            category: m.category,
            side: m.side
          })
        }
      }

      const bund = applyBundMasterMetadata(data, byCode)
      const remaining = unresolvedBundMaterialCodes(bund)
      // Only touch the project when something actually improved.
      if (remaining.length !== unresolvedBundMaterialCodes(data).length) {
        mutate((root) => syncBundItems(patchNode(root, nodeId, { bund }), nodeId))
      }
      return remaining
    },

    setGuideWallMaterial: (nodeId, role, master, sectionId) => {
      const p = get().project
      const component = p ? findNode(p.root, nodeId) : null
      const data = component?.guideWall
      if (!data) return
      const selectedSection = sectionId
        ? data.sections.find((section) => section.id === sectionId)
        : undefined
      const existing =
        role === 'wall'
          ? selectedSection?.wallMaterial ?? data.wallMaterial
          : role === 'base'
            ? selectedSection?.baseMaterial ?? data.baseMaterial
            : data.excavationMaterial
      const ref: GuideWallMaterialRef = {
        code: master.code,
        description: master.description,
        unit: master.dataVariant?.unit ?? master.unit,
        categoryKey: master.category,
        side: master.side,
        dataVariant:
          master.dataVariant ??
          (existing?.code === master.code ? existing.dataVariant : undefined)
      }
      let guideWall: GuideWallData
      if (sectionId) {
        // Per-section override (wall/base only). Editing a section's code never
        // touches the default; changing the default leaves overrides intact.
        guideWall = {
          ...data,
          sections: data.sections.map((s) =>
            s.id === sectionId
              ? { ...s, ...(role === 'wall' ? { wallMaterial: ref } : { baseMaterial: ref }) }
              : s
          )
        }
      } else {
        guideWall =
          role === 'wall'
            ? { ...data, wallMaterial: ref }
            : role === 'base'
              ? { ...data, baseMaterial: ref }
              : { ...data, excavationMaterial: ref }
      }
      if (ref.dataVariant) {
        guideWall = guideWallWithVariant(guideWall, ref.code, ref.dataVariant)
      }
      mutate((root) => syncGuideWallItems(patchNode(root, nodeId, { guideWall }), nodeId))
    },

    resetGuideWallSectionMaterial: (nodeId, role, sectionId) => {
      const p = get().project
      const component = p ? findNode(p.root, nodeId) : null
      const data = component?.guideWall
      if (!data) return
      const guideWall: GuideWallData = {
        ...data,
        sections: data.sections.map((s) =>
          s.id === sectionId
            ? { ...s, ...(role === 'wall' ? { wallMaterial: undefined } : { baseMaterial: undefined }) }
            : s
        )
      }
      mutate((root) => syncGuideWallItems(patchNode(root, nodeId, { guideWall }), nodeId))
    },

    addCustomItem: (parentId, name) => {
      const item = createNode('item', name || 'New Item', {
        itemSource: 'OTHERS',
        itemEditorType: 'spreadsheet'
      })
      mutate((root) => addChild(root, parentId, item))
      set((s) => ({ expanded: { ...s.expanded, [parentId]: true } }))
      get().select(item.id)
    },

    addItemsFromMaster: (parentId, items) => {
      const p = get().project
      if (!p) return
      validateSorInsertion(items,p.meta.sorYear,p.meta.sorZone ?? 'zone_3')
      const parent = resolveItemParent(p.root, parentId)
      const nodes = items.map((m) =>
        createNode('item', m.side !== 'SSR' ? m.description : m.code, {
          itemSource: m.side,
          itemCode: m.code,
          itemDescription: m.description,
          itemEditorType: 'spreadsheet',
          unit: m.unit,
          categoryKey: m.category,
          dataVariant: m.dataVariant,
          morth: m.morth,
          sorCatalogue: m.sorCatalogue
        })
      )
      mutate((root) => addChildren(root, parent.id, nodes))
      set((s) => ({ expanded: { ...s.expanded, [parent.id]: true },
        project: s.project ? { ...s.project, rateAnalysisOverrides: sorRecipeSnapshots(nodes, s.project.rateAnalysisOverrides) } : null }))
    },

    addSharedItemsFromMaster: (parentId, items, opts) => {
      const p = get().project
      if (!p || items.length === 0) return
      validateSorInsertion(items,p.meta.sorYear,p.meta.sorZone ?? 'zone_3')
      const parent = resolveItemParent(p.root, parentId)
      const seed = findSharedContentSource(p.root, opts.sharedSheetId)
      const print = findSharedPrintSource(p.root, opts.sharedSheetId)?.print
      const nodes = items.map((m) =>
        createNode('item', m.side !== 'SSR' ? m.description : m.code, {
          itemSource: m.side,
          itemCode: m.code,
          itemDescription: m.description,
          itemEditorType: 'spreadsheet',
          unit: m.unit,
          categoryKey: m.category,
          dataVariant: m.dataVariant,
          morth: m.morth,
          sorCatalogue: m.sorCatalogue,
          sharedSheetId: opts.sharedSheetId,
          sharedSheetName: opts.sharedSheetName,
          spreadsheet: seed?.spreadsheet,
          gridcraft: seed?.gridcraft ? { ...seed.gridcraft, finalValue: null } : undefined,
          ...(print ? { print } : {})
        })
      )
      mutate((root) => addChildren(root, parent.id, nodes))
      set((s) => ({ expanded: { ...s.expanded, [parent.id]: true },
        project: s.project ? { ...s.project, rateAnalysisOverrides: sorRecipeSnapshots(nodes, s.project.rateAnalysisOverrides) } : null }))
    },

    addProjectDataItemsToSharedSheet: (parentId, projectDataIds, opts) => {
      const project = get().project
      if (!project || projectDataIds.length === 0) return
      const parent = resolveItemParent(project.root, parentId)
      const wanted = new Set(projectDataIds)
      const seed = findSharedContentSource(project.root, opts.sharedSheetId)
      const print = findSharedPrintSource(project.root, opts.sharedSheetId)?.print
      const nodes = (project.projectData ?? []).flatMap((definition) =>
        wanted.has(definition.id)
          ? [
              createNode('item', definition.description, {
                itemSource: 'PROJECT_DATA',
                itemCode: definition.code,
                itemDescription: definition.description,
                itemEditorType: 'spreadsheet',
                unit: definition.unit,
                categoryKey: PROJECT_DATA_CATEGORY,
                projectDataId: definition.id,
                sharedSheetId: opts.sharedSheetId,
                sharedSheetName: opts.sharedSheetName,
                spreadsheet: seed?.spreadsheet,
                gridcraft: seed?.gridcraft ? { ...seed.gridcraft, finalValue: null } : undefined,
                ...(print ? { print } : {})
              })
            ]
          : []
      )
      if (!nodes.length) return
      mutate((root) => addChildren(root, parent.id, nodes))
      set((state) => ({ expanded: { ...state.expanded, [parent.id]: true } }))
    },

    attachItemToSharedSheet: (itemId, sharedSheetId, sharedSheetName) => {
      const p = get().project
      if (!p) return
      const target = findNode(p.root, itemId)
      if (!target || target.kind !== 'item') return
      const owner = findSharedOwner(p.root, sharedSheetId)
      const source = findSharedContentSource(p.root, sharedSheetId)
      const print = findSharedPrintSource(p.root, sharedSheetId)?.print
      const name = sharedSheetName ?? owner?.sharedSheetName ?? target.sharedSheetName ?? 'Shared sheet'
      mutate((root) => {
        let next = patchNode(root, itemId, {
          sharedSheetId,
          sharedSheetName: name,
          ...(source?.spreadsheet ? { spreadsheet: source.spreadsheet } : {}),
          ...(source?.gridcraft && source.id !== itemId
            ? { gridcraft: { ...source.gridcraft, finalValue: null }, finalCell: undefined }
            : {}),
          ...(print ? { print } : {})
        })
        // Keep the display name mirrored on every member.
        for (const member of collectSharedMembers(next, sharedSheetId)) {
          if (member.sharedSheetName !== name) next = patchNode(next, member.id, { sharedSheetName: name })
        }
        return next
      })
    },

    mergeMeasurementItems: async (itemIds) => {
      const projectId = get().project?.id
      await flushGridCraftEditor()
      const project = get().project
      if (!project || project.id !== projectId) throw new Error('The active project changed.')
      const tree = projectTreeIndex(project.root)
      const individualIds = new Set<string>()
      const shared = new Map<string, ProjectNode[]>()
      for (const id of itemIds) {
        const item = tree.byId.get(id)
        if (!item || !usesGridCraftMeasurement(item)) throw new Error('A selected measurement sheet is no longer available.')
        if (item.sharedSheetId) shared.set(item.sharedSheetId, tree.shared.get(item.sharedSheetId)!)
        else individualIds.add(id)
      }
      if (individualIds.size + shared.size < 2) throw new Error('Select at least two measurement sheets to merge.')
      const items = [...tree.byId.values()].filter((item) => individualIds.has(item.id) ||
        (item.sharedSheetId && shared.has(item.sharedSheetId)))
      const destination = items.find((item) => item.sharedSheetId)
      const name = destination?.sharedSheetName || `${findParent(project.root, (destination ?? items[0]).id)?.name ?? 'Measurements'} — Sheet`
      const { mergeGridCraftItems } = await import('../lib/gridcraft/mergeItems')
      const patches = await mergeGridCraftItems(project, items, destination?.sharedSheetId ?? newId(), name)
      // The merge must include the same workbooks and group membership that were read.
      await flushGridCraftEditor()
      const current = get().project
      const latest = current?.id === projectId && current ? projectTreeIndex(current.root) : undefined
      if (!latest || items.some((item) => latest.byId.get(item.id) !== item) ||
          [...shared].some(([id, members]) => latest.shared.get(id)?.length !== members.length)) {
        throw new Error('An item changed while the sheets were merging. Select Merge again to include the latest edits.')
      }
      mutate((root) => patchNodes(root, patches))
      if (!patches.has(get().selectedId ?? '')) get().select((destination ?? items[0]).id)
    },

    renameSharedSheet: (sharedSheetId, name) => {
      const project = get().project
      const trimmed = name.trim()
      if (!project || !trimmed) return
      const members = projectTreeIndex(project.root).shared.get(sharedSheetId) ?? []
      if (members.some((member) => member.sharedSheetName !== trimmed)) {
        mutate((root) => patchNodes(root, new Map(members.map((member) => [member.id, { sharedSheetName: trimmed }]))))
      }
    },

    detachItemFromSharedSheet: (itemId) => {
      mutate((root) => patchNode(root, itemId, { sharedSheetId: undefined, sharedSheetName: undefined }))
    },


    refreshProjectDataRates: async (force = false) => {
      const current = get().project
      if (!current) return
      const seeded = current
      const year = seeded.meta.sorYear
      const zone = seeded.meta.sorZone ?? 'zone_3'
      if (!year) return
      const { createProjectDataRateResolver } = await import('../lib/projectDataTimelyRates')
      const resolve = createProjectDataRateResolver(year,zone)
      const definitions = seeded.projectData ?? []
      const updates = await Promise.all(definitions.map(async (definition) => {
        if (!projectDataUsesTimelyRates(definition)) return null
        try {
          const resolved = await resolve(definition,force)
          return resolved === definition ? null : { original: definition, resolved }
        } catch (reason) {
          return { original: definition, resolved: { ...definition,
            rateRefresh: { status: 'error' as const, year, zone,
              error: reason instanceof Error ? reason.message : 'Unable to refresh SOR/SSR rates.' },

          } }
        }
      }))
      set((state) => {
        const project = state.project
        if (!project || project.id !== seeded.id || project.meta.sorYear !== year ||
          (project.meta.sorZone ?? 'zone_3') !== zone) return state
        let changed = false
        const projectData = (project.projectData ?? []).map((definition) => {
          const update = updates.find((entry) => entry?.original === definition)
          // A concurrent estimator edit owns the definition; never overwrite it.
          if (!update) return definition
          changed = true
          return update.resolved
        })
        if (!changed) return state
        return { project: { ...project, projectData, updatedAt: new Date().toISOString() }, dirty: true }
      })
    },

    createProjectData: (input) => {
      const project = get().project
      if (!project) return null
      const now = new Date().toISOString()
      const definitions = project.projectData ?? []
      const definition: ProjectDataDefinition = pendingProjectDataRates({
        ...input,
        id: newId(),
        code: nextProjectDataCode(definitions),
        createdAt: now,
        updatedAt: now
      })
      set((state) => ({
        project: state.project
          ? {
              ...state.project,
              projectData: [...(state.project.projectData ?? []), definition],
              updatedAt: now
            }
          : null,
        past: state.project ? [...state.past, state.project].slice(-MAX_HISTORY) : state.past,
        future: [],
        dirty: true
      }))
      return definition
    },

    updateProjectData: (id, input) => {
      const project = get().project
      const existing = project?.projectData?.find((definition) => definition.id === id)
      if (!project || !existing) return null
      const now = new Date().toISOString()
      const definition = pendingProjectDataRates({
        ...existing,
        ...input,
        id: existing.id,
        code: existing.code,
        createdAt: existing.createdAt,
        updatedAt: now
      } as ProjectDataDefinition)
      set((state) => ({
        project: state.project
          ? {
              ...state.project,
              projectData: (state.project.projectData ?? []).map((candidate) =>
                candidate.id === id ? definition : candidate
              ),
              updatedAt: now
            }
          : null,
        past: state.project ? [...state.past, state.project].slice(-MAX_HISTORY) : state.past,
        future: [],
        dirty: true
      }))
      return definition
    },

    addProjectDataItems: (parentId, projectDataIds) => {
      const project = get().project
      if (!project) return
      const parent = resolveItemParent(project.root, parentId)
      const wanted = new Set(projectDataIds)
      const nodes = (project.projectData ?? []).flatMap((definition) =>
        wanted.has(definition.id)
          ? [
              createNode('item', definition.description, {
                itemSource: 'PROJECT_DATA',
                itemCode: definition.code,
                itemDescription: definition.description,
                itemEditorType: 'spreadsheet',
                unit: definition.unit,
                categoryKey: PROJECT_DATA_CATEGORY,
                projectDataId: definition.id
              })
            ]
          : []
      )
      if (!nodes.length) return
      mutate((root) => addChildren(root, parent.id, nodes))
      set((state) => ({ expanded: { ...state.expanded, [parent.id]: true } }))
    },

    deleteNode: (id) => {
      endHistoryRun()
      set((state) => {
        const project = state.project
        if (!project || project.root.id === id) return state
        const target = findNode(project.root, id)
        if (!target) return state
        const removed = collectSubtreeState(target)
        const root = removeNode(project.root, id)
        const remainingKeys = new Set(collectProjectItemGroups(root).map((group) => group.key))
        const orphanedKeys = new Set(
          Array.from(removed.itemKeys).filter((key) => !remainingKeys.has(key))
        )
        const scopedOverrides = Object.fromEntries(
          Object.entries(project.rateAnalysisScopedOverrides ?? {}).flatMap(
            ([scopeNodeId, recipes]) => {
              if (removed.nodeIds.has(scopeNodeId)) return []
              const scopeNode = findNode(root, scopeNodeId)
              if (!scopeNode) return []
              const scopeItemKeys = collectSubtreeState(scopeNode).itemKeys
              const remaining = Object.fromEntries(
                Object.entries(recipes).filter(([itemKey]) => scopeItemKeys.has(itemKey))
              )
              return Object.keys(remaining).length ? [[scopeNodeId, remaining]] : []
            }
          )
        )
        const chart = normalizeLeadChart(project.leadChart)
        const next: EestimateProject = {
          ...project,
          root,
          rateAnalysisOverrides: withoutKeys(project.rateAnalysisOverrides, orphanedKeys),
          rateAnalysisScopedOverrides: scopedOverrides,
          seigniorageOverrides: withoutKeys(project.seigniorageOverrides, orphanedKeys),
          earthworkOverrides: withoutKeys(project.earthworkOverrides, orphanedKeys),
          signatureFooterOverrides: Object.fromEntries(
            Object.entries(project.signatureFooterOverrides ?? {}).filter(
              ([scopeKey]) => !removed.nodeIds.has(scopeKey)
            )
          ),
          leadChart: {
            ...chart,
            applications: (chart.applications ?? []).filter(
              (application) =>
                !orphanedKeys.has(application.itemKey) &&
                !(application.itemNodeId && removed.nodeIds.has(application.itemNodeId))
            )
          },
          updatedAt: new Date().toISOString()
        }
        const selectionRemoved = state.analysisSelection
          ? orphanedKeys.has(state.analysisSelection.key) ||
            removed.nodeIds.has(state.analysisSelection.nodeId) ||
            Boolean(
              state.analysisSelection.scopeNodeId &&
                removed.nodeIds.has(state.analysisSelection.scopeNodeId)
            )
          : false
        return {
          project: next,
          past: [...state.past, project].slice(-MAX_HISTORY),
          future: [],
          dirty: true,
          selectedId:
            state.selectedId && removed.nodeIds.has(state.selectedId)
              ? project.root.id
              : state.selectedId,
          analysisSelection: selectionRemoved ? null : state.analysisSelection,
          settings:
            state.settings.nodeId && removed.nodeIds.has(state.settings.nodeId)
              ? { open: false, nodeId: null }
              : state.settings
        }
      })
    },

    updateNodeSettings: (id, settings) => {
      mutate((root) => patchNode(root, id, { settings }))
    },

    setItemEditorType: (id, editorType) => {
      afterGridCraftSave(() => mutate((root) => patchNode(root, id, { itemEditorType: editorType })))
    },

    // Page text edits don't record per-keystroke undo history; they just mark dirty.
    setNodeDocument: (id, text) => {
      const p = get().project
      if (!p) return
      set({
        project: { ...p, root: patchNode(p.root, id, { document: text }), updatedAt: new Date().toISOString() },
        dirty: true
      })
    },

    setGridCraftWorkbook: (id, gridcraft, finalCell, otherFinals) => {
      const project = get().project
      if (!project) return
      const index = projectTreeIndex(project.root)
      const item = index.byId.get(id)
      if (!item || item.kind !== 'item' || item.templateGenerated) return
      const members = item.sharedSheetId ? index.shared.get(item.sharedSheetId) ?? [item] : [item]
      const layout = gridcraft.layout
      const patches = new Map<string, Partial<ProjectNode>>()
      for (const member of members) {
        const final = member.id === id
          ? { value: gridcraft.finalValue, cell: finalCell === undefined ? item.finalCell : finalCell ?? undefined }
          : otherFinals?.[member.id] ?? { value: readFinalValueFromSnapshot(member), cell: member.finalCell }
        patches.set(member.id, {
          gridcraft: { ...gridcraft, quantityName: gridcraft.measurementVersion ? gridCraftFinalName(member) : undefined, finalValue: final.value },
          finalCell: final.cell,
          print: layout ? { ...member.print, pageSize: layout.pageSize, orientation: layout.orientation } : member.print
        })
      }
      const root = patches.size === 1 ? patchNode(project.root, id, patches.get(id)!) : patchNodes(project.root, patches)
      set({ project: { ...project, root, updatedAt: new Date().toISOString() }, dirty: true })
    },

    // Print Layout config edits mark dirty without flooding undo history.
    setNodePrint: (id, print) => {
      const p = get().project
      if (!p) return
      const item = findNode(p.root, id)
      let root = patchNode(p.root, id, { print })
      if (item?.sharedSheetId) {
        for (const member of collectSharedMembers(root, item.sharedSheetId)) {
          if (member.id !== id) root = patchNode(root, member.id, { print })
        }
      }
      set({
        project: {
          ...p,
          root,
          updatedAt: new Date().toISOString()
        },
        dirty: true
      })
    },

    setNodeRate: (id, rate) => {
      const p = get().project
      if (!p) return
      set({
        project: {
          ...p,
          root: patchNode(p.root, id, { rate: rate ?? undefined }),
          updatedAt: new Date().toISOString()
        },
        dirty: true
      })
    },

    updateMeta: (patch) => {
      const p = get().project
      if (!p) return
      const meta = { ...p.meta, ...patch }
      const rateContextChanged = meta.sorYear !== p.meta.sorYear || meta.sorZone !== p.meta.sorZone
      const projectData = rateContextChanged ? p.projectData?.map(pendingProjectDataRates) : p.projectData
      const root = patch.name ? { ...p.root, name: patch.name } : p.root
      set({
        project: { ...p, meta, root, projectData, updatedAt: new Date().toISOString() },
        dirty: true
      })
    },

    setDashboardSnapshot: (sourceProject, snapshot) => {
      // Project edits replace the project object, including edits within one timestamp.
      if (get().project !== sourceProject) return false
      let leadChart = sourceProject.leadChart
      if (snapshot.leadApplicationUpdates?.length) {
        const chart = normalizeLeadChart(leadChart)
        const updates = new Map(snapshot.leadApplicationUpdates.map((application) => [application.id, application]))
        leadChart = {
          ...chart,
          applications: (chart.applications ?? []).map((application) => updates.get(application.id) ?? application)
        }
      }
      set({
        project: {
          ...sourceProject,
          leadChart,
          dashboardSnapshot: snapshot,
          updatedAt: new Date().toISOString()
        },
        dirty: true
      })
      return true
    },

    syncTemplateComponents: () => {
      set((state) => {
        if (!state.project) return state
        const nextRoot = ensureTemplateComponentsSynced(state.project.root)
        if (nextRoot === state.project.root) return state
        return {
          ...state,
          project: {
            ...state.project,
            root: nextRoot,
            updatedAt: new Date().toISOString()
          },
          dirty: true
        }
      })
    },

    setSeigniorageSlabThickness: (itemNodeId, thicknessMm) => {
      const project = get().project
      const item = project ? findNode(project.root, itemNodeId) : null
      if (!project || !item || item.kind !== 'item') return
      const itemKey = projectItemKey(item)
      const adopted =
        thicknessMm != null && Number.isFinite(thicknessMm) && thicknessMm >= 25 && thicknessMm <= 40
          ? thicknessMm
          : null
      mutateProject((current) => {
        const overrides = { ...(current.seigniorageOverrides ?? {}) }
        const previous = overrides[itemKey] ?? {}
        const next = { ...previous, slabThicknessMm: adopted }
        if (
          next.seigCode === undefined &&
          next.rate === undefined &&
          next.slabThicknessMm === null
        ) {
          delete overrides[itemKey]
        } else {
          overrides[itemKey] = next
        }
        return { ...current, seigniorageOverrides: overrides }
      })
    },

    addMiscellaneousItem: (item) => {
      const name = item.name.trim()
      const cost = Number(item.cost)
      if (!name || !Number.isFinite(cost) || cost < 0) return
      mutateProject((project) => ({
        ...project,
        miscellaneousItems: [
          ...(project.miscellaneousItems ?? []),
          { id: newId(), name, cost, createdAt: new Date().toISOString() }
        ]
      }))
    },

    removeMiscellaneousItem: (id) => {
      mutateProject((project) => ({
        ...project,
        miscellaneousItems: (project.miscellaneousItems ?? []).filter((item) => item.id !== id)
      }))
    },

    setEarthworkOverride: (itemKey, value) => {
      mutateProject((project) => {
        const overrides = { ...(project.earthworkOverrides ?? {}) }
        if (value === null) delete overrides[itemKey]
        else overrides[itemKey] = value
        return { ...project, earthworkOverrides: overrides }
      })
    },

    upsertLeadPoint: (point) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        const exists = chart.points.some((candidate) => candidate.id === point.id)
        return {
          ...project,
          leadChart: {
            ...chart,
            points: exists
              ? chart.points.map((candidate) => (candidate.id === point.id ? point : candidate))
              : [...chart.points, point]
          }
        }
      })
    },

    removeLeadPoint: (pointId) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        const removedAssignmentIds = new Set(
          chart.assignments
            .filter((assignment) => assignment.pointId === pointId)
            .map((assignment) => assignment.id)
        )
        return {
          ...project,
          leadChart: {
            ...chart,
            points: chart.points.filter((point) => point.id !== pointId),
            assignments: chart.assignments.filter((assignment) => assignment.pointId !== pointId),
            itemChoices: chart.itemChoices.filter(
              (choice) => !removedAssignmentIds.has(choice.assignmentId)
            )
          }
        }
      })
    },

    upsertLeadAssignment: (assignment) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        const exists = chart.assignments.some((candidate) => candidate.id === assignment.id)
        return {
          ...project,
          leadChart: {
            ...chart,
            assignments: exists
              ? chart.assignments.map((candidate) =>
                  candidate.id === assignment.id ? assignment : candidate
                )
              : [...chart.assignments, assignment]
          }
        }
      })
    },

    removeLeadAssignment: (assignmentId) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        return {
          ...project,
          leadChart: {
            ...chart,
            assignments: chart.assignments.filter((assignment) => assignment.id !== assignmentId),
            itemChoices: chart.itemChoices.filter((choice) => choice.assignmentId !== assignmentId)
          }
        }
      })
    },

    upsertLeadVariant: (variant) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        const nextVariant = normalizeLeadVariant(variant)
        const exists = chart.variants?.some((candidate) => candidate.id === variant.id)
        return {
          ...project,
          leadChart: {
            ...chart,
            variants: exists
              ? chart.variants?.map((candidate) =>
                  candidate.id === variant.id ? nextVariant : candidate
                )
              : [...(chart.variants ?? []), nextVariant]
          }
        }
      })
    },

    removeLeadVariant: (variantId) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        return {
          ...project,
          leadChart: {
            ...chart,
            variants: (chart.variants ?? []).filter((variant) => variant.id !== variantId),
            applications: (chart.applications ?? []).filter(
              (application) => application.variantId !== variantId
            ),
            mapDirections: (chart.mapDirections ?? []).filter(
              (direction) => direction.variantId !== variantId
            )
          }
        }
      })
    },

    upsertLeadApplication: (application) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        return {
          ...project,
          leadChart: {
            ...chart,
            applications: upsertUniqueLeadApplication(
              chart.applications ?? [],
              chart.variants ?? [],
              application
            )
          }
        }
      })
    },

    removeLeadApplication: (applicationId) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        return {
          ...project,
          leadChart: {
            ...chart,
            applications: (chart.applications ?? []).filter(
              (application) => application.id !== applicationId
            )
          }
        }
      })
    },

    upsertLeadMapDirection: (direction) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        const nextDirection = normalizeLeadMapDirection({
          ...direction,
          updatedAt: new Date().toISOString()
        })
        const exists = chart.mapDirections?.some((candidate) => candidate.id === direction.id)
        return {
          ...project,
          leadChart: {
            ...chart,
            mapDirections: exists
              ? chart.mapDirections?.map((candidate) =>
                  candidate.id === direction.id ? nextDirection : candidate
                )
              : [...(chart.mapDirections ?? []), nextDirection]
          }
        }
      })
    },

    removeLeadMapDirection: (directionId) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        return {
          ...project,
          leadChart: {
            ...chart,
            mapDirections: (chart.mapDirections ?? []).filter(
              (direction) => direction.id !== directionId
            )
          }
        }
      })
    },

    updateLeadPrintSettings: (settings) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        return {
          ...project,
          leadChart: {
            ...chart,
            printSettings: normalizeLeadPrintSettings(settings)
          }
        }
      })
    },

    updatePrintStudioDocument: (scopeKey, source, settings) => {
      mutateProject((project) => {
        const documentSettings = { ...(project.printStudioDocumentSettings ?? {}) }
        if (settings) documentSettings[scopeKey] = settings
        else delete documentSettings[scopeKey]
        return {
          ...project,
          printStudioDocuments: {
            ...(project.printStudioDocuments ?? {}),
            [scopeKey]: source
          },
          printStudioDocumentSettings: Object.keys(documentSettings).length
            ? documentSettings
            : undefined
        }
      })
    },

    commitLeadMapPrint: ({ pngDataUrl, typstSource, printSettings, tileFiles }) => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        const lockedSettings = normalizeLeadPrintLayoutSettings({
          ...printSettings,
          mapLayoutSaved: true
        })
        const shadows = pngDataUrl
          ? mergeLeadMapShadowFiles(
            project.printStudioShadowFiles,
            pngDataUrl,
            tileFiles ?? {},
            LEAD_MAP_IMAGE_PATH
          )
          : project.printStudioShadowFiles
        return {
          ...project,
          leadChart: {
            ...chart,
            printSettings: lockedSettings
          },
          printStudioDocuments: {
            ...(project.printStudioDocuments ?? {}),
            'lead-statement': typstSource
          },
          printStudioShadowFiles: shadows
        }
      })
    },

    clearLeadMapPrint: () => {
      mutateProject((project) => {
        const chart = normalizeLeadChart(project.leadChart)
        return {
          ...project,
          leadChart: {
            ...chart,
            printSettings: {
              ...normalizeLeadPrintLayoutSettings(chart.printSettings),
              mapLayoutSaved: false
            }
          },
          printStudioShadowFiles: stripLeadMapShadowFiles(
            project.printStudioShadowFiles,
            LEAD_MAP_IMAGE_PATH
          )
        }
      })
    },

    updateSeignioragePrintOverrides: (overrides) => {
      mutateProject((project) => ({
        ...project,
        // The dashboards send complete sub-maps (they seed from `existing`,
        // then add/delete keys) and complete scalar overrides. Replacing rather
        // than merging the sub-maps is what lets a deleted key stay deleted:
        // merging would pull the old value back out of `existing` forever.
        seignioragePrintOverrides: {
          ...(project.seignioragePrintOverrides ?? {}),
          ...overrides
        }
      }))
    },

    updateLeadPrintOverrides: (overrides) => {
      mutateProject((project) => ({
        ...project,
        leadPrintOverrides: {
          ...(project.leadPrintOverrides ?? {}),
          ...overrides
        }
      }))
    },

    reorderNode: (dragId, targetId, edge) => {
      const p = get().project
      if (!p) return
      const dragged = findNode(p.root, dragId)
      const target = findNode(p.root, targetId)
      if (!dragged || !target || !canReorderBetween(dragged, target)) return
      mutate((root) => reorderSibling(root, dragId, targetId, edge))
    },

    moveNodeUp: (id) => {
      const p = get().project
      if (!p) return
      mutate((root) => moveNode(root, id, 'up'))
    },

    moveNodeDown: (id) => {
      const p = get().project
      if (!p) return
      mutate((root) => moveNode(root, id, 'down'))
    },

    setNodeDocumentFinal: (id, documentFinal) => {
      mutate((root) => patchNode(root, id, { documentFinal: documentFinal ?? undefined }))
    },

    setNodeDocumentPrintArea: (id, documentPrintArea) => {
      mutate((root) => patchNode(root, id, { documentPrintArea: documentPrintArea ?? undefined }))
    },

    setNodeDocumentData: (id, documentData, plainText) => {
      // `document` is kept in step so search and older builds still see the text.
      const project = get().project
      const current = project ? findNode(project.root, id) : null
      mutate(
        (root) =>
          patchNode(root, id, {
            documentData,
            document: plainText,
            ...(current?.pageTemplate === 'front' ? { frontCoverInitialized: true } : {})
          }),
        // One typing run in one document is one undo step.
        `document:${id}`
      )
    },


    updateProjectPrintSettings: (settings) => {
      mutateProject((project) => ({ ...project, projectPrintSettings: settings }))
    },

    updateSignatureFooter: (scopeKey, settings) => {
      mutateProject((project) => {
        if (scopeKey === 'project') {
          return { ...project, signatureFooter: settings ?? undefined }
        }
        const overrides = { ...(project.signatureFooterOverrides ?? {}) }
        if (settings) overrides[scopeKey] = settings
        else delete overrides[scopeKey]
        return {
          ...project,
          signatureFooterOverrides: Object.keys(overrides).length ? overrides : undefined
        }
      })
    },

    updateChargeSettings: (settings) => {
      mutateProject((project) => ({
        ...project,
        chargeSettings: { ...(project.chargeSettings ?? {}), ...settings }
      }))
    },


    openLeadMaterial: (selection) => afterGridCraftSave(() =>
      set({
        leadSelection: normalizeLeadSelection(selection),
        analysisSelection: null,
        seigniorageSelection: null,
        activity: 'lead'
      })),

    closeLeadMaterial: () => set({ leadSelection: null }),

    openSeigniorage: (selection = { seigCode: null }) => afterGridCraftSave(() =>
      set({
        seigniorageSelection: selection,
        analysisSelection: null,
        leadSelection: null,
        activity: 'explorer'
      })),

    closeSeigniorage: () => set({ seigniorageSelection: null }),

    openRateAnalysis: (key, nodeId, recipeOnly = false, scopeNodeId) => afterGridCraftSave(() =>
      set({
        analysisSelection: { key, nodeId, recipeOnly, scopeNodeId },
        selectedId: nodeId,
        leadSelection: null,
        seigniorageSelection: null
      })),

    closeRateAnalysis: () => set({ analysisSelection: null }),

    saveRateAnalysis: (recipe, scopeNodeId) => {
      endHistoryRun()
      set((s) => {
        if (!s.project) return s
        const syncNodes = (node: ProjectNode, parentInScope = !scopeNodeId): ProjectNode => {
          const inScope = parentInScope || node.id === scopeNodeId
          const children = node.children.map((child) => syncNodes(child, inScope))
          const childrenChanged = children.some((child, index) => child !== node.children[index])
          if (!inScope || node.kind !== 'item' || projectItemKey(node) !== recipe.itemKey) {
            return childrenChanged ? { ...node, children } : node
          }
          return {
            ...node,
            children,
            itemDescription: recipe.description,
            unit: recipe.unit
          }
        }
        const scopedOverrides = scopeNodeId
          ? {
              ...(s.project.rateAnalysisScopedOverrides ?? {}),
              [scopeNodeId]: {
                ...(s.project.rateAnalysisScopedOverrides?.[scopeNodeId] ?? {}),
                [recipe.itemKey]: recipe
              }
            }
          : s.project.rateAnalysisScopedOverrides
        const next: EestimateProject = {
          ...s.project,
          root: syncNodes(s.project.root),
          rateAnalysisOverrides: scopeNodeId
            ? s.project.rateAnalysisOverrides
            : {
                ...(s.project.rateAnalysisOverrides ?? {}),
                [recipe.itemKey]: recipe
              },
          rateAnalysisScopedOverrides: scopedOverrides,
          updatedAt: new Date().toISOString()
        }
        return {
          project: next,
          past: [...s.past, s.project].slice(-MAX_HISTORY),
          future: [],
          dirty: true
        }
      })
    },

    restoreRateAnalysisDefaults: (recipe, scopeNodeId) => {
      endHistoryRun()
      set((s) => {
        if (!s.project) return s
        const overrides = { ...(s.project.rateAnalysisOverrides ?? {}) }
        const scopedOverrides = { ...(s.project.rateAnalysisScopedOverrides ?? {}) }
        if (scopeNodeId) {
          const scoped = { ...(scopedOverrides[scopeNodeId] ?? {}) }
          delete scoped[recipe.itemKey]
          if (Object.keys(scoped).length) scopedOverrides[scopeNodeId] = scoped
          else delete scopedOverrides[scopeNodeId]
        } else {
          delete overrides[recipe.itemKey]
        }
        const syncNodes = (node: ProjectNode, parentInScope = !scopeNodeId): ProjectNode => {
          const inScope = parentInScope || node.id === scopeNodeId
          const children = node.children.map((child) => syncNodes(child, inScope))
          const childrenChanged = children.some((child, index) => child !== node.children[index])
          if (!inScope || node.kind !== 'item' || projectItemKey(node) !== recipe.itemKey) {
            return childrenChanged ? { ...node, children } : node
          }
          return {
            ...node,
            children,
            itemDescription: recipe.description,
            unit: recipe.unit
          }
        }
        const next: EestimateProject = {
          ...s.project,
          root: syncNodes(s.project.root),
          rateAnalysisOverrides: overrides,
          rateAnalysisScopedOverrides: scopedOverrides,
          updatedAt: new Date().toISOString()
        }
        return {
          project: next,
          past: [...s.past, s.project].slice(-MAX_HISTORY),
          future: [],
          dirty: true
        }
      })
    },

    openAddItem: (parentId, presetSharedSheet) =>
      set({ addItem: { open: true, parentId, presetSharedSheet: presetSharedSheet ?? null } }),
    closeAddItem: () => set({ addItem: { open: false, parentId: null, presetSharedSheet: null } }),
    openAddPage: (parentId) => set({ addPage: { open: true, parentId } }),
    closeAddPage: () => set({ addPage: { open: false, parentId: null } }),
    closeAddStructure: () => set({ addStructure: { open: false, kind: 'component', parentId: null } }),
    openSettings: (nodeId) => set({ settings: { open: true, nodeId } }),
    closeSettings: () => set({ settings: { open: false, nodeId: null } }),

    undo: () =>
      set((s) => {
        endHistoryRun()
        if (s.past.length === 0 || !s.project) return s
        const prev = s.past[s.past.length - 1]
        return {
          // Restoring history starts a new revision for in-flight calculations.
          project: { ...prev },
          past: s.past.slice(0, -1),
          future: [s.project, ...s.future].slice(0, MAX_HISTORY),
          dirty: true
        }
      }),

    redo: () =>
      set((s) => {
        endHistoryRun()
        if (s.future.length === 0 || !s.project) return s
        const next = s.future[0]
        return {
          project: { ...next },
          past: [...s.past, s.project].slice(-MAX_HISTORY),
          future: s.future.slice(1),
          dirty: true
        }
      })
  }
})

/** Convenience selector: the currently selected node, if any. */
export function useSelectedNode(): ProjectNode | null {
  const root = useStore((state) => state.project?.root ?? null)
  const selectedId = useStore((state) => state.selectedId)
  if (!root || !selectedId) return null
  return root.id === selectedId ? root : projectTreeIndex(root).byId.get(selectedId) ?? null
}
