import { describe, expect, it } from 'vitest'
import { dayAfterKey, dayAt, labelledDays, niceTicks } from './chartScale'

describe('niceTicks', () => {
  it('steps round numbers from zero to just past the highest value', () => {
    expect(niceTicks(87)).toEqual([0, 25, 50, 75, 100])
    expect(niceTicks(9.3)).toEqual([0, 2.5, 5, 7.5, 10])
    expect(niceTicks(0.37)).toEqual([0, 0.1, 0.2, 0.3, 0.4])
    expect(niceTicks(100)).toEqual([0, 25, 50, 75, 100])
  })

  it('steps counts by whole numbers', () => {
    expect(niceTicks(3, { integer: true })).toEqual([0, 1, 2, 3])
    expect(niceTicks(1, { integer: true })).toEqual([0, 1])
  })

  it('keeps a shape with nothing to show', () => {
    expect(niceTicks(0)).toEqual([0, 0.25, 0.5, 0.75, 1])
    expect(niceTicks(0, { integer: true })).toEqual([0, 1, 2, 3, 4])
  })
})

describe('labelledDays', () => {
  it('names days evenly, counting back from the last', () => {
    expect(labelledDays(7, 10)).toEqual([0, 1, 2, 3, 4, 5, 6])
    expect(labelledDays(30, 5)).toEqual([5, 11, 17, 23, 29])
    expect(labelledDays(0, 5)).toEqual([])
  })
})

describe('dayAt', () => {
  it('finds the band under a point, kept within the days', () => {
    expect(dayAt(0, 300, 30)).toBe(0)
    expect(dayAt(155, 300, 30)).toBe(15)
    expect(dayAt(400, 300, 30)).toBe(29)
    expect(dayAt(-4, 300, 30)).toBe(0)
  })
})

describe('dayAfterKey', () => {
  it('moves a day at a time, and to either end', () => {
    expect(dayAfterKey('ArrowLeft', 4, 7)).toBe(3)
    expect(dayAfterKey('ArrowRight', 6, 7)).toBe(6)
    expect(dayAfterKey('ArrowLeft', 0, 7)).toBe(0)
    expect(dayAfterKey('Home', 4, 7)).toBe(0)
    expect(dayAfterKey('End', 0, 7)).toBe(6)
  })

  it('starts from today, and ignores other keys', () => {
    expect(dayAfterKey('ArrowLeft', undefined, 7)).toBe(6)
    expect(dayAfterKey('Enter', 3, 7)).toBeUndefined()
  })
})
