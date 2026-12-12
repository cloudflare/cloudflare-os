import { describe, expect, it, vi } from 'vitest'
import type { AiChatAuthorInfo, CollaboratorInfo, LinkAccess, LinkPolicyInfo, Overseer, WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import { SharingSession, type SharingOverseer, type SharingSource } from './SharingSession'
import type { ShareTarget } from './sharingRules'

const ada: AiChatAuthorInfo = { type: 'user', id: 'ada', name: 'Ada' }
const grace: CollaboratorInfo = {
  profile: { type: 'user', id: 'grace', name: 'Grace' },
  grants: [{ grant: { gadgetId: 3 }, via: 'invite', invitedBy: 'ada', created: new Date(0) }],
  access: { role: 'use', gadgetIds: [3] },
}
const policy = (target: LinkPolicyInfo['target'], access: LinkAccess): LinkPolicyInfo => ({ target, access, updated: new Date(0) })

const fakeOverseer = ({ collaborators = [] as CollaboratorInfo[], link = undefined as LinkAccess | undefined, metadata = {} as Partial<WorkspaceMetadata> } = {}) => {
  let people = collaborators
  let broken: ((error: unknown) => void) | undefined
  const overseer = {
    getMetadata: vi.fn<Overseer['getMetadata']>(async () => ({ id: 'ws', title: 'Engineering', ...metadata })),
    listCollaborators: vi.fn<Overseer['listCollaborators']>(async () => people),
    listObserverRequirements: vi.fn<Overseer['listObserverRequirements']>(async () => []),
    addCollaborator: vi.fn<Overseer['addCollaborator']>(async (username) => {
      if (username !== 'grace') return null
      people = [...people, grace]
      return grace
    }),
    changeCollaboratorAccess: vi.fn<Overseer['changeCollaboratorAccess']>(async () => []),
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
    onRpcBroken: (callback: (error: unknown) => void) => { broken = callback },
    [Symbol.dispose]: vi.fn<() => void>(),
  } satisfies SharingOverseer
  return { overseer, breakIt: () => broken?.(new Error('restarted')) }
}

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
  it('reads only who it is shared with for a page that lists them', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession({ open: () => overseer })
    session.start()
    expect((await ready(session)).collaborators).toEqual([grace])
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
  })

  it('reads what whoever it is shared with must have access to', async () => {
    const { overseer } = fakeOverseer()
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await vi.waitFor(() => expect(session.getSnapshot()).toMatchObject({ requirements: [], vendors: [] }))
    expect(overseer.listObserverRequirements).toHaveBeenCalledExactlyOnceWith({ gadgetId: 3 })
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
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    await session.changeAccess('grace', 'view')
    expect(overseer.changeCollaboratorAccess).toHaveBeenLastCalledWith('grace', 3, 'view')
    await session.changeAccess('grace', 'use')
    expect(overseer.changeCollaboratorAccess).toHaveBeenLastCalledWith('grace', 3, 'use')
    const reads = overseer.listCollaborators.mock.calls.length
    overseer.changeCollaboratorAccess.mockRejectedValueOnce(new Error('refused'))
    await expect(session.changeAccess('grace', 'view')).rejects.toThrow('refused')
    expect(overseer.listCollaborators).toHaveBeenCalledTimes(reads + 1)
  })

  it('removes someone at once, reading the people again', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession(sharing(overseer))
    session.start()
    await ready(session)
    await session.remove('grace')
    expect(overseer.removeCollaborator).toHaveBeenCalledExactlyOnceWith('grace', undefined)
    expect((await ready(session)).collaborators).toEqual([])
  })

  it('takes someone off a shared gadget alone', async () => {
    const { overseer } = fakeOverseer({ collaborators: [grace] })
    const session = new SharingSession(sharing(overseer, BUDGET))
    session.start()
    await ready(session)
    await session.remove('grace')
    expect(overseer.removeCollaborator).toHaveBeenCalledExactlyOnceWith('grace', 3)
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

  it('sets the workspace’s own link to join it', async () => {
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
})
