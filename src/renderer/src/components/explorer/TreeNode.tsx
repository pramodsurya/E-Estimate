import { useContext, useState, useOptimistic, useTransition } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, FolderOpen, Merge, Pencil, Plus, Ruler, Trash2 } from 'lucide-react'
import { useStore } from '../../store/useStore'
import type { ProjectNode } from '../../types/project'
import { canReorderBetween, isComponentLike } from '../../lib/tree'
import { RenameInput, SharedSheetName } from '../SharedSheetName'
import { SheetSelection } from './SheetSelection'
import { guideWallDetailId } from '../../lib/guideWall'
import { bundDetailId } from '../../lib/bund'
import { canalDetailId } from '../../lib/canal'
import { slrbDetailId } from '../../lib/slrb'
import { NodeIcon, isRenamable, nodeDisplayName } from '../nodeVisual'

// The React Compiler memoizes this component. A React.memo wrapper here
// tripped a compiler invariant ("Expected a node for all identifiers"), so
// memoization is left to the compiler.
function TreeNode({
  node,
  depth,
  canUp = false,
  canDown = false
}: {
  node: ProjectNode
  depth: number
  canUp?: boolean
  canDown?: boolean
}): JSX.Element {
  const selected = useStore((s) => s.selectedId === node.id)
  const renaming = useStore((s) => s.renamingId === node.id)
  const expandedFlag = useStore((s) => s.expanded[node.id])
  const select = useStore((s) => s.select)
  const beginRename = useStore((s) => s.beginRename)
  const cancelRename = useStore((s) => s.cancelRename)
  const renameNode = useStore((s) => s.renameNode)
  const toggleExpand = useStore((s) => s.toggleExpand)
  const moveNodeUp = useStore((s) => s.moveNodeUp)
  const moveNodeDown = useStore((s) => s.moveNodeDown)
  const deleteNode = useStore((s) => s.deleteNode)
  const addComponent = useStore((s) => s.addComponent)
  const openAddItem = useStore((s) => s.openAddItem)
  const openSettings = useStore((s) => s.openSettings)

  // Template components always carry a synthetic "Detailed" row.
  const isTemplate =
    node.templateId === 'guide-wall' ||
    node.templateId === 'bund' ||
    node.templateId === 'canal' || node.templateId === 'slrb'
  const hasChildren = isTemplate || node.children.some((child) => !child.templateGenerated)
  const isOpen = expandedFlag ?? (node.kind === 'title' || isTemplate)
  const renamable = isRenamable(node)
  const displayName = nodeDisplayName(node)
  const selection = useContext(SheetSelection)
  const sheetId = selection?.idFor(node)
  const picked = sheetId && !node.sharedSheetId && selection?.ids.has(sheetId)
  const [, startTransition] = useTransition()
  const [optimisticName, setOptimisticName] = useOptimistic(
    displayName,
    (_current, next: string) => next
  )
  // The pinned Front Page / Introduction and template-generated items are fixed.
  const pinnedPage = Boolean(node.pageTemplate)
  // Only ordinary rows can be reordered; the arrows show on hover like the rest
  // of the row actions and are greyed out when there is no neighbour to swap.
  const reorderable = node.kind !== 'title' && !pinnedPage && !node.templateGenerated

  return (
    <>
      <div
        className={`tree-row ${selected ? 'selected' : ''}${picked ? ' picked-sheet' : ''}`}
        // Lets the tutorial point at "the component" or "the item" without
        // knowing what the user called it — names here are entirely theirs.
        data-tour={`tree-${node.kind}`}
        // A rate code is stable where a name is not, so a tutorial can point at
        // one specific item it asked the reader to add.
        data-tour-code={node.itemCode || undefined}
        // Front Page and Introduction are the two pinned pages every project
        // carries, and the tutorial names them by template rather than by title
        // — the reader is free to rename either.
        data-tour-page={node.pageTemplate || undefined}
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={(event) => {
          if (sheetId && selection && (event.ctrlKey || event.metaKey)) selection.toggle(sheetId, true)
          else {
            if (selection?.ids.size && !selection.busy) selection.clear()
            select(node.id)
          }
        }}
        onDoubleClick={() => renamable && beginRename(node.id)}
      >
        <span
          className="twisty"
          onClick={(e) => {
            e.stopPropagation()
            if (hasChildren) toggleExpand(node.id)
          }}
        >
          {sheetId && !node.sharedSheetId ? <SheetCheckbox id={sheetId} name={displayName} /> :
            hasChildren ? isOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} /> : null}
        </span>
        <span className="node-icon">
          <NodeIcon node={node} />
        </span>
        {renaming ? (
          <RenameInput
            initial={displayName}
            onCommit={(v) => {
              startTransition(async () => {
                setOptimisticName(v)
                renameNode(node.id, v)
              })
            }}
            onCancel={cancelRename}
          />
        ) : (
          <span
            className={`node-label ${!renamable ? 'locked' : ''}`}
            title={node.itemDescription || optimisticName}
          >
            {optimisticName}
          </span>
        )}
        {!renaming && (
          <span className="node-actions">
            {sheetId && <MergeButton id={sheetId} />}
            {reorderable && (
              <>
                <button
                  className="node-iconbtn tree-move"
                  title="Move up"
                  disabled={!canUp}
                  onClick={(e) => {
                    e.stopPropagation()
                    moveNodeUp(node.id)
                  }}
                >
                  <ChevronUp size={14} />
                </button>
                <button
                  className="node-iconbtn tree-move"
                  title="Move down"
                  disabled={!canDown}
                  onClick={(e) => {
                    e.stopPropagation()
                    moveNodeDown(node.id)
                  }}
                >
                  <ChevronDown size={14} />
                </button>
              </>
            )}
            {node.kind === 'title' && (
              <button
                className="node-iconbtn"
                title="Add Component"
                onClick={(e) => {
                  e.stopPropagation()
                  addComponent(node.id)
                }}
              >
                <Plus size={14} />
              </button>
            )}
            {isComponentLike(node) && (
              <button
                className="node-iconbtn"
                title="Add Item"
                onClick={(e) => {
                  e.stopPropagation()
                  openAddItem(node.id)
                }}
              >
                <Plus size={14} />
              </button>
            )}
            <button
              className="node-iconbtn"
              data-tour="tree-settings"
              title="Settings"
              onClick={(e) => {
                e.stopPropagation()
                openSettings(node.id)
              }}
            >
              <Pencil size={13} />
            </button>
            {node.kind === 'item' && (
              <button
                className="node-iconbtn"
                title="Delete this Item usage and remove its DATA when no usages remain"
                onClick={(event) => {
                  event.stopPropagation()
                  if (
                    window.confirm(
                      `Delete ${displayName}? The DATA count will decrease by one.`
                    )
                  ) {
                    deleteNode(node.id)
                  }
                }}
              >
                <Trash2 size={13} />
              </button>
            )}
            {node.kind === 'page' && !pinnedPage && (
              <button
                className="node-iconbtn"
                title="Delete this page"
                onClick={(event) => {
                  event.stopPropagation()
                  if (window.confirm(`Delete the page "${displayName}"?`)) {
                    deleteNode(node.id)
                  }
                }}
              >
                <Trash2 size={13} />
              </button>
            )}
            {isComponentLike(node) && (
              <button
                className="node-iconbtn"
                title={`Delete this ${node.kind === 'component' ? 'component' : 'sub-component'} with everything inside it`}
                onClick={(event) => {
                  event.stopPropagation()
                  if (
                    window.confirm(
                      `Delete ${displayName} and everything inside it (items, pages, sub-components)?`
                    )
                  ) {
                    deleteNode(node.id)
                  }
                }}
              >
                <Trash2 size={13} />
              </button>
            )}
          </span>
        )}
      </div>
      {isOpen && isTemplate && (
        <TemplateDetailRow
          detailId={
            node.templateId === 'slrb' ? slrbDetailId(node.id) : node.templateId === 'bund'
              ? bundDetailId(node.id)
              : node.templateId === 'canal'
                ? canalDetailId(node.id)
                : guideWallDetailId(node.id)
          }
          depth={depth + 1}
        />
      )}
      {isOpen && hasChildren && <TreeChildren childrenOfNode={node.children} depth={depth + 1} />}
    </>
  )
}

