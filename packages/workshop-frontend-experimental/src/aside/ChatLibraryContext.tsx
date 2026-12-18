import { createContext, useContext } from 'react'
import type { ChatLibrary } from './useChatLibrary'

/**
 * Shares the app frame's `useChatLibrary()` snapshot (outputs, connections, `hasGadgetUi`, and
 * `hasActionCard` capabilities) with child routes, a chat's (`ChatLibraryPicker` and `ChatPane`)
 * or a new chat's in a workspace (`ChatLibraryPicker`), avoiding duplicate workspace connection
 * scans and `listGatekeeperVendors()` fan-outs per chat.
 */
export const ChatLibraryContext = createContext<{ key: string; library: ChatLibrary } | null>(null)

/** Whose library it is: a chat's, or with no chat, its workspace's as it stands. */
export const chatLibraryKey = (workspaceId: string, chatId?: number) => (chatId === undefined ? workspaceId : `${workspaceId}/${chatId}`)

export const useSharedChatLibrary = (workspaceId: string, chatId?: number): ChatLibrary | undefined => {
  const shared = useContext(ChatLibraryContext)
  return shared?.key === chatLibraryKey(workspaceId, chatId) ? shared.library : undefined
}
