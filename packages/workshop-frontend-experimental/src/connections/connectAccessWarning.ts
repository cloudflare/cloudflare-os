import { useCallback, useEffect, useRef, useState } from 'react'
import { RpcTarget, type RpcStub } from 'capnweb'
import {
  ACCESS_CONFIRMATION_ERROR_CODES,
  createAccessConfirmationError,
  type AuthenticatedApi,
  type ObserverAccountChoice,
  type ObserverConfigCallback,
  type Overseer,
  type PreflightConnectOptions,
} from '@gadgets/workshop-shared/api'
import { findResourceType } from '@gadgets/workshop-shared/gatekeeper'
import {
  connectNotice,
  preflightConnectNotice,
  type ConnectNotice,
  type ConnectNoticeContext,
} from '@gadgets/workshop-shared/connect-preflight'
import { useApi } from '@/rpc/ApiContext'

export type { ConnectNotice }

// Non-interactive callback so advisory pre-connect lookups never trigger Confirm Access modals
// (`withObserverAccess` injects the interactive prompt whenever the 3rd arg is omitted).
class NonInteractiveObserverConfig extends RpcTarget implements ObserverConfigCallback {
  configure(): Promise<ObserverAccountChoice[]> {
    return Promise.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.notAsked))
  }
}

/**
 * The warning to show before connecting a resource to `workspaceId` (or `gadgetId`), from a
 * workspace opened only for the check, so that it never asks anyone to confirm access.
 */
export const checkWorkspaceConnect = async (
  api: RpcStub<AuthenticatedApi>,
  workspaceId: string,
  options: PreflightConnectOptions,
  viewerId: string,
  context?: Omit<ConnectNoticeContext, 'gadget'>,
): Promise<ConnectNotice | undefined> => {
  const opened = api.openWorkspace(workspaceId, undefined, new NonInteractiveObserverConfig())
  try {
    return await preflightConnectNotice(opened, options, viewerId, context)
  } finally {
    opened[Symbol.dispose]()
  }
}

/**
 * Checks whether connecting a resource to `workspaceId` (or `gadgetId`) would block existing
 * collaborators via `Overseer.preflightConnect()`. Runs when `enabled` is true and either a
 * concrete `resource` is selected or `ownerOnly` is statically true.
 */
export const useWorkspaceConnectWarning = ({ workspaceId, enabled, ownerOnly, resource, gadgetId, serviceName, resourceKind }: {
  workspaceId?: string
  enabled: boolean
  ownerOnly?: boolean
  resource?: { accountId: number; resourceUrl: string }
  gadgetId?: number
  serviceName?: string
  resourceKind?: string
}): ConnectNotice | undefined => {
  const { api, user, reconnecting } = useApi()
  const viewerId = user?.id
  const [notice, setNotice] = useState<ConnectNotice>()
  const [recheck, setRecheck] = useState(0)
  const lastCandidateRef = useRef<string | undefined>(undefined)

  const accountId = resource?.accountId
  const resourceUrl = resource?.resourceUrl
  const active = enabled && (Boolean(ownerOnly) || (accountId !== undefined && resourceUrl !== undefined))
  const candidateKey = active ? `${workspaceId ?? ''}|${accountId ?? ''}|${resourceUrl ?? ''}|${gadgetId ?? ''}|${Boolean(ownerOnly)}` : undefined

  useEffect(() => {
    // Clear immediately when switching candidates or deactivating, but keep the current banner
    // mounted during a same-candidate focus recheck so the UI doesn't flicker or drop focus.
    if (lastCandidateRef.current !== candidateKey) {
      lastCandidateRef.current = candidateKey
      setNotice(undefined)
    }
    if (!active || !workspaceId || !viewerId || reconnecting) return
    let current = true
    const options: PreflightConnectOptions = accountId !== undefined && resourceUrl !== undefined
      ? { ...(gadgetId !== undefined ? { gadgetId } : {}), resource: { accountId, resourceUrl } }
      : { ...(gadgetId !== undefined ? { gadgetId } : {}), assumeOwnerOnly: true }
    checkWorkspaceConnect(api, workspaceId, options, viewerId, { serviceName, resourceKind }).then(
      (next) => { if (current) setNotice(next) },
      () => { if (current) setNotice(undefined) },
    )
    return () => { current = false }
  }, [api, viewerId, reconnecting, workspaceId, active, candidateKey, accountId, resourceUrl, gadgetId, serviceName, resourceKind, recheck])

  // Re-check when returning to the tab while a shareable warning is shown (e.g. after sharing in Google).
  const hasShareAction = Boolean(active && notice?.action)
  useEffect(() => {
    if (!hasShareAction) return
    const onFocus = () => setRecheck((n) => n + 1)
    window.addEventListener('focus', onFocus)
    return () => window.removeEventListener('focus', onFocus)
  }, [hasShareAction])

  const staticNotice = enabled && ownerOnly && viewerId
    ? connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, viewerId, { gadget: gadgetId !== undefined, serviceName, resourceKind })
    : undefined

  return active ? (notice ?? staticNotice) : undefined
}

export type PendingConnectRequest = {
  id: string | number
  vendorId: string
  resourceTypeId?: string
  urlPattern?: string
}

/**
 * Pre-connect warnings for pending connection request cards in a chat. Does one lazy vendor lookup
 * to identify `ownerOnly` requests, then at most one `overseer.preflightConnect()` call for the chat.
 */
export const usePendingConnectWarnings = (
  workspaceId: string | undefined,
  requests: readonly PendingConnectRequest[],
): ((id: string | number) => ConnectNotice | undefined) => {
  const { api, user, reconnecting } = useApi()
  const viewerId = user?.id
  const [notices, setNotices] = useState<ReadonlyMap<string | number, ConnectNotice>>(() => new Map())

  const key = requests
    .map(({ id, vendorId, resourceTypeId, urlPattern }) => `${id}:${vendorId}:${resourceTypeId ?? ''}:${urlPattern ?? ''}`)
    .join('|')

  useEffect(() => {
    if (!workspaceId || !viewerId || reconnecting || requests.length === 0) {
      setNotices((prev) => (prev.size === 0 ? prev : new Map()))
      return
    }
    let current = true
    let opened: (RpcStub<Overseer> & Disposable) | undefined

    api.listGatekeeperVendors().then(async (vendors) => {
      if (!current) return
      const privateIds = requests
        .filter(({ vendorId, resourceTypeId, urlPattern }) => {
          const vendor = vendors.find((each) => each.id === vendorId)
          return vendor ? findResourceType(vendor.supportedResources, resourceTypeId, urlPattern)?.ownerOnly === true : false
        })
        .map(({ id }) => id)
      if (privateIds.length === 0) {
        setNotices((prev) => (prev.size === 0 ? prev : new Map()))
        return
      }
      opened = api.openWorkspace(workspaceId, undefined, new NonInteractiveObserverConfig())
      const result = await opened.preflightConnect({ assumeOwnerOnly: true })
      if (!current) return
      const notice = connectNotice(result, viewerId)
      const next = new Map<string | number, ConnectNotice>()
      if (notice) {
        for (const id of privateIds) next.set(id, notice)
      }
      setNotices(next)
    }).catch(() => {
      if (current) setNotices(new Map())
    }).finally(() => opened?.[Symbol.dispose]())
    return () => { current = false }
    // `key` captures every request's id and vendor/resource fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, viewerId, reconnecting, workspaceId, key])

  return useCallback((id: string | number) => notices.get(id), [notices])
}
