import { lazy, Suspense, useEffect, useState } from 'react'
import { useStore, useSelectedNode } from '../store/useStore'
import { findNode, projectTreeIndex } from '../lib/tree'
import type { ProjectNode } from '../types/project'
import { parseGuideWallDetailId } from '../lib/guideWall'
import { parseBundDetailId } from '../lib/bund'
import { parseCanalDetailId } from '../lib/canal'
import { parseSlrbDetailId } from '../lib/slrb'
import { isTauriRuntime } from '../lib/platformApi'
const SlrbDashboard = lazy(() => import('./slrb/SlrbDashboard'))
import HomeScreen from './home/HomeScreen'
import ClusterBreadcrumb from './cluster/ClusterBreadcrumb'
// Heavy views load on demand so startup only transforms/downloads the screen
// actually shown. The <Suspense> below covers all of them.
const NewProjectForm = lazy(() => import('./newproject/NewProjectForm'))
const TitleDashboard = lazy(() => import('./dashboard/TitleDashboard'))
const ComponentDashboard = lazy(() => import('./dashboard/ComponentDashboard'))
const GuideWallDetail = lazy(() => import('./guidewall/GuideWallDetail'))
const BundDetail = lazy(() => import('./bund/BundDetail'))
const CanalDetail = lazy(() => import('./canal/CanalDetail'))
const PageEditor = lazy(() => import('./editors/PageEditor'))
const ItemDocument = lazy(() => import('./editors/ItemDocument'))
const GridCraftItemEditor = lazy(() => import('./editors/GridCraftItemEditor'))
const RateAnalysisDashboard = lazy(() => import('./rateanalysis/RateAnalysisDashboard'))
const DataDashboard = lazy(() => import('./data/DataDashboard'))
const LeadDashboard = lazy(() => import('./lead/LeadDashboard'))
const LeadDetailDashboard = lazy(() => import('./lead/LeadDetailDashboard'))
const SeigniorageDashboard = lazy(() => import('./seigniorage/SeigniorageDashboard'))
const ClusterDashboard = lazy(() => import('./cluster/ClusterDashboard'))

// Keep one engine for nearby item switches, then release its WASM heap when the user works elsewhere.
function MeasurementWorkspace({ item }: { item: ProjectNode | null }): JSX.Element | null {
  const [recentId, setRecentId] = useState(item?.id)
  if (item && item.id !== recentId) setRecentId(item.id)
  const recent = useStore((state) => !item && recentId && state.project
    ? projectTreeIndex(state.project.root).byId.get(recentId) : undefined)
  useEffect(() => {
    if (item || !recentId) return
    const timer = window.setTimeout(() => setRecentId(undefined), 60_000)
    return () => window.clearTimeout(timer)
  }, [item, recentId])
  const displayed = item ?? recent
  return displayed ? (
    <div className="gridcraft-workspace" hidden={!item}>
      <Suspense fallback={<div className="workarea-loading">Opening measurement sheet…</div>}>
        <GridCraftItemEditor node={displayed} active={!!item} />
      </Suspense>
    </div>
  ) : null
}

export default function WorkArea(): JSX.Element {
  const view = useStore((s) => s.view)
  const activity = useStore((s) => s.activity)
  const analysisSelection = useStore((s) => s.analysisSelection)
  const leadSelection = useStore((s) => s.leadSelection)
  const seigniorageSelection = useStore((s) => s.seigniorageSelection)
  const selectedId = useStore((s) => s.selectedId)
  const root = useStore((s) => s.project?.root ?? null)
  const projectId = useStore((s) => s.project?.id)
  const selected = useSelectedNode()
  const detailComponentId = parseGuideWallDetailId(selectedId)
  const bundDetailComponentId = parseBundDetailId(selectedId)
  const canalDetailComponentId = parseCanalDetailId(selectedId)
  const slrbComponentId = parseSlrbDetailId(selectedId)
  let measurement: ProjectNode | null = null
  let content: JSX.Element | null = null
  if (view === 'home') {
    content = <HomeScreen />
  } else if (view === 'cluster') {
    content = <ClusterDashboard />
  } else if (view === 'newproject') {
    content = <NewProjectForm />
  } else if (leadSelection) {
    content = <LeadDetailDashboard />
  } else if (seigniorageSelection) {
    content = <SeigniorageDashboard />
  } else if (analysisSelection) {
    content = <RateAnalysisDashboard />
  } else if (activity === 'lead') {
    content = <LeadDashboard />
  } else if (activity === 'data') {
    content = <DataDashboard />
  } else if (detailComponentId) {
    // The synthetic "Detailed" tree row under a Guide Wall component.
    const comp = root ? findNode(root, detailComponentId) : null
    content = comp ? <GuideWallDetail key={comp.id} node={comp} /> : <TitleDashboard />
  } else if (bundDetailComponentId) {
    // The same synthetic row under a Bund component.
    const comp = root ? findNode(root, bundDetailComponentId) : null
    content = comp ? <BundDetail key={comp.id} node={comp} /> : <TitleDashboard />
  } else if (canalDetailComponentId) {
    // The same synthetic row under a Canal component.
    const comp = root ? findNode(root, canalDetailComponentId) : null
    content = comp ? <CanalDetail key={comp.id} node={comp} /> : <TitleDashboard />
  } else if (slrbComponentId) {
    const comp = root ? findNode(root, slrbComponentId) : null
    content = comp ? <SlrbDashboard key={comp.id} node={comp} /> : <TitleDashboard />
  } else if (!selected || selected.kind === 'title') {
    content = <TitleDashboard />
  } else if (selected.kind === 'component' || selected.kind === 'subcomponent') {
    content = <ComponentDashboard node={selected} />
  } else if (selected.kind === 'page') {
    content = <PageEditor key={selected.id} node={selected} />
  } else if (selected.templateGenerated && selected.templateOwnerId && root) {
    // A generated CCDW item (reachable from the Overview cost list) opens the
    // owning component's Detailed dashboard rather than a spreadsheet.
    const owner = findNode(root, selected.templateOwnerId)
    content =
      owner && owner.templateId === 'slrb' ? <SlrbDashboard key={owner.id} node={owner} /> : owner && owner.templateId === 'guide-wall' ? (
        <GuideWallDetail key={owner.id} node={owner} />
      ) : owner && owner.templateId === 'bund' ? (
        <BundDetail key={owner.id} node={owner} />
      ) : owner && owner.templateId === 'canal' ? (
        <CanalDetail key={owner.id} node={owner} />
      ) : null
    if (!content) measurement = selected
  } else {
    measurement = selected
  }
  if (measurement?.itemEditorType === 'document') {
    content = <ItemDocument key={measurement.id} node={measurement} />
    measurement = null
  } else if (measurement && !isTauriRuntime()) {
    content = <div className="workarea-loading">Open E-Estimate on the desktop to edit measurements.</div>
    measurement = null
  }

  return (
    <div className="workarea">
      <ClusterBreadcrumb />
      <Suspense fallback={<div className="workarea-loading">Loading...</div>}>{content}</Suspense>
      {view === 'project' && isTauriRuntime() && <MeasurementWorkspace key={projectId} item={measurement} />}
    </div>
  )
}
