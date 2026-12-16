import { useEffect, useRef, useState } from 'react'
import { isNarrowScreen } from '@gadgets/ui'
import { readLayoutPrefs } from '@/prefs/layoutPrefs'
import type { ChatFeed, OutputItem } from './chatItems'
import { NewOutputs } from './NewOutputs'

/**
 * Has what the chat makes while it is open shown beside it (`onOpen`), by itself, once for each.
 * Not where the user has switched that off on this device (`LayoutPrefs.opensNewOutputs`), nor on
 * a narrow screen, where it would cover the chat it was made in. What a connection draws never
 * opens by itself: its card in the conversation opens it. Give it the feed once the chat is ready.
 */
export const useOpenNewOutputs = (feed: Pick<ChatFeed, 'items' | 'pinned'> | undefined, onOpen: ((output: OutputItem) => void) | undefined) => {
  const [arrivals] = useState(() => new NewOutputs())
  const opening = useRef<ReturnType<typeof setTimeout>>(undefined)
  const items = feed?.items
  const pinned = feed?.pinned
  // The server says when something is made, which nothing the user does here stands for.
  useEffect(() => {
    if (!items || !pinned) return
    // Taken whether or not it is shown, so that switching this back on shows nothing made before.
    const latest = arrivals.take({ items, pinned })
    if (!latest || readLayoutPrefs().opensNewOutputs === false || isNarrowScreen()) return
    // Once its card has arrived, rather than as it does: opening it moves the conversation over
    // and starts what it shows, which is one thing after another, not both at once. One that
    // comes meanwhile is shown in its place.
    clearTimeout(opening.current)
    opening.current = setTimeout(() => onOpen?.(latest), AFTER_ARRIVAL)
  }, [arrivals, items, pinned, onOpen])
  useEffect(() => () => clearTimeout(opening.current), [])
}

// A little longer than a card takes to arrive (`--arrival-duration` in Arrival.css).
const AFTER_ARRIVAL = 480
