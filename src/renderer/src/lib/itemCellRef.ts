export interface ParsedCellRef {
  row: number
  column: number
}

/** Parses `C18` (tolerates `$C$18` and lowercase) into zero-based indices. */
export function parseCellA1(ref: string | null | undefined): ParsedCellRef | null {
  const match = typeof ref === 'string' ? ref.trim().match(/^\$?([A-Za-z]+)\$?(\d+)$/) : null
  if (!match) return null
  const letters = match[1].toUpperCase()
  let column = 0
  for (const ch of letters) column = column * 26 + (ch.charCodeAt(0) - 64)
  column -= 1
  const row = Number(match[2]) - 1
  if (!Number.isInteger(row) || row < 0 || column < 0 || row > 999999) return null
  return { row, column }
}
