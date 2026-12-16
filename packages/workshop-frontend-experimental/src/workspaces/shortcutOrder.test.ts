import type { FrequentVisit, UserPreferencesSubscriber } from '@gadgets/workshop-shared/api'
import { describe, expect, it } from 'vitest'
import { UserPreferences } from '@/prefs/UserPreferences'
import {
  appPinKey, dismissAutoShortcut, fillHybridShortcuts, keepStarOrder, leaveStarOrder,
  orderShortcuts, reorderHybridShortcuts, setShortcutStarred, workspacePinKey,
} from './shortcutOrder'

const started = () => {
  const store = new UserPreferences()
  const listeners: UserPreferencesSubscriber[] = []
  store.start({
    subscribe: (given) => {
      listeners.push(given as unknown as UserPreferencesSubscriber)
      return Promise.resolve({ [Symbol.dispose]: () => {} })
    },
    update: async () => {},
  })
  return { store, server: () => listeners.at(-1)! }
}

describe('orderShortcuts', () => {
  it('places ordered shortcuts first in order and appends newly starred ones at the end', () => {
    const items = [
      { key: 'workspace:a' },
      { key: 'workspace:b' },
      { key: 'app:w/1' },
      { key: 'workspace:c' },
    ]
    const ordered = orderShortcuts(items, ['app:w/1', 'workspace:gone', 'workspace:a'])
    expect(ordered.map(({ key }) => key)).toEqual(['app:w/1', 'workspace:a', 'workspace:b', 'workspace:c'])
  })

  it('preserves given order when starOrder is empty', () => {
    const items = [{ key: 'workspace:a' }, { key: 'app:w/1' }]
    expect(orderShortcuts(items, []).map(({ key }) => key)).toEqual(['workspace:a', 'app:w/1'])
  })
})

