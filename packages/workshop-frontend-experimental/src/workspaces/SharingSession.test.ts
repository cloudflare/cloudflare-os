import { describe, expect, it, vi } from 'vitest'
import { createOpenWorkspaceError, OPEN_WORKSPACE_ERROR_CODES, type AccessRequestInfo, type AiChatAuthorInfo, type CollaboratorInfo, type Overseer, type WorkpiecesSubscriber, type WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import { SharingSession, type SharingGatekeeper, type SharingOverseer, type SharingSource } from './SharingSession'
import type { ShareTarget } from './sharingRules'

const ada: AiChatAuthorInfo = { type: 'user', id: 'ada', name: 'Ada' }
const grace: CollaboratorInfo = { profile: { type: 'user', id: 'grace', name: 'Grace' }, addedBy: [], access: { role: 'use', gadgetIds: [3] } }
const lost = [{ profile: grace.profile, addedBy: [], oldAccess: grace.access, newAccess: null }]
// Uses the budget.
const alan: CollaboratorInfo = { profile: { type: 'user', id: 'alan', name: 'Alan' }, addedBy: [], access: { role: 'use', gadgetIds: [3] } }
const asking = (id: string, profile: AiChatAuthorInfo, target: AccessRequestInfo['target']): AccessRequestInfo => ({ id, profile, target, requested: new Date(0) })
const sameTarget = (a: AccessRequestInfo['target'], b: AccessRequestInfo['target']) => JSON.stringify(a) === JSON.stringify(b)

const fakeGatekeeper = (id: number, overrides: Partial<SharingGatekeeper> = {}): SharingGatekeeper => ({
  getId: async () => id,
  listChatsUsing: async () => [],
  remove: async () => {},
  [Symbol.dispose]: () => {},
  ...overrides,
})

const fakeOverseer = ({ collaborators = [] as CollaboratorInfo[], own = undefined as string | undefined, metadata = {} as Partial<WorkspaceMetadata>, requests = [] as AccessRequestInfo[] } = {}) => {
  let people = collaborators
  let asked = requests
  // Ends `profileId`'s request `requestId` for `target`, as approving or denying it does: whether it was pending.
  const answer = (profileId: string, requestId: string, target: AccessRequestInfo['target']) => {
    const pending = asked.some((each) => each.id === requestId && each.profile.id === profileId && sameTarget(each.target, target))
    asked = asked.filter((each) => !(each.id === requestId && each.profile.id === profileId && sameTarget(each.target, target)))
    return pending
  }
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
    // Lists the budget, with its url id.
    subscribeToWorkpieces: vi.fn<SharingOverseer['subscribeToWorkpieces']>(async (subscriber) => {
      const listener = subscriber as unknown as WorkpiecesSubscriber
      listener.entry({ type: 'gadget', id: 3, urlId: URL_ID, title: 'Budget', commitId: 'c' })
      listener.ready()
      return { [Symbol.dispose]: () => {} }
    }),
    listAccessRequests: vi.fn<Overseer['listAccessRequests']>(async (target) => asked.filter((each) => sameTarget(each.target, target))),
    approveAccessRequest: vi.fn<Overseer['approveAccessRequest']>(async (profileId, requestId, grant) => {
      if (!answer(profileId, requestId, grant === 'workspace' ? grant : { gadgetId: grant.gadgetId })) throw new Error('This request is no longer pending.')
      people = [...people, alan]
      return alan
    }),
    denyAccessRequest: vi.fn<Overseer['denyAccessRequest']>(async (profileId, requestId, target) => answer(profileId, requestId, target)),
    onRpcBroken: (callback: (error: unknown) => void) => { broken = callback },
    [Symbol.dispose]: vi.fn<() => void>(),
  } satisfies SharingOverseer
  return { overseer, breakIt: () => broken?.(new Error('restarted')) }
}

