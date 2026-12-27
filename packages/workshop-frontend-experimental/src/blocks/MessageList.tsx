import { useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref } from 'react'
import { ArrowDown02Icon } from '@/components/icons'
import { Button, isMotionOff, useScrollFadeFallback } from '@gadgets/ui'
import { arrival } from './arrival'
import { MessageScrollContext } from './messageScroll'
import { MessagePage, type MessageListItem, type MessageListPage } from './MessagePage'
import { type Arrival, useMessageScroll } from './useMessageScroll'

const VIRTUAL_PAGE_SIZE = 50

export type MessageListProps = {
  /** In conversation order. Expansion/interaction state must outlive virtual page mounts. */
  messages: MessageListItem[]
  /** Live output stays mounted, including while the reader is looking at older pages. */
  children?: ReactNode
  /** Hold live announcements until the streamed reply is complete. */
  streaming?: boolean
  history?: {
    hasMore: boolean
    loading: boolean
    error?: string
    onLoadEarlier: () => void
  }
  ref?: Ref<MessageListHandle>
}

export type MessageListHandle = {
  /**
   * Marks the next sent message to be scrolled to the top of the viewport (with open room beneath
   * it for the assistant's reply to unfold without auto-scrolling).
   */
  scrollToLatest: () => void
  /** The message marked by `scrollToLatest` was not sent after all. */
  forgetLatest: () => void
}

// How long a message the viewer sent may take to come back as a row of the conversation and still be
// scrolled to: one that comes later is not taken for it.
const SEND_WINDOW_MS = 30_000

// The live output's `gap-2`: what each thing in it takes besides its own height.
const LIVE_GAP = 8

/**
 * Lets a row arrive: it opens from nothing to its height, pushing what is below it down
 * gradually, while what is in it animates in (see Arrival.css). The row is marked for as long as
 * that takes. Done on the element rather than through React: it is a one-off for that element,
 * which a row mounted again later (the pages are virtual) must not repeat.
 */
const markArriving = (row: Element, under?: Element | null, gaveUp?: number) => {
  // Measured before the row is marked: what is in it may start out placed differently as it
  // animates in (a message draws up to the one it joins), and the row has to open to the height it
  // will end at, or it would jump to it when the animation was over.
  const { height } = row.getBoundingClientRect()
  // What in it was on screen already, elsewhere (a reply's steps and/or live-streamed prose), is not
  // made room for again: the row opens from there.
  const shownAlready = [...row.querySelectorAll('[data-shown-already]')].reduce(
    (sum, element) => sum + element.getBoundingClientRect().height,
    0,
  )
  // Where it takes over from the live output, it opens from what that gave up as it came, less the gap
  // the row brings above it, which is what was on screen of it: no more (its actions under a reply were
  // not there yet), and no less (the live output may have kept their room).
  const gap = row.parentElement ? Number.parseFloat(getComputedStyle(row.parentElement).rowGap) || 0 : 0
  const already =
    shownAlready > 0 && gaveUp !== undefined ? Math.min(height, Math.max(0, gaveUp - gap)) : shownAlready
  row.setAttribute('data-arriving', '')
  if (!isMotionOff() && Math.abs(height - already) >= 1) {
    // A row of no height would still be given the list's `gap-2`, so it starts by taking that back.
    // When part of it was already on screen in the live output, the gap above it was already there.
    row.animate(
      [{ height: `${already}px`, marginTop: already > 0 ? '0px' : '-0.5rem' }, { height: `${height}px`, marginTop: '0px' }],
      arrival(),
    )
    // A card under the conversation that was above the handed-over steps moves down past them on
    // the same clock; one that was already below `[data-live-turn]` stays in place.
    const liveTurn = under?.querySelector('[data-live-turn]')
    if (already > 0) {
      for (const live of under?.querySelectorAll('[data-live-row]:not([hidden])') ?? []) {
        if (liveTurn && (liveTurn.compareDocumentPosition(live) & Node.DOCUMENT_POSITION_FOLLOWING)) continue
        live.animate([{ transform: `translateY(-${already}px)` }, { transform: 'none' }], arrival())
      }
    }
  }
  const arrivals = row.getAnimations({ subtree: true }).map(({ finished }) => finished)
  void Promise.allSettled(arrivals).then(() => row.removeAttribute('data-arriving'))
}

