import type { OutputSummary } from '@gadgets/workshop-shared/api'
import type { SidebarPinning } from '@/blocks/SidebarPinning'
import { appPinKey } from '@/prefs/pinKeys'
import { MAX_PINNED_APP_TITLE, MAX_PINNED_APPS, MAX_PREFERENCE_LENGTH, type OutputRef, type PinnedAppRef } from '@/prefs/preferenceFields'
import type { UserPreferences } from '@/prefs/UserPreferences'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { leavePinOrder } from '@/workspaces/pinOrder'
import { outputKey, outputTitle } from './libraryList'
import { useLibrarySnapshot } from './OutputsFeedContext'

const same = (a: OutputRef, b: OutputRef) => a.workspaceId === b.workspaceId && a.workpieceId === b.workpieceId

/**
 * Pins an app to the sidebar, keeping its title, icon and look to draw it by until the library has it,
 * or unpins it. Its place among what is pinned is `pinOrder`'s (`workspaces/pinOrder.ts`). When
 * at `MAX_PINNED_APPS` and `listed` is given (a complete library feed, not still catching up),
 * pins for apps absent from it are reclaimed first so deleted apps do not permanently block new
 * pins, without dropping newly pinned live apps while under the cap. Returns whether the change
 * was made.
 */
export const setAppPinned = (preferences: UserPreferences, app: PinnedAppRef, pinned: boolean, listed?: readonly OutputRef[]): boolean => {
  const { pinnedApps } = preferences.getSnapshot()
  if (pinnedApps.some((other) => same(other, app)) === pinned || app.workspaceId.length > MAX_PREFERENCE_LENGTH) return false
  const atCap = pinned && pinnedApps.length >= MAX_PINNED_APPS
  const active = atCap && listed ? pinnedApps.filter((other) => listed.some((entry) => same(other, entry))) : pinnedApps
  if (pinned && active.length >= MAX_PINNED_APPS) return false
  // Strip server-generated SVG paths and the `'custom'` sentinel before saving to account
  // preferences; `useGadgetLooks()` supplies the live custom icon once the library loads.
  const storedLook = app.look && (app.look.icon && app.look.icon !== 'custom' || app.look.color)
    ? { ...(app.look.icon && app.look.icon !== 'custom' ? { icon: app.look.icon } : {}), ...(app.look.color ? { color: app.look.color } : {}) }
    : undefined
  const kept: PinnedAppRef = { workspaceId: app.workspaceId, workpieceId: app.workpieceId, title: app.title.slice(0, MAX_PINNED_APP_TITLE), icon: app.icon, look: storedLook }
  preferences.change(({ pinnedApps: current }) => {
    const base = pinned && listed && current.length >= MAX_PINNED_APPS
      ? current.filter((other) => listed.some((entry) => same(other, entry)))
      : current
    const others = base.filter((other) => !same(other, app))
    return { pinnedApps: pinned ? [...others, kept] : others }
  })
  return true
}

/**
 * Whether each output is pinned to the sidebar, and the way to pin it there from a list, first, as
 * the latest pinned is, or unpin it (`SidebarPinning`).
 */
export const useSidebarPinning = () => {
  const preferences = usePreferences()
  const { pinnedApps } = usePreferencesSnapshot()
  const { library, catchingUp } = useLibrarySnapshot()
  const connection = useConnectionNotice()
  const listed = !catchingUp && library.status === 'ready' ? library.outputs : undefined
  const pinned = new Set(pinnedApps.map(outputKey))
  return (output: OutputSummary): SidebarPinning => ({
    pinned: pinned.has(outputKey(output)),
    onPinnedChange: (on) => {
      if (connection?.blocked()) return
      if (setAppPinned(preferences, { workspaceId: output.workspaceId, workpieceId: output.workpieceId, title: outputTitle(output), icon: output.output?.icon, look: output.look }, on, listed)) {
        leavePinOrder(preferences, appPinKey(output))
      }
    },
  })
}
