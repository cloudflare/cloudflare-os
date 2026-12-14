import { Pause } from '@phosphor-icons/react'
import type { WorkspaceMetadata } from '@gadgets/workshop-shared/api'

/** What the mark says, for whatever names the workspace it is on to say after its title. */
export const CHATS_PAUSED = 'Its chats aren’t updating until you open it and confirm your access'

/**
 * Whether a workspace shared with the viewer has its chats paused for them
 * (`WorkspaceMetadata.chatAccessRequired`, on listings only): their unread counts, previews and
 * notifications stay as they were last sent until they open the workspace and confirm an account
 * of their own for each connection it names.
 */
export const chatsPaused = ({ chatAccessRequired }: Pick<WorkspaceMetadata, 'chatAccessRequired'>) =>
  (chatAccessRequired?.length ?? 0) > 0

/**
 * The mark of a workspace whose chats are paused for the viewer (`chatsPaused`), shown wherever
 * the workspace is listed with its unread count, which no longer moves: a small pause, which says
 * so. `unnamed` where what it is on already says it in its own name.
 */
export const ChatsPausedMark = ({ unnamed = false }: { unnamed?: boolean }) => (
  <span
    role={unnamed ? undefined : 'img'}
    aria-label={unnamed ? undefined : CHATS_PAUSED}
    aria-hidden={unnamed || undefined}
    title={CHATS_PAUSED}
    className="flex shrink-0 text-kumo-subtle"
  >
    <Pause size={12} weight="fill" aria-hidden="true" />
  </span>
)
