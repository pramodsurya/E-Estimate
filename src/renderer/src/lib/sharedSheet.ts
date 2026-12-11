import type { ProjectNode } from '../types/project'

/**
 * Shared-sheet groups: one workbook, many logical items.
 *
 * Members share one saved workbook and retain their own quantity cells.
 * The group is identified by `sharedSheetId` and uses a shared print area.
 */

/** All members of a shared-sheet group, in tree order. */
export function collectSharedMembers(root: ProjectNode, sharedSheetId: string): ProjectNode[] {
  const out: ProjectNode[] = []
  const visit = (node: ProjectNode): void => {
    if (node.kind === 'item' && node.sharedSheetId === sharedSheetId) out.push(node)
    node.children.forEach(visit)
  }
  visit(root)
  return out
}

/** Distinct shared-sheet groups under a subtree (for the Add-Item picker). */
export function collectSharedGroups(root: ProjectNode): { id: string; name: string; memberIds: string[] }[] {
  const groups = new Map<string, { name: string; memberIds: string[] }>()
  const visit = (node: ProjectNode): void => {
    if (node.kind === 'item' && node.sharedSheetId) {
      const existing = groups.get(node.sharedSheetId)
      if (existing) existing.memberIds.push(node.id)
      else groups.set(node.sharedSheetId, { name: node.sharedSheetName ?? 'Shared sheet', memberIds: [node.id] })
    }
    node.children.forEach(visit)
  }
  visit(root)
  return Array.from(groups.entries()).map(([id, group]) => ({ id, ...group }))
}

/** Owner = first member in tree order; its snapshot seeds newly added members. */
export function findSharedOwner(root: ProjectNode, sharedSheetId: string): ProjectNode | null {
  return collectSharedMembers(root, sharedSheetId)[0] ?? null
}

/** The group's one print configuration, including projects saved before print areas were shared. */
export function findSharedPrintSource(root: ProjectNode, sharedSheetId: string, members = collectSharedMembers(root, sharedSheetId)): ProjectNode | null {
  return members.find((member) => member.print?.range) ?? members.find((member) => member.print) ?? members[0] ?? null
}

/** True when a stored workbook snapshot holds at least one cell. */
export function workbookHasContent(snapshot: unknown): boolean {
  if (!snapshot || typeof snapshot !== 'object') return false
  const legacyCells = (snapshot as { cells?: Record<string, unknown> }).cells
  if (legacyCells && Object.keys(legacyCells).length) return true
  const sheets = (snapshot as { sheets?: Record<string, { cellData?: Record<string, unknown> }> }).sheets
  if (!sheets || typeof sheets !== 'object') return false
  return Object.values(sheets).some((sheet) => {
    const cells = sheet?.cellData
    return !!cells && Object.keys(cells).length > 0
  })
}

/**
 * Canonical grid source for a member editor: the first member holding
 * content. A member opening with a blank/stale copy adopts this instead of
 * showing (and then saving back) a blank grid over the group's content.
 */
export function findSharedContentSource(root: ProjectNode, sharedSheetId: string, members = collectSharedMembers(root, sharedSheetId)): ProjectNode | null {
  return members.find((member) => member.gridcraft?.workbookRef || member.gridcraft?.xlsxBase64) ??
    members.find((member) => workbookHasContent(member.spreadsheet)) ?? null
}
