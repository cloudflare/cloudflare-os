import { useState } from 'react'

// The details rail's per-browser choices, in localStorage: whether it is open beside the chat,
// and which of its cards the user collapsed.

const OPEN_KEY = 'gadgets:details-rail-open'
const COLLAPSED_KEY = 'gadgets:details-rail-collapsed-cards'

const read = (key: string): string | null => {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

const write = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {}
}

/** Whether the rail is open beside the chat while no pane is, remembered per browser; open by default. */
export const useDetailsRailOpen = () => {
  const [open, setOpen] = useState(() => read(OPEN_KEY) !== '0')
  const onOpenChange = (next: boolean) => {
    setOpen(next)
    write(OPEN_KEY, next ? '1' : '0')
  }
  return { open, onOpenChange }
}

const readCollapsed = (): ReadonlySet<string> => {
  try {
    const stored: unknown = JSON.parse(read(COLLAPSED_KEY) ?? '[]')
    return new Set(Array.isArray(stored) ? stored.filter(id => typeof id === 'string') : [])
  } catch {
    return new Set()
  }
}

/** Whether the card `id` is collapsed, remembered per browser across workspaces. */
export const useRailCardCollapsed = (id: string) => {
  const [collapsed, setCollapsed] = useState(() => readCollapsed().has(id))
  const onToggle = () => {
    const next = new Set(readCollapsed())
    if (collapsed) next.delete(id)
    else next.add(id)
    write(COLLAPSED_KEY, JSON.stringify([...next]))
    setCollapsed(!collapsed)
  }
  return { collapsed, onToggle }
}
