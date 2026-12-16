import type { RpcStub } from 'capnweb'
import type { AiChatAuthorInfo, CollaboratorInfo, Overseer } from './api.js'

export type ConnectNotice = {
  title: string
  description?: string
}

/** Mirrors `PreflightConnectResult` in #1475 so swapping to the backend RPC is a one-line change. */
export type PreflightConnectResult = {
  ownerOnly: boolean
  blocked: readonly AiChatAuthorInfo[]
  unknown: readonly AiChatAuthorInfo[]
  shareUrl?: string
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/**
 * Local fallback for `Overseer.preflightConnect()` shared by both frontends until #1475 lands.
 * Computes non-owner collaborators who would be blocked if a private (`ownerOnly`) connection is
 * added (workspace owner is never gated by observer admission; view-only gadget viewers open
 * snapshots without connections).
 *
 * TODO(#1475): Once `Overseer.preflightConnect` (#1475) lands:
 * 1. Replace `preflightConnectLocal` calls in both frontends' `connectAccessWarning.ts` hooks with
 *    `overseer.preflightConnect(candidate, target)` and delete `preflightConnectLocal`.
 * 2. Remove `ChatPane.tsx`'s lazy `listGatekeeperVendors()` `ownerOnly` check (the backend RPC
 *    handles `{ vendorId, resourceTypeId, urlPattern }` directly).
 * 3. Add the `!ownerOnly && shareUrl` branch ("Share in Google") to `connectNotice()`.
 */
export async function preflightConnectLocal(
  overseer: Pick<RpcStub<Overseer>, 'getMetadata' | 'listCollaborators'>,
  viewerId: string,
  gadgetId?: number,
): Promise<PreflightConnectResult> {
  const [metadata, collaborators]: [{ owner?: AiChatAuthorInfo }, readonly CollaboratorInfo[]] =
    await Promise.all([overseer.getMetadata(), overseer.listCollaborators()])
  const ownerId = metadata.owner?.id ?? viewerId
  const blocked = collaborators
    .filter(({ profile, access }) => {
      if (sameId(profile.id, ownerId)) return false
      return access.role === 'build'
        || (gadgetId !== undefined
          && access.role === 'use'
          && access.gadgetIds.includes(gadgetId)
          && access.viewOnly?.includes(gadgetId) !== true)
    })
    .map(({ profile }) => profile)
  return { ownerOnly: true, blocked, unknown: [] }
}

const formatNames = (names: readonly string[]) => {
  if (names.length === 1) return names[0]!
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  const rest = names.length - 2
  return `${names[0]}, ${names[1]} and ${rest} ${rest === 1 ? 'other' : 'others'}`
}

/** Warning shown before connecting a resource that would block existing collaborators. */
export const connectNotice = (
  result: PreflightConnectResult,
  viewerId: string,
  gadget = false,
): ConnectNotice | undefined => {
  if (result.blocked.length === 0) return undefined
  const names: string[] = []
  let viewerAffected = false
  for (const profile of result.blocked) {
    if (sameId(profile.id, viewerId)) viewerAffected = true
    else names.push(profile.name)
  }
  const formatted = formatNames(viewerAffected ? ['You', ...names] : names)
  return {
    title: gadget ? 'This locks down live use of this gadget' : 'This locks down the workspace',
    description: `This resource is private to one account. ${formatted} won’t be able to ${gadget ? 'use this gadget live' : 'open this workspace'}.`,
  }
}
