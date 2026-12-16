import type { RpcStub } from 'capnweb'
import type { AiChatAuthorInfo, CollaboratorInfo, GatekeeperVendorInfo, Overseer } from './api.js'
import { findResourceType } from './gatekeeper.js'

/** Warning shown before connecting a resource that would block existing collaborators. */
export type ConnectNotice = {
  title: string
  description?: string
}

/** Mirrors `PreflightConnectCandidate` in #1475. */
export type PreflightConnectCandidate =
  | { accountId: number; resourceUrl: string }
  | { vendorId: string; resourceTypeId?: string; urlPattern?: string }

/** Mirrors `PreflightConnectTarget` in #1475. */
export type PreflightConnectTarget = {
  gadgetId?: number
}

/** Mirrors `PreflightConnectResult` in #1475. */
export type PreflightConnectResult = {
  ownerOnly: boolean
  blocked: readonly AiChatAuthorInfo[]
  unknown: readonly AiChatAuthorInfo[]
  shareUrl?: string
}

/** Local-only context used by `preflightConnect()` until #1475 moves the check to the backend. */
export type LocalPreflightContext = {
  /** Known static `ownerOnly` flag from caller's already-loaded vendor metadata, if available. */
  ownerOnly?: boolean
  /** Lazy vendor lookup used only when `ownerOnly` is not already known by the caller. */
  listVendors?: () => Promise<readonly GatekeeperVendorInfo[]>
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

const EMPTY_RESULT: PreflightConnectResult = { ownerOnly: false, blocked: [], unknown: [] }

/**
 * Local fallback for `Overseer.preflightConnect(candidate, target)` shared by both frontends
 * until #1475 lands.
 *
 * TODO(#1475): Replace this function body with `return overseer.preflightConnect(candidate, target)`
 * (and add the `!ownerOnly && shareUrl` branch to `connectNotice` below). No UI callers need to change.
 */
export async function preflightConnect(
  openOverseer: () => Pick<RpcStub<Overseer>, 'listCollaborators'>,
  candidate: PreflightConnectCandidate,
  target: PreflightConnectTarget | undefined,
  local: LocalPreflightContext,
): Promise<PreflightConnectResult> {
  let ownerOnly = local.ownerOnly
  if (ownerOnly === undefined && 'vendorId' in candidate && local.listVendors) {
    const vendors = await local.listVendors()
    const vendor = vendors.find((each) => each.id === candidate.vendorId)
    ownerOnly = vendor
      ? findResourceType(vendor.supportedResources, candidate.resourceTypeId, candidate.urlPattern)?.ownerOnly === true
      : false
  }
  if (!ownerOnly) return EMPTY_RESULT

  // `SharingManager.listCollaborators()` excludes the workspace owner (who is never gated by
  // observer admission), so no separate `getMetadata()` lookup is needed. If the lookup fails,
  // still report `ownerOnly: true` so the static lockdown warning is shown.
  let collaborators: readonly CollaboratorInfo[]
  try {
    collaborators = await openOverseer().listCollaborators()
  } catch {
    return { ownerOnly: true, blocked: [], unknown: [] }
  }
  const gadgetId = target?.gadgetId
  const blocked = collaborators
    .filter(({ access }) =>
      access.role === 'build'
      || (gadgetId !== undefined
        && access.role === 'use'
        && access.gadgetIds.includes(gadgetId)
        && access.viewOnly?.includes(gadgetId) !== true))
    .map(({ profile }) => profile)
  return { ownerOnly: true, blocked, unknown: [] }
}

const formatNames = (names: readonly string[]) => {
  if (names.length === 1) return names[0]!
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  const rest = names.length - 2
  return `${names[0]}, ${names[1]} and ${rest} ${rest === 1 ? 'other' : 'others'}`
}

/** Warning shown before connecting a resource that is private (`ownerOnly`) or would block existing collaborators. */
export const connectNotice = (
  result: PreflightConnectResult,
  viewerId: string,
  gadget = false,
): ConnectNotice | undefined => {
  if (result.blocked.length === 0) {
    if (!result.ownerOnly) return undefined
    return {
      title: gadget ? 'This locks down live use of this gadget' : 'This locks down the workspace',
      description: gadget
        ? 'This resource is private to one account. Others can still view a snapshot of this gadget.'
        : 'This resource is private to one account, so others won’t be able to open this workspace.',
    }
  }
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
