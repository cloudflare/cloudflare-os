import { describe, expect, it } from 'vitest'
import type { AdminContentRequest } from '@gadgets/workshop-shared/api'
import { requestOutcome } from './contentRequestText'

const request = (change: Partial<AdminContentRequest>): AdminContentRequest => ({
  id: 'req', workspaceId: 'ws', workspaceTitle: 'Roadmap', workspaceOwner: 'margaret@example.com', reason: 'Their export keeps failing',
  requestedBy: 'grace@example.com', via: 'api', requestedAt: new Date('2026-12-17T06:30:00Z'), expiresAt: new Date('2026-12-18T06:30:00Z'),
  state: 'pending', ...change,
})

describe('requestOutcome', () => {
  it('says who approved, and that a grant was given, once the workspace has given one', () => {
    const { text, granted } = requestOutcome(request({ state: 'approved', resolvedBy: 'ada@example.com', grantId: 'grant-1' }))
    expect(text).toBe('Approved by ada@example.com.')
    expect(granted).toBe(true)
  })

  it('says an approval the workspace has not confirmed is being confirmed, not that a grant was given', () => {
    // The approval is recorded before the workspace is asked for the grant, which it may refuse.
    expect(requestOutcome(request({ state: 'approved', resolvedBy: 'ada@example.com' }))).toEqual({
      text: 'Approved by ada@example.com. The workspace has not confirmed the grant yet.', granted: false, confirming: true,
    })
  })

  it('tells a request its own requester denied from one another admin denied', () => {
    expect(requestOutcome(request({ state: 'denied', resolvedBy: 'ada@example.com' })).text).toBe('Denied by ada@example.com.')
    // The deployment's list of admins matches names without regard to the case of ASCII letters.
    expect(requestOutcome(request({ state: 'denied', resolvedBy: 'Grace@Example.com' })).text).toBe('Withdrawn.')
  })

  it('says a failed approval gave no grant that is known of, with why where the server said', () => {
    const failed = requestOutcome(request({ state: 'failed', resolvedBy: 'ada@example.com', error: 'The workspace did not answer.' }))
    expect(failed).toEqual({ text: 'Approved by ada@example.com, but the grant was not confirmed: The workspace did not answer.', granted: false })
  })

  it('says one that ran out lapsed, with why where it ended early', () => {
    expect(requestOutcome(request({ state: 'expired' })).text).toBe('Lapsed with no decision.')
    expect(requestOutcome(request({ state: 'expired', error: 'The workspace changed owner.' })).text).toBe('Lapsed: The workspace changed owner.')
  })
})
