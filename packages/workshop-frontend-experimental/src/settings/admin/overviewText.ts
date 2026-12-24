import type { AdminSection } from './adminSections'
import type { AdminSummary } from './AdminSummary'

/** One thing that waits for an admin: what it is, a line more of it, and the part it is dealt with in. */
export type Attention = {
  section: AdminSection
  title: string
  detail?: string
  /** Which of the part's things it is: the reports nobody holds. */
  wants?: 'unassigned'
}

const DAY = 24 * 60 * 60 * 1000
const HOUR = 60 * 60 * 1000

// How long ago, to the day: what a waiting report is measured in.
const ago = (then: Date, now: number) => {
  const days = Math.floor((now - then.getTime()) / DAY)
  return days <= 0 ? 'today' : days === 1 ? 'yesterday' : `${days} days ago`
}

// How long from now, to the hour, for a request that lapses, or nothing for one whose time has
// passed, which the server lists as expired the next time it is read.
const until = (then: Date, now: number) => {
  if (then.getTime() <= now) return undefined
  const hours = Math.max(1, Math.round((then.getTime() - now) / HOUR))
  return hours === 1 ? 'in an hour' : `in ${hours} hours`
}

/**
 * What waits for an admin, the most pressing first: a deployment changed outside the deploy flow,
 * requests to read a workspace's content, feedback reports nobody has taken, and a newer release.
 * Only what the summary has read is said, and `superAdmin` is whether whoever looks can approve a
 * request (undefined from a backend older than super admins, where any other admin can).
 */
export const attentionOf = ({ update, unassigned, pending }: AdminSummary, superAdmin: boolean | undefined, now = Date.now()): Attention[] => {
  const waiting: Attention[] = []
  if (update?.modified) {
    waiting.push({ section: 'updates', title: 'This deployment was changed outside the deploy flow', detail: 'The deploy flow will refuse to update it until that change is undone.' })
  }
  if (pending && pending.length > 0) {
    // The soonest to lapse is listed first.
    const [first] = pending
    const count = pending.length
    const what = `${count} ${count === 1 ? 'request' : 'requests'} to read a workspace’s content`
    const lapses = until(first!.expiresAt, now)
    waiting.push({
      section: 'access',
      title: superAdmin === false ? `${what} ${count === 1 ? 'waits' : 'wait'} for a super admin` : `${what} ${count === 1 ? 'waits' : 'wait'} for a decision`,
      detail: `${first!.requestedBy} asked to read ${first!.workspaceTitle || 'an untitled workspace'}.${lapses ? ` It lapses ${lapses}.` : ''}`,
    })
  }
  if (unassigned && unassigned.count > 0) {
    const { count, more, oldest } = unassigned
    waiting.push({
      section: 'reports',
      wants: 'unassigned',
      title: `${count}${more ? ' or more' : ''} feedback ${count === 1 && !more ? 'report' : 'reports'} nobody has taken`,
      detail: oldest && !more ? `The oldest was filed ${ago(oldest, now)}.` : undefined,
    })
  }
  if (update?.notify || (update?.updateAvailable && !update.modified && update.latestReleaseId !== undefined)) {
    waiting.push({
      section: 'updates',
      title: 'An update is available',
      detail: `Release ${update.latestReleaseId}${update.availableSince ? ` came out ${ago(update.availableSince, now)}` : ' is out'}. This deployment runs ${update.currentReleaseId}.`,
    })
  }
  return waiting
}
