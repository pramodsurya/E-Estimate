import initSqlJs from 'sql.js'
import wasmUrl from 'sql.js/dist/sql-wasm-browser.wasm?url'
import type { EestimateProject, ProjectNode } from '../../types/project'
import { encodeWorkbook } from './native'

// Browsers can save a self-contained JSON copy even after the original file handle closes.
export async function readDesktopProject(file: File): Promise<EestimateProject> {
  const SQL = await initSqlJs({ locateFile: () => wasmUrl })
  const db = new SQL.Database(new Uint8Array(await file.arrayBuffer()))
  try {
    if (db.exec('PRAGMA application_id')[0]?.values[0][0] !== 0x45455354 ||
        db.exec('PRAGMA user_version')[0]?.values[0][0] !== 1) throw new Error('Unsupported E-Estimate project format.')
    const json = db.exec('SELECT json FROM project WHERE id=1')[0]?.values[0][0]
    if (typeof json !== 'string') throw new Error('Missing E-Estimate project details.')
    const project = JSON.parse(json) as EestimateProject
    const encoded = new Map<string, string>()
    const read = db.prepare('SELECT xlsx FROM workbooks WHERE id=?')
    function expand(node: ProjectNode): void {
      const doc = node.gridcraft
      if (doc?.workbookRef) {
        const key = doc.workbookRef
        let base64 = encoded.get(key)
        if (base64 === undefined) {
          read.bind([key])
          if (!read.step()) throw new Error('The project is missing a measurement workbook.')
          const bytes = read.get()[0]
          if (!(bytes instanceof Uint8Array)) throw new Error('Invalid measurement workbook.')
          base64 = encodeWorkbook(bytes)
          encoded.set(key, base64)
          read.reset()
        }
        doc.xlsxBase64 = base64
        delete doc.workbookRef
      }
      node.children?.forEach(expand)
    }
    try { expand(project.root) } finally { read.free() }
    return project
  } finally {
    db.close()
  }
}
