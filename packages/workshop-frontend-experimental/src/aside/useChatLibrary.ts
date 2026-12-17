import { useMemo } from 'react'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { useChatOutline } from '@/chat/useChatSession'
import { useConnectionCapabilities } from '@/connections/useConnectionPreviews'
import { useWorkspaceConnections } from '@/connections/useWorkspaceConnections'
import type { WorkspaceConnection } from '@/connections/workspaceConnections'
import { useLibrary } from '@/library/OutputsFeedContext'
import { actedThrough, chatAsideItems, connectionItems, connectionsSeen, drawnWith, listedBesideChat, workspaceAsideItems, type AsideItem } from './asideItems'
import type { BesideRef } from './useAsideNavigation'

export type ChatLibrary = {
  /**
   * What the page's workspace has made, most recent first (see `workspaceAsideItems`), and beside
   * a chat what a change of that chat's waits on through a connection (see `listedBesideChat`).
   */
  items: AsideItem[]
  /**
   * What is known of anything that can be shown from the page, to describe the one shown: the
   * items, and what is not listed: the files sent in what has been loaded of a chat, what it
   * changed there, and the workspace's connections (see `connectionItems`).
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
  /** The chat's workspace connections as read for this library, shared with `ChatPane` to avoid duplicate scans. */
  connections: readonly WorkspaceConnection[] | undefined
  /** Connections whose gatekeeper supplies a sidebar UI (`hasGadgetUi`), from the single cached `describe()` pass. */
  previews: ReadonlySet<number>
  /** Connections whose gatekeeper renders approval cards on demand (`hasActionCard`). */
  actionCards: ReadonlySet<number>
  /** Connections whose `describe()` capability check has settled (or exhausted retries). */
  settledCapabilities: ReadonlySet<number>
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
  // The workspace's connections, beside a chat, read again when the chat has seen another made:
  // they say how one shown beside it is drawn and where it is.
  const connections = useWorkspaceConnections(workspaceId ?? '', workspaceId !== undefined && chatId !== undefined, connectionsSeen(snapshot))
  // The connections the chat's actions go through, which may draw what they reach or render cards.
  const acted = useMemo(() => actedThrough(snapshot), [snapshot])
  const { previews, actionCards, settled: settledCapabilities } = useConnectionCapabilities(workspaceId, acted)
  const drawn = useMemo(
    () => (workspaceId === undefined || chatId === undefined ? [] : chatAsideItems(workspaceId, chatId, snapshot, (gatekeeperId, named) => named || previews.has(gatekeeperId))),
    [workspaceId, chatId, snapshot, previews],
  )
  // Each drawn with its service's logo, once the workspace's connections are read.
  const fromChat = useMemo(() => drawnWith(drawn, connections), [drawn, connections])
  const liveLooks = snapshot.status === 'ready' ? snapshot.workpieceLooks : undefined
  // Listed with what the workspace made: of the chat's connections, only what a change waits on.
  const items = useMemo(
    () => (workspaceId === undefined ? [] : workspaceAsideItems(workspaceId, chatId, outputs ?? [], listedBesideChat(fromChat), liveLooks)),
    [workspaceId, chatId, outputs, fromChat, liveLooks],
  )

  // The chat it is beside, where that chat's changes are on a branch of its own.
  const branch = snapshot.status === 'ready' && snapshot.mode === 'fork' ? chatId : undefined
  // What describes anything shown: also what the chat changed and sent, and the workspace's
  // connections, one of which is opened from the message it was sent with.
  const known = useMemo(
    () => [
      ...items,
      ...fromChat.filter(({ kind }) => kind !== 'output'),
      ...(workspaceId === undefined ? [] : connectionItems(workspaceId, (connections ?? []).filter(({ kind }) => kind === 'service'), branch)),
    ],
    [items, fromChat, workspaceId, connections, branch],
  )
  const reading = beside !== undefined && library.status === 'loading'
  const problem = library.status === 'failed' ? library.message : undefined
  const retry = library.status === 'failed' ? library.retry : undefined
  const resolvedOutputs = outputs ?? NONE
  return useMemo(
    () => ({
      items,
      outputs: resolvedOutputs,
      known,
      reading,
      problem,
      retry,
      connections,
      previews,
      actionCards,
      settledCapabilities,
    }),
    [items, resolvedOutputs, known, reading, problem, retry, connections, previews, actionCards, settledCapabilities],
  )
}
