import type { ProjectNode } from '../types/project'
import { canReorderBetween } from './tree'
import { guideWallDetailId } from './guideWall'
import { bundDetailId } from './bund'
import { canalDetailId } from './canal'
import { slrbDetailId } from './slrb'

export interface ExplorerNodeRow {
  kind: 'node'
  id: string
  depth: number
  node: ProjectNode
  hasChildren: boolean
  open: boolean
  canUp: boolean
  canDown: boolean
}

export interface ExplorerSharedRow {
  kind: 'shared'
  id: string
  depth: number
  members: ProjectNode[]
  open: boolean
}

export type ExplorerRow =
  | ExplorerNodeRow
  | ExplorerSharedRow
  | { kind: 'detail'; id: string; depth: number }

function detailRowId(node: ProjectNode): string | null {
  switch (node.templateId) {
    case 'guide-wall': return guideWallDetailId(node.id)
    case 'bund': return bundDetailId(node.id)
    case 'canal': return canalDetailId(node.id)
    case 'slrb': return slrbDetailId(node.id)
    default: return null
  }
}

export function buildExplorerRows(
  root: ProjectNode,
  expanded: Readonly<Record<string, boolean>>,
  collapsedSharedSheets: ReadonlySet<string>
): ExplorerRow[] {
  const rows: ExplorerRow[] = []

  function visit(node: ProjectNode, depth: number, above?: ProjectNode, below?: ProjectNode): void {
    const detailId = detailRowId(node)
    const open = expanded[node.id] ?? (node.kind === 'title' || detailId !== null)
    rows.push({
      kind: 'node',
      id: node.id,
      depth,
      node,
      hasChildren: detailId !== null || node.children.some((child) => !child.templateGenerated),
      open,
      canUp: above !== undefined && canReorderBetween(node, above),
      canDown: below !== undefined && canReorderBetween(node, below)
    })
    if (!open) return

    if (detailId !== null) rows.push({ kind: 'detail', id: detailId, depth: depth + 1 })
    const children = node.children.filter((child) => !child.templateGenerated)
    const sharedMembers = new Map<string, number[]>()
    children.forEach((child, index) => {
      if (child.kind !== 'item' || !child.sharedSheetId) return
      const members = sharedMembers.get(child.sharedSheetId) ?? []
      members.push(index)
      sharedMembers.set(child.sharedSheetId, members)
    })

    children.forEach((child, index) => {
      const sheetId = child.kind === 'item' ? child.sharedSheetId : undefined
      const members = sheetId ? sharedMembers.get(sheetId) : undefined
      if (!sheetId || !members || members.length < 2) {
        visit(child, depth + 1, children[index - 1], children[index + 1])
        return
      }
      if (members[0] !== index) return
      const id = `shared:${node.id}:${sheetId}`
      const open = !collapsedSharedSheets.has(id)
      rows.push({
        kind: 'shared',
        id,
        depth: depth + 1,
        members: members.map((memberIndex) => children[memberIndex]),
        open
      })
      if (open) {
        for (const memberIndex of members) {
          visit(children[memberIndex], depth + 2, children[memberIndex - 1], children[memberIndex + 1])
        }
      }
    })
  }

  visit(root, 0)
  return rows
}

// The height matches the Explorer's existing 24px tree rows.
export const EXPLORER_ROW_HEIGHT = 24
const OVERSCAN = 8

export function explorerRowWindow(
  count: number,
  scrollTop: number,
  viewportHeight: number
): { start: number; end: number } {
  const visible = Math.ceil(viewportHeight / EXPLORER_ROW_HEIGHT) + 1
  const firstVisible = Math.floor(scrollTop / EXPLORER_ROW_HEIGHT)
  const start = Math.max(0, Math.min(firstVisible, count - visible) - OVERSCAN)
  return { start, end: Math.min(count, start + visible + OVERSCAN * 2) }
}
