import { logRpcFailure } from './rpcErrors'
import { useEffect, useState } from 'react'
import { RpcStub } from 'capnweb'
import type { AuthenticatedApi, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'

// Shared per-session cache so every consumer reuses a single fetch.
const cachedPromises = new WeakMap<RpcStub<AuthenticatedApi>, Promise<GatekeeperVendorInfo[]>>()

const EMPTY: readonly GatekeeperVendorInfo[] = []

/** The deployment's vendors (listGatekeeperVendors), plus whether the load has settled. */
export function useGatekeeperVendorsStatus(
  authenticatedApi: RpcStub<AuthenticatedApi> | null,
): { vendors: readonly GatekeeperVendorInfo[]; settled: boolean } {
  const [state, setState] = useState<{ vendors: readonly GatekeeperVendorInfo[]; settled: boolean }>({
    vendors: EMPTY,
    settled: false,
  })

  useEffect(() => {
    if (!authenticatedApi) return
    let cancelled = false
    setState((prev) => (prev.settled ? { vendors: EMPTY, settled: false } : prev))

    let promise = cachedPromises.get(authenticatedApi)
    if (!promise) {
      const api = authenticatedApi
      promise = (async () => await api.listGatekeeperVendors())().catch((err: unknown) => {
        cachedPromises.delete(api)
        throw err
      })
      cachedPromises.set(api, promise)
    }

    promise
      .then((list) => { if (!cancelled) setState({ vendors: list, settled: true }) })
      .catch((err) => {
        logRpcFailure('Failed to load vendors:', err)
        if (!cancelled) setState((prev) => ({ ...prev, settled: true }))
      })

    return () => { cancelled = true }
  }, [authenticatedApi])

  return state
}

/** The deployment's vendors (listGatekeeperVendors), read once per session. Empty until loaded. */
export function useGatekeeperVendors(
  authenticatedApi: RpcStub<AuthenticatedApi> | null,
): readonly GatekeeperVendorInfo[] {
  return useGatekeeperVendorsStatus(authenticatedApi).vendors
}
