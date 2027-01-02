import { describe, expect, it } from 'vitest'
import type { AdminContentRequest, DeploymentUpdateStatus } from '@gadgets/workshop-shared/api'
import { attentionOf } from './overviewText'

const NOW = Date.parse('2026-12-18T12:00:00Z')
const hours = (count: number) => new Date(NOW + count * 60 * 60 * 1000)

const request = (expiresAt: Date): AdminContentRequest => ({
  id: 'req', workspaceId: 'ws', workspaceTitle: 'Roadmap', workspaceOwner: 'margaret@example.com', reason: 'Their export keeps failing',
  requestedBy: 'grace@example.com', via: 'api', requestedAt: hours(-2), expiresAt, state: 'pending',
})

const update = (change: Partial<DeploymentUpdateStatus>): DeploymentUpdateStatus => ({
  currentReleaseId: '2026.12.1', updateAvailable: false, notify: false, checksEnabled: true, checkIntervalMinutes: 60, minimumAgeHours: 24,
  noticeSnoozeHours: 24, modified: false, modifiedWorkers: [], unfinishedWorkers: [], updateUrl: 'https://deploy.example.com', ...change,
})

describe('attentionOf', () => {
  it('says nothing of what has not been read, or of what does not wait', () => {
    expect(attentionOf({}, true, NOW)).toEqual([])
    expect(attentionOf({ pending: [], unassigned: { count: 0, more: false }, update: update({}) }, true, NOW)).toEqual([])
    expect(attentionOf({ update: null }, true, NOW)).toEqual([])
  })

  it('counts the requests, names the soonest to lapse, and says who they wait for', () => {
    const [mine] = attentionOf({ pending: [request(hours(22))] }, true, NOW)
    expect(mine).toMatchObject({ section: 'access', title: '1 request to read a workspace’s content waits for a decision' })
    expect(mine!.detail).toBe('grace@example.com asked to read Roadmap. It lapses in 22 hours.')
    const [theirs] = attentionOf({ pending: [request(hours(1)), request(hours(5))] }, false, NOW)
    expect(theirs!.title).toBe('2 requests to read a workspace’s content wait for a super admin')
    expect(theirs!.detail).toContain('It lapses in an hour.')
    // One whose time has passed is not said to lapse.
    expect(attentionOf({ pending: [request(hours(-1))] }, true, NOW)[0]!.detail).toBe('grace@example.com asked to read Roadmap.')
  })

  it('goes to the reports nobody holds, with how long the oldest has waited where all were counted', () => {
    const [all] = attentionOf({ unassigned: { count: 2, more: false, oldest: hours(-50) } }, true, NOW)
    expect(all).toEqual({ section: 'reports', wants: 'unassigned', title: '2 feedback reports nobody has taken', detail: 'The oldest was filed 2 days ago.' })
    const [some] = attentionOf({ unassigned: { count: 50, more: true, oldest: hours(-50) } }, true, NOW)
    expect(some).toEqual({ section: 'reports', wants: 'unassigned', title: '50 or more feedback reports nobody has taken', detail: undefined })
  })

  it('says a newer release is out, and puts a deployment changed outside the deploy flow first, in its place', () => {
    const [newer] = attentionOf({ update: update({ updateAvailable: true, notify: true, latestReleaseId: '2026.12.4', availableSince: hours(-72) }) }, true, NOW)
    expect(newer).toEqual({ section: 'updates', title: 'An update is available', detail: 'Release 2026.12.4 came out 3 days ago. This deployment runs 2026.12.1.' })
    const changed = attentionOf({
      update: update({ updateAvailable: true, latestReleaseId: '2026.12.4', modified: true, modifiedWorkers: ['backend'] }),
      unassigned: { count: 1, more: false },
    }, true, NOW)
    expect(changed.map(({ section }) => section)).toEqual(['updates', 'reports'])
    expect(changed[0]!.title).toBe('This deployment was changed outside the deploy flow')
    expect(changed[1]!.title).toBe('1 feedback report nobody has taken')
  })
})
