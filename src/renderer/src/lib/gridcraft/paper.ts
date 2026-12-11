import type { PaperSize } from '../../types/project'

export const GRIDCRAFT_PAGE_SIZES = ['A4', 'A3', 'Letter', 'Legal'] as const satisfies readonly PaperSize[]
export const DEFAULT_GRIDCRAFT_PAGE_SIZE = GRIDCRAFT_PAGE_SIZES[0]
export type GridCraftPageSize = typeof GRIDCRAFT_PAGE_SIZES[number]

export function isGridCraftPageSize(paper: PaperSize | undefined): paper is GridCraftPageSize {
  return GRIDCRAFT_PAGE_SIZES.some((size) => size === paper)
}
