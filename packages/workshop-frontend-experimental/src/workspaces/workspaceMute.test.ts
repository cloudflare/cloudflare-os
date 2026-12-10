import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MUTE_DURATIONS } from '@/blocks/muteDurations'
import { isWorkspaceMuted, muteFor, nextMuteEnd } from './workspaceMute'

describe('isWorkspaceMuted', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T12:00:00Z'))
  })
  afterEach(() => vi.useRealTimers())

  it('is not muted with no mute', () => {
    expect(isWorkspaceMuted({})).toBe(false)
  })

  it('is muted until unmuted when the mute is indefinite', () => {
    expect(isWorkspaceMuted({ notificationMute: { indefinite: true } })).toBe(true)
  })

  it('is muted until a time, and no longer once it has passed', () => {
    expect(isWorkspaceMuted({ notificationMute: { until: new Date('2026-01-01T13:00:00Z') } })).toBe(true)
    expect(isWorkspaceMuted({ notificationMute: { until: new Date('2026-01-01T11:00:00Z') } })).toBe(false)
  })
})

describe('muteFor', () => {
  // A quarter past three in the afternoon, wherever the tests run.
  const now = new Date(2026, 10, 17, 15, 15, 30)
  const hoursOn = (mute: ReturnType<typeof muteFor>) => (mute.until!.getTime() - now.getTime()) / 3_600_000

  it('mutes for a number of hours or days from now', () => {
    expect(hoursOn(muteFor('hour', now))).toBe(1)
    expect(hoursOn(muteFor('3-hours', now))).toBe(3)
    expect(hoursOn(muteFor('day', now))).toBe(24)
    expect(hoursOn(muteFor('3-days', now))).toBe(72)
  })

  it('mutes until the end of the day at the viewer’s own next midnight', () => {
    expect(muteFor('today', now)).toEqual({ until: new Date(2026, 10, 18, 0, 0, 0, 0) })
    // The last moment of a day is still that day, and midnight itself is the day it starts.
    expect(muteFor('today', new Date(2026, 10, 17, 23, 59, 59, 999))).toEqual({ until: new Date(2026, 10, 18) })
    expect(muteFor('today', new Date(2026, 10, 17))).toEqual({ until: new Date(2026, 10, 18) })
    // Across the end of a month and of a year.
    expect(muteFor('today', new Date(2026, 11, 31, 9))).toEqual({ until: new Date(2027, 0, 1) })
  })

  it('mutes until it is turned back on, with no time to end at', () => {
    expect(muteFor('indefinite', now)).toEqual({ indefinite: true })
  })

  it('leaves the time it counts from as it was', () => {
    const from = new Date(now)
    muteFor('today', from)
    expect(from).toEqual(now)
  })

  it('makes a mute of every length a menu offers, each one on from the moment it is made', () => {
    vi.useFakeTimers()
    vi.setSystemTime(now)
    try {
      for (const { id } of MUTE_DURATIONS) expect(isWorkspaceMuted({ notificationMute: muteFor(id) })).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })
})

const until = (time: string) => ({ notificationMute: { until: new Date(time) } })

describe('nextMuteEnd', () => {
  const now = Date.parse('2026-01-01T12:00:00Z')

  it('is when the first mute that is still on ends', () => {
    expect(nextMuteEnd([until('2026-01-01T15:00:00Z'), until('2026-01-01T13:00:00Z'), until('2026-01-02T00:00:00Z')], now)).toBe(Date.parse('2026-01-01T13:00:00Z'))
  })

  it('passes over a mute that has run out, one that ends at no time, and a workspace that is not muted', () => {
    expect(nextMuteEnd([until('2026-01-01T11:00:00Z'), { notificationMute: { indefinite: true } }, {}, until('2026-01-01T12:30:00Z')], now)).toBe(Date.parse('2026-01-01T12:30:00Z'))
    // One ending this instant is over already, as `isWorkspaceMuted` has it.
    expect(nextMuteEnd([until('2026-01-01T12:00:00Z')], now)).toBeUndefined()
  })

  it('is nothing where no mute ends by itself', () => {
    expect(nextMuteEnd([], now)).toBeUndefined()
    expect(nextMuteEnd([{ notificationMute: { indefinite: true } }, {}], now)).toBeUndefined()
  })
})