describe('shortcutOrder preferences', () => {
  it('stars a workspace at the end of current shortcuts and unstars it cleanly', async () => {
    const { store, server } = started()
    await server().updated({})
    setShortcutStarred(store, workspacePinKey('a'), true, [])
    setShortcutStarred(store, appPinKey({ workspaceId: 'w', workpieceId: 2 }), true, ['workspace:a'])
    expect(store.getSnapshot().workspaceStars).toEqual(['a'])
    expect(store.getSnapshot().starredOutputs).toEqual([{ workspaceId: 'w', workpieceId: 2 }])
    expect(store.getSnapshot().starOrder).toEqual(['workspace:a', 'app:w/2'])

    setShortcutStarred(store, workspacePinKey('a'), false)
    expect(store.getSnapshot().workspaceStars).toEqual([])
    expect(store.getSnapshot().starOrder).toEqual(['app:w/2'])
  })

  it('keeps unlisted keys after reordered shortcuts', async () => {
    const { store, server } = started()
    await server().updated({})
    keepStarOrder(store, ['workspace:a', 'workspace:gone', 'app:w/1'])
    keepStarOrder(store, ['app:w/1', 'workspace:a'])
    expect(store.getSnapshot().starOrder).toEqual(['app:w/1', 'workspace:a', 'workspace:gone'])
  })

  it('inserts a newly starred shortcut at an explicit drop index', async () => {
    const { store, server } = started()
    await server().updated({})
    setShortcutStarred(store, workspacePinKey('a'), true, [])
    setShortcutStarred(store, workspacePinKey('b'), true, ['workspace:a'])
    setShortcutStarred(store, appPinKey({ workspaceId: 'w', workpieceId: 3 }), true, ['workspace:a', 'workspace:b'], 1)
    expect(store.getSnapshot().starOrder).toEqual(['workspace:a', 'app:w/3', 'workspace:b'])
  })

  it('removes a key via leaveStarOrder', async () => {
    const { store, server } = started()
    await server().updated({})
    keepStarOrder(store, ['workspace:a', 'app:w/1'])
    leaveStarOrder(store, 'workspace:a')
    expect(store.getSnapshot().starOrder).toEqual(['app:w/1'])
  })

  it('dismisses auto-suggestions and clears dismissal when explicitly starred again', async () => {
    const { store, server } = started()
    await server().updated({})
    dismissAutoShortcut(store, workspacePinKey('a'))
    expect(store.getSnapshot().dismissedAutoShortcuts).toEqual(['workspace:a'])

    // Starring clears the dismissal.
    setShortcutStarred(store, workspacePinKey('a'), true, [])
    expect(store.getSnapshot().dismissedAutoShortcuts).toEqual([])

    // Removing from the Start Page (dismiss: true) unstars and records dismissal so it does not bounce back.
    setShortcutStarred(store, workspacePinKey('a'), false, undefined, undefined, { dismiss: true })
    expect(store.getSnapshot().workspaceStars).toEqual([])
    expect(store.getSnapshot().dismissedAutoShortcuts).toEqual(['workspace:a'])
  })

  it('promotes a suggested tile when reordered ahead of custom shortcuts or earlier in the grid', async () => {
    const { store, server } = started()
    await server().updated({})
    setShortcutStarred(store, workspacePinKey('c1'), true, [])

    // Reordering custom-only leaves suggestions untouched.
    reorderHybridShortcuts(store, ['workspace:c1', 'workspace:s1', 'app:w/2'], ['workspace:c1'], ['workspace:c1', 'workspace:s1', 'app:w/2'])
    expect(store.getSnapshot().workspaceStars).toEqual(['c1'])
    expect(store.getSnapshot().starredOutputs).toEqual([])

    // Dragging suggested app:w/2 to slot 0 promotes it and preserves exact visual order.
    reorderHybridShortcuts(store, ['workspace:c1', 'workspace:s1', 'app:w/2'], ['workspace:c1'], ['app:w/2', 'workspace:c1', 'workspace:s1'])
    expect(store.getSnapshot().starredOutputs).toEqual([{ workspaceId: 'w', workpieceId: 2 }])
    expect(store.getSnapshot().starOrder).toEqual(['app:w/2', 'workspace:c1'])
  })
})

describe('fillHybridShortcuts', () => {
  const candidates = [
    { key: 'workspace:a', lastActive: 100 },
    { key: 'workspace:b', lastActive: 500 },
    { key: 'app:w/1', lastActive: 300 },
    { key: 'workspace:c', lastActive: 400 },
    { key: 'workspace:d', lastActive: 200 },
  ]

  it('puts starred shortcuts first, then fills remaining slots by visit frecency with lastActive fallback', () => {
    const visits: FrequentVisit[] = [
      { kind: 'workspace', workspaceId: 'a', score: 4.5, lastVisited: new Date(1000) },
      { kind: 'output', workspaceId: 'w', workpieceId: 1, score: 2.0, lastVisited: new Date(900) },
    ]
    const result = fillHybridShortcuts({
      starred: [{ key: 'workspace:c' }],
      candidates,
      frequentVisits: visits,
      dismissed: ['workspace:b'],
      targetSlots: 4,
    })
    expect(result.map(({ key, suggested }) => ({ key, suggested }))).toEqual([
      { key: 'workspace:c', suggested: false },
      { key: 'workspace:a', suggested: true },
      { key: 'app:w/1', suggested: true },
      { key: 'workspace:d', suggested: true },
    ])
  })

  it('stops auto-populating once custom stars reach targetSlots', () => {
    const result = fillHybridShortcuts({
      starred: [
        { key: 'workspace:a' },
        { key: 'workspace:b' },
        { key: 'workspace:c' },
        { key: 'workspace:d' },
      ],
      candidates,
      frequentVisits: [],
      dismissed: [],
      targetSlots: 4,
    })
    expect(result.every(({ suggested }) => !suggested)).toBe(true)
    expect(result).toHaveLength(4)
  })
})
