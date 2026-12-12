import { useEffect, useRef, useState } from 'react'
import { isNarrowScreen } from '@gadgets/ui'
import { readLayoutPrefs } from '@/prefs/layoutPrefs'
import type { ActionItem, ChatFeed, OutputItem } from './chatItems'
import { NewChanges, NewOutputs } from './NewOutputs'

/**
 * Has what the chat makes while it is open shown as it is made (`onOpen`), unless the user has
 * switched that off on this device (`LayoutPrefs.opensNewOutputs`). Not on a narrow screen, where it
 * would cover the chat it was made in. Give it the feed once the chat is ready.
 */
export const useOpenNewOutputs = (feed: Pick<ChatFeed, 'items' | 'pinned'> | undefined, onOpen: ((output: OutputItem) => void) | undefined) => {
  const [outputs] = useState(() => new NewOutputs())
  const items = feed?.items
  const pinned = feed?.pinned
  // The server says when something is made, which nothing the user does here stands for.
  useEffect(() => {
    if (!items || !pinned) return
    // Taken whether or not it is shown, so that switching this back on shows nothing made before.
    const made = outputs.take({ items, pinned })
    if (made && onOpen && readLayoutPrefs().opensNewOutputs !== false && !isNarrowScreen()) onOpen(made)
  }, [outputs, items, pinned, onOpen])
}

/**
 * Has what a change the chat queues while it is open does shown beside it as the change is made,
 * where its connection draws that (`preview`, nothing where it does not), as `useOpenNewOutputs`
 * does what the chat makes, on the same terms: only those the keep `asks` about, so not in Auto
 * unless the organization requires approval for it.
 */
export const useOpenNewChanges = (
  feed: Pick<ChatFeed, 'items' | 'pinned'> | undefined,
  asks: (action: ActionItem) => boolean,
  preview: (action: ActionItem) => (() => void) | undefined,
) => {
  const [changes] = useState(() => new NewChanges())
  const opening = useRef<ReturnType<typeof setTimeout>>(undefined)
  const items = feed?.items
  const pinned = feed?.pinned
  useEffect(() => {
    if (!items || !pinned) return
    const changed = changes.take({ items, pinned }, asks, (action) => preview(action) !== undefined)
    if (!changed || readLayoutPrefs().opensNewOutputs === false || isNarrowScreen()) return
    // Once its card has arrived, rather than as it does: opening it moves the conversation over
    // and starts its service's page, which is one thing after another, not both at once.
    clearTimeout(opening.current)
    opening.current = setTimeout(() => preview(changed)?.(), AFTER_ARRIVAL)
  }, [changes, items, pinned, asks, preview])
  useEffect(() => () => clearTimeout(opening.current), [])
}

// A little longer than a card takes to arrive (`--arrival-duration` in Arrival.css).
const AFTER_ARRIVAL = 480
