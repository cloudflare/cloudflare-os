import { useLocation } from '@tanstack/react-router'
import { useEffect, useSyncExternalStore } from 'react'
import { libraryOut, subscribeLayoutPrefs } from '@/prefs/layoutPrefs'

// On a narrow screen the list covers the page it was asked for over, so it is out only there, and
// only until it is put away or the page is left: the page's path while it is.
let narrowAt: string | undefined
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => {
  listeners.add(listener)
  return () => void listeners.delete(listener)
}

/** Has the list out over the page at `pathname`, on a narrow screen, or puts it away (`undefined`). */
export const setNarrowLibrary = (pathname: string | undefined) => {
  if (narrowAt === pathname) return
  narrowAt = pathname
  for (const listener of listeners) listener()
}

/**
 * Whether the list of what the page's workspace has is out as a column: along the window's far
 * edge until it is put away on this device (`libraryOut`), and never while something is shown
 * beside the page (`withItem`), which has its room, the list then opening over it from the pane's
 * button (`LibraryButton`'s `list`); or on a narrow screen once asked for over this page.
 */
export const useLibraryOut = (narrow: boolean, withItem = false): boolean => {
  const out = useSyncExternalStore(subscribeLayoutPrefs, libraryOut)
  const at = useSyncExternalStore(subscribe, () => narrowAt)
  const pathname = useLocation({ select: (location) => location.pathname })
  // Left, the page is gone back to without it.
  useEffect(() => {
    if (narrowAt !== undefined && narrowAt !== pathname) setNarrowLibrary(undefined)
  }, [pathname])
  return narrow ? at === pathname : out && !withItem
}
