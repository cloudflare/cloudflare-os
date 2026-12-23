import { useEffect, useState, useSyncExternalStore } from 'react'
import { accessSessionExpired, onAccessSignIn, openAccessSignIn } from './accessSession'
import type { Connection } from './Connection'

/** How often, while the connection is down, Access is asked whether its session ran out. */
export const ACCESS_CHECK_INTERVAL_MS = 5_000

/**
 * Whether `connection` is down because the Cloudflare Access session ran out, where the
 * deployment is behind it (`access`). It cannot be made again then, and nothing says why
 * (`accessSessionExpired`), so while it is down a tab that is shown asks Access: at once, as it is
 * shown or the network comes back, and every few seconds until Access says so. From then until
 * the connection is back the viewer is signed out, and it is tried again the moment a page says
 * they signed in (`announceAccessSignIn`), in the window this page opened or in any other.
 */
export const useAccessSignedOut = (connection: Connection, access: boolean): boolean => {
  const { publicApi } = useSyncExternalStore(connection.subscribe, connection.getSnapshot)
  const down = publicApi === null
  const [signedOut, setSignedOut] = useState(false)

  useEffect(() => {
    if (!down || !access) return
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
    const stopListening = onAccessSignIn(connection.retryNow)
    return () => {
      cancelled = true
      document.removeEventListener('visibilitychange', check)
      window.removeEventListener('online', check)
      clearInterval(interval)
      stopListening()
      // The connection is back, or is no longer this one: the next drop starts unknown.
      setSignedOut(false)
    }
  }, [down, access, connection])

  return signedOut
}

/**
 * The way to sign in again while `signedOut`, and undefined otherwise: `open` opens the window to
 * do it in (`openAccessSignIn`), and `blocked` says that the browser kept it from opening, until
 * it next opens.
 */
export const useAccessSignInWindow = (signedOut: boolean): { blocked: boolean; open: () => void } | undefined => {
  const [blocked, setBlocked] = useState(false)
  // One blocked before says nothing of the next time the viewer is signed out.
  if (!signedOut && blocked) setBlocked(false)
  return signedOut ? { blocked, open: () => setBlocked(!openAccessSignIn()) } : undefined
}
