import type { ProjectNode } from '../../types/project'
import { projectTreeIndex } from '../tree'
import { findSharedContentSource, findSharedPrintSource, workbookHasContent } from '../sharedSheet'

export function usesGridCraftMeasurement(item: ProjectNode): boolean {
  return item.kind === 'item' && !item.templateGenerated && item.itemEditorType !== 'document'
}

export function hasGridCraftMeasurements(item: ProjectNode): boolean {
  return usesGridCraftMeasurement(item) &&
    Boolean(item.gridcraft || item.finalCell || workbookHasContent(item.spreadsheet))
}

export function isMultiItemSheet(root: ProjectNode, item: ProjectNode): boolean {
  return !!item.sharedSheetId && (projectTreeIndex(root).shared.get(item.sharedSheetId)?.length ?? 0) > 1
}

export function resolveMeasurementSource(root: ProjectNode, item: ProjectNode): ProjectNode {
  if (!item.sharedSheetId) return item
  const members = projectTreeIndex(root).shared.get(item.sharedSheetId) ?? []
  const source = findSharedContentSource(root, item.sharedSheetId, members) ?? item
  const print = findSharedPrintSource(root, item.sharedSheetId, members)?.print ?? item.print
  return {
    ...item, print, spreadsheet: source.spreadsheet,
    gridcraft: source.gridcraft ? {
      ...source.gridcraft, quantityName: item.gridcraft?.quantityName, finalValue: item.gridcraft?.finalValue ?? null
    } : undefined
  }
}

export function componentGridCraftItems(node: ProjectNode, root = node): ProjectNode[] {
  return node.children.filter(usesGridCraftMeasurement)
    .map((item) => resolveMeasurementSource(root, item))
    .filter(hasGridCraftMeasurements)
}
