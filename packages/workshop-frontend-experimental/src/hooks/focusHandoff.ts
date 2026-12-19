import { useEffect, type RefObject } from 'react'

// Where focus is to go next, and until when: a control that is about to go, as a button that
// puts away what it is in, says which control is to have focus once it has gone.
let handoff: { to: string; until: number } | undefined

// Long enough for what comes in its place to be drawn, and no longer, so that a hand-off nothing
// took is not taken later by a control that comes for another reason.
const HELD_FOR = 1000

/**
 * Hands focus on to the control named `to` (`useTakesFocus`) as soon as it is drawn: for a control
 * that is about to go, so that focus is not left on the page's body.
 */
export const passFocus = (to: string) => {
  handoff = { to, until: performance.now() + HELD_FOR }
}

/** Whether focus was handed to `name` and is not taken yet: then it is taken. */
export const takeFocus = (name: string) => {
  if (handoff?.to !== name) return false
  const live = performance.now() < handoff.until
  handoff = undefined
  return live
}

/**
 * Focuses the control `ref` names, as `name`, when focus was handed to it (`passFocus`), once it
 * is drawn.
 */
export const useTakesFocus = (name: string, ref: RefObject<HTMLElement | null>) => {
  useEffect(() => {
    if (ref.current && takeFocus(name)) ref.current.focus({ preventScroll: true })
  })
}

/**
 * Focuses a region that is not itself a control, such as a page or a pane, where focus would
 * otherwise be left on the page's body: focusable only while it has focus so, so that a click in
 * it still leaves focus where the browser puts it, and the keys then scroll what was clicked.
 */
export const focusRegion = (region: HTMLElement | null | undefined) => {
  if (!region) return
  if (!region.hasAttribute('tabindex')) {
    region.tabIndex = -1
    region.addEventListener('blur', () => region.removeAttribute('tabindex'), { once: true })
  }
  region.focus({ preventScroll: true })
}