/** A chat-specific, page-windowed list. Fetching and durable message state belong to the caller. */
export const MessageList = ({ messages, children, history, streaming, ref }: MessageListProps) => {
  const { scrollRef, contentRef, atBottom, scrollToBottom, pinTurnTop, reconcile, revealLiveDisclosure, followArrival, keepPlace } = useMessageScroll()
  // When the viewer last sent a message, until it is the conversation's: only theirs is scrolled to, never
  // a message someone else sent while they were reading.
  const pendingPin = useRef<number | undefined>(undefined)
  const pinnedOnStart = useRef<string | number | undefined>(undefined)
  useImperativeHandle(ref, () => ({
    scrollToLatest: () => {
      pendingPin.current = performance.now()
    },
    forgetLatest: () => {
      pendingPin.current = undefined
    },
  }), [])
  const scroll = useMemo(() => ({ keepPlace }), [keepPlace])
  const startRef = useRef<HTMLDivElement>(null)
  useScrollFadeFallback(scrollRef)
  // Sequence buckets stay stable when history is prepended or an existing message is updated.
  // Keeping page objects stable also lets MessagePage skip rendering on every streaming token.
  const pages = useMemo(() => {
    const result: MessageListPage[] = []
    for (const item of messages) {
      const id = Math.floor(item.sequence / VIRTUAL_PAGE_SIZE)
      if (result.at(-1)?.id !== id) result.push({ id, items: [] })
      result.at(-1)!.items.push(item)
    }
    return result
  }, [messages])
  // Rows that join the end of the conversation while it is open are marked as arriving, for the
  // blocks in them that animate in. Before paint, so a row is never seen at rest first.
  const shown = useRef<{ ids: Set<string | number>; last: number }>(undefined)
  // What was there when the list was first shown: the conversation as it was found.
  const found = useRef<Set<string | number>>(undefined)
  const liveRef = useRef<HTMLDivElement>(null)
  // What was in the live output as last laid out, and the room each took, so that a change can tell what
  // that gave up. Only what was there counts: a card that came in the same change has yet to open.
  const liveRooms = useRef<Element[]>([])
  const liveRoom = useRef(0)
  // The room those take, with the gaps between them, as they are laid out now.
  const roomOf = (elements: Element[]) => {
    const heights = elements.map((element) => (element.isConnected ? element.getBoundingClientRect().height : 0)).filter((height) => height > 0)
    return heights.reduce((sum, height) => sum + height, 0) + LIVE_GAP * Math.max(0, heights.length - 1)
  }
  useLayoutEffect(() => {
    const live = liveRef.current!
    const measure = () => {
      liveRooms.current = [...live.children]
      liveRoom.current = roomOf(liveRooms.current)
    }
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(live)
    return () => watch.disconnect()
  }, [])
  useLayoutEffect(() => {
    const before = shown.current
    shown.current = { ids: new Set(messages.map(({ id }) => id)), last: messages.at(-1)?.sequence ?? -Infinity }
    // What is there when the list is first shown is the conversation as it was found.
    if (!before) {
      found.current = shown.current.ids
      return
    }
    let pinId: string | undefined
    // What the live output gave up in this change, for the row that took over from it.
    let gaveUp: number | undefined = liveRoom.current - roomOf(liveRooms.current)
    const live = liveRef.current
    if (live) {
      liveRooms.current = [...live.children]
      liveRoom.current = roomOf(liveRooms.current)
    }
    const arrivals: Arrival[] = []
    for (const { id, sequence } of messages) {
      // Earlier history paged in, or a row that took its place among older ones, has not just arrived.
      if (before.ids.has(id) || sequence < before.last) continue
      // What was under the conversation until now (an approval, once decided) has only changed
      // places: its row there, which would otherwise close as this one opened, goes at once.
      const was = liveRef.current?.querySelector<HTMLElement>(`[data-live-row="${CSS.escape(String(id))}"]`)
      if (was) {
        was.hidden = true
        continue
      }
      const row = contentRef.current?.querySelector(`[data-message-anchor="${CSS.escape(String(id))}"]`)
      if (row) {
        const tookOver = row.querySelector('[data-shown-already]') !== null
        // What took over from the live output adds only what that did not give up, such as its actions.
        arrivals.push({ row, less: tookOver ? Math.max(0, gaveUp ?? 0) : 0 })
        markArriving(row, liveRef.current, tookOver ? gaveUp : undefined)
        if (tookOver) gaveUp = undefined
        const sent = pendingPin.current !== undefined && performance.now() - pendingPin.current < SEND_WINDOW_MS
        if (sent && row.querySelector('[data-role="user"]')) pinId = String(id)
      }
    }
    // The viewer's own message is scrolled to instead.
    if (pinId !== undefined) {
      pendingPin.current = undefined
      pinnedOnStart.current = pinId
      pinTurnTop(pinId)
    } else followArrival(arrivals)
  }, [messages, contentRef, pinTurnTop, followArrival])
  // When a live turn begins right after an already-loaded user prompt (such as opening a scenario
  // or refreshing mid-turn), scroll that prompt to the top of the viewport so the reply streams
  // cleanly beneath it without auto-following.
  useLayoutEffect(() => {
    if (!streaming) return
    const last = messages.at(-1)
    // Only a prompt that was there when the chat was opened: one that came while it was open is pinned as
    // it came, if the viewer sent it, and someone else's is left where it is.
    if (!last || pinnedOnStart.current === String(last.id) || !found.current?.has(last.id)) return
    const row = contentRef.current?.querySelector(`[data-message-anchor="${CSS.escape(String(last.id))}"]`)
    if (!row?.querySelector('[data-role="user"]')) return
    pinnedOnStart.current = String(last.id)
    pinTurnTop(String(last.id))
  }, [streaming, messages, contentRef, pinTurnTop])
  // Likewise what joins the live output after it was first shown, such as a card an answer produced.
  useEffect(() => {
    const observer = new MutationObserver((changes) => {
      const arrivals: Arrival[] = []
      for (const { addedNodes } of changes) {
        for (const node of addedNodes) {
          if (!(node instanceof Element)) continue
          markArriving(node)
          arrivals.push({ row: node })
        }
      }
      followArrival(arrivals)
    })
    observer.observe(liveRef.current!, { childList: true })
    return () => observer.disconnect()
  }, [followArrival])
  // Opening a disclosure near the bottom of the live output brings its opened content into view once.
  const onLivePress = (event: ReactMouseEvent) => {
    const trigger = event.target instanceof Element ? event.target.closest('[aria-expanded]') : null
    if (trigger) revealLiveDisclosure(trigger)
  }
  const { hasMore, loading, error, onLoadEarlier } = history ?? {}
  useEffect(() => {
    if (!hasMore || loading || error || !onLoadEarlier) return
    const observer = new IntersectionObserver((entries) => {
      if (entries.at(-1)!.isIntersecting) onLoadEarlier()
    }, { root: scrollRef.current, rootMargin: '600px 0px 0px 0px' })
    observer.observe(startRef.current!)
    return () => observer.disconnect()
  }, [hasMore, loading, error, onLoadEarlier, scrollRef])

  return (
    <div className="relative h-full min-h-0">
      {/* Scrolled up and down only: a sideways swipe is never taken here, nor kept from going
          on, so it is the browser's (back and forward). */}
      <div
        ref={scrollRef}
        role="region"
        aria-label="Conversation messages"
        tabIndex={0}
        // Focus is shown on the whole card around the conversation (`PANE` in `SplitLayout`), not on this, which stops halfway down the composer.
        data-scroll-focus=""
        className="chat-fade h-full outline-none overflow-x-hidden overflow-y-auto overscroll-y-contain [overflow-anchor:none]"
      >
        <div
          ref={contentRef}
          role="log"
          aria-relevant="additions"
          aria-busy={streaming || loading}
          className="appears mx-auto flex w-full max-w-4xl flex-col gap-2 px-3 pt-[max(0.75rem,var(--header-height,0px))] pb-[calc(var(--composer-half,0px)+0.75rem)]"
        >
          <div ref={startRef} className="shrink-0">
            {hasMore && (
              <div className="flex min-h-9 items-center justify-center gap-2 text-sm text-kumo-subtle">
                {loading ? <span role="status">Loading earlier messages…</span> : (
                  <>
                    {error && <span role="alert">{error}</span>}
                    <Button variant="ghost" onClick={onLoadEarlier}>{error ? 'Retry' : 'Load earlier messages'}</Button>
                  </>
                )}
              </div>
            )}
          </div>
          <MessageScrollContext value={scroll}>
            {pages.map((page, index) => <MessagePage key={page.id} page={page} scrollRef={scrollRef} onLayout={reconcile} latest={index === pages.length - 1} />)}
          </MessageScrollContext>
          <div ref={liveRef} data-message-anchor="live" className="flex flex-col gap-2" onClickCapture={onLivePress}>{children}</div>
        </div>
      </div>
      {!atBottom && (
        <div className="absolute inset-x-0 bottom-[calc(var(--composer-half,0px)+0.75rem)] flex justify-center pointer-events-none">
          <Button
            className="pointer-events-auto shadow-sm"
            icon={ArrowDown02Icon}
            aria-label="Scroll to latest message"
            title="Scroll to latest message"
            onClick={scrollToBottom}
          />
        </div>
      )}
    </div>
  )
}
