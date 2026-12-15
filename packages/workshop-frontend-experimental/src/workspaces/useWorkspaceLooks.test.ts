import { describe, expect, it } from 'vitest'
import { lookOver } from './useWorkspaceLooks'

describe('lookOver', () => {
  it('is what is under until something is said over it, and then that for what it says', () => {
    expect(lookOver({ icon: 'chart', color: 'blue' }, undefined)).toEqual({ icon: 'chart', color: 'blue' })
    expect(lookOver(undefined, { color: 'pink' })).toEqual({ color: 'pink' })
    expect(lookOver({ icon: 'chart', color: 'blue' }, { icon: undefined, color: 'pink' })).toEqual({ icon: 'chart', color: 'pink' })
    expect(lookOver(undefined, undefined)).toBeUndefined()
  })
})
