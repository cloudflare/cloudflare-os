import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { Overseer, PreflightConnectOptions } from '@gadgets/workshop-shared/api'
import {
  connectNotice,
  type ConnectNotice,
} from '@gadgets/workshop-shared/connect-preflight'

export type { ConnectNotice }

/**
 * Checks whether connecting a resource to `overseer`'s workspace (or `gadgetId`) would block
 * existing collaborators via `Overseer.preflightConnect()`. Runs when `enabled` is true and
 * either a concrete `resource` is selected or `ownerOnly` is statically true.
 */
export const useOverseerConnectWarning = ({ overseer, viewerId, enabled, ownerOnly, resource, gadgetId, serviceName, resourceKind }: {
  overseer?: RpcStub<Overseer>
  viewerId?: string
  enabled: boolean
  ownerOnly?: boolean
  resource?: { accountId: number; resourceUrl: string }
  gadgetId?: number
  serviceName?: string
  resourceKind?: string
}): ConnectNotice | undefined => {
  const [notice, setNotice] = useState<ConnectNotice>()

  const accountId = resource?.accountId
  const resourceUrl = resource?.resourceUrl
  const active = enabled && (Boolean(ownerOnly) || (accountId !== undefined && resourceUrl !== undefined))

  useEffect(() => {
    if (!active || !overseer || !viewerId) {
      setNotice(undefined)
      return
    }
    let current = true
    const options: PreflightConnectOptions = accountId !== undefined && resourceUrl !== undefined
      ? { ...(gadgetId !== undefined ? { gadgetId } : {}), resource: { accountId, resourceUrl } }
      : { ...(gadgetId !== undefined ? { gadgetId } : {}), assumeOwnerOnly: true }
    Promise.resolve(overseer.preflightConnect(options)).then(
      (result) => {
        if (!current) return
        setNotice(connectNotice(result, viewerId, { gadget: gadgetId !== undefined, serviceName, resourceKind }))
      },
      () => { if (current) setNotice(undefined) },
    )
    return () => { current = false }
  }, [overseer, viewerId, active, accountId, resourceUrl, gadgetId, serviceName, resourceKind])

  const staticNotice = enabled && ownerOnly && viewerId
    ? connectNotice({ ownerOnly: true, blocked: [], unknown: [] }, viewerId, { gadget: gadgetId !== undefined, serviceName, resourceKind })
    : undefined

  return active ? (notice ?? staticNotice) : undefined
}
