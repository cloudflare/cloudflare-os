import { useEffect } from 'react'
import { Navigate } from '@tanstack/react-router'
import { useServerConfig } from '../../ServerConfigContext'
import { announceAccessSignIn } from './accessSession'

/**
 * The page the window to sign in again in ends on (ACCESS_SIGNED_IN_PATH). Behind Cloudflare
 * Access nobody reaches it before they have signed in, and the deployment's config, read over a
 * connection of this window's own, confirms both. It then tells the app's other pages, which
 * reconnect (see useAccessSignedOut), and closes itself: its text is read only where the browser
 * keeps the window open, as it does one opened any other way. A deployment not behind Access has
 * no use for the page, which goes home.
 */
export const AccessSignedInPage = () => {
  const config = useServerConfig()
  const signedIn = config?.authMode === 'cfAccess'

  useEffect(() => {
    if (!signedIn) return
    announceAccessSignIn()
    window.close()
  }, [signedIn])

  if (config && !signedIn) return <Navigate to="/" replace />
  return (
    <div className="flex min-h-full flex-col items-center justify-center gap-2 bg-kumo-base p-6 text-center">
      <h1 className="text-lg font-semibold text-kumo-default">{signedIn ? 'You’re signed in' : 'Finishing up…'}</h1>
      {signedIn && <p className="text-sm text-kumo-subtle">You can close this window.</p>}
    </div>
  )
}
