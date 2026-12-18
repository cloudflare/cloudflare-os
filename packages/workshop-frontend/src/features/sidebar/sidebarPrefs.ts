import { useState } from 'react'

// The sidebar's per-browser choices, in localStorage: which list it shows, its width, and which
// projects the user expanded or collapsed by hand.

/** Which list the sidebar shows under its nav. */
export type SidebarView = 'projects' | 'chats'

const VIEW_KEY = 'gadgets:sidebar-view'
const EXPANDED_KEY = 'gadgets:sidebar-expanded-projects'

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

/** The list the sidebar shows, remembered per browser. */
export const useSidebarView = () => {
  const [view, setView] = useState<SidebarView>(() => read(VIEW_KEY) === 'chats' ? 'chats' : 'projects')
  const onViewChange = (next: SidebarView) => {
    setView(next)
    write(VIEW_KEY, next)
  }
  return { view, onViewChange }
}

const WIDTH_KEY = 'gadgets:sidebar-width'

export const SIDEBAR_DEFAULT_WIDTH = 260
export const SIDEBAR_MIN_WIDTH = 220
export const SIDEBAR_MAX_WIDTH = 480

export const clampSidebarWidth = (width: number) =>
  Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, width)))

/** The expanded sidebar's width, as the user dragged it, remembered per browser. */
export const useSidebarWidth = () => {
  const [width, setWidth] = useState(() => {
    const stored = Number(read(WIDTH_KEY))
    return Number.isFinite(stored) && stored > 0 ? clampSidebarWidth(stored) : SIDEBAR_DEFAULT_WIDTH
  })
  /** Shows `next` at once; `persist` stores it, which a drag does only once it ends. */
  const onWidthChange = (next: number, persist: boolean) => {
    const clamped = clampSidebarWidth(next)
    setWidth(clamped)
    if (persist) write(WIDTH_KEY, String(clamped))
  }
  return { width, onWidthChange }
}

/** Projects the user expanded (true) or collapsed (false) by hand, by workspace id. */
export type ExpandedProjects = ReadonlyMap<string, boolean>

const readExpanded = (): ExpandedProjects => {
  try {
    const stored: unknown = JSON.parse(read(EXPANDED_KEY) ?? '{}')
    if (!stored || typeof stored !== 'object') return new Map()
    return new Map(Object.entries(stored).filter((entry): entry is [string, boolean] => typeof entry[1] === 'boolean'))
  } catch {
    return new Map()
  }
}

const persist = (expanded: ExpandedProjects) => write(EXPANDED_KEY, JSON.stringify(Object.fromEntries(expanded)))

/**
 * Which projects are expanded. A project the user never toggled is expanded while its workspace
 * is open; opening a workspace also forgets that it was collapsed by hand, so the project of what
 * is on screen always shows its rows.
 */
export const useExpandedProjects = (openWorkspaceId: string | undefined) => {
  const [expanded, setExpanded] = useState<ExpandedProjects>(readExpanded)
  // Starts unset, so a workspace already open when the list mounts (a deep link, or a switch from
  // the Chats view) gets the same treatment as one opened later.
  const [lastOpen, setLastOpen] = useState<string | undefined>(undefined)

  // Adjusted during render rather than in an Effect, as React recommends for state that follows a
  // prop: the project opens in the same frame the workspace does.
  let current = expanded
  if (openWorkspaceId !== lastOpen) {
    setLastOpen(openWorkspaceId)
    if (openWorkspaceId !== undefined && expanded.get(openWorkspaceId) === false) {
      current = new Map(expanded)
      ;(current as Map<string, boolean>).delete(openWorkspaceId)
      setExpanded(current)
      persist(current)
    }
  }

  const isExpanded = (workspaceId: string) => current.get(workspaceId) ?? workspaceId === openWorkspaceId
  const onToggle = (workspaceId: string) => {
    const next = new Map(current).set(workspaceId, !isExpanded(workspaceId))
    setExpanded(next)
    persist(next)
  }
  return { isExpanded, onToggle }
}
