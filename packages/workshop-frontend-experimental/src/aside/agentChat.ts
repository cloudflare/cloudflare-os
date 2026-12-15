import type { AiChatMetadata, ChatListOptions } from '@gadgets/workshop-shared/api'

/** The part of a workspace's Overseer this uses, and the lease that must be disposed. */
export type AgentChatOverseer = {
  listChats(options?: ChatListOptions): Promise<Pick<AiChatMetadata, 'id' | 'chatToken'>[]>
} & Disposable

/**
 * The chat of an agent's run that a gadget names by its token (`GadgetHost.openAgentChat`), read
 * from the workspace's runs as they are now: the run is made before its token is handed to the
 * gadget. Rejects where no run has it, as the gadget is told. The workspace is let go either way.
 */
export const findAgentChat = async (overseer: AgentChatOverseer, chatToken: string): Promise<number> => {
  try {
    const runs = await overseer.listChats({ kind: 'runs' })
    let run = runs.find((each) => each.chatToken === chatToken)
    if (!run) {
      const all = await overseer.listChats()
      run = all.find((each) => each.chatToken === chatToken)
    }


    if (!run) throw new Error('No such chat.')
    return run.id
  } finally {
    overseer[Symbol.dispose]()
  }
}
