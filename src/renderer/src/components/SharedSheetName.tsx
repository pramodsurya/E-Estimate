import { useEffect, useRef, useState } from 'react'
import { Pencil } from 'lucide-react'
import { useStore } from '../store/useStore'

export function SharedSheetName({ id, name, count }: { id: string; name: string; count?: number }): JSX.Element {
  const [editing, setEditing] = useState(false)
  if (editing) return <RenameInput initial={name} label="Shared sheet name" onCancel={() => setEditing(false)}
    onCommit={(value) => {
      useStore.getState().renameSharedSheet(id, value)
      setEditing(false)
    }} />
  return <>
    <span className={count === undefined ? 'et-title' : 'node-label'} title={name}
      onDoubleClick={(event) => { event.stopPropagation(); setEditing(true) }}>
      {name}{count === undefined ? '' : ` (${count})`}
    </span>
    <span className={count === undefined ? undefined : 'node-actions'}>
      <button type="button" className="node-iconbtn" title="Rename shared sheet" aria-label={`Rename ${name}`}
        onClick={(event) => { event.stopPropagation(); setEditing(true) }}><Pencil size={13} /></button>
    </span>
  </>
}

export function RenameInput({
  initial,
  label,
  onCommit,
  onCancel
}: {
  initial: string
  label?: string
  onCommit: (v: string) => void
  onCancel: () => void
}): JSX.Element {
  const ref = useRef<HTMLInputElement>(null)
  const done = useRef(false)
  const [value, setValue] = useState(initial)

  useEffect(() => {
    ref.current?.focus()
    ref.current?.select()
  }, [])

  const commit = (): void => {
    if (done.current) return
    done.current = true
    onCommit(value)
  }

  return (
    <input
      ref={ref}
      className="rename-input"
      aria-label={label}
      value={value}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onChange={(e) => setValue(e.target.value)}
      onKeyDown={(e) => {
        if (e.key === 'Enter') commit()
        else if (e.key === 'Escape') {
          done.current = true
          onCancel()
        }
      }}
      onBlur={commit}
    />
  )
}
