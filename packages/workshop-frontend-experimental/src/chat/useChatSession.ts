import { useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import type { ChatCode, ChatCodeSnapshot } from './code/ChatCode'
import type { ChatSession, ChatSnapshot } from './ChatSession'
import { useChatSessions } from './ChatSessionsContext'

/** What can be asked of a chat. Each is stable for the life of the session. */
export type ChatActions = Pick<
  ChatSession,
  'send' | 'listCommands' | 'dismissSendError' | 'stopAgent' | 'loadEarlier' | 'retry' | 'approveAction' | 'rejectAction' | 'denyConnection' | 'alwaysApprove' | 'approveWebFetches' | 'denyWebFetch' | 'setHookEnabled' | 'rename' | 'markUnreadFrom' | 'keepChanges' | 'discardChanges' | 'attachmentContent' | 'messageFiles' | 'compactionSummary' | 'markRead' | 'view' | 'rawMessage' | 'setMode' | 'keepAlways' | 'denyActions' | 'rejectActions' | 'showPreviewsOf'
>

const LOADING: ChatSnapshot = { status: 'loading' }
const CODE_LOADING: ChatCodeSnapshot = { status: 'loading' }
const noSubscription = () => () => {}
const codeLoading = () => CODE_LOADING

/**
 * One chat, live, while the calling component is mounted: its session is shared with whoever else
 * shows the same chat (`ChatSessions`). Nothing, for no chat.
 */
const useHeldSession = (chat: { workspaceId: string; chatId: number } | undefined) => {
  const sessions = useChatSessions()
  const session = chat && sessions.get(chat.workspaceId, chat.chatId)
  useEffect(() => session && sessions.hold(session), [sessions, session])
  return session
}

/** One chat, live, and what can be asked of it. */
export const useChatSession = (workspaceId: string, chatId: number): { chat: ChatSnapshot; actions: ChatActions } => {
  const session = useHeldSession({ workspaceId, chatId })!
  const chat = useSyncExternalStore(session.subscribe, session.getSnapshot)
  return { chat, actions: session }
}

const OUTLINE = ['title', 'items', 'pinned', 'mode', 'agentActive', 'gatekeepersSeen'] as const

/**
 * What of a chat outlasts a word of its reply: its rows, what it is called, how its changes are
 * kept, whether its agent is at work, and the signs of its connections (`gatekeepersSeen`), the
 * turn's included, so that its listing is the one the chat itself reads. Not what is being
 * written, which is new many times a second.
 */
export type ChatOutline =
  | Exclude<ChatSnapshot, { status: 'ready' }>
  | Pick<Extract<ChatSnapshot, { status: 'ready' }>, 'status' | (typeof OUTLINE)[number]>

/** `now`'s outline, which is `was` itself where nothing of it has changed, so that it can be compared. */
export const chatOutline = (was: ChatOutline, now: ChatSnapshot): ChatOutline => {
  if (now.status !== 'ready') return now
  if (was.status === 'ready' && OUTLINE.every((part) => was[part] === now[part])) return was
  const { status, title, items, pinned, mode, agentActive, gatekeepersSeen } = now
  return { status, title, items, pinned, mode, agentActive, gatekeepersSeen }
}

/**
 * A chat's outline, live (`ChatOutline`), for whoever shows something of it outside the
 * conversation: the app's frame, with the sidebar and all that is beside the page in it, which is
 * then drawn again when a message arrives, and not for every word of one being written, as it
 * would be over the chat's whole snapshot. Loading, for no chat.
 */
export const useChatOutline = (chat: { workspaceId: string; chatId: number } | undefined): ChatOutline => {
  const session = useHeldSession(chat)
  // The last one given, which is given again for as long as it holds.
  const [held] = useState<{ outline: ChatOutline }>(() => ({ outline: LOADING }))
  const read = useCallback(() => (held.outline = chatOutline(held.outline, session ? session.getSnapshot() : LOADING)), [held, session])
  return useSyncExternalStore(session?.subscribe ?? noSubscription, read)
}

/**
 * A chat's code, live (`ChatCode`), while the calling component is mounted, and the way to edit it.
 * Loading, with nothing to edit it by, until it has been read, and for no chat.
 */
export const useChatCode = (chat: { workspaceId: string; chatId: number } | undefined): { code: ChatCodeSnapshot; edits: ChatCode | undefined } => {
  const session = useHeldSession(chat)
  const [held, setHeld] = useState<{ session: ChatSession; code: ChatCode }>()
  useEffect(() => {
    if (!session) return
    const { code, release } = session.holdCode()
    setHeld({ session, code })
    return () => {
      release()
      setHeld(undefined)
    }
  }, [session])
  const code = held?.session === session ? held?.code : undefined
  const snapshot = useSyncExternalStore(code?.subscribe ?? noSubscription, code?.getSnapshot ?? codeLoading)
  return { code: snapshot, edits: code }
}
