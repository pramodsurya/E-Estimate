import { createContext } from 'react'
import type { ProjectNode } from '../../types/project'

export const SheetSelection = createContext<{
  ids: ReadonlySet<string>
  busy: boolean
  idFor(item?: ProjectNode): string | undefined
  toggle(id: string, includeActive?: boolean): void
  merge(id: string): void
  clear(): void
} | null>(null)
