import { useEffect } from 'react'
import { HandoffMessage } from '@/blocks/HandoffMessage'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { announceAccessSignIn } from './accessSession'

const SIGNED_IN = { title: 'You’re signed in', detail: 'You can close this window.' }

/**
 * Where the window to sign in again in ends (`openAccessSignIn`), beneath `RpcGate`, so that it
 * is only there once the sign-in has been confirmed over a connection of its own. It tells the
 * app's other pages, which make their connections again (`useAccessSignedOut`), and closes
 * itself; what it says is read only where the browser keeps it open, as it does a page that was
 * opened any other way.
 */
export const SignedInPane = () => {
  useDocumentTitle('Signed in')
  useEffect(() => {
    announceAccessSignIn()
    window.close()
  }, [])
  return <HandoffMessage outcome={SIGNED_IN} />
}
