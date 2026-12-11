const assert = require('node:assert/strict')
const fs = require('node:fs')
const http = require('node:http')
const os = require('node:os')
const path = require('node:path')
const { execFileSync } = require('node:child_process')
const { unzipSync, strFromU8 } = require('fflate')
const { chromium } = require('playwright-core')
const { NodeCompiler } = require('@myriaddreamin/typst-ts-node-compiler')

const root = path.resolve(__dirname, '..')
const paths = process.argv.slice(2).filter((arg) => !arg.startsWith('--'))
const openingOnly = process.argv.includes('--opening-only')
const mergeOnly = process.argv.includes('--merge-only')
const web = path.resolve(paths[0] || path.join(root, 'src', 'renderer', 'public', 'gridcraft'))
const cli = path.resolve(paths[1] || path.join(root, 'vendor', 'gridcraft', 'gridcraft-cli.exe'))
const metadata = {
  id: 'detail-item-1', name: 'IRR-CAW-1-1', itemCode: 'IRR-CAW-1-1', itemSource: 'OTHERS',
  kind: 'item', itemEditorType: 'spreadsheet', unit: 'CUM', children: [],
  dataVariant: {
    kind: 'type', key: 'tunnel', sourceYear: '2026-27',
    label: 'Drill-and-blast tunnel excavation using three-boom hydraulic jumbo'
  },
  itemDescription: 'Excavation in <b>all kinds of soil</b> including boulders up to 0.3 m diameter for canal, filter drains and catch water drains, including dressing the bed and sides to the required level and profile.'
}

function assertRichDescription(base64) {
  const contents = unzipSync(Buffer.from(base64, 'base64'))
  const sheets = Object.entries(contents).filter(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
  assert(sheets.some(([, bytes]) => [...strFromU8(bytes).matchAll(/<r>([\s\S]*?)<\/r>/g)]
    .some(([, run]) => /<b\s*\/>/.test(run) && />all kinds of soil<\/t>/.test(run))),
    'description has an editable bold text run in the exported worksheet')
}

function runNative(request) {
  const owner = fs.realpathSync(os.tmpdir())
  const directory = fs.mkdtempSync(path.join(owner, 'ee-gridcraft-test-'))
  try {
    const sources = Object.fromEntries(Object.entries(request.sources ?? {}).map(([name, bytes], index) => {
      const file = path.join(directory, `source-${index}.xlsx`)
      fs.writeFileSync(file, Buffer.from(bytes, 'base64'))
      return [name, file]
    }))
    const pdfs = Object.fromEntries((request.pdfs ?? []).map((name, index) => [name, path.join(directory, `output-${index}.pdf`)]))
    const jsonl = path.join(directory, 'script.jsonl')
    fs.writeFileSync(jsonl, request.steps.map((step) => {
      const params = { ...step.params }
      if (typeof params.path === 'string') {
        const [kind, name] = params.path.split(':')
        params.path = (kind === '$source' ? sources : pdfs)[name]
        assert(params.path, 'Missing staged file')
      }
      return JSON.stringify({ command: step.command, params })
    }).join('\n'))
    const args = ['run', '--script', jsonl]
    const xlsx = path.join(directory, 'output.xlsx')
    if (request.workbook) {
      const input = path.join(directory, 'input.xlsx')
      fs.writeFileSync(input, Buffer.from(request.workbook, 'base64'))
      args.push('--in', input)
    }
    if (request.save) args.push('--out', xlsx)
    const output = execFileSync(cli, args, { cwd: directory, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 90_000, stdio: ['ignore', 'pipe', 'pipe'] })
    return {
      results: output.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)),
      workbook: request.save ? fs.readFileSync(xlsx).toString('base64') : undefined,
      pdfs: Object.fromEntries(Object.entries(pdfs).map(([name, file]) => [name, fs.readFileSync(file).toString('base64')]))
    }
  } catch (error) {
    if (error.stderr) throw new Error(String(error.stderr).trim())
    throw error
  } finally {
    const relative = path.relative(owner, fs.realpathSync(directory))
    assert(relative.startsWith('ee-gridcraft-test-') && !path.isAbsolute(relative))
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

function checkProjectContainer(workbook) {
  const { DatabaseSync } = require('node:sqlite')
  const container = require('./mcp/project-container.cjs')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ee-gridcraft-container-'))
  const original = path.join(dir, 'original.eestimate')
  const copy = path.join(dir, 'copy.eestimate')
  try {
    const bytes = Buffer.from(workbook, 'base64')
    const key = require('node:crypto').createHash('sha256').update(bytes).digest('hex')
    const db = new DatabaseSync(original)
    try {
      db.exec('PRAGMA application_id=0x45455354; PRAGMA user_version=1; CREATE TABLE project(id INTEGER PRIMARY KEY,json TEXT); CREATE TABLE workbooks(id TEXT PRIMARY KEY,xlsx BLOB);')
      db.prepare('INSERT INTO workbooks VALUES(?,?)').run(key, bytes)
      db.prepare('INSERT INTO project VALUES(1,?)').run(JSON.stringify({
        meta: { name: 'Desktop original' }, root: { id: 'root', children: [
          { ...metadata, gridcraft: { workbookRef: key, finalValue: 48 } }
        ] }
      }))
    } finally { db.close() }
    const project = container.load(original, (x) => x)
    assert.equal(project.root.children[0].gridcraft.xlsxBase64, undefined)
    project.meta.name = 'Headless copy'
    container.save(project, copy, (x) => x)
    fs.unlinkSync(original)
    project.meta.name = 'Headless update'
    container.save(project, copy, (x) => x)
    assert.equal(container.load(copy, (x) => x).meta.name, project.meta.name)
    return fs.readFileSync(copy).toString('base64')
  } finally {
    // The fixture only creates these two named files.
    for (const file of [original, copy]) fs.rmSync(file, { force: true })
    fs.rmdirSync(dir)
  }
}

const testEntry = `
import { createElement } from 'react'
import { createRoot } from 'react-dom/client'
import '/src/styles/styles.css'
import WorkArea from '/src/components/WorkArea.tsx'
import ExplorerPanel from '/src/components/explorer/ExplorerPanel.tsx'
import { createDraftProject } from '/src/lib/tree.ts'
import SettingsModal from '/src/components/modals/SettingsModal.tsx'
import { useStore } from '/src/store/useStore.ts'
import { findNode } from '/src/lib/tree.ts'
import { prepareGridCraftWorkbook } from '/src/lib/gridcraft/layout.ts'
import { planGridCraftDetailSheets, applyGridCraftDetails } from '/src/lib/gridcraft/componentExcel.ts'
import { appendGridCraftItemDetails, renderGridCraftItemPdf } from '/src/lib/gridcraft/componentPdf.ts'
import { PDFDocument, rgb } from 'pdf-lib'
import { GlobalWorkerOptions, getDocument } from 'pdfjs-dist'
import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'
GlobalWorkerOptions.workerSrc = workerUrl
window.ee = { useStore, findNode, prepareGridCraftWorkbook, renderGridCraftItemPdf, planGridCraftDetailSheets, applyGridCraftDetails, appendGridCraftItemDetails, PDFDocument, rgb, getDocument }
window.mountMeasurement = (project, node) => {
  window.__TAURI__ = {}
  useStore.setState({ view: 'project', project: { ...createDraftProject(), ...project }, selectedId: node.id, expanded: { component: true } })
  const root = createRoot(document.getElementById('root'))
  function TestEditor() {
    const settingsOpen = useStore(state => state.settings.open)
    return createElement('div', { className: 'app' },
      createElement('div', { className: 'titlebar' }),
      createElement('div', { className: 'app-body' },
        ${mergeOnly} && createElement('aside', { className: 'sidebar', style: { width: 300 } },
          createElement('div', { className: 'sidebar-top' }, createElement(ExplorerPanel))), createElement(WorkArea)),
      settingsOpen && createElement(SettingsModal))
  }
  root.render(createElement(TestEditor))
}
`

async function startServer() {
  const { createServer } = await import('vite')
  const types = { '.html': 'text/html', '.js': 'text/javascript', '.wasm': 'application/wasm', '.ico': 'image/x-icon' }
  const server = await createServer({
    configFile: false, root: path.join(root, 'src', 'renderer'), publicDir: false,
    cacheDir: path.join(root, 'node_modules', '.vite-gridcraft-test'),
    optimizeDeps: {
      entries: [],
      include: ['react', 'react-dom/client', 'pdf-lib', 'pdfjs-dist', 'zustand', '@univerjs/core', 'lucide-react', 'sql.js']
    },
    esbuild: { jsx: 'automatic' },
    resolve: { alias: { '@renderer': path.join(root, 'src', 'renderer', 'src') } },
    server: { middlewareMode: true, hmr: false, watch: null },
    plugins: [{
      name: 'gridcraft-compatibility-test',
      resolveId(id) { if (id === '/gridcraft-test-entry.js') return '\0gridcraft-test-entry.js' },
      load(id) { if (id === '\0gridcraft-test-entry.js') return testEntry },
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          const pathname = new URL(req.url, 'http://localhost').pathname
          if (pathname === '/') {
            res.setHeader('Content-Type', 'text/html')
            res.end('<!doctype html><title>GridCraft compatibility</title><div id="root"></div><script type="module" src="/gridcraft-test-entry.js"></script>')
          } else if (pathname.startsWith('/gridcraft/')) {
            const file = path.resolve(web, pathname.slice('/gridcraft/'.length))
            const relative = path.relative(web, file)
            if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || !fs.existsSync(file)) {
              res.statusCode = 404
              res.end()
              return
            }
            res.setHeader('Content-Type', types[path.extname(file)] ?? 'application/octet-stream')
            fs.createReadStream(file).pipe(res)
          } else next()
        })
      }
    }]
  })
  const listener = http.createServer(server.middlewares)
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  return {
    url: `http://127.0.0.1:${listener.address().port}`,
    close: async () => {
      await new Promise((resolve) => listener.close(resolve))
      await server.close()
    }
  }
}

