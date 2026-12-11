import { describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, GadgetSummary, WorkpieceSummary, WorkpiecesSubscriber, WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import { findGadget, overseerFor, readGadgetLink } from './gadgetLink'

const URL_ID = '0123456789abcdef0123456789abcdef'
const gadget = (id: number, urlId: string, title = 'Budget'): GadgetSummary => ({ id, urlId, type: 'gadget', title, commitId: 'c' })

// A session listing `listed`, as `subscribeToWorkpieces()` does: each, then ready. Says once its subscription is let go.
const session = (listed: WorkpieceSummary[], metadata: Partial<WorkspaceMetadata> = {}) => {
  const released = vi.fn<() => void>()
  return {
    released,
    getMetadata: async (): Promise<WorkspaceMetadata> => ({ id: 'ws', title: 'Planning', ...metadata }),
    subscribeToWorkpieces: async (subscriber: unknown) => {
      const listener = subscriber as WorkpiecesSubscriber
      for (const summary of listed) listener.entry(summary)
      listener.ready()
      return { [Symbol.dispose]: released }
    },
  }
}

describe('a link to one gadget', () => {
  it('opens through the link, not the workspace, where it was come to by one', () => {
    const api = { openWorkspace: vi.fn<(id: string) => string>(() => 'workspace'), openGadget: vi.fn<(id: string, urlId: string) => string>(() => 'gadget') }
    const stub = api as unknown as RpcStub<AuthenticatedApi>
    expect(overseerFor(stub, { workspaceId: 'ws', urlId: URL_ID })).toBe('gadget')
    expect(api.openGadget).toHaveBeenCalledWith('ws', URL_ID)
    expect(api.openWorkspace).not.toHaveBeenCalled()
    expect(overseerFor(stub, { workspaceId: 'ws' })).toBe('workspace')
    expect(api.openWorkspace).toHaveBeenCalledWith('ws')
  })

  it('is the gadget its session lists, shared with whoever is given a session to use it', async () => {
    const overseer = session([gadget(7, URL_ID)], { role: 'use', owner: { type: 'user', id: 'grace', name: 'Grace' } })
    expect(await readGadgetLink(overseer, URL_ID)).toEqual({ owner: false, gadget: gadget(7, URL_ID) })
    expect(overseer.released).toHaveBeenCalled()
  })

  it('is the owner’s, found among everything their whole workspace lists', async () => {
    const overseer = session([gadget(3, 'f'.repeat(32), 'Other'), gadget(7, URL_ID)])
    expect(await readGadgetLink(overseer, URL_ID)).toEqual({ owner: true, gadget: gadget(7, URL_ID) })
  })

  it('is nothing where the session lists nothing, as for a gadget not shared with them or a link naming none', async () => {
    expect(await readGadgetLink(session([], { role: 'use' }), URL_ID)).toEqual({ owner: false, gadget: undefined })
  })
})

describe('finding a gadget in a listing', () => {
  it('takes it as the listing has it once it is all there, and leaves out one removed meanwhile', async () => {
    expect(await findGadget(session([gadget(7, URL_ID), gadget(8, 'a'.repeat(32))]), ({ id }) => id === 8)).toEqual(gadget(8, 'a'.repeat(32)))
    const removing = {
      subscribeToWorkpieces: async (subscriber: unknown) => {
        const listener = subscriber as WorkpiecesSubscriber
        listener.entry(gadget(7, URL_ID))
        listener.removed(7)
        listener.ready()
        return { [Symbol.dispose]: () => {} }
      },
    }
    expect(await findGadget(removing, ({ id }) => id === 7)).toBeUndefined()
  })

  it('lets the subscription go once abandoned, whether it had arrived or arrives later', async () => {
    // Arrived, the listing never finishing, as when the open is parked.
    const released = vi.fn<() => void>()
    const left = new AbortController()
    const waiting = findGadget({ subscribeToWorkpieces: async () => ({ [Symbol.dispose]: released }) }, () => true, left.signal)
    await Promise.resolve()
    left.abort()
    await expect(waiting).rejects.toMatchObject({ name: 'AbortError' })
    expect(released).toHaveBeenCalledOnce()

    // Not yet arrived: let go as it does.
    const late = vi.fn<() => void>()
    let arrive!: (subscription: Disposable) => void
    const pending = new AbortController()
    const abandoned = findGadget({ subscribeToWorkpieces: () => new Promise<Disposable>((resolve) => { arrive = resolve }) }, () => true, pending.signal)
    pending.abort()
    arrive({ [Symbol.dispose]: late })
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' })
    expect(late).toHaveBeenCalledOnce()
  })
})
