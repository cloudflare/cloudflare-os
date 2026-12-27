import { describe, expect, it } from 'vitest'
import { nextResult, type ResultBox } from './resultKeys'

const box = (left: number, top: number, width = 100, height = 40): ResultBox => ({ left, top, width, height })

describe('nextResult', () => {
  // Rows, one under another.
  const rows = [box(0, 0, 600), box(0, 48, 600), box(0, 96, 600)]

  it('goes up and down rows, and nowhere along them', () => {
    expect(nextResult(rows, 0, 'ArrowDown')).toBe(1)
    expect(nextResult(rows, 1, 'ArrowUp')).toBe(0)
    expect(nextResult(rows, 2, 'ArrowDown')).toBeUndefined()
    expect(nextResult(rows, 0, 'ArrowUp')).toBeUndefined()
    expect(nextResult(rows, 1, 'ArrowRight')).toBeUndefined()
  })

  // Cards, three to a line, the last line with one, and a group's label between the lines.
  const cards = [box(0, 0), box(110, 0), box(220, 0), box(0, 80), box(110, 80), box(220, 80), box(0, 200)]

  it('goes along a line of cards, and to the nearest across on the line above or below', () => {
    expect(nextResult(cards, 0, 'ArrowRight')).toBe(1)
    expect(nextResult(cards, 2, 'ArrowRight')).toBeUndefined()
    expect(nextResult(cards, 4, 'ArrowLeft')).toBe(3)
    expect(nextResult(cards, 1, 'ArrowDown')).toBe(4)
    expect(nextResult(cards, 5, 'ArrowDown')).toBe(6)
    expect(nextResult(cards, 6, 'ArrowUp')).toBe(3)
  })
})