async function checkItemSwitches(page, frame, itemExcel) {
  // Exercise WorkArea's real selection/flush path with the same code in two components.
  await frame.evaluate(() => window.gridcraft.execute('cell.set', { cell: 'Z8', input: '300' }))
  await page.evaluate((sample) => {
    const store = window.ee.useStore
    const project = store.getState().project
    const item = { ...sample, id: 'other-item' }
    const shared = [{ ...sample, id: 'shared-a' }, { ...sample, id: 'shared-b' }]
      .map((node) => ({ ...node, sharedSheetId: 'pair', sharedSheetName: 'Shared measurements' }))
    store.setState({ project: { ...project, root: { ...project.root, children: [...project.root.children,
      { id: 'other-component', kind: 'component', name: 'Second component', children: [item, ...shared] }
    ] } } })
    const blobs = new Map()
    window.openedWorkbookKeys = []
    window.api.gridcraft.readWorkbook = async (key) => {
      window.openedWorkbookKeys.push(key)
      return blobs.get(key).slice().buffer
    }
    window.api.gridcraft.storeWorkbook = async (bytes) => {
      if (window.rejectWorkbookSave) throw new Error('Test workbook storage failure')
      const key = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), x => x.toString(16).padStart(2,'0')).join('')
      blobs.set(key, bytes.slice())
      return key
    }
    window.api.gridcraft.run = () => { throw new Error('Item switching or saving started a headless GridCraft process') }
  }, metadata)
  const navigate = async (id) => {
    await page.evaluate((id) => window.ee.useStore.getState().select(id), id)
    await page.waitForFunction((id) => document.querySelector('.gridcraft-item')?.dataset.itemId === id &&
      !document.querySelector('.gridcraft-opening') && !document.querySelector('.gridcraft-frame').inert, id)
    assert.equal(page.frames().find((child) => child.url().includes('/gridcraft/index.html')), frame)
  }
  const windows = () => frame.evaluate(async () => {
    const result = await window.gridcraft.execute('window.list')
    return result?.result ?? result
  })
  const readCell = (cell) => frame.evaluate(async (range) => {
    const result = await window.gridcraft.request('sheet.read', { sheet: 'Measurements', range })
    return (result?.result ?? result).values[0][0]
  }, cell)
  await navigate('other-item')
  assert.equal((await windows()).length, 1)
  assert.equal(await readCell('Z8'), null)
  const workarea = await page.locator('.workarea').boundingBox()
  const canvas = frame.locator('#gridcraft_canvas')
  const box = await canvas.boundingBox()
  const bottomGap = workarea.y + workarea.height - (box.y + box.height)
  assert(Math.abs(bottomGap) <= 2, `The sheet canvas leaves ${bottomGap}px of the work area unused`)
  const ui = await frame.evaluate(async () => {
    const reply = await window.gridcraft.request('ui.inspect')
    return reply?.result ?? reply
  })
  assert(ui.grid && ui.grid[3] > 16, 'the sheet has room to display and click cells')
  // Select the first cell with the mouse, move to B2, and leave a typed edit in progress.
  await canvas.click({ position: { x: ui.grid[0] + 8, y: ui.grid[1] + 8 } })
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowDown')
  await page.keyboard.type('42')
  await page.evaluate(() => {
    window.rejectWorkbookSave = true
    window.ee.useStore.getState().select('detail-item-1')
  })
  await page.getByText('Test workbook storage failure', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => window.ee.useStore.getState().selectedId), 'other-item')
  await page.evaluate(() => { window.rejectWorkbookSave = false })
  await navigate('detail-item-1')
  assert.equal(await readCell('Z8'), 300)
  await navigate('other-item')
  assert.equal(await readCell('B2'), 42)
  const before = await page.evaluate(() => window.openedWorkbookKeys.length)
  await frame.evaluate(() => window.gridcraft.execute('cell.set', { cell: 'B2', input: '=6*8' }))
  await frame.evaluate(() => window.gridcraft.execute('edit.goTo', { reference: 'B2' }))
  await page.getByRole('button', { name: 'Fix Final Quantity' }).click()
  await page.getByText('Final quantity set to 48.').waitFor()
  await navigate('shared-a')
  const sharedWindow = (await windows())[0].doc
  await navigate('shared-b')
  assert.equal((await windows())[0].doc, sharedWindow)
  assert.equal(await page.evaluate(() => window.openedWorkbookKeys.length), before, 'shared members reuse the open workbook')
  await page.evaluate(() => {
    const { select } = window.ee.useStore.getState()
    select('detail-item-1')
    select('other-item')
  })
  await page.waitForFunction(() => document.querySelector('.gridcraft-item')?.dataset.itemId === 'other-item' &&
    !document.querySelector('.gridcraft-frame').inert)
  assert.equal(await readCell('B2'), 48)
  assert.equal((await windows()).length, 1)
  console.log('One editor preserves separate and shared workbooks, retries failed saves, and commits drafts during rapid navigation')

  const projectFile = checkProjectContainer(itemExcel)
  const browserCopy = await page.evaluate(async (encoded) => {
    const { browserOpenProject, browserSaveProject } = await import('/src/lib/browserProjectIo.ts')
    const file = new File([Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0))], 'copy.eestimate')
    let written
    window.showOpenFilePicker = async () => [{
      getFile: async () => file,
      createWritable: async () => ({ write: async (text) => { written = JSON.parse(text) }, close: async () => {} })
    }]
    const result = await browserOpenProject()
    if (!result.data) throw new Error(result.error || 'The browser could not open the project.')
    await browserSaveProject(result.data, result.path, 'copy')
    return [written.meta.name, written.root.children[0].gridcraft]
  }, projectFile)
  assert.equal(browserCopy[0], 'Headless update')
  assert.deepEqual(browserCopy[1], { finalValue: 48, xlsxBase64: itemExcel })
  console.log('Headless Save As and browser open/save preserve the desktop workbook bytes')
}

