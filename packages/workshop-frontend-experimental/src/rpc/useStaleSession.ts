import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { RpcStub } from 'capnweb'
import type { PublicApi } from '@gadgets/workshop-shared/api'
import { accessSessionExpired, signInAgain } from './accessSession'
import type { Connection } from './Connection'
import { PageUpdates, StaleBackend } from './staleSession'
import { useSessionCheck } from './useSessionCheck'
import { fetchAppBuilds, fetchVersions } from './versionChecks'

/**
 * Makes `connection` again once its socket has outlived a deploy (`StaleBackend`): each socket is
 * asked which backend it reached (`ServerConfig.backendVersion`), which is compared on each
 * session check with what a new request reaches. Making it again is what a drop does, which
 * `RpcGate` rides out with everything left as it is.
 */
export const useStaleBackendReconnect = (connection: Connection) => {
  const { publicApi } = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  // With the socket it is for, as the next one's is not known until it has answered. (An object,
  // as a stub in useState would be called as an updater.)
  const [answered, setAnswered] = useState<{ socket: RpcStub<PublicApi>; version: string | undefined }>()
  const [stale] = useState(() => new StaleBackend())
  const version = answered?.socket === publicApi ? answered.version : undefined
  const current = useRef(version)
  useEffect(() => {
    current.current = version
  })
  const checking = useRef(false)

  useEffect(() => {
    if (!publicApi) return
    let cancelled = false
    publicApi.getServerConfig().then(({ backendVersion }) => {
      if (!cancelled) setAnswered({ socket: publicApi, version: backendVersion })
    }, () => {})
    return () => {
      cancelled = true
    }
  }, [publicApi])

  useSessionCheck(() => {
    const at = current.current
    if (checking.current || at === undefined || stale.hasLeft(at)) return
    checking.current = true
    void fetchVersions().then(({ backend }) => {
      checking.current = false
      // Not for a socket that has been replaced meanwhile.
      if (current.current === at && stale.leave(at, backend)) connection.reconnect()
    })
  })
}

/** How often, while the connection is down, Access is asked whether its session ran out. */
export const ACCESS_CHECK_INTERVAL_MS = 5_000

/**
 * Goes to sign in again once the Cloudflare Access session ran out, where the deployment is behind
 * it (`access`): `connection` cannot be made again then, and nothing says why (`accessSessionExpired`),
 * so while it is down Access is asked, at once, as the tab is shown or the network comes back, and
 * every few seconds, and the page is loaded again when it says so (`signInAgain`). Only in a tab
 * that is shown: one left in the background goes when it is next looked at.
 */
export const useAccessSignIn = (connection: Connection, access: boolean) => {
  const { publicApi } = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  const down = publicApi === null

  useEffect(() => {
    if (!down || !access) return
    let cancelled = false
    let checking = false
    const check = () => {
      if (checking || document.visibilityState !== 'visible') return
      checking = true
      void accessSessionExpired().then((expired) => {
        checking = false
        // Not a tab hidden meanwhile, which asks again once it is shown.
        if (!cancelled && expired && document.visibilityState === 'visible') signInAgain()
      })
    }
    check()
    document.addEventListener('visibilitychange', check)
    window.addEventListener('online', check)
    const interval = setInterval(check, ACCESS_CHECK_INTERVAL_MS)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('online', check)
      clearInterval(interval)
    }
  }, [down, access])
}

/**
 * Whether to say that a fresh load would get a newer app than this page runs (`PageUpdates`), by
 * `fetchAppBuilds` on each session check.
 * The page is never reloaded for the user, which could lose what they were writing: they are told,
 * and choose.
 */
export const usePageUpdate = (): { available: boolean; dismiss: () => void } => {
  const [updates] = useState(() => new PageUpdates())
  const [available, setAvailable] = useState(false)
  const checking = useRef(false)

  useSessionCheck(() => {
    if (checking.current || import.meta.env.ASSETS_BUILD_ID === undefined) return
    checking.current = true
    void fetchAppBuilds().then(({ own, latest }) => {
      checking.current = false
      if (updates.newer(own, latest)) setAvailable(true)
    })
  })

  return { available, dismiss: () => setAvailable(false) }
}
