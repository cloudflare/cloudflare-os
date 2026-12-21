import { AccessMenu, Button, ListGroup, ListToolbar, MemberListItem, useListView } from '@gadgets/ui'
import { RemovalDialog } from '@/blocks/RemovalDialog'
import { useApi } from '@/rpc/ApiContext'
import { memberList } from './memberList'
import { UserAdd01Icon } from '@/components/icons'
import { canRemove, howAdmitted, shareStanding, type ShareTarget } from './sharingRules'
import type { SharingSession, SharingSnapshot } from './SharingSession'
import { useRemoval } from './useRemoval'
import { membersOnly, workspaceMembers, type WorkspaceMember } from './workspaceMembers'

const ROLE_LABELS: Record<WorkspaceMember['role'], string> = {
  owner: 'Owner',
  build: 'Member',
  // Not listed (`membersOnly`); for the record's sake.
  use: 'Can use',
}

const WORKSPACE: ShareTarget = { kind: 'workspace' }

export type WorkspaceMemberListProps = {
  /** Who the workspace is shared with, as its page reads it (`useSharing`). */
  snapshot: SharingSnapshot
  session: SharingSession
  /** Opens the invitation, from the controls over the list. Left out where the viewer may not invite. */
  onInvite?: () => void
}

/**
 * Everyone with access to a workspace, the owner first until another order is chosen, each with
 * who invited them or that the link let them in, under a search, the order, and the way to invite
 * more. Whoever may take someone's access away does it from the menu on their row, having been
 * told what that would do: whoever has it only through them goes too, unless kept.
 */
export const WorkspaceMemberList = ({ snapshot, session, onInvite }: WorkspaceMemberListProps) => {
  const { user } = useApi()
  const standing = snapshot.status === 'ready' ? shareStanding(snapshot.metadata, user) : undefined
  const collaborators = snapshot.status === 'ready' ? snapshot.collaborators : []
  const removal = useRemoval({ session, viewerId: user.id, people: [user, ...(standing ? [standing.owner] : []), ...collaborators] })
  const names = new Map([...(standing ? [standing.owner] : []), ...collaborators.map(({ profile }) => profile)].map(({ id, name }) => [id, name]))
  // What still lets people in, which is all each row says of how they came to.
  const sources = snapshot.status === 'ready' && standing ? { owner: standing.owner, ownerOnly: standing.ownerOnly, collaborators, shareLinks: snapshot.shareLinks } : undefined
  // Someone who can only use it is not told who else can.
  const onlyUses = snapshot.status === 'ready' && snapshot.metadata.role === 'use'
  // Who is in it: whoever only uses one of its apps is that app's, listed where it is shared from.
  const members = standing ? membersOnly(workspaceMembers(standing.owner, collaborators)) : []
  const list = useListView('workspace-members', memberList)
  const shown = list.narrow(members)

  return (
    <div className="flex flex-col gap-4">
      {(standing || onInvite) && (
        <ListToolbar
          noun="members"
          {...(standing ? { search: list.controls.search, order: list.controls.order } : {})}
          action={onInvite && <Button variant="primary" icon={UserAdd01Icon} onClick={onInvite}>Invite</Button>}
        />
      )}
      {snapshot.status === 'loading' && <p role="status" className="appears-late px-4 text-center text-base text-kumo-subtle">Loading members…</p>}
      {snapshot.status === 'failed' && <p className="px-4 text-center text-base text-kumo-subtle">Couldn’t load members: {snapshot.message}</p>}
      {standing && (
        <div className="flex flex-col gap-4">
          {snapshot.status === 'ready' && snapshot.collaboratorsStale !== undefined && (
            <p className="flex items-center justify-center gap-3 px-4 text-base text-kumo-subtle">
              Couldn’t refresh members: {snapshot.collaboratorsStale}
              <Button variant="ghost" onClick={() => session.retryCollaborators()}>Try again</Button>
            </p>
          )}
          {members.length > 0 && shown.length === 0 && (
            <p className="flex items-center justify-center gap-3 px-4 text-base text-kumo-subtle">
              No members match.
              <Button variant="ghost" onClick={list.showAll}>Show all</Button>
            </p>
          )}
          {list.arrange(shown).map(({ key, label, entries }) => (
            <ListGroup key={key} label={label}>
              {entries.map(({ value: { profile, role } }) => {
                const person = collaborators.find((collaborator) => collaborator.profile.id === profile.id)
                const removable = person !== undefined && profile.id !== user.id && canRemove(person, WORKSPACE, standing, user.id)
                const label = ROLE_LABELS[role]
                return (
                  <MemberListItem
                    key={profile.id}
                    name={profile.name}
                    role={label}
                    you={profile.id === user.id}
                    detail={person && sources && howAdmitted(person, WORKSPACE, sources, names, user.id)}
                    access={removable
                      ? <AccessMenu label={label} of={profile.name} remove={{ label: 'Remove from workspace', onRemove: () => removal.ask({ id: profile.id, name: profile.name }) }} />
                      : undefined}
                  />
                )
              })}
              {onlyUses && <MemberListItem name={user.name} role="Can use" you />}
            </ListGroup>
          ))}
          {onlyUses && <p className="px-4 text-center text-base text-kumo-subtle">Only its members can see who else is here.</p>}
        </div>
      )}
      {removal.dialog && <RemovalDialog {...removal.dialog} />}
    </div>
  )
}
