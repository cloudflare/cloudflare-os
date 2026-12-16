import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { Overseer } from '@gadgets/workshop-shared/api'
import { connectNotice, preflightConnectLocal, type ConnectNotice } from '@gadgets/workshop-shared/connect-preflight'

export type { ConnectNotice }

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
    preflightConnectLocal(overseer, viewerId, gadgetId).then(
      (result) => {
        if (!current) return
        setNotice(connectNotice(result, viewerId, gadgetId !== undefined))
      },
      () => { if (current) setNotice(undefined) },
    )
    return () => { current = false }
  }, [overseer, viewerId, enabled, gadgetId])

  return enabled ? notice : undefined
}