const PAGE = 'https://os.example/workspace/ws'
const URL_ID = '0123456789abcdefABCDEF'
const WHOLE: ShareTarget = { kind: 'workspace' }
const BUDGET: ShareTarget = { kind: 'gadget', gadgetId: 3, title: 'Budget' }
const sharing = (overseer: SharingOverseer, target: ShareTarget = WHOLE): SharingSource => ({
  open: () => overseer,
  sharing: { target, viewerId: 'ada', vendors: async () => [] },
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
    expect(await session.linkToCopy(PAGE)).toBe(`${PAGE}#share=again`)
    expect(overseer.newShareLinkKey).toHaveBeenCalledExactlyOnceWith('own')
  })

  it('takes the link to be off when the viewer has none of their own, and copies the page', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'off' } }))
    expect(await session.linkToCopy(PAGE)).toBe(PAGE)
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
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', linkId: 'new', key: 'fresh' } })
    expect(await session.linkToCopy(PAGE)).toBe(`${PAGE}#share=fresh`)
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
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', linkId: 'new', access: 'view', key: 'swapped' } })
  })

  it('shares, and sets the link, while the page is unknown, and copies the link once it is known', async () => {
    const { overseer } = fakeOverseer({ own: 'old' })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', linkId: 'old' } }))
    await session.invite('grace')
    expect(overseer.addCollaborator).toHaveBeenCalledWith('grace', { gadgetId: 3 })
    await session.setLink('view')
    await expect(session.linkToCopy(undefined)).rejects.toThrow('not known yet')
    expect(await session.linkToCopy(PAGE)).toBe(`${PAGE}#share=swapped`)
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
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'off' } }))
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

  it('leaves the old link as it was when the change is refused', async () => {
    const { overseer } = fakeOverseer({ own: 'old' })
    overseer.changeDefaultShareLink.mockRejectedValueOnce(new Error('refused'))
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', access: 'use' } }))
    await expect(session.setLink('view')).rejects.toThrow('refused')
    expect(session.getSnapshot()).toMatchObject({ link: { status: 'on', linkId: 'old', access: 'use' } })
  })

  describe('access requests', () => {
    // Alan, who uses the budget, asks to join; Hedy asks for the budget, and Margaret for another gadget.
    const requests = [
      asking('r1', alan.profile, 'workspace'),
      asking('r2', { type: 'user', id: 'hedy', name: 'Hedy' }, { gadgetId: 3 }),
      asking('r3', { type: 'user', id: 'margaret', name: 'Margaret' }, { gadgetId: 4 }),
    ]

    it('reads the requests for what is shared', async () => {
      const whole = fakeOverseer({ requests }).overseer
      new SharingSession(sharing(whole)).start()
      await vi.waitFor(() => expect(whole.listAccessRequests).toHaveBeenCalledWith('workspace'))
      const { overseer } = fakeOverseer({ requests })
      const budget = new SharingSession(sharing(overseer, BUDGET))
      budget.start()
      await vi.waitFor(() => expect(budget.getSnapshot()).toMatchObject({ requests: [requests[1]] }))
      expect(overseer.listAccessRequests).toHaveBeenCalledWith({ gadgetId: 3 })
    })

    it('asks nothing of who asked for someone who can only use it', async () => {
      const { overseer } = fakeOverseer({ requests, metadata: { owner: ada, role: 'use' } })
      const session = new SharingSession(sharing(overseer))
      session.start()
      expect((await ready(session)).requests).toBeUndefined()
      expect(overseer.listAccessRequests).not.toHaveBeenCalled()
    })

    it('stops showing who asked once the viewer, reopening it, can only use it', async () => {
      const { overseer } = fakeOverseer({ requests })
      const session = new SharingSession(sharing(overseer))
      session.start()
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requests: [requests[0]] }))
      overseer.getMetadata.mockResolvedValueOnce({ id: 'ws', title: 'Engineering', owner: ada, role: 'use' })
      session.start()
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ metadata: { role: 'use' } }))
      expect(session.getSnapshot()).toMatchObject({ requests: undefined })
    })

    it('approves a request for a gadget with what was chosen, and lists the person in place of their request before resolving', async () => {
      const { overseer } = fakeOverseer({ requests })
      const session = new SharingSession(sharing(overseer, BUDGET))
      session.start()
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requests: [requests[1]] }))
      await session.approve('hedy', 'r2', 'view')
      expect(overseer.approveAccessRequest).toHaveBeenCalledExactlyOnceWith('hedy', 'r2', { gadgetId: 3, mode: 'view' })
      expect(session.getSnapshot()).toMatchObject({ requests: [], collaborators: [alan] })
    })

    it('reads who asked again when an approval is refused, and says why', async () => {
      const { overseer } = fakeOverseer({ requests })
      const session = new SharingSession(sharing(overseer))
      session.start()
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requests: [requests[0]] }))
      overseer.approveAccessRequest.mockRejectedValueOnce(new Error('This request is no longer pending.'))
      overseer.listAccessRequests.mockClear()
      await expect(session.approve('alan', 'r1')).rejects.toThrow('This request is no longer pending.')
      expect(overseer.listAccessRequests).toHaveBeenCalledExactlyOnceWith('workspace')
    })

    it('denies a request for the workspace, which is then no longer listed', async () => {
      const { overseer } = fakeOverseer({ requests })
      const session = new SharingSession(sharing(overseer))
      session.start()
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requests: [requests[0]] }))
      await session.deny('alan', 'r1')
      expect(overseer.denyAccessRequest).toHaveBeenCalledExactlyOnceWith('alan', 'r1', 'workspace')
      expect(session.getSnapshot()).toMatchObject({ requests: [] })
    })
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

  it('drops what is shown for the way to ask once a reopen is refused, but not for a failure that may pass', async () => {
    vi.useFakeTimers()
    try {
      const { overseer, breakIt } = fakeOverseer({ collaborators: [grace], requests: [asking('r1', alan.profile, 'workspace')] })
      const session = new SharingSession(sharing(overseer))
      session.start()
      await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ status: 'ready', requests: [expect.anything()] }))

      overseer.getMetadata.mockRejectedValueOnce(new Error('The workspace couldn’t be reached.'))
      breakIt()
      await vi.advanceTimersByTimeAsync(1000)
      expect(session.getSnapshot()).toMatchObject({ status: 'ready', collaborators: [grace] })

      overseer.getMetadata.mockRejectedValueOnce(createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied))
      breakIt()
      await vi.advanceTimersByTimeAsync(1000)
      expect(session.getSnapshot()).toMatchObject({ status: 'failed', refused: true })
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
