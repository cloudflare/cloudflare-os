import { describe, expect, it, vi } from 'vitest'
import type { UserPreferencesSubscriber } from '@gadgets/workshop-shared/api'
import { MAX_PINNED_APPS } from '@/prefs/preferenceFields'
import { UserPreferences, type PreferencesBackend } from '@/prefs/UserPreferences'
import { setAppPinned } from './pinnedApps'

/** The store, subscribed, with the listener it gave the server; every change lands. */
const started = () => {
  const listeners: UserPreferencesSubscriber[] = []
  const subscribe = vi.fn<PreferencesBackend['subscribe']>((given) => {
    listeners.push(given as unknown as UserPreferencesSubscriber)
    return Promise.resolve({ [Symbol.dispose]: () => {} })
  })
  const store = new UserPreferences()
  store.start({ subscribe, update: async () => {} })
  return { store, server: () => listeners.at(-1)! }
}

const board = { workspaceId: 'w', workpieceId: 1, title: 'Board', icon: 'kanban' as const }

describe('setAppPinned', () => {
  it('pins an app once, with its title and icon, and unpins it', async () => {
    const { store, server } = started()
    await server().updated({})
    setAppPinned(store, board, true)
    setAppPinned(store, { ...board, title: 'Renamed' }, true)
    expect(store.getSnapshot().pinnedApps).toEqual([board])
    setAppPinned(store, board, false)
    expect(store.getSnapshot().pinnedApps).toEqual([])
  })

  it('pins no more than the bound', async () => {
    const { store, server } = started()
    await server().updated({})
    for (let index = 0; index <= MAX_PINNED_APPS; index++) setAppPinned(store, { ...board, workpieceId: index }, true)
    expect(store.getSnapshot().pinnedApps).toHaveLength(MAX_PINNED_APPS)
  })

  it('keeps unlisted newly pinned apps under the cap, and reclaims missing slots only at the cap', async () => {
    const { store, server } = started()
    await server().updated({})
    // Pinning an app whose async library listing has not arrived yet must not be dropped when pinning another under the cap.
    const newlyKept = { ...board, workpieceId: 77, title: 'New' }
    const other = { ...board, workpieceId: 88, title: 'Other' }
    expect(setAppPinned(store, newlyKept, true, [{ workspaceId: 'w', workpieceId: 88 }])).toBe(true)
    expect(setAppPinned(store, other, true, [{ workspaceId: 'w', workpieceId: 88 }])).toBe(true)
    expect(store.getSnapshot().pinnedApps.map(({ workpieceId }) => workpieceId)).toEqual([77, 88])

    // Fill to the cap.
    for (let index = 0; index < MAX_PINNED_APPS; index++) setAppPinned(store, { ...board, workpieceId: index }, true)
    const fresh = { ...board, workpieceId: 99, title: 'Fresh' }
    // While the feed is still catching up (`listed` omitted), nothing is pruned and the cap holds.
    expect(setAppPinned(store, fresh, true)).toBe(false)
    expect(store.getSnapshot().pinnedApps).toHaveLength(MAX_PINNED_APPS)

    // Once at the cap with a complete feed showing only item 0 surviving, missing slots are reclaimed.
    expect(setAppPinned(store, fresh, true, [{ workspaceId: 'w', workpieceId: 0 }, { workspaceId: 'w', workpieceId: 99 }])).toBe(true)
    expect(store.getSnapshot().pinnedApps.map(({ workpieceId }) => workpieceId)).toEqual([0, 99])
  })

  it('strips generated custom SVG paths and the custom sentinel when saving a pin to preferences', async () => {
    const { store, server } = started()
    await server().updated({})
    setAppPinned(store, {
      ...board,
      look: { icon: 'custom', color: 'teal', custom: { paths: ['M4 4H20V20H4Z'] } },
    }, true)
    expect(store.getSnapshot().pinnedApps).toEqual([{ ...board, look: { color: 'teal' } }])
  })
})
