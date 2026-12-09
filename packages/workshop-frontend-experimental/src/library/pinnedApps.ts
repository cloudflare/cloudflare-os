import type { OutputSummary } from '@gadgets/workshop-shared/api'
import type { SidebarPinning } from '@/blocks/SidebarPinning'
import { appPinKey } from '@/prefs/pinKeys'
import { MAX_PINNED_APP_TITLE, MAX_PINNED_APPS, MAX_PREFERENCE_LENGTH, type OutputRef, type PinnedAppRef } from '@/prefs/preferenceFields'
import type { UserPreferences } from '@/prefs/UserPreferences'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { leavePinOrder } from '@/workspaces/pinOrder'
import { outputKey, outputTitle } from './libraryList'

const same = (a: OutputRef, b: OutputRef) => a.workspaceId === b.workspaceId && a.workpieceId === b.workpieceId

/**
 * Pins an app to the sidebar, keeping its title and icon to draw it by until the library has it,
 * or unpins it. Its place among what is pinned is `pinOrder`'s (`workspaces/pinOrder.ts`). Past
 * the bound, it is not pinned.
 */
export const setAppPinned = (preferences: UserPreferences, app: PinnedAppRef, pinned: boolean) => {
  const { pinnedApps } = preferences.getSnapshot()
  if (pinnedApps.some((other) => same(other, app)) === pinned || app.workspaceId.length > MAX_PREFERENCE_LENGTH) return
  if (pinned && pinnedApps.length >= MAX_PINNED_APPS) return
  const kept: PinnedAppRef = { workspaceId: app.workspaceId, workpieceId: app.workpieceId, title: app.title.slice(0, MAX_PINNED_APP_TITLE), icon: app.icon }
  preferences.change(({ pinnedApps: current }) => {
    const others = current.filter((other) => !same(other, app))
    return { pinnedApps: pinned ? [...others, kept] : others }
  })
}

/**
 * Whether each output is pinned to the sidebar, and the way to pin it there from a list, first, as
 * the latest pinned is, or unpin it (`SidebarPinning`).
 */
export const useSidebarPinning = () => {
  const preferences = usePreferences()
  const { pinnedApps } = usePreferencesSnapshot()
  const connection = useConnectionNotice()
  const pinned = new Set(pinnedApps.map(outputKey))
  return (output: OutputSummary): SidebarPinning => ({
    pinned: pinned.has(outputKey(output)),
    onPinnedChange: (on) => {
      if (connection?.blocked()) return
      leavePinOrder(preferences, appPinKey(output))
      setAppPinned(preferences, { workspaceId: output.workspaceId, workpieceId: output.workpieceId, title: outputTitle(output), icon: output.output?.icon }, on)
    },
  })
}
