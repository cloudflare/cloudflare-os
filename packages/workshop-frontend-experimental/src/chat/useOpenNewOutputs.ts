import { useEffect, useRef, useState } from 'react'
import { isNarrowScreen } from '@gadgets/ui'
import { readLayoutPrefs } from '@/prefs/layoutPrefs'
import type { ActionItem, ChatFeed, OutputItem } from './chatItems'
import { laterOf, NewChanges, NewOutputs } from './NewOutputs'

/**
 * Has what the chat makes while it is open shown beside it (`onOpen`), and what a change it queues
 * on a connection does, where the connection draws that (`preview`, nothing where it does not), on
 * the same terms: by itself, once for each, however the chat's changes are kept, and the later of
 * two. Not where the user has switched that off on this device (`LayoutPrefs.opensNewOutputs`),
 * nor on a narrow screen, where it would cover the chat it was made in. Give it the feed once the
 * chat is ready.
 */
export const useOpenNewOutputs = (
  feed: Pick<ChatFeed, 'items' | 'pinned'> | undefined,
  onOpen: ((output: OutputItem) => void) | undefined,
  preview: (action: ActionItem) => (() => void) | undefined,
) => {
  const [outputs] = useState(() => new NewOutputs())
  const [changes] = useState(() => new NewChanges())
  const opening = useRef<ReturnType<typeof setTimeout>>(undefined)
  const items = feed?.items
  const pinned = feed?.pinned
  // The server says when something is made, which nothing the user does here stands for.
  useEffect(() => {
    if (!items || !pinned) return
    // Taken whether or not it is shown, so that switching this back on shows nothing made before.
    const latest = laterOf(outputs.take({ items, pinned }), changes.take({ items, pinned }, (action) => preview(action) !== undefined))
    if (!latest || readLayoutPrefs().opensNewOutputs === false || isNarrowScreen()) return
    // Once its card has arrived, rather than as it does: opening it moves the conversation over
    // and starts what it shows, which is one thing after another, not both at once. One that
    // comes meanwhile is shown in its place.
    clearTimeout(opening.current)
    opening.current = setTimeout(() => (latest.kind === 'output' ? onOpen?.(latest) : preview(latest)?.()), AFTER_ARRIVAL)
  }, [outputs, changes, items, pinned, onOpen, preview])
  useEffect(() => () => clearTimeout(opening.current), [])
}

// A little longer than a card takes to arrive (`--arrival-duration` in Arrival.css).
const AFTER_ARRIVAL = 480
