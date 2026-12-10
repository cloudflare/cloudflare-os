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

  it('reclaims slots for apps missing from a complete feed, without dropping pins while catching up', async () => {
    const { store, server } = started()
    await server().updated({})
    for (let index = 0; index < MAX_PINNED_APPS; index++) setAppPinned(store, { ...board, workpieceId: index }, true)
    const fresh = { ...board, workpieceId: 99, title: 'Fresh' }
    // While the feed is still catching up (`listed` omitted), nothing is pruned and the cap holds.
    expect(setAppPinned(store, fresh, true)).toBe(false)
    expect(store.getSnapshot().pinnedApps).toHaveLength(MAX_PINNED_APPS)

    // Once the complete feed shows only item 0 surviving, the 19 deleted slots are reclaimed.
    expect(setAppPinned(store, fresh, true, [{ workspaceId: 'w', workpieceId: 0 }, { workspaceId: 'w', workpieceId: 99 }])).toBe(true)
    expect(store.getSnapshot().pinnedApps.map(({ workpieceId }) => workpieceId)).toEqual([0, 99])
  })
})
