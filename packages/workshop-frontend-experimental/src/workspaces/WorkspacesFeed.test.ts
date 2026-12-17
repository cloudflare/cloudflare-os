import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceMetadataWithTimestamps, WorkspacesSubscriber } from '@gadgets/workshop-shared/api'
import { WorkspacesFeed, type ListBackend } from './WorkspacesFeed'

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

const workspace = (id: string, lastActive: number, change: Partial<WorkspaceMetadataWithTimestamps> = {}): WorkspaceMetadataWithTimestamps => ({
  id,
  title: id.toUpperCase(),
  created: new Date(0),
  lastActive: new Date(lastActive),
  ...change,
})

const shown = (list: WorkspacesFeed) => {
  const state = list.getSnapshot()
  return state.status === 'ready' ? state.workspaces : []
}

/** The list, started, and what a test needs to act as the server: the listener it was given last. */
const started = (subscribe = vi.fn<ListBackend['subscribe']>(async () => ({ [Symbol.dispose]: () => {} }))) => {
  const list = new WorkspacesFeed()
  list.start({ subscribe })
  return { list, subscribe, server: () => subscribe.mock.lastCall![0] as unknown as WorkspacesSubscriber & Disposable }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('WorkspacesFeed', () => {
  it('is loading until the account has said, then keeps up one workspace at a time, the latest active first', async () => {
    const { list, server } = started()
    // Before the snapshot, a change has nothing to change.
    await server().updated('a', workspace('a', 1))
    expect(list.getSnapshot()).toEqual({ status: 'loading' })

    await server().snapshot([workspace('a', 1), workspace('b', 2)])
    expect(shown(list).map(({ id }) => id)).toEqual(['b', 'a'])

    await server().updated('a', workspace('a', 3, { title: 'Renamed' }))
    await server().updated('c', workspace('c', 0))
    await server().updated('b', null)
    expect(shown(list).map(({ id, title }) => [id, title])).toEqual([['a', 'Renamed'], ['c', 'C']])
  })

  it('shows a change made here at once, until the account says otherwise', async () => {
    const { list, server } = started()
    await server().snapshot([workspace('a', 1)])

    list.mark('a', { pinned: true, title: 'Renamed' })
    list.mark('unknown', { pinned: true })
    expect(shown(list)).toMatchObject([{ id: 'a', pinned: true, title: 'Renamed' }])

    await server().updated('a', workspace('a', 1, { pinned: false }))
    expect(shown(list)).toMatchObject([{ id: 'a', pinned: false, title: 'A' }])
  })

  it('lays what the open workspace says of itself over its row, whatever the account says of it since', async () => {
    const { list, server } = started()
    await server().snapshot([workspace('a', 1)])
    const listener = vi.fn<() => void>()
    list.subscribe(listener)

    list.live('a', { containsRestrictedData: true, totalCost: 2 })
    await server().updated('a', workspace('a', 2, { title: 'Renamed' }))
    expect(shown(list)).toMatchObject([{ title: 'Renamed', containsRestrictedData: true, totalCost: 2 }])

    // Said again unchanged, it changes nothing.
    listener.mockClear()
    list.live('a', { containsRestrictedData: true, totalCost: 2 })
    expect(listener).not.toHaveBeenCalled()

    const ready = list.getSnapshot()
    expect(ready.status === 'ready' && ready.liveIds?.has('a')).toBe(true)
    list.clearLive('a')
    const cleared = list.getSnapshot()
    expect(cleared.status === 'ready' && cleared.liveIds?.has('a')).toBe(false)
    // Clearing readiness on disconnect/restart keeps the last known restriction flag intact.
    expect(shown(list)).toMatchObject([{ id: 'a', containsRestrictedData: true }])
    // A fresh snapshot with identical fields restores readiness.
    list.live('a', { containsRestrictedData: true, totalCost: 2 })
    const restored = list.getSnapshot()
    expect(restored.status === 'ready' && restored.liveIds?.has('a')).toBe(true)

    // Across a full reconnect (`start`), readiness resets while the known restriction flag stays
    // overlaid even if the account listing arrives before fresh live workspace metadata.
    const nextSubscribe = vi.fn<ListBackend['subscribe']>(async () => ({ [Symbol.dispose]: () => {} }))
    list.start({ subscribe: nextSubscribe })
    const nextServer = nextSubscribe.mock.lastCall![0] as unknown as WorkspacesSubscriber & Disposable
    await nextServer.snapshot([workspace('a', 3)])
    const reconnected = list.getSnapshot()
    expect(reconnected.status === 'ready' && reconnected.liveIds?.has('a')).toBe(false)
    expect(shown(list)).toMatchObject([{ id: 'a', containsRestrictedData: true }])
  })

  it('says why it could not be read until it is, trying again with growing waits', async () => {
    vi.useFakeTimers()
    const subscribe = vi.fn<ListBackend['subscribe']>(async () => {
      throw new Error('offline')
    })
    const { list } = started(subscribe)
    await flush()
    expect(list.getSnapshot()).toEqual({ status: 'failed', message: 'offline' })

    await vi.advanceTimersByTimeAsync(1000)
    expect(subscribe).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(subscribe).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(subscribe).toHaveBeenCalledTimes(3)
  })

  it('subscribes again once the account forgets it, or on a new connection, keeping the list meanwhile', async () => {
    const { list, server, subscribe } = started()
    await flush()
    await server().snapshot([workspace('a', 1)])
    server()[Symbol.dispose]()
    expect(subscribe).toHaveBeenCalledTimes(2)

    list.stop()
    list.start({ subscribe })
    expect(subscribe).toHaveBeenCalledTimes(3)
    expect(shown(list).map(({ id }) => id)).toEqual(['a'])
  })

  it('rebases partial optimistic look patches on authoritative feed updates without losing a concurrent custom icon', async () => {
    const { list, server } = started()
    const custom = { layers: ['M1 1H31V29H1Z', 'M4 8H28V27H4Z'] }
    await server().snapshot([workspace('a', 1, { look: { shape: 'rocket' } })])

    // User changes colour optimistically while the server publishes a generated custom icon.
    const colorOp = list.beginLookChange('a', { color: 'teal' })
    expect(shown(list)[0]?.look).toEqual({ shape: 'rocket', color: 'teal' })

    await server().updated('a', workspace('a', 1, { look: { shape: 'custom', custom } }))
    expect(shown(list)[0]?.look).toEqual({ shape: 'custom', custom, color: 'teal' })

    // If the colour save fails, only the colour rolls back; the generated custom icon stays.
    list.finishLookChange('a', colorOp, false)
    expect(shown(list)[0]?.look).toEqual({ shape: 'custom', custom })
  })

  it('keeps rapid overlapping look patches ordered and lets a later authoritative feed update win', async () => {
    const { list, server } = started()
    await server().snapshot([workspace('a', 1, { look: { shape: 'folder', color: 'red' } })])

    const op1 = list.beginLookChange('a', { color: 'blue' })
    const op2 = list.beginLookChange('a', { color: 'teal' })
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'teal' })

    // First save settles while second is still in flight: display stays teal.
    list.finishLookChange('a', op1, true)
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'teal' })

    // Second save settles: display holds teal.
    list.finishLookChange('a', op2, true)
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'teal' })

    // A later collaborator edit back to blue (coalesced into a single authoritative update)
    // immediately replaces teal instead of being mistaken for an intermediate echo of op1.
    await server().updated('a', workspace('a', 2, { look: { shape: 'folder', color: 'blue' } }))
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'blue' })
    await server().updated('a', workspace('a', 3, { pinned: true, look: { shape: 'folder', color: 'blue' } }))
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'blue' })
  })

  it('does not resurrect a local save that already echoed and was superseded before its RPC settled', async () => {
    const { list, server } = started()
    await server().snapshot([workspace('a', 1, { look: { shape: 'folder' } })])

    const op = list.beginLookChange('a', { color: 'blue' })
    // Local blue echoes over the feed, then a collaborator changes it to green before RPC resolves.
    await server().updated('a', workspace('a', 2, { look: { shape: 'folder', color: 'blue' } }))
    await server().updated('a', workspace('a', 3, { look: { shape: 'folder', color: 'green' } }))

    list.finishLookChange('a', op, true)
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'green' })
  })

  it('matches pending echoes only to the earliest un-echoed operation in an A -> B -> A sequence', async () => {
    const { list, server } = started()
    await server().snapshot([workspace('a', 1, { look: { shape: 'folder' } })])

    const op1 = list.beginLookChange('a', { color: 'blue' })
    const op2 = list.beginLookChange('a', { color: 'teal' })
    const op3 = list.beginLookChange('a', { color: 'blue' })

    // First blue echo satisfies op1 only, not op3.
    await server().updated('a', workspace('a', 2, { look: { shape: 'folder', color: 'blue' } }))
    list.finishLookChange('a', op1, true)
    await server().updated('a', workspace('a', 3, { look: { shape: 'folder', color: 'teal' } }))
    list.finishLookChange('a', op2, true)
    list.finishLookChange('a', op3, true)
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'blue' })
  })

  it('shows a conflicting collaborator update immediately while a local look save is still in flight', async () => {
    const { list, server } = started()
    await server().snapshot([workspace('a', 1, { look: { shape: 'folder', color: 'red' } })])

    const op = list.beginLookChange('a', { color: 'blue' })
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'blue' })

    // Collaborator sets green before our RPC settles: feed value shows right away.
    await server().updated('a', workspace('a', 2, { look: { shape: 'folder', color: 'green' } }))
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'green' })

    list.finishLookChange('a', op, true)
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'green' })
  })

  it('keeps a return to the original colour when an unrelated feed update arrives while pending', async () => {
    const { list, server } = started()
    await server().snapshot([workspace('a', 1, { look: { shape: 'folder', color: 'red' } })])

    const blueOp = list.beginLookChange('a', { color: 'blue' })
    list.finishLookChange('a', blueOp, true)

    const redOp = list.beginLookChange('a', { color: 'red' })
    await server().updated('a', workspace('a', 2, { pinned: true, look: { shape: 'folder', color: 'red' } }))
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'red' })

    list.finishLookChange('a', redOp, true)
    expect(shown(list)[0]?.look).toEqual({ shape: 'folder', color: 'red' })
  })

  it('transitions directly from generating to custom via the workspace feed and clears generating on preset pick', async () => {
    const { list, server } = started()
    const custom = { layers: ['M1 1H31V29H1Z', 'M4 8H28V27H4Z'] }
    await server().snapshot([workspace('a', 1)])

    // Server signals generating on the workspace listing itself (no separate live metadata needed).
    await server().updated('a', workspace('a', 2, { look: { generating: true } }))
    expect(shown(list)[0]?.look).toEqual({ generating: true })

    // Choosing a preset immediately clears generating while pending; rollback restores generating.
    const shapeOp = list.beginLookChange('a', { shape: 'rocket' })
    expect(shown(list)[0]?.look).toEqual({ shape: 'rocket' })
    list.finishLookChange('a', shapeOp, false)
    expect(shown(list)[0]?.look).toEqual({ generating: true })

    // Leaving the workspace (`clearLive`) does not break clearing when the feed later delivers
    // either the completed custom icon (in one atomic update) or failure.
    list.clearLive('a')
    await server().updated('a', workspace('a', 3, { look: { shape: 'custom', custom } }))
    expect(shown(list)[0]?.look).toEqual({ shape: 'custom', custom })
  })
})


