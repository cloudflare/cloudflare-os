import { MAX_PIN_ORDER } from '@/prefs/preferenceFields'
import type { UserPreferences } from '@/prefs/UserPreferences'

/** Keeps `order` (the key of everything pinned to the sidebar, `prefs/pinKeys.ts`) as the order of the sidebar's tiles. */
export const keepPinOrder = (preferences: UserPreferences, order: string[]) =>
  preferences.change(() => ({ pinOrder: order.slice(0, MAX_PIN_ORDER) }))

/**
 * Takes `key` out of the order of the sidebar's tiles, as what it is of is pinned or unpinned from
 * anywhere but the tiles, so that it comes first, as the latest pinned does, rather than back in
 * the place it had when last pinned.
 */
export const leavePinOrder = (preferences: UserPreferences, key: string) => {
  if (!preferences.getSnapshot().pinOrder.includes(key)) return
  preferences.change((current) => ({ pinOrder: current.pinOrder.filter((other) => other !== key) }))
}

/** `order` with `key` taken out of it, and put back at the place `at` where it is pinned (else first). */
export const withPinAt = (order: readonly string[], key: string, pinned: boolean, at = 0) => {
  const others = order.filter((other) => other !== key)
  if (pinned) others.splice(Math.min(at, others.length), 0, key)
  return others
}
