import { afterEach, describe, expect, it, vi } from 'vitest'
import type { UserPreferencesSubscriber } from '@gadgets/workshop-shared/api'

vi.mock('@gadgets/ui', () => ({ isNarrowScreen: () => false }))

/** The modules afresh, over a device's storage of their own, and the account's preferences, subscribed. */
const load = async () => {
  const kept = new Map<string, string>()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
  })
  vi.resetModules()
  const { UserPreferences } = await import('@/prefs/UserPreferences')
  const { encodePreferences } = await import('@/prefs/preferenceFields')
  const listeners: UserPreferencesSubscriber[] = []
  const store = new UserPreferences()
  store.start({
    subscribe: (given) => {
      listeners.push(given as unknown as UserPreferencesSubscriber)
      return Promise.resolve({ [Symbol.dispose]: () => {} })
    },
    update: async () => {},
  })
  // As the server first tells it what the account has, after which what changes lands.
  await listeners.at(-1)!.updated(encodePreferences({}))
  return { store, shown: await import('./lastShown'), navigation: await import('./useAsideNavigation') }
}

describe('what is beside a page gone back to', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is what was last shown there, unless the aside was put away there, until something is shown again', async () => {
    const { store, shown, navigation } = await load()
    const chat = { workspaceId: 'w', chatId: 2 }
    shown.rememberShown(store, 'w', 2, '7')
    expect(navigation.asideGoingTo(store, '9', chat)).toBe('7')
    shown.rememberAway('w', 2, true)
    expect(navigation.asideGoingTo(store, '9', chat)).toBeUndefined()
    expect(navigation.asideFor(store, chat)).toBeUndefined()
    shown.rememberAway('w', 2, false)
    expect(navigation.asideFor(store, chat)).toBe('7')
  })

  it('is what is shown now, carried over, where nothing was ever shown there', async () => {
    const { store, navigation } = await load()
    expect(navigation.asideGoingTo(store, '9', { workspaceId: 'w', chatId: 3 })).toBe('9')
    expect(navigation.asideGoingTo(store, undefined, { workspaceId: 'w', chatId: 4 })).toBeUndefined()
  })

  it('keeps each page apart, a chat from its workspace’s own', async () => {
    const { store, shown, navigation } = await load()
    shown.rememberShown(store, 'w', undefined, '5')
    shown.rememberShown(store, 'w', 2, '7')
    shown.rememberAway('w', 2, true)
    expect(navigation.asideFor(store, { workspaceId: 'w' })).toBe('5')
    expect(navigation.asideFor(store, { workspaceId: 'w', chatId: 2 })).toBeUndefined()
  })
})
