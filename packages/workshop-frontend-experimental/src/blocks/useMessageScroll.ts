import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import { useReducedMotion } from '@gadgets/ui'

// Where a row the reader can see is in the conversation: how far down the content its top is. Not
// where it is on screen, which the reader's own scrolling changes too.
type Anchor = { element: HTMLElement; offset: number }

const AT_BOTTOM_THRESHOLD = 24
const REJOIN_THRESHOLD = 80

const headerInset = (scroll: HTMLElement) =>
  (Number.parseFloat(getComputedStyle(scroll).getPropertyValue('--header-height')) || 0) + 12

// Where a newly pinned user message sits below the top edge of the scroller: below `.chat-fade`'s
// top gradient (`(header + 2.5rem) * 1.25`) when a floating header is present so the bubble is at
// full opacity and never washed out by the fade mask.
const pinTopInset = (scroll: HTMLElement) => {
  const header = Number.parseFloat(getComputedStyle(scroll).getPropertyValue('--header-height')) || 0
  if (header <= 0) return 12
  const rem = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) || 16
  return Math.ceil((header + 2.5 * rem) * 1.25)
}

// `markArriving` temporarily animates a newly added row's `marginTop` from `-0.5rem` to `0px`.
// Subtracting that negative margin gives the row's resting vertical position so pinning and
// `min-height` calculations never shift by 8px as the arrival animation finishes.
const restTop = (element: HTMLElement) =>
  element.getBoundingClientRect().top - Math.min(0, Number.parseFloat(getComputedStyle(element).marginTop) || 0)

// The `scrollTop` that shows the end of what is in the conversation. Not `scrollHeight`: the room a
// pinned prompt is given below the reply (`syncMinHeight`) is empty, and is not "the latest".
// How much a row adds to the conversation as laid out now: nothing while it is still shut, as an
// arriving row starts, and its height and the gap above it once it is open.
const openedBy = (row: Element) => {
  if (!row.isConnected) return 0
  const { height } = row.getBoundingClientRect()
  const gap = row.parentElement ? Number.parseFloat(getComputedStyle(row.parentElement).rowGap) || 0 : 0
  return height > 0 ? height + gap : 0
}

/** A row that joined the end, less what of it was on screen already (in the live output it took over from). */
export type Arrival = { row: Element; less?: number }

// What rows that joined have added to the conversation so far.
const added = (rows: Arrival[]) => rows.reduce((sum, { row, less = 0 }) => sum + Math.max(0, openedBy(row) - less), 0)

const endTop = (scroll: HTMLElement, content: HTMLElement) => {
  const max = scroll.scrollHeight - scroll.clientHeight
  const last = content.lastElementChild
  if (!last) return max
  const end = last.getBoundingClientRect().bottom + (Number.parseFloat(getComputedStyle(content).paddingBottom) || 0)
  return Math.max(0, Math.min(max, scroll.scrollTop + end - scroll.getBoundingClientRect().bottom))
}

/**
 * Conversation scrolling without continuous auto-follow:
 * - Opens at the bottom of an existing conversation.
 * - When a new turn begins on a user message, gives `content` a CSS `min-height` so that message
 *   scrolls cleanly below the header fade and `scrollHeight` never dips during row arrivals or
 *   step transitions; subsequent streaming content grows downward without dragging the viewport.
 * - Preserves reading position when virtual pages above remeasure, earlier history loads, or
 *   message traces open/close — without ever snapping an in-flight smooth scroll.
 * - Exposes `atBottom` for the floating scroll-to-latest button and one-shot `scrollToBottom`.
 */
