let activeEditor: (() => Promise<void>) | undefined

export function registerGridCraftEditor(flush: () => Promise<void>): () => void {
  activeEditor = flush
  return () => {
    if (activeEditor === flush) activeEditor = undefined
  }
}

export function hasPendingGridCraftEdits(): boolean {
  // A cell can be in edit mode before GridCraft sends its dirty notification.
  return activeEditor !== undefined
}

export async function flushGridCraftEditor(): Promise<void> {
  await activeEditor?.()
}
