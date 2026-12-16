import { useEffect, useState } from 'react'
import { RpcTarget } from 'capnweb'
import type { CollaboratorInfo, ObserverAccountChoice, ObserverConfigCallback } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'

// Non-interactive callback so advisory pre-connect lookups never trigger Confirm Access modals
// (`withObserverAccess` injects the interactive prompt whenever the 3rd arg is omitted).
class NonInteractiveObserverConfig extends RpcTarget implements ObserverConfigCallback {
  configure(): Promise<ObserverAccountChoice[]> {
    return Promise.reject(new Error('Advisory connect check is non-interactive.'))
  }
}

export type ConnectNotice = {
  title: string
  description?: string
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * Non-owner collaborators who would be blocked from opening the workspace (or using `gadgetId`
 * live) if a private (`ownerOnly`) connection is added. The workspace owner is never gated by
 * observer admission, and view-only gadget viewers open snapshots without connections.
 *
 * TODO(#1475): Remove this frontend policy simulation once `Overseer.preflightConnect` (#1475,
 * stacked on #1383) lands and owns collaborator scoping (`SharingManager`, `gadgetsReaching()`,
 * and `preflightMatcher()`).
 */
export const affectedCollaborators = (
  collaborators: readonly CollaboratorInfo[],
  viewerId: string,
  ownerId: string | undefined,
  gadgetId?: number,
): string[] => {
  const names: string[] = []
  let viewerAffected = false
  for (const { profile, access } of collaborators) {
    if (ownerId && sameId(profile.id, ownerId)) continue
    const affected = access.role === 'build'
      || (gadgetId !== undefined
        && access.role === 'use'
        && access.gadgetIds.includes(gadgetId)
        && access.viewOnly?.includes(gadgetId) !== true)
    if (!affected) continue
    if (sameId(profile.id, viewerId)) viewerAffected = true
    else names.push(profile.name)
  }
  return viewerAffected ? ['You', ...names] : names
}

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
    title: gadget ? 'This locks down live use of this gadget' : 'This locks down the workspace',
    description: `This resource is private to one account. ${formatNames(names)} won’t be able to ${gadget ? 'use this gadget live' : 'open this workspace'}.`,
  }
}

/**
 * Checks whether connecting an `ownerOnly` resource to `workspaceId` would lock out any existing
 * non-owner collaborators. Only opens the workspace when `enabled` is true.
 *
 * TODO(#1475): Replace `getMetadata()` + `listCollaborators()` + `affectedCollaborators()` here
 * with `overseer.preflightConnect()` once #1475 lands.
 */
export const useWorkspaceConnectWarning = ({ workspaceId, enabled, gadgetId }: {
  workspaceId?: string
  enabled: boolean
  gadgetId?: number
}): ConnectNotice | undefined => {
  const { api, user, reconnecting } = useApi()
  const viewerId = user?.id
  const [notice, setNotice] = useState<ConnectNotice>()

  useEffect(() => {
    if (!enabled || !workspaceId || !viewerId || reconnecting) {
      setNotice(undefined)
      return
    }
    let current = true
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId, undefined, new NonInteractiveObserverConfig())
    Promise.all([overseer.getMetadata(), overseer.listCollaborators()]).then(
      ([metadata, collaborators]) => {
        if (!current) return
        const names = affectedCollaborators(collaborators, viewerId, metadata.owner?.id ?? viewerId, gadgetId)
        setNotice(ownerOnlyConnectNotice(names, gadgetId !== undefined))
      },
      () => { if (current) setNotice(undefined) },
    ).finally(() => overseer[Symbol.dispose]())
    return () => { current = false }
  }, [api, viewerId, reconnecting, workspaceId, enabled, gadgetId])

  return enabled ? notice : undefined
}