export const useMessageScroll = () => {
  const reducedMotion = useReducedMotion()
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const anchors = useRef<Anchor[]>([])
  const pinnedAnchor = useRef<string | undefined>(undefined)
  // Last measured resting offset of `pinnedAnchor` within `content`: `reconcile` compensates ONLY
  // for changes in what sits *above* the pinned prompt (`delta !== 0`) and never snaps `scrollTop`
  // after a smooth scroll finishes.
  const pinnedOffset = useRef<number | undefined>(undefined)
  const holdPin = useRef(false)
  const [atBottom, setAtBottom] = useState(true)
  // The view's own height as last reconciled, to tell a change of it from the conversation's.
  const viewHeight = useRef<number | undefined>(undefined)
  // Brief one-shot scroll when the reader explicitly opens a disclosure near the bottom of the live area.
  const followDisclosureUntil = useRef(0)
  // What opened it: the follow stops short of taking that out of view, as what it opened is read from there.
  const followFrom = useRef<Element | undefined>(undefined)
  // What arrived at the end for a reader there, and where the view was then: the follow goes no further
  // than they have opened by, so the reply above them growing does not take the view along.
  const followRows = useRef<{ rows: Arrival[]; from: number } | undefined>(undefined)
  // Whether the reader was at the end as last seen: rows that came together are in the end before any
  // of them is told of, so one of them alone cannot say where the reader was.
  const wasAtEnd = useRef(true)
  const atEndBefore = useRef<boolean | undefined>(undefined)
  // Where the view was as last seen, or last put.
  const lastTop = useRef(0)
  // How far a follow goes: to the end, but never so far that what was clicked, or the start of what
  // arrived, leaves the top of the view, as that is read from there.
  const followTop = (scroll: HTMLElement, content: HTMLElement) => {
    let top = endTop(scroll, content)
    const keepInView = (element: Element | undefined) => {
      if (!element?.isConnected) return
      const limit = scroll.scrollTop + element.getBoundingClientRect().top - scroll.getBoundingClientRect().top - headerInset(scroll) - 8
      top = Math.min(top, limit)
    }
    keepInView(followFrom.current)
    const arrived = followRows.current
    if (arrived) {
      top = Math.min(top, arrived.from + added(arrived.rows))
      keepInView(arrived.rows.find(({ less }) => !less)?.row)
    }
    return Math.max(scroll.scrollTop, top)
  }

  const syncAtBottom = useCallback(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) return
    wasAtEnd.current = endTop(scroll, content) - scroll.scrollTop <= AT_BOTTOM_THRESHOLD
    setAtBottom(wasAtEnd.current)
  }, [])

  // A follow only ever takes the view down, so one found further up than it was last seen or put was
  // moved by the reader, who is then followed no more. By where it is rather than by what moved it: a
  // scrollbar dragged, or a key pressed with the focus elsewhere, is not always told of by an event
  // here. Not one at the very end, which is where the browser puts it as the conversation gets shorter.
  const stopFollowIfMovedUp = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll) return
    if (scroll.scrollTop < lastTop.current - 1 && scroll.scrollTop < scroll.scrollHeight - scroll.clientHeight - 1) {
      followDisclosureUntil.current = 0
      followRows.current = undefined
    }
  }, [])

  const capture = useCallback(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) return
    const top = scroll.getBoundingClientRect().top
    // The floating header obscures the first strip of the scroller. Anchor the message the reader
    // can actually see, rather than a sliver of the previous row hidden behind that header.
    const visibleTop = top + headerInset(scroll) - 4
    // The first that can be seen. They are one under another, so it is searched for by halves: a
    // long conversation has hundreds, and this runs for every scroll event.
    const visible = (selector: string) => {
      const elements = content.querySelectorAll<HTMLElement>(selector)
      let low = 0
      let high = elements.length
      while (low < high) {
        const middle = (low + high) >> 1
        if (elements[middle]!.getBoundingClientRect().bottom > visibleTop) high = middle
        else low = middle + 1
      }
      let element = elements[low]
      // If only the tail end (e.g. hover-only footer padding) of the previous row peeks past
      // `visibleTop` while the next row begins cleanly at the top edge, anchor on that next row.
      const next = elements[low + 1]
      if (element && next && element.getBoundingClientRect().top < visibleTop - 16 && next.getBoundingClientRect().top <= visibleTop + 24) {
        element = next
      }
      return element && element.getBoundingClientRect().top < top + scroll.clientHeight ? element : undefined
    }
    // The page survives unmounting its rows. It is also the fallback when an updated message is
    // removed or when a fast scrollbar drag lands on a spacer that has not mounted its rows yet.
    const start = content.getBoundingClientRect().top
    anchors.current = [visible('[data-message-anchor]'), visible('[data-message-page]')]
      .filter((element): element is HTMLElement => !!element)
      .map((element) => ({ element, offset: element.getBoundingClientRect().top - start }))
    lastTop.current = scroll.scrollTop
    syncAtBottom()
  }, [syncAtBottom])

  /**
   * Keeps `content.style.minHeight` at `anchorOffset - inset + viewportHeight` so CSS layout
   * guarantees the pinned user message always has a full viewport of room below it. Because this
   * depends only on what sits *above* the pinned prompt (never on the live turn's fluctuating
   * height below it), `scrollHeight` cannot dip during step transitions or `markArriving` frames.
   */
  const syncMinHeight = useCallback(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) return
    const id = pinnedAnchor.current
    if (id === undefined) {
      if (content.style.minHeight !== '') content.style.minHeight = ''
      return
    }
    const anchorEl = content.querySelector<HTMLElement>(`[data-message-anchor="${CSS.escape(id)}"]`)
    if (!anchorEl) {
      if (content.style.minHeight !== '') content.style.minHeight = ''
      return
    }
    const inset = pinTopInset(scroll)
    const anchorOffset = restTop(anchorEl) - content.getBoundingClientRect().top
    // If there is no earlier history above the pinned message, it already sits at the top of the
    // viewport without needing extra bottom room.
    if (anchorOffset <= inset + 16) {
      if (content.style.minHeight !== '') content.style.minHeight = ''
      return
    }
    const nextMin = Math.max(0, Math.ceil(anchorOffset - inset + scroll.clientHeight))
    const currentMin = Number.parseFloat(content.style.minHeight)
    if (!Number.isFinite(currentMin) || Math.abs(nextMin - currentMin) > 1) {
      content.style.minHeight = `${nextMin}px`
    }
  }, [])

  const reconcile = useCallback(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) return
    syncMinHeight()
    // Before the scroll event that would say so, where what is drawn changes first.
    stopFollowIfMovedUp()
    if (performance.now() < followDisclosureUntil.current) {
      // Down only: with a prompt pinned, the end of the reply may be above the bottom of the view. Where
      // there is nowhere to go, the view is not set, which would stop a smooth scroll on its way.
      const top = followTop(scroll, content)
      if (top > scroll.scrollTop + 0.5) {
        scroll.scrollTop = top
        capture()
        return
      }
    }
    if (holdPin.current && pinnedAnchor.current !== undefined) {
      const anchorEl = content.querySelector<HTMLElement>(`[data-message-anchor="${CSS.escape(pinnedAnchor.current)}"]`)
      if (anchorEl) {
        const offset = restTop(anchorEl) - content.getBoundingClientRect().top
        const delta = pinnedOffset.current !== undefined ? offset - pinnedOffset.current : 0
        pinnedOffset.current = offset
        // Only adjust when layout *above* the pinned message shifted (e.g. side pane opened or
        // earlier pages measured), never snapping an in-flight smooth scroll to a different value.
        if (Math.abs(delta) > 0.5) scroll.scrollTop += delta
        capture()
        return
      }
    }
    // The view itself got shorter or taller (the composer grew as a draft was typed or files were added):
    // a reader at the end stays at it, where the latest message is, rather than at the top of the view.
    // Whether they were at it is measured at the height it had: by now the view may have been read again.
    const before = viewHeight.current
    viewHeight.current = scroll.clientHeight
    if (
      before !== undefined &&
      before !== scroll.clientHeight &&
      endTop(scroll, content) + scroll.clientHeight - before - scroll.scrollTop <= AT_BOTTOM_THRESHOLD
    ) {
      scroll.scrollTop = endTop(scroll, content)
      capture()
      return
    }
    const anchor = anchors.current.find(({ element }) => content.contains(element))
    if (anchor) {
      // Only what moved the row within the conversation (a page above it measured, earlier
      // history arrived) is put right, never the reader's scrolling. WebKit moves the view
      // before the scroll event that would record it, so a render in between would see the
      // scroll as a shift and undo it, which on iOS also stops the scroll's momentum dead.
      const delta = anchor.element.getBoundingClientRect().top - content.getBoundingClientRect().top - anchor.offset
      if (Math.abs(delta) > 0.5) scroll.scrollTop += delta
    }
    capture()
  }, [syncMinHeight, stopFollowIfMovedUp, capture])

  const scrollToBottom = useCallback(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) return
    holdPin.current = false
    scroll.scrollTo({
      top: endTop(scroll, content),
      behavior: reducedMotion ? 'instant' : 'smooth',
    })
  }, [reducedMotion])

  /**
   * Gives `content` enough CSS `min-height` for the turn starting at `id` and scrolls that message
   * cleanly below the header fade. Subsequent streaming content grows downward into the space
   * without dragging the viewport along.
   */
  const pinTurnTop = useCallback((id: string, instant = false) => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) return
    pinnedAnchor.current = id
    holdPin.current = true
    // What was being followed in is not: the prompt is scrolled to instead.
    followDisclosureUntil.current = 0
    followRows.current = undefined
    syncMinHeight()
    const anchorEl = content.querySelector<HTMLElement>(`[data-message-anchor="${CSS.escape(id)}"]`)
    if (!anchorEl) return
    const offset = restTop(anchorEl) - content.getBoundingClientRect().top
    pinnedOffset.current = offset
    const target = Math.max(0, offset - pinTopInset(scroll))
    scroll.scrollTo({
      top: target,
      behavior: instant || reducedMotion ? 'instant' : 'smooth',
    })
    capture()
  }, [syncMinHeight, reducedMotion, capture])

  /**
   * When the reader is near the bottom and explicitly opens a disclosure in the live output (such
   * as Keep changes details), scroll the opened card into view once without enabling auto-follow.
   */
  const revealLiveDisclosure = useCallback((trigger?: Element) => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) return
    if (endTop(scroll, content) - scroll.scrollTop > REJOIN_THRESHOLD) return
    holdPin.current = false
    followFrom.current = trigger
    followRows.current = undefined
    followDisclosureUntil.current = performance.now() + 500
    requestAnimationFrame(() => {
      const el = scrollRef.current
      const inner = contentRef.current
      if (!el || !inner || performance.now() >= followDisclosureUntil.current) return
      el.scrollTo({
        top: followTop(el, inner),
        behavior: reducedMotion ? 'instant' : 'smooth',
      })
    })
  }, [reducedMotion])

  /**
   * `rows` joined the end of the conversation together (a card to keep changes, someone else's message,
   * a reply that took over from the live output): a reader who was at the end is taken down by as much
   * as they open, so they do not open under the composer. One reading further up is left there, and so
   * is a sent prompt held at the top: what comes under it is read from there.
   */
  const followArrival = useCallback((rows: Arrival[]) => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content || holdPin.current || rows.length === 0) return
    const following = performance.now() < followDisclosureUntil.current ? followRows.current : undefined
    // Where the reader was before they came: they may have their height already, with motion off.
    const atEnd = atEndBefore.current ?? (wasAtEnd.current || endTop(scroll, content) - added(rows) - scroll.scrollTop <= AT_BOTTOM_THRESHOLD)
    if (!following && !atEnd) return
    followRows.current = following ? { ...following, rows: [...following.rows, ...rows] } : { rows, from: scroll.scrollTop }
    followFrom.current = undefined
    followDisclosureUntil.current = performance.now() + 500
    reconcile()
  }, [reconcile])

  /** `MessageScroll.keepPlace`: what the reader sees stays where it is as something above it changes height. */
  const keepPlace = useCallback((change: number, at: Element) => {
    const scroll = scrollRef.current
    if (!scroll) return
    // What is below `at` moved by `change`. Only where `at` starts above what can be seen is the reader
    // looking past it, and the view goes with it. Where it starts in view, it opened under what was
    // clicked to open it (a trace's summary), which stays where it is as what is under it moves down.
    if (at.getBoundingClientRect().top < scroll.getBoundingClientRect().top + headerInset(scroll)) {
      scroll.scrollTop += change
      capture()
    }
  }, [capture])

  useLayoutEffect(() => {
    const scroll = scrollRef.current!
    const content = contentRef.current!
    // Place already-loaded history at the end before the first paint.
    scroll.scrollTop = scroll.scrollHeight - scroll.clientHeight
    capture()
    // The reader moving the view themselves: nothing is held or followed for them any more.
    const releasePin = () => {
      holdPin.current = false
      followDisclosureUntil.current = 0
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : undefined
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) releasePin()
    }
    const onScroll = () => {
      stopFollowIfMovedUp()
      capture()
    }
    scroll.addEventListener('scroll', onScroll, { passive: true })
    scroll.addEventListener('wheel', releasePin, { passive: true })
    scroll.addEventListener('touchstart', releasePin, { passive: true })
    scroll.addEventListener('pointerdown', releasePin, { passive: true })
    scroll.addEventListener('keydown', onKeyDown)
    const observer = new ResizeObserver(() => {
      reconcile()
    })
    observer.observe(scroll)
    observer.observe(content)
    return () => {
      observer.disconnect()
      scroll.removeEventListener('scroll', onScroll)
      scroll.removeEventListener('wheel', releasePin)
      scroll.removeEventListener('touchstart', releasePin)
      scroll.removeEventListener('pointerdown', releasePin)
      scroll.removeEventListener('keydown', onKeyDown)
    }
  }, [capture, reconcile, stopFollowIfMovedUp])

  // Where the reader is as a change begins, read as the list first renders for it, before it is laid out
  // anew: by the time the rows that came in it are told of, what is in them has been measured already,
  // and the view read again (and the list drawn again for that). It is for this change only, so it goes
  // once what arrived in it has been told of.
  const scrollNow = scrollRef.current
  const contentNow = contentRef.current
  if (scrollNow && contentNow && atEndBefore.current === undefined) {
    atEndBefore.current = endTop(scrollNow, contentNow) - scrollNow.scrollTop <= AT_BOTTOM_THRESHOLD
  }
  useLayoutEffect(() => {
    queueMicrotask(() => {
      atEndBefore.current = undefined
    })
  })

  // Preserve React-driven replacements before paint; observers cover subsequent layout changes.
  useLayoutEffect(reconcile)

  return { scrollRef, contentRef, atBottom, scrollToBottom, pinTurnTop, reconcile, revealLiveDisclosure, followArrival, keepPlace }
}
