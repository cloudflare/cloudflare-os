import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { CollaboratorInfo, Overseer, PermissionEdge, ShareLinkInfo } from '@gadgets/workshop-shared/api'

/** Who has access to a workspace and how. Each list is null until read, or when the user may not read it. */
export type ProjectSharing = {
  collaborators: readonly CollaboratorInfo[] | null
  links: readonly ShareLinkInfo[] | null
}

const UNKNOWN: ProjectSharing = { collaborators: null, links: null }

/**
 * The workspace's collaborators (`listCollaborators()`) and active share links
 * (`listShareLinks()`), read again when `version` changes: the share dialog closing, or someone
 * arriving who may have just redeemed a share link. Reads nothing while `overseer` is null, as
 * for a use collaborator, who may not list them.
 */
export const useProjectSharing = (overseer: RpcStub<Overseer> | null, version: string): ProjectSharing => {
  // Tagged with the overseer, so another workspace's sharing is never shown.
  const [result, setResult] = useState<{ overseer: RpcStub<Overseer>; sharing: ProjectSharing } | null>(null)

  useEffect(() => {
    if (!overseer) return
    let cancelled = false
    Promise.all([
      overseer.listCollaborators().catch(() => null),
      overseer.listShareLinks().catch(() => null),
    ]).then(([collaborators, links]) => {
      if (!cancelled) setResult({ overseer, sharing: { collaborators, links } })
    })
    return () => { cancelled = true }
  }, [overseer, version])

  return overseer !== null && result?.overseer === overseer ? result.sharing : UNKNOWN
}

/** Whether `profileId` holds Build: the owner, or a build collaborator. True while the list is unread. */
const holdsBuild = (sharing: ProjectSharing, ownerId: string | undefined, profileId: string) =>
  profileId === ownerId || (sharing.collaborators?.some(c => c.profile.id === profileId && c.access.role === 'build') ?? true)

/**
 * Whether a share link grants anything now. Listed links are only the unrevoked ones: none
 * grants while share links are off (`ownerInvitesOnly`), and each only while its creator holds
 * Build, as the permission graph has it (see docs/sharing.md).
 */
export const linkIsLive = (
  link: ShareLinkInfo, sharing: ProjectSharing, ownerId: string | undefined, ownerInvitesOnly: boolean,
) => !ownerInvitesOnly && holdsBuild(sharing, ownerId, link.createdBy.id)

/**
 * Whether one of a collaborator's stored grants still confers anything: a direct one while its
 * sharer holds Build (only the owner's while share links are off), a link's while it is live.
 */
export const edgeIsLive = (
  edge: PermissionEdge, sharing: ProjectSharing, ownerId: string | undefined, ownerInvitesOnly: boolean,
) => {
  if (edge.type === 'user') return ownerInvitesOnly ? edge.sharer === ownerId : holdsBuild(sharing, ownerId, edge.sharer)
  const link = sharing.links?.find(l => l.linkId === edge.keyId)
  return link !== undefined && linkIsLive(link, sharing, ownerId, ownerInvitesOnly)
}
