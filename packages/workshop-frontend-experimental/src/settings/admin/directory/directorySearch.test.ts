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

  it('takes an id that an address did not quote as the id that reads so, and none that is empty', () => {
    expect(directoryOf({ workspace: 12 })).toEqual({ workspace: '12' })
    // Accounts may be named so, and an older link's address gives them as what they look like.
    expect(directoryOf({ user: true })).toEqual({ user: 'true' })
    expect(directoryOf({ user: null })).toEqual({ user: 'null' })
    expect(directoryOf({ user: '' })).toEqual({})
  })

  it('keeps an id whole, however long', () => {
    const long = `${'a'.repeat(1200)}@example.com`
    expect(directoryOf({ user: long })).toEqual({ user: long })
  })
})
