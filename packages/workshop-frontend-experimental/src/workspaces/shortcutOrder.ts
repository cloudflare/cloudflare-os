import type { FrequentVisit, VisitTarget } from '@gadgets/workshop-shared/api'
import { appOfPinKey, appPinKey, workspaceOfPinKey, workspacePinKey } from '@/prefs/pinKeys'
import { MAX_DISMISSED_AUTO_SHORTCUTS, MAX_STAR_ORDER, MAX_STARRED_OUTPUTS, MAX_WORKSPACE_STARS, type AppPreferences } from '@/prefs/preferenceFields'
import type { UserPreferences } from '@/prefs/UserPreferences'
import { withStar, withStarOrder } from '@/library/libraryStars'

/**
 * How many slots the Start Page fills with custom + auto-suggested shortcuts combined: 4 tiles
 * beside the `+` button form one balanced 5-column row on desktop. Once the user stars 4 or more
 * shortcuts, auto-suggestions step aside completely.
 */
export const AUTO_SHORTCUT_SLOTS = 4

/** Converts a backend `VisitTarget` to its shared shortcut/pin key (`prefs/pinKeys.ts`). */
export const visitTargetPinKey = (target: VisitTarget): string =>
  target.kind === 'workspace' ? workspacePinKey(target.workspaceId) : appPinKey(target)

/**
 * Shortcuts in the order the user put them (`order`, keys from `prefs/pinKeys.ts`): placed ones
 * first in `order`'s sequence, then any newly starred ones not yet in `order` after them, in the
 * order given, so adding a shortcut never shifts existing muscle-memory positions. Keys in `order`
 * that are not listed are passed over.
 */
export const orderShortcuts = <T extends { key: string }>(listed: readonly T[], order: readonly string[]): T[] => {
  const place = new Map(order.map((key, index) => [key, index]))
  const placed = listed.filter(({ key }) => place.has(key)).toSorted((a, b) => place.get(a.key)! - place.get(b.key)!)
  const unplaced = listed.filter(({ key }) => !place.has(key))
  return [...placed, ...unplaced]
}

/**
 * Builds the hybrid Start Page shortcuts list: the user's explicit `starred` shortcuts come first
 * (`suggested: false`), and while fewer than `targetSlots` are starred, the remaining slots fill
 * from non-starred, non-dismissed `candidates` ranked by backend visit frecency (`frequentVisits`),
 * falling back to `lastActive` descending for unvisited items on a cold start.
 */
export const fillHybridShortcuts = <T extends { key: string }>({
  starred,
  candidates,
  frequentVisits,
  dismissed,
  targetSlots = AUTO_SHORTCUT_SLOTS,
}: {
  starred: readonly T[]
  candidates: readonly (T & { lastActive: number })[]
  frequentVisits: readonly FrequentVisit[]
  dismissed: readonly string[]
  targetSlots?: number
}): Array<T & { suggested: boolean }> => {
  const custom = starred.map((item) => ({ ...item, suggested: false }))
  const remaining = Math.max(0, targetSlots - custom.length)
  if (remaining === 0) return custom

  const excluded = new Set([...starred.map(({ key }) => key), ...dismissed])
  const visitRank = new Map(frequentVisits.map((visit, index) => [visitTargetPinKey(visit), index]))

  const eligible = candidates
    .filter(({ key }) => !excluded.has(key))
    .toSorted((a, b) => {
      const rankA = visitRank.get(a.key)
      const rankB = visitRank.get(b.key)
      if (rankA !== undefined && rankB !== undefined) return rankA - rankB
      if (rankA !== undefined) return -1
      if (rankB !== undefined) return 1
      return b.lastActive - a.lastActive
    })

  return [...custom, ...eligible.slice(0, remaining).map((item) => ({ ...item, suggested: true }))]
}

const withDismissed = (current: readonly string[], key: string): string[] =>
  [key, ...current.filter((other) => other !== key)].slice(0, MAX_DISMISSED_AUTO_SHORTCUTS)

const withoutDismissed = (current: readonly string[], key: string): string[] =>
  current.filter((other) => other !== key)

/**
 * Keeps `order` (keys from `prefs/pinKeys.ts`) as the order of the home page's shortcuts. Any keys
 * previously kept that are not in `order` stay after them, as they may belong to outputs or
 * workspaces not yet read.
 */
