import { RpcTarget, type RpcStub } from 'capnweb'
import type {
  AuthenticatedApi,
  ChatReadState,
  UnreadStateSubscriber,
  UnreadSummaryUpdate,
  UnreadThread,
  UserUnreadState,
  WorkspaceUnreadSummary,
} from '@gadgets/workshop-shared/api'
import { useAccountSubscription, type ApplyUpdate, type OpenSubscription } from './useAccountSubscription'

/** What the `"recent"` unread scope has delivered: the tracked chats and per-workspace totals. */
export type RecentChats = {
  /** Keyed by `recentChatKey()`. Updates add to the snapshot's newest 100, so this can hold more. */
  chats: ReadonlyMap<string, UnreadThread>
  /** Unread totals of each workspace with any, muted chats excluded. */
  unreadByWorkspace: ReadonlyMap<string, WorkspaceUnreadSummary>
}

export const recentChatKey = (workspaceId: string, chatId: number) => `${workspaceId}:${chatId}`

// The "recent" scope always sends heads; a bare read state would be another scope's.
const isThread = (chat: ChatReadState | UnreadThread): chat is UnreadThread => 'chatTitle' in chat

const withSummary = (recent: RecentChats, update: UnreadSummaryUpdate): RecentChats => {
  const unreadByWorkspace = new Map(recent.unreadByWorkspace)
  if (update.workspace.unreadMessageCount > 0) {
    unreadByWorkspace.set(update.workspace.workspaceId, update.workspace)
  } else {
    unreadByWorkspace.delete(update.workspace.workspaceId)
  }
  return { ...recent, unreadByWorkspace }
}

class Subscriber extends RpcTarget implements UnreadStateSubscriber {
  constructor(
    private readonly apply: ApplyUpdate<RecentChats>,
    private readonly released: () => void,
  ) {
    super()
  }
  async updated(state: UserUnreadState) {
    this.apply(() => ({
      chats: new Map(state.chats.filter(isThread)
        .map((chat) => [recentChatKey(chat.workspaceId, chat.chatId), chat])),
      unreadByWorkspace: new Map(state.workspaces.map((workspace) => [workspace.workspaceId, workspace])),
    }))
  }
  async summaryUpdated(summary: UnreadSummaryUpdate) {
    this.apply((previous) => previous && withSummary(previous, summary))
  }
  async chatUpdated(
    workspaceId: string, chatId: number, chat: ChatReadState | UnreadThread | null,
    summary: UnreadSummaryUpdate,
  ) {
    this.apply((previous) => {
      if (!previous) return previous
      const next = withSummary(previous, summary)
      const chats = new Map(next.chats)
      const key = recentChatKey(workspaceId, chatId)
      if (chat && isThread(chat)) chats.set(key, chat)
      else chats.delete(key)
      return { ...next, chats }
    })
  }
  [Symbol.dispose]() {
    this.released()
  }
}

const open: OpenSubscription<RecentChats> = (api, apply, released) =>
  api.subscribeToUnreadState('recent', new Subscriber(apply, released))

/**
 * The user's recent chats across every workspace, live, from a `"recent"` unread-state
 * subscription of its own. It sits beside UnreadStateBridge's rather than replacing it, because
 * that one's scope follows the open workspace, whose fresh read cursors the transcript's read
 * receipts depend on.
 */
export const useRecentChats = (api: RpcStub<AuthenticatedApi>) =>
  useAccountSubscription(api, open, 'Recent chats subscription failed:')
