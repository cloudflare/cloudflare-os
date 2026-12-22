import { useState } from 'react'
import { isAgentRun } from '@gadgets/workshop-shared/api'
import { DeleteChat } from '@/chat/DeleteChat'
import { useChatNotifications } from '@/chat/useChatNotifications'
import { useDevMode } from '@/hooks/useDevMode'
import { useChatFavorites } from '@/prefs/chatFavorites'
import { useApi } from '@/rpc/ApiContext'
import { attentionOf, reviewsOf, workingOf } from './activity/overview'
import { useUnreadPreviews } from './activity/useUnreadPreviews'
import type { useWorkspaceActivity } from './activity/useWorkspaceActivity'
import { ChatListView } from './ChatListView'
import { chatStatesOf, type FailedRun } from './chatStates'
import type { WorkspaceChatsState } from './useWorkspaceChats'

export type WorkspaceChatListProps = {
  workspaceId: string
  /** The chats people have in it, as `useWorkspaceChats` keeps them. */
  chats: WorkspaceChatsState
  onOpenChat: (chat: { id: number; title: string }) => void
  /** A chat's address, for its row to link to so that it can be opened in another tab. */
  chatHref?: (chatId: number) => string
  /** The viewer may build in the workspace, and so has a read state and decides what waits. */
  builds?: boolean
  /** The chats waiting on a person, by id: stopped on a decision, or with an action waiting. */
  waiting?: ReadonlySet<number>
  /** The workspace's activity, which its page holds: what waits on a decision, and who wrote what in each chat. */
  activity?: ReturnType<typeof useWorkspaceActivity>
  /** The agents whose latest run failed, as the page reads its agents. */
  failed?: readonly FailedRun[]
  /** Marks everything in the workspace read, while anything is. */
  onMarkRead?: () => Promise<void>
  /** Starts a chat in the workspace. */
  onNewChat: () => void
}

/**
 * A workspace's Chats tab (`ChatListView`), from the chats people have in it (`chats`), its
 * agents' runs and its activity (what waits, and who wrote what in each), its agents' failed runs,
 * the viewer's read state and the chats they starred. Whoever builds in the workspace deletes a
 * chat from its row, asked as its settings ask (`DeleteChat`).
 */
export const WorkspaceChatList = ({ workspaceId, chats, onOpenChat, chatHref, builds = false, waiting, activity, failed = [], onMarkRead, onNewChat }: WorkspaceChatListProps) => {
  const { user } = useApi()
  const devMode = useDevMode()
  const notifications = useChatNotifications(workspaceId, builds)
  const favorites = useChatFavorites(workspaceId)
  // The chat asked about, kept while its question closes.
  const [deleting, setDeleting] = useState<{ chat: { id: number; title: string }; open: boolean }>()
  const ready = activity?.state.status === 'ready' ? activity.state : undefined
  // People's chats as `chats` keeps them, and the agents' runs as the activity reads them.
  const all = chats.status === 'ready' ? [...chats.chats, ...(ready?.chats.filter(isAgentRun) ?? [])] : []

  const attention = builds && ready ? attentionOf(ready) : []
  const reviews = builds ? reviewsOf(all) : []
  const states = chatStatesOf({ attention, failed: builds ? failed : [], reviews, working: workingOf(all) })
  const unreadOf = (id: number) => (builds ? notifications.rows.get(id)?.unreadMessageCount ?? 0 : 0)
  const unread = all.filter(({ id }) => unreadOf(id) > 0).map(({ id }) => `${id}:${unreadOf(id)}`).join(',')
  const previews = useUnreadPreviews(workspaceId, unread)
  // Who started a chat, or else who last wrote in it, while its first messages are read.
  const starters = new Map([...(ready?.askers ?? []), ...(ready?.starters ?? [])])

  return (
    <>
      <ChatListView
        status={chats.status === 'failed' ? { status: 'failed', message: chats.message } : { status: chats.status }}
        chats={all}
        states={states}
        unreadOf={unreadOf}
        starters={starters}
        latest={ready?.latest ?? new Map()}
        asks={ready?.asks}
        previews={previews}
        favorites={favorites}
        viewerId={user.id}
        showsCost={devMode}
        waiting={waiting}
        onOpenChat={onOpenChat}
        onDeleteChat={builds ? (chat) => setDeleting({ chat, open: true }) : undefined}
        chatHref={chatHref}
        onMarkRead={onMarkRead}
        onNewChat={onNewChat}
      />
      {deleting && (
        <DeleteChat
          key={deleting.chat.id}
          workspaceId={workspaceId}
          chatId={deleting.chat.id}
          title={deleting.chat.title}
          open={deleting.open}
          onOpenChange={(open) => setDeleting({ chat: deleting.chat, open })}
          // A star is kept on this device, and would otherwise outlast its chat.
          onDeleted={() => { if (favorites.has(deleting.chat.id)) favorites.toggle(deleting.chat.id) }}
          onOpenChat={() => onOpenChat(deleting.chat)}
        />
      )}
    </>
  )
}
