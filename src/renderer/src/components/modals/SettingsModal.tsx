import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import Modal from './Modal'
import { useStore } from '../../store/useStore'
import { findNode } from '../../lib/tree'
import { SETTINGS_DEFAULTS as DEFAULTS, resolveNodeSettings } from '../../lib/nodeSettings'
import { isRenamable, kindLabel } from '../nodeVisual'
import { DEFAULT_GRIDCRAFT_PAGE_SIZE, GRIDCRAFT_PAGE_SIZES, isGridCraftPageSize } from '../../lib/gridcraft/paper'
import type { ItemEditorType, NodeSettings, Orientation, PaperSize } from '../../types/project'

export default function SettingsModal(): JSX.Element {
  const nodeId = useStore((s) => s.settings.nodeId)
  const project = useStore((s) => s.project)
  const close = useStore((s) => s.closeSettings)
  const renameNode = useStore((s) => s.renameNode)
  const updateNodeSettings = useStore((s) => s.updateNodeSettings)
  const setItemEditorType = useStore((s) => s.setItemEditorType)
  const setNodePrint = useStore((s) => s.setNodePrint)
  const deleteNode = useStore((s) => s.deleteNode)

  const node = project && nodeId ? findNode(project.root, nodeId) : null

  const [name, setName] = useState(node?.itemCode || node?.name || '')
  const [itemEditorType, setEditorType] = useState<ItemEditorType>(
    node?.itemEditorType ?? 'spreadsheet'
  )
  const [confirmDelete, setConfirmDelete] = useState(false)
  const inherited = project && node ? resolveNodeSettings(project.root, node.id) : DEFAULTS
  const [itemPageSize, setItemPageSize] = useState<PaperSize>(
    node?.print?.pageSize ?? node?.gridcraft?.layout?.pageSize ?? inherited.pageSize
  )
  const [itemOrientation, setItemOrientation] = useState<Orientation>(
    node?.print?.orientation ?? node?.gridcraft?.layout?.orientation ?? inherited.orientation
  )
  const [cfg, setCfg] = useState<Required<NodeSettings>>({
    ...DEFAULTS,
    ...(node?.settings ?? {}),
    margins: { ...DEFAULTS.margins, ...(node?.settings?.margins ?? {}) }
  })

  if (!node) {
    return (
      <Modal title="Settings" onClose={close}>
        <div className="list-empty">No node selected.</div>
      </Modal>
    )
  }

  const renamable = isRenamable(node)
  const isItem = node.kind === 'item'
  const isTitle = node.kind === 'title'
  const pageSize = itemEditorType === 'spreadsheet' && !isGridCraftPageSize(itemPageSize)
    ? DEFAULT_GRIDCRAFT_PAGE_SIZE : itemPageSize
  const save = (): void => {
    if (renamable && name.trim() && name.trim() !== node.name) renameNode(node.id, name.trim())
    if (isItem) {
      if (itemEditorType !== (node.itemEditorType ?? 'spreadsheet')) {
        setItemEditorType(node.id, itemEditorType)
      }
      if (pageSize !== node.print?.pageSize || itemOrientation !== node.print?.orientation) {
        setNodePrint(node.id, { ...node.print, pageSize, orientation: itemOrientation })
      }
    } else {
      updateNodeSettings(node.id, cfg)
    }
    close()
  }

  const footer = (
    <>
      <div className="settings-footer-left">
        <span style={{ color: 'var(--text-faint)', fontSize: 12 }}>{kindLabel(node)} settings</span>
        {isItem && (
          <button
            type="button"
            className={`btn ghost settings-delete ${confirmDelete ? 'confirm' : ''}`}
            onClick={() => {
              if (!confirmDelete) {
                setConfirmDelete(true)
                return
              }
              deleteNode(node.id)
            }}
          >
            <Trash2 size={14} /> {confirmDelete ? 'Confirm Delete Item' : 'Delete Item'}
          </button>
        )}
      </div>
      <div style={{ display: 'flex', gap: 10 }}>
        <button className="btn ghost" onClick={close}>
          Cancel
        </button>
        <button className="btn" data-tour="settings-save" onClick={save}>
          Save
        </button>
      </div>
    </>
  )

  return (
    <Modal title={`${kindLabel(node)} Settings`} onClose={close} footer={footer}>
      <div className="field">
        <label className="field-label">Name</label>
        <input
          className="text-input"
          value={name}
          disabled={!renamable}
          onChange={(e) => setName(e.target.value)}
        />
        {!renamable && (
          <div className="scm-disabled-hint">
            {isItem
              ? 'SOR/SSR item names are locked. Only “Others” items can be renamed.'
              : 'This name cannot be changed.'}
          </div>
        )}
      </div>

      {isItem ? (
        <>
          {node.itemDescription && (
            <div className="field">
              <label className="field-label">Description</label>
              <div className="settings-readonly">{node.itemDescription}</div>
            </div>
          )}
          <div className="field">
            <label className="field-label">Editor Type</label>
            <select
              data-tour="settings-editor-type"
              className="select-input"
              value={itemEditorType}
              disabled={Boolean(node.sharedSheetId)}
              onChange={(event) => setEditorType(event.target.value as ItemEditorType)}
            >
              <option value="spreadsheet">Spreadsheet (GridCraft)</option>
              <option value="document">Document (Univer Docs)</option>
            </select>
          </div>

          <div className="field">
            <div className="field-label">Page Layout</div>
            <div className="field-row">
              <label className="field">
                <span className="field-label">Paper Size</span>
                <select className="select-input" value={pageSize} onChange={(event) => setItemPageSize(event.target.value as PaperSize)}>
                  {(itemEditorType === 'spreadsheet' ? GRIDCRAFT_PAGE_SIZES : [...GRIDCRAFT_PAGE_SIZES, 'A2']).map((paper) => (
                    <option key={paper} value={paper}>{paper}</option>
                  ))}
                </select>
              </label>
              <label className="field">
                <span className="field-label">Orientation</span>
                <select
                  data-tour="settings-orientation"
                  className="select-input"
                  value={itemOrientation}
                  onChange={(event) => setItemOrientation(event.target.value as Orientation)}
                >
                  <option value="portrait">Portrait</option>
                  <option value="landscape">Landscape</option>
                </select>
              </label>
            </div>
          </div>
        </>
      ) : (
        <>
          {!isTitle && (
            <div className="settings-note">
              Page settings inherit from the Title by default. Changing them here overrides the
              inherited values for this {kindLabel(node).toLowerCase()}.
            </div>
          )}

          <div className="field-row">
            <div className="field">
              <label className="field-label">Page Size</label>
              <select
                className="select-input"
                value={cfg.pageSize}
                onChange={(e) =>
                  setCfg((c) => ({
                    ...c,
                    pageSize: e.target.value as Required<NodeSettings>['pageSize']
                  }))
                }
              >
                {(['A4', 'A3', 'A2', 'Letter', 'Legal'] as const).map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label className="field-label">Default Orientation</label>
              <select
                data-tour="settings-orientation"
                className="select-input"
                value={cfg.orientation}
                onChange={(e) =>
                  setCfg((c) => ({
                    ...c,
                    orientation: e.target.value as Required<NodeSettings>['orientation']
                  }))
                }
              >
                <option value="portrait">Portrait</option>
                <option value="landscape">Landscape</option>
              </select>
            </div>
          </div>

          <div className="field">
            <label className="field-label">Margins (mm)</label>
            <div className="field-row">
              {(['top', 'right', 'bottom', 'left'] as const).map((side) => (
                <div className="field" key={side}>
                  <input
                    className="text-input"
                    type="number"
                    aria-label={`${side} margin`}
                    placeholder={side}
                    value={cfg.margins[side]}
                    onChange={(e) =>
                      setCfg((c) => ({
                        ...c,
                        margins: { ...c.margins, [side]: Number(e.target.value) }
                      }))
                    }
                  />
                  <div style={{ fontSize: 10.5, color: 'var(--text-faint)', marginTop: 2 }}>
                    {side}
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div className="field">
            <label className="field-label">Report font size ({cfg.reportFontPercent}%)</label>
            <input
              type="range"
              min={70}
              max={160}
              step={5}
              value={cfg.reportFontPercent}
              onChange={(e) =>
                setCfg((c) => ({ ...c, reportFontPercent: Number(e.target.value) }))
              }
              style={{ width: '100%' }}
            />
            <div className="settings-note">
              Scales the dashboard tables and the printed report for this{' '}
              {kindLabel(node).toLowerCase()}.
            </div>
          </div>

          <div className="field-row">
            <div className="field">
              <label className="field-label">Default Print Area</label>
              <select
                className="select-input"
                value={cfg.printArea}
                onChange={(e) =>
                  setCfg((c) => ({
                    ...c,
                    printArea: e.target.value as Required<NodeSettings>['printArea']
                  }))
                }
              >
                <option value="constrain-columns">Constrain by columns (rows grow)</option>
                <option value="free">Free</option>
              </select>
            </div>
            <div className="field">
              <label className="field-label">Borders</label>
              <button
                className={`flag-chip ${cfg.borders ? 'selected' : ''}`}
                style={{ width: '100%' }}
                onClick={() => setCfg((c) => ({ ...c, borders: !c.borders }))}
              >
                <span className="flag-check">{cfg.borders ? '✓' : ''}</span>
                {cfg.borders ? 'Borders on' : 'Borders off'}
              </button>
            </div>
          </div>
        </>
      )}
    </Modal>
  )
}
