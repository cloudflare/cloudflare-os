import { describe, expect, it } from 'vitest'
import { roomForEnd } from './shellWidths'

describe('room for a column along the far edge', () => {
  it('leaves the page room to read beside the sidebar as it is', () => {
    // 248 + 12 + 480 + 12 + 248
    expect(roomForEnd(1000, undefined, 248)).toBe(true)
    expect(roomForEnd(999, undefined, 248)).toBe(false)
    expect(roomForEnd(999, { collapsed: true, width: 248 }, 248)).toBe(true)
    expect(roomForEnd(1000, { collapsed: false, width: 400 }, 248)).toBe(false)
  })

  it('reads each width within its limits', () => {
    expect(roomForEnd(960, { collapsed: false, width: 0 }, 0)).toBe(true)
    expect(roomForEnd(1303, { collapsed: false, width: 9999 }, 9999)).toBe(false)
    expect(roomForEnd(1304, { collapsed: false, width: 9999 }, 9999)).toBe(true)
  })
})
