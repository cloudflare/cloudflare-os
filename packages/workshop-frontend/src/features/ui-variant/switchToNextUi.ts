import { NEXT_UI_VARIANT, UI_VARIANT_COOKIE } from '@gadgets/workshop-shared/feature-flags'

const YEAR_IN_SECONDS = 365 * 24 * 60 * 60

/**
 * Opts this browser in to the new UI, for a user the `workshop-frontend-experimental` flag is on for: sets the
 * cookie the backend serves the new UI's page for, and reloads. A host that serves only this UI
 * (`pnpm dev-client`, a router-served instance) reloads into it again; the new UI clears the
 * cookie once it reads the flag as off.
 */
export const switchToNextUi = (reload: () => void = () => window.location.reload()) => {
  const secure = window.location.protocol === 'https:' ? '; Secure' : ''
  document.cookie = `${UI_VARIANT_COOKIE}=${NEXT_UI_VARIANT}; Path=/; Max-Age=${YEAR_IN_SECONDS}; SameSite=Lax${secure}`
  reload()
}
