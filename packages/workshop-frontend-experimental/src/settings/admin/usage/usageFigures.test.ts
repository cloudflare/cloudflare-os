import { describe, expect, it } from 'vitest'
import type { AdminUsagePerson } from '@gadgets/workshop-shared/api'
import {
  binned, binnedRanges, callsBySource, changeArrow, changeOf, changeDetail, formatLastDay, utcDay, nameOfId, isInactive, shownColumns, windowDays, comparesWithBefore, firstRecordedDay, describeChange, formatAxisMoney, formatChange, formatDay, formatMoney, formatShare, modelName, sentenceCase, tidyModelId, trackingStartIn, updatedNote,
  usageNarrowOf, usageShownFor, usageShownOf,
} from './usageFigures'

describe('formatMoney', () => {
  it('keeps cents below ten thousand, whole dollars below a million, and three figures from there', () => {
    expect(formatMoney(0)).toBe('$0.00')
    expect(formatMoney(0.004)).toBe('<$0.01')
    expect(formatMoney(0.42)).toBe('$0.42')
    expect(formatMoney(12.3)).toBe('$12.30')
    expect(formatMoney(999.99)).toBe('$999.99')
    expect(formatMoney(999.996)).toBe('$1,000.00')
    expect(formatMoney(1042.4)).toBe('$1,042.40')
    expect(formatMoney(9999.4)).toBe('$9,999.40')
    expect(formatMoney(12_340)).toBe('$12,340')
    expect(formatMoney(142_000)).toBe('$142,000')
    expect(formatMoney(1_234_000)).toBe('$1.23M')
  })

  it('writes a negative amount with a minus sign', () => {
    expect(formatMoney(-3.5)).toBe('−$3.50')
  })
})

describe('formatAxisMoney', () => {
  it('gives every tick of an axis the same decimals', () => {
    expect(formatAxisMoney(0, 0.25)).toBe('$0.00')
    expect(formatAxisMoney(0.25, 0.25)).toBe('$0.25')
    expect(formatAxisMoney(5, 5)).toBe('$5')
    expect(formatAxisMoney(2.5, 2.5)).toBe('$2.50')
    expect(formatAxisMoney(2000, 500)).toBe('$2,000')
  })
})

describe('changeOf and formatChange', () => {
  it('gives a rounded percentage against the window before', () => {
    expect(formatChange(changeOf({ value: 112, previous: 100 }))).toBe('+12%')
    expect(formatChange(changeOf({ value: 96, previous: 100 }))).toBe('−4%')
    expect(formatChange(changeOf({ value: 50, previous: 50 }))).toBe('Same')
  })

  it('has no percentage where there was nothing before', () => {
    expect(formatChange(changeOf({ value: 3, previous: 0 }))).toBe('New')
    expect(formatChange(changeOf({ value: 0, previous: 0 }))).toBe('—')
  })

  it('says the change in words for a screen reader', () => {
    expect(describeChange(changeOf({ value: 112, previous: 100 }), 30)).toBe('up 12% on the previous 30 days')
    expect(describeChange(changeOf({ value: 10, previous: 20 }), 7)).toBe('down 50% on the previous 7 days')
    expect(describeChange(changeOf({ value: 3, previous: 0 }), 7)).toBe('none in the previous 7 days')
  })
})

describe('changeArrow', () => {
  it('draws a rise or fall as an arrow and how far, without its sign', () => {
    expect(changeArrow(changeOf({ value: 112, previous: 100 }))).toEqual({ direction: 'up', size: '12%' })
    expect(changeArrow(changeOf({ value: 2, previous: 5 }))).toEqual({ direction: 'down', size: '3' })
  })

  it('writes a difference in money as money, but a percentage as one', () => {
    expect(changeArrow(changeOf({ value: 9.4, previous: 7.38 }), formatMoney)).toEqual({ direction: 'up', size: '$2.02' })
    expect(changeArrow(changeOf({ value: 118, previous: 123 }), formatMoney)).toEqual({ direction: 'down', size: '4%' })
    expect(formatChange(changeOf({ value: 9.4, previous: 7.38 }), formatMoney)).toBe('+$2.02')
    expect(describeChange(changeOf({ value: 1.3, previous: 2.5 }), 30, formatMoney)).toBe('down $1.20 on the previous 30 days')
  })

  it('leaves Same, New and nothing either time to words', () => {
    expect(changeArrow(changeOf({ value: 50, previous: 50 }))).toBeUndefined()
    expect(changeArrow(changeOf({ value: 3, previous: 0 }))).toBeUndefined()
    expect(changeArrow(changeOf({ value: 0, previous: 0 }))).toBeUndefined()
  })
})

