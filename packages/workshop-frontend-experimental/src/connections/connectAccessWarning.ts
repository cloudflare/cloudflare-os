import { useCallback, useEffect, useState } from 'react'
import { RpcTarget, type RpcStub } from 'capnweb'
import {
  ACCESS_CONFIRMATION_ERROR_CODES,
  createAccessConfirmationError,
  type GatekeeperVendorInfo,
  type ObserverAccountChoice,
  type ObserverConfigCallback,
  type Overseer,
} from '@gadgets/workshop-shared/api'
import {
  connectNotice,
  preflightConnect,
  type ConnectNotice,
  type PreflightConnectCandidate,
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
 * Checks whether connecting `candidate` to `workspaceId` (or `gadgetId`) would lock out any
 * existing non-owner collaborators. Only runs when `candidate` is provided.
 */
export const useWorkspaceConnectWarning = ({ workspaceId, candidate, ownerOnly, gadgetId }: {
  workspaceId?: string
  candidate?: PreflightConnectCandidate
  ownerOnly?: boolean
  gadgetId?: number
}): ConnectNotice | undefined => {
  const { api, user, reconnecting } = useApi()
  const viewerId = user?.id
  const [notice, setNotice] = useState<ConnectNotice>()

  const vendorId = candidate && 'vendorId' in candidate ? candidate.vendorId : undefined
  const resourceTypeId = candidate && 'vendorId' in candidate ? candidate.resourceTypeId : undefined
  const urlPattern = candidate && 'vendorId' in candidate ? candidate.urlPattern : undefined
  const accountId = candidate && 'accountId' in candidate ? candidate.accountId : undefined
  const resourceUrl = candidate && 'accountId' in candidate ? candidate.resourceUrl : undefined

  useEffect(() => {
    const resolved: PreflightConnectCandidate | undefined = accountId !== undefined && resourceUrl !== undefined
      ? { accountId, resourceUrl }
      : vendorId !== undefined
        ? { vendorId, resourceTypeId, urlPattern }
        : undefined
    if (!resolved || !workspaceId || !viewerId || reconnecting) {
      setNotice(undefined)
      return
    }
    let current = true
    let opened: (RpcStub<Overseer> & Disposable) | undefined
    const openOverseer = () => {
      if (!current) throw new Error('Advisory connect check cancelled.')
      opened ??= api.openWorkspace(workspaceId, undefined, new NonInteractiveObserverConfig())
      return opened
    }
    preflightConnect(
      openOverseer,
      resolved,
      gadgetId !== undefined ? { gadgetId } : undefined,
      { ownerOnly, listVendors: () => api.listGatekeeperVendors() },
    ).then(
      (result) => {
        if (!current) return
        setNotice(connectNotice(result, viewerId, gadgetId !== undefined))
      },
      () => { if (current) setNotice(undefined) },
    ).finally(() => opened?.[Symbol.dispose]())
    return () => { current = false }
  }, [api, viewerId, reconnecting, workspaceId, vendorId, resourceTypeId, urlPattern, accountId, resourceUrl, ownerOnly, gadgetId])

  const fallbackNotice = candidate && ownerOnly && viewerId
    ? connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, viewerId, gadgetId !== undefined)
    : undefined

  return candidate ? (notice ?? fallbackNotice) : undefined
}

export type PendingConnectRequest = {
  id: string | number
  candidate: PreflightConnectCandidate
}

/**
 * Pre-connect warnings for pending connection request cards in a chat. Shares one lazy vendor
 * lookup and one non-interactive workspace open across all pending requests.
 */
export const usePendingConnectWarnings = (
  workspaceId: string | undefined,
  requests: readonly PendingConnectRequest[],
): ((id: string | number) => ConnectNotice | undefined) => {
  const { api, user, reconnecting } = useApi()
  const viewerId = user?.id
  const [notices, setNotices] = useState<ReadonlyMap<string | number, ConnectNotice>>(() => new Map())

  const key = requests
    .map(({ id, candidate }) =>
      'vendorId' in candidate
        ? `${id}:${candidate.vendorId}:${candidate.resourceTypeId ?? ''}:${candidate.urlPattern ?? ''}`
        : `${id}:${candidate.accountId}:${candidate.resourceUrl}`)
    .join('|')

  useEffect(() => {
    if (!workspaceId || !viewerId || reconnecting || requests.length === 0) {
      setNotices((prev) => (prev.size === 0 ? prev : new Map()))
      return
    }
    let current = true
    let opened: (RpcStub<Overseer> & Disposable) | undefined
    let vendorsPromise: Promise<GatekeeperVendorInfo[]> | undefined
    let collaboratorsPromise: ReturnType<RpcStub<Overseer>['listCollaborators']> | undefined
    const openOverseer = () => {
      if (!current) throw new Error('Advisory connect check cancelled.')
      opened ??= api.openWorkspace(workspaceId, undefined, new NonInteractiveObserverConfig())
      return {
        listCollaborators: () => (collaboratorsPromise ??= opened!.listCollaborators()),
      }
    }
    const listVendors = () => (vendorsPromise ??= api.listGatekeeperVendors())

    Promise.all(
      requests.map(async ({ id, candidate }) => {
        const result = await preflightConnect(openOverseer, candidate, undefined, { listVendors })
        return [id, connectNotice(result, viewerId)] as const
      }),
    ).then(
      (entries) => {
        if (!current) return
        const next = new Map<string | number, ConnectNotice>()
        for (const [id, notice] of entries) {
          if (notice) next.set(id, notice)
        }
        setNotices(next)
      },
      () => { if (current) setNotices(new Map()) },
    ).finally(() => opened?.[Symbol.dispose]())
    return () => { current = false }
    // `key` captures every request's id and candidate fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, viewerId, reconnecting, workspaceId, key])

  return useCallback((id: string | number) => notices.get(id), [notices])
}
