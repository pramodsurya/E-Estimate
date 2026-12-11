import {
  PACKAGE_REL_NS, REL_NS, SHEET_NS, partXml, relationPart, resolvePart, sheetPart, writePart, type ExcelParts
} from './excelPackage'
import { encodeWorkbook, workbookBytes } from './native'

const CONTENT_TYPES = '[Content_Types].xml'
const STYLES_PART = 'xl/styles.xml'
const CONTENT_NS = 'http://schemas.openxmlformats.org/package/2006/content-types'
const DRAWING_NS = 'http://schemas.openxmlformats.org/drawingml/2006/spreadsheetDrawing'
const TABLE_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.table+xml'
const DRAWING_TYPE = 'application/vnd.openxmlformats-officedocument.drawing+xml'

export interface ExcelObjectSource {
  workbook: string
  sheet: string
  label: string
  rowOffset: number
  drawings: boolean
  tables: boolean
}

function relationships(parts: ExcelParts, path: string): Document {
  const rels = relationPart(path)
  return parts[rels] ? partXml(parts, rels) : document.implementation.createDocument(PACKAGE_REL_NS, 'Relationships')
}

function getRelationship(rels: Document, id: string | null): Element {
  const relationship = Array.from(rels.documentElement.children).find((entry) => entry.getAttribute('Id') === id)
  if (!relationship) throw new Error('A workbook object is missing its Excel relationship.')
  return relationship
}

function relatedPart(rels: Document, path: string, child: Element): string {
  const relationship = getRelationship(rels, child.getAttributeNS(REL_NS, 'id'))
  const target = relationship.getAttribute('Target')
  if (!target || relationship.getAttribute('TargetMode') === 'External') throw new Error('A worksheet object must be stored in its workbook.')
  return resolvePart(path, target)
}

function addRelationship(rels: Document, type: string, target: string, external = false): string {
  const root = rels.documentElement
  const existing = Array.from(root.children)
  const ids = new Set(existing.map((entry) => entry.getAttribute('Id')))
  let index = ids.size + 1
  while (ids.has(`rId${index}`)) index++
  const id = `rId${index}`
  const relationship = rels.createElementNS(PACKAGE_REL_NS, 'Relationship')
  relationship.setAttribute('Id', id)
  relationship.setAttribute('Type', type)
  relationship.setAttribute('Target', external ? target : `/${target}`)
  if (external) relationship.setAttribute('TargetMode', 'External')
  root.append(relationship)
  return id
}

function contentType(types: Document, path: string): string {
  const entries = Array.from(types.documentElement.children)
  const extension = path.split('.').at(-1)?.toLowerCase()
  const match = entries.find((entry) => entry.getAttribute('PartName') === `/${path}`) ??
    entries.find((entry) => entry.getAttribute('Extension')?.toLowerCase() === extension)
  const type = match?.getAttribute('ContentType')
  if (!type) throw new Error(`Excel object '${path}' has no content type.`)
  return type
}

function addContentType(types: Document, path: string, type: string): void {
  const entry = types.createElementNS(CONTENT_NS, 'Override')
  entry.setAttribute('PartName', `/${path}`)
  entry.setAttribute('ContentType', type)
  types.documentElement.append(entry)
}

function availablePart(parts: ExcelParts, path: string): string {
  const dot = path.lastIndexOf('.')
  let available = path
  for (let i = 2; parts[available] || parts[relationPart(available)]; i++) {
    available = `${path.slice(0, dot)}-${i}${path.slice(dot)}`
  }
  return available
}

function insertSpreadsheetElement(doc: Document, name: string, before: string[]): Element {
  const node = doc.createElementNS(SHEET_NS, name)
  const root = doc.documentElement
  root.insertBefore(node, Array.from(root.children).find((child) => before.includes(child.localName)) ?? null)
  return node
}

