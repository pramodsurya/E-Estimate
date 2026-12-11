import type { GridCell, GridRichRun } from '../excel-output/detailGrid'
import { cellToA1 } from '../finalNumber'
import { partXml, SHEET_NS, sheetPart, writePart } from './excelPackage'
import { readGridCraftCell } from './layout'
import { encodeWorkbook, workbookBytes, type GridCraftWorkbookSource } from './native'

export interface RichTextSource {
  workbook: GridCraftWorkbookSource
  sheet: string
  rowOffset?: number
}

interface SheetDescriptions {
  name: string
  cells: GridCell[]
  sources?: RichTextSource[]
}

function stringValue(element?: Element): string | undefined {
  if (!element) return undefined
  return Array.from(element.children, (child) => child.localName === 't' ? child.textContent
    : child.localName === 'r' ? child.getElementsByTagNameNS(SHEET_NS, 't')[0]?.textContent : '')
    .join('').replace(/_x([0-9a-f]{4})_/gi, (_, code) => String.fromCharCode(Number.parseInt(code, 16)))
}

function cellText(cell: Element, shared: HTMLCollectionOf<Element> | undefined): string | undefined {
  if (cell.getElementsByTagNameNS(SHEET_NS, 'f').length) return undefined
  if (cell.getAttribute('t') === 'inlineStr') return stringValue(cell.getElementsByTagNameNS(SHEET_NS, 'is')[0])
  if (cell.getAttribute('t') === 's') {
    const index = cell.getElementsByTagNameNS(SHEET_NS, 'v')[0]?.textContent
    return index == null ? undefined : stringValue(shared?.[Number(index)])
  }
  return undefined
}

function setRichText(cell: Element, runs: GridRichRun[]): void {
  const doc = cell.ownerDocument
  const text = doc.createElementNS(SHEET_NS, 'is')
  for (const { text: value, style } of runs) {
    if (!value) continue
    const run = doc.createElementNS(SHEET_NS, 'r')
    const properties = doc.createElementNS(SHEET_NS, 'rPr')
    if (style.fontName) {
      const font = doc.createElementNS(SHEET_NS, 'rFont')
      font.setAttribute('val', style.fontName)
      properties.append(font)
    }
    if (style.bold) properties.append(doc.createElementNS(SHEET_NS, 'b'))
    if (style.italic) properties.append(doc.createElementNS(SHEET_NS, 'i'))
    if (style.strike) properties.append(doc.createElementNS(SHEET_NS, 'strike'))
    if (style.colorRgb) {
      const color = doc.createElementNS(SHEET_NS, 'color')
      color.setAttribute('rgb', `FF${style.colorRgb}`)
      properties.append(color)
    }
    if (style.sizePt) {
      const size = doc.createElementNS(SHEET_NS, 'sz')
      size.setAttribute('val', String(style.sizePt))
      properties.append(size)
    }
    if (style.underline) properties.append(doc.createElementNS(SHEET_NS, 'u'))
    if (properties.childElementCount) run.append(properties)
    const content = doc.createElementNS(SHEET_NS, 't')
    content.setAttributeNS('http://www.w3.org/XML/1998/namespace', 'xml:space', 'preserve')
    // SpreadsheetML uses _xHHHH_ escapes for characters XML cannot store.
    content.textContent = value.replace(/_x[0-9a-f]{4}_|[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/gi, (match) =>
      match.length === 1 ? `_x${match.charCodeAt(0).toString(16).padStart(4, '0')}_` : `_x005f_${match.slice(1)}`
    )
    run.append(content)
    text.append(run)
  }
  cell.setAttribute('t', 'inlineStr')
  cell.replaceChildren(text)
}

/** Restore editable rich text after the spreadsheet engine saves the workbook. */
export async function restoreExcelRichText(
  workbook: string,
  sheets: SheetDescriptions[]
): Promise<string> {
  if (!sheets.some(({ cells, sources }) => sources?.length || cells.some((cell) => cell.runs?.length))) return workbook
  return encodeWorkbook(await writeExcelRichText(await workbookBytes(workbook), sheets))
}

/** Keep the original inline formatting when GridCraft rewrites an unchanged description as a shared string. */
export async function writeExcelRichText(
  workbook: Uint8Array<ArrayBuffer>, sheets: SheetDescriptions[]
): Promise<Uint8Array<ArrayBuffer>> {
  const descriptions = sheets.map(({ name, cells, sources }) => ({
    name,
    cells: cells.filter((cell) => !cell.formula && cell.runs?.some((run) => run.text)),
    sources
  })).filter(({ cells, sources }) => cells.length || sources?.length)
  if (!descriptions.length) return workbook

  const { unzipSync, zipSync } = await import('fflate')
  const parts = unzipSync(workbook)
  const stringPart = 'xl/sharedStrings.xml'
  const shared = descriptions.some(({ sources }) => sources?.length) && parts[stringPart]
    ? partXml(parts, stringPart).getElementsByTagNameNS(SHEET_NS, 'si') : undefined
  let updated = false
  for (const { name, cells, sources } of descriptions) {
    const path = sheetPart(parts, name)
    const sheet = partXml(parts, path)
    const pending = new Map(cells.map(({ r, c, runs }) => [cellToA1(r, c), runs!]))
    const preserved = new Map<string, { inline: Element; text: string }>()
    for (const source of sources ?? []) {
      const bytes = await workbookBytes(source.workbook)
      const metadata = unzipSync(bytes, { filter: ({ name }) => name === 'xl/workbook.xml' || name === 'xl/_rels/workbook.xml.rels' })
      const originalPath = sheetPart(metadata, source.sheet)
      const original = partXml(unzipSync(bytes, { filter: ({ name }) => name === originalPath }), originalPath)
      for (const cell of original.getElementsByTagNameNS(SHEET_NS, 'c')) {
        const inline = cell.getElementsByTagNameNS(SHEET_NS, 'is')[0]
        const address = readGridCraftCell(cell.getAttribute('r') ?? '')
        if (address && inline?.getElementsByTagNameNS(SHEET_NS, 'r').length) {
          preserved.set(cellToA1(address.row + (source.rowOffset ?? 0), address.column), { inline, text: stringValue(inline)! })
        }
      }
    }
    let changed = false
    for (const cell of sheet.getElementsByTagNameNS(SHEET_NS, 'c')) {
      const address = cell.getAttribute('r') ?? ''
      const runs = pending.get(address)
      const original = preserved.get(address)
      if (runs) {
        setRichText(cell, runs)
        pending.delete(address)
        changed = true
      } else if (original && cellText(cell, shared) === original.text) {
        cell.setAttribute('t', 'inlineStr')
        cell.replaceChildren(sheet.importNode(original.inline, true))
        changed = true
      }
      if (original) preserved.delete(address)
      if (!pending.size && !preserved.size) break
    }
    if (pending.size) throw new Error(`Excel could not format the description at ${name}!${pending.keys().next().value}.`)
    if (changed) {
      writePart(parts, path, sheet)
      updated = true
    }
  }
  return updated ? zipSync(parts, { level: 3 }) : workbook
}
