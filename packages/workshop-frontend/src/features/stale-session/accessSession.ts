import { VERSION_PATH } from '@gadgets/workshop-shared/api'
import { getBackendHost } from '../../connectHandoff'

const FETCH_TIMEOUT_MS = 5_000
const WENT_KEY = 'workshop:access-sign-in'

/** How long after going to sign in the page will not go again by itself. */
export const SIGN_IN_AGAIN_AFTER_MS = 60_000

/**
 * Whether Cloudflare Access turns new requests away because its session expired. Access then
 * answers every request, the WebSocket's included, with a redirect to its sign-in page on another
 * origin, which page script only sees as a failed request, as with the server down. Asked the way
 * Access documents for a page's own requests (X-Requested-With), it answers 401 instead; a redirect
 * it sends all the same is not followed, and counts too. False where the request got through or
 * could not be made at all. Never rejects.
 */
export const accessSessionExpired = async (): Promise<boolean> => {
  try {
    const response = await fetch(`${window.location.protocol}//${getBackendHost()}${VERSION_PATH}`, {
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

/**
 * Reloads the page, which is how Access signs the user in: only a page load is sent to its sign-in
 * page, and comes back to the address it was for. Returns whether it went: not again within
 * SIGN_IN_AGAIN_AFTER_MS of the last time in this tab, so a page that loads while its requests are
 * still turned away cannot loop, and not where that cannot be recorded.
 */
export const signInAgain = (now = Date.now()): boolean => {
  try {
    const went = Number(sessionStorage.getItem(WENT_KEY))
    if (went && now - went < SIGN_IN_AGAIN_AFTER_MS) return false
    sessionStorage.setItem(WENT_KEY, String(now))
  } catch {
    return false
  }
  window.location.reload()
  return true
}
