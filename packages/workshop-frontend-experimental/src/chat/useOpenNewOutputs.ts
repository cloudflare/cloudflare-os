import { useEffect, useRef, useState } from 'react'
import { isNarrowScreen } from '@gadgets/ui'
import { readLayoutPrefs } from '@/prefs/layoutPrefs'
import type { ActionItem, ChatFeed, OutputItem } from './chatItems'
import { NewToShow } from './NewOutputs'

/**
 * Has what the chat makes while it is open shown beside it (`onOpen`), and what a change it queues
 * on a connection does, where the connection draws that (`preview`, nothing where it does not), on
 * the same terms: by itself, once for each, however the chat's changes are kept, and the later of
 * two. Not where the user has switched that off on this device (`LayoutPrefs.opensNewOutputs`),
 * nor on a narrow screen, where it would cover the chat it was made in, nor while something is
 * shown beside the chat already (`besideTaken`, asked as it would open): what the viewer has open
 * there is never taken from them by what the agent does, and what was made is on its card and in
 * the library to show. Give it the feed once the chat is ready.
 */
export const useOpenNewOutputs = (
  feed: Pick<ChatFeed, 'items' | 'pinned'> | undefined,
  onOpen: ((output: OutputItem) => void) | undefined,
  preview: (action: ActionItem) => (() => void) | undefined,
  besideTaken?: () => boolean,
) => {
  const [arrivals] = useState(() => new NewToShow())
  const opening = useRef<ReturnType<typeof setTimeout>>(undefined)
  const items = feed?.items
  const pinned = feed?.pinned
  // The server says when something is made, which nothing the user does here stands for.
  useEffect(() => {
    if (!items || !pinned) return
    // Taken whether or not it is shown, so that switching this back on shows nothing made before.
    const latest = arrivals.take({ items, pinned }, (action) => preview(action) !== undefined)
    if (!latest || readLayoutPrefs().opensNewOutputs === false || isNarrowScreen()) return
    // Once its card has arrived, rather than as it does: opening it moves the conversation over
    // and starts what it shows, which is one thing after another, not both at once. One that
    // comes meanwhile is shown in its place.
    clearTimeout(opening.current)
    opening.current = setTimeout(() => {
      if (besideTaken?.()) return
      if (latest.kind === 'output') onOpen?.(latest)
      else preview(latest)?.()
    }, AFTER_ARRIVAL)
  }, [arrivals, items, pinned, onOpen, preview, besideTaken])
  useEffect(() => () => clearTimeout(opening.current), [])
}

// A little longer than a card takes to arrive (`--arrival-duration` in Arrival.css).
const AFTER_ARRIVAL = 480
