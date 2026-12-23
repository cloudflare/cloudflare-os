import { VERSION_PATH } from '@gadgets/workshop-shared/api'

const FETCH_TIMEOUT_MS = 5_000
const WENT_KEY = 'workshop-app:access-sign-in'

/** How long after going to sign in the page will not go again by itself. */
export const SIGN_IN_AGAIN_AFTER = 60_000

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

/**
 * Loads the page again, which is how Access signs the user in: only a page load is sent to its
 * sign-in page, and comes back to the address it was for. Whether it went: not again within
 * `SIGN_IN_AGAIN_AFTER` of the last time in this tab, so that a page that loads while its requests
 * are still turned away cannot loop, and not where that cannot be kept.
 */
export const signInAgain = (now = Date.now()): boolean => {
  try {
    const went = Number(sessionStorage.getItem(WENT_KEY))
    if (went && now - went < SIGN_IN_AGAIN_AFTER) return false
    sessionStorage.setItem(WENT_KEY, String(now))
  } catch {
    return false
  }
  window.location.reload()
  return true
}
