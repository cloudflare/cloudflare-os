import type { NotificationMute, WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import type { MuteDuration } from '@/blocks/muteDurations'

type Muted = Pick<WorkspaceMetadataWithTimestamps, 'notificationMute'>

const HOUR = 60 * 60_000

/** Whether a workspace's notifications are muted now: a mute that has run out is no longer one. */
export const isWorkspaceMuted = ({ notificationMute: mute }: Muted) =>
  mute !== undefined && (mute.indefinite === true || mute.until.getTime() > Date.now())

/**
 * The mute a length of time is, counted from `now`: until a time, when it ends by itself, or
 * until it is turned back on. The end of the day is the viewer's own next midnight.
 */
export const muteFor = (duration: MuteDuration, now = new Date()): NotificationMute => {
  const after = (hours: number) => ({ until: new Date(now.getTime() + hours * HOUR) })
  switch (duration) {
    case 'hour': return after(1)
    case '3-hours': return after(3)
    case 'today': {
      const midnight = new Date(now)
      midnight.setHours(24, 0, 0, 0)
      return { until: midnight }
    }
    case 'day': return after(24)
    case '3-days': return after(3 * 24)
    case 'indefinite': return { indefinite: true }
  }
}

/**
 * When the first of the mutes that are on runs out, or nothing where none ends by itself. The
 * account says nothing as a mute runs out, so whatever shows which workspaces are muted has to
 * look again then.
 */
export const nextMuteEnd = (workspaces: readonly Muted[], now = Date.now()): number | undefined => {
  const ends = workspaces.flatMap(({ notificationMute: mute }) => (mute?.until && mute.until.getTime() > now ? [mute.until.getTime()] : []))
  return ends.length > 0 ? Math.min(...ends) : undefined
}
