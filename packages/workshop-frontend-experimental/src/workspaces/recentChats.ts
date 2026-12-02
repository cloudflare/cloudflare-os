import type { ChatTimelineHead, UnreadThread, WaitingAsk } from '@gadgets/workshop-shared/api'
import { plainLine } from './activity/WorkspaceActivity'

/** A chat as the sidebar lists it among the viewer's recent ones. */
export type RecentChat = {
  workspaceId: string
  chatId: number
  key: string
  title: string
  lastActive: Date
  /** It waits on a person: to approve an action, or to do something else, such as connect a service. */
  waiting?: 'approval' | 'action'
  /** Its agent is at work. */
  working: boolean
  /** It has messages the viewer has not read, and they hear of it. */
  unread: boolean
  /** The viewer muted it. */
  muted: boolean
  /** What it last said or, while it waits, what it asks, with who said it where that is known. */
  latest?: { text: string; author?: ChatTimelineHead['latestAuthor'] }
}

/** How far back a chat is recent. */
export const RECENT_FOR = 7 * 24 * 60 * 60_000
// The most the sidebar lists, whatever else is recent.
const MOST = 30

export const recentChatKey = (workspaceId: string, chatId: number) => `${workspaceId}:${chatId}`

const askWords = (ask: WaitingAsk) =>
  ask.type === 'connection' ? `Connect ${ask.vendorName} · ${plainLine(ask.reason)}` : ask.type === 'action' ? plainLine(ask.title) : `Fetch ${ask.url}`

/**
 * The viewer's recent chats, across their workspaces, from the account's tracked chats (`threads`,
 * each with its head: its latest message, and whether it works or waits): what waits on someone,
 * and the chats the viewer takes part in active lately, all of them by when they were last active,
 * the latest first, so that what just happened in one, such as a new message, puts it at the top.
 * The viewer takes part in a chat they wrote in, have read some of, or asked to hear of. One the
 * viewer took out of the list (`hidden`, by key, at the time it was last active then) is left out
 * until it waits on a person again, after more has happened in it. A chat nothing was said in has
 * nothing to be listed by.
 */
export const recentChatsOf = (threads: Iterable<UnreadThread>, hidden: ReadonlyMap<string, number>, now: number): RecentChat[] => {
  const found: RecentChat[] = []
  for (const thread of threads) {
    const lastActive = thread.latestActivityAt
    if (!lastActive) continue
    const takesPart = thread.participated === true || thread.readThroughSequence >= 0 || thread.notificationsEnabledOverride === true
    if (!thread.waiting && !(takesPart && lastActive.getTime() >= now - RECENT_FOR)) continue
    const key = recentChatKey(thread.workspaceId, thread.chatId)
    const hiddenAt = hidden.get(key)
    if (hiddenAt !== undefined && !(thread.waiting && lastActive.getTime() > hiddenAt)) continue
    const ask = thread.waiting?.ask
    found.push({
      workspaceId: thread.workspaceId,
      chatId: thread.chatId,
      key,
      title: thread.chatTitle,
      lastActive,
      waiting: thread.waiting?.kind,
      working: thread.working === true,
      unread: thread.unreadMessageCount > 0 && thread.notificationsEnabled !== false,
      muted: thread.notificationsEnabledOverride === false,
      latest: ask
        ? { text: askWords(ask) }
        : thread.latestMessagePreview ? { text: plainLine(thread.latestMessagePreview), author: thread.latestAuthor } : undefined,
    })
  }
  return found
    .toSorted((a, b) => b.lastActive.getTime() - a.lastActive.getTime())
    .slice(0, MOST)
}

/** How many of the viewer's tracked chats (`threads`) wait on someone, by workspace id. */
export const chatsWaitingOf = (threads: Iterable<UnreadThread>): ReadonlyMap<string, number> => {
  const counts = new Map<string, number>()
  for (const { workspaceId, waiting } of threads) if (waiting) counts.set(workspaceId, (counts.get(workspaceId) ?? 0) + 1)
  return counts
}
