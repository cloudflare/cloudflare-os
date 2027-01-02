import { useEffect, useState } from 'react'
import { libraryCount, type ChatLibrary } from './useChatLibrary'
import type { BesideRef } from './useAsideNavigation'

/**
 * The library as it is drawn, beside what it is drawn for, which is always the page's; and how
 * many rows it has, or while it is held back, how many the last drawn had (`rows`), so that the
 * list stays out while it waits rather than going away and coming back.
 */
export type SettledLibrary = { beside: BesideRef | undefined; library: ChatLibrary; rows: number }

// No longer than this is a list held back, as it may be waiting on what never comes.
const WAIT_AT_MOST = 1_000

// So many chats' lists are remembered, the most recently drawn, so that coming back to one draws
// its own at once.
const REMEMBERED = 24

const NOTHING: ChatLibrary = {
  items: [],
  ofChat: new Set(),
  known: [],
  outputs: [],
  reading: true,
  problem: undefined,
  retry: undefined,
  connections: undefined,
  reach: undefined,
  previews: new Set(),
  actionCards: new Set(),
  settledCapabilities: new Set(),
  settled: false,
}

const keyOf = (beside: BesideRef | undefined) => beside && `${beside.workspaceId}\0${beside.chatId}`

// Each chat's list as last drawn whole, by `keyOf`.
const remembered = new Map<string, ChatLibrary>()
const remember = (key: string, library: ChatLibrary) => {
  remembered.delete(key)
  remembered.set(key, library)
  if (remembered.size > REMEMBERED) remembered.delete(remembered.keys().next().value!)
}

/** @internal For tests, which each start with nothing remembered. */
export const forgetSettledLibraries = () => remembered.clear()

/**
 * The library's list as it is to be drawn (`ChatLibrary.settled`): as one, once all of it is in,
 * rather than in pieces as each of what it is drawn from comes. Never another chat's: going to a
 * chat, its own list as last drawn until the new is in, or where it has none yet, nothing until
 * then, unless that is longer than a moment.
 */
export const useSettledLibrary = (beside: BesideRef | undefined, library: ChatLibrary): SettledLibrary => {
  const key = keyOf(beside)
  // The chat waited on longest, until another is gone to: coming back to it is waited on again.
  const [waited, setWaited] = useState<string>()
  if (waited !== undefined && waited !== key) setWaited(undefined)
  const drawnNow = library.settled || (key !== undefined && waited === key)
  const rowsNow = drawnNow ? libraryCount(library) : undefined
  // How many rows were last drawn, beside whatever chat.
  const [lastRows, setLastRows] = useState(0)
  if (rowsNow !== undefined && rowsNow !== lastRows) setLastRows(rowsNow)
  useEffect(() => {
    if (library.settled && key !== undefined) remember(key, library)
  }, [library, key])
  useEffect(() => {
    if (library.settled || key === undefined) return
    const timer = setTimeout(() => setWaited(key), WAIT_AT_MOST)
    return () => clearTimeout(timer)
  }, [library.settled, key])
  if (drawnNow) return { beside, library, rows: rowsNow! }
  const own = key === undefined ? undefined : remembered.get(key)
  return own ? { beside, library: own, rows: libraryCount(own) } : { beside, library: NOTHING, rows: lastRows }
}
