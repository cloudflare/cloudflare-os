/// <reference lib="es2024.promise" />

import { describe, expect, it, vi } from 'vitest'
import type { BoundHookInfo, WorkspaceHooksSubscriber } from '@gadgets/workshop-shared/api'
import { WorkspaceHooksFeed, type HooksBackend } from './WorkspaceHooksFeed'

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

const hook = (id: number, enabled = true): BoundHookInfo =>
  ({ id, gatekeeperId: 1, gadgetId: 2, description: { title: `Hook ${id}`, description: 'Runs.' }, enabled })

/** A connection and the listener it was given last. */
const connection = (subscribed: () => Promise<Disposable> = () => Promise.resolve({ [Symbol.dispose]: () => {} })) => {
  const listeners: (WorkspaceHooksSubscriber & Disposable)[] = []
  const subscribe = vi.fn<HooksBackend['subscribe']>((given) => {
    listeners.push(given as unknown as WorkspaceHooksSubscriber & Disposable)
    return subscribed()
  })
  return { subscribe, server: () => listeners.at(-1)! }
}

const started = () => {
  const first = connection()
  const store = new WorkspaceHooksFeed()
  store.start(first)
  return { store, ...first }
}

const idsOf = (store: WorkspaceHooksFeed) =>
  Object.fromEntries([...store.getSnapshot().workspaces].map(([workspaceId, hooks]) => [workspaceId, hooks.map(({ id }) => id)]))