async function checkExplorerMerge(page, frame) {
  const view = () => frame.evaluate(async () => {
    const ui = await window.gridcraft.request('ui.inspect')
    return (ui.result ?? ui).printLayout.view
  })
  assert.equal(await view(), 'normal')
  await assert.rejects(frame.evaluate(() => window.gridcraft.execute('view.pageLayout')), /view\.pageLayout is not available/)

  await page.evaluate(async () => {
    const store = window.ee.useStore
    const project = store.getState().project
    const parent = project.root.children[0]
    const first = parent.children[0]
    const result = await window.nativeGridCraftForTest({ workbook: first.gridcraft.xlsxBase64, save: true, steps: [
      { command: 'cell.set', params: { cell: 'A1', input: '3' } },
      { command: 'cell.set', params: { cell: 'C1', input: '7' } },
      { command: 'cell.set', params: { cell: 'F1', input: 'Quantity' } },
      { command: 'cell.set', params: { cell: 'F2', input: '4' } },
      { command: 'cell.set', params: { cell: 'F3', input: '5' } },
      { command: 'insert.table', params: { range: 'F1:F3', name: 'TunnelTakeoff' } },
      { command: 'data.filter', params: { range: 'F1:F3' } },
      { command: 'data.filterBy', params: { column: 'F', range: 'F1:F3', values: ['4'] } },
      { command: 'insert.chart', params: { range: 'F1:F3', type: 'column', at: 'G1', width: 96, height: 64, title: 'Tunnel chart' } },
      { command: 'insert.shape', params: { kind: 'rectangle', at: 'G5', width: 26, height: 24, fill: '#005599' } },
      { command: 'formulas.defineName', params: { name: 'TunnelFactor', scope: 'Workbook', refersTo: '=Measurements!$C$1' } },
      { command: 'cell.set', params: { cell: 'B2', input: '=$A$1*TunnelFactor+SUM(TunnelTakeoff[Quantity])-9' } }
    ] })
    const second = { ...first, id: 'detail-item-2', itemCode: 'IRR-TAW-5-3', name: 'IRR-TAW-5-3',
      itemDescription: 'Second measurement description', finalCell: { row: 1, column: 1 },
      gridcraft: { ...first.gridcraft, xlsxBase64: result.workbook, finalValue: 21 } }
    const image = document.createElement('canvas')
    image.width = image.height = 12
    const context = image.getContext('2d')
    context.fillStyle = '#005599'
    context.fillRect(0, 0, 12, 12)
    const incoming = await window.nativeGridCraftForTest({ workbook: first.gridcraft.xlsxBase64, save: true, steps: [
      { command: 'cell.set', params: { cell: 'A1', input: '9' } },
      { command: 'cell.set', params: { cell: 'F1', input: 'Quantity' } },
      { command: 'cell.set', params: { cell: 'F2', input: '5' } },
      { command: 'insert.table', params: { range: 'F1:F2', name: 'TunnelTakeoff' } },
      { command: 'cell.set', params: { cell: 'B2', input: '=$A$1+SUM(TunnelTakeoff[Quantity])' } },
      { command: 'insert.picture', params: { base64: image.toDataURL('image/png').split(',')[1], mime: 'image/png',
        at: 'C4', width: 28, height: 30, alt: 'Appended measurement diagram', mode: 'absolute' } }
    ] })
    const third = { ...first, id: 'detail-item-3', itemCode: 'IRR-DAW-2-5', name: 'IRR-DAW-2-5',
      itemDescription: 'Appended measurement description', finalCell: { row: 1, column: 1 },
      gridcraft: { ...first.gridcraft, xlsxBase64: incoming.workbook, finalValue: 14 } }
    const extraPages = Array.from({ length: 210 }, (_, index) => ({
      id: 'extra-page-' + index, kind: 'page', name: 'Extra page ' + (index + 1), children: []
    }))
    store.setState({ project: { ...project, root: { ...project.root, children: [
      { ...parent, children: [first, second, third] }, ...extraPages
    ] } } })
    window.api.project = { save: async (data) => { window.savedMerge = data; return { canceled: false } } }
  })
  await frame.evaluate(async () => {
    await window.gridcraft.execute('cell.set', { cell: 'A1', input: '7' })
    await window.gridcraft.execute('cell.set', { cell: 'B1', input: '=$A$1+4' })
    await window.gridcraft.execute('edit.goTo', { reference: 'B1' })
  })
  await page.getByRole('button', { name: 'Fix Final Quantity' }).click()
  await page.getByText('Final quantity set to 11.').waitFor()
  // Select in reverse order. The saved blocks must still follow Explorer order.
  const secondRow = page.locator('[data-tour-code="IRR-TAW-5-3"]')
  const thirdRow = page.locator('[data-tour-code="IRR-DAW-2-5"]')
  await secondRow.hover()
  await secondRow.getByRole('checkbox').check()
  const explorer = page.getByRole('region', { name: 'Project Explorer' })
  await explorer.focus()
  await explorer.evaluate((element) => { element.scrollTop = element.scrollHeight })
  await explorer.getByText('Extra page 210', { exact: true }).waitFor()
  await secondRow.waitFor({ state: 'detached' })
  await explorer.evaluate((element) => { element.scrollTop = 0 })
  await secondRow.waitFor()
  assert.equal(await secondRow.getByRole('checkbox').isChecked(), true, 'merge selection survives virtual scrolling')
  await page.locator('[data-tour-code="IRR-CAW-1-1"]').getByRole('checkbox').check()
  assert.equal(await page.locator('.panel-header').getByRole('button', { name: /Merge/ }).count(), 0)
  await secondRow.hover()
  await secondRow.getByRole('button', { name: 'Merge', exact: true }).click()
  const group = page.locator('[data-tour="tree-shared-sheet"]')
  const error = page.locator('.explorer-merge-error')
  await group.or(error).waitFor()
  assert.deepEqual(await page.locator('.explorer-merge-error').allTextContents(), [])
  await group.locator('.node-label').dblclick()
  const name = group.getByRole('textbox', { name: 'Shared sheet name' })
  await name.fill('Tunnel quantities')
  await name.press('Enter')
  await page.locator('.gridcraft-toolbar-title').getByText('Tunnel quantities', { exact: true }).waitFor()
  await page.waitForFunction(() => !document.querySelector('.gridcraft-frame').inert)
  assert.equal(await view(), 'pageLayout')
  await page.getByRole('combobox', { name: 'Item on this sheet' }).selectOption('detail-item-2')
  await page.waitForFunction(() => document.querySelector('.gridcraft-item').dataset.itemId === 'detail-item-2' &&
    !document.querySelector('.gridcraft-frame').inert)
  assert.equal(await view(), 'pageLayout')
  const box = await page.locator('.gridcraft-frame').boundingBox()
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByText('Measurement workbook saved.', { exact: true }).waitFor({ state: 'attached' })
  assert.deepEqual(await page.locator('.gridcraft-frame').boundingBox(), box)
  const [first, second] = await page.evaluate(() => window.savedMerge.root.children[0].children)
  assert.equal(first.sharedSheetName, 'Tunnel quantities')
  assert.equal(second.sharedSheetName, first.sharedSheetName)
  assert.equal(second.gridcraft.xlsxBase64, first.gridcraft.xlsxBase64)
  const reopened = runNative({ workbook: first.gridcraft.xlsxBase64, steps: [
    { command: 'document.inspect' }, { command: 'sheet.read', params: { range: 'A1:B20' } },
    { command: 'sheet.read', params: { range: 'A1:B20', formulas: true } }
  ] }).results.map(step => step.result)
  assert.equal(reopened[0].sheets.length, 1)
  const [a, b] = [first.finalCell.row, second.finalCell.row]
  const text = reopened[1].values.map(row => row[0])
  assert.equal(text[0], 'IRR-CAW-1-1')
  assert(text.slice(1, a).some(value => String(value).includes('all kinds of soil')))
  assert(text.slice(a + 1, b).includes('Second measurement description'))
  assert.equal(reopened[1].values[a][1], 11)
  assert.equal(reopened[1].values[b][1], 21)
  assert.equal(reopened[2].values[b][1], `=$A$${b}*TunnelFactor+SUM(TunnelTakeoff[Quantity])-9`)
  assert(reopened[0].names.some(name => name.name === second.gridcraft.quantityName))
  assert.equal(reopened[0].sheets[0].charts[0].at, `G${b}`)
  assert.equal(reopened[0].sheets[0].shapes, 1)
  assert.equal(reopened[0].sheets[0].tables[0].range, `F${b}:F${b + 2}`)

  await thirdRow.click()
  const thirdReady = () => page.waitForFunction(() => document.querySelector('.gridcraft-item').dataset.itemId === 'detail-item-3' &&
    !document.querySelector('.gridcraft-frame').inert)
  await thirdReady()
  assert.equal(await view(), 'normal')
  await group.hover()
  await group.getByRole('checkbox').check()
  await thirdRow.getByRole('checkbox').check()
  await group.hover()
  await group.getByRole('button', { name: 'Merge', exact: true }).click()
  await group.getByText('Tunnel quantities (3)', { exact: true }).or(error).waitFor()
  assert.deepEqual(await error.allTextContents(), [])
  await thirdReady()
  assert.equal(await view(), 'pageLayout')
  await page.getByRole('button', { name: 'Save', exact: true }).click()
  await page.getByText('Measurement workbook saved.', { exact: true }).waitFor({ state: 'attached' })

  const members = await page.evaluate(() => window.savedMerge.root.children[0].children)
  const workbook = members[0].gridcraft.xlsxBase64
  for (const member of members) {
    assert.equal(member.sharedSheetId, first.sharedSheetId)
    assert.equal(member.sharedSheetName, first.sharedSheetName)
    assert.equal(member.gridcraft.xlsxBase64, workbook)
  }
  assert.deepEqual(members.slice(0, 2).map(item => item.finalCell), [first.finalCell, second.finalCell])
  const combined = runNative({ workbook, steps: [
    { command: 'sheet.read', params: { range: 'A1:B40' } },
    { command: 'sheet.read', params: { range: 'A1:B40', formulas: true } },
    { command: 'file.saveBytes', params: { format: 'json' } }
  ] }).results.map(step => step.result)
  const c = members[2].finalCell.row
  assert(c > b)
  assert.deepEqual([a, b, c].map(row => combined[0].values[row][1]), [11, 21, 14])
  assert.equal(combined[1].values[b][1], reopened[2].values[b][1])
  assert.equal(combined[1].values[c][1], `=$A$${c}+SUM(TunnelTakeoff_2[Quantity])`)
  const { sheets: [drawingSheet] } = JSON.parse(Buffer.from(combined[2].base64, 'base64').toString())
  assert.equal(drawingSheet.charts[0].title, 'Tunnel chart')
  assert.equal(drawingSheet.shapes.length, 1)
  assert.equal(drawingSheet.images[0].alt, 'Appended measurement diagram')
  assert.deepEqual(drawingSheet.images[0].anchor.cell, { row: c + 2, col: 2 })
  assert.equal(drawingSheet.images[0].anchor.mode, 'Absolute')
  assert.equal(drawingSheet.tables[0].name, 'TunnelTakeoff')
  assert.equal(drawingSheet.tables[0].filter.length, 1)
  assert.equal(drawingSheet.tables[1].name, 'TunnelTakeoff_2')
  for (const description of ['Second measurement description', 'Appended measurement description']) {
    assert.equal(combined[0].values.filter(row => row[0] === description).length, 1)
  }
  assertRichDescription(workbook)

  const printed = await page.evaluate(async () => {
    window.releaseFirstMaster()
    const { project } = window.ee.useStore.getState()
    const pdf = await window.ee.PDFDocument.create()
    await window.ee.appendGridCraftItemDetails(pdf, project.root.children[0].children, project)
    const task = window.ee.getDocument({ data: await pdf.save() })
    try {
      const output = await task.promise
      const text = []
      for (let i = 1; i <= output.numPages; i++) {
        const page = await output.getPage(i)
        text.push((await page.getTextContent()).items.map(item => item.str).join(' '))
      }
      return { text: text.join(' '), masters: window.masterCompilations }
    } finally { await task.destroy() }
  })
  assert.equal(printed.masters, 0)
  assert.match(printed.text, /Tunnel chart/)
  for (const description of ['Second measurement description', 'Appended measurement description']) {
    assert.equal(printed.text.split(description).length, 2)
  }
  console.log('Verified Explorer merge and append, formulas, filtered tables, drawings, and native shared printing.')
}

