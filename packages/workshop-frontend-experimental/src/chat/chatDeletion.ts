import { useCallback } from 'react'
import { RpcTarget, type RpcStub } from 'capnweb'
import type { Overseer, WorkpieceSummary, WorkpiecesSubscriber } from '@gadgets/workshop-shared/api'
import type { ChatDeletionLosses } from '@/blocks/DeleteChatDialog'
import { useApi } from '@/rpc/ApiContext'

// Kept in step with workshop-frontend's `features/chat-deletion/chatDeletion.ts`.

// Hears the workspace's workpieces until they have all been listed once.
class WorkpieceLister extends RpcTarget implements WorkpiecesSubscriber {
  #found = new Map<number, WorkpieceSummary>()
  constructor(private readonly done: (found: WorkpieceSummary[]) => void) {
    super()
  }

  entry(summary: WorkpieceSummary) {
    this.#found.set(summary.id, summary)
  }

  removed(id: number) {
    this.#found.delete(id)
  }

  ready() {
    this.done([...this.#found.values()])
  }
}

const listWorkpieces = async (overseer: RpcStub<Overseer>): Promise<WorkpieceSummary[]> => {
  let listed!: (found: WorkpieceSummary[]) => void
  let lost!: (error: unknown) => void
  const found = new Promise<WorkpieceSummary[]>((resolve, reject) => {
    listed = resolve
    lost = reject
  })
  const lease = await overseer.subscribeToWorkpieces(new WorkpieceLister(listed))
  try {
    // A connection lost before the list is done would otherwise leave it waiting for good.
    lease.onRpcBroken(lost)
    return await found
  } finally {
    lease[Symbol.dispose]()
  }
}

/**
 * What deleting the chat `chatId` would take with it besides the conversation, as the workspace
 * has it now: the gadgets and agent connections it made or changed that nobody kept
 * (`AiChatMetadata.proposedChangeWorkpieces`), its working copies (worktrees, which go with it
 * kept or not), the actions waiting for approval and whether its agent is at work. A gadget it
 * changed that is not listed is counted untitled.
 */
export const readChatDeletion = async (overseer: RpcStub<Overseer>, chatId: number): Promise<ChatDeletionLosses> => {
  const [chat, workpieces, agents] = await Promise.all([
    overseer.getChatMetadata(chatId),
    listWorkpieces(overseer),
    // An agent it proposed a connection for is named among its changes; use-only sessions can't list them.
    overseer.listAgentSpawners(chatId).catch(() => []),
  ])
  if (!chat) throw new Error('The chat has already been deleted.')
  const byId = new Map<number, { type: string; title: string; chatId?: number }>([
    ...workpieces.map((workpiece) => [workpiece.id, workpiece] as const),
    ...agents.map(({ id, config }) => [id, { type: 'agent', title: config.displayName }] as const),
  ])
  const changed = (chat.proposedChangeWorkpieces ?? []).map((id) => byId.get(id) ?? { type: 'gadget', title: '' })
  // A gadget the chat made is still its own, as a worktree always is (`GadgetSummary.chatId`).
  const isNew = (workpiece: { type: string; chatId?: number }) => workpiece.type === 'gadget' && workpiece.chatId === chatId
  return {
    newGadgets: changed.filter(isNew).map(({ title }) => title),
    unkept: changed.filter((workpiece) => workpiece.type !== 'worktree' && !isNew(workpiece)).map(({ title }) => title),
    workingCopies: workpieces.filter((workpiece) => workpiece.type === 'worktree' && workpiece.chatId === chatId).map(({ title }) => title),
    pendingActions: chat.pendingActions ?? 0,
    // Paused on a decision, such as a connection request, its turn ends with the chat too.
    agentWorking: chat.activeAgent !== undefined || chat.awaitingDecision === true,
  }
}

/**
 * Reads what deleting one of the workspace's chats would take with it (`readChatDeletion`), over a
 * connection of its own each time. Stable for the workspace and connection: while the connection
 * is being made again it waits, and the new one gives a new reader, to read again with.
 */
export const useReadChatDeletion = (workspaceId: string) => {
  const { api, reconnecting } = useApi()
  return useCallback(async (chatId: number): Promise<ChatDeletionLosses> => {
    // Nothing is read over the lost connection, which could only fail: it says it is checking.
    if (reconnecting) return new Promise(() => {})
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId)
    try {
      return await readChatDeletion(overseer, chatId)
    } finally {
      overseer[Symbol.dispose]()
    }
  }, [api, workspaceId, reconnecting])
}

/** Reads what deleting the chat would take with it (`useReadChatDeletion`), stable for the chat: the dialog reads again whenever this changes. */
export const useChatDeletionLosses = (workspaceId: string, chatId: number) => {
  const read = useReadChatDeletion(workspaceId)
  return useCallback(() => read(chatId), [read, chatId])
}
