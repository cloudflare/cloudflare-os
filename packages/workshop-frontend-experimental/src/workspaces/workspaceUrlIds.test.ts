import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const WORKSPACE = 'a'.repeat(64)
const URL_ID = '0123456789abcdefABCDEF'

let store: Map<string, string>

beforeEach(() => {
  store = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  })
  vi.resetModules()
})

afterEach(() => vi.unstubAllGlobals())

// The module as a page that has just loaded has it: all it knows is what the browser kept.
const loaded = () => import('./workspaceUrlIds')

describe('workspace url ids', () => {
  it('reads a workspace’s url id as its id, and writes its id as its url id, once told which it is', async () => {
    const { rememberWorkspaceUrlId, workspaceAddressOf, workspaceIdOf } = await loaded()
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    expect(workspaceIdOf(URL_ID)).toBe(WORKSPACE)
    expect(workspaceAddressOf(WORKSPACE)).toBe(URL_ID)
    // Its id is still its id.
    expect(workspaceIdOf(WORKSPACE)).toBe(WORKSPACE)
  })

  it('knows nothing of a url id it was never told, and names a workspace by its id until it is', async () => {
    const { rememberWorkspaceUrlId, workspaceAddressOf, workspaceIdOf } = await loaded()
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    expect(workspaceIdOf('f'.repeat(22))).toBeUndefined()
    expect(workspaceAddressOf('b'.repeat(64))).toBe('b'.repeat(64))
    // What is no url id names no workspace by one.
    rememberWorkspaceUrlId('b'.repeat(64), 'not-a-url-id')
    expect(workspaceAddressOf('b'.repeat(64))).toBe('b'.repeat(64))
  })

  it('still knows on the next visit', async () => {
    const before = await loaded()
    before.rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    vi.resetModules()
    const after = await loaded()
    expect(after).not.toBe(before)
    expect(after.workspaceIdOf(URL_ID)).toBe(WORKSPACE)
    expect(after.workspaceAddressOf(WORKSPACE)).toBe(URL_ID)
  })

  it('says when one is learned, and not when told what it knows', async () => {
    const { rememberWorkspaceUrlId, subscribeToWorkspaceUrlIds } = await loaded()
    const learned = vi.fn<() => void>()
    const stop = subscribeToWorkspaceUrlIds(learned)
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    expect(learned).toHaveBeenCalledOnce()
    stop()
    rememberWorkspaceUrlId('b'.repeat(64), 'f'.repeat(22))
    expect(learned).toHaveBeenCalledOnce()
  })

  it('forgets everything on signing out, from a page that stays up as well as from storage', async () => {
    const { forgetWorkspaceUrlIds, rememberWorkspaceUrlId, subscribeToWorkspaceUrlIds, workspaceAddressOf, workspaceIdOf } = await loaded()
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    const told = vi.fn<() => void>()
    subscribeToWorkspaceUrlIds(told)
    forgetWorkspaceUrlIds()
    expect(workspaceIdOf(URL_ID)).toBeUndefined()
    expect(workspaceAddressOf(WORKSPACE)).toBe(WORKSPACE)
    expect(told).toHaveBeenCalledOnce()
    vi.resetModules()
    expect((await loaded()).workspaceIdOf(URL_ID)).toBeUndefined()
  })
})
