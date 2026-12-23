import { useEffect } from 'react'
import { accessSessionExpired, signInAgain } from './accessSession'

/** How often, while the connection is lost, Access is asked whether its session expired. */
export const ACCESS_CHECK_INTERVAL_MS = 5_000

/**
 * Goes to sign in again once the Cloudflare Access session expired, on a deployment behind it
 * (`behindAccess`). The connection cannot be re-established then, and nothing says why (see
 * accessSessionExpired), so while it is lost Access is asked: at once, when the tab becomes visible
 * or the network comes back, and every ACCESS_CHECK_INTERVAL_MS. The page reloads when Access says
 * so (see signInAgain). Only a visible tab asks; a hidden one goes when it is next shown.
 */
export const useAccessSignIn = (connectionLost: boolean, behindAccess: boolean) => {
  useEffect(() => {
    if (!connectionLost || !behindAccess) return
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
  }, [connectionLost, behindAccess])
}
