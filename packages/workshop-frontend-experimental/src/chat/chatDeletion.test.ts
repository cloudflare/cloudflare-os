import { describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AiChatMetadata, Overseer, WorkpieceSummary, WorkpiecesSubscriber } from '@gadgets/workshop-shared/api'
import { readChatDeletion } from './chatDeletion'

const gadget = (id: number, title: string, chatId?: number): WorkpieceSummary =>
  ({ id, type: 'gadget', title, ...(chatId === undefined ? {} : { chatId }) }) as WorkpieceSummary
const worktree = (id: number, title: string, chatId: number): WorkpieceSummary =>
  ({ id, type: 'worktree', title, chatId, pinBase: 'a', headCommit: 'a', baseCommit: 'a' }) as unknown as WorkpieceSummary

const fakeOverseer = (chat: Partial<AiChatMetadata> | undefined, workpieces: WorkpieceSummary[], agents: { id: number; config: { displayName: string } }[] = []) => {
  const dispose = vi.fn<() => void>()
  const overseer = {
    getChatMetadata: async () => chat && { id: 7, title: 'Chat', started: new Date(0), lastActive: new Date(0), mode: 'review', ...chat },
    listAgentSpawners: async () => agents,
    subscribeToWorkpieces: async (subscriber: WorkpiecesSubscriber) => {
      // As the server: every workpiece, then ready, which may come before the lease.
      for (const workpiece of workpieces) subscriber.entry(workpiece)
      subscriber.ready()
      return { [Symbol.dispose]: dispose }
    },
  } as unknown as RpcStub<Overseer>
  return { overseer, dispose }
}

describe('readChatDeletion', () => {
  it('names what deleting the chat takes with it, and lets the workpiece list go', async () => {
    const { overseer, dispose } = fakeOverseer(
      { proposedChangeWorkpieces: [1, 2, 4, 5, 9], pendingActions: 3, activeAgent: { type: 'agent', id: 'm', name: 'Model' } as AiChatMetadata['activeAgent'] },
      [gadget(1, 'Budget'), gadget(2, 'Trip planner', 7), gadget(3, 'Untouched'), worktree(5, 'cloudflare-os', 7), worktree(6, 'other repo', 8)],
      [{ id: 4, config: { displayName: 'Research bot' } }],
    )

    expect(await readChatDeletion(overseer, 7)).toEqual({
      // A worktree it changed is a working copy, not a gadget; one it made is new; an agent is named; one not listed is counted untitled.
      newGadgets: ['Trip planner'],
      unkept: ['Budget', 'Research bot', ''],
      workingCopies: ['cloudflare-os'],
      pendingActions: 3,
      agentWorking: true,
    })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('lists a working copy whose changes were all kept, as it goes with the chat', async () => {
    const { overseer } = fakeOverseer({}, [worktree(5, 'cloudflare-os', 7)])

    expect(await readChatDeletion(overseer, 7)).toEqual({ newGadgets: [], unkept: [], workingCopies: ['cloudflare-os'], pendingActions: 0, agentWorking: false })
  })

  it('counts a turn paused on a decision, such as a connection request, as the agent’s work', async () => {
    const { overseer } = fakeOverseer({ awaitingDecision: true }, [])

    expect((await readChatDeletion(overseer, 7)).agentWorking).toBe(true)
  })

  it('says so when the chat is already gone', async () => {
    const { overseer } = fakeOverseer(undefined, [])

    await expect(readChatDeletion(overseer, 7)).rejects.toThrow('The chat has already been deleted.')
  })
})