export const keepStarOrder = (preferences: UserPreferences, order: string[]) =>
  preferences.change((current) => ({
    starOrder: withStarOrder(current.starOrder, order).slice(0, MAX_STAR_ORDER),
  }))

/**
 * Hides `key` from auto-populated Start Page suggestions so it does not reappear unless the user
 * explicitly stars it again.
 */
export const dismissAutoShortcut = (preferences: UserPreferences, key: string) =>
  preferences.change((current) => ({
    dismissedAutoShortcuts: withDismissed(current.dismissedAutoShortcuts, key),
  }))

const effectiveStarOrder = (current: Pick<AppPreferences, 'starOrder' | 'workspaceStars' | 'starredOutputs'>): string[] => {
  const saved = [
    ...current.workspaceStars.map(workspacePinKey),
    ...current.starredOutputs.map(appPinKey),
  ]
  const seen = new Set(current.starOrder)
  return [...current.starOrder, ...saved.filter((entry) => !seen.has(entry))]
}

/**
 * Stars a workspace or output (`key`, from `prefs/pinKeys.ts`) as a shortcut at `at` (or at the end
 * of the currently shown shortcuts `currentOrder` when omitted), or unstars it and drops it from
 * `starOrder`. Starring clears any prior auto-shortcut dismissal; unstarring with `dismiss: true`
 * (when removing from the Start Page) also dismisses it so it does not bounce back as a suggestion.
 */
export const setShortcutStarred = (
  preferences: UserPreferences,
  key: string,
  starred: boolean,
  currentOrder?: readonly string[],
  at?: number,
  options?: { dismiss?: boolean },
) => {
  const workspaceId = workspaceOfPinKey(key)
  const appRef = appOfPinKey(key)
  if (workspaceId === undefined && appRef === undefined) return

  preferences.change((current) => {
    const base = (currentOrder ?? effectiveStarOrder(current)).filter((other) => other !== key)
    const placed = at === undefined ? [...base, key] : [...base.slice(0, at), key, ...base.slice(at)]
    const nextOrder = starred
      ? withStarOrder(current.starOrder.filter((other) => other !== key), placed)
      : current.starOrder.filter((other) => other !== key)
    const dismissedAutoShortcuts = starred
      ? withoutDismissed(current.dismissedAutoShortcuts, key)
      : options?.dismiss
        ? withDismissed(current.dismissedAutoShortcuts, key)
        : current.dismissedAutoShortcuts

    if (workspaceId !== undefined) {
      return {
        workspaceStars: withStar(current.workspaceStars, workspaceId, starred).slice(0, MAX_WORKSPACE_STARS),
        starOrder: nextOrder.slice(0, MAX_STAR_ORDER),
        dismissedAutoShortcuts,
      }
    }

    const appKey = `${appRef!.workspaceId}/${appRef!.workpieceId}`
    const currentAppKeys = current.starredOutputs.map(({ workspaceId: ws, workpieceId }) => `${ws}/${workpieceId}`)
    const nextAppKeys = withStar(currentAppKeys, appKey, starred).slice(0, MAX_STARRED_OUTPUTS)
    return {
      starredOutputs: nextAppKeys.map((entry) => {
        const slash = entry.lastIndexOf('/')
        return { workspaceId: entry.slice(0, slash), workpieceId: Number(entry.slice(slash + 1)) }
      }),
      starOrder: nextOrder.slice(0, MAX_STAR_ORDER),
      dismissedAutoShortcuts,
    }
  })
}

/** Removes `key` from `starOrder` if present (used when unstarring from Workspaces or Library). */
export const leaveStarOrder = (preferences: UserPreferences, key: string) => {
  if (!preferences.getSnapshot().starOrder.includes(key)) return
  preferences.change((current) => ({ starOrder: current.starOrder.filter((other) => other !== key) }))
}