function copyDrawing(
  source: ExcelParts, sourcePath: string, sourceTypes: Document,
  output: ExcelParts, targetPath: string, targetTypes: Document, rowOffset: number
): void {
  const input = partXml(source, sourcePath)
  const drawing = output[targetPath] ? partXml(output, targetPath) : document.implementation.createDocument(DRAWING_NS, 'xdr:wsDr')
  const sourceRels = relationships(source, sourcePath)
  const targetRels = relationships(output, targetPath)
  const copiedParts = new Map<string, string>()

  function copyPart(path: string): string {
    const copied = copiedParts.get(path)
    if (copied) return copied
    const bytes = source[path]
    if (!bytes || !/^xl\/(?:charts|media|embeddings)\//i.test(path)) {
      throw new Error(`GridCraft could not carry over Excel object part '${path}'.`)
    }
    const next = availablePart(output, path)
    copiedParts.set(path, next)
    output[next] = bytes
    addContentType(targetTypes, next, contentType(sourceTypes, path))
    const relPath = relationPart(path)
    if (source[relPath]) {
      const rels = partXml(source, relPath)
      for (const rel of rels.documentElement.children) {
        const target = rel.getAttribute('Target')
        if (!target) throw new Error(`Excel relationship in '${path}' has no target.`)
        if (rel.getAttribute('TargetMode') !== 'External') rel.setAttribute('Target', `/${copyPart(resolvePart(path, target))}`)
      }
      writePart(output, relationPart(next), rels)
    }
    return next
  }

  const ids = new Map<string, string>()
  const objectIds = new Map<string, string>()
  let nextId = 1
  for (const node of drawing.getElementsByTagNameNS(DRAWING_NS, 'cNvPr')) nextId = Math.max(nextId, Number(node.getAttribute('id')) + 1)
  const anchors = Array.from(input.documentElement.children, (anchor) => drawing.importNode(anchor, true))
  for (const anchor of anchors) {
    // GridCraft's row insertion leaves objects with absolute positioning where they were.
    if (anchor.getAttribute('editAs') === 'absolute' && rowOffset) {
      for (const row of anchor.getElementsByTagNameNS(DRAWING_NS, 'row')) row.textContent = String(Number(row.textContent) + rowOffset)
    }
    for (const node of anchor.getElementsByTagNameNS(DRAWING_NS, 'cNvPr')) {
      const current = node.getAttribute('id')
      if (!current || current === '0') continue
      const next = String(nextId++)
      objectIds.set(current, next)
      node.setAttribute('id', next)
    }
  }
  for (const anchor of anchors) {
    for (const child of anchor.getElementsByTagName('*')) {
      const connected = objectIds.get(child.getAttribute('id') ?? '')
      if (connected && (child.localName === 'stCxn' || child.localName === 'endCxn')) child.setAttribute('id', connected)
      for (const attribute of child.attributes) {
        if (attribute.namespaceURI !== REL_NS) continue
        const sourceId = attribute.value
        let id = ids.get(sourceId)
        if (!id) {
          const rel = getRelationship(sourceRels, sourceId)
          const external = rel.getAttribute('TargetMode') === 'External'
          const target = rel.getAttribute('Target')
          const type = rel.getAttribute('Type')
          if (!target || !type) throw new Error('A drawing relationship is incomplete.')
          id = addRelationship(targetRels, type, external ? target : copyPart(resolvePart(sourcePath, target)), external)
          ids.set(sourceId, id)
        }
        attribute.value = id
      }
    }
    drawing.documentElement.append(anchor)
  }
  writePart(output, targetPath, drawing)
  if (targetRels.documentElement.childElementCount) writePart(output, relationPart(targetPath), targetRels)
}

function copyTableDifferentialStyles(table: Document, source: ExcelParts, output: ExcelParts): void {
  const formats = Array.from(table.getElementsByTagName('*')).flatMap((element) =>
    Array.from(element.attributes).filter((attribute) => /dxfId$/i.test(attribute.localName)))
  if (!formats.length) return
  const sourceStyles = partXml(source, STYLES_PART).getElementsByTagNameNS(SHEET_NS, 'dxf')
  const targetStyles = partXml(output, STYLES_PART)
  const targetFormats = targetStyles.getElementsByTagNameNS(SHEET_NS, 'dxfs')[0] ??
    insertSpreadsheetElement(targetStyles, 'dxfs', ['tableStyles', 'colors', 'extLst'])
  const ids = new Map<number, number>()
  for (const format of formats) {
    const id = Number(format.value)
    let next = ids.get(id)
    if (next === undefined) {
      const style = sourceStyles[id]
      if (!style) throw new Error(`An Excel table refers to missing formatting ${id}.`)
      next = targetFormats.childElementCount
      targetFormats.append(targetStyles.importNode(style, true))
      ids.set(id, next)
    }
    format.value = String(next)
  }
  targetFormats.setAttribute('count', String(targetFormats.childElementCount))
  writePart(output, STYLES_PART, targetStyles)
}

