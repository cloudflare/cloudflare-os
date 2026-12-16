import { afterEach, describe, expect, it, vi } from 'vitest'
import type { WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import { LiveWorkspace, sameLiveFields, type LiveWorkspaceFields, type MetadataOverseer } from './LiveWorkspace'

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

const metadata = (change: Partial<WorkspaceMetadata> = {}): WorkspaceMetadata => ({ id: 'w', title: 'Plans', ...change })

/** Each connection to the workspace, and what a test needs to act as the server through it. */
type Connection = {
  callback?: (metadata: WorkspaceMetadata) => void
  dispose: () => void
  leaseDispose: () => void
  broken: Set<(error: unknown) => void>
}

const fakeWorkspace = () => {
  const opened: Connection[] = []
  let refuse = false
  const open = vi.fn<() => MetadataOverseer>(() => {
    const connection: Connection = { dispose: vi.fn<() => void>(), leaseDispose: vi.fn<() => void>(), broken: new Set() }
    opened.push(connection)
    return {
      subscribeToMetadata: (callback) => {
        if (refuse) return Promise.reject(new Error('unreachable'))
        connection.callback = callback as (metadata: WorkspaceMetadata) => void
        return Promise.resolve({ [Symbol.dispose]: connection.leaseDispose })
      },
      onRpcBroken: (callback) => void connection.broken.add(callback),
      [Symbol.dispose]: connection.dispose,
    }
  })
  return { open, opened, latest: () => opened.at(-1)!, refuse: (on: boolean) => (refuse = on) }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('LiveWorkspace', () => {
  it('says what the workspace says of itself each time it does, and only what the list does not keep', () => {
    const workspace = fakeWorkspace()
    const changes: LiveWorkspaceFields[] = []
    new LiveWorkspace(workspace.open, (fields) => changes.push(fields)).start()

    workspace.latest().callback!(metadata({ pinned: true, totalCost: 3 }))
    workspace.latest().callback!(metadata({ title: 'Roadmap', role: 'use', containsRestrictedData: true }))

    expect(changes).toEqual([
      { containsRestrictedData: undefined, ownerInvitesOnly: undefined, totalCost: 3 },
      { containsRestrictedData: true, ownerInvitesOnly: undefined, totalCost: undefined },
    ])
  })

  it('says how much the workspace stores, once it says so itself', () => {
    const workspace = fakeWorkspace()
    const changes: LiveWorkspaceFields[] = []
    new LiveWorkspace(workspace.open, (fields) => changes.push(fields)).start()

    workspace.latest().callback!(metadata())
    workspace.latest().callback!(metadata({ storageBytes: 7_100_000_000 }))

    expect(changes.map(({ storageBytes }) => storageBytes)).toEqual([undefined, 7_100_000_000])
  })

  it('says what the workspace’s address names it by, which it tells only whoever builds in it, and never as what the list shows', () => {
    const workspace = fakeWorkspace()
    const changes: LiveWorkspaceFields[] = []
    const urlIds: string[] = []
    new LiveWorkspace(workspace.open, (fields) => changes.push(fields), (urlId) => urlIds.push(urlId)).start()

    workspace.latest().callback!(metadata({ role: 'use' }))
    workspace.latest().callback!(metadata({ urlId: '0123456789abcdef0123456789abcdef' }))

    expect(urlIds).toEqual(['0123456789abcdef0123456789abcdef'])
    expect(changes.every((fields) => !('urlId' in fields))).toBe(true)
  })

  it('connects again, once, with growing waits, after the workspace restarts', async () => {
    vi.useFakeTimers()
    const workspace = fakeWorkspace()
    new LiveWorkspace(workspace.open, () => {}).start()
    const first = workspace.latest()

    workspace.refuse(true)
    first.broken.forEach((callback) => callback(new Error('reset')))
    first.broken.forEach((callback) => callback(new Error('reset')))
    await flush()
    expect(first.dispose).toHaveBeenCalledOnce()

    await vi.advanceTimersByTimeAsync(1000)
    expect(workspace.open).toHaveBeenCalledTimes(2)
    // That one could not subscribe either: the next waits twice as long.
    await vi.advanceTimersByTimeAsync(1000)
    expect(workspace.open).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(workspace.open).toHaveBeenCalledTimes(3)
  })

  it('lets go of the workspace when stopped, and hears nothing from it after', async () => {
    const workspace = fakeWorkspace()
    const onChange = vi.fn<(fields: LiveWorkspaceFields) => void>()
    const live = new LiveWorkspace(workspace.open, onChange)
    live.start()
    const connection = workspace.latest()
    live.stop()
    await flush()

    expect(connection.leaseDispose).toHaveBeenCalledOnce()
    expect(connection.dispose).toHaveBeenCalledOnce()
    connection.callback!(metadata())
    expect(onChange).not.toHaveBeenCalled()
  })
})

describe('sameLiveFields', () => {
  it('takes absent flags as off', () => {
    expect(sameLiveFields({ containsRestrictedData: false }, {})).toBe(true)
    expect(sameLiveFields({}, { ownerInvitesOnly: true })).toBe(false)
  })

  it('sees what the workspace has cost change', () => {
    expect(sameLiveFields({ totalCost: 1 }, { totalCost: 1 })).toBe(true)
    expect(sameLiveFields({ totalCost: 1 }, { totalCost: 1.5 })).toBe(false)
    expect(sameLiveFields({}, { totalCost: 0.2 })).toBe(false)
  })

  it('sees how much the workspace stores change, and it starting to say', () => {
    expect(sameLiveFields({ storageBytes: 7_400_000_000 }, { storageBytes: 7_400_000_000 })).toBe(true)
    expect(sameLiveFields({ storageBytes: 7_400_000_000 }, { storageBytes: 7_500_000_000 })).toBe(false)
    expect(sameLiveFields({}, { storageBytes: 7_000_000_000 })).toBe(false)
  })
})