async function main() {
  assert(fs.existsSync(cli), `GridCraft CLI is missing: ${cli}`)
  assert(fs.existsSync(path.join(web, 'index.html')), `The GridCraft web editor is missing: ${web}`)
  const server = await startServer()
  const browser = await chromium.launch({ channel: 'msedge', headless: true }).catch(async (error) => {
    await server.close()
    throw error
  })
  try {
    const page = await browser.newPage({ viewport: { width: 1250, height: 860 } })
    page.on('pageerror', (error) => console.error('[browser]', error.message))
    page.on('response', (response) => {
      if (response.status() >= 400 && response.status() !== 404) console.error('[browser]', response.status(), response.url())
    })
    await page.exposeFunction('nativeGridCraftForTest', runNative)
    const typst = NodeCompiler.create({ workspace: root })
    await page.exposeFunction('compileMasterForTest', (source, inputs) => ({
      ok: true,
      data: Buffer.from(typst.pdf({ mainFileContent: source, inputs })).toString('base64')
    }))
    console.log('Checking the GridCraft Print Studio editor in Edge…')
    await page.goto(server.url, { waitUntil: 'commit', timeout: 30_000 })
    await page.waitForFunction(() => !!window.ee, undefined, { timeout: 120_000 })
    await page.evaluate(async (node) => {
      const originalFetch = window.fetch
      window.fetch = (input, options) => {
        if (typeof input === 'string' && input.startsWith('data:application/pdf;base64,')) {
          window.previewedItemPdf = input.slice('data:application/pdf;base64,'.length)
        }
        return originalFetch(input, options)
      }
      const allowMaster = new Promise((resolve) => { window.releaseFirstMaster = resolve })
      window.masterCompilations = 0
      window.api = {
        gridcraft: { run: window.nativeGridCraftForTest }, typst: { compile: async (...args) => {
          window.masterCompilations++
          await allowMaster
          return window.compileMasterForTest(...args)
        } },
        export: {
          pdf: async (base64, filename) => { window.exportedItemPdf = { base64, filename } },
          workbook: async (base64) => { window.exportedItemExcel = base64 }
        }
      }
      const { workbook, layout } = await window.ee.prepareGridCraftWorkbook(node)
      const saved = await window.nativeGridCraftForTest({ workbook, save: true, steps: [
        { command: 'view.pageLayout', params: { sheet: layout.sheet } }
      ] })
      node.gridcraft = { xlsxBase64: saved.workbook, layout, finalValue: null }
      const project = { id: 'project', meta: { name: 'Sample estimate' }, root: { id: 'project', kind: 'title', name: 'Sample estimate', children: [
        { id: 'component', kind: 'component', name: 'Canal excavation', children: [node] }
      ] } }
      window.mountMeasurement(project, node)
    }, metadata)
    await page.getByRole('region', { name: 'Measurement Print Studio' }).waitFor()
    await page.waitForFunction(() => !document.querySelector('.gridcraft-opening'), undefined, { timeout: 45_000 })
    assert.equal(await page.getByRole('button', { name: 'Sheet', exact: true }).count(), 0)
    assert.equal(await page.getByRole('button', { name: 'Print Studio', exact: true }).count(), 0)
    const frame = page.frames().find((child) => child.url().includes('/gridcraft/index.html'))
    assert(frame, 'The GridCraft frame did not start')
    if (mergeOnly) {
      await checkExplorerMerge(page, frame)
      return
    }
    const start = await frame.evaluate(async () => {
      const grid = await window.gridcraft.request('sheet.read', { range: 'A1:E2', sheet: 'Measurements' })
      const status = await window.gridcraft.request('document.inspect')
      return { values: (grid?.result ?? grid).values, activeCell: (status?.result ?? status).activeCell }
    })
    assert(start.values.flat().every((value) => value == null || value === ''))
    assert.equal(start.activeCell, 'A1')
    const inspect = () => frame.evaluate(async () => {
      const reply = await window.gridcraft.request('ui.inspect')
      return reply?.result ?? reply
    })
    async function waitForGrid(predicate, label) {
      const until = Date.now() + 15_000
      let ui
      do {
        ui = await inspect()
        if (predicate(ui)) return ui
        await new Promise((resolve) => setTimeout(resolve, 50))
      } while (Date.now() < until)
      throw new Error(`${label}. Last print layout: ${JSON.stringify(ui.printLayout)}. ${await page.locator('.gridcraft-notice').allTextContents()}`)
    }
    assert.equal((await inspect()).printLayout.view, 'normal', 'a workbook saved in Page Layout opens in Normal view')
    assert.equal(await page.evaluate(() => window.masterCompilations), 0, 'editing opens without compiling a print heading')
    await frame.evaluate(() => window.gridcraft.execute('view.pageBreakPreview'))
    await page.waitForFunction(() => window.masterCompilations === 1)
    assert.equal(await page.getByRole('button', { name: 'Fix Final Quantity' }).isEnabled(), true, 'editing remains available during print preparation')
    await page.evaluate(() => window.releaseFirstMaster())
    const initial = await waitForGrid((ui) => ui.printLayout?.heightPt > 30, 'Apply the first page-break heading')
    assert(initial.printLayout.heightPt > 30, 'the description is measured for the first page break')
    await frame.evaluate(() => window.gridcraft.execute('view.normal'))
    assert.equal((await inspect()).printLayout.pageRanges, null)
    if (openingOnly) {
      const fixture = await page.evaluate(() => window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1').gridcraft.xlsxBase64)
      await checkItemSwitches(page, frame, fixture)
      return
    }
    const disabledViews = await frame.evaluate(async () => {
      const rejection = (command) => window.gridcraft.execute(command).then(() => '', (error) => error.message)
      const pageLayout = await rejection('view.pageLayout')
      const printPreview = await rejection('file.printPreview')
      await window.gridcraft.execute('ui.backstage', { page: 'print' })
      await window.gridcraft.request('ui.dialog', { name: 'pageSetup' })
      return { printPreview, pageLayout }
    })
    assert.match(disabledViews.printPreview, /file\.printPreview is not available/)
    assert.match(disabledViews.pageLayout, /view\.pageLayout is not available/)
    const editor = await inspect()
    assert.equal(editor.printLayout.view, 'normal')
    assert.equal(editor.backstage, null)
    assert.equal(editor.dialog, null, 'the hosted workbook cannot open GridCraft Page Setup')
    await frame.evaluate(async () => {
      const call = async (method, params) => {
        const reply = await window.gridcraft.request(method, params)
        if (reply?.ok === false) throw new Error(reply.error)
        return reply?.result ?? reply
      }
      await window.gridcraft.execute('edit.goTo', { reference: 'E2' })
      await call('ui.edit.begin', { text: '=30*10' })
    })
    await page.getByRole('button', { name: 'Fix Final Quantity' }).click()
    await page.getByText('Final quantity set to 300.').waitFor({ timeout: 15_000 })
    const edited = await page.evaluate(() => window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1'))
    assert.equal(edited.gridcraft.finalValue, 300)
    assert.deepEqual(edited.finalCell, { row: 1, column: 4 })
    const toolbar = page.locator('.gridcraft-toolbar')
    const originalViewport = page.viewportSize()
    const title = await toolbar.locator('.et-title').getAttribute('title')
    assert(title.includes(metadata.dataVariant.label), 'the full item name is available on hover')
    for (const width of [1050, 640]) {
      await page.setViewportSize({ width, height: originalViewport.height })
      const layout = await toolbar.evaluate((header) => {
        const title = header.querySelector('.et-title')
        const actions = Array.from(header.querySelectorAll('button, summary'), (control) => control.getBoundingClientRect())
        const bounds = header.getBoundingClientRect()
        const titleBounds = title.getBoundingClientRect()
        const center = titleBounds.top + titleBounds.height / 2
        return {
          truncated: title.scrollWidth > title.clientWidth && getComputedStyle(title).textOverflow === 'ellipsis',
          aligned: actions.every(({ top, height }) => Math.abs(top + height / 2 - center) < 1),
          contained: actions.every(({ right }) => right <= bounds.right)
        }
      })
      assert.deepEqual(layout, { truncated: true, aligned: true, contained: true }, `long item name at ${width}px`)
      const printControls = await page.locator('.gridcraft-print-settings').evaluate((settings) => {
        const [, ...controls] = Array.from(settings.children)
        const { top, height } = settings.firstElementChild.getBoundingClientRect()
        return controls.every((control) => {
          const rect = control.getBoundingClientRect()
          return Math.abs(rect.top + rect.height / 2 - (top + height / 2)) < 1
        })
      })
      assert.equal(printControls, true, `print controls fit at ${width}px`)
    }
    await page.setViewportSize(originalViewport)
    const canonical = runNative({ workbook: edited.gridcraft.xlsxBase64, steps: [
      { command: 'pageLayout.pageSetup', params: { sheet: 'Measurements' } },
      { command: 'sheet.read', params: { range: 'A1:E2', sheet: 'Measurements' } }
    ] })
    assert(Math.abs(canonical.results[0].result.margins[2] - 20 / 25.4) < 0.001)
    assert.equal(canonical.results[0].result.gridlines, true)
    assert.equal(canonical.results[0].result.headings, false)
    assert.equal(canonical.results[0].result.header, '')
    assert.equal(canonical.results[0].result.first_header, '')
    assert.equal(canonical.results[1].result.values[1][4], 300)
    assert(canonical.results[1].result.values[0].every((value) => value == null || value === ''))
    await page.locator('summary[aria-label="Grid controls"]').click()
    await page.getByRole('checkbox', { name: 'Formula bar', exact: true }).click()
    await page.waitForFunction(() => JSON.parse(localStorage.getItem('ee-gridcraft-visibility') || '{}').formulaBar === false)
    await frame.evaluate(() => window.gridcraft.execute('home.insertRows', { rows: '2:2' }))
    await page.waitForFunction(() => window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1').finalCell?.row === 2)
    assert.equal(await page.evaluate(() => window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1').gridcraft.finalValue), 300)
    await frame.evaluate(() => window.gridcraft.execute('cell.set', { cell: 'A100', input: 'Continuation' }))
    await page.waitForFunction(() => window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1').gridcraft.layout.range === 'A1:E100')
    await frame.evaluate(async () => {
      await window.gridcraft.execute('view.pageBreakPreview')
      await window.gridcraft.execute('view.zoom', { percent: 45 })
      await window.gridcraft.execute('edit.goTo', { reference: 'A1' })
    })
    await frame.waitForFunction(async () => {
      const reply = await window.gridcraft.request('ui.inspect')
      return (reply?.result ?? reply).printLayout?.pageCount === 2
    }, undefined, { timeout: 12_000 })
    const pageBreak = (await inspect()).printLayout
    assert.equal(pageBreak.view, 'pageBreakPreview')
    const longSheet = await page.evaluate(() => window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1').gridcraft)
    const print = runNative({ workbook: longSheet.xlsxBase64, steps: [
      { command: 'pageLayout.pageSetup', params: { top: 20 / 25.4 + pageBreak.heightPt / 72 } },
      { command: 'file.printPreview', params: { sheets: 'active' } }
    ] })
    assert.equal(pageBreak.pageRanges[0], print.results[1].result.pageList[0].range)
    console.log('Normal view opens by default and embedded Page Layout and Print are disabled')

    const setPrintArea = async (range) => {
      await frame.evaluate((reference) => window.gridcraft.execute('edit.goTo', { reference }), range)
      await page.getByRole('button', { name: 'Set print area', exact: true }).click()
      await page.getByText(`Print area set to ${range}.`, { exact: true }).waitFor()
    }
    await frame.evaluate(async () => {
      for (const [cell, input] of Object.entries({
        C6: 'PrintedHeading', C7: 'SelectedStart', H23: 'SelectedEnd',
        C5: 'OutsideTop', B7: 'OutsideLeft', I7: 'OutsideRight', C101: 'OutsideBottom', K101: '=E3'
      })) await window.gridcraft.execute('cell.set', { cell, input })
      await window.gridcraft.execute('view.normal')
    })
    assert.equal((await inspect()).printLayout.view, 'normal')
    await setPrintArea('C6:H23')
    const cropped = await page.evaluate(() => window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1').gridcraft)
    assert.equal(cropped.layout.range, 'C6:H23')
    assert.equal(cropped.layout.titleRows, '6:6')
    const workbookPrint = runNative({ workbook: cropped.xlsxBase64, steps: [{ command: 'file.printPreview', params: { sheets: 'active' } }] })
    assert.deepEqual(workbookPrint.results[0].result.pageList.map((entry) => entry.range), ['C6:H23'])
    const waitForPrintBorder = (range) => frame.waitForFunction(async (expected) => {
      const reply = await window.gridcraft.request('ui.inspect')
      const layout = (reply?.result ?? reply).printLayout
      return layout?.view === 'pageBreakPreview' && layout.pageCount === 1 && layout.pageRanges[0] === expected
    }, range)
    await waitForPrintBorder('C6:H23')
    // The sheet can carry stale geometry even when the saved selection is correct.
    await frame.evaluate(() => window.gridcraft.execute('pageLayout.pageSetup', { printArea: 'A1:B7' }))
    await waitForPrintBorder('A1:B7')
    await setPrintArea('C6:H23')
    await waitForPrintBorder('C6:H23')
    await frame.evaluate(() => window.gridcraft.execute('edit.goTo', { reference: 'K101' }))
    await page.getByRole('button', { name: 'Fix Final Quantity' }).click()
    await page.getByText('Final quantity set to 300.').waitFor({ timeout: 15_000 })
    await setPrintArea('C6:H100')

    await frame.evaluate(async () => {
      await window.gridcraft.execute('range.setValues', {
        range: 'E6:E100', parse: false,
        values: Array.from({ length: 95 }, (_, index) => [`ROW${String(index + 6).padStart(3, '0')}`])
      })
      await window.gridcraft.execute('pageLayout.printGridlines', { on: false })
      // A workbook saved before this update can still have printed headings enabled.
      await window.gridcraft.execute('pageLayout.printHeadings', { on: true })
      await window.gridcraft.execute('edit.goTo', { reference: 'H100' })
      await window.gridcraft.request('ui.edit.begin', { text: 'Last measurement row' })
    })
    await page.getByRole('button', { name: 'Print Preview', exact: true }).click()
    const preview = page.getByRole('region', { name: 'Item print preview' })
    const firstPage = preview.getByAltText('Print page 1')
    await firstPage.waitFor({ timeout: 30_000 })
    await page.getByRole('combobox', { name: 'Paper size' }).selectOption('A3')
    await page.getByRole('combobox', { name: 'Page orientation' }).selectOption('landscape')
    await page.getByRole('combobox', { name: 'Page margins' }).selectOption('Narrow')
    await page.waitForFunction(() => document.querySelector('.gridcraft-pdf-preview img')?.naturalWidth > 0, undefined, { timeout: 30_000 })
    const widthAt100 = await firstPage.evaluate((image) => image.naturalWidth)
    await page.getByRole('combobox', { name: 'Preview zoom' }).selectOption('200')
    await page.waitForFunction((width) => document.querySelector('.gridcraft-pdf-preview img')?.naturalWidth > width, widthAt100)
    await page.getByRole('button', { name: 'PDF', exact: true }).click()
    const previewOutput = await page.evaluate(async () => {
      const { base64, filename } = window.exportedItemPdf
      const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))
      const pdf = await window.ee.getDocument({ data: bytes, isEvalSupported: false }).promise
      try {
        const pages = []
        for (let number = 1; number <= pdf.numPages; number += 1) {
          const page = await pdf.getPage(number)
          const { width, height } = page.getViewport({ scale: 1 })
          const { items } = await page.getTextContent()
          const title = items.find((item) => item.str === 'IRR-CAW-1-1')
          pages.push({ width, height, titleLeft: title?.transform[4], text: items.map((item) => item.str).join(' ') })
        }
        return { filename, matchesPreview: base64 === window.previewedItemPdf, pages }
      } finally {
        await pdf.destroy()
      }
    })
    assert.equal(previewOutput.filename, 'IRR-CAW-1-1.pdf')
    assert(previewOutput.matchesPreview, 'the displayed PDF is the file that was downloaded')
    assert(previewOutput.pages.length > 1)
    assert(previewOutput.pages.every(({ width, height }) => Math.abs(width - 1190.55) < 0.1 && Math.abs(height - 841.89) < 0.1))
    assert.match(previewOutput.pages[0].text, /Excavation in\s+all kinds of soil/)
    assert.doesNotMatch(previewOutput.pages[0].text, /\bC\s+D\s+E\s+F\s+G\s+H\b/, 'worksheet headings stay out of the PDF')
    assert(Math.abs(previewOutput.pages[0].titleLeft - 10 / 25.4 * 72) < 0.1, 'the Typst master uses the selected margins')
    assert(previewOutput.pages.slice(1).every(({ text }) => !text.includes('IRR-CAW-1-1')))
    assert(previewOutput.pages.every(({ text }) => text.includes('PrintedHeading') && !text.includes('Outside')))
    assert.match(previewOutput.pages[0].text, /SelectedStart/)
    assert.match(previewOutput.pages.at(-1).text, /Last measurement row/)
    const printedRows = previewOutput.pages.map(({ text }, index) => {
      const rows = [...text.matchAll(/\bROW(\d{3})\b/g)].map(([, row]) => Number(row))
      if (index > 0) assert.equal(rows.shift(), 6, 'the selected title row repeats on continuation pages')
      return rows
    })
    assert.deepEqual(printedRows.flat(), Array.from({ length: 95 }, (_, index) => index + 6))
    await page.getByRole('button', { name: 'Back to editing' }).click()
    assert.equal(await preview.count(), 0)
    const savedSettings = await frame.evaluate(async () => {
      const reply = await window.gridcraft.execute('pageLayout.pageSetup')
      return reply?.result ?? reply
    })
    assert.equal(savedSettings.paper, 'A3')
    assert.equal(savedSettings.orientation, 'Landscape')
    assert(savedSettings.margins.slice(0, 4).every((margin) => Math.abs(margin - 10 / 25.4) < 0.001))
    assert.equal(savedSettings.gridlines, false)
    assert.equal(savedSettings.headings, false)
    const pdfRanges = printedRows.slice(0, 2).map((rows) => `C${rows[0]}:H${rows.at(-1)}`)
    const paged = (await inspect()).printLayout
    assert.deepEqual(paged.pageRanges, pdfRanges)
    assert.equal(paged.pageCount, previewOutput.pages.length)
    const selectedItem = await page.evaluate(() => window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1'))
    assert.equal(selectedItem.gridcraft.layout.printRange, 'C6:H100')
    assert.deepEqual(selectedItem.finalCell, { row: 100, column: 10 })
    assert.equal(selectedItem.gridcraft.finalValue, 300)
    await page.getByRole('button', { name: 'Excel', exact: true }).click()
    await page.waitForFunction(() => Boolean(window.exportedItemExcel), undefined, { timeout: 30_000 })
    const itemExcel = await page.evaluate(() => window.exportedItemExcel)
    assertRichDescription(itemExcel)
    const openedItem = runNative({ workbook: itemExcel, steps: [
      { command: 'document.inspect' },
      { command: 'sheet.read', params: { range: 'C6:C6' } }
    ] })
    const quantity = openedItem.results[0].result.names.find((name) => name.name === '_EEstimateFinalQuantity')
    assert(quantity, 'item export keeps the fixed final quantity name')
    const fixedCell = /\$K\$(\d+)$/.exec(quantity.refersTo)
    assert(Number(fixedCell?.[1]) > 101, 'export description shifts the whole sheet, including cells outside the print range')
    assert.deepEqual(runNative({ workbook: itemExcel, steps: [
      { command: 'sheet.read', params: { range: `K${fixedCell[1]}` } }
    ] }).results[0].result.values, [[300]])
    assert.equal(openedItem.results[1].result.values[0][0], metadata.itemCode)
    await frame.evaluate(() => window.gridcraft.execute('view.normal'))
    assert.equal((await inspect()).printLayout.view, 'normal')
    await page.getByRole('button', { name: 'Automatic print area', exact: true }).click()
    await page.waitForFunction(() => {
      const { layout } = window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1').gridcraft
      return !layout.printRange && layout.range === 'A1:K101' && layout.titleRows === '1:1'
    })
    console.log('Set print area opens Page Break Preview with the same ranges and page breaks as the PDF')

    await page.evaluate(() => window.ee.useStore.getState().openSettings('detail-item-1'))
    const settings = page.getByRole('dialog')
    assert.equal(await settings.locator('[data-tour="settings-editor-type"] option:checked').textContent(), 'Spreadsheet (GridCraft)')
    await settings.getByLabel('Paper Size').selectOption('Legal')
    await settings.getByLabel('Orientation').selectOption('portrait')
    await settings.getByRole('button', { name: 'Save', exact: true }).click()
    await page.waitForFunction(() => {
      const item = window.ee.findNode(window.ee.useStore.getState().project.root, 'detail-item-1')
      return item.gridcraft.layout.pageSize === 'Legal' && item.gridcraft.layout.orientation === 'portrait'
    })
    const appliedGeometry = await frame.evaluate(async () => {
      const reply = await window.gridcraft.execute('pageLayout.pageSetup')
      const setup = reply?.result ?? reply
      return [setup.paper, setup.orientation]
    })
    assert.deepEqual(appliedGeometry, ['Legal', 'Portrait'])
    console.log('Item Settings changes the paper and orientation of the GridCraft workbook')

    const outcome = await page.evaluate(async (first) => {
      const { prepareGridCraftWorkbook, planGridCraftDetailSheets, renderGridCraftItemPdf, appendGridCraftItemDetails, applyGridCraftDetails, PDFDocument, getDocument, rgb } = window.ee
      const project = window.ee.useStore.getState().project
      const run = window.nativeGridCraftForTest
      const set = (cell, input, sheet) => ({ command: 'cell.set', params: { cell, input: String(input), sheet } })
      const earlier = await run({ save: true, steps: [
        { command: 'sheet.rename', params: { name: 'Measurements' } },
        set('A1', 'Old item title'), set('A2', 'Old item description'),
        set('A3', 'Chainage'), set('B4', 15), set('E4', '=$B$4*2'),
        { command: 'formulas.defineName', params: { name: '_EEstimateMeasurementHeader', scope: 'Workbook', refersTo: '=Measurements!$A$1:$E$2' } },
        { command: 'formulas.defineName', params: { name: '_EEstimateFinalQuantity', scope: 'Workbook', refersTo: '=Measurements!$E$4' } }
      ] })
      const migrated = await prepareGridCraftWorkbook({ ...first, finalCell: { row: 3, column: 4 }, gridcraft: {
        xlsxBase64: earlier.workbook, finalValue: 30, layout: {
          sheet: 'Measurements', range: 'A1:E4', printRange: 'A3:E4', titleRows: '3:3', orientation: 'portrait',
          margins: { top: 20 / 25.4, right: 15 / 25.4, bottom: 20 / 25.4, left: 25 / 25.4 }, headerRows: 2, headerHeightPt: 50
        }
      } })
      const afterMigration = await run({ workbook: migrated.workbook, steps: [
        { command: 'sheet.read', params: { range: 'A1:E2', formulas: true } }
      ] })
      const makeItem = async (index, count, length) => {
        const node = { ...first, id: `test-${index}`, itemCode: `TEST-ITEM-${index}`, name: `TEST-ITEM-${index}` }
        const initial = await prepareGridCraftWorkbook(node)
        const steps = ['Chainage', 'Length', 'Width', 'Height', 'Quantity'].map((title, col) => set(`${'ABCDE'[col]}1`, title))
        steps.push({ command: 'home.bold', params: { range: 'A1:E1', on: true } })
        steps.push({ command: 'home.fontColor', params: { range: 'A1:E1', color: '#123456' } })
        for (let line = 1; line <= count; line++) {
          const row = line + 1
          steps.push(set(`A${row}`, `MARK${index}-${String(line).padStart(3, '0')}`), set(`B${row}`, length),
            set(`C${row}`, 2), set(`D${row}`, 1), set(`E${row}`, `='Measurements'!$B$2*C${row}*D${row}`))
        }
        const end = count + 2
        steps.push(set(`A${end}`, 'Total'), set(`E${end}`, `=SUM(E2:E${end - 1})`))
        const updated = await run({ workbook: initial.workbook, steps, save: true })
        const final = { ...node, finalCell: { row: end - 1, column: 4 }, gridcraft: { xlsxBase64: updated.workbook, finalValue: count * length * 2, layout: initial.layout } }
        const ready = await prepareGridCraftWorkbook(final)
        return { ...final, gridcraft: { ...final.gridcraft, xlsxBase64: ready.workbook, layout: ready.layout } }
      }
      const items = [await makeItem(1, 10, 15), await makeItem(2, 500, 6)]
      const alternate = (item, id, layout) => ({
        ...item, id, gridcraft: { ...item.gridcraft, layout: { ...item.gridcraft.layout, ...layout } }
      })
      const changedMargins = alternate(items[1], items[1].id, { margins: { top: 0.4, right: 0.4, bottom: 0.4, left: 0.4 } })
      const parts = {
        directNodes: [items[0], changedMargins], details: [null, null], headers: [],
        renderData: { abstract: items.map((item, index) => ({ sl: String(index + 1), rawQty: item.gridcraft.finalValue })) }
      }
      const detail = 'Detailed Estimate'
      const plans = await planGridCraftDetailSheets(detail, project, parts)
      if (plans.length !== 1) throw new Error('different item margins must share the same details tab')
      const [plan] = plans
      const mixed = await planGridCraftDetailSheets(detail, project, {
        ...parts, directNodes: [items[0], alternate(items[1], 'a3', { pageSize: 'A3' }), alternate(items[0], 'landscape', { orientation: 'landscape' })],
        details: [null, null, null]
      })
      const refs = plan.detailed.qtyRefs.map(({ r }) => r + 1)
      const headerSteps = plan.detailed.grid.cells.map((cell) => set(`${'ABCDE'[cell.c]}${cell.r + 1}`, cell.runs?.map((run) => run.text).join('') || cell.value, detail))
      const merges = plan.detailed.grid.merges.map((m) => ({ command: 'home.mergeCells', params: {
        range: `${'ABCDE'[m.c1]}${m.r1 + 1}:${'ABCDE'[m.c2]}${m.r2 + 1}`, sheet: detail
      } }))
      const initial = await run({ save: true, steps: [
        { command: 'sheet.rename', params: { name: 'Abstract' } },
        set('D1', `='Detailed Estimate'!E${refs[0]}`, 'Abstract'),
        set('D2', `='Detailed Estimate'!E${refs[1]}`, 'Abstract'),
        set('G1', '=D1*2', 'Abstract'), set('G2', '=D2*3', 'Abstract'),
        { command: 'home.insertSheet', params: { name: detail } },
        { command: 'home.columnWidth', params: { cols: 'A:E', width: 128, sheet: detail } },
        ...headerSteps, ...merges,
        { command: 'home.insertSheet', params: { name: 'Project rates' } },
        set('B1', 15, 'Project rates'), set('C1', '=B1*3', 'Project rates')
      ] })
      const merged = await applyGridCraftDetails(initial.workbook, [plan])
      const secondFirst = refs[0] + 2
      const qty = await run({ workbook: merged, steps: [
        { command: 'document.inspect' },
        { command: 'sheet.read', params: { range: 'D1:G2', sheet: 'Abstract' } },
        { command: 'sheet.read', params: { range: `E${secondFirst + 3}`, sheet: detail, formulas: true } },
        { command: 'sheet.read', params: { range: `A${secondFirst}:E${secondFirst + 1}`, sheet: detail } },
        { command: 'sheet.read', params: { range: 'C1', sheet: 'Project rates' } },
        set(`B${secondFirst + 3}`, 8, detail),
        { command: 'sheet.read', params: { range: 'D1:D2', sheet: 'Abstract' } }
      ] })

      const target = await PDFDocument.create()
      target.addPage([595.28, 841.89]).drawText('Component Abstract', { x: 70, y: 710, color: rgb(0, 0, 0) })
      await appendGridCraftItemDetails(target, items, project)
      const itemPdf = await renderGridCraftItemPdf(project, items[1])
      const single = await PDFDocument.load(Uint8Array.from(atob(itemPdf), (char) => char.charCodeAt(0)))
      const parsed = await getDocument({ data: await target.save(), isEvalSupported: false }).promise
      const pages = []
      let masterAboveGrid = false
      for (let i = 1; i <= parsed.numPages; i++) {
        const page = await parsed.getPage(i)
        const text = await page.getTextContent()
        if (i === 2) {
          const title = text.items.find((item) => item.str === 'TEST-ITEM-1')
          const body = text.items.find((item) => item.str === 'Chainage')
          masterAboveGrid = Boolean(title && body && title.transform[5] > body.transform[5])
        }
        pages.push(text.items.map((item) => item.str || '').join(' '))
      }
      await parsed.destroy()
      return {
        excel: qty.results, merged, combinedPages: pages, longItemPages: single.getPageCount(), secondFirst, masterAboveGrid,
        mixed: mixed.map(({ pageSize, detailed }) => ({
          name: detailed.name, pageSize, landscape: detailed.landscape, quantitySlots: detailed.qtyRefs.map(Boolean)
        })),
        migration: { layout: migrated.layout, finalCell: migrated.finalCell, finalValue: migrated.finalValue, values: afterMigration.results[0].result.values }
      }
    }, metadata)
    assert.equal(outcome.migration.values[0][0], 'Chainage')
    assert.equal(outcome.migration.values[1][4], '=$B$2*2')
    assert.deepEqual(outcome.migration.finalCell, { row: 1, column: 4 })
    assert.equal(outcome.migration.finalValue, 30)
    assert.equal(outcome.migration.layout.printRange, 'A1:E2')
    assert.equal(outcome.migration.layout.titleRows, '1:1')
    assert.equal(outcome.migration.layout.pageSize, 'A4')
    assertRichDescription(outcome.merged)
    assert.deepEqual(outcome.mixed, [
      { name: 'Details A4 Portrait', pageSize: 'A4', landscape: false, quantitySlots: [true, false, false] },
      { name: 'Details A3 Portrait', pageSize: 'A3', landscape: false, quantitySlots: [false, true, false] },
      { name: 'Details A4 Landscape', pageSize: 'A4', landscape: true, quantitySlots: [false, false, true] }
    ])
    const [sheets, abstract, formula, headers, unrelated, updated] = outcome.excel
      .filter((row) => row.command === 'sheet.read' || row.command === 'document.inspect').map((row) => row.result)
    assert.deepEqual(sheets.sheets.map((sheet) => sheet.name), ['Abstract', 'Detailed Estimate', 'Project rates'])
    assert(sheets.sheets[1].merges.includes(`A${outcome.secondFirst + 1}:E${outcome.secondFirst + 1}`))
    assert.deepEqual(abstract.values.map((row) => [row[0], row[3]]), [[300, 600], [6000, 18000]])
    assert.match(formula.values[0][0], new RegExp('\\$B\\$' + (outcome.secondFirst + 3)))
    assert.equal(headers.values[0][0], 'TEST-ITEM-2')
    assert.match(headers.values[1][0], /Excavation in all kinds of soil/)
    assert.equal(unrelated.values[0][0], 45)
    assert.deepEqual(updated.values, [[300], [8000]])
    assert.match(outcome.combinedPages[0], /Component Abstract/)
    assert.match(outcome.combinedPages[1], /TEST-ITEM-1/)
    assert.match(outcome.combinedPages[1], /TEST-ITEM-2/)
    assert(outcome.masterAboveGrid)
    assert(outcome.longItemPages > 1)
    assert(outcome.combinedPages.slice(1).every((page) => page.includes('Chainage')))
    const marks = outcome.combinedPages.join(' ').match(/MARK[12]-\d{3}/g) ?? []
    assert.equal(marks.length, 510)
    assert.equal(new Set(marks).size, 510)
    console.log(`Combined workbook formulas and ${outcome.combinedPages.length} PDF pages with all 510 measurement rows passed`)

    await checkItemSwitches(page, frame, itemExcel)
  } finally {
    await browser.close()
    await server.close()
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1 })
