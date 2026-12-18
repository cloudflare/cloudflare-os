import { RpcTarget, type RpcStub } from 'capnweb'
import type { Overseer, WorkpieceSummary, WorkpiecesSubscriber } from '@gadgets/workshop-shared/api'

/** What deleting a chat takes with it besides the conversation (see `Overseer.deleteChat()`). */
export type ChatDeletionLosses = {
  /** Gadgets the chat made that nobody has accepted yet, which go entirely, by title. */
  newGadgets: string[]
  /** Gadgets already there with changes from the chat that nobody has accepted yet, by title. */
  unaccepted: string[]
  /** The chat's working copies of repositories, by title: deleted with it, accepted or not. */
  workingCopies: string[]
  /** Actions waiting for approval, which are turned down. */
  pendingActions: number
  /** The agent is at work in it, or paused on a decision, and is stopped. */
  agentWorking: boolean
}

// Kept in step with workshop-frontend-experimental's `chat/chatDeletion.ts` and
// `blocks/DeleteChatDialog.tsx`, which say "kept" where this says "accepted".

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
 * has it now: the gadgets and agent connections it made or changed that nobody accepted
 * (`AiChatMetadata.proposedChangeWorkpieces`), its working copies (worktrees, which go with it
 * accepted or not), the actions waiting for approval and whether its agent is at work. A gadget it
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
  const byId = new Map<number, { type: string, title: string, chatId?: number }>([
    ...workpieces.map(workpiece => [workpiece.id, workpiece] as const),
    ...agents.map(({ id, config }) => [id, { type: 'agent', title: config.displayName }] as const),
  ])
  const changed = (chat.proposedChangeWorkpieces ?? []).map(id => byId.get(id) ?? { type: 'gadget', title: '' })
  // A gadget the chat made is still its own, as a worktree always is (`GadgetSummary.chatId`).
  const isNew = (workpiece: { type: string, chatId?: number }) => workpiece.type === 'gadget' && workpiece.chatId === chatId
  return {
    newGadgets: changed.filter(isNew).map(({ title }) => title),
    unaccepted: changed.filter(workpiece => workpiece.type !== 'worktree' && !isNew(workpiece)).map(({ title }) => title),
    workingCopies: workpieces.filter(workpiece => workpiece.type === 'worktree' && workpiece.chatId === chatId).map(({ title }) => title),
    pendingActions: chat.pendingActions ?? 0,
    // Paused on a decision, such as a connection request, its turn ends with the chat too.
    agentWorking: chat.activeAgent !== undefined || chat.awaitingDecision === true,
  }
}

// "A", "A and B", "A, B and 2 more".
const names = (titles: readonly string[]) => {
  const named = titles.map(title => title || 'Untitled')
  if (named.length <= 2) return named.join(' and ')
  return `${named.slice(0, 2).join(', ')} and ${named.length - 2} more`
}

/** What deleting a chat takes with it besides the conversation, a line each, in the user's words. */
export const lossLines = ({ newGadgets, unaccepted, workingCopies, pendingActions, agentWorking }: ChatDeletionLosses): string[] => [
  ...(newGadgets.length > 0 ? [`${newGadgets.length === 1 ? 'New gadget' : 'New gadgets'} ${names(newGadgets)}, not accepted yet`] : []),
  ...(unaccepted.length > 0 ? [`Changes not yet accepted to ${names(unaccepted)}`] : []),
  ...(pendingActions > 0 ? [`${pendingActions === 1 ? '1 action' : `${pendingActions} actions`} waiting for approval (${pendingActions === 1 ? 'it won’t' : 'they won’t'} run)`] : []),
  ...(workingCopies.length > 0 ? [`Its working ${workingCopies.length === 1 ? 'copy' : 'copies'} of ${names(workingCopies)}, including accepted changes`] : []),
  ...(agentWorking ? ['The agent’s work in progress (it stops)'] : []),
]
