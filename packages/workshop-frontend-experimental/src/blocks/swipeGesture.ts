/** How far a press moves before it is told what it is. */
export const SWIPE_SLOP = 6

/** How far left a row is swiped for letting go to do its action. */
export const SWIPE_COMMIT = 72

/**
 * What a press that has moved `dx`, `dy` from where it started is: a swipe, mostly leftward, a
 * drag, any other way, or not yet known, until it has moved `SWIPE_SLOP`.
 */
export const gestureOf = (dx: number, dy: number): 'swipe' | 'drag' | undefined => {
  if (Math.hypot(dx, dy) < SWIPE_SLOP) return undefined
  return dx < 0 && -dx > Math.abs(dy) * 1.2 ? 'swipe' : 'drag'
}

/**
 * Where a row swiped `dx` from where it was taken is drawn: with the pointer leftward until a
 * little past `commit`, and resisting beyond, as a notification does on a phone. Rightward it barely
 * moves, as there is nothing that way.
 */
export const swipeOffset = (dx: number, commit = SWIPE_COMMIT) => {
  if (dx > 0) return dx / (1 + dx / 12)
  const free = commit * 1.25
  const over = -dx - free
  return over <= 0 ? dx : -(free + over / (1 + over / 80))
}
