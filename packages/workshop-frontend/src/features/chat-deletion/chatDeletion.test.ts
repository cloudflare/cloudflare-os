import { describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AiChatMetadata, Overseer, WorkpieceSummary, WorkpiecesSubscriber } from '@gadgets/workshop-shared/api'
import { lossLines, readChatDeletion, type ChatDeletionLosses } from './chatDeletion'

const gadget = (id: number, title: string, chatId?: number): WorkpieceSummary => ({ id, type: 'gadget', title, ...(chatId === undefined ? {} : { chatId }) })
const worktree = (id: number, title: string, chatId: number): WorkpieceSummary =>
  ({ id, type: 'worktree', title, chatId, pinBase: 'a', headCommit: 'a', baseCommit: 'a' }) as unknown as WorkpieceSummary

const fakeOverseer = (chat: Partial<AiChatMetadata> | undefined, workpieces: WorkpieceSummary[], agents: { id: number, config: { displayName: string } }[] = []) => {
  const dispose = vi.fn<() => void>()
  const overseer = {
    getChatMetadata: async () => chat && { id: 7, title: 'Chat', started: new Date(0), lastActive: new Date(0), mode: 'review', ...chat },
    listAgentSpawners: async () => agents,
    subscribeToWorkpieces: async (subscriber: WorkpiecesSubscriber) => {
      for (const workpiece of workpieces) subscriber.entry(workpiece)
      subscriber.ready()
      return { [Symbol.dispose]: dispose }
    },
  } as unknown as RpcStub<Overseer>
  return { overseer, dispose }
}

const NOTHING: ChatDeletionLosses = { newGadgets: [], unaccepted: [], workingCopies: [], pendingActions: 0, agentWorking: false }

describe('readChatDeletion', () => {
  it('names what deleting the chat takes with it, and lets the workpiece list go', async () => {
    const { overseer, dispose } = fakeOverseer(
      { proposedChangeWorkpieces: [1, 2, 4, 5, 9], pendingActions: 2, activeAgent: { type: 'agent', id: 'm', name: 'Model' } as AiChatMetadata['activeAgent'] },
      [gadget(1, 'Budget'), gadget(2, 'Trip planner', 7), gadget(3, 'Untouched'), worktree(5, 'cloudflare-os', 7), worktree(6, 'other repo', 8)],
      [{ id: 4, config: { displayName: 'Research bot' } }],
    )

    expect(await readChatDeletion(overseer, 7)).toEqual({
      newGadgets: ['Trip planner'],
      unaccepted: ['Budget', 'Research bot', ''],
      workingCopies: ['cloudflare-os'],
      pendingActions: 2,
      agentWorking: true,
    })
    expect(dispose).toHaveBeenCalledOnce()
  })

  it('counts a turn paused on a decision, such as a connection request, as the agent’s work', async () => {
    const { overseer } = fakeOverseer({ awaitingDecision: true }, [])

    expect((await readChatDeletion(overseer, 7)).agentWorking).toBe(true)
  })

  it('says so when the chat is already gone', async () => {
    await expect(readChatDeletion(fakeOverseer(undefined, []).overseer, 7)).rejects.toThrow('The chat has already been deleted.')
  })
})

describe('lossLines', () => {
  it('says each thing that goes with the chat in plain words', () => {
    expect(lossLines({ newGadgets: ['Notes'], unaccepted: ['Budget', 'Trip', 'Packing'], workingCopies: ['a', 'b'], pendingActions: 1, agentWorking: true })).toEqual([
      'New gadget Notes, not accepted yet',
      'Changes not yet accepted to Budget, Trip and 1 more',
      '1 action waiting for approval (it won’t run)',
      'Its working copies of a and b, including accepted changes',
      'The agent’s work in progress (it stops)',
    ])
    expect(lossLines(NOTHING)).toEqual([])
  })
})
