import { useEffect, useState } from 'react'
import { RpcTarget } from 'capnweb'
import type { ObserverAccountChoice, ObserverConfigCallback } from '@gadgets/workshop-shared/api'
import { connectNotice, preflightConnectLocal, type ConnectNotice } from '@gadgets/workshop-shared/connect-preflight'
import { useApi } from '@/rpc/ApiContext'

export type { ConnectNotice }

// Non-interactive callback so advisory pre-connect lookups never trigger Confirm Access modals
// (`withObserverAccess` injects the interactive prompt whenever the 3rd arg is omitted).
class NonInteractiveObserverConfig extends RpcTarget implements ObserverConfigCallback {
  configure(): Promise<ObserverAccountChoice[]> {
    return Promise.reject(new Error('Advisory connect check is non-interactive.'))
  }
}

/**
 * Checks whether connecting an `ownerOnly` resource to `workspaceId` would lock out any existing
 * non-owner collaborators. Only opens the workspace when `enabled` is true.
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
    preflightConnectLocal(overseer, viewerId, gadgetId).then(
      (result) => {
        if (!current) return
        setNotice(connectNotice(result, viewerId, gadgetId !== undefined))
      },
      () => { if (current) setNotice(undefined) },
    ).finally(() => overseer[Symbol.dispose]())
    return () => { current = false }
  }, [api, viewerId, reconnecting, workspaceId, enabled, gadgetId])

  return enabled ? notice : undefined
}