describe('formatShare', () => {
  it('is unknown of nothing', () => {
    expect(formatShare(41, 50)).toBe('82%')
    expect(formatShare(0, 0)).toBe('—')
    expect(formatShare(1.73, 463.53)).toBe('<1%')
    expect(formatShare(0, 463.53)).toBe('0%')
  })
})

describe('modelName', () => {
  it('names a model as the model pickers do, with or without its provider', () => {
    expect(modelName('claude-sonnet-5-5')).toBe('Claude Sonnet 5.5')
    expect(modelName('anthropic/claude-opus-5-5')).toBe('Claude Opus 5.5')
  })

  it('names one it does not know by its id after any provider, and the rest as Other', () => {
    expect(modelName('workers-ai/@cf/meta/llama-4-scout')).toBe('Llama 4 Scout')
    expect(modelName('my-model')).toBe('My Model')
    expect(modelName('other')).toBe('Other')
  })
})

describe('formatDay', () => {
  it('reads the day in UTC, and leaves one it cannot read as it is', () => {
    expect(formatDay('2026-12-01')).toBe('Dec 1')
    expect(formatDay('soon')).toBe('soon')
  })
})

describe('usageShownOf', () => {
  it('keeps the view and the window the part has', () => {
    expect(usageShownOf({ view: 'people', days: 7 })).toEqual({ view: 'people', days: 7 })
    expect(usageShownOf({ view: 'blueprints', days: '90' })).toEqual({ view: 'blueprints', days: 90 })
  })

  it('leaves out the defaults and whatever it cannot use', () => {
    expect(usageShownOf({ view: 'overview', days: 30 })).toEqual({})
    expect(usageShownOf({ view: 'risk', days: 12, kind: 'grant' })).toEqual({})
  })

  it('writes back what it reads', () => {
    expect(usageShownFor('overview', 30)).toEqual({})
    expect(usageShownFor('people', 7)).toEqual({ view: 'people', days: 7 })
    expect(usageShownOf(usageShownFor('blueprints', 90))).toEqual({ view: 'blueprints', days: 90 })
  })

  it('keeps what each list is narrowed to and turned to, and only what that list has', () => {
    expect(usageShownOf({ view: 'people', show: 'weekly', model: 'claude-opus', page: '3' })).toEqual({ view: 'people', show: 'weekly', model: 'claude-opus', page: 3 })
    expect(usageShownOf({ view: 'gadgets', show: 'madeInWindow', sharing: 'link' })).toEqual({ view: 'gadgets', show: 'madeInWindow', sharing: 'link' })
    expect(usageShownOf({ view: 'gadgets', show: 'weekly', model: 'x' })).toEqual({ view: 'gadgets' })
    expect(usageShownOf({ view: 'workspaces', show: 'dormant', page: '2' })).toEqual({ view: 'workspaces', show: 'dormant', page: 2 })
    expect(usageShownOf({ view: 'workspaces', show: 'used', sharing: 'link' })).toEqual({ view: 'workspaces' })
    expect(usageShownOf({ view: 'blueprints', show: 'used', page: 2 })).toEqual({ view: 'blueprints' })
  })

  it('never narrows to a model and a source at once, nor to no model, nor to the first page', () => {
    expect(usageShownOf({ view: 'people', model: 'claude-opus', source: 'chat' })).toEqual({ view: 'people', model: 'claude-opus' })
    expect(usageShownOf({ view: 'people', model: 'other', page: 1 })).toEqual({ view: 'people' })
  })
})

