import { describe, expect, it } from 'vitest'
import type { UserPreferencesSubscriber } from '@gadgets/workshop-shared/api'
import { UserPreferences } from '@/prefs/UserPreferences'
import { keepStarredOrder, orderStarred, setWorkspaceStarred } from './starredOrder'

const ids = (workspaces: Array<{ id: string }>) => workspaces.map(({ id }) => id)

describe('orderStarred', () => {
  it('keeps the order they were put in, passing over ids that are not starred', () => {
    expect(ids(orderStarred([{ id: 'a' }, { id: 'b' }, { id: 'c' }], ['c', 'gone', 'a', 'b']))).toEqual(['c', 'a', 'b'])
  })

  it('puts one with no place first, in the order it was given', () => {
    expect(ids(orderStarred([{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }], ['c', 'a']))).toEqual(['b', 'd', 'c', 'a'])
  })

  it('with no order kept yet, keeps the order it was given', () => {
    expect(ids(orderStarred([{ id: 'a' }, { id: 'b' }], []))).toEqual(['a', 'b'])
  })
})

describe('workspace stars', () => {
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

  it('puts the latest starred first, dismisses auto-fill when removed, and clears dismissal when re-added', async () => {
    const { store, server } = started()
    await server().updated({})
    setWorkspaceStarred(store, 'a', true)
    setWorkspaceStarred(store, 'b', true)
    expect(store.getSnapshot().workspaceStars).toEqual(['b', 'a'])
    expect(store.getSnapshot().starOrder).toEqual(['workspace:a', 'workspace:b'])

    setWorkspaceStarred(store, 'b', false)
    expect(store.getSnapshot().workspaceStars).toEqual(['a'])
    expect(store.getSnapshot().starOrder).toEqual(['workspace:a'])
    expect(store.getSnapshot().dismissedAutoShortcuts).toEqual(['workspace:b'])

    setWorkspaceStarred(store, 'b', true)
    expect(store.getSnapshot().dismissedAutoShortcuts).toEqual([])
  })

  it('reorders those listed, keeping one that is not after them', async () => {
    const { store, server } = started()
    await server().updated({ workspaceStars: JSON.stringify(['a', 'gone', 'b']) })
    keepStarredOrder(store, ['b', 'a'])
    expect(store.getSnapshot().workspaceStars).toEqual(['b', 'a', 'gone'])
  })
})
