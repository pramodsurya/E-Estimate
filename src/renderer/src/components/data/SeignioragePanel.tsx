import { useState } from 'react'
import { CircleDot, Gem, RefreshCw, Search } from 'lucide-react'
import {
  computeSeigniorageTable,
  type SeigniorageCharge,
  type SeigniorageItemRow
} from '../../lib/seigniorage'
import type { SeigniorageApplicabilityPolicy } from '../../types/rateAnalysis'
import { useStore } from '../../store/useStore'
import {
  dashboardContextMatches,
  dashboardSeigniorageCompileSignature,
  syncSeigniorageDashboardSnapshot
} from '../../lib/dashboardSync'

const money = new Intl.NumberFormat('en-IN', {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2
})

interface SeigniorageMaterialGroup {
  key: string
  label: string
  rows: SeigniorageItemRow[]
  seigCode: string | null
  total: number
}

export default function SeignioragePanel(): JSX.Element {
  const selection = useStore((state) => state.seigniorageSelection)
  const openSeigniorage = useStore((state) => state.openSeigniorage)
  const setDashboardSnapshot = useStore((state) => state.setDashboardSnapshot)
  const project = useStore((state) => state.project)
  const [query, setQuery] = useState('')
  const [syncing, setSyncing] = useState(false)
  const [syncError, setSyncError] = useState('')
  const snapshotValid = project
    ? dashboardContextMatches(project.dashboardSnapshot, project)
    : false
  const compiled = Boolean(
    project &&
    snapshotValid &&
    project.dashboardSnapshot?.seigniorageSyncedAt &&
    project.dashboardSnapshot.seigniorageCompileSignature ===
      dashboardSeigniorageCompileSignature(project)
  )
  const charges: SeigniorageCharge[] = snapshotValid
    ? project?.dashboardSnapshot?.seigniorageCharges ?? []
    : []
  const policyByCode: Record<string, SeigniorageApplicabilityPolicy> = snapshotValid
    ? project?.dashboardSnapshot?.seignioragePolicies ?? {}
    : {}

  const materialGroups = (groupSeigniorageMaterials(computeSeigniorageTable(project, charges, [], policyByCode).rows))

  const filtered = (() => {
    const needle = query.trim().toLowerCase()
    if (!needle) return materialGroups
    return materialGroups.filter((group) =>
      [group.key, group.label, group.seigCode, ...group.rows.map((row) => row.recipeMaterialDesc)]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(needle))
    )
  })()

  const syncDashboard = async (): Promise<void> => {
    if (syncing || !project) return
    setSyncing(true)
    setSyncError('')
    try {
      const next = await syncSeigniorageDashboardSnapshot(project)
      if (!setDashboardSnapshot(project, next)) setSyncError('Project changed during Seigniorage sync. Sync again.')
    } catch (reason: unknown) {
      setSyncError(reason instanceof Error ? reason.message : 'Unable to sync Seigniorage materials.')
    } finally {
      setSyncing(false)
    }
  }

  return (
    <div className="seig-panel">
      <div className="lead-abstract-title">
        <strong>Seigniorage</strong>
        <div className="lead-abstract-title-actions">
          <span>{materialGroups.length}</span>
          <button
            type="button"
            className="panel-iconbtn panel-sync-btn"
            disabled={syncing}
            onClick={() => void syncDashboard()}
            title={syncError || 'Sync Seigniorage materials'}
            aria-label="Sync Seigniorage materials"
          >
            <RefreshCw className={syncing ? 'spin' : undefined} size={14} />
          </button>
        </div>
      </div>

      {syncError && <div className="rate-warning panel-sync-warning">{syncError}</div>}
      {project && !compiled && !syncError && (
        <div className="rate-notice panel-sync-notice seig-sync-notice" role="status">
          <span>Seigniorage is not synced.</span>
          <button
            type="button"
            className="btn-mini secondary"
            disabled={syncing}
            onClick={() => void syncDashboard()}
          >
            {syncing ? 'Syncing…' : 'Sync'}
          </button>
        </div>
      )}

      <label className="seig-search">
        <Search size={14} />
        <input
          placeholder="Filter seigniorage materials…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      </label>

      <div className="seig-list">
        {filtered.map((group) => {
          const selected = selection?.materialKey === group.key
          return (
            <button
              className={`seig-row ${selected ? 'selected' : ''}`}
              key={group.key}
              onClick={() => openSeigniorage({ seigCode: group.seigCode, materialKey: group.key })}
              title={group.label}
            >
              <CircleDot size={12} />
              <span>
                <strong>{group.label}</strong>
                <small>{group.rows.length} DATA row(s)</small>
              </span>
              <b>Rs. {money.format(group.total)}</b>
            </button>
          )
        })}
      </div>

      <button className="seig-open-all" onClick={() => openSeigniorage()}>
        <Gem size={12} />
        Open full table
      </button>
    </div>
  )
}

function groupSeigniorageMaterials(rows: SeigniorageItemRow[]): SeigniorageMaterialGroup[] {
  const groups = new Map<string, SeigniorageMaterialGroup>()
  for (const row of rows) {
    if (!row.materialKey && !row.charge && row.seigRate === null) continue
    const key = row.materialKey || row.materialLabel || row.charge?.seig_code || 'UNASSIGNED'
    const label = row.materialLabel || row.charge?.mineral_name || 'Unassigned'
    const group =
      groups.get(key) ??
      {
        key,
        label,
        rows: [],
        seigCode: row.charge?.seig_code ?? null,
        total: 0
      }
    group.rows.push(row)
    if (!group.seigCode && row.charge?.seig_code) group.seigCode = row.charge.seig_code
    group.total += (row.seigniorage ?? 0) + (row.dmft ?? 0) + (row.smft ?? 0)
    groups.set(key, group)
  }
  return Array.from(groups.values()).sort((a, b) => a.label.localeCompare(b.label))
}