export default TreeNode

interface TreeRow { node: ProjectNode; canUp: boolean; canDown: boolean }

function SheetCheckbox({ id, name }: { id: string; name: string }): JSX.Element {
  const selection = useContext(SheetSelection)!
  return <input className="merge-checkbox" type="checkbox" aria-label={`Select ${name} for merge`}
    title="Select for merge" checked={selection.ids.has(id)} disabled={selection.busy}
    onClick={(event) => event.stopPropagation()} onDoubleClick={(event) => event.stopPropagation()}
    onChange={() => selection.toggle(id)} />
}

function MergeButton({ id }: { id: string }): JSX.Element | null {
  const selection = useContext(SheetSelection)!
  if (selection.ids.size > 1 && !selection.ids.has(id)) return null
  return <button type="button" className="node-iconbtn" title="Merge" aria-label="Merge" disabled={selection.busy}
    onClick={(event) => { event.stopPropagation(); selection.merge(id) }}><Merge size={14} /></button>
}

function TreeChildren({ childrenOfNode, depth }: { childrenOfNode: ProjectNode[]; depth: number }): JSX.Element {
  const visible = childrenOfNode.filter((node) => !node.templateGenerated)
  const rows = visible.map((node, index) => ({
    node,
    canUp: index > 0 && canReorderBetween(node, visible[index - 1]),
    canDown: index + 1 < visible.length && canReorderBetween(node, visible[index + 1])
  }))
  const groups = new Map<string, TreeRow[]>()
  for (const row of rows) {
    const id = row.node.kind === 'item' && row.node.sharedSheetId
    if (!id) continue
    const members = groups.get(id)
    if (members) members.push(row)
    else groups.set(id, [row])
  }
  return <>{rows.map((row) => {
    const id = row.node.kind === 'item' && row.node.sharedSheetId
    const members = id ? groups.get(id) : undefined
    if (!members) return <TreeNode key={row.node.id} {...row} depth={depth} />
    return row === members[0] ? <SharedSheetTreeGroup key={`shared:${id}`} members={members} depth={depth} /> : null
  })}</>
}

