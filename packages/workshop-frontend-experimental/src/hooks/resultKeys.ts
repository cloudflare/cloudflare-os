import type { KeyboardEvent } from 'react'

/** Marks the link that opens a result of a list, which the arrow keys go between (`resultKeys`). */
export const RESULT_ATTRIBUTE = 'data-result'

/** Where a result is on the screen. */
export type ResultBox = { left: number; top: number; width: number; height: number }

type Arrow = 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight'

const middle = ({ left, top, width, height }: ResultBox) => ({ x: left + width / 2, y: top + height / 2 })

// On one line: each one's middle is within the other's height.
const sameLine = (a: ResultBox, b: ResultBox) => {
  const [ma, mb] = [middle(a), middle(b)]
  return Math.abs(ma.y - mb.y) < Math.min(a.height, b.height) / 2
}

/**
 * Which of `boxes` an arrow key goes to from the one at `from`, as rows or cards are laid out:
 * up and down to the nearest line above or below, to the one there nearest across, and left and
 * right along the line. `undefined` where there is none that way.
 */
export const nextResult = (boxes: readonly ResultBox[], from: number, key: Arrow): number | undefined => {
  const at = boxes[from]
  const here = middle(at)
  const indexed = boxes.map((box, index) => ({ box, index })).filter(({ index }) => index !== from)
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const along = indexed
      .filter(({ box }) => sameLine(box, at) && (key === 'ArrowRight' ? middle(box).x > here.x : middle(box).x < here.x))
      .toSorted((a, b) => Math.abs(middle(a.box).x - here.x) - Math.abs(middle(b.box).x - here.x))
    return along[0]?.index
  }
  const down = key === 'ArrowDown'
  const beyond = indexed.filter(({ box }) => !sameLine(box, at) && (down ? middle(box).y > here.y : middle(box).y < here.y))
  if (beyond.length === 0) return undefined
  // The nearest line that way, then the one on it nearest across.
  const nearest = beyond.toSorted((a, b) => Math.abs(middle(a.box).y - here.y) - Math.abs(middle(b.box).y - here.y))[0]
  return beyond
    .filter(({ box }) => sameLine(box, nearest.box))
    .toSorted((a, b) => Math.abs(middle(a.box).x - here.x) - Math.abs(middle(b.box).x - here.x))[0].index
}

const isArrow = (key: string): key is Arrow => key === 'ArrowUp' || key === 'ArrowDown' || key === 'ArrowLeft' || key === 'ArrowRight'

// The results as they are shown: not a copy left behind as one moves to another group, which is
// out of reach.
const resultsIn = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLElement>(`[${RESULT_ATTRIBUTE}]`)].filter((element) => element.getClientRects().length > 0 && !element.closest('[inert], [aria-hidden="true"]'))

const go = (element: HTMLElement) => {
  element.focus()
  element.scrollIntoView({ block: 'nearest' })
}

/**
 * The keys of a list's search and results, for its container's `onKeyDown`: Enter in the search
 * opens the first result, Down goes from the search to it, the arrow keys go between the results
 * (`nextResult`) and Up from the first line goes back to the search. A key held with another, such
 * as Alt, which moves a starred one, is left alone.
 */
export const resultKeys = (event: KeyboardEvent<HTMLElement>) => {
  if (event.altKey || event.metaKey || event.ctrlKey || event.shiftKey || event.nativeEvent.isComposing) return
  const target = event.target
  if (!(target instanceof HTMLElement)) return
  const search = event.currentTarget.querySelector<HTMLInputElement>('input[type="search"]')
  const results = resultsIn(event.currentTarget)
  if (target === search) {
    if ((event.key !== 'Enter' && event.key !== 'ArrowDown') || results.length === 0) return
    event.preventDefault()
    if (event.key === 'Enter') results[0].click()
    else go(results[0])
    return
  }
  const from = results.indexOf(target)
  if (from < 0 || !isArrow(event.key)) return
  event.preventDefault()
  const to = nextResult(results.map((element) => element.getBoundingClientRect()), from, event.key)
  if (to !== undefined) go(results[to])
  else if (event.key === 'ArrowUp' && search) search.focus()
}
