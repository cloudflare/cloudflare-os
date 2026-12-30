// Where the new design keeps a draft on this device as it is written: its `prefs/keptDrafts.ts`,
// which must say the same.
const NEXT_UI_DRAFT_PREFIX = 'workshop-app:draft:'

/**
 * Forgets the unsent messages the new design keeps on this device between visits. The two UIs
 * are one app at one origin and share a sign-in, so signing out here is signing out of both: a
 * draft written there must not stay on a shared computer for whoever is next.
 */
export const forgetNextUiDrafts = () => {
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(NEXT_UI_DRAFT_PREFIX)) localStorage.removeItem(key)
    }
  } catch {
    // No storage to forget anything from.
  }
}
