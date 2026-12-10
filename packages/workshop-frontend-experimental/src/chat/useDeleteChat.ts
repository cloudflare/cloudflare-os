import { usePreferences } from '@/prefs/UserPreferencesContext'
import { useApi } from '@/rpc/ApiContext'
import { setChatPinned } from '@/workspaces/pinnedChats'
import { recentChatKey } from '@/workspaces/recentChats'

/**
 * Deletes one of the workspace's chats, for everyone in it (`Overseer.deleteChat()`), and clears
 * any sidebar pin for it. Rejects with why it could not be. A conversation open on it hears of it
 * from the workspace, as it does when anyone else deletes it.
 */
export const useDeleteChat = (workspaceId: string) => {
  const { api } = useApi()
  const preferences = usePreferences()
  return async (chatId: number) => {
    const overseer = api.openWorkspace(workspaceId)
    try {
      await overseer.deleteChat(chatId)
      setChatPinned(preferences, { key: recentChatKey(workspaceId, chatId), title: '' }, false)
    } finally {
      overseer[Symbol.dispose]()
    }
  }
}