function SharedSheetTreeGroup({ members, depth }: { members: TreeRow[]; depth: number }): JSX.Element {
  const [open, setOpen] = useState(true)
  const selectedId = useStore((state) => state.selectedId)
  const select = useStore((state) => state.select)
  const selectedMember = members.find((row) => row.node.id === selectedId)?.node
  const name = members[0]?.node.sharedSheetName || 'Shared sheet'
  const selection = useContext(SheetSelection)
  const sheetId = selection?.idFor(members[0]?.node)
  const picked = sheetId && selection?.ids.has(sheetId)
  return (
    <>
      <div
        className={`tree-row shared-sheet-row ${selectedMember ? 'active-group' : ''}${picked ? ' picked-sheet' : ''}`}
        data-tour="tree-shared-sheet"
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={(event) => {
          if (sheetId && selection && (event.ctrlKey || event.metaKey)) selection.toggle(sheetId, true)
          else {
            if (selection?.ids.size && !selection.busy) selection.clear()
            select(selectedMember?.id ?? members[0]!.node.id)
          }
        }}
      >
        <span className="twisty" onClick={(event) => { event.stopPropagation(); setOpen(!open) }}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
        <span className="node-icon shared-folder-icon"><FolderOpen size={15} color="var(--component)" />
          {sheetId && <SheetCheckbox id={sheetId} name={name} />}
        </span>
        <SharedSheetName id={members[0]!.node.sharedSheetId!} name={name} count={members.length} />
        {sheetId && <span className="node-actions"><MergeButton id={sheetId} /></span>}
      </div>
      {open && members.map((row) => <TreeNode key={row.node.id} {...row} depth={depth + 1} />)}
    </>
  )
}

/** Synthetic "Detailed" tree row that opens a template component's dashboard. */
function TemplateDetailRow({
  detailId,
  depth
}: {
  detailId: string
  depth: number
}): JSX.Element {
  const selected = useStore((s) => s.selectedId === detailId)
  const select = useStore((s) => s.select)
  return (
    <div
      className={`tree-row ${selected ? 'selected' : ''}`}
      style={{ paddingLeft: 6 + depth * 12 }}
      onClick={() => select(detailId)}
    >
      <span className="twisty" />
      <span className="node-icon">
        <Ruler size={15} color="var(--component)" />
      </span>
      <span className="node-label">Detailed</span>
    </div>
  )
}
