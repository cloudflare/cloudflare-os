import { useMemo } from 'react'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { useChatOutline } from '@/chat/useChatSession'
import { useChatGatekeepers } from '@/connections/useChatGatekeepers'
import { useWorkspaceConnections } from '@/connections/useWorkspaceConnections'
import { useLibrary } from '@/library/OutputsFeedContext'
import { chatAsideItems, chatConnectionItems, connectionItems, withChatConnections, workspaceAsideItems, type AsideItem, type AsideRef } from './asideItems'
import type { BesideRef } from './useAsideNavigation'

export type ChatLibrary = {
  /**
   * What the page's workspace has made, most recent first (see `workspaceAsideItems`), and beside
   * a chat what its connections draw: the whole of each that draws, and each item the chat changed
   * (see `chatConnectionItems`).
   */
  items: AsideItem[]
  /**
   * What is known of anything that can be shown from the page, to describe the one shown: the
   * items, and what is not listed: the files sent in what has been loaded of a chat, every
   * connection it can see, and the workspace's own where the one shown is none of those, as a link
   * can name (see `connectionItems`).
   */
  known: AsideItem[]
  /** Everything the library has, as read, which the items of the workspace's are made from. */
  outputs: readonly OutputSummary[]
  /** The library is being read, or beside a chat, what its connections draw. */
  reading: boolean
  /** Why the library could not be read. */
  problem: string | undefined
  /** Reads it again after it could not be. */
  retry: (() => void) | undefined
}

const NONE: readonly OutputSummary[] = []

/**
 * What can be shown beside a chat, or beside its workspace's own page: what the workspace has
 * made, from the library the app keeps live, and beside a chat what its connections draw
 * (`useChatGatekeepers`). What a chat has made that the library does not have yet, and when it
 * last worked on what it shows, is taken from what has been loaded of the conversation. `shown`
 * is what is shown beside the chat, to be described.
 */
export const useChatLibrary = (beside: BesideRef | undefined, shown?: AsideRef): ChatLibrary => {
  const workspaceId = beside?.workspaceId
  const chatId = beside?.chatId
  // Its outline, and not all of it: this is read by the app's frame, which a word of a reply must not draw again.
  const snapshot = useChatOutline(workspaceId === undefined || chatId === undefined ? undefined : { workspaceId, chatId })
  const library = useLibrary()
  const outputs = library.status === 'ready' ? library.outputs : undefined
  // The connections the chat can see, read again as it shows signs of another or of a change to one:
  // the signs `ChatPane` reads them by, so that both are given the one listing.
  const seen = snapshot.status === 'ready' ? snapshot.gatekeepersSeen : ''
  const gatekeepers = useChatGatekeepers(workspaceId, chatId, seen)
  // The workspace's own, beside a chat, only while the chat's are listed without the connection
  // shown, as a link can name, as reading them asks every service of the workspace's.
  const unlisted = shown?.kind === 'connection' && gatekeepers?.some(({ id }) => id === shown.gatekeeperId) === false
  const workspaceConnections = useWorkspaceConnections(workspaceId ?? '', workspaceId !== undefined && chatId !== undefined && unlisted, seen)
  // The chat it is beside, where that chat's changes are on a branch of its own.
  const branch = snapshot.status === 'ready' && snapshot.mode === 'fork' ? chatId : undefined
  const fromChat = useMemo(() => {
    if (workspaceId === undefined || chatId === undefined) return []
    const draws = new Set(gatekeepers?.filter(({ hasGadgetUi }) => hasGadgetUi).map(({ id }) => id))
    return withChatConnections(
      chatAsideItems(workspaceId, chatId, snapshot, (gatekeeperId, named) => named || draws.has(gatekeeperId)),
      chatConnectionItems(workspaceId, gatekeepers ?? [], branch),
      gatekeepers && new Set(gatekeepers.map(({ id }) => id)),
    )
  }, [workspaceId, chatId, snapshot, gatekeepers, branch])
  const items = useMemo(
    () => (workspaceId === undefined ? [] : workspaceAsideItems(workspaceId, chatId, outputs ?? [], fromChat)),
    [workspaceId, chatId, outputs, fromChat],
  )
  // What describes anything shown: also the files the chat sent, and every connection it can see,
  // one of which is opened from the message it was sent with or a link, or the workspace's own for
  // one it cannot. An item of one is described as the whole is (`asideItemFor`), on the chat's branch.
  const known = useMemo(() => {
    if (workspaceId === undefined) return items
    const visible = gatekeepers ?? []
    const elsewhere = (workspaceConnections ?? []).filter(({ kind, id }) => kind === 'service' && !visible.some((gatekeeper) => gatekeeper.id === id))
    return [...items, ...fromChat.filter(({ kind }) => kind === 'file'), ...connectionItems(workspaceId, [...visible, ...elsewhere], branch)]
  }, [items, fromChat, workspaceId, gatekeepers, workspaceConnections, branch])
  const connectionsRead = chatId === undefined || gatekeepers?.every(({ hasGadgetUi }) => hasGadgetUi !== undefined) === true
  return {
    items,
    outputs: outputs ?? NONE,
    known,
    reading: beside !== undefined && (library.status === 'loading' || !connectionsRead),
    problem: library.status === 'failed' ? library.message : undefined,
    retry: library.status === 'failed' ? library.retry : undefined,
  }
}
