import { useSyncExternalStore } from 'react'
import { setSidebarHidden, useSidebarHidden } from '@/prefs/sidebarHidden'
import { useApi } from '@/rpc/ApiContext'
import { RecentChats } from './RecentChatsStore'
import { useRecentChatsContext } from './RecentChatsContext'
import { chatsWaitingOf, recentChatsOf, type RecentChat } from './recentChats'

const EMPTY = new RecentChats()

export type RecentChatsValue = {
  chats: RecentChat[]
  /** How many of the viewer's chats wait on someone, by workspace id (`chatsWaitingOf`). */
  waiting: ReadonlyMap<string, number>
  /** The account has said: with none listed, there are none. */
  known: boolean
  /** Mutes a chat for the viewer, or unmutes it, shown at once and put back if refused. Rejects with why. */
  setMuted: (chat: RecentChat, muted: boolean) => Promise<void>
  /** Takes a chat out of the sidebar on this device, until it waits on the viewer again. */
  hide: (chat: RecentChat) => void
}

/**
 * The viewer's recent chats across their workspaces, as the sidebar lists them (`recentChatsOf`),
 * from the account's tracked chats (`RecentChatsProvider`), whose heads say which work and which
 * wait, and what can be done to each from there.
 */
export const useRecentChats = (): RecentChatsValue => {
  const { api } = useApi()
  const store = useRecentChatsContext() ?? EMPTY
  const { threads, known } = useSyncExternalStore(store.subscribe, store.snapshot)
  const hidden = useSidebarHidden()

  return {
    chats: recentChatsOf(threads.values(), hidden, Date.now()),
    waiting: chatsWaitingOf(threads.values()),
    known,
    setMuted: async (chat, muted) => {
      const was = store.markChat(chat.workspaceId, chat.chatId, { notificationsEnabled: !muted, notificationsEnabledOverride: !muted })
      const overseer = api.openWorkspace(chat.workspaceId)
      try {
        await overseer.setChatNotificationsEnabled(chat.chatId, !muted)
      } catch (error) {
        store.restoreChat(chat.workspaceId, chat.chatId, was)
        throw error
      } finally {
        overseer[Symbol.dispose]()
      }
    },
    hide: (chat) => setSidebarHidden(chat.key, chat.lastActive.getTime()),
  }
}
