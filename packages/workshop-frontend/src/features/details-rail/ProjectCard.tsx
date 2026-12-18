import { Crown, LockKey, PushPin, ShieldWarning, UsersThree } from '@phosphor-icons/react'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, CollaboratorRole, Overseer, PresenceParticipant } from '@gadgets/workshop-shared/api'
import { PersonAvatar } from '../../components/PersonAvatar'
import RailCard from './RailCard'
import RailRow, { RailFact } from './RailRow'
import { useProjectSharing, type ProjectSharing } from './useProjectSharing'

const ROLE_LABELS: Record<CollaboratorRole, string> = { build: 'Build', use: 'Use' }

const formatCost = (cost: number) => cost === 0 ? '$0' : cost < 0.01 ? '<$0.01' : `$${cost.toFixed(2)}`
const formatBytes = (bytes: number) => bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`

const presenceTitle = (others: readonly PresenceParticipant[]) =>
  others.length === 1 ? `${others[0].user.name} is here`
    : others.length === 2 ? `${others[0].user.name} and ${others[1].user.name} are here`
    : `${others[0].user.name} and ${others.length - 1} others are here`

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

/**
 * The workspace: who owns it and the user's role, who is here now, who else has access (opening
 * the share dialog), its restricted-data and owner-invites-only marks, storage and total cost,
 * and Pin, which for a chat outside a project makes it one.
 *
 * The collaborators and share links are only counted here. Listing them, with their roles, is the
 * sharing step's (see the plan); `sharing` below already holds both lists.
 */
const ProjectCard = ({
  overseer, sharingVersion, kind, ownerName, role, others, authenticatedApi, restricted, ownerInvitesOnly,
  storageBytes, totalCost, pinned, onTogglePin, onOpenSharing,
}: {
  overseer: RpcStub<Overseer>
  /** Changes when sharing may have: the share dialog closing. */
  sharingVersion: number
  /** What the sidebar shows the workspace as. */
  kind: 'project' | 'chat'
  /** Absent when the workspace is the user's own. */
  ownerName: string | undefined
  role: CollaboratorRole
  /** Everyone else viewing the workspace now. */
  others: readonly PresenceParticipant[]
  authenticatedApi: RpcStub<AuthenticatedApi>
  restricted: boolean
  ownerInvitesOnly: boolean
  storageBytes: number | undefined
  totalCost: number | undefined
  /** Whether the user pinned it, once known. */
  pinned: boolean | undefined
  onTogglePin: () => void
  onOpenSharing: () => void
}) => {
  const sharing = useProjectSharing(overseer, sharingVersion)
  return (
    <RailCard id="project" label={kind === 'project' ? 'Project' : 'Chat'}>
      <RailRow
        title={ownerName === undefined ? 'Yours' : `Owned by ${ownerName}`}
        tooltip={`${ownerName === undefined ? 'You own it' : `${ownerName} owns it`}; your role is ${ROLE_LABELS[role]}`}
        onClick={onOpenSharing}
        leading={<Crown size={13} />}
        trailing={<span className="font-sans">{ROLE_LABELS[role]}</span>}
      />
      {others.length > 0 && (
        <RailRow
          title={presenceTitle(others)}
          tooltip={others.map(p => `${p.user.name} · ${ROLE_LABELS[p.role]}`).join('\n')}
          onClick={onOpenSharing}
          leading={<PersonAvatar api={authenticatedApi} userId={others[0].user.id} name={others[0].user.name} size={16} />}
          trailing={others.length}
        />
      )}
      {(sharing.collaborators !== null || sharing.links !== null) && (
        <RailRow
          title={sharingTitle(sharing)}
          tooltip="Who has access and how; opens sharing"
          onClick={onOpenSharing}
          leading={<UsersThree size={13} />}
        />
      )}
      {restricted && (
        <RailRow
          title="Restricted data"
          tooltip="The project has read restricted data: collaborators are verified per gatekeeper, web fetches reach only trusted hosts, and every action needs approval"
          onClick={onOpenSharing}
          leading={<ShieldWarning size={13} />}
        />
      )}
      {ownerInvitesOnly && (
        <RailRow
          title="Owner invites only"
          tooltip="Only collaborators the owner added have access: share links can't be created or redeemed"
          onClick={onOpenSharing}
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
