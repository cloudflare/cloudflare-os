import { useEffect, useMemo } from 'react'
import type { OutputSummary } from '@gadgets/workshop-shared/api'
import { useChatOutline } from '@/chat/useChatSession'
import { useConnectionCapabilities } from '@/connections/useConnectionPreviews'
import { reachOf, useNewChatBindings, type ChatReach } from '@/connections/useChatBindings'
import { useWorkspaceConnections } from '@/connections/useWorkspaceConnections'
import type { WorkspaceConnection } from '@/connections/workspaceConnections'
import { useLibrary } from '@/library/OutputsFeedContext'
import { actedThrough, chatAsideItems, connectionItems, connectionsSeen, drawnWith, formatAsideRef, listedBesideChat, workspaceAsideItems, type AsideItem } from './asideItems'
import type { BesideRef } from './useAsideNavigation'

export type ChatLibrary = {
  /**
   * What the page's workspace has made, most recent first (see `workspaceAsideItems`), and beside
   * a chat what a change of that chat's waits on through a connection (see `listedBesideChat`).
   */
  items: AsideItem[]
  /**
   * Of the items, the keys of those that are the chat's alone, not the workspace's yet: what it
   * made that its library does not have (a gadget still to be accepted, a worktree), and what a
   * change of its waits on through a connection.
   */
  ofChat: ReadonlySet<string>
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
  /** What the chat's agent env binds (`ChatSnapshot.bindings`), or a new chat's would, once read. */
  reach: ChatReach | undefined
  /** Connections whose gatekeeper supplies a sidebar UI (`hasGadgetUi`), from the single cached `describe()` pass. */
  previews: ReadonlySet<number>
  /** Connections whose gatekeeper renders approval cards on demand (`hasActionCard`). */
  actionCards: ReadonlySet<number>
  /** Connections whose `describe()` capability check has settled (or exhausted retries). */
  settledCapabilities: ReadonlySet<number>
  /**
   * Everything the list is drawn from is in, or could not be: the library, the chat's outline, the
   * workspace's connections, what the chat's agent can reach, and how each service listed opens.
   * Until then the list is not as it will be (see `useSettledLibrary`).
   */
  settled: boolean
}

const NONE: readonly OutputSummary[] = []

/**
 * The keys of what is the chat's alone (`ChatLibrary.ofChat`): of what it lists beside it, what
 * is not a file and not kept in its workspace's library, as a worktree, or a gadget whose changes
 * are still to be accepted. A workpiece's id is its workspace's alone, so another workspace's
 * output of the same id is not this one kept.
 */
export const chatsOwnKeys = (fromChat: readonly AsideItem[], outputs: readonly OutputSummary[], workspaceId: string | undefined): ReadonlySet<string> => {
  const kept = new Set(outputs.flatMap((output) => (output.workspaceId === workspaceId ? [formatAsideRef({ kind: 'output', workpieceId: output.workpieceId })] : [])))
  return new Set(listedBesideChat([...fromChat]).filter(({ kind, key }) => kind !== 'file' && !kept.has(key)).map(({ key }) => key))
}

/**
 * The connections the library lists (`LibraryList`): the services the chat's agent can reach
 * (`reach`), none until that is read. Each once: not one
 * already listed with the chat, as one a change of the chat's waits on, and one resource reached
 * through two connections (each made on its own, say by a gadget and by a chat) as one.
 */
export const listedConnections = ({ items, connections, reach }: Pick<ChatLibrary, 'items' | 'connections' | 'reach'>) => {
  // The whole of a connection, not one of what it reaches, such as one file of a folder, which is a row of its own.
  const withChat = new Set(items.flatMap((item) => (item.kind === 'connection' && item.connection.item === undefined ? [item.connection.gatekeeperId] : [])))
  const seen = new Set<string>()
  return (connections ?? []).filter(({ kind, id, vendorId, url }) => {
    if (kind !== 'service' || !reach?.has(id) || withChat.has(id)) return false
    const resource = url === undefined ? String(id) : `${vendorId}\0${url}`
    if (seen.has(resource)) return false
    seen.add(resource)
    return true
  })
}

/**
 * How many rows the library's list has (`LibraryList`): what the workspace has made and the
 * services it is connected to, so that the number on the way to it is what it shows.
 */
export const libraryCount = (library: Pick<ChatLibrary, 'items' | 'connections' | 'reach'>) =>
  library.items.length + listedConnections(library).length

/**
 * What can be shown beside a chat, or beside its workspace's own page: what the workspace has
 * made, from the library the app keeps live. What a chat has made that the library
 * does not have yet is taken from what has been loaded of the conversation.
 */
