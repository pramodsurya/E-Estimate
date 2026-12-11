export const SHEET_NS = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
export const REL_NS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
export const PACKAGE_REL_NS = 'http://schemas.openxmlformats.org/package/2006/relationships'

export type ExcelParts = Record<string, Uint8Array>

export function relationPart(path: string): string {
  const slash = path.lastIndexOf('/') + 1
  return `${path.slice(0, slash)}_rels/${path.slice(slash)}.rels`
}

export function resolvePart(path: string, target: string): string {
  const root = 'https://workbook.invalid/'
  const resolved = new URL(target, root + path)
  if (resolved.origin + '/' !== root || resolved.search || resolved.hash) {
    throw new Error(`Invalid Excel relationship in '${path}'.`)
  }
  return resolved.pathname.slice(1)
}

export function partXml(parts: ExcelParts, path: string): Document {
  const bytes = parts[path]
  if (!bytes) throw new Error(`Excel part '${path}' could not be read.`)
  const doc = new DOMParser().parseFromString(new TextDecoder().decode(bytes), 'application/xml')
  if (doc.querySelector('parsererror')) throw new Error(`Excel part '${path}' contains invalid XML.`)
  return doc
}

export function writePart(parts: ExcelParts, path: string, doc: Document): void {
  parts[path] = new TextEncoder().encode(new XMLSerializer().serializeToString(doc))
}

export function sheetPart(parts: ExcelParts, name: string): string {
  const path = 'xl/workbook.xml'
  const book = partXml(parts, path)
  const sheet = Array.from(book.getElementsByTagNameNS(SHEET_NS, 'sheet')).find((sheet) => sheet.getAttribute('name') === name)
  const id = sheet?.getAttributeNS(REL_NS, 'id')
  const relationships = partXml(parts, relationPart(path))
  const target = Array.from(relationships.getElementsByTagNameNS('*', 'Relationship'))
    .find((relationship) => relationship.getAttribute('Id') === id)?.getAttribute('Target')
  if (!target) throw new Error(`Excel could not find worksheet '${name}'.`)
  return resolvePart(path, target)
}
