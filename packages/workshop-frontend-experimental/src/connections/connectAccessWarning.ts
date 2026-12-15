import { useEffect, useState } from 'react'
import type { CollaboratorInfo } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'

export type ConnectNotice = {
  title: string
  description?: string
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * Non-owner collaborators who would be blocked from opening the workspace (or using `gadgetId`
 * live) if a private (`ownerOnly`) connection is added. The workspace owner is never gated by
 * observer admission, and view-only gadget viewers open snapshots without connections.
 */
export const affectedCollaborators = (
  collaborators: readonly CollaboratorInfo[],
  viewerId: string,
  ownerId: string | undefined,
  gadgetId?: number,
): string[] =>
  collaborators
    .filter(({ profile, access }) => {
      if (sameId(profile.id, viewerId)) return false
      if (ownerId && sameId(profile.id, ownerId)) return false
      if (access.role === 'build') return true
      return gadgetId !== undefined
        && access.role === 'use'
        && access.gadgetIds.includes(gadgetId)
        && access.viewOnly?.includes(gadgetId) !== true
    })
    .map(({ profile }) => profile.name)

const formatNames = (names: readonly string[]) => {
  if (names.length === 1) return names[0]!
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  const rest = names.length - 2
  return `${names[0]}, ${names[1]} and ${rest} ${rest === 1 ? 'other' : 'others'}`
}

/** Warning shown before connecting a statically `ownerOnly` resource to a shared workspace or gadget. */
export const ownerOnlyConnectNotice = (names: readonly string[], gadget = false): ConnectNotice | undefined => {
  if (names.length === 0) return undefined
  return {
    title: `${formatNames(names)} won’t be able to ${gadget ? 'use this gadget live' : 'open this workspace'}`,
    description: 'This resource is private to your account.',
  }
}

/**
 * Checks whether connecting an `ownerOnly` resource to `workspaceId` would lock out any existing
 * non-owner collaborators. Only opens the workspace when `enabled` is true.
 */
export const useWorkspaceConnectWarning = ({ workspaceId, enabled, gadgetId }: {
  workspaceId?: string
  enabled: boolean
  gadgetId?: number
}): ConnectNotice | undefined => {
  const { api, user, reconnecting } = useApi()
  const [notice, setNotice] = useState<ConnectNotice>()

  useEffect(() => {
    if (!enabled || !workspaceId || reconnecting) {
      setNotice(undefined)
      return
    }
    let current = true
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId)
    Promise.all([overseer.getMetadata(), overseer.listCollaborators()]).then(
      ([metadata, collaborators]) => {
        if (!current) return
        const names = affectedCollaborators(collaborators, user.id, metadata.owner?.id, gadgetId)
        setNotice(ownerOnlyConnectNotice(names, gadgetId !== undefined))
      },
      () => { if (current) setNotice(undefined) },
    ).finally(() => overseer[Symbol.dispose]())
    return () => { current = false }
  }, [api, user.id, reconnecting, workspaceId, enabled, gadgetId])

  return enabled ? notice : undefined
}
