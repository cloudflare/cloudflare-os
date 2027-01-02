import { describe, expect, it, vi } from 'vitest'
import type { AiChatAuthorInfo, CollaboratorInfo, LinkAccess, LinkPolicyInfo, Overseer, ShareLinkInfo, WorkpiecesSubscriber, WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import { SharingSession, type SharingGatekeeper, type SharingOverseer, type SharingSource } from './SharingSession'
import type { ShareTarget } from './sharingRules'

const ada: AiChatAuthorInfo = { type: 'user', id: 'ada', name: 'Ada' }
const grace: CollaboratorInfo = {
  profile: { type: 'user', id: 'grace', name: 'Grace' },
  addedBy: [{ type: 'user', sharer: 'ada', role: 'build', created: new Date(0) }],
  access: { role: 'build' },
}
// Uses the budget, which Grace shared with him.
const alan: CollaboratorInfo = {
  profile: { type: 'user', id: 'alan', name: 'Alan' },
  addedBy: [{ type: 'user', sharer: 'grace', role: 'use', gadgetId: 3, created: new Date(0) }],
  access: { role: 'use', gadgetIds: [3] },
}
const policy = (target: LinkPolicyInfo['target'], access: LinkAccess): LinkPolicyInfo => ({ target, access })
const oldLink: ShareLinkInfo = { linkId: 'k', created: new Date(0), createdBy: grace.profile, grant: 'workspace' }

const fakeGatekeeper = (id: number, overrides: Partial<SharingGatekeeper> = {}): SharingGatekeeper => ({
  getId: async () => id,
  listChatsUsing: async () => [],
  remove: async () => {},
  [Symbol.dispose]: () => {},
  ...overrides,
})

const fakeOverseer = ({ collaborators = [] as CollaboratorInfo[], link = undefined as LinkAccess | undefined, metadata = {} as Partial<WorkspaceMetadata> } = {}) => {
  let people = collaborators
  let broken: ((error: unknown) => void) | undefined
  const overseer = {
    getMetadata: vi.fn<Overseer['getMetadata']>(async () => ({ id: 'ws', title: 'Engineering', ...metadata })),
    listCollaborators: vi.fn<Overseer['listCollaborators']>(async () => people),
    listObserverRequirements: vi.fn<Overseer['listObserverRequirements']>(async () => []),
    preflightShare: vi.fn<Overseer['preflightShare']>(async () => ({ connections: [] })),
    getGatekeeperById: vi.fn<SharingOverseer['getGatekeeperById']>((id) => fakeGatekeeper(id)),
    addCollaborator: vi.fn<Overseer['addCollaborator']>(async (username) => {
      if (username !== 'grace') return null
      people = [...people, grace]
      return grace
    }),
    changeCollaboratorAccess: vi.fn<Overseer['changeCollaboratorAccess']>(async () => []),
    // Grace loses everything, and Alan, whom she let in, too.
    previewRemoveCollaborator: vi.fn<Overseer['previewRemoveCollaborator']>(async () => [
      { profile: grace.profile, addedBy: grace.addedBy, oldAccess: grace.access, newAccess: null },
      { profile: alan.profile, addedBy: alan.addedBy, oldAccess: alan.access, newAccess: null },
    ]),
    removeCollaborator: vi.fn<Overseer['removeCollaborator']>(async () => {
      people = []
      return []
    }),
    // Beside the budget's, if any: the workspace's own, and another gadget's.
    listLinkPolicies: vi.fn<Overseer['listLinkPolicies']>(async () => [
      policy('workspace', 'join'),
      policy({ gadgetId: 4 }, 'use'),
      ...(link ? [policy({ gadgetId: 3 }, link)] : []),
    ]),
    setLinkPolicy: vi.fn<Overseer['setLinkPolicy']>(async () => []),
    listShareLinks: vi.fn<Overseer['listShareLinks']>(async () => [oldLink]),
    // Lists the budget, with its url id.
    subscribeToWorkpieces: vi.fn<SharingOverseer['subscribeToWorkpieces']>(async (subscriber) => {
      const listener = subscriber as unknown as WorkpiecesSubscriber
      listener.entry({ type: 'gadget', id: 3, urlId: URL_ID, title: 'Budget', commitId: 'c' })
      listener.ready()
      return { [Symbol.dispose]: () => {} }
    }),
    onRpcBroken: (callback: (error: unknown) => void) => { broken = callback },
    [Symbol.dispose]: vi.fn<() => void>(),
  } satisfies SharingOverseer
  return { overseer, breakIt: () => broken?.(new Error('restarted')) }
}

const URL_ID = '0123456789abcdefABCDEF'
const WHOLE: ShareTarget = { kind: 'workspace' }
const BUDGET: ShareTarget = { kind: 'gadget', gadgetId: 3, title: 'Budget' }
const sharing = (overseer: SharingOverseer, target: ShareTarget = WHOLE): SharingSource => ({
  open: () => overseer,
  sharing: { target, vendors: async () => [] },
})

const ready = async (session: SharingSession) => {
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('ready'))
  const snapshot = session.getSnapshot()
  if (snapshot.status !== 'ready') throw new Error('not ready')
  return snapshot
}

