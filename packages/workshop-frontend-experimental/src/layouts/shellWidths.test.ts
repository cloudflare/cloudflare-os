import { describe, expect, it } from 'vitest'
import { roomForEnd } from './shellWidths'

describe('room for a column along the far edge', () => {
  it('leaves the page room to read beside the sidebar as it is and the column at its narrowest', () => {
    // 248 + 12 + 480 + 12 + 208
    expect(roomForEnd(960, undefined)).toBe(true)
    expect(roomForEnd(959, undefined)).toBe(false)
    expect(roomForEnd(959, { collapsed: true, width: 248 })).toBe(true)
    expect(roomForEnd(960, { collapsed: false, width: 400 })).toBe(false)
  })

  it('reads the sidebar within its limits', () => {
    expect(roomForEnd(920, { collapsed: false, width: 0 })).toBe(true)
    expect(roomForEnd(1111, { collapsed: false, width: 9999 })).toBe(false)
    expect(roomForEnd(1112, { collapsed: false, width: 9999 })).toBe(true)
  })
})
