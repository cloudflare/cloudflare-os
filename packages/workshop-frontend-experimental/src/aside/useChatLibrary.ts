import { useMemo } from 'react'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { useChatOutline } from '@/chat/useChatSession'
import { useConnectionPreviews } from '@/connections/useConnectionPreviews'
import { useWorkspaceConnections } from '@/connections/useWorkspaceConnections'
import { useLibrary } from '@/library/OutputsFeedContext'
import { actedThrough, chatAsideItems, connectionsSeen, distinctConnections, withConnections, workspaceAsideItems, type AsideItem } from './asideItems'
import type { BesideRef } from './useAsideNavigation'

export type ChatLibrary = {
  /**
   * What the page's workspace has made, most recent first (see `workspaceAsideItems`), and beside
   * a chat the connections of the workspace that draw what they reach (see `withConnections`).
   */
  items: AsideItem[]
  /**
   * What is known of anything that can be shown from the page, to describe the one shown: the
   * items, and the files sent in what has been loaded of a chat, which are not listed.
   */
  known: AsideItem[]
  /** Everything the library has, as read, which the items of the workspace's are made from. */
  outputs: readonly OutputSummary[]
  /** The library is being read. */
  reading: boolean
  /** Why the library could not be read. */
  problem: string | undefined
  /** Reads it again after it could not be. */
  retry: (() => void) | undefined
}

const NONE: readonly OutputSummary[] = []

/**
 * What can be shown beside a chat, or beside its workspace's own page: what the workspace has
 * made, from the library the app keeps live. What a chat has made that the library
 * does not have yet is taken from what has been loaded of the conversation.
 */
export const useChatLibrary = (beside: BesideRef | undefined): ChatLibrary => {
  const workspaceId = beside?.workspaceId
  const chatId = beside?.chatId
  // Its outline, and not all of it: this is read by the app's frame, which a word of a reply must not draw again.
  const snapshot = useChatOutline(workspaceId === undefined || chatId === undefined ? undefined : { workspaceId, chatId })
  const library = useLibrary()
  const outputs = library.status === 'ready' ? library.outputs : undefined
  // The workspace's connections, beside a chat, read again when the chat has seen another made.
  const connections = useWorkspaceConnections(workspaceId ?? '', workspaceId !== undefined && chatId !== undefined, connectionsSeen(snapshot))
  // Those to its services, one for each thing reached, any of which may draw it.
  const services = useMemo(() => distinctConnections((connections ?? []).filter(({ kind }) => kind === 'service')), [connections])
  // Asked whether they do, with whatever the chat's actions go through, which may be one made
  // since the workspace's were read.
  const acted = useMemo(() => actedThrough(snapshot), [snapshot])
  const asked = useMemo(() => [...new Set([...acted, ...services.map(({ id }) => id)])].toSorted((a, b) => a - b), [acted, services])
  const previews = useConnectionPreviews(workspaceId, asked)
  const drawn = useMemo(
    () => (workspaceId === undefined || chatId === undefined ? [] : chatAsideItems(workspaceId, chatId, snapshot, (gatekeeperId, named) => named || previews.has(gatekeeperId))),
    [workspaceId, chatId, snapshot, previews],
  )
  // Each drawn with its service's logo, once the workspace's connections are read.
  const fromChat = useMemo(() => drawn.map((item) => {
    if (item.kind !== 'connection') return item
    const service = connections?.find(({ id }) => id === item.connection.gatekeeperId)?.service
    return service ? { ...item, connection: { ...item.connection, service } } : item
  }), [drawn, connections])
  // The chat it is beside, where that chat's changes are on a branch of its own.
  const branch = snapshot.status === 'ready' && snapshot.mode === 'fork' ? chatId : undefined
  const withConnected = useMemo(
    () => (workspaceId === undefined ? fromChat : withConnections(workspaceId, fromChat, services.filter(({ id }) => previews.has(id)), branch)),
    [workspaceId, fromChat, services, previews, branch],
  )
  const items = useMemo(
    () => (workspaceId === undefined ? [] : workspaceAsideItems(workspaceId, chatId, outputs ?? [], withConnected)),
    [workspaceId, chatId, outputs, withConnected],
  )
  const known = useMemo(() => [...items, ...fromChat.filter(({ kind }) => kind === 'file')], [items, fromChat])
  return {
    items,
    outputs: outputs ?? NONE,
    known,
    reading: beside !== undefined && library.status === 'loading',
    problem: library.status === 'failed' ? library.message : undefined,
    retry: library.status === 'failed' ? library.retry : undefined,
  }
}
