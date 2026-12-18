import { Tooltip } from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, PresenceParticipant } from '@gadgets/workshop-shared/api'
import { PersonAvatar } from '../../components/PersonAvatar'

const MAX_SHOWN = 4

const ROLE_LABELS: Record<PresenceParticipant['role'], string> = { build: 'Build', use: 'Use' }

/**
 * Everyone viewing the workspace but the user, once each (a person with two tabs open is two
 * participants). Nobody until whoami() answers, so the user is never shown as someone else.
 */
export const othersHere = (participants: readonly PresenceParticipant[], currentUserId: string | null) => {
  if (currentUserId === null) return []
  const byUser = new Map<string, PresenceParticipant>()
  for (const p of participants) {
    // A builder's tab outranks a use one, as their access does.
    if (p.user.id !== currentUserId && byUser.get(p.user.id)?.role !== 'build') byUser.set(p.user.id, p)
  }
  return [...byUser.values()]
}

/** "Ana (Build) and Bo (Use) are here", for the tooltip and screen readers. */
export const presenceSentence = (others: readonly PresenceParticipant[]) => {
  const names = others.map(p => `${p.user.name} (${ROLE_LABELS[p.role]})`)
  const list = new Intl.ListFormat('en', { type: 'conjunction' }).format(names)
  return `${list} ${others.length === 1 ? 'is' : 'are'} here now`
}

/**
 * Who else has the workspace open, as a title bar's small stack of overlapping avatars: up to
 * four, then `+N`. Presence is per workspace (`subscribeToPresence()`), so it says nothing of
 * which chat or gadget each person is on. Drawn only while someone else is here.
 */
const TitlePresence = ({ others, authenticatedApi, onOpen }: {
  /** Everyone else viewing the workspace now, the user left out. */
  others: readonly PresenceParticipant[]
  authenticatedApi: RpcStub<AuthenticatedApi>
  /** Shows them in more detail (the Project card); without it the stack is only a label. */
  onOpen?: () => void
}) => {
  if (others.length === 0) return null
  const shown = others.slice(0, MAX_SHOWN)
  const overflow = others.length - shown.length
  const sentence = presenceSentence(others)
  const stack = (
    <span className="flex -space-x-1.5">
      {shown.map(p => (
        <span key={p.key} className="flex rounded-full ring-2 ring-kumo-base">
          <PersonAvatar api={authenticatedApi} userId={p.user.id} name={p.user.name} size={20} />
        </span>
      ))}
      {overflow > 0 && (
        <span className="grid size-5 place-items-center rounded-full bg-kumo-tint text-[10px] font-medium tabular-nums text-kumo-subtle ring-2 ring-kumo-base">
          +{overflow}
        </span>
      )}
    </span>
  )
  const className = 'flex h-7 shrink-0 items-center rounded-md px-1'
  return (
    <Tooltip
      content={sentence}
      side="bottom"
      render={onOpen ? (
        <button
          type="button"
          onClick={onOpen}
          aria-label={`${sentence}; show who has access`}
          className={`${className} cursor-pointer transition-colors hover:bg-kumo-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring`}
        >
          {stack}
        </button>
      ) : (
        // Focusable, so the tooltip naming them opens from the keyboard too.
        <span
          role="img"
          tabIndex={0}
          aria-label={sentence}
          className={`${className} focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring`}
        >
          {stack}
        </span>
      )}
    />
  )
}

export default TitlePresence
