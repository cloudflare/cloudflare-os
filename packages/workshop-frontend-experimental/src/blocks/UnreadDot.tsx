import { cn } from '@cloudflare/kumo/utils'

/**
 * The mark of something with what the viewer has not read, as the sidebar marks a workspace: a dot
 * in the brand's colour, saying how many messages wait where that is known. `large`, as it is on an
 * icon's corner.
 */
export const UnreadDot = ({ count, large = false }: { count?: number; large?: boolean }) => (
  <span
    role="img"
    aria-label={count === undefined ? 'Unread' : `${count} unread ${count === 1 ? 'message' : 'messages'}`}
    className={cn('shrink-0 rounded-full bg-kumo-brand', large ? 'size-2.5' : 'size-2')}
  />
)
