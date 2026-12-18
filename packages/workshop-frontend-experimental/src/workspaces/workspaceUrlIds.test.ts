import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const WORKSPACE = 'a'.repeat(64)
const URL_ID = '0123456789abcdefABCDEF'

let store: Map<string, string>
let storageListeners: ((event: Pick<StorageEvent, 'key' | 'newValue'>) => void)[]

// What another tab's change to the browser's storage tells this one.
const fromAnotherTab = (key: string, newValue: string | null) => {
  if (newValue === null) store.delete(key)
  else store.set(key, newValue)
  for (const listener of storageListeners) listener({ key, newValue })
}

beforeEach(() => {
  store = new Map()
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  })
  storageListeners = []
  vi.stubGlobal('addEventListener', (type: string, listener: (typeof storageListeners)[number]) => {
    if (type === 'storage') storageListeners.push(listener)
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

  it('learns nothing more from the outgoing account while signing out, until someone signs in', async () => {
    const { forgetWorkspaceUrlIds, rememberWorkspaceUrlId, resumeWorkspaceUrlIds, workspaceIdOf } = await loaded()
    forgetWorkspaceUrlIds()
    // As the open workspace's session says it again, still subscribed while the page goes.
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    expect(workspaceIdOf(URL_ID)).toBeUndefined()
    expect(store.has('workshop-app:workspace-url-ids')).toBe(false)
    resumeWorkspaceUrlIds()
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    expect(workspaceIdOf(URL_ID)).toBe(WORKSPACE)
  })

  it('learns nothing more from the outgoing account once another tab signs out, nor brings back what it took out', async () => {
    const { rememberWorkspaceUrlId, resumeWorkspaceUrlIds, workspaceIdOf } = await loaded()
    const [other, otherUrlId] = ['b'.repeat(64), 'ZYXWVUTSRQponmlkjihgfe']
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    fromAnotherTab('workshop-app:workspace-url-ids', null)
    fromAnotherTab('authToken', null)
    expect(workspaceIdOf(URL_ID)).toBeUndefined()
    rememberWorkspaceUrlId(other, otherUrlId)
    expect(store.has('workshop-app:workspace-url-ids')).toBe(false)
    // A session confirmed here again, written out whole: without what the other tab took out.
    resumeWorkspaceUrlIds()
    rememberWorkspaceUrlId(other, otherUrlId)
    expect(JSON.parse(store.get('workshop-app:workspace-url-ids')!)).toEqual({ [otherUrlId]: other })
  })

  it('stops learning when another tab signs out with no url id kept, as its token goes', async () => {
    const { rememberWorkspaceUrlId, workspaceIdOf } = await loaded()
    fromAnotherTab('authToken', null)
    rememberWorkspaceUrlId(WORKSPACE, URL_ID)
    expect(workspaceIdOf(URL_ID)).toBeUndefined()
  })

  it('knows what another tab learned', async () => {
    const { workspaceIdOf } = await loaded()
    expect(workspaceIdOf(URL_ID)).toBeUndefined()
    fromAnotherTab('workshop-app:workspace-url-ids', JSON.stringify({ [URL_ID]: WORKSPACE }))
    expect(workspaceIdOf(URL_ID)).toBe(WORKSPACE)
  })
})
