import { useCallback, useLayoutEffect, useRef } from 'react'
import { useReducedMotion } from '@gadgets/ui'
import { useStickToBottom } from 'use-stick-to-bottom'

// Where a row the reader can see is in the conversation: how far down the content its top is. Not
// where it is on screen, which the reader's own scrolling changes too.
type Anchor = { element: HTMLElement; offset: number }

/** The library owns following/escaping. Our page virtualization only corrects reading anchors
 * while following is paused, through the library's programmatic-scroll setter. */
export const useMessageScroll = () => {
  const reducedMotion = useReducedMotion()
  const animation = reducedMotion ? 'instant' : 'smooth'
  const { scrollRef, contentRef, state, isAtBottom, scrollToBottom, stopScroll } = useStickToBottom({
    initial: 'instant',
    resize: animation,
  })
  const anchors = useRef<Anchor[]>([])

  const capture = useCallback(() => {
    const scroll = scrollRef.current
    const content = contentRef.current
    if (!scroll || !content) return
    const top = scroll.getBoundingClientRect().top
    // The floating header obscures the first strip of the scroller. Anchor the message the reader
    // can actually see, rather than a sliver of the previous row hidden behind that header.
    const visibleTop = top + (Number.parseFloat(getComputedStyle(scroll).getPropertyValue('--header-height')) || 0)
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
      const element = elements[low]
      return element && element.getBoundingClientRect().top < top + scroll.clientHeight ? element : undefined
    }
    // The page survives unmounting its rows. It is also the fallback when an updated message is
    // removed or when a fast scrollbar drag lands on a spacer that has not mounted its rows yet.
    const start = content.getBoundingClientRect().top
    anchors.current = [visible('[data-message-anchor]'), visible('[data-message-page]')]
      .filter((element): element is HTMLElement => !!element)
      .map((element) => ({ element, offset: element.getBoundingClientRect().top - start }))
  }, [scrollRef, contentRef])

  const reconcile = useCallback(() => {
    const content = contentRef.current
    if (!content) return
    // `isAtBottom` also includes the library's near-bottom tolerance; state.isAtBottom is the
    // actual follow lock. Never anchor-correct while its scrolling animation owns the viewport.
    if (!state.isAtBottom) {
      const anchor = anchors.current.find(({ element }) => content.contains(element))
      if (anchor) {
        // Only what moved the row within the conversation (a page above it measured, earlier
        // history arrived) is put right, never the reader's scrolling. WebKit moves the view
        // before the scroll event that would record it, so a render in between would see the
        // scroll as a shift and undo it, which on iOS also stops the scroll's momentum dead.
        const delta = anchor.element.getBoundingClientRect().top - content.getBoundingClientRect().top - anchor.offset
        // This setter marks the correction as programmatic, so the library doesn't mistake a
        // prepend or remeasurement for user input and change its follow/escape state.
        if (Math.abs(delta) > 0.5) state.scrollTop += delta
      }
    }
    capture()
  }, [contentRef, state, capture])

  // The view is on its way back to the end, taken up again from a little short of it (`rejoin`).
  const rejoining = useRef(false)

  /**
   * Puts the end of the conversation at the bottom of the view now, if it is being followed. For what changes
   * the conversation's height a little every frame, such as the thinking indicator's rows coming in and
   * its steps opening, where the library's eased catching-up would run a little behind, and the end of
   * the conversation would sway. Called from a resize observer, it is in the same frame as the change.
   * `grew` is how much taller the conversation got: a view on its way back to the end goes that far and
   * no further, so it keeps step with what opens without jumping the rest of the way.
   */
  const followNow = useCallback((grew: number) => {
    if (!state.isAtBottom) return
    state.scrollTop = rejoining.current && grew > 0 ? Math.min(state.scrollTop + grew, state.targetScrollTop) : state.targetScrollTop
  }, [state])

  /**
   * Takes up following again from within a little of the end, eased. The lightest scroll up lets go of
   * the end, and a reader left a few pixels short of it is at the end as far as they can tell: what
   * they open there would otherwise grow down under the composer.
   */
  const rejoin = useCallback(() => {
    if (state.isAtBottom || !state.isNearBottom) return
    rejoining.current = true
    void Promise.resolve(scrollToBottom({ animation })).finally(() => {
      rejoining.current = false
    })
  }, [state, scrollToBottom, animation])

  /** `MessageScroll.keepPlace`: what the reader sees stays where it is as something above it changes height. */
  const keepPlace = useCallback((change: number, at: Element) => {
    const scroll = scrollRef.current
    if (!scroll) return
    // At the end of the conversation, it is kept there, in step.
    if (state.isAtBottom) {
      state.scrollTop = state.targetScrollTop
      return
    }
    // What is below `at` moved by `change`: for a reader looking at it, or past it, the view goes with it.
    if (at.getBoundingClientRect().top < scroll.getBoundingClientRect().bottom) {
      state.scrollTop += change
      capture()
    }
  }, [scrollRef, state, capture])

  const jumpToLatest = useCallback(() => {
    void scrollToBottom({ animation })
  }, [scrollToBottom, animation])

  useLayoutEffect(() => {
    const scroll = scrollRef.current!
    const content = contentRef.current!
    // Its initial ResizeObserver scroll runs on an animation frame. Place already-loaded history
    // before the first paint, using the same setter so the initial move doesn't release the lock.
    state.scrollTop = state.targetScrollTop
    capture()
    scroll.addEventListener('scroll', capture, { passive: true })
    // Keyboard scrolling animates natively. Release through the library before its next streaming
    // frame can cancel that animation; wheel escape is already handled by the library itself.
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : undefined
      if (target?.closest('input, textarea, select, [contenteditable="true"]')) return
      const upwardKey = ['ArrowUp', 'PageUp', 'Home'].includes(event.key)
      const upwardSpace = event.key === ' ' && event.shiftKey && !target?.closest('button, [role="button"]')
      if (upwardKey || upwardSpace) stopScroll()
    }
    scroll.addEventListener('keydown', onKeyDown)
    const observer = new ResizeObserver((entries) => {
      reconcile()
      // The library observes content growth. A taller composer/shorter viewport moves the bottom
      // as well, a little every frame while the composer opens to files or more lines.
      // The end of the conversation is kept at it there and then, so that the two move as one:
      // asked of the library, the move waits its turn behind the library's own eased catching-up
      // with the padding that grew, and the conversation lags under the composer and then jumps.
      if (state.isAtBottom && entries.some(({ target }) => target === scroll)) state.scrollTop = state.targetScrollTop
    })
    observer.observe(scroll)
    observer.observe(content)
    return () => {
      observer.disconnect()
      scroll.removeEventListener('scroll', capture)
      scroll.removeEventListener('keydown', onKeyDown)
    }
  }, [scrollRef, contentRef, state, stopScroll, capture, reconcile])

  // Preserve React-driven replacements before paint; observers cover subsequent layout changes.
  useLayoutEffect(reconcile)

  return { scrollRef, contentRef, atBottom: isAtBottom, scrollToBottom: jumpToLatest, reconcile, followNow, rejoin, keepPlace }
}
