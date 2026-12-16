import { describe, expect, it } from 'vitest'
import { grantStanding } from './reportGrant'

const NOW = Date.UTC(2026, 11, 4, 12)
const MINUTE = 60_000

describe('grantStanding', () => {
  it('says the hours left, the minutes in its last hour, or how it ended', () => {
    expect(grantStanding({ id: 'g', scope: 'workspace', expiresAt: new Date(NOW + 130 * MINUTE) }, NOW)).toBe('2 hours left')
    expect(grantStanding({ id: 'g', scope: 'workspace', expiresAt: new Date(NOW + 61 * MINUTE) }, NOW)).toBe('1 hour left')
    expect(grantStanding({ id: 'g', scope: 'workspace', expiresAt: new Date(NOW + 30 * 1000) }, NOW)).toBe('1 minute left')
    expect(grantStanding({ id: 'g', scope: 'workspace', expiresAt: new Date(NOW - MINUTE) }, NOW)).toBe('expired')
    expect(grantStanding({ id: 'g', scope: 'workspace', expiresAt: new Date(NOW + MINUTE), endedAt: new Date(NOW) }, NOW)).toBe('ended')
  })
})
