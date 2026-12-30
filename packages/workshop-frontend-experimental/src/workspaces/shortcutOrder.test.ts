import type { FrequentVisit, UserPreferencesSubscriber } from '@gadgets/workshop-shared/api'
import { describe, expect, it } from 'vitest'
import { UserPreferences } from '@/prefs/UserPreferences'
import {
  addHybridShortcut, appPinKey, dismissAutoShortcut, fillHybridShortcuts, keepStarOrder, leaveStarOrder,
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

  it('appends directory additions after legacy workspace and output stars when starOrder is empty', async () => {
    const { store, server } = started()
    await server().updated({
      workspaceStars: JSON.stringify(['b', 'a']),
      starredOutputs: JSON.stringify([{ workspaceId: 'b', workpieceId: 1 }]),
    })
    setShortcutStarred(store, workspacePinKey('c'), true)
    expect(store.getSnapshot().starOrder).toEqual(['workspace:b', 'workspace:a', 'app:b/1', 'workspace:c'])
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

  it('promotes enough suggestions to keep the moved tile in the exact slot the user picked', async () => {
    const { store, server } = started()
    await server().updated({})
    setShortcutStarred(store, workspacePinKey('c'), true, [])

    const candidates = [
      { key: 'workspace:c', lastActive: 500 },
      { key: 'workspace:a', lastActive: 400 },
      { key: 'workspace:b', lastActive: 300 },
      { key: 'workspace:d', lastActive: 200 },
    ]
    const renderKeys = () => {
      const { workspaceStars, starOrder, dismissedAutoShortcuts } = store.getSnapshot()
      const starred = orderShortcuts(
        workspaceStars.map((id) => ({ key: workspacePinKey(id) })),
        starOrder,
      )
      return fillHybridShortcuts({ starred, candidates, frequentVisits: [], dismissed: dismissedAutoShortcuts })
    }

    // No-op drop leaves suggestions untouched.
    reorderHybridShortcuts(
      store,
      ['workspace:c', 'workspace:a', 'workspace:b', 'workspace:d'],
      ['workspace:c'],
      ['workspace:c', 'workspace:a', 'workspace:b', 'workspace:d'],
      'workspace:d',
    )
    expect(store.getSnapshot().workspaceStars).toEqual(['c'])

    // Moving D between A and B promotes A and D so D stays at slot 2 ([C, A, D, B]).
    reorderHybridShortcuts(
      store,
      ['workspace:c', 'workspace:a', 'workspace:b', 'workspace:d'],
      ['workspace:c'],
      ['workspace:c', 'workspace:a', 'workspace:d', 'workspace:b'],
      'workspace:d',
    )
    expect(renderKeys().map(({ key, suggested }) => ({ key, suggested }))).toEqual([
      { key: 'workspace:c', suggested: false },
      { key: 'workspace:a', suggested: false },
      { key: 'workspace:d', suggested: false },
      { key: 'workspace:b', suggested: true },
    ])

    // Fresh store: moving suggestion A one slot right ([C, B, A, D]) promotes B and A so A stays promoted at slot 2.
    const second = started()
    await second.server().updated({})
    setShortcutStarred(second.store, workspacePinKey('c'), true, [])
    reorderHybridShortcuts(
      second.store,
      ['workspace:c', 'workspace:a', 'workspace:b', 'workspace:d'],
      ['workspace:c'],
      ['workspace:c', 'workspace:b', 'workspace:a', 'workspace:d'],
      'workspace:a',
    )
    expect(second.store.getSnapshot().starOrder).toEqual(['workspace:c', 'workspace:b', 'workspace:a'])
    expect(second.store.getSnapshot().workspaceStars).toEqual(['a', 'b', 'c'])

    // Reordering custom tiles only leaves trailing suggestions unpromoted.
    const third = started()
    await third.server().updated({})
    setShortcutStarred(third.store, workspacePinKey('c1'), true, [])
    setShortcutStarred(third.store, workspacePinKey('c2'), true, ['workspace:c1'])
    reorderHybridShortcuts(
      third.store,
      ['workspace:c1', 'workspace:c2', 'workspace:a', 'workspace:b'],
      ['workspace:c1', 'workspace:c2'],
      ['workspace:c2', 'workspace:c1', 'workspace:a', 'workspace:b'],
      'workspace:c2',
    )
    expect(third.store.getSnapshot().workspaceStars).toEqual(['c2', 'c1'])
    expect(third.store.getSnapshot().starOrder).toEqual(['workspace:c2', 'workspace:c1'])
  })

  it('appends picker additions after absent saved shortcuts in starOrder', async () => {
    const { store, server } = started()
    await server().updated({
      workspaceStars: JSON.stringify(['a', 'b']),
      starredOutputs: JSON.stringify([{ workspaceId: 'x', workpieceId: 9 }]),
      starOrder: JSON.stringify(['workspace:a', 'app:x/9', 'workspace:b']),
    })
    // Output x/9 is not currently in the outputs feed, so customKeys only lists [a, b].
    addHybridShortcut(store, ['workspace:a', 'workspace:b'], ['workspace:a', 'workspace:b'], workspacePinKey('c'))
    expect(store.getSnapshot().starOrder).toEqual(['workspace:a', 'app:x/9', 'workspace:b', 'workspace:c'])
  })

  it('lands an incoming shortcut at the exact hybrid slot dropped on, promoting preceding suggestions', async () => {
    const candidates = [
      { key: 'workspace:c', lastActive: 500 },
      { key: 'workspace:a', lastActive: 400 },
      { key: 'workspace:b', lastActive: 300 },
      { key: 'workspace:d', lastActive: 200 },
      { key: 'workspace:x', lastActive: 100 },
    ]
    const setup = async () => {
      const env = started()
      await env.server().updated({})
      setShortcutStarred(env.store, workspacePinKey('c'), true, [])
      const render = () => {
        const { workspaceStars, starOrder, dismissedAutoShortcuts } = env.store.getSnapshot()
        const starred = orderShortcuts(
          workspaceStars.map((id) => ({ key: workspacePinKey(id) })),
          starOrder,
        )
        return fillHybridShortcuts({ starred, candidates, frequentVisits: [], dismissed: dismissedAutoShortcuts })
      }
      return { store: env.store, render }
    }

    // Drop X onto slot 3 of [C, A*, B*, D*] -> [C, A, B, X] (D* steps aside; A and B promote).
    const dropAt3 = await setup()
    addHybridShortcut(dropAt3.store, ['workspace:c', 'workspace:a', 'workspace:b', 'workspace:d'], ['workspace:c'], 'workspace:x', 3)
    expect(dropAt3.render().map(({ key, suggested }) => ({ key, suggested }))).toEqual([
      { key: 'workspace:c', suggested: false },
      { key: 'workspace:a', suggested: false },
      { key: 'workspace:b', suggested: false },
      { key: 'workspace:x', suggested: false },
    ])

    // Drop X onto slot 2 of [C, A*, B*, D*] -> [C, A, X, B*] (A promotes, B* stays suggested, D* steps aside).
    const dropAt2 = await setup()
    addHybridShortcut(dropAt2.store, ['workspace:c', 'workspace:a', 'workspace:b', 'workspace:d'], ['workspace:c'], 'workspace:x', 2)
    expect(dropAt2.render().map(({ key, suggested }) => ({ key, suggested }))).toEqual([
      { key: 'workspace:c', suggested: false },
      { key: 'workspace:a', suggested: false },
      { key: 'workspace:x', suggested: false },
      { key: 'workspace:b', suggested: true },
    ])

    // Drop X onto slot 1 (right after C) -> [C, X, A*, B*] (no suggestions promoted).
    const dropAt1 = await setup()
    addHybridShortcut(dropAt1.store, ['workspace:c', 'workspace:a', 'workspace:b', 'workspace:d'], ['workspace:c'], 'workspace:x', 1)
    expect(dropAt1.render().map(({ key, suggested }) => ({ key, suggested }))).toEqual([
      { key: 'workspace:c', suggested: false },
      { key: 'workspace:x', suggested: false },
      { key: 'workspace:a', suggested: true },
      { key: 'workspace:b', suggested: true },
    ])

    // Adding via `+` (at omitted) appends after custom shortcuts without promoting suggestions.
    const picker = await setup()
    addHybridShortcut(picker.store, ['workspace:c', 'workspace:a', 'workspace:b', 'workspace:d'], ['workspace:c'], 'workspace:x')
    expect(picker.render().map(({ key, suggested }) => ({ key, suggested }))).toEqual([
      { key: 'workspace:c', suggested: false },
      { key: 'workspace:x', suggested: false },
      { key: 'workspace:a', suggested: true },
      { key: 'workspace:b', suggested: true },
    ])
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

  it('mixes workspaces and outputs purely by visit frecency and recency when no custom shortcuts are added', () => {
    const visits: FrequentVisit[] = [
      { kind: 'output', workspaceId: 'w', workpieceId: 1, score: 6.0, lastVisited: new Date(2000) },
      { kind: 'workspace', workspaceId: 'a', score: 3.0, lastVisited: new Date(1500) },
    ]
    const mixedCandidates = [
      { key: 'workspace:a', lastActive: 100 },
      { key: 'workspace:b', lastActive: 400 },
      { key: 'workspace:c', lastActive: 200 },
      { key: 'app:w/1', lastActive: 150 },
      { key: 'app:w/2', lastActive: 500 },
    ]
    const result = fillHybridShortcuts({
      starred: [] as Array<{ key: string }>,
      candidates: mixedCandidates,
      frequentVisits: visits,
      dismissed: [],
      targetSlots: 4,
    })
    expect(result.map(({ key }) => key)).toEqual(['app:w/1', 'workspace:a', 'app:w/2', 'workspace:b'])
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
