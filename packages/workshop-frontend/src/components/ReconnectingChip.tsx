import { useState } from 'react'
import { openAccessSignIn } from '../features/stale-session/accessSession'
import { useIsAccessSignedOut } from '../features/stale-session/AccessSignedOutContext'

const CHIP = 'text-xs text-kumo-warning px-2 py-0.5 rounded-full bg-kumo-warning-tint border border-kumo-warning/20'

/**
 * "Reconnecting…" pill for a fixed-height chrome strip (the workspace editor's top bar, the app
 * shell's top bar). Deliberately an inline chip rather than a full-width banner: a banner inserted
 * above the page reflows everything below it, so a blip that recovers on its own visibly jolts the
 * layout twice.
 *
 * Where the connection is lost to an expired Cloudflare Access session it says "Signed out"
 * instead, with Sign in, which opens a window to do it in beside the page (see openAccessSignIn),
 * or says what to do when the browser blocked that window.
 */
export default function ReconnectingChip() {
  const signedOut = useIsAccessSignedOut()
  const [blocked, setBlocked] = useState(false)

  if (!signedOut) {
    return <span role="status" className={CHIP}>Reconnecting…</span>
  }
  return (
    <span role="status" className={`${CHIP} inline-flex items-center gap-1.5`}>
      {blocked ? 'Allow pop-ups to sign in' : 'Signed out'}
      <button
        type="button"
        onClick={() => setBlocked(!openAccessSignIn())}
        className="cursor-pointer font-medium underline underline-offset-2 hover:no-underline"
      >
        Sign in
      </button>
    </span>
  )
}
