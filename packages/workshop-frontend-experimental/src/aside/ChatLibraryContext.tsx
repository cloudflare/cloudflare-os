import { createContext, useContext } from 'react'
import type { ChatLibrary } from './useChatLibrary'

/**
 * Shares the app frame's `useChatLibrary()` snapshot (outputs, connections, `hasGadgetUi`, and
 * `hasActionCard` capabilities) with child chat routes (`ChatLibraryPicker` and `ChatPane`),
 * avoiding duplicate workspace connection scans and `listGatekeeperVendors()` fan-outs per chat.
 */
export const ChatLibraryContext = createContext<{ key: string; library: ChatLibrary } | null>(null)

export const chatLibraryKey = (workspaceId: string, chatId: number) => `${workspaceId}/${chatId}`

export const useSharedChatLibrary = (workspaceId: string, chatId: number): ChatLibrary | undefined => {
  const shared = useContext(ChatLibraryContext)
  return shared?.key === chatLibraryKey(workspaceId, chatId) ? shared.library : undefined
}
