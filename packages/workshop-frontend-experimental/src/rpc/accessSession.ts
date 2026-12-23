import { VERSION_PATH } from '@gadgets/workshop-shared/api'

const FETCH_TIMEOUT_MS = 5_000

/**
 * Where the window to sign in again in ends (`SignedInPane`): behind Cloudflare Access nobody
 * reaches it before they have signed in. The old app has its page at the same path, and
 * `public/sw.js` knows it as a page of its own.
 */
export const ACCESS_SIGNED_IN_PATH = '/signed-in'

// Heard by every page of the app in this browser; the old app's pages say and hear the same.
const SIGNED_IN_CHANNEL = 'workshop:access-signed-in'

/**
 * Whether Cloudflare Access turns a new request away because its session ran out. Access answers
 * every request then, the socket's included, with a redirect to its sign-in page on another
 * origin, which a page's script only sees as a request that failed, as it would with the server
 * down. Asked the way Access documents for a page's own requests (`X-Requested-With`), it answers
 * 401 instead; a redirect it sends all the same is not followed, and counts too. False where the
 * request got through, or could not be made at all. Never rejects.
 */
export const accessSessionExpired = async (): Promise<boolean> => {
  try {
    const response = await fetch(VERSION_PATH, {
      cache: 'no-store',
      headers: { 'X-Requested-With': 'XMLHttpRequest' },
      redirect: 'manual',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    return response.status === 401 || response.type === 'opaqueredirect'
  } catch {
    return false
  }
}

// The window opened last, closed before the next opens, or it is left behind it on a sign-in page.
let signInWindow: Window | undefined

/**
 * Opens the window to sign in again in, beside the page, which stays as it is: only a page load
 * is sent to Access's sign-in page, and this one comes back to `ACCESS_SIGNED_IN_PATH`. Disowned
 * before it is sent on its way, as a connect's window is (`openHandoffWindow`), since the way
 * there is through pages the deployment does not vouch for. False where the browser blocked it.
 */
export const openAccessSignIn = (): boolean => {
  try {
    signInWindow?.close()
  } catch {
    // Already gone.
  }
  const opened = window.open('', '_blank', 'popup,width=520,height=680')
  if (!opened) return false
  opened.opener = null
  opened.location.replace(new URL(ACCESS_SIGNED_IN_PATH, window.location.origin).href)
  signInWindow = opened
  return true
}

/** Tells every page of the app in this browser that the viewer has signed in again. */
export const announceAccessSignIn = () => {
  const channel = new BroadcastChannel(SIGNED_IN_CHANNEL)
  // BroadcastChannel.postMessage takes no target origin: it reaches only this origin's pages.
  // oxlint-disable-next-line unicorn/require-post-message-target-origin
  channel.postMessage(null)
  channel.close()
}

/** Calls `listener` each time a page says so (`announceAccessSignIn`), until the returned function is called. */
export const onAccessSignIn = (listener: () => void) => {
  const channel = new BroadcastChannel(SIGNED_IN_CHANNEL)
  channel.addEventListener('message', listener)
  return () => channel.close()
}