describe('SharingSession', () => {
  it('reads only who it is shared with for a page that lists them, and which share links still work', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession({ open: () => overseer })
    session.start()
    expect((await ready(session)).collaborators).toEqual([grace])
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ shareLinks: [oldLink] }))
    expect(session.getSnapshot()).toMatchObject({ link: undefined })
    expect(overseer.listLinkPolicies).not.toHaveBeenCalled()
    expect(overseer.listObserverRequirements).not.toHaveBeenCalled()
  })

  it('asks nothing of who else has it for someone who can only use it', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace], metadata: { owner: ada, role: 'use' } })
    const session = new SharingSession(sharing(overseer))
    session.start()
    expect((await ready(session)).collaborators).toEqual([])
    expect(overseer.listCollaborators).not.toHaveBeenCalled()
    expect(overseer.listLinkPolicies).not.toHaveBeenCalled()
    expect(overseer.listShareLinks).not.toHaveBeenCalled()
  })

  it('reads what whoever it is shared with must have access to', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requirements: [], vendors: [] }))
    expect(overseer.listObserverRequirements).toHaveBeenCalledExactlyOnceWith({ gadgetId: 3 })
  })

  it('keeps cached requirements visible but unsettled until the reopened workspace answers', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requirementsSettled: true }))
    const refresh = Promise.withResolvers<never>()
    overseer.listObserverRequirements.mockReturnValueOnce(refresh.promise)
    session.start()
    await vi.waitFor(() => expect(overseer.listObserverRequirements).toHaveBeenCalledTimes(2))
    expect(session.getSnapshot()).toMatchObject({ requirements: [], requirementsSettled: false })
    refresh.reject(new Error('unavailable'))
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requirements: [], requirementsSettled: true }))
    session.stop()
  })

  it('lists whoever was invited before saying so', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer))
    session.start()
    await ready(session)
    expect(await session.invite('nobody')).toBeNull()
    expect(await session.invite('grace')).toBe(grace)
    expect((await ready(session)).collaborators).toEqual([grace])
    expect(overseer.addCollaborator).toHaveBeenLastCalledWith('grace', 'workspace')
  })

  it('shares one gadget to use', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    await session.invite('grace')
    expect(overseer.addCollaborator).toHaveBeenLastCalledWith('grace', { gadgetId: 3 })
  })

  it('shares one gadget to view only', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    await session.invite('grace', 'view')
    expect(overseer.addCollaborator).toHaveBeenLastCalledWith('grace', { gadgetId: 3, mode: 'view' })
  })

  it('sets what someone has of the gadget either way in one call, reading the people again even when it fails', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace, alan] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    await session.changeAccess('alan', 'view')
    expect(overseer.changeCollaboratorAccess).toHaveBeenLastCalledWith('alan', 3, 'view')
    await session.changeAccess('alan', 'use')
    expect(overseer.changeCollaboratorAccess).toHaveBeenLastCalledWith('alan', 3, 'use')
    const reads = overseer.listCollaborators.mock.calls.length
    overseer.changeCollaboratorAccess.mockRejectedValueOnce(new Error('refused'))
    await expect(session.changeAccess('alan', 'view')).rejects.toThrow('refused')
    expect(overseer.listCollaborators).toHaveBeenCalledTimes(reads + 1)
  })

  it('says what narrowing left them as the change says it, still its use where nothing of theirs narrowed', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace, alan] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    expect(await session.changeAccess('alan', 'view')).toBe('use')
    const viewOnly = { role: 'use' as const, gadgetIds: [3], viewOnly: [3] }
    overseer.changeCollaboratorAccess.mockResolvedValueOnce([{ profile: alan.profile, addedBy: alan.addedBy, oldAccess: alan.access, newAccess: viewOnly }])
    expect(await session.changeAccess('alan', 'view')).toBe('view')
  })

  it('takes the change as made when the people can’t be read again after it, and says so apart', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace, alan] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    // Another's share keeps Alan's use: nothing narrows, whatever the list would have said.
    overseer.listCollaborators.mockRejectedValueOnce(new Error('unreachable'))
    expect(await session.changeAccess('alan', 'view')).toBe('use')
    expect(session.getSnapshot()).toMatchObject({ collaborators: [grace, alan], collaboratorsStale: 'unreachable' })
    session.retryCollaborators()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ collaboratorsStale: undefined }))
  })

  it('says what taking someone away would do, and who would go with them', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    const outcome = await session.previewRemoval('grace')
    expect(overseer.previewRemoveCollaborator).toHaveBeenCalledExactlyOnceWith('grace', 3)
    expect(outcome.left).toBe('nothing')
    expect(outcome.dependents.map(({ profile }) => profile.id)).toEqual(['alan'])
  })

  it('removes someone, keeping whoever is kept, and reads the people again', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession(sharing(overseer))
    session.start()
    await ready(session)
    await session.remove('grace', ['alan'])
    expect(overseer.removeCollaborator).toHaveBeenCalledExactlyOnceWith('grace', ['alan'], undefined)
    expect((await ready(session)).collaborators).toEqual([])
  })

  it('finds the link policy of what is shared, whoever set it', async () => {
    const { overseer } = fakeOverseer({ link: 'view' })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'view' } }))
    expect(overseer.listLinkPolicies).toHaveBeenCalledOnce()
  })

  it('takes the link to be off where what is shared has no policy', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'off' } }))
  })

  it('turns the link off and on again, keeping everyone who came in by it', async () => {
    const { overseer } = fakeOverseer({ link: 'use' })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on' } }))
    await session.setLink('off')
    expect(overseer.setLinkPolicy).toHaveBeenLastCalledWith({ gadgetId: 3 }, null, 'everyone')
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'off' } })
    await session.setLink('use')
    expect(overseer.setLinkPolicy).toHaveBeenLastCalledWith({ gadgetId: 3 }, 'use', 'everyone')
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'use' } })
  })

  it('narrows what the link gives, keeping everyone who came in by it, and asks nothing that changes nothing', async () => {
    const { overseer } = fakeOverseer({ link: 'use' })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'use' } }))
    await session.setLink('use')
    expect(overseer.setLinkPolicy).not.toHaveBeenCalled()
    await session.setLink('view')
    expect(overseer.setLinkPolicy).toHaveBeenCalledExactlyOnceWith({ gadgetId: 3 }, 'view', 'everyone')
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'view' } })
  })

  it('reads a shared gadget’s url id over the workspace it already has open', async () => {
    const { overseer } = fakeOverseer()
    const open = vi.fn<() => SharingOverseer>(() => overseer)
    const session = new SharingSession({ ...sharing(overseer, BUDGET), open })
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ urlId: { status: 'ready', urlId: URL_ID } }))
    expect(open).toHaveBeenCalledOnce()
  })

  it('reads no url id of a workspace', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer, WHOLE))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on' } }))
    expect(overseer.subscribeToWorkpieces).not.toHaveBeenCalled()
  })

  it('says a gadget’s url id could not be read, and reads it again on retry over the same session', async () => {
    const { overseer } = fakeOverseer()
    overseer.subscribeToWorkpieces.mockRejectedValueOnce(new Error('No listing'))
    const open = vi.fn<() => SharingOverseer>(() => overseer)
    const session = new SharingSession({ ...sharing(overseer, BUDGET), open })
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ urlId: { status: 'failed', message: 'No listing' } }))
    session.retryUrlId()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ urlId: { status: 'ready', urlId: URL_ID } }))
    expect(open).toHaveBeenCalledOnce()
  })

  it('says a gadget no longer listed has no link to copy', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer, { kind: 'gadget', gadgetId: 9, title: 'Gone' }))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ urlId: { status: 'failed' } }))
  })

  it('turns the workspace’s own link off', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'join' } }))
    await session.setLink('off')
    expect(overseer.setLinkPolicy).toHaveBeenCalledExactlyOnceWith('workspace', null, 'everyone')
  })

  it('leaves the link as it was when the change is refused', async () => {
    const { overseer } = fakeOverseer({ link: 'use' })
    overseer.setLinkPolicy.mockRejectedValueOnce(new Error('refused'))
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'use' } }))
    await expect(session.setLink('view')).rejects.toThrow('refused')
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'use' } })
  })

  it('shows the link as changed when the people can’t be read again after it, and reads them again on retry', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'off' } }))
    overseer.listCollaborators.mockRejectedValueOnce(new Error('unreachable'))
    await session.setLink('use')
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'use' }, collaboratorsStale: 'unreachable' })
    overseer.listCollaborators.mockResolvedValueOnce([alan])
    session.retryCollaborators()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ collaborators: [alan], collaboratorsStale: undefined }))
  })

  it('says why it could not be read, and is safe to stop before anything arrives', async () => {
    const { overseer } = fakeOverseer()
    overseer.getMetadata.mockRejectedValueOnce(new Error('No access'))
    const session = new SharingSession(sharing(overseer))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toEqual({ status: 'failed', message: 'No access' }))
    session.start()
    session.stop()
    expect(overseer[Symbol.dispose]).toHaveBeenCalledTimes(2)
  })

  it('opens the workspace again once it can no longer be reached, keeping what is shown', async () => {
    vi.useFakeTimers()
    try {
      const { overseer, breakIt } = fakeOverseer({ collaborators: [grace] })
      const open = vi.fn<() => SharingOverseer>(() => overseer)
      const session = new SharingSession({ open })
      session.start()
      await vi.waitFor(() => expect(session.getSnapshot().status).toBe('ready'))
      breakIt()
      expect(session.getSnapshot().status).toBe('ready')
      await vi.advanceTimersByTimeAsync(1000)
      expect(open).toHaveBeenCalledTimes(2)
      session.stop()
    } finally {
      vi.useRealTimers()
    }
  })

  it('deduplicates chats using a resource across connections and disposes each stub', async () => {
    const { overseer } = fakeOverseer()
    const disposed: number[] = []
    overseer.getGatekeeperById.mockImplementation((id) => fakeGatekeeper(id, {
      listChatsUsing: async () => (id === 10
        ? [{ id: 1, title: 'Shared chat', created: new Date(0), updated: new Date(0) }, { id: 2, title: 'Only 10', created: new Date(0), updated: new Date(0) }]
        : [{ id: 1, title: 'Shared chat', created: new Date(0), updated: new Date(0) }, { id: 3, title: 'Only 11', created: new Date(0), updated: new Date(0) }]),
      [Symbol.dispose]: () => { disposed.push(id) },
    }))
    const session = new SharingSession(sharing(overseer))
    session.start()
    await ready(session)
    expect(await session.chatsUsingResource([10, 11])).toEqual([
      { id: 1, title: 'Shared chat' },
      { id: 2, title: 'Only 10' },
      { id: 3, title: 'Only 11' },
    ])
    expect(disposed).toEqual([10, 11])
  })

  it('removes connections without deleting chats and refreshes requirements', async () => {
    const { overseer } = fakeOverseer()
    const calls: string[] = []
    let remaining = [{ gatekeeperId: 10, vendorId: 'google', resourceTitle: 'Inbox' }]
    overseer.listObserverRequirements.mockImplementation(async () => remaining)
    overseer.getGatekeeperById.mockImplementation((id) => fakeGatekeeper(id, {
      getId: async () => { calls.push(`id:${id}`); return id },
      remove: async () => { calls.push(`remove:${id}`); remaining = [] },
    }))
    const session = new SharingSession(sharing(overseer))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requirements: remaining }))
    await session.removeResource([10])
    expect(calls).toEqual(['id:10', 'remove:10'])
    expect(session.getSnapshot()).toMatchObject({ requirements: [], requirementsSettled: true })
  })

  it('removes none of the connections when one can’t be found', async () => {
    const { overseer } = fakeOverseer()
    const remove = vi.fn<SharingGatekeeper['remove']>(async () => {})
    overseer.getGatekeeperById.mockImplementation((id) => fakeGatekeeper(id, {
      getId: async () => { if (id === 11) throw new Error('gone'); return id },
      remove,
    }))
    const session = new SharingSession(sharing(overseer))
    session.start()
    await ready(session)
    await expect(session.removeResource([10, 11])).rejects.toThrow('gone')
    expect(remove).not.toHaveBeenCalled()
  })
})
