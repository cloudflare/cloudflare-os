import { useLocation } from '@tanstack/react-router'
import { useEffect, useSyncExternalStore } from 'react'
import { roomForEnd } from '@/layouts/shellWidths'
import { libraryOut, readLayoutPrefs, subscribeLayoutPrefs } from '@/prefs/layoutPrefs'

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

/** How wide the library is along the window's far edge: narrow, as a list is, so that what it opens is wide. */
export const LIBRARY_SIDEBAR_WIDTH = 248

const subscribeRoom = (onChange: () => void) => {
  const away = subscribeLayoutPrefs(onChange)
  window.addEventListener('resize', onChange)
  return () => {
    away()
    window.removeEventListener('resize', onChange)
  }
}
const roomNow = () => {
  const { sidebar, libraryWidth } = readLayoutPrefs()
  return roomForEnd(window.innerWidth, sidebar, libraryWidth ?? LIBRARY_SIDEBAR_WIDTH)
}

/**
 * Whether the window has room for the list as a column beside the sidebar and a page still wide
 * enough to read, as each is now: without it, the list opens over the chat from its header's
 * button (`ChatLibraryButton`), as it does while something is shown beside the chat.
 */
export const useRoomForLibrary = (): boolean => useSyncExternalStore(subscribeRoom, roomNow)

/**
 * Whether the list of what the page's workspace has is out as a column: along the window's far
 * edge until it is put away on this device (`libraryOut`), and never while something is shown
 * beside the page (`withItem`), which has its room, the list then opening over it from the pane's
 * button (`LibraryButton`'s `list`), nor where the window has no room for it (`useRoomForLibrary`);
 * or on a narrow screen once asked for over this page.
 */
export const useLibraryOut = (narrow: boolean, withItem = false): boolean => {
  const out = useSyncExternalStore(subscribeLayoutPrefs, libraryOut)
  const at = useSyncExternalStore(subscribe, () => narrowAt)
  const room = useRoomForLibrary()
  const pathname = useLocation({ select: (location) => location.pathname })
  // Left, the page is gone back to without it.
  useEffect(() => {
    if (narrowAt !== undefined && narrowAt !== pathname) setNarrowLibrary(undefined)
  }, [pathname])
  return narrow ? at === pathname : out && !withItem && room
}
