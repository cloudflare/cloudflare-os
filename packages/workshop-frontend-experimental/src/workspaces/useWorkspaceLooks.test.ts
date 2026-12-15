import { describe, expect, it } from 'vitest'
import { lookOver } from './useWorkspaceLooks'

describe('lookOver', () => {
  it('is the guess until the user chooses, and then theirs for what they chose', () => {
    expect(lookOver({ icon: 'chart', color: 'blue' }, undefined)).toEqual({ icon: 'chart', color: 'blue' })
    expect(lookOver(undefined, { color: 'pink' })).toEqual({ color: 'pink' })
    expect(lookOver({ icon: 'chart', color: 'blue' }, { icon: undefined, color: 'pink' })).toEqual({ icon: 'chart', color: 'pink' })
    expect(lookOver(undefined, undefined)).toBeUndefined()
  })
})
