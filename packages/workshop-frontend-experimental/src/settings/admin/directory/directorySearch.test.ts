import { describe, expect, it } from 'vitest'
import { directoryOf } from './directorySearch'

describe('directoryOf', () => {
  it('is the people where the address says nothing, and the workspaces where it names them', () => {
    expect(directoryOf({})).toEqual({})
    expect(directoryOf({ list: 'workspaces' })).toEqual({ list: 'workspaces' })
    expect(directoryOf({ list: 'gadgets' })).toEqual({})
  })

  it('names one account or workspace, the account where an address has both', () => {
    expect(directoryOf({ user: 'ada@example.com', list: 'workspaces' })).toEqual({ user: 'ada@example.com' })
    expect(directoryOf({ workspace: 'abc' })).toEqual({ workspace: 'abc' })
    expect(directoryOf({ user: 'ada', workspace: 'abc' })).toEqual({ user: 'ada' })
  })

  it('keeps the feedback report an account or a workspace was opened from, and none beside a listing', () => {
    expect(directoryOf({ workspace: 'abc', report: 'r-1' })).toEqual({ workspace: 'abc', report: 'r-1' })
    expect(directoryOf({ user: 'ada', report: 7 })).toEqual({ user: 'ada', report: '7' })
    expect(directoryOf({ workspace: 'abc', report: '' })).toEqual({ workspace: 'abc' })
    expect(directoryOf({ list: 'workspaces', report: 'r-1' })).toEqual({ list: 'workspaces' })
  })

  it('takes an id written as a number, and none that is empty or longer than any id', () => {
    expect(directoryOf({ workspace: 12 })).toEqual({ workspace: '12' })
    expect(directoryOf({ user: '' })).toEqual({})
    expect(directoryOf({ user: 'a'.repeat(1001) })).toEqual({})
  })
})
