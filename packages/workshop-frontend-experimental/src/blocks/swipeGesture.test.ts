import { describe, expect, it } from 'vitest'
import { gestureOf, SWIPE_COMMIT, swipeOffset } from './swipeGesture'

describe('gestureOf', () => {
  it('waits until the press has moved far enough to tell', () => {
    expect(gestureOf(-3, 1)).toBeUndefined()
  })

  it('takes a mostly leftward move for a swipe, and anything else for a drag', () => {
    expect(gestureOf(-10, 2)).toBe('swipe')
    expect(gestureOf(10, 0)).toBe('drag')
    expect(gestureOf(-6, -8)).toBe('drag')
    expect(gestureOf(0, -10)).toBe('drag')
  })
})

describe('swipeOffset', () => {
  it('follows the pointer leftward until a little past where letting go does the action', () => {
    expect(swipeOffset(-40)).toBe(-40)
    expect(swipeOffset(-SWIPE_COMMIT)).toBe(-SWIPE_COMMIT)
  })

  it('resists beyond, moving less the further it goes, without ever turning back', () => {
    const near = swipeOffset(-SWIPE_COMMIT * 2)
    const far = swipeOffset(-SWIPE_COMMIT * 4)
    expect(near).toBeGreaterThan(-SWIPE_COMMIT * 2)
    expect(far).toBeLessThan(near)
    expect(near - far).toBeLessThan(SWIPE_COMMIT * 2)
  })

  it('barely moves rightward', () => {
    expect(swipeOffset(200)).toBeLessThan(12)
    expect(swipeOffset(200)).toBeGreaterThan(0)
  })
})
