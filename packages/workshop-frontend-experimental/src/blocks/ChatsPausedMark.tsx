import { cn } from '@cloudflare/kumo/utils'
import { PauseIcon } from '@/components/icons'

/** What the mark says, for whatever names the workspace it is on to say after its title. */
export const CHATS_PAUSED = 'Its chats aren’t updating until you open it and confirm your access'

/**
 * The mark of a workspace shared with the viewer whose chats are not kept up to date for them in
 * the background (previews, what works or waits, unread counts, notifications) until they open it
 * and confirm their access with accounts of their own: a small pause, which says so. `unnamed`
 * where what it is on already says it in its own name.
 */
export const ChatsPausedMark = ({ unnamed = false, className }: { unnamed?: boolean; className?: string }) => (
  <span
    role={unnamed ? undefined : 'img'}
    aria-label={unnamed ? undefined : CHATS_PAUSED}
    aria-hidden={unnamed || undefined}
    title={CHATS_PAUSED}
    className={cn('flex shrink-0 text-kumo-subtle', className)}
  >
    <PauseIcon aria-hidden="true" className="size-3.5" />
  </span>
)
