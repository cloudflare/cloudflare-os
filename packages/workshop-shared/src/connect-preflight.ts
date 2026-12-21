import type { RpcStub } from 'capnweb'
import type { Overseer, PreflightConnectOptions, PreflightConnectResult } from './api.js'
import { safeShareUrl } from './share-preflight-ui.js'

export type { PreflightConnectResult }

/** Action button on a connect warning banner (e.g. "Share in Google"). */
export type ConnectNoticeAction = {
  label: string
  url: string
}

/** Warning shown before connecting a resource that is private or would block existing collaborators. */
export type ConnectNotice = {
  title: string
  description?: string
  action?: ConnectNoticeAction
}

/** Context used to format a connect warning banner for a specific target and service. */
export type ConnectNoticeContext = {
  gadget?: boolean
  serviceName?: string
  resourceKind?: string
}

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase()

/** Names as a line has room for: "Bob", "Bob and Ryan", "Bob, Ryan and 2 others". */
export const formatNames = (names: readonly string[]) => {
  if (names.length === 1) return names[0]!
  if (names.length === 2) return `${names[0]} and ${names[1]}`
  const rest = names.length - 2
  return `${names[0]}, ${names[1]} and ${rest} ${rest === 1 ? 'other' : 'others'}`
}

const resourceNoun = (resourceKind?: string) => {
  const lower = resourceKind?.toLowerCase() ?? ''
  if (lower.includes('sheet')) return 'sheet'
  if (lower.includes('slide') || lower.includes('presentation')) return 'presentation'
  if (lower.includes('doc')) return 'doc'
  if (lower.includes('folder')) return 'folder'
  if (lower.includes('file')) return 'file'
  return 'resource'
}

/** Formats a `PreflightConnectResult` into a warning banner notice. */
export const connectNotice = (
  result: PreflightConnectResult,
  viewerId: string,
  context: ConnectNoticeContext = {},
): ConnectNotice | undefined => {
  const { gadget = false, serviceName, resourceKind } = context
  if (!result.ownerOnly && result.blocked.length === 0) return undefined

  const names: string[] = []
  let viewerAffected = false
  for (const profile of result.blocked) {
    if (sameId(profile.id, viewerId)) viewerAffected = true
    else names.push(profile.name)
  }
  const subject = result.blocked.length > 0
    ? formatNames(viewerAffected ? ['You', ...names] : names)
    : 'Others'

  if (result.ownerOnly) {
    return {
      title: gadget ? 'This locks down live use of this gadget' : 'This locks down the workspace',
      description: `This resource is private to one account. ${subject} won’t be able to ${gadget ? 'use this gadget live' : 'open this workspace'}.`,
    }
  }

  const pronoun = result.blocked.length === 1 && viewerAffected
    ? 'You'
    : result.blocked.length === 1
      ? names[0]!
      : 'They'
  const shareUrl = safeShareUrl(result.shareUrl)
  return {
    title: `${subject} can’t open this ${resourceNoun(resourceKind)}`,
    description: `${pronoun} won’t be able to ${gadget ? 'use this gadget live' : 'open this workspace'} until it’s shared.`,
    ...(shareUrl
      ? { action: { label: serviceName ? `Share in ${serviceName}` : 'Share', url: shareUrl } }
      : {}),
  }
}

/**
 * The warning to show before connecting a resource, the same wherever it is connected from: runs
 * `Overseer.preflightConnect()` and formats its result with `connectNotice()`. Undefined when
 * nothing would be locked down: neither a statically private resource nor anyone the provider
 * decisively denies.
 */
export const preflightConnectNotice = async (
  overseer: Pick<RpcStub<Overseer>, 'preflightConnect'>,
  options: PreflightConnectOptions,
  viewerId: string,
  context: Omit<ConnectNoticeContext, 'gadget'> = {},
): Promise<ConnectNotice | undefined> =>
  connectNotice(await overseer.preflightConnect(options), viewerId, { ...context, gadget: options.gadgetId !== undefined })
