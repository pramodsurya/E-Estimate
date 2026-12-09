const assert = require('node:assert/strict')
const { loadTs } = require('./mcp/ts-loader.cjs')

async function main() {
  const { createTauriApi } = loadTs('src/renderer/src/lib/tauriApi.ts', {
    '@tauri-apps/api/core': { invoke: async (command, args) => ({ command, args }) },
    '@tauri-apps/api/event': {}
  })
  const api = createTauriApi()
  const data = { id: 'estimate' }
  const currentPath = '/estimates/estimate.eestimate'
  assert.deepEqual(await api.project.save(data, currentPath, 'Estimate'), {
    command: 'project_save', args: { payload: { data, currentPath, name: 'Estimate' } }
  })
  assert.deepEqual(await api.project.saveAs(data, 'Estimate'), {
    command: 'project_save_as', args: { payload: { data, name: 'Estimate' } }
  })
  assert.deepEqual(await api.export.pdf('', 'estimate.pdf', '/estimates', { sourcePath: '/temp/estimate.pdf' }), {
    command: 'export_pdf',
    args: { payload: { data: '', name: 'estimate.pdf', defaultPath: '/estimates', sourcePath: '/temp/estimate.pdf' } }
  })
  assert.deepEqual(await api.export.workbook('workbook-data', 'estimate.xlsx'), {
    command: 'export_workbook',
    args: { payload: { data: 'workbook-data', name: 'estimate.xlsx', defaultPath: undefined, sourcePath: undefined } }
  })
  console.log('Tauri project save and export bridges supply the required payloads')
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