// Each workspace's connections as last read (see useChatLibrary), for this page's life.
const connectionsRead = new Map<string, WorkspaceConnection[]>()

export const useChatLibrary = (beside: BesideRef | undefined, newChat = false): ChatLibrary => {
  const workspaceId = beside?.workspaceId
  const chatId = beside?.chatId
  // Its outline, and not all of it: this is read by the app's frame, which a word of a reply must not draw again.
  const snapshot = useChatOutline(workspaceId === undefined || chatId === undefined ? undefined : { workspaceId, chatId })
  const library = useLibrary()
  const outputs = library.status === 'ready' ? library.outputs : undefined
  // The workspace's connections, beside a chat or a new one, read again when the chat has seen
  // another made: they are listed, and say how one shown beside it is drawn and where it is.
  const read = useWorkspaceConnections(workspaceId ?? '', workspaceId !== undefined, connectionsSeen(snapshot))
  // Until they are read again, as last read in this workspace, so that going to a chat in a
  // workspace gone to before does not wait on them.
  useEffect(() => {
    if (workspaceId !== undefined && read !== undefined) connectionsRead.set(workspaceId, read)
  }, [workspaceId, read])
  const connections = read ?? (workspaceId === undefined ? undefined : connectionsRead.get(workspaceId))
  // What the chat's agent env binds, live with the chat; for a new chat, what it would be handed,
  // read again as the workspace makes or deletes something, or connects or disconnects a service,
  // either of which may change that.
  const chatBindings = snapshot.status === 'ready' ? snapshot.bindings : undefined
  const chatReach = useMemo(() => reachOf(chatBindings), [chatBindings])
  const made = outputs?.flatMap((output) => (output.workspaceId === workspaceId ? [output.workpieceId] : [])).join()
  // Only for a chat still to be made (`newChat`): a workspace's own page lists none.
  const newChatReach = useNewChatBindings(newChat && chatId === undefined ? workspaceId : undefined, `${made}:${connections?.map(({ id }) => id).join()}`)
  const reach = chatId === undefined ? newChatReach : chatReach
  // The connections the chat's actions go through, which may render cards, and those it reaches,
  // listed, any of which may draw what it reaches, so that it is opened beside the chat rather
  // than at its service: not the rest of the workspace's.
  const chatActed = useMemo(() => actedThrough(snapshot), [snapshot])
  const acted = useMemo(() => {
    const listed = (connections ?? []).filter(({ kind, id }) => kind === 'service' && reach?.has(id)).map(({ id }) => id)
    return listed.every((id) => chatActed.includes(id)) ? chatActed : [...new Set([...chatActed, ...listed])].toSorted((a, b) => a - b)
  }, [chatActed, connections, reach])
  const { previews, actionCards, settled: settledCapabilities } = useConnectionCapabilities(workspaceId, acted)
  const drawn = useMemo(
    () => (workspaceId === undefined || chatId === undefined ? [] : chatAsideItems(workspaceId, chatId, snapshot, (gatekeeperId, named) => named || previews.has(gatekeeperId))),
    [workspaceId, chatId, snapshot, previews],
  )
  // Each drawn with its service's logo, once the workspace's connections are read.
  const fromChat = useMemo(() => drawnWith(drawn, connections), [drawn, connections])
  // Listed with what the workspace made: of the chat's connections, only what a change waits on.
  const items = useMemo(
    () => (workspaceId === undefined ? [] : workspaceAsideItems(workspaceId, chatId, outputs ?? [], listedBesideChat(fromChat))),
    [workspaceId, chatId, outputs, fromChat],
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
  const ofChat = useMemo(() => chatsOwnKeys(fromChat, outputs ?? [], workspaceId), [fromChat, outputs, workspaceId])
  const reading = beside !== undefined && library.status === 'loading'
  const problem = library.status === 'failed' ? library.message : undefined
  const retry = library.status === 'failed' ? library.retry : undefined
  const resolvedOutputs = outputs ?? NONE
  const settled =
    library.status !== 'loading' &&
    (chatId === undefined || snapshot.status !== 'loading') &&
    connections !== undefined &&
    reach !== undefined &&
    listedConnections({ items, connections, reach }).every(({ id }) => settledCapabilities.has(id))
  return useMemo(
    () => ({
      items,
      ofChat,
      outputs: resolvedOutputs,
      known,
      reading,
      problem,
      retry,
      connections,
      reach,
      previews,
      actionCards,
      settledCapabilities,
      settled,
    }),
    [items, ofChat, resolvedOutputs, known, reading, problem, retry, connections, reach, previews, actionCards, settledCapabilities, settled],
  )
}
