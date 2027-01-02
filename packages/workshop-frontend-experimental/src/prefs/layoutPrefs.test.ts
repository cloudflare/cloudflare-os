import { afterEach, describe, expect, it, vi } from 'vitest'

const load = async (kept: Record<string, string> = {}) => {
  const store = new Map<string, string>(Object.entries(kept))
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
  })
  vi.resetModules()
  return import('./layoutPrefs')
}

describe('the library sidebar', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('is out until it is put away, then stays away, telling whoever listens', async () => {
    const prefs = await load()
    expect(prefs.libraryOut()).toBe(true)
    const heard = vi.fn<() => void>()
    const stop = prefs.subscribeLayoutPrefs(heard)

    prefs.writeLayoutPrefs({ libraryOpen: false })
    expect(prefs.libraryOut()).toBe(false)
    expect(heard).toHaveBeenCalledOnce()
    stop()
    prefs.writeLayoutPrefs({ libraryOpen: true })
    expect(prefs.libraryOut()).toBe(true)
    expect(heard).toHaveBeenCalledOnce()
  })

  it('is as it was left on the device, alongside what else was kept', async () => {
    const prefs = await load({ 'workshop-app:layout': JSON.stringify({ libraryOpen: false, asideAwayIn: ['w1/2', 7] }) })
    expect(prefs.libraryOut()).toBe(false)
    expect(prefs.readLayoutPrefs().asideAwayIn).toEqual(['w1/2'])
  })

  it('forgets a choice to keep it beside what is shown, which it no longer has', async () => {
    const prefs = await load({ 'workshop-app:layout': JSON.stringify({ libraryOpen: true, libraryWithItem: true }) })
    expect(prefs.readLayoutPrefs()).not.toHaveProperty('libraryWithItem')
  })
})
