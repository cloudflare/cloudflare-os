import { useEffect } from 'react'
import { NEXT_UI_VARIANT, UI_VARIANT_COOKIE } from '@gadgets/workshop-shared/feature-flags'
import { onceNoUnsentWork } from '@/hooks/unsentWork'
import { classicRoute } from './classicRoute'
import { useUiFeatureFlags, type FeatureFlagsState } from './FeatureFlagsContext'

const NEXT_UI_COOKIE = `${UI_VARIANT_COOKIE}=${NEXT_UI_VARIANT}`

/** Whether `cookies` hold the one that asks for this app's page, which only then the backend serves. */
export const hasNextUiCookie = (cookies: string) => cookies.split(';').some((cookie) => cookie.trim() === NEXT_UI_COOKIE)

/**
 * Back to the old UI in this browser: clears the cookie the backend serves this app's page for, and
 * goes to where the old UI shows what this page does (`classicRoute`), in place of this page, whose
 * address the old UI may not have. A share link's key not yet redeemed (`#share=`) goes along,
 * since the old UI redeems it from there too. Where that is this very address, as a shared
 * workspace's is, replacing it would only move to its fragment, so the page is loaded again for the
 * backend to serve the old UI's. The old UI keeps the user there until they choose this one again
 * from its own menu.
 */
export const switchToClassicUi = () => {
  document.cookie = `${NEXT_UI_COOKIE}; Path=/; Max-Age=0`
  const { pathname, search, hash } = window.location
  const route = classicRoute(pathname, search)
  window.location.replace(route + (hash.startsWith('#share=') ? hash : ''))
  if (route === pathname + search) window.location.reload()
}

/**
 * Whether this page was served for the cookie that asks for the new UI to a user the
 * `workshop-frontend-experimental` flag has been read as off for. Never on a failed read (`read` is still false, or
 * still what an earlier read said), and never without the cookie.
 */
export const classicUiFallbackNeeded = ({ flags, read }: Pick<FeatureFlagsState, 'flags' | 'read'>, cookies: string) =>
  read && !flags['workshop-frontend-experimental'] && hasNextUiCookie(cookies)

/**
 * Sends a user the `workshop-frontend-experimental` flag is off for back to the old UI. The cookie is a hint anyone
 * can set; this is what makes the flag the authority. The flag is read again on each reconnect,
 * with the page left as it was, so the switch waits for anything unsent on it, such as a draft
 * being written, to have gone (`unsentWork`).
 */
export const useClassicUiFallback = () => {
  const { flags, read } = useUiFeatureFlags()
  const needed = classicUiFallbackNeeded({ flags, read }, document.cookie)
  useEffect(() => (needed ? onceNoUnsentWork(switchToClassicUi) : undefined), [needed])
}