describe('usageNarrowOf', () => {
  it('narrows the list a figure leads to as the figure counts', () => {
    expect(usageNarrowOf({ view: 'people', droppedOff: true })).toEqual({ show: 'droppedOff' })
    expect(usageNarrowOf({ view: 'people', spendOn: { source: 'agent' }, sort: 'spend' })).toEqual({ source: 'agent' })
    expect(usageNarrowOf({ view: 'gadgets', filter: 'usedByOthers' })).toEqual({ show: 'usedByOthers' })
    expect(usageNarrowOf({ view: 'workspaces', filter: 'shared', sort: 'members' })).toEqual({ show: 'shared' })
    expect(usageNarrowOf({ view: 'blueprints' })).toEqual({})
  })
})

describe('updatedNote', () => {
  it('fits a list’s words into a sentence', () => {
    expect(updatedNote('Just now')).toBe('Updated just now')
    expect(updatedNote('5 min ago')).toBe('Updated 5 min ago')
    expect(updatedNote('Monday')).toBe('Updated Monday')
  })
})

describe('trackingStartIn', () => {
  it('is the day recording began only where the window reaches back before it', () => {
    expect(trackingStartIn('2026-11-13', '2026-12-01')).toBe('2026-12-01')
    expect(trackingStartIn('2026-11-13', '2026-10-01')).toBeUndefined()
    expect(trackingStartIn('2026-11-13', undefined)).toBeUndefined()
  })
})

describe('comparesWithBefore', () => {
  it('compares only with a window before that was recorded all through', () => {
    // The window from Nov 13 for 30 days has the 30 days from Oct 14 before it.
    expect(comparesWithBefore('2026-11-13', 30, '2026-10-14')).toBe(true)
    expect(comparesWithBefore('2026-11-13', 30, '2026-10-15')).toBe(false)
    expect(comparesWithBefore('2026-11-13', 30, '2026-12-01')).toBe(false)
    expect(comparesWithBefore('2026-11-13', 30, undefined)).toBe(false)
  })
})

describe('firstRecordedDay', () => {
  it('finds the first day on or after recording began', () => {
    expect(firstRecordedDay(['2026-12-01', '2026-12-02', '2026-12-03'], '2026-12-02')).toBe(1)
    expect(firstRecordedDay(['2026-12-01', '2026-12-02'], '2026-01-01')).toBe(0)
    expect(firstRecordedDay(['2026-12-01', '2026-12-02'], undefined)).toBe(2)
  })
})

describe('binned', () => {
  it('sums days into runs counted back from the last', () => {
    expect(binned([1, 2, 3, 4, 5], 5)).toEqual([1, 2, 3, 4, 5])
    expect(binned([1, 0, 0, 1, 1, 0, 2], 3)).toEqual([1, 1, 3])
    expect(binned(Array(90).fill(1), 15)).toEqual(Array(15).fill(6))
    expect(binned([], 15)).toEqual([])
  })
})

describe('windowDays and binnedRanges', () => {
  it('lists a window’s days, and says what each run is of', () => {
    const days = windowDays('2026-11-28', 7)
    expect(days).toEqual(['2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03', '2026-12-04'])
    expect(binnedRanges(days, 7)[6]).toBe('Dec 4')
    expect(binnedRanges(days, 3)).toEqual(['Nov 28', 'Nov 29 – Dec 1', 'Dec 2 – 4'])
  })
})

const idlePerson = (gadgetsUsed: number): AdminUsagePerson => ({ id: 'a', name: 'A', isAdmin: false, tier: 'inactive', activeDays: 0, workspaces: 0, turns: 0, spend: 0, gadgetsBuilt: 0, gadgetsUsed, peopleReached: 0, blueprintCopies: 0 })

