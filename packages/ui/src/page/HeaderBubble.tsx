import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { cn } from '@cloudflare/kumo/utils'
import { isMotionOff } from '../motion/motion'
import './HeaderBubble.css'

export type HeaderBubbleProps<State> = {
  /**
   * What the bubble stands for. A page's header is its own, so going from one page to another
   * unmounts one bubble and mounts the next: when both have the same name the second carries on
   * from the first, and neither pops. Without a name a bubble always pops in and out.
   */
  name?: string
  /** How the bubble looks, for the one that carries on from it. */
  state?: State
  /** As a function, it is given the `state` of the bubble this one carries on from, if any. */
  children: ReactNode | ((previous: State | undefined) => ReactNode)
  /** For how the bubble sits in its header, e.g. that it may shrink. */
  className?: string
  /** Which end of its header the bubble is at, which it grows out from and shrinks away to: the start, unless it is at the end. */
  origin?: 'start' | 'end'
}

// The named bubbles on screen, each with the state it is in and where it is: once it has gone, where
// it was. One that is still there as another takes its place, such as in a pane on its way out, is
// where it is then.
type OnScreen = { state: unknown; element: HTMLElement; left?: number; top?: number }
const onScreen = new Map<string, OnScreen>()

const whereIs = ({ element, left, top }: OnScreen) => {
  if (left !== undefined && top !== undefined) return { left, top }
  return element.isConnected ? element.getBoundingClientRect() : undefined
}

// Sliding to its place from where the bubble it carries on from was, in step with what it carries
// on doing there, such as the workspace crumb growing or drawing in its title (`duration-300 ease-out`).
const SLIDE = { duration: 300, easing: 'cubic-bezier(0, 0, 0.2, 1)' }

/**
 * Plays a bubble's leaving after React has removed it, on a copy left where it was. Called while
 * the bubble is still in the document.
 */
const popOut = (element: HTMLElement, name: string | undefined) => {
  // One that cannot be seen has nothing to show leaving, as when what it is in faded out first; nor
  // has one in something that is itself leaving (`inert` on its way out, as a pane closing), which
  // goes with it rather than on its own, where whatever replaces it may be.
  if (element.checkVisibility?.({ opacityProperty: true }) === false || element.closest('[inert]')) return
  const box = element.getBoundingClientRect()
  // By the middle of its left edge, which it scales from, so it is placed right even when it is
  // caught still popping in.
  const top = box.top + (box.height - element.offsetHeight) / 2
  const ghost = element.cloneNode(true) as HTMLElement
  // Once the commit that removes it is through, and the page replacing its own is in place.
  queueMicrotask(() => {
    // It was not removed after all, or another of its name has taken its place.
    if (element.isConnected || (name !== undefined && onScreen.has(name))) return
    ghost.inert = true
    ghost.dataset.bubble = 'leaving'
    Object.assign(ghost.style, { position: 'fixed', left: `${box.left}px`, top: `${top}px` })
    // First in the document, so that it is under the bubbles of the page that has replaced its own.
    document.body.prepend(ghost)
    // Settles at once when there is no animation, as with reduced motion.
    void Promise.allSettled(ghost.getAnimations().map(({ finished }) => finished)).then(() => ghost.remove())
  })
}

/** One of the rounded buttons a page's header is made of. It pops in when it appears and out when it goes. */
export const HeaderBubble = <State,>({ name, state, children, className, origin = 'start' }: HeaderBubbleProps<State>) => {
  const ref = useRef<HTMLSpanElement>(null)
  const [predecessor] = useState(() => (name === undefined ? undefined : onScreen.get(name)))

  // Layout effects, so a bubble that is leaving can tell in the same commit that it is followed,
  // and where it was: its cleanup runs while it is still in the document.
  useLayoutEffect(() => {
    if (name === undefined) return
    const element = ref.current!
    const entry: OnScreen = { state, element }
    onScreen.set(name, entry)
    return () => {
      const box = element.getBoundingClientRect()
      entry.left = box.left
      entry.top = box.top
      if (onScreen.get(name) === entry) onScreen.delete(name)
    }
  }, [name, state])
  // Carrying on from one that was elsewhere, along the header, such as where the page before had a
  // button ahead of it, or in another header, it slides over rather than jumping. By `translate`,
  // which leaves `scale` to the popping.
  useLayoutEffect(() => {
    const from = predecessor && whereIs(predecessor)
    if (!from) return
    // One still there is on its way out with what it is in: only this one is seen.
    const still = predecessor.element.isConnected ? predecessor.element : undefined
    still?.style.setProperty('visibility', 'hidden')
    const shown = () => still?.style.removeProperty('visibility')
    if (isMotionOff()) return shown
    const { left, top } = from
    const element = ref.current!
    const box = element.getBoundingClientRect()
    const x = left - box.left
    const y = top - box.top
    if (Math.abs(x) < 1 && Math.abs(y) < 1) return shown
    const slide = element.animate([{ translate: `${x}px ${y}px` }, { translate: '0 0' }], SLIDE)
    return () => {
      slide.cancel()
      shown()
    }
  }, [predecessor])
  useLayoutEffect(() => {
    const element = ref.current!
    return () => popOut(element, name)
  }, [name])

  return (
    <span ref={ref} data-bubble={predecessor ? undefined : 'arriving'} data-origin={origin === 'end' ? 'end' : undefined} className={cn('header-bubble relative inline-flex', className)}>
      {typeof children === 'function' ? children(predecessor?.state as State | undefined) : children}
    </span>
  )
}