const starKeysAndOrder = (
  preferences: UserPreferences,
  keysToStar: Iterable<string>,
  order: string[],
) => {
  preferences.change((current) => {
    let workspaceStars = current.workspaceStars
    let appKeys = current.starredOutputs.map(({ workspaceId, workpieceId }) => `${workspaceId}/${workpieceId}`)
    let dismissedAutoShortcuts = current.dismissedAutoShortcuts

    for (const key of keysToStar) {
      dismissedAutoShortcuts = withoutDismissed(dismissedAutoShortcuts, key)
      const workspaceId = workspaceOfPinKey(key)
      if (workspaceId !== undefined) {
        workspaceStars = withStar(workspaceStars, workspaceId, true).slice(0, MAX_WORKSPACE_STARS)
        continue
      }
      const appRef = appOfPinKey(key)
      if (appRef !== undefined) {
        appKeys = withStar(appKeys, `${appRef.workspaceId}/${appRef.workpieceId}`, true).slice(0, MAX_STARRED_OUTPUTS)
      }
    }

    return {
      workspaceStars,
      starredOutputs: appKeys.map((entry) => {
        const slash = entry.lastIndexOf('/')
        return { workspaceId: entry.slice(0, slash), workpieceId: Number(entry.slice(slash + 1)) }
      }),
      starOrder: withStarOrder(current.starOrder, order).slice(0, MAX_STAR_ORDER),
      dismissedAutoShortcuts,
    }
  })
}

/**
 * Adds `key` as a starred shortcut in the hybrid Start Page grid: at the end of `customKeys` when
 * `at` is omitted (from the `+` picker), or at slot `at` in `hybridKeys` (from a pointer drop).
 * When dropped past one or more auto-suggested tiles, every suggestion ahead of `at` is promoted
 * into a starred shortcut too so `key` lands in the exact slot the drag preview showed.
 */
export const addHybridShortcut = (
  preferences: UserPreferences,
  hybridKeys: readonly string[],
  customKeys: readonly string[],
  key: string,
  at?: number,
) => {
  if (at === undefined) {
    setShortcutStarred(preferences, key, true, customKeys)
    return
  }
  if (workspaceOfPinKey(key) === undefined && appOfPinKey(key) === undefined) return

  const clamped = Math.max(0, Math.min(at, hybridKeys.length))
  const customSet = new Set(customKeys)
  const promoted = hybridKeys.slice(0, clamped).filter((other) => other !== key && !customSet.has(other))
  if (promoted.length === 0) {
    setShortcutStarred(preferences, key, true, customKeys, clamped)
    return
  }

  const placed = [...hybridKeys.slice(0, clamped).filter((other) => other !== key), key]
  const remainingCustom = customKeys.filter((other) => other !== key && !placed.includes(other))
  starKeysAndOrder(preferences, [...promoted, key], [...placed, ...remainingCustom])
}

/**
 * Reorders the hybrid Start Page shortcuts to match `nextKeys`. When a tile moves past or into the
 * suggestion range, every suggestion up through the furthest custom shortcut or `movedKey`'s new
 * slot is promoted into a starred shortcut so the tile stays in the exact slot the user picked.
 */
export const reorderHybridShortcuts = (
  preferences: UserPreferences,
  previousKeys: readonly string[],
  customKeys: readonly string[],
  nextKeys: readonly string[],
  movedKey?: string,
) => {
  if (nextKeys.length === previousKeys.length && nextKeys.every((key, index) => key === previousKeys[index])) return

  const customSet = new Set(customKeys)
  const previousIndex = new Map(previousKeys.map((key, index) => [key, index]))
  let lastCustomIndex = -1
  nextKeys.forEach((key, index) => {
    if (customSet.has(key)) lastCustomIndex = index
  })

  let movedIndex = movedKey !== undefined ? nextKeys.indexOf(movedKey) : -1
  if (movedIndex === -1 && movedKey === undefined) {
    nextKeys.forEach((key, index) => {
      if (customSet.has(key)) return
      const prev = previousIndex.get(key)
      if (prev !== undefined && index !== prev) movedIndex = Math.max(movedIndex, index)
    })
  }

  const cutoff = Math.max(lastCustomIndex, movedIndex)
  const promoted = new Set<string>()
  nextKeys.forEach((key, index) => {
    if (!customSet.has(key) && index <= cutoff) promoted.add(key)
  })

  const nextCustomOrder = nextKeys.filter((key) => customSet.has(key) || promoted.has(key))
  if (promoted.size === 0) {
    keepStarOrder(preferences, nextCustomOrder)
    return
  }

  starKeysAndOrder(preferences, promoted, nextCustomOrder)
}

export { appPinKey, workspacePinKey }
