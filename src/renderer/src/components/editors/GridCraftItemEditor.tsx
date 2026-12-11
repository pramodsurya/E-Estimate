import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, Check, Download, FileSpreadsheet, Pin, Printer, Save, Settings2, X } from 'lucide-react'
import { useStore } from '../../store/useStore'
import type { GridCraftDocument, ProjectNode } from '../../types/project'
import { cellToA1 } from '../../lib/finalNumber'
import { registerGridCraftEditor } from '../../lib/gridcraft/editorSession'
import {
  DEFAULT_GRIDCRAFT_PAGE_SIZE,
  GRIDCRAFT_MARGIN_PRESETS,
  GRIDCRAFT_PAGE_SIZES,
  GRIDCRAFT_SHEET_NAME_MARKER,
  gridCraftAbsoluteReference,
  gridCraftFinalName,
  gridCraftHasName,
  gridCraftNamedRange,
  gridCraftPageSetup,
  GRIDCRAFT_FINAL_NAME,
  PREVIOUS_HEADER_NAME,
  isPreparedMeasurement,
  gridCraftSavedCell,
  planGridCraftLayout,
  prepareGridCraftWorkbook,
  readGridCraftCell,
  readGridCraftQuantity,
  readGridCraftRange,
  sameGridCraftMargins,
  type GridCraftCell,
  type GridCraftInspection,
  type GridCraftLayout,
  type GridCraftMemberFinal,
  type GridCraftPageSize
} from '../../lib/gridcraft/layout'
import { storeWorkbook, workbookBytes, workbookSource, type GridCraftWorkbookSource } from '../../lib/gridcraft/native'
import { isGridCraftPageSize } from '../../lib/gridcraft/paper'
import { resolveMeasurementSource } from '../../lib/gridcraft/scope'
import { findParent, newId, projectTreeIndex } from '../../lib/tree'
import { nodeDisplayName } from '../nodeVisual'
import { SharedSheetName } from '../SharedSheetName'
import PdfPageStack from '../print/PdfPageStack'
import './GridCraftItemEditor.css'

interface GridCraftBrowserApi {
  request(method: string, params?: Record<string, unknown>): Promise<unknown>
  execute(command: string, params?: Record<string, unknown>): Promise<unknown>
}

interface EditorPreferences {
  ribbon: boolean
  formulaBar: boolean
  sheetTabs: boolean
  headings: boolean
}

interface SaveOptions {
  automatic?: boolean
  fixFinal?: boolean
  clearFinal?: boolean
  setPrintArea?: boolean
  printRange?: string | null
  pageSize?: GridCraftPageSize
  orientation?: GridCraftLayout['orientation']
  margins?: GridCraftLayout['margins']
  repeatFirstRow?: boolean
}

interface EditorSession {
  save: (options?: SaveOptions) => Promise<GridCraftDocument>
  setPreferences: (prefs: EditorPreferences) => Promise<void>
}

interface ItemPdf {
  base64: string
  filename: string
}

const PREFS_KEY = 'ee-gridcraft-visibility'
const DEFAULT_PREFS: EditorPreferences = { ribbon: true, formulaBar: true, sheetTabs: false, headings: true }
const FRAME_URL = `${import.meta.env.BASE_URL}gridcraft/index.html?host=parent&chrome=notitlebar&editor=measurements`
type ReadCells = { values?: unknown[][] }

function readPreferences(): EditorPreferences {
  try {
    return { ...DEFAULT_PREFS, ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? '{}') }
  } catch {
    return DEFAULT_PREFS
  }
}

function response<T>(reply: unknown): T {
  if (reply && typeof reply === 'object' && 'ok' in reply) {
    if (reply.ok === false) throw new Error('error' in reply ? String(reply.error) : 'GridCraft could not complete the edit.')
    if ('result' in reply) return reply.result as T
  }
  return reply as T
}

interface LiveWorkbook {
  frame: HTMLIFrameElement
  owner: string
  source?: string
  document: number
  revision?: number
}

interface MeasurementFrame extends Window {
  gridcraft?: GridCraftBrowserApi
  gridcraftWorkbook?: { stage(bytes: Uint8Array): void; take(): Uint8Array<ArrayBuffer> }
}

