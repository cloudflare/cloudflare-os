import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { Overseer } from '@gadgets/workshop-shared/api'
import {
  connectNotice,
  preflightConnect,
  type ConnectNotice,
  type PreflightConnectCandidate,
} from '@gadgets/workshop-shared/connect-preflight'

export type { ConnectNotice }

/**
 * Checks whether connecting `candidate` to `overseer`'s workspace (or `gadgetId`) would lock out
 * any existing non-owner collaborators. Only queries the workspace when `candidate` is provided.
 */
export const useOverseerConnectWarning = ({ overseer, viewerId, candidate, ownerOnly, gadgetId }: {
  overseer?: RpcStub<Overseer>
  viewerId?: string
  candidate?: PreflightConnectCandidate
  ownerOnly?: boolean
  gadgetId?: number
}): ConnectNotice | undefined => {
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
    if (!resolved || !overseer || !viewerId) {
      setNotice(undefined)
      return
    }
    let current = true
    preflightConnect(
      () => overseer,
      resolved,
      gadgetId !== undefined ? { gadgetId } : undefined,
      { ownerOnly },
    ).then(
      (result) => {
        if (!current) return
        setNotice(connectNotice(result, viewerId, gadgetId !== undefined))
      },
      () => { if (current) setNotice(undefined) },
    )
    return () => { current = false }
  }, [overseer, viewerId, vendorId, resourceTypeId, urlPattern, accountId, resourceUrl, ownerOnly, gadgetId])

  const fallbackNotice = candidate && ownerOnly && viewerId
    ? connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, viewerId, gadgetId !== undefined)
    : undefined

  return candidate ? (notice ?? fallbackNotice) : undefined
}
