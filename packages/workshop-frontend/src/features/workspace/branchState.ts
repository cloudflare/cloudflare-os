import type {
  AiChatMetadata,
  ChatCodeBase,
  ChatMode,
  WorkpieceId,
  WorkpieceSummary,
} from '@gadgets/workshop-shared/api'

/** What the details rail's Branch card says about a chat's branch. */
export type BranchState = {
  mode: ChatMode
  /** Workpieces with proposed changes (`proposedChangeWorkpieces`). */
  changed: number
  /** The chat's pending gatekeeper actions (`pendingActions`). */
  actions: number
  /** Mainline has moved past one of the chat's pins, so a merge would come back stale. */
  behindMainline: boolean
}

/**
 * Whether a permanent gadget's head has moved past the mainline commit a pin includes. That is
 * the server's own staleness rule for a merge (see ChatGadgetPinState.mergedCommit), checked
 * before the merge is tried rather than after it comes back stale. A worktree's pin follows its
 * own accepted commit, which only the chat moves, so it is never behind.
 */
export const isBehindMainline = (
  codeBase: Pick<ChatCodeBase, 'pins'> | undefined,
  workpieces: ReadonlyMap<WorkpieceId, WorkpieceSummary>,
): boolean => (codeBase?.pins ?? []).some(pin => {
  const workpiece = workpieces.get(pin.gadgetId)
  return workpiece?.type === 'gadget' && workpiece.chatId === undefined &&
    workpiece.commitId !== undefined && workpiece.commitId !== pin.mergedCommit
})

export const branchStateOf = (
  chat: Pick<AiChatMetadata, 'mode' | 'proposedChangeWorkpieces' | 'pendingActions'>,
  codeBase: Pick<ChatCodeBase, 'pins'> | undefined,
  workpieces: ReadonlyMap<WorkpieceId, WorkpieceSummary>,
): BranchState => ({
  mode: chat.mode,
  changed: chat.proposedChangeWorkpieces?.length ?? 0,
  actions: chat.pendingActions ?? 0,
  behindMainline: isBehindMainline(codeBase, workpieces),
})