interface MeasurementState { editing: boolean; dirty: boolean; revision: number }

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function currentMeasurementItem(itemId: string) {
  const { project } = useStore.getState()
  const item = project && projectTreeIndex(project.root).byId.get(itemId)
  if (!project || !item) throw new Error('The measurement item was closed.')
  return { item: resolveMeasurementSource(project.root, item), project }
}

function exportName(item: ProjectNode): string {
  return (item.itemCode || item.name).replace(/[<>:"/\\|?*]/g, '-').slice(0, 80)
}

export default function GridCraftItemEditor({ node, active = true }: { node: ProjectNode; active?: boolean }): JSX.Element {
  const frame = useRef<HTMLIFrameElement>(null)
  const live = useRef<LiveWorkbook | null>(null)
  const operations = useRef<Promise<unknown>>(Promise.resolve())
  const session = useRef<EditorSession | null>(null)
  const [phase, setPhase] = useState<'loading' | symbol | 'failed'>('loading')
  const [attempt, setAttempt] = useState(0)
  const [sourceChange, setSourceChange] = useState(0)
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const justSaved = notice === 'Measurement workbook saved.'
  useEffect(() => {
    if (!justSaved) return
    const timer = window.setTimeout(() => setNotice(''), 2500)
    return () => window.clearTimeout(timer)
  }, [justSaved])
  const [preferences, setPreferences] = useState(readPreferences)
  const [previewOpen, setPreviewOpen] = useState(false)
  const [preview, setPreview] = useState<ItemPdf | null>(null)
  const [zoom, setZoom] = useState(100)
  const itemId = node.id
  const sharedSheetId = node.sharedSheetId
  const root = useStore((state) => state.project?.root)
  const members = root && sharedSheetId ? projectTreeIndex(root).shared.get(sharedSheetId) ?? [] : []
  const multiItemSheet = members.length > 1
  const sessionVersion = useMemo(() => Symbol(itemId), [itemId, sharedSheetId, multiItemSheet, attempt, active, sourceChange])
  const [displayedSession, setDisplayedSession] = useState(sessionVersion)
  if (displayedSession !== sessionVersion) {
    setDisplayedSession(sessionVersion)
    setPhase('loading')
    setNotice('')
    setPreviewOpen(false)
    setPreview(null)
    setBusy(false)
    setZoom(100)
  }

  useEffect(() => {
    if (!active) return
    let alive = true
    let loaded = false
    let started = false
    let needsSave = false
    let timer: number | undefined
    let insetGeneration = 0
    let installedInsetKey = ''
    let printInsetRequested = false
    let current: GridCraftDocument | undefined
    let documentId: number
    let migratedFinal: GridCraftCell | null | undefined
    const frameElement = frame.current!
    const frameWindow = () => frameElement.contentWindow as MeasurementFrame
    const report = (error: unknown): void => { if (alive) setNotice(message(error)) }
    const desktopItem = () => currentMeasurementItem(itemId)
    const browser = (): GridCraftBrowserApi => {
      const api = frameWindow()?.gridcraft
      if (!api) throw new Error('GridCraft is still opening.')
      return api
    }
    function serialize<T>(operation: () => Promise<T>): Promise<T> {
      const result = operations.current.then(operation)
      operations.current = result.catch(() => undefined)
      return result
    }
    const request = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> =>
      response<T>(await browser().request(method, params))
    const execute = async (command: string, params?: Record<string, unknown>): Promise<void> => {
      response(await browser().execute(command, params))
    }

    const setPreferences = async (prefs: EditorPreferences): Promise<void> => {
      await Promise.all([
        request('ui.set', { ribbonCollapsed: !prefs.ribbon, formulaBar: prefs.formulaBar }),
        execute('view.showSheetTabs', { on: prefs.sheetTabs }),
        execute('view.headings', { on: prefs.headings })
      ])
    }
    const measureFirstPageInset = async (layout: GridCraftLayout) => {
      const { item, project } = desktopItem()
      if (multiItemSheet) return { key: 'shared', sheet: layout.sheet, heightPt: 0 }
      const [{ compileGridCraftMasterPage, gridCraftItemHeading }, { resolveItemSheetDocumentSettings }] = await Promise.all([
        import('../../lib/gridcraft/masterPage'), import('../../lib/typist-output/itemTypst')
      ])
      const key = JSON.stringify([gridCraftItemHeading(project, item), resolveItemSheetDocumentSettings(project, item),
        layout.sheet, layout.pageSize, layout.orientation, layout.margins])
      if (key === installedInsetKey) return null
      const height = (await compileGridCraftMasterPage(project, item, layout)).height
      return { key, sheet: layout.sheet, heightPt: height }
    }
    const applyFirstPageInset = async (inset: Awaited<ReturnType<typeof measureFirstPageInset>>): Promise<void> => {
      if (!inset || !alive) return
      const { key, sheet, heightPt } = inset
      await request('ui.firstPageInset', { sheet, heightPt })
      installedInsetKey = key
    }

    const schedule = (): void => {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => { void enqueue({ automatic: true }).catch(report) }, 650)
    }

    function requestPrintInset(layout: GridCraftLayout): void {
      const generation = ++insetGeneration
      void measureFirstPageInset(layout).then((inset) => {
        if (inset && alive && generation === insetGeneration) return serialize(async () => {
          if (alive && generation === insetGeneration) await applyFirstPageInset(inset)
        })
      }).catch(report)
    }

    const save = async (options: SaveOptions): Promise<GridCraftDocument> => {
      if (!current?.layout || !alive) throw new Error('The measurement item was closed.')
      const state = await request<MeasurementState>('measurement.state', { document: documentId, commit: !options.automatic })
      if (state.editing && options.automatic) {
        schedule()
        return current
      }
      const { item, project } = desktopItem()
      const changesLayout = options.fixFinal || options.clearFinal || options.setPrintArea || options.printRange !== undefined ||
        options.pageSize || options.orientation || options.margins || options.repeatFirstRow !== undefined
      if (!changesLayout && !needsSave && isPreparedMeasurement(item, current) &&
          state.revision === live.current?.revision) return current
      const inspection = await request<GridCraftInspection>('document.inspect')
      if (!gridCraftHasName(inspection, GRIDCRAFT_SHEET_NAME_MARKER)) throw new Error('Reopen this item to return to its measurement workbook.')
      const sheet = gridCraftNamedRange(inspection, GRIDCRAFT_SHEET_NAME_MARKER)?.sheet ?? current.layout.sheet
      if (inspection.sheets[inspection.activeSheet]?.name !== sheet &&
        (options.fixFinal || options.setPrintArea)) {
        throw new Error('Select a cell in the measurement sheet first.')
      }
      const finalName = gridCraftFinalName(item)
      const hasFinalName = gridCraftHasName(inspection, finalName)
      let finalCell: GridCraftCell | null = gridCraftSavedCell(inspection, sheet, migratedFinal === undefined ? item.finalCell : migratedFinal ?? undefined, finalName) ?? null
      if (options.clearFinal) finalCell = null
      if (options.fixFinal) {
        finalCell = readGridCraftCell(inspection.activeCell)
        if (!finalCell) throw new Error('Select the quantity cell in the measurement sheet.')
      }

      let printRange = options.printRange
      if (options.setPrintArea) {
        if (!readGridCraftRange(inspection.selection)) throw new Error('Select one rectangular range of cells to print.')
        printRange = inspection.selection
      }

      const requestedPaper = item.print?.pageSize
      const pageSize = options.pageSize ??
        (isGridCraftPageSize(requestedPaper) && requestedPaper !== current.layout.pageSize ? requestedPaper : undefined)
      const orientation = options.orientation ??
        (item.print?.orientation !== current.layout.orientation ? item.print?.orientation : undefined)
      const { margins, repeatFirstRow } = options
      const { layout, steps } = planGridCraftLayout({ ...item, finalCell: finalCell ?? undefined }, inspection, current.layout, {
        printRange, pageSize, orientation, margins, repeatFirstRow, nativePrintArea: multiItemSheet
      })
      // Validate that the description fits before applying new page geometry.
      const changesPageGeometry = layout.pageSize !== current.layout.pageSize || layout.orientation !== current.layout.orientation ||
        !sameGridCraftMargins(layout.margins, current.layout.margins)
      const inset = changesPageGeometry ? await measureFirstPageInset(layout) : null
      if (!alive) throw new Error('The measurement item was closed.')
      needsSave = true
      for (const step of steps) await execute(step.command, step.params)
      if (finalCell && (options.fixFinal || !hasFinalName)) {
        const reference = cellToA1(finalCell.row, finalCell.column)
        if (options.fixFinal) {
          const quantity = await request<ReadCells>('sheet.read', { range: reference, sheet })
          if (readGridCraftQuantity(quantity.values?.[0]?.[0]) === null) {
            throw new Error('The selected cell must contain a number or a formula that returns a number.')
          }
        }
        await execute('formulas.defineName', { name: finalName, scope: 'Workbook', refersTo: gridCraftAbsoluteReference(sheet, reference) })
      } else if (!finalCell && hasFinalName) {
        await execute('formulas.deleteName', { name: finalName, scope: 'Workbook' })
      }
      const shared = item.sharedSheetId ? projectTreeIndex(project.root).shared.get(item.sharedSheetId) ?? [] : []
      const otherFinals: Record<string, GridCraftMemberFinal> = {}
      for (const member of shared) {
        if (member.id === itemId) continue
        const name = gridCraftFinalName(member)
        const cell = gridCraftSavedCell(inspection, sheet, member.finalCell, name)
        otherFinals[member.id] = { cell, value: null }
        if (cell && !gridCraftHasName(inspection, name)) {
          await execute('formulas.defineName', {
            name, scope: 'Workbook', refersTo: gridCraftAbsoluteReference(sheet, cellToA1(cell.row, cell.column))
          })
        }
      }
      const activeFinal: GridCraftMemberFinal = { cell: finalCell ?? undefined, value: null }
      const finals = [activeFinal, ...Object.values(otherFinals)].filter((final) => final.cell)
      const snapshot = await request<{ values: unknown[]; revision: number }>('measurement.snapshot', {
        document: documentId, sheet, cells: finals.map(({ cell }) => cellToA1(cell!.row, cell!.column))
      })
      let bytes = frameWindow().gridcraftWorkbook!.take()
      const richDescriptions = current.richDescriptions
      if (richDescriptions) {
        const { writeExcelRichText } = await import('../../lib/gridcraft/excelRichText')
        bytes = await writeExcelRichText(bytes, [{
          name: sheet, cells: [], sources: [{ workbook: workbookSource(current), sheet: current.layout.sheet }]
        }])
      }
      const stored = await storeWorkbook(bytes)
      finals.forEach((final, i) => { final.value = readGridCraftQuantity(snapshot.values[i]) })
      const saved: GridCraftDocument = {
        ...stored, layout, finalValue: activeFinal.value, measurementVersion: 1, quantityName: finalName,
        ...(richDescriptions && { richDescriptions })
      }
      if (alive) {
        current = saved
        if (live.current?.document === documentId) {
          live.current.source = stored.workbookRef ?? stored.xlsxBase64
          live.current.revision = snapshot.revision
        }
        useStore.getState().setGridCraftWorkbook(itemId, saved, finalCell, otherFinals)
        needsSave = false
        migratedFinal = undefined
        if (changesPageGeometry) {
          ++insetGeneration
          await applyFirstPageInset(inset)
        }
        if (options.setPrintArea) await execute(multiItemSheet ? 'view.pageLayout' : 'view.pageBreakPreview', { sheet })
      }
      return saved
    }

    function enqueue(options: SaveOptions = {}): Promise<GridCraftDocument> {
      return serialize(() => save(options))
    }

    async function open(): Promise<void> {
      if (!alive) return
      const { project, item } = desktopItem()
      const owner = JSON.stringify([project.id, item.sharedSheetId ? 'shared' : 'item', item.sharedSheetId || itemId])
      const doc = item.gridcraft
      const source = doc?.workbookRef ?? doc?.xlsxBase64
      const previous = live.current
      const normalized = isPreparedMeasurement(item, doc)
      const reuse = previous && previous.frame === frameElement && previous.owner === owner && previous.source === source
      const openBinary = async (workbook?: GridCraftWorkbookSource): Promise<number> => {
        if (workbook) {
          const bytes = await workbookBytes(workbook)
          if (!alive) throw new Error('The measurement item was closed.')
          // Match the upstream embedded editor's per-workbook limit before copying to WASM.
          if (bytes.byteLength > 512 * 1024 * 1024) throw new Error('This workbook exceeds the GridCraft editor’s 512 MiB limit.')
          frameWindow().gridcraftWorkbook!.stage(bytes)
        }
        return (await request<{ document: number }>('measurement.open', { blank: !workbook })).document
      }
      let importedSheet: string | undefined
      if (reuse) {
        documentId = previous.document
        await request('measurement.state', { document: documentId })
      } else {
        let input = doc ? workbookSource(doc) : undefined
        if (!input && item.spreadsheet) {
          const imported = await (await import('../../lib/gridcraft/importMeasurements')).importMeasurements(item)
          input = imported.workbook
          importedSheet = imported.sheet
        }
        if (!alive) return
        documentId = await openBinary(input)
        live.current = { frame: frameElement, owner, source, document: documentId }
      }
      if (!alive) return
      current = doc
      if (!normalized) {
        const inspection = await request<GridCraftInspection>('document.inspect')
        if (gridCraftHasName(inspection, PREVIOUS_HEADER_NAME)) {
          const migrated = await prepareGridCraftWorkbook(item)
          documentId = await openBinary(migrated.workbook)
          live.current = { frame: frameElement, owner, source, document: documentId }
          migratedFinal = migrated.finalCell ?? null
          current = { layout: migrated.layout, finalValue: migrated.finalValue }
        } else {
          const plan = planGridCraftLayout(item, inspection, doc?.layout, { sheet: importedSheet, nativePrintArea: multiItemSheet })
          for (const step of plan.steps) await execute(step.command, step.params)
          if (!plan.steps.some((step) => step.command === 'pageLayout.pageSetup')) {
            await execute('pageLayout.pageSetup', gridCraftPageSetup(plan.layout))
          }
          if (item.sharedSheetId && gridCraftHasName(inspection, GRIDCRAFT_FINAL_NAME)) {
            await execute('formulas.deleteName', { name: GRIDCRAFT_FINAL_NAME, scope: 'Workbook' })
          }
          current = { ...doc, layout: plan.layout, finalValue: doc?.finalValue ?? null }
        }
        needsSave = true
      }
      if (!alive || !current?.layout) return
      const sheet = current.layout.sheet
      const nativePrintArea = multiItemSheet && !current.layout.printRange ? true : undefined
      if (current.layout.nativePrintArea !== nativePrintArea) {
        await execute('pageLayout.pageSetup', { sheet, printArea: nativePrintArea ? null : current.layout.range })
        current = { ...current, layout: { ...current.layout, nativePrintArea } }
      }
      const [{ changed }] = await Promise.all([
        request<{ changed: boolean }>('measurement.pageLayout', { enabled: multiItemSheet }),
        execute('sheet.activate', { sheet }), setPreferences(readPreferences())
      ])
      if (!reuse || changed) {
        if (reuse && multiItemSheet) await request('ui.firstPageInset', { sheet, heightPt: 0 })
        await execute(multiItemSheet ? 'view.pageLayout' : 'view.normal', { sheet })
      }
      if (!alive) return
      if (!needsSave && !reuse) {
        const state = await request<MeasurementState>('measurement.state', { document: documentId, baseline: true })
        if (live.current) live.current.revision = state.revision
      }
      if (!alive) return
      loaded = true
      session.current = { save: enqueue, setPreferences: (prefs) => serialize(() => setPreferences(prefs)) }
      window.clearTimeout(openTimeout)
      setPhase(sessionVersion)
      if (needsSave) schedule()
    }

    function start(): void {
      if (started) return
      started = true
      void serialize(open).catch((error) => {
        report(error)
        if (alive) setPhase('failed')
      })
    }

    function receive(event: MessageEvent): void {
      if (!alive || event.source !== frameElement.contentWindow || event.origin !== window.location.origin) return
      const data = event.data
      if (data?.type === 'gridcraft:ready') start()
      else if (data?.type === 'gridcraft:pageBreakPreview' && loaded && data.document === documentId && current?.layout) {
        printInsetRequested = true
        requestPrintInset(current.layout)
      }
      else if (data?.type === 'gridcraft:dirty' && data.dirty && loaded) schedule()
      else if (data?.type === 'gridcraft:save' && data.export === false && loaded) {
        needsSave = true
        schedule()
      } else if (data?.type === 'gridcraft:failed') {
        report(data.error ?? 'The GridCraft editor failed to start.')
        setPhase('failed')
      }
    }

    let flushing: Promise<void> | undefined
    // Undo and project replacement can restore a different snapshot of the same item.
    const unwatch = useStore.subscribe((next, previous) => {
      if (!loaded || next.project === previous.project || next.selectedId !== itemId || !next.project) return
      const node = projectTreeIndex(next.project.root).byId.get(itemId)
      if (!node) return
      const doc = resolveMeasurementSource(next.project.root, node).gridcraft
      if ((doc?.workbookRef ?? doc?.xlsxBase64) !== live.current?.source) {
        alive = false
        loaded = false
        frameElement.inert = true
        setSourceChange((change) => change + 1)
      } else if (printInsetRequested && current?.layout) {
        requestPrintInset(current.layout)
      }
    })
    const unregister = registerGridCraftEditor(async () => {
      if (!loaded) return
      if (!flushing) {
        const wasInert = frameElement.inert
        frameElement.inert = true
        flushing = enqueue().then(() => undefined).catch((error) => {
          report(error)
          throw error
        }).finally(() => {
          if (alive) frameElement.inert = wasInert
          flushing = undefined
        })
      }
      await flushing
    })
    window.addEventListener('message', receive)
    const openTimeout = window.setTimeout(() => {
      if (!loaded) {
        report('GridCraft did not start. Reload the measurement editor to try again.')
        setPhase('failed')
      }
    }, 30000)
    if (frameWindow()?.gridcraft && frameWindow().gridcraftWorkbook) start()
    return () => {
      alive = false
      session.current = null
      unregister()
      unwatch()
      window.removeEventListener('message', receive)
      window.clearTimeout(timer)
      window.clearTimeout(openTimeout)
    }
  }, [itemId, sharedSheetId, multiItemSheet, active, sessionVersion])

  const savedPageSize = node.gridcraft?.layout?.pageSize
  const savedOrientation = node.gridcraft?.layout?.orientation
  const pageSize = isGridCraftPageSize(node.print?.pageSize) ? node.print.pageSize : savedPageSize ?? DEFAULT_GRIDCRAFT_PAGE_SIZE
  const orientation = node.print?.orientation ?? savedOrientation ?? 'portrait'
  useEffect(() => {
    if (phase !== sessionVersion || busy || !savedOrientation || !session.current) return
    if (pageSize === (savedPageSize ?? DEFAULT_GRIDCRAFT_PAGE_SIZE) && orientation === savedOrientation) return
    void session.current.save({ pageSize, orientation }).then(() => {
      setPreviewOpen(false)
    }, (error) => setNotice(message(error)))
  }, [busy, orientation, pageSize, phase, savedOrientation, savedPageSize, sessionVersion])

  async function run(action: (editor: EditorSession) => Promise<void>): Promise<void> {
    const editor = session.current
    if (!editor || phase !== sessionVersion || busy) return
    setBusy(true)
    setNotice('')
    try {
      await action(editor)
    } catch (error) {
      if (session.current === editor) setNotice(message(error))
    } finally {
      if (session.current === editor) setBusy(false)
    }
  }

  async function composeItemPdf(saved: GridCraftDocument): Promise<ItemPdf> {
    const { project, item } = currentMeasurementItem(itemId)
    const { renderGridCraftItemPdf } = await import('../../lib/gridcraft/componentPdf')
    const base64 = await renderGridCraftItemPdf(project, item, saved)
    return { base64, filename: `${exportName(item)}.pdf` }
  }

  function togglePreview(): void {
    if (previewOpen) {
      setPreviewOpen(false)
      setPreview(null)
      setNotice('')
      return
    }
    void run(async (editor) => {
      setPreviewOpen(true)
      const pdf = await composeItemPdf(await editor.save())
      if (session.current === editor) setPreview(pdf)
    })
  }

  const savePrintSettings = (options: SaveOptions): Promise<void> => run(async (editor) => {
    if (previewOpen) setPreview(null)
    const saved = await editor.save(options)
    if (previewOpen) {
      const pdf = await composeItemPdf(saved)
      if (session.current === editor) setPreview(pdf)
    }
  })

  const downloadPdf = (): Promise<void> => run(async (editor) => {
    const file = previewOpen ? preview : await composeItemPdf(await editor.save())
    if (file) await window.api.export.pdf(file.base64, file.filename)
  })

  const downloadWorkbook = (): Promise<void> => run(async (editor) => {
    const saved = await editor.save()
    const { item, project } = currentMeasurementItem(itemId)
    const { exportGridCraftItemWorkbook } = await import('../../lib/gridcraft/itemExcel')
    const workbook = await exportGridCraftItemWorkbook(project, item, saved)
    await window.api.export.workbook(workbook, exportName(item))
  })
  const disabled = phase !== sessionVersion || busy
  const finalCell = node.finalCell && cellToA1(node.finalCell.row, node.finalCell.column)
  const finalQuantityLabel = `${finalCell} · ${node.gridcraft?.finalValue ?? '—'}`
  const editorTitle = node.sharedSheetName || nodeDisplayName(node)
  const previewLabel = previewOpen ? 'Back to editing' : 'Print Preview'
  const savedMargins = node.gridcraft?.layout?.margins ?? GRIDCRAFT_MARGIN_PRESETS[0].margins
  const marginPreset = GRIDCRAFT_MARGIN_PRESETS.find(({ margins }) => sameGridCraftMargins(margins, savedMargins))?.name ?? ''

  return (
    <section className="gridcraft-item" data-item-id={itemId} aria-label="Measurement Print Studio">
      <header className="editor-toolbar gridcraft-toolbar">
        <div className="gridcraft-toolbar-title">
          <FileSpreadsheet size={16} aria-hidden="true" />
          {sharedSheetId ? <SharedSheetName key={sharedSheetId} id={sharedSheetId} name={editorTitle} />
            : <span className="et-title" title={editorTitle}>{editorTitle}</span>}
          {members.length > 1 && <select aria-label="Item on this sheet" title={nodeDisplayName(node)} value={itemId}
            disabled={disabled || previewOpen} onChange={(event) => useStore.getState().select(event.target.value)}>
            {members.map((member) => <option key={member.id} value={member.id}>{nodeDisplayName(member)}</option>)}
          </select>}
        </div>
        <div className="gridcraft-toolbar-actions">
          {!previewOpen && <div className="gridcraft-quantity-controls">
            <button type="button" className="btn gridcraft-fix-quantity" disabled={disabled}
              aria-label="Fix Final Quantity" title="Fix Final Quantity" onClick={() => void run(async (editor) => {
                const saved = await editor.save({ fixFinal: true })
                setNotice(`Final quantity set to ${saved.finalValue}.`)
              })}><Pin size={14} aria-hidden="true" /><span>Fix Final Quantity</span></button>
            {finalCell && <button type="button" className="btn ghost gridcraft-quantity-value" disabled={disabled}
              title={`Clear final quantity (${finalQuantityLabel})`} onClick={() => void run(async (editor) => {
                await editor.save({ clearFinal: true })
                setNotice('Final quantity cleared.')
              })}><span>{finalQuantityLabel}</span></button>}
          </div>}
          <button type="button" className="btn ghost" disabled={previewOpen ? busy : disabled}
            aria-label={previewLabel} title={previewLabel} onClick={togglePreview}>
            {previewOpen ? <ArrowLeft size={14} aria-hidden="true" /> : <Printer size={14} aria-hidden="true" />}
            <span className="gridcraft-compact-label">{previewLabel}</span>
          </button>
          <button type="button" className="btn ghost" disabled={disabled} aria-label="Save" title={justSaved ? notice : 'Save'}
            onClick={() => void run(async (editor) => {
              await editor.save()
              await useStore.getState().saveProject({ background: true, requireSaved: true })
              setNotice('Measurement workbook saved.')
            })}>{justSaved ? <Check size={14} aria-hidden="true" /> : <Save size={14} aria-hidden="true" />}
            <span className="gridcraft-compact-label">Save</span></button>
          <span className="visually-hidden" role="status">{justSaved ? notice : ''}</span>
          <button type="button" className="btn ghost" disabled={disabled || (previewOpen && !preview)}
            onClick={() => void downloadPdf()}><Download size={14} aria-hidden="true" /> PDF</button>
          <button type="button" className="btn ghost" disabled={disabled}
            onClick={() => void downloadWorkbook()}><Download size={14} aria-hidden="true" /> Excel</button>
          {!previewOpen && <details className="gridcraft-options">
            <summary className="btn ghost" aria-label="Grid controls" title="Grid controls"><Settings2 size={15} aria-hidden="true" /></summary>
            <div className="gridcraft-options-panel">
              {([['ribbon', 'Ribbon'], ['formulaBar', 'Formula bar'], ['sheetTabs', 'Sheet tabs'], ['headings', 'Row and column headings']] as const).map(([key, label]) => (
                <label key={key}><input type="checkbox" checked={preferences[key]} disabled={disabled} onChange={(event) => {
                  const next = { ...preferences, [key]: event.target.checked }
                  void run(async (editor) => {
                    await editor.setPreferences(next)
                    localStorage.setItem(PREFS_KEY, JSON.stringify(next))
                    setPreferences(next)
                  })
                }} /> {label}</label>
              ))}
            </div>
          </details>}
        </div>
      </header>
      <div className="gridcraft-print-settings">
        <select aria-label="Paper size" value={pageSize} disabled={disabled} onChange={(event) => {
          void savePrintSettings({ pageSize: event.target.value as GridCraftPageSize })
        }}>
          {GRIDCRAFT_PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
        </select>
        <select aria-label="Page orientation" value={orientation} disabled={disabled} onChange={(event) => {
          const orientation = event.target.value === 'landscape' ? 'landscape' : 'portrait'
          void savePrintSettings({ orientation })
        }}><option value="portrait">Portrait</option><option value="landscape">Landscape</option></select>
        <select aria-label="Page margins" value={marginPreset} disabled={disabled} onChange={(event) => {
          const preset = GRIDCRAFT_MARGIN_PRESETS.find(({ name }) => name === event.target.value)
          if (preset) void savePrintSettings({ margins: preset.margins })
        }}>
          {!marginPreset && <option value="" disabled>Custom margins</option>}
          {GRIDCRAFT_MARGIN_PRESETS.map(({ name }) => <option key={name} value={name}>{name} margins</option>)}
        </select>
        <label><input type="checkbox" checked={node.gridcraft?.layout?.titleRows !== null} disabled={disabled} onChange={(event) => {
          void savePrintSettings({ repeatFirstRow: event.target.checked })
        }} /> Repeat first printed row</label>
        {!previewOpen && <button type="button" className="btn" disabled={disabled} onClick={() => void run(async (editor) => {
          const saved = await editor.save({ setPrintArea: true })
          if (!saved.layout?.printRange) throw new Error('GridCraft did not apply the print area.')
          setNotice(`Print area set to ${saved.layout.printRange}.`)
        })}>Set print area</button>}
        {node.gridcraft?.layout?.printRange && <button type="button" className="btn" disabled={disabled} onClick={() => void savePrintSettings({ printRange: null })}>
          Automatic print area
        </button>}
        {!previewOpen && <button type="button" className="btn ghost" disabled={disabled}
          aria-label="Add items to this sheet" title="Add items to this sheet" onClick={() => void run(async (editor) => {
            await editor.save()
            const { item, project } = currentMeasurementItem(itemId)
            const parent = findParent(project.root, item.id) ?? project.root
            useStore.getState().openAddItem(parent.id, {
              id: item.sharedSheetId ?? newId(),
              name: item.sharedSheetName ?? `${parent.name} — Sheet`,
              ...(item.sharedSheetId ? {} : { growFromItemId: item.id })
            })
          })}>Add items<span className="gridcraft-compact-label">to this sheet</span></button>}
        {!previewOpen && sharedSheetId && <button type="button" className="btn ghost" disabled={disabled} onClick={() => void run(async (editor) => {
          await editor.save()
          useStore.getState().detachItemFromSharedSheet(itemId)
        })}>Detach item</button>}
        {previewOpen && <select aria-label="Preview zoom" value={zoom} onChange={(event) => setZoom(Number(event.target.value))}>
          {[50, 75, 100, 125, 150, 200].map((level) => <option key={level} value={level}>{level}%</option>)}
        </select>}
      </div>
      <div className="gridcraft-frame-area">
        <iframe key={`${FRAME_URL}:${attempt}`} ref={frame} title="GridCraft measurement editor" src={FRAME_URL} className="gridcraft-frame" inert={previewOpen || !active || phase !== sessionVersion} />
        {previewOpen && <section className="gridcraft-pdf-preview" aria-label="Item print preview">
          {preview ? <PdfPageStack src={`data:application/pdf;base64,${preview.base64}`} zoom={zoom} renderAtZoom /> : busy &&
            <div className="component-print-preview-message" role="status">Preparing print preview…</div>}
        </section>}
        {phase !== sessionVersion && <div className="gridcraft-opening">
          {phase === 'failed' ? <button type="button" className="btn" onClick={() => {
            setPhase('loading')
            setNotice('')
            setAttempt(attempt + 1)
          }}>Reload measurement editor</button> : <span>Opening measurement sheet…</span>}
        </div>}
        {notice && !justSaved && <div className="gridcraft-notice" role="status">{notice}
          <button type="button" className="node-iconbtn" aria-label="Dismiss message" onClick={() => setNotice('')}><X size={14} /></button>
        </div>}
      </div>
    </section>
  )
}
