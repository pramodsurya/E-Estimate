import type { GridCraftDocument } from '../../types/project'

export type GridCraftWorkbookSource = string | { workbookRef: string }

export function workbookSource(document: GridCraftDocument): GridCraftWorkbookSource {
  if (document.workbookRef) return { workbookRef: document.workbookRef }
  if (document.xlsxBase64) return document.xlsxBase64
  throw new Error('This measurement workbook is missing its saved cells.')
}

export function encodeWorkbook(bytes: Uint8Array): string {
  const native = bytes as Uint8Array & { toBase64?(): string }
  if (native.toBase64) return native.toBase64()
  const chunks: string[] = []
  for (let i = 0; i < bytes.length; i += 0x8000) {
    chunks.push(String.fromCharCode(...bytes.subarray(i, i + 0x8000)))
  }
  return btoa(chunks.join(''))
}

export async function workbookBytes(source: GridCraftWorkbookSource): Promise<Uint8Array<ArrayBuffer>> {
  if (typeof source !== 'string') {
    const read = window.api.gridcraft.readWorkbook
    if (!read) throw new Error('The desktop workbook store is unavailable.')
    return new Uint8Array(await read(source.workbookRef))
  }
  const native = Uint8Array as typeof Uint8Array & { fromBase64?(text: string): Uint8Array<ArrayBuffer> }
  if (native.fromBase64) return native.fromBase64(source)
  const binary = atob(source)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < bytes.length; ++i) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export async function storeWorkbook(bytes: Uint8Array<ArrayBuffer>): Promise<Pick<GridCraftDocument, 'workbookRef' | 'xlsxBase64'>> {
  const store = window.api.gridcraft.storeWorkbook
  if (!store) return { xlsxBase64: encodeWorkbook(bytes) }
  // The bytes may belong to the iframe's JavaScript realm. Give Tauri a local binary view.
  const view = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  return { workbookRef: await store(view) }
}

export interface GridCraftStep {
  command: string
  params?: Record<string, unknown>
}

export interface GridCraftRunRequest {
  workbook?: GridCraftWorkbookSource
  sources?: Record<string, GridCraftWorkbookSource>
  steps: GridCraftStep[]
  save?: boolean
  pdfs?: string[]
}

export interface GridCraftRunResult {
  results: { command: string; result: unknown }[]
  workbook?: string
  pdfs: Record<string, string>
}

export async function runGridCraft(request: GridCraftRunRequest): Promise<GridCraftRunResult> {
  try {
    return await window.api.gridcraft.run(request)
  } catch (error) {
    throw new Error(typeof error === 'string' ? error : error instanceof Error ? error.message : 'GridCraft could not complete the request.')
  }
}