/** Carry the drawing and table parts of the native, row-shifted measurement sheet into its new workbook. */
export async function transferExcelObjects(workbook: string, sources: ExcelObjectSource[]): Promise<string> {
  const { unzipSync, zipSync } = await import('fflate')
  const output = unzipSync(await workbookBytes(workbook))
  const types = partXml(output, CONTENT_TYPES)
  const book = partXml(output, 'xl/workbook.xml')
  const names = new Set(Array.from(book.getElementsByTagNameNS(SHEET_NS, 'definedName'), (entry) => entry.getAttribute('name')?.toLowerCase()))
  let nextTableId = 1
  for (const type of types.documentElement.children) {
    if (type.getAttribute('ContentType') !== TABLE_TYPE) continue
    const path = type.getAttribute('PartName')?.slice(1)
    if (!path) continue
    const table = partXml(output, path).documentElement
    nextTableId = Math.max(nextTableId, Number(table.getAttribute('id')) + 1)
    names.add(table.getAttribute('displayName')?.toLowerCase())
    names.add(table.getAttribute('name')?.toLowerCase())
  }

  for (const { workbook: incoming, sheet, label, rowOffset, drawings, tables } of sources) {
    const source = unzipSync(await workbookBytes(incoming))
    const inputPath = sheetPart(source, sheet)
    const input = partXml(source, inputPath)
    const inputRels = relationships(source, inputPath)
    const outputPath = sheetPart(output, sheet)
    const target = partXml(output, outputPath)
    const outputRels = relationships(output, outputPath)

    if (drawings) {
      const drawing = input.getElementsByTagNameNS(SHEET_NS, 'drawing')[0]
      if (!drawing) throw new Error(`GridCraft could not read the drawings on ${label}.`)
      const from = relatedPart(inputRels, inputPath, drawing)
      const existing = target.getElementsByTagNameNS(SHEET_NS, 'drawing')[0]
      const to = existing ? relatedPart(outputRels, outputPath, existing) : availablePart(output, 'xl/drawings/drawing1.xml')
      if (!existing) {
        addContentType(types, to, DRAWING_TYPE)
        const child = insertSpreadsheetElement(target, 'drawing', ['legacyDrawing', 'legacyDrawingHF', 'picture', 'oleObjects', 'controls', 'webPublishItems', 'tableParts', 'extLst'])
        child.setAttributeNS(REL_NS, 'r:id', addRelationship(outputRels, `${REL_NS}/drawing`, to))
      }
      copyDrawing(source, from, partXml(source, CONTENT_TYPES), output, to, types, rowOffset)
    }

    if (tables) {
      const originals = input.getElementsByTagNameNS(SHEET_NS, 'tablePart')
      if (!originals.length) throw new Error(`GridCraft could not read the tables on ${label}.`)
      const tableParts = target.getElementsByTagNameNS(SHEET_NS, 'tableParts')[0] ?? insertSpreadsheetElement(target, 'tableParts', ['extLst'])
      for (const tablePart of originals) {
        const table = partXml(source, relatedPart(inputRels, inputPath, tablePart))
        const root = table.documentElement
        const name = root.getAttribute('displayName')
        const internal = root.getAttribute('name') ?? name
        if (!name || !internal) throw new Error(`An Excel table on ${label} is missing its name.`)
        if (names.has(name.toLowerCase()) || names.has(internal.toLowerCase())) {
          throw new Error(`“${name}” on ${label} conflicts with another table or defined name. Rename it in GridCraft and merge again.`)
        }
        names.add(name.toLowerCase())
        names.add(internal.toLowerCase())
        const tableId = nextTableId++
        root.setAttribute('id', String(tableId))
        const to = availablePart(output, `xl/tables/table${tableId}.xml`)
        addContentType(types, to, TABLE_TYPE)
        copyTableDifferentialStyles(table, source, output)
        writePart(output, to, table)
        const child = target.createElementNS(SHEET_NS, 'tablePart')
        child.setAttributeNS(REL_NS, 'r:id', addRelationship(outputRels, `${REL_NS}/table`, to))
        tableParts.append(child)
      }
      tableParts.setAttribute('count', String(tableParts.childElementCount))
    }

    writePart(output, outputPath, target)
    writePart(output, relationPart(outputPath), outputRels)
  }
  writePart(output, CONTENT_TYPES, types)
  return encodeWorkbook(zipSync(output, { level: 3 }))
}
