import { withStar, withStarOrder } from '@/library/libraryStars'
import { workspacePinKey } from '@/prefs/pinKeys'
import { MAX_WORKSPACE_STARS } from '@/prefs/preferenceFields'
import type { UserPreferences } from '@/prefs/UserPreferences'

/**
 * Those of `listed` that are in `order` (ids, as the preferences' `workspaceStars` or `pinOrder`
 * keep them), in its order, after those it does not have, in the order they were given: those were
 * starred or pinned since, so they come first, as the latest does. Ids the order has that are not
 * listed are passed over.
 */
export const orderStarred = <T extends { id: string }>(listed: T[], order: readonly string[]): T[] => {
  const place = new Map(order.map((id, index) => [id, index]))
  const unplaced = listed.filter(({ id }) => !place.has(id))
  const placed = listed.filter(({ id }) => place.has(id)).toSorted((a, b) => place.get(a.id)! - place.get(b.id)!)
  return [...unplaced, ...placed]
}

const keepStars = (preferences: UserPreferences, stars: (current: string[]) => string[]) =>
  preferences.change((current) => ({ workspaceStars: stars(current.workspaceStars).slice(0, MAX_WORKSPACE_STARS) }))

/** Stars a workspace, or unstars it, dropping any stale slot it held in `starOrder`. */
export const setWorkspaceStarred = (preferences: UserPreferences, id: string, starred: boolean) => {
  const key = workspacePinKey(id)
  preferences.change((current) => ({
    workspaceStars: withStar(current.workspaceStars, id, starred).slice(0, MAX_WORKSPACE_STARS),
    ...(current.starOrder.includes(key) && { starOrder: current.starOrder.filter((other) => other !== key) }),
  }))
}

/** Puts the starred workspaces listed (`order`, their ids) in that order, any others after them. */
export const keepStarredOrder = (preferences: UserPreferences, order: string[]) =>
  keepStars(preferences, (stars) => withStarOrder(stars, order))
