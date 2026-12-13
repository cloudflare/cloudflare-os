import type { ChatTimelineHead, UnreadThread, WaitingAsk } from '@gadgets/workshop-shared/api'
import type { PinnedChat } from '@/prefs/preferenceFields'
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
  /** The viewer pinned it to the top of the list. */
  pinned: boolean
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

const NO_RUNS: ReadonlySet<string> = new Set()

/**
 * The viewer's recent chats, across their workspaces, from the account's tracked chats (`threads`,
 * each with its head: its latest message, and whether it works or waits): what waits on someone,
 * and the chats the viewer takes part in active lately, all of them by when they were last active,
 * the latest first, so that what just happened in one, such as a new message, puts it at the top.
 * The viewer takes part in a chat they wrote in, have read some of, or asked to hear of. One the
 * viewer took out of the list (`hidden`, by key, at the time it was last active then) is left out
 * until it waits on a person again, after more has happened in it. A chat nothing was said in has
 * nothing to be listed by. The chats the viewer pinned (`pinned`, the latest pinned first) come
 * first, in that order, however long ago they were active, and the bound leaves them out; one the
 * threads do not have, such as one long left, which the account's snapshot leaves out, is drawn
 * from its pin, with its title as it was pinned and nothing of what happened in it. An agent's
 * run is never listed, however it stands: it is its agent's, and found there. The account sends
 * a run only while it waits on someone, marked (`ChatTimelineHead.agentRun`), to be counted by
 * `chatsWaitingOf`, and leaves the rest out; one it recorded before it marked them,
 * and one pinned, is left out by `runs` (by key, as far as they are known: `useAgentRuns`).
 */
export const recentChatsOf = (
  threads: Iterable<UnreadThread>,
  hidden: ReadonlyMap<string, number>,
  now: number,
  pinned: readonly PinnedChat[] = [],
  runs: ReadonlySet<string> = NO_RUNS,
): RecentChat[] => {
  const pinPlace = new Map(pinned.map(({ key }, index) => [key, index]))
  const found: RecentChat[] = []
  const seen = new Set<string>()
  for (const thread of threads) {
    const lastActive = thread.latestActivityAt
    const key = recentChatKey(thread.workspaceId, thread.chatId)
    const isPinned = pinPlace.has(key)
    if (!lastActive) continue
    // Seen either way, so that a run's pin does not draw it back.
    seen.add(key)
    if (thread.agentRun || runs.has(key)) continue
    const takesPart = thread.participated === true || thread.readThroughSequence >= 0 || thread.notificationsEnabledOverride === true
    if (!isPinned && !thread.waiting && !(takesPart && lastActive.getTime() >= now - RECENT_FOR)) continue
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
      pinned: isPinned,
      muted: thread.notificationsEnabledOverride === false,
      latest: ask
        ? { text: askWords(ask) }
        : thread.latestMessagePreview ? { text: plainLine(thread.latestMessagePreview), author: thread.latestAuthor } : undefined,
    })
  }
  for (const pin of pinned) {
    if (seen.has(pin.key) || hidden.has(pin.key) || runs.has(pin.key)) continue
    const at = pin.key.lastIndexOf(':')
    const chatId = Number(pin.key.slice(at + 1))
    if (at <= 0 || !Number.isInteger(chatId)) continue
    found.push({ workspaceId: pin.key.slice(0, at), chatId, key: pin.key, title: pin.title, lastActive: new Date(0), working: false, unread: false, pinned: true, muted: false })
  }
  const pinnedFirst = found.filter((chat) => chat.pinned).toSorted((a, b) => pinPlace.get(a.key)! - pinPlace.get(b.key)!)
  const rest = found
    .filter((chat) => !chat.pinned)
    .toSorted((a, b) => b.lastActive.getTime() - a.lastActive.getTime())
    .slice(0, MOST)
  return [...pinnedFirst, ...rest]
}

/**
 * How many of the viewer's tracked chats (`threads`) wait on someone, by workspace id: those people
 * had, and agents' runs (`UnreadThread.agentRun`), apart.
 */
export const chatsWaitingOf = (threads: Iterable<UnreadThread>): ReadonlyMap<string, { chats: number; runs: number }> => {
  const counts = new Map<string, { chats: number; runs: number }>()
  for (const { workspaceId, waiting, agentRun } of threads) {
    if (!waiting) continue
    const was = counts.get(workspaceId) ?? { chats: 0, runs: 0 }
    counts.set(workspaceId, agentRun ? { ...was, runs: was.runs + 1 } : { ...was, chats: was.chats + 1 })
  }
  return counts
}
