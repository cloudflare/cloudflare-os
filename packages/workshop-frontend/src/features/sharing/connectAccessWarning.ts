import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { CollaboratorInfo, Overseer } from '@gadgets/workshop-shared/api'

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
 * Checks whether connecting an `ownerOnly` resource to `overseer`'s workspace would lock out any
 * existing non-owner collaborators. Only queries the workspace when `enabled` is true.
 */
export const useOverseerConnectWarning = ({ overseer, viewerId, enabled, gadgetId }: {
  overseer?: RpcStub<Overseer>
  viewerId?: string
  enabled: boolean
  gadgetId?: number
}): ConnectNotice | undefined => {
  const [notice, setNotice] = useState<ConnectNotice>()

  useEffect(() => {
    if (!enabled || !overseer || !viewerId) {
      setNotice(undefined)
      return
    }
    let current = true
    Promise.all([overseer.getMetadata(), overseer.listCollaborators()]).then(
      ([metadata, collaborators]) => {
        if (!current) return
        const names = affectedCollaborators(collaborators, viewerId, metadata.owner?.id, gadgetId)
        setNotice(ownerOnlyConnectNotice(names, gadgetId !== undefined))
      },
      () => { if (current) setNotice(undefined) },
    )
    return () => { current = false }
  }, [overseer, viewerId, enabled, gadgetId])

  return enabled ? notice : undefined
}