describe('isInactive', () => {
  it('is someone with nothing at all in the window', () => {
    expect(isInactive(idlePerson(0))).toBe(true)
    expect(isInactive(idlePerson(1))).toBe(false)
    // Away, but their gadget reached someone.
    expect(isInactive({ ...idlePerson(0), peopleReached: 2 })).toBe(false)
  })
})

describe('shownColumns', () => {
  it('shows each column as chosen, and as by default where it was not', () => {
    const columns = [{ id: 'a', shown: true }, { id: 'b', shown: false }, { id: 'c', shown: true }]
    expect([...shownColumns(columns, {})]).toEqual(['a', 'c'])
    expect([...shownColumns(columns, { b: true, c: false, gone: true })]).toEqual(['a', 'b'])
  })
})

describe('nameOfId', () => {
  it('reads an id as words', () => {
    expect(nameOfId('pull_request')).toBe('Pull request')
    expect(nameOfId('mergeRequest')).toBe('Merge request')
    expect(nameOfId('issue')).toBe('Issue')
  })
})

describe('callsBySource', () => {
  it('adds up every gatekeeper’s calls by source', () => {
    const one = { bySource: [{ source: 'chat' as const, calls: 3 }, { source: 'gadget' as const, calls: 1 }] }
    const two = { bySource: [{ source: 'chat' as const, calls: 2 }, { source: 'gadget' as const, calls: 0 }] }
    expect(callsBySource([one, two])).toEqual([{ source: 'chat', calls: 5 }, { source: 'gadget', calls: 1 }])
  })
})

describe('tidyModelId', () => {
  it('names a model the catalog does not', () => {
    expect(tidyModelId('gpt-5.2')).toBe('GPT-5.2')
    expect(tidyModelId('gpt-oss-120b')).toBe('GPT OSS 120B')
    expect(tidyModelId('llama-4-scout-17b-16e-instruct')).toBe('Llama 4 Scout 17B 16E Instruct')
    expect(tidyModelId('gemini-3-pro')).toBe('Gemini 3 Pro')
  })
})

describe('small bases', () => {
  it('gives counts rather than a percentage from fewer than ten', () => {
    expect(formatChange(changeOf({ value: 7, previous: 4 }))).toBe('+3')
    expect(formatChange(changeOf({ value: 2, previous: 4 }))).toBe('−2')
    expect(formatChange(changeOf({ value: 4, previous: 4 }))).toBe('Same')
  })
})

describe('sentenceCase', () => {
  it('writes a label in sentence case, keeping names in capitals as they are', () => {
    expect(sentenceCase('Outlook Calendar')).toBe('Outlook calendar')
    expect(sentenceCase('Page or Database')).toBe('Page or database')
    expect(sentenceCase('Pull Request')).toBe('Pull request')
    expect(sentenceCase('SharePoint file')).toBe('SharePoint file')
  })
})

describe('formatLastDay', () => {
  it('says today and yesterday in words, and other days by date, with the year from another year', () => {
    expect(formatLastDay('2026-12-12', '2026-12-12')).toBe('Today')
    expect(formatLastDay('2026-12-11', '2026-12-12')).toBe('Yesterday')
    expect(formatLastDay('2026-12-08', '2026-12-12')).toBe('Dec 8')
    expect(formatLastDay('2025-12-31', '2026-01-01')).toBe('Yesterday')
    expect(formatLastDay('2025-11-30', '2026-01-01')).toBe('Nov 30, 2025')
  })
})

describe('utcDay and changeDetail', () => {
  it('reads a time as its UTC day, and says what a change was from exactly', () => {
    expect(utcDay(Date.UTC(2026, 11, 11, 23, 30))).toBe('2026-12-11')
    expect(changeDetail({ value: 157, previous: 100 }, 30)).toBe('Previous 30 days: 100 (+57%)')
    expect(changeDetail({ value: 7, previous: 3 }, 7)).toBe('Previous 7 days: 3 (+133.3%)')
    expect(changeDetail({ value: 3, previous: 0 }, 7)).toBe('Previous 7 days: 0')
  })
})
