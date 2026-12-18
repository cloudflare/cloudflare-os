import { useState } from 'react'
import { LinkSimple, LockKey, PushPin, ShieldWarning, UsersThree } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type {
  AiChatAuthorInfo, AuthenticatedApi, CollaboratorAccess, CollaboratorInfo, PresenceParticipant,
  ShareLinkInfo, WorkpieceId,
} from '@gadgets/workshop-shared/api'
import { PersonAvatar } from '../../components/PersonAvatar'
import { presenceSentence } from '../workspace/TitlePresence'
import RailCard from './RailCard'
import RailRow, { RailFact } from './RailRow'
import { edgeIsLive, linkIsLive, type ProjectSharing } from './useProjectSharing'

/** People and links listed before the rest fold under a "more" row. */
const FOLD_AFTER = 6

type Person = Pick<AiChatAuthorInfo, 'id' | 'name'>

const formatCost = (cost: number) => cost === 0 ? '$0' : cost < 0.01 ? '<$0.01' : `$${cost.toFixed(2)}`
const formatBytes = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`
const formatDate = (date: Date) => date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

const sharingTitle = ({ collaborators, links }: ProjectSharing) => {
  const people = collaborators?.length ?? 0
  const linkCount = links?.length ?? 0
  // Only when both lists were read: one that couldn't be may hide someone.
  if (people === 0 && linkCount === 0) return collaborators && links ? 'Not shared' : 'Sharing'
  return [
    people > 0 && `${people} ${people === 1 ? 'collaborator' : 'collaborators'}`,
    linkCount > 0 && `${linkCount} share ${linkCount === 1 ? 'link' : 'links'}`,
  ].filter(Boolean).join(' · ')
}

/** What a grant gives, short (`Use · Counter`) and long (for the tooltip). */
type GrantLabel = { short: string; long: string }

const gadgetsLabel = (role: string, ids: readonly WorkpieceId[], titleOf: (id: WorkpieceId) => string): GrantLabel => {
  if (ids.length === 0) return { short: `${role} · no gadget`, long: `${role}, of no gadget that still exists` }
  const titles = ids.map(titleOf)
  return {
    short: `${role} · ${ids.length === 1 ? titles[0] : `${ids.length} gadgets`}`,
    long: `${role} of ${new Intl.ListFormat('en', { type: 'conjunction' }).format(titles)}`,
  }
}

const accessLabel = (access: CollaboratorAccess, titleOf: (id: WorkpieceId) => string): GrantLabel => {
  if (access.role === 'build') return { short: 'Build', long: 'Build: the whole project' }
  const viewOnly = new Set(access.viewOnly ?? [])
  // A live grant of a gadget covers a view of it, so "View" only when nothing is held live.
  const live = access.gadgetIds.filter(id => !viewOnly.has(id))
  if (live.length === 0) return gadgetsLabel('View', access.gadgetIds, titleOf)
  if (viewOnly.size === 0) return gadgetsLabel('Use', access.gadgetIds, titleOf)
  return {
    short: `Use ${live.length} · View ${viewOnly.size}`,
    long: `${gadgetsLabel('Use', live, titleOf).long}; ${gadgetsLabel('View', [...viewOnly], titleOf).long}`,
  }
}

const linkGrantLabel = (link: ShareLinkInfo, titleOf: (id: WorkpieceId) => string): GrantLabel => {
  // A link from before roles grants build.
  if ((link.role ?? 'build') === 'build') return { short: 'Build', long: 'Build: the whole project' }
  const role = link.mode === 'view' ? 'View' : 'Use'
  if (link.gadgets) {
    const titles = new Map(link.gadgets.map(g => [g.id, g.title]))
    return gadgetsLabel(role, link.gadgets.map(g => g.id), id => titles.get(id) ?? titleOf(id))
  }
  return gadgetsLabel(role, link.gadgetId === undefined ? [] : [link.gadgetId], titleOf)
}

/** A 16px avatar with a dot while the person has the workspace open. */
const RowAvatar = ({ person, present, authenticatedApi }: {
  person: Person
  present: boolean
  authenticatedApi: RpcStub<AuthenticatedApi>
}) => (
  <span className="relative flex">
    <PersonAvatar api={authenticatedApi} userId={person.id} name={person.name} size={16} />
    {present && (
      <span aria-hidden="true" className="absolute -right-0.5 -bottom-0.5 size-1.5 rounded-full bg-kumo-success ring-1 ring-kumo-base" />
    )}
  </span>
)

/**
 * The workspace: who has access and how (its owner, each collaborator with their role and, for a
 * gadget's, which gadget, and each share link with what it grants; a dot on whoever has it open
 * now), its restricted-data and owner-invites-only marks, storage and total cost, and Pin, which
 * for a chat outside a project makes it one. Every sharing row opens the share dialog.
 */
const ProjectCard = ({
  sharing, kind, owner, currentUser, others, gadgetTitleOf, authenticatedApi, restricted, ownerInvitesOnly,
  storageBytes, totalCost, pinned, revealSignal, onTogglePin, onOpenSharing,
}: {
  sharing: ProjectSharing
  /** What the sidebar shows the workspace as. */
  kind: 'project' | 'chat'
  /** Absent when the workspace is the user's own. */
  owner: Person | undefined
  /** Null until whoami() answers. */
  currentUser: Person | null
  /** Everyone else viewing the workspace now. */
  others: readonly PresenceParticipant[]
  gadgetTitleOf: (id: WorkpieceId) => string | undefined
  authenticatedApi: RpcStub<AuthenticatedApi>
  restricted: boolean
  ownerInvitesOnly: boolean
  storageBytes: number | undefined
  totalCost: number | undefined
  /** Whether the user pinned it, once known. */
  pinned: boolean | undefined
  /** Each change expands the card and scrolls it into view (the title bar's presence, say). */
  revealSignal: number
  onTogglePin: () => void
  /** Opens the share dialog: a gadget's, for a grant of that gadget, or the workspace's. */
  onOpenSharing: (gadgetId: WorkpieceId | null) => void
}) => {
  const [unfolded, setUnfolded] = useState(false)
  const { collaborators, links } = sharing
  const present = new Set(others.map(p => p.user.id))
  const titleOf = (id: WorkpieceId) => gadgetTitleOf(id) ?? `Gadget ${id}`
  const ownerPerson = owner ?? currentUser
  const nameOf = (profileId: string) =>
    profileId === currentUser?.id ? 'you'
      : profileId === ownerPerson?.id ? ownerPerson.name
        : collaborators?.find(c => c.profile.id === profileId)?.profile.name ?? profileId
  const youMark = (person: Person) => person.id === currentUser?.id ? ' (you)' : ''

  const ownerId = ownerPerson?.id
  // Stored grants include ones lazy revocation left behind, which explain nothing.
  const liveEdges = (collaborator: CollaboratorInfo) =>
    collaborator.addedBy.filter(edge => edgeIsLive(edge, sharing, ownerId, ownerInvitesOnly))
  const howAdded = (collaborator: CollaboratorInfo) => liveEdges(collaborator).map(edge => {
    if (edge.type === 'user') return `added by ${nameOf(edge.sharer)}`
    const link = links?.find(l => l.linkId === edge.keyId)
    return link?.note ? `joined through the link "${link.note}"` : 'joined through a share link'
  })

  const rows = [
    ...ownerPerson ? [(
      <RailRow
        key="owner"
        title={`${ownerPerson.name}${youMark(ownerPerson)}`}
        tooltip={`${ownerPerson.name} owns it${present.has(ownerPerson.id) ? ' and is here now' : ''}`}
        onClick={() => onOpenSharing(null)}
        leading={<RowAvatar person={ownerPerson} present={present.has(ownerPerson.id)} authenticatedApi={authenticatedApi} />}
        trailing={<span className="font-sans">Owner</span>}
      />
    )] : [],
    ...(collaborators ?? []).map(collaborator => {
      const { profile } = collaborator
      const access = accessLabel(collaborator.access, titleOf)
      const how = howAdded(collaborator)
      const edges = liveEdges(collaborator)
      const viaLinkOnly = edges.length > 0 && edges.every(edge => edge.type === 'shareKey')
      // A gadget's grants are managed in that gadget's dialog; the workspace's lists only Build.
      const gadgetId = collaborator.access.role === 'use' ? collaborator.access.gadgetIds[0] ?? null : null
      return (
        <RailRow
          key={`person:${profile.id}`}
          title={`${profile.name}${youMark(profile)}`}
          tooltip={[
            `${profile.name}${profile.name !== profile.id ? ` (${profile.id})` : ''}`,
            access.long,
            how.length > 0 && capitalize(how.join('; ')),
            present.has(profile.id) && 'Here now',
          ].filter(Boolean).join('\n')}
          onClick={() => onOpenSharing(gadgetId)}
          leading={<RowAvatar person={profile} present={present.has(profile.id)} authenticatedApi={authenticatedApi} />}
          marks={viaLinkOnly && <span className="shrink-0 text-[11px] text-kumo-inactive">via link</span>}
          trailing={<span className="font-sans">{access.short}</span>}
        />
      )
    }),
    ...(links ?? []).map(link => {
      const grant = linkGrantLabel(link, titleOf)
      const live = linkIsLive(link, sharing, ownerId, ownerInvitesOnly)
      const title = link.note
        || (link.default ? (link.createdBy.id === currentUser?.id ? 'Your link' : `${link.createdBy.name}'s link`) : 'Share link')
      return (
        <RailRow
          key={`link:${link.linkId}`}
          title={title}
          tooltip={[
            `Share link by ${link.createdBy.name}, created ${formatDate(link.created)}`,
            ownerInvitesOnly ? 'Off: only people the owner adds have access'
              : live ? `Anyone who opens it gets ${grant.long}`
                : `Grants nothing: ${link.createdBy.name} no longer has Build`,
          ].join('\n')}
          // A link to several gadgets is listed in the workspace's dialog.
          onClick={() => onOpenSharing(link.gadgets ? null : link.gadgetId ?? null)}
          leading={<LinkSimple size={13} />}
          marks={!live && <span className="shrink-0 text-[11px] text-kumo-inactive">off</span>}
          trailing={<span className="font-sans">{grant.short}</span>}
        />
      )
    }),
  ]
  const folded = !unfolded && rows.length > FOLD_AFTER
  const shownRows = folded ? rows.slice(0, FOLD_AFTER - 1) : rows

  return (
    <RailCard id="project" label={kind === 'project' ? 'Project' : 'Chat'} revealSignal={revealSignal}>
      {(collaborators !== null || links !== null) && (
        <RailRow
          title={sharingTitle(sharing)}
          tooltip="Who has access and how; opens sharing"
          onClick={() => onOpenSharing(null)}
          leading={<UsersThree size={13} />}
        />
      )}
      {shownRows}
      {folded && (
        <RailRow
          title={`${rows.length - shownRows.length} more`}
          tooltip="Show everyone with access and every share link"
          onClick={() => setUnfolded(true)}
          className="text-kumo-subtle"
        />
      )}
      {/* Without the list, the dots have nowhere to go. */}
      {collaborators === null && others.length > 0 && (
        <RailRow
          title={presenceSentence(others)}
          onClick={() => onOpenSharing(null)}
          leading={<PersonAvatar api={authenticatedApi} userId={others[0].user.id} name={others[0].user.name} size={16} />}
          trailing={others.length}
        />
      )}
      {restricted && (
        <RailRow
          title="Restricted data"
          tooltip="The project has read restricted data: collaborators are verified per gatekeeper, web fetches reach only trusted hosts, and every action needs approval"
          onClick={() => onOpenSharing(null)}
          leading={<ShieldWarning size={13} />}
        />
      )}
      {ownerInvitesOnly && (
        <RailRow
          title="Only the owner adds collaborators"
          tooltip="Only collaborators the owner added have access: share links can't be created or redeemed"
          onClick={() => onOpenSharing(null)}
          leading={<LockKey size={13} />}
        />
      )}
      {storageBytes !== undefined && <RailFact title="Storage" trailing={formatBytes(storageBytes)} />}
      {totalCost !== undefined && <RailFact title="Total cost" trailing={formatCost(totalCost)} />}
      {pinned !== undefined && (
        <RailRow
          title={pinned ? 'Pinned' : kind === 'project' ? 'Pin project' : 'Pin as a project'}
          tooltip={pinned ? 'Unpin' : kind === 'project' ? 'Pin to the top of the sidebar' : 'Pin this chat, which makes it a project'}
          onClick={onTogglePin}
          leading={<PushPin size={13} weight={pinned ? 'fill' : 'regular'} />}
        />
      )}
    </RailCard>
  )
}

export default ProjectCard
