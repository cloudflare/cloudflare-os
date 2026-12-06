import { describe, expect, it } from 'vitest'
import { isFiltered, matchesChangingFilters } from './reportFilter'

const held = { id: 'ada', name: 'Ada', at: new Date(), via: 'api' as const }

describe('isFiltered', () => {
  it('is any filter set', () => {
    expect(isFiltered({})).toBe(false)
    expect(isFiltered({ workspace: 'ws-1' })).toBe(true)
    expect(isFiltered({ unassigned: true })).toBe(true)
    expect(isFiltered({ unprioritized: true })).toBe(true)
  })
})

describe('matchesChangingFilters', () => {
  it('keeps a report under its status and who holds it', () => {
    expect(matchesChangingFilters({ status: 'new', assignee: held }, { status: 'new', assignee: 'ada' })).toBe(true)
    expect(matchesChangingFilters({ status: 'closed', assignee: held }, { status: 'new' })).toBe(false)
    expect(matchesChangingFilters({ status: 'new', assignee: held }, { unassigned: true })).toBe(false)
    expect(matchesChangingFilters({ status: 'new' }, { assignee: 'ada' })).toBe(false)
  })

  it('keeps a report under its priority, and one with none under No priority', () => {
    expect(matchesChangingFilters({ status: 'new', priority: 'high' }, { priority: 'high' })).toBe(true)
    expect(matchesChangingFilters({ status: 'new', priority: 'low' }, { priority: 'high' })).toBe(false)
    expect(matchesChangingFilters({ status: 'new' }, { priority: 'high' })).toBe(false)
    expect(matchesChangingFilters({ status: 'new' }, { unprioritized: true })).toBe(true)
    expect(matchesChangingFilters({ status: 'new', priority: 'low' }, { unprioritized: true })).toBe(false)
  })

  it('reads nothing a write leaves as it was filed', () => {
    expect(matchesChangingFilters({ status: 'new' }, { reporter: 'rita', workspace: 'ws-1' })).toBe(true)
  })
})
