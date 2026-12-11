const fs = require('node:fs')
const { createHash, randomUUID } = require('node:crypto')

const applicationId = 0x45455354
const origins = new WeakMap()

function isDatabase(path) {
  if (!fs.existsSync(path)) return false
  const fd = fs.openSync(path, 'r')
  try {
    const header = Buffer.alloc(16)
    return fs.readSync(fd, header, 0, header.length, 0) === header.length && header.toString() === 'SQLite format 3\0'
  } finally { fs.closeSync(fd) }
}

function database(path, readOnly, create = false) {
  const { DatabaseSync } = require('node:sqlite')
  const db = new DatabaseSync(path, { readOnly })
  try {
    if (create) {
      db.exec(`PRAGMA application_id=${applicationId}; PRAGMA user_version=1;
        CREATE TABLE project(id INTEGER PRIMARY KEY CHECK(id=1), json TEXT NOT NULL);
        CREATE TABLE workbooks(id TEXT NOT NULL PRIMARY KEY, xlsx BLOB NOT NULL);`)
    } else if (db.prepare('PRAGMA application_id').get().application_id !== applicationId ||
               db.prepare('PRAGMA user_version').get().user_version !== 1) {
      throw new Error('Unsupported E-Estimate project format.')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function load(path, expand) {
  if (!isDatabase(path)) return expand(JSON.parse(fs.readFileSync(path, 'utf8')))
  const db = database(path, true)
  try {
    const project = expand(JSON.parse(db.prepare('SELECT json FROM project WHERE id=1').get().json))
    origins.set(project, path)
    return project
  } finally { db.close() }
}

function save(project, path, compact) {
  const data = compact(project)
  const existing = isDatabase(path)
  const origin = origins.get(project)
  if (!origin && !existing) {
    const text = JSON.stringify(data, (name, value) => {
      if (name === 'gridcraft' && value?.workbookRef && !value.xlsxBase64) {
        throw new Error('Load the original project before saving a copy of its measurement workbooks.')
      }
      return value
    }, 2)
    writeAtomically(path, (temp) => fs.writeFileSync(temp, text))
    return path
  }
  let source
  function update(target) {
    const db = database(target, false, !existing)
    try {
      db.exec('BEGIN IMMEDIATE')
      const present = new Set(db.prepare('SELECT id FROM workbooks').all().map((row) => row.id))
      const required = new Set()
      const insert = db.prepare('INSERT INTO workbooks(id,xlsx) VALUES (?,?)')
      // The normal case touches only the manifest. Copy workbook bytes on Save As.
      function entry(key, inline) {
        if (!/^[0-9a-f]{64}$/.test(key)) throw new Error('Invalid measurement workbook reference.')
        if (!present.has(key) && !required.has(key)) {
          let bytes = inline
          if (!bytes && origin) {
            source ??= database(origin, true)
            bytes = source.prepare('SELECT xlsx FROM workbooks WHERE id=?').get(key)?.xlsx
          }
          if (!bytes || createHash('sha256').update(bytes).digest('hex') !== key) throw new Error('Missing or damaged measurement workbook.')
          insert.run(key, bytes)
        }
        required.add(key)
      }
      const json = JSON.stringify(data, (name, value) => {
        if (name !== 'gridcraft' || !value) return value
        if (value.xlsxBase64) {
          const { xlsxBase64, ...doc } = value
          const bytes = Buffer.from(xlsxBase64, 'base64')
          doc.workbookRef = createHash('sha256').update(bytes).digest('hex')
          entry(doc.workbookRef, bytes)
          return doc
        }
        entry(value.workbookRef)
        return value
      })
      const remove = db.prepare('DELETE FROM workbooks WHERE id=?')
      for (const key of present) if (!required.has(key)) remove.run(key)
      db.prepare('INSERT OR REPLACE INTO project(id,json) VALUES(1,?)').run(json)
      db.exec('COMMIT')
    } finally { db.close() }
  }
  try {
    if (existing) update(path)
    else writeAtomically(path, update)
    origins.set(project, path)
    return path
  } finally { source?.close() }
}

function writeAtomically(path, write) {
  const temp = `${path}.${randomUUID()}.tmp`
  try {
    write(temp)
    fs.renameSync(temp, path)
  } finally { fs.rmSync(temp, { force: true }) }
}

module.exports = { load, save }
