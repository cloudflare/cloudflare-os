import { useEffect, useState } from 'react'
import { accessSessionExpired, onAccessSignIn } from './accessSession'

/** How often, while the connection is lost, Access is asked whether its session expired. */
export const ACCESS_CHECK_INTERVAL_MS = 5_000

/**
 * Whether the connection is lost because the Cloudflare Access session expired, on a deployment
 * behind it (`behindAccess`). It cannot be re-established then, and nothing says why (see
 * accessSessionExpired), so while it is lost a visible tab asks Access: at once, when the tab
 * becomes visible or the network comes back, and every ACCESS_CHECK_INTERVAL_MS until Access says
 * so. From then until the connection is back the user is signed out, and `onSignedIn` is called,
 * to reconnect without waiting, the moment a page says they signed in again (see
 * announceAccessSignIn): in the window this page opened, or in any other.
 */
export const useAccessSignedOut = (
  connectionLost: boolean,
  behindAccess: boolean,
  onSignedIn: () => void,
): boolean => {
  const [signedOut, setSignedOut] = useState(false)

  useEffect(() => {
    if (!connectionLost || !behindAccess) return
    let cancelled = false
    let checking = false
    let expired = false
    const check = () => {
      if (checking || expired || document.visibilityState !== 'visible') return
      checking = true
      void accessSessionExpired().then((answer) => {
        checking = false
        if (cancelled || !answer) return
        expired = true
        setSignedOut(true)
      })
    }
    check()
    document.addEventListener('visibilitychange', check)
    window.addEventListener('online', check)
    const interval = setInterval(check, ACCESS_CHECK_INTERVAL_MS)
    const stopListening = onAccessSignIn(onSignedIn)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('online', check)
      clearInterval(interval)
      stopListening()
      // The connection is back: the next loss starts unknown.
      setSignedOut(false)
    }
  }, [connectionLost, behindAccess, onSignedIn])

  return signedOut
}
