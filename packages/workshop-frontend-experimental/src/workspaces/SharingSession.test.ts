import { describe, expect, it, vi } from 'vitest'
import type { AiChatAuthorInfo, CollaboratorInfo, Overseer, WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import { SharingSession, type SharingOverseer, type SharingSource } from './SharingSession'
import type { ShareTarget } from './sharingRules'

const ada: AiChatAuthorInfo = { type: 'user', id: 'ada', name: 'Ada' }
const grace: CollaboratorInfo = { profile: { type: 'user', id: 'grace', name: 'Grace' }, addedBy: [], access: { role: 'use', gadgetIds: [3] } }
const lost = [{ profile: grace.profile, addedBy: [], oldAccess: grace.access, newAccess: null }]

const fakeOverseer = ({ collaborators = [] as CollaboratorInfo[], own = undefined as string | undefined, metadata = {} as Partial<WorkspaceMetadata> } = {}) => {
  let people = collaborators
  let broken: ((error: unknown) => void) | undefined
  const overseer = {
    getMetadata: vi.fn<Overseer['getMetadata']>(async () => ({ id: 'ws', title: 'Engineering', ...metadata })),
    listCollaborators: vi.fn<Overseer['listCollaborators']>(async () => people),
    listObserverRequirements: vi.fn<Overseer['listObserverRequirements']>(async () => []),
    getGatekeeperById: vi.fn<SharingOverseer['getGatekeeperById']>((id) => ({
      getId: vi.fn(async () => id),
      listChatsUsing: vi.fn(async () => []),
      remove: vi.fn(async () => {}),
      [Symbol.dispose]: vi.fn(),
    })),
    deleteChat: vi.fn<Overseer['deleteChat']>(async () => {}),
    addCollaborator: vi.fn<Overseer['addCollaborator']>(async (username) => {
      if (username !== 'grace') return null
      people = [...people, grace]
      return grace
    }),
    previewRemoveCollaborator: vi.fn<Overseer['previewRemoveCollaborator']>(async () => lost),
    removeCollaborator: vi.fn<Overseer['removeCollaborator']>(async () => {
      people = []
      return []
    }),
    // Beside the viewer's own default link to the budget, if any: someone else's, one that is not
    // a default, and one to another gadget.
    listShareLinks: vi.fn<Overseer['listShareLinks']>(async () => [
      { linkId: 'grace', created: new Date(0), createdBy: grace.profile, role: 'use', gadgetId: 3, default: true },
      { linkId: 'extra', created: new Date(0), createdBy: ada, role: 'use', gadgetId: 3 },
      { linkId: 'other', created: new Date(0), createdBy: ada, role: 'use', gadgetId: 4, default: true },
      ...(own ? [{ linkId: own, created: new Date(0), createdBy: ada, role: 'use' as const, gadgetId: 3, default: true as const }] : []),
    ]),
    createShareLink: vi.fn<Overseer['createShareLink']>(async () => ({ key: 'fresh', linkId: 'new' })),
    newShareLinkKey: vi.fn<Overseer['newShareLinkKey']>(async () => ({ key: 'again' })),
    revokeShareLink: vi.fn<Overseer['revokeShareLink']>(async () => []),
    previewRevokeShareLink: vi.fn<Overseer['previewRevokeShareLink']>(async () => lost),
    changeDefaultShareLink: vi.fn<Overseer['changeDefaultShareLink']>(async () => ({ key: 'swapped', linkId: 'new', affected: [] })),
    onRpcBroken: (callback: (error: unknown) => void) => { broken = callback },
    [Symbol.dispose]: vi.fn<() => void>(),
  } satisfies SharingOverseer
  return { overseer, breakIt: () => broken?.(new Error('restarted')) }
}

const PAGE = 'https://os.example/workspace/ws'
const WHOLE: ShareTarget = { kind: 'workspace' }
const BUDGET: ShareTarget = { kind: 'gadget', gadgetId: 3, title: 'Budget' }
const sharing = (overseer: SharingOverseer, target: ShareTarget = WHOLE): SharingSource => ({
  open: () => overseer,
  sharing: { target, page: PAGE, viewerId: 'ada', vendors: async () => [] },
})

const ready = async (session: SharingSession) => {
  await vi.waitFor(() => expect(session.getSnapshot().status).toBe('ready'))
  const snapshot = session.getSnapshot()
  if (snapshot.status !== 'ready') throw new Error('not ready')
  return snapshot
}

describe('SharingSession', () => {
  it('reads only who it is shared with for a page that lists them', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession({ open: () => overseer })
    session.start()
    expect((await ready(session)).collaborators).toEqual([grace])
    expect(session.getSnapshot()).toMatchObject({ link: undefined })
    expect(overseer.listShareLinks).not.toHaveBeenCalled()
    expect(overseer.listObserverRequirements).not.toHaveBeenCalled()
  })

  it('asks nothing of who else has it for someone who can only use it', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace], metadata: { owner: ada, role: 'use' } })
    const session = new SharingSession(sharing(overseer))
    session.start()
    expect((await ready(session)).collaborators).toEqual([])
    expect(overseer.listCollaborators).not.toHaveBeenCalled()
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

  it('lets someone who views a gadget use it, and narrows them to a view in one call', async () => {
    const viewer: CollaboratorInfo = { ...grace, access: { role: 'use', gadgetIds: [3], viewOnly: [3] } }
    const { overseer } = fakeOverseer({ collaborators: [viewer] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    expect(await session.changeAccess('grace', 'use')).toBe('use')
    expect(overseer.addCollaborator).toHaveBeenLastCalledWith('grace', { gadgetId: 3 })
    overseer.removeCollaborator.mockResolvedValueOnce([{ profile: grace.profile, addedBy: [], oldAccess: grace.access, newAccess: viewer.access }])
    expect(await session.changeAccess('grace', 'view')).toBe('view')
    expect(overseer.removeCollaborator).toHaveBeenLastCalledWith('grace', [], 3, true)
  })

  it('says they still use it when narrowing changed nothing, as someone else shared it with them', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    expect(await session.changeAccess('grace', 'view')).toBe('use')
  })

  it('previews and removes someone, reading the people again', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession(sharing(overseer))
    session.start()
    await ready(session)
    expect(await session.previewRemoval('grace')).toEqual({ left: 'nothing', dependents: [] })
    await session.remove('grace', [])
    expect(overseer.removeCollaborator).toHaveBeenCalledWith('grace', [], undefined)
    expect((await ready(session)).collaborators).toEqual([])
  })

  it('takes someone off a shared gadget alone', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    await session.previewRemoval('grace')
    await session.remove('grace', [])
    expect(overseer.previewRemoveCollaborator).toHaveBeenCalledWith('grace', 3)
    expect(overseer.removeCollaborator).toHaveBeenCalledWith('grace', [], 3)
  })

  it('finds the viewer’s own link with one call, and mints its key only to copy it', async () => {
    const { overseer } = fakeOverseer({ own: 'own' })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', linkId: 'own' } }))
    expect(overseer.listShareLinks).toHaveBeenCalledOnce()
    expect(overseer.newShareLinkKey).not.toHaveBeenCalled()
    expect(await session.linkToCopy()).toBe(`${PAGE}#share=again`)
    expect(overseer.newShareLinkKey).toHaveBeenCalledExactlyOnceWith('own')
  })

  it('takes the link to be off when the viewer has none of their own, and copies the page', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'off' } }))
    expect(await session.linkToCopy()).toBe(PAGE)
    expect(overseer.newShareLinkKey).not.toHaveBeenCalled()
  })

  it('turns the link off keeping everyone who came in by it, and on again with a new one', async () => {
    const { overseer } = fakeOverseer({ own: 'old' })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on' } }))
    await session.setLink('off')
    expect(overseer.revokeShareLink).toHaveBeenCalledWith('old', 'everyone')
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'off' } })
    await session.setLink('use')
    expect(overseer.createShareLink).toHaveBeenCalledWith({ gadgetId: 3 }, undefined, { default: true })
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', linkId: 'new', url: `${PAGE}#share=fresh` } })
    expect(await session.linkToCopy()).toBe(`${PAGE}#share=fresh`)
    expect(overseer.newShareLinkKey).not.toHaveBeenCalled()
  })

  it('changes what the link gives in one step on the server, keeping everyone who came in by it', async () => {
    const { overseer } = fakeOverseer({ own: 'old' })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'use' } }))
    await session.setLink('view')
    expect(overseer.changeDefaultShareLink).toHaveBeenCalledWith('old', { gadgetId: 3, mode: 'view' }, ['grace'])
    expect(overseer.createShareLink).not.toHaveBeenCalled()
    expect(overseer.revokeShareLink).not.toHaveBeenCalled()
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', linkId: 'new', access: 'view', url: `${PAGE}#share=swapped` } })
  })

  it('leaves the old link as it was when the change is refused', async () => {
    const { overseer } = fakeOverseer({ own: 'old' })
    overseer.changeDefaultShareLink.mockRejectedValueOnce(new Error('refused'))
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'use' } }))
    await expect(session.setLink('view')).rejects.toThrow('refused')
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', linkId: 'old', access: 'use' } })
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
    overseer.getGatekeeperById.mockImplementation((id) => ({
      getId: vi.fn(async () => id),
      listChatsUsing: vi.fn(async () => (id === 10
        ? [{ id: 1, title: 'Shared chat', created: new Date(0), updated: new Date(0) }, { id: 2, title: 'Only 10', created: new Date(0), updated: new Date(0) }]
        : [{ id: 1, title: 'Shared chat', created: new Date(0), updated: new Date(0) }, { id: 3, title: 'Only 11', created: new Date(0), updated: new Date(0) }])),
      remove: vi.fn(async () => {}),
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

  it('deletes listed chats before removing connections and refreshes requirements', async () => {
    const { overseer } = fakeOverseer()
    const calls: string[] = []
    let remaining = [{ gatekeeperId: 10, vendorId: 'google', resourceTitle: 'Inbox' }]
    overseer.listObserverRequirements.mockImplementation(async () => remaining)
    overseer.deleteChat.mockImplementation(async (id) => { calls.push(`chat:${id}`) })
    overseer.getGatekeeperById.mockImplementation((id) => ({
      getId: vi.fn(async () => { calls.push(`id:${id}`); return id }),
      listChatsUsing: vi.fn(async () => []),
      remove: vi.fn(async () => { calls.push(`remove:${id}`); remaining = [] }),
      [Symbol.dispose]: vi.fn(),
    }))
    const session = new SharingSession(sharing(overseer))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requirements: remaining }))
    expect(await session.removeResource([10], [42])).toEqual([])
    expect(calls).toEqual(['id:10', 'chat:42', 'remove:10'])
    expect(session.getSnapshot()).toMatchObject({ requirements: [], requirementsSettled: true })
  })

  it('keeps the connection when a chat fails to delete', async () => {
    const { overseer } = fakeOverseer()
    const remove = vi.fn(async () => {})
    overseer.deleteChat.mockRejectedValueOnce(new Error('busy'))
    overseer.getGatekeeperById.mockImplementation((id) => ({
      getId: vi.fn(async () => id),
      listChatsUsing: vi.fn(async () => []),
      remove,
      [Symbol.dispose]: vi.fn(),
    }))
    const session = new SharingSession(sharing(overseer))
    session.start()
    await ready(session)
    await expect(session.removeResource([10], [42])).rejects.toThrow('Resource kept because one chat could not be deleted.')
    expect(remove).not.toHaveBeenCalled()
  })
})
