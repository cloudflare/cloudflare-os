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

// Each card the user collapsed or expanded, by id: true for collapsed. Earlier builds stored an
// array of the collapsed ids, which reads the same.
const readCollapsed = (): Record<string, boolean> => {
  try {
    const stored: unknown = JSON.parse(read(COLLAPSED_KEY) ?? '{}')
    if (Array.isArray(stored)) {
      return Object.fromEntries(stored.filter(id => typeof id === 'string').map(id => [id, true]))
    }
    if (typeof stored !== 'object' || stored === null) return {}
    return Object.fromEntries(Object.entries(stored).filter(([, value]) => typeof value === 'boolean'))
  } catch {
    return {}
  }
}

/**
 * Whether the card `id` is collapsed, remembered per browser across workspaces once the user has
 * chosen; until then, `defaultCollapsed`.
 */
export const useRailCardCollapsed = (id: string, defaultCollapsed: boolean) => {
  const [collapsed, setCollapsed] = useState(() => readCollapsed()[id] ?? defaultCollapsed)
  const onCollapsedChange = (next: boolean) => {
    if (next === collapsed) return
    write(COLLAPSED_KEY, JSON.stringify({ ...readCollapsed(), [id]: next }))
    setCollapsed(next)
  }
  return { collapsed, onCollapsedChange }
}