describe('WorkspaceHooksFeed', () => {
  it('knows nothing until the account has said, then takes every workspace’s hooks', async () => {
    const { store, server } = started()
    // Before the snapshot, a change has nothing to change.
    await server().hookUpdated('a', 1, hook(1))
    await server().workspaceDropped('a')
    expect(store.getSnapshot()).toMatchObject({ known: false, workspaces: new Map() })

    await server().snapshot([{ workspaceId: 'a', hooks: [hook(1), hook(2)] }, { workspaceId: 'b', hooks: [hook(1)] }])

    expect(store.getSnapshot()).toMatchObject({ known: true })
    expect(idsOf(store)).toEqual({ a: [1, 2], b: [1] })
  })

  it('replaces one hook and binds a new one, leaving the others the objects they were', async () => {
    const { store, server } = started()
    const kept = hook(2)
    await server().snapshot([{ workspaceId: 'a', hooks: [hook(1), kept] }])

    await server().hookUpdated('a', 1, hook(1, false))
    await server().hookUpdated('a', 3, hook(3))
    await server().hookUpdated('b', 1, hook(1))

    const hooks = store.getSnapshot().workspaces.get('a')!
    expect(hooks.map(({ id, enabled }) => [id, enabled])).toEqual([[2, true], [1, false], [3, true]])
    expect(hooks[0]).toBe(kept)
    expect(idsOf(store).b).toEqual([1])
  })

  it('drops a hook unbound, and its workspace with its last', async () => {
    const { store, server } = started()
    await server().snapshot([{ workspaceId: 'a', hooks: [hook(1), hook(2)] }, { workspaceId: 'b', hooks: [hook(1)] }])

    await server().hookUpdated('a', 1, null)
    await server().hookUpdated('b', 1, null)
    await server().hookUpdated('c', 9, null)

    expect(idsOf(store)).toEqual({ a: [2] })
  })

  it('drops every hook of a workspace the account drops', async () => {
    const { store, server } = started()
    await server().snapshot([{ workspaceId: 'a', hooks: [hook(1), hook(2)] }, { workspaceId: 'b', hooks: [hook(1)] }])

    await server().workspaceDropped('a')

    expect(idsOf(store)).toEqual({ b: [1] })
    expect(store.getSnapshot().known).toBe(true)
  })

  it('subscribes again once the account forgets it, keeping what was known meanwhile', async () => {
    const { store, server, subscribe } = started()
    await flush()
    await server().snapshot([{ workspaceId: 'a', hooks: [hook(1)] }])
    server()[Symbol.dispose]()
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(idsOf(store)).toEqual({ a: [1] })
  })

  it('keeps hooks while reconnecting, ignores old callbacks, and disposes even a late lease', async () => {
    const pendingLease = Promise.withResolvers<Disposable>()
    const first = connection(() => pendingLease.promise)
    const nextDispose = vi.fn<() => void>()
    const next = connection(async () => ({ [Symbol.dispose]: nextDispose }))
    const store = new WorkspaceHooksFeed()
    store.start(first)
    await first.server().snapshot([{ workspaceId: 'a', hooks: [hook(1)] }])
    const previous = store.getSnapshot()

    store.stop()
    expect(store.getSnapshot()).toBe(previous)
    store.start(next)
    await first.server().snapshot([])
    await first.server().hookUpdated('a', 1, null)
    await first.server().workspaceDropped('a')
    first.server()[Symbol.dispose]()
    const dispose = vi.fn<() => void>()
    pendingLease.resolve({ [Symbol.dispose]: dispose })
    await next.server().hookUpdated('b', 1, hook(1))
    expect(dispose).toHaveBeenCalledTimes(1)
    expect(first.subscribe).toHaveBeenCalledTimes(1)
    expect(next.subscribe).toHaveBeenCalledTimes(1)
    expect(store.getSnapshot()).toBe(previous)

    await next.server().snapshot([{ workspaceId: 'b', hooks: [hook(2)] }])
    expect(store.getSnapshot()).toMatchObject({ known: true })
    expect(idsOf(store)).toEqual({ b: [2] })
    store.stop()
    await flush()
    expect(nextDispose).toHaveBeenCalledTimes(1)
  })

  it('publishes a retryable failure while nothing is known and clears it once a snapshot arrives', async () => {
    vi.useFakeTimers()
    let fail = true
    const conn = connection(() => (fail ? Promise.reject(new Error('Hooks unavailable')) : Promise.resolve({ [Symbol.dispose]: () => {} })))
    const store = new WorkspaceHooksFeed()
    store.start(conn)
    await flush()

    expect(store.getSnapshot()).toMatchObject({
      known: false,
      failure: { message: 'Hooks unavailable' },
    })

    fail = false
    store.getSnapshot().failure!.retry()
    expect(conn.subscribe).toHaveBeenCalledTimes(2)

    await conn.server().snapshot([{ workspaceId: 'a', hooks: [hook(1)] }])
    expect(store.getSnapshot().known).toBe(true)
    expect(store.getSnapshot().failure).toBeUndefined()
    expect(idsOf(store)).toEqual({ a: [1] })
    store.stop()
    vi.useRealTimers()
  })

  it('keeps failure.retry working even after an automatic backoff retry has started', async () => {
    vi.useFakeTimers()
    let calls = 0
    const pendingSecond = Promise.withResolvers<Disposable>()
    const conn = connection(() => {
      calls++
      if (calls === 1) return Promise.reject(new Error('Hooks unavailable'))
      if (calls === 2) return pendingSecond.promise
      return Promise.resolve({ [Symbol.dispose]: () => {} })
    })
    const store = new WorkspaceHooksFeed()
    store.start(conn)
    await flush()

    const retry = store.getSnapshot().failure!.retry
    // Let the automatic backoff timer fire while attempt #2 stays pending.
    await vi.advanceTimersByTimeAsync(1000)
    expect(conn.subscribe).toHaveBeenCalledTimes(2)

    // Clicking the previously published retry button still starts a fresh attempt.
    retry()
    expect(conn.subscribe).toHaveBeenCalledTimes(3)
    await conn.server().snapshot([{ workspaceId: 'a', hooks: [hook(1)] }])
    expect(store.getSnapshot().known).toBe(true)
    expect(store.getSnapshot().failure).toBeUndefined()
    store.stop()
    vi.useRealTimers()
  })

  it('clears a prior session failure when start() connects to a new backend', async () => {
    const failed = connection(() => Promise.reject(new Error('Offline')))
    const store = new WorkspaceHooksFeed()
    store.start(failed)
    await flush()
    expect(store.getSnapshot().failure?.message).toBe('Offline')

    const pending = Promise.withResolvers<Disposable>()
    const next = connection(() => pending.promise)
    store.start(next)
    expect(store.getSnapshot().failure).toBeUndefined()
    store.stop()
  })
})
