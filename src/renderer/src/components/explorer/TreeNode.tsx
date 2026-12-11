import { useEffect, useLayoutEffect, useMemo, useRef, useState, useOptimistic, useTransition } from 'react'
import { ChevronDown, ChevronRight, ChevronUp, FolderOpen, Pencil, Plus, Ruler, Trash2 } from 'lucide-react'
import { useStore } from '../../store/useStore'
import type { ProjectNode } from '../../types/project'
import { isComponentLike } from '../../lib/tree'
import {
  buildExplorerRows,
  EXPLORER_ROW_HEIGHT,
  explorerRowWindow,
  type ExplorerNodeRow,
  type ExplorerSharedRow
} from '../../lib/explorerRows'
import { useTutorial } from '../../tutorial/useTutorial'
import { NodeIcon, isRenamable, nodeDisplayName } from '../nodeVisual'

export function ProjectExplorerTree({ root }: { root: ProjectNode }): JSX.Element {
  const expanded = useStore((state) => state.expanded)
  const renamingId = useStore((state) => state.renamingId)
  const inTutorial = useTutorial((state) => state.phase === 'running')
  const [collapsedSharedSheets, setCollapsedSharedSheets] = useState<ReadonlySet<string>>(() => new Set())
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null)
  const [scrollTop, setScrollTop] = useState(0)
  const [viewportHeight, setViewportHeight] = useState(0)
  const viewport = useRef<HTMLDivElement>(null)
  const rows = useMemo(
    () => buildExplorerRows(root, expanded, collapsedSharedSheets),
    [root, expanded, collapsedSharedSheets]
  )
  const indexById = useMemo(() => new Map(rows.map((row, index) => [row.id, index])), [rows])
  // The tutorial can scroll to any row referenced by a lesson's selector.
  const virtualized = rows.length > 200 && !inTutorial
  const { start, end } = virtualized
    ? explorerRowWindow(rows.length, scrollTop, viewportHeight)
    : { start: 0, end: rows.length }

  useLayoutEffect(() => {
    const panel = viewport.current
    if (!panel) return
    const measure = (): void => setViewportHeight(panel.clientHeight)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(panel)
    return () => observer.disconnect()
  }, [])

  const renderedIndices = new Set<number>()
  for (let index = start; index < end; index += 1) renderedIndices.add(index)
  if (virtualized) {
    // A focused button or rename input keeps its DOM node when scrolled away.
    for (const id of [focusedRowId, renamingId]) {
      const index = id === null ? undefined : indexById.get(id)
      if (index !== undefined) renderedIndices.add(index)
    }
  }

  return (
    <div
      ref={viewport}
      className="panel-body project-explorer-viewport"
      tabIndex={virtualized ? 0 : undefined}
      role="region"
      aria-label="Project Explorer"
      onScroll={(event) => setScrollTop(event.currentTarget.scrollTop)}
    >
      <div className="tree explorer-tree">
        <div
          className="project-explorer-rows"
          style={virtualized ? { height: rows.length * EXPLORER_ROW_HEIGHT } : undefined}
        >
          {[...renderedIndices].sort((a, b) => a - b).map((index) => {
            const row = rows[index]
            return (
              <div
                key={row.id}
                className={virtualized ? 'project-explorer-virtual-row' : undefined}
                style={virtualized ? { top: index * EXPLORER_ROW_HEIGHT } : undefined}
                onFocus={() => setFocusedRowId(row.id)}
                onBlur={(event) => {
                  if (!event.currentTarget.contains(event.relatedTarget)) {
                    setFocusedRowId((id) => id === row.id ? null : id)
                  }
                }}
              >
                {row.kind === 'node' ? (
                  <TreeNode row={row} />
                ) : row.kind === 'detail' ? (
                  <TemplateDetailRow detailId={row.id} depth={row.depth} />
                ) : (
                  <SharedSheetTreeGroup
                    row={row}
                    onToggle={() => setCollapsedSharedSheets((current) => {
                      const next = new Set(current)
                      if (row.open) next.add(row.id)
                      else next.delete(row.id)
                      return next
                    })}
                  />
                )}
              </div>
            )
          })}
        </div>
      </div>
    </div>
  )
}

// The React Compiler memoizes this component. A React.memo wrapper here
// tripped a compiler invariant ("Expected a node for all identifiers"), so
// memoization is left to the compiler.
function TreeNode({ row }: { row: ExplorerNodeRow }): JSX.Element {
  const { node, depth, hasChildren, open, canUp, canDown } = row
  const selected = useStore((s) => s.selectedId === node.id)
  const renaming = useStore((s) => s.renamingId === node.id)
  const select = useStore((s) => s.select)
  const beginRename = useStore((s) => s.beginRename)
  const cancelRename = useStore((s) => s.cancelRename)
  const renameNode = useStore((s) => s.renameNode)
  const setExpanded = useStore((s) => s.setExpanded)
  const moveNodeUp = useStore((s) => s.moveNodeUp)
  const moveNodeDown = useStore((s) => s.moveNodeDown)
  const deleteNode = useStore((s) => s.deleteNode)
  const addComponent = useStore((s) => s.addComponent)
  const openAddItem = useStore((s) => s.openAddItem)
  const openSettings = useStore((s) => s.openSettings)

  const renamable = isRenamable(node)
  const displayName = nodeDisplayName(node)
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
        className={`tree-row ${selected ? 'selected' : ''}`}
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
        onClick={() => select(node.id)}
        onDoubleClick={() => renamable && beginRename(node.id)}
      >
        <span
          className="twisty"
          onClick={(e) => {
            e.stopPropagation()
            if (hasChildren) setExpanded(node.id, !open)
          }}
        >
          {hasChildren ? open ? <ChevronDown size={14} /> : <ChevronRight size={14} /> : null}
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
    </>
  )
}

function SharedSheetTreeGroup({ row, onToggle }: { row: ExplorerSharedRow; onToggle: () => void }): JSX.Element {
  const { members, depth, open } = row
  const selectedId = useStore((state) => state.selectedId)
  const select = useStore((state) => state.select)
  const selectedMember = members.find((member) => member.id === selectedId)
  const name = members[0]?.sharedSheetName || 'Shared sheet'
  return (
    <>
      <div
        className={`tree-row shared-sheet-row ${selectedMember ? 'active-group' : ''}`}
        data-tour="tree-shared-sheet"
        style={{ paddingLeft: 6 + depth * 12 }}
        onClick={() => select(selectedMember?.id ?? members[0]!.id)}
      >
        <span className="twisty" onClick={(event) => { event.stopPropagation(); onToggle() }}>
          {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </span>
        <span className="node-icon"><FolderOpen size={15} color="var(--component)" /></span>
        <span className="node-label" title={`${members.length} items use one spreadsheet`}>{name} ({members.length})</span>
      </div>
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

function RenameInput({
  initial,
  onCommit,
  onCancel
}: {
  initial: string
  onCommit: (v: string) => void
  onCancel: () => void
}): JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  const [value, setValue] = useState(initial)

  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])

  const commit = (): void => {
    if (done.current) return
    done.current = true
    onCommit(value)
  }

  return (
    <input
      ref={ref}
      className="rename-input"
      value={value}
      onClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
        else if (e.key === 'Escape') {
          done.current = true
          onCancel()
        }
      }}
      onBlur={commit}
    />
  )
}
