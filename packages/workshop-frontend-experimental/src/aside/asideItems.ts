import { MAX_FOCUS_ANCHOR_LENGTH, type GadgetLook, type OutputSummary } from '@gadgets/workshop-shared/api'
import type { ChatOutline } from '@/chat/useChatSession'
import type { ChatAttachment, OutputFormat } from '@/chat/chatItems'

/** An output, as what is needed to show it: where it is, and what it is. */
export type AsideOutput = {
  workspaceId: string
  workpieceId: number
  type: 'gadget' | 'worktree'
  format?: OutputFormat
  /** How the agent that made it has its icon drawn, where the chat it was made in says (`OutputItem.look`). */
  look?: GadgetLook
  /** The chat it is shown from: it is shown with the changes proposed there. */
  chatId?: number
  /**
   * Its link id (`GadgetSummary.urlId`), where it was come to by a link to it alone (see
   * `parseGadgetLinkId`): it is opened through that link (`openGadget`), and nothing of the rest
   * of its workspace is opened, whatever else of it the viewer holds.
   */
  urlId?: string
}

/** Something that can be shown in the aside, or as a page of its own. */
export type AsideItem = {
  /** Tells it from anything else that can be shown: its `AsideRef`, written out. */
  key: string
  title: string
  /**
   * When it was last sent or made in the chat it is one of: a file, when its message was sent; an
   * output, when the last message before its latest card was. Unknown for one named by a link alone.
   */
  at?: Date
} & ({ kind: 'file'; file: AsideFile } | { kind: 'output'; output: AsideOutput } | { kind: 'connection'; connection: AsideConnection })

/**
 * A connection whose gatekeeper draws what it reaches (`hasGadgetUi`), or one item of it (a file
 * of a folder), as what is needed to show it: read-only, with the changes waiting on it marked.
 */
export type AsideConnection = {
  workspaceId: string
  gatekeeperId: number
  /** The one item drawn, by the anchor its connection's code is sent to (`ActionDescription.location`). */
  item?: string
  /** Where it is at its service, to open it there, which is where it is edited. */
  url?: string
  /** The service it goes through, as it is drawn, once the workspace's connections are read. */
  service?: { name: string; logoUrl?: string; color?: string }
  /**
   * The chat it is shown beside, where that chat holds its changes on a branch of its own (Fork),
   * which its reads are then on. Any other chat's waiting changes show without it.
   */
  chatId?: number
  /** A change of the chat's waits on it, which is when it is listed beside the chat. */
  waiting?: true
}

/** A file, as what is needed to show it: what it is, and where its bytes are. */
export type AsideFile = ChatAttachment & {
  workspaceId: string
  /** The chat it was sent in, which its bytes are fetched through. Unknown for one named by a link alone. */
  chatId?: number
}

/**
 * Something within a workspace that can be shown, as the URL names it: `12` for what was made
 * there (an app, a document), `file-<id>` for a file sent there, `connection-<id>` for what a
 * connection reaches and `connection-<id>:<anchor>` for one item of it. Beside a chat or the
 * workspace's page that is all of it (`?open=`); on its own page the workspace goes in front (see
 * `itemPageId`), which a connection, shown beside a chat alone, has none of.
 */
export type AsideRef =
  | { kind: 'output'; workpieceId: number }
  | { kind: 'file'; fileId: string }
  | { kind: 'connection'; gatekeeperId: number; item?: string }

const FILE = 'file-'
const CONNECTION = /^connection-(\d+)(?::([\s\S]+))?$/

export const formatAsideRef = (ref: AsideRef): string => {
  switch (ref.kind) {
    case 'output':
      return String(ref.workpieceId)
    case 'file':
      return `${FILE}${ref.fileId}`
    case 'connection':
      return `connection-${ref.gatekeeperId}${ref.item === undefined ? '' : `:${ref.item}`}`
  }
}

/** The ref `value` writes out, or nothing when it is not one. A number is one read from the URL. */
export const parseAsideRef = (value: unknown): AsideRef | undefined => {
  const written = typeof value === 'number' ? String(value) : value
  if (typeof written !== 'string') return undefined
  if (written.startsWith(FILE) && written.length > FILE.length) return { kind: 'file', fileId: written.slice(FILE.length) }
  const connection = CONNECTION.exec(written)
  if (connection) {
    const gatekeeperId = Number(connection[1])
    if (!Number.isSafeInteger(gatekeeperId) || (connection[2] ?? '').length > MAX_FOCUS_ANCHOR_LENGTH) return undefined
    return connection[2] === undefined ? { kind: 'connection', gatekeeperId } : { kind: 'connection', gatekeeperId, item: connection[2] }
  }
  if (!/^\d+$/.test(written)) return undefined
  const workpieceId = Number(written)
  return Number.isSafeInteger(workpieceId) ? { kind: 'output', workpieceId } : undefined
}

/** The `?open=` value for the URL: the ref written out, or nothing when it is not one. */
export const validateAsideParam = (value: unknown): string | undefined => {
  const ref = parseAsideRef(value)
  return ref && formatAsideRef(ref)
}

/**
 * The `?at=` value for the URL: the spot within the gadget shown that its page last reported
 * (`GadgetFocus.anchor`), which only the gadget reads, or nothing when it could not be one.
 */
export const validateSpotParam = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length <= MAX_FOCUS_ANCHOR_LENGTH ? value : undefined

/**
 * The address's `?at=` once `open` is what is shown: a spot given (`at`), or else the one it
 * names already where that is still what is shown. A spot is one gadget's, and means nothing in another.
 */
export const spotFor = (previous: { open?: unknown; at?: unknown }, open: string | undefined, at?: string): string | undefined =>
  open === undefined ? undefined : at ?? (validateAsideParam(previous.open) === open ? validateSpotParam(previous.at) : undefined)

/**
 * What stays shown from one page of a workspace to another, its own page and its chats, as its
 * `?open=` value: an output, which is the workspace's. A file is its chat's, which its bytes are
 * fetched through, and is left there.
 */
export const carriedOpen = (open: unknown): string | undefined => {
  const ref = parseAsideRef(open)
  return ref?.kind === 'output' ? formatAsideRef(ref) : undefined
}

/**
 * The id of an item's own page: its workspace, then its ref. For now the workspace is part of it,
 * as nothing is told apart across workspaces without it; once items have ids of their own, only
 * this and `parseItemPageId` change.
 */
export const itemPageId = (workspaceId: string, ref: AsideRef) => `${workspaceId}-${formatAsideRef(ref)}`

/** The item a page's id names, or nothing when it names none. */
export const parseItemPageId = (id: string): { workspaceId: string; ref: AsideRef } | undefined => {
  // A workspace's id has no dash in it, but the ref after it can.
  const found = /^(.+?)-(\d+|file-.+)$/.exec(id)
  const ref = found && parseAsideRef(found[2])
  return found && ref ? { workspaceId: found[1], ref } : undefined
}

/**
 * One gadget, as a link to it alone names it, at the same address in this app and the old one,
 * which both hand it out (`/gadget/<id>`): its workspace, then its link id (`GadgetSummary.urlId`),
 * 16 lowercase hex digits, fixed for the gadget's life.
 */
export type GadgetLink = { workspaceId: string; urlId: string }

/**
 * The gadget a link page's id (`/gadget/<id>`) names alone, or nothing when it is not one. Only
 * link pages take these: an item's page (`/app/`, `/library/`) takes an item's id instead.
 */
export const parseGadgetLinkId = (id: string): GadgetLink | undefined => {
  const found = /^([^-]+)-([0-9a-f]{16})$/.exec(id)
  return found ? { workspaceId: found[1], urlId: found[2] } : undefined
}

/**
 * The gadget a link page (`/gadget/<workspaceId>-<urlId>`, the whole path) opens alone, or nothing
 * where the path is no link page, malformed escapes included.
 */
export const gadgetLinkOfPath = (pathname: string) => {
  const page = /^\/gadget\/([^/]+)\/?$/.exec(pathname)
  if (!page) return undefined
  try {
    return parseGadgetLinkId(decodeURIComponent(page[1]))
  } catch {
    return undefined
  }
}

/**
 * Whether something made is an app, which has a page of its own apart from everything else
 * (`/app/`): a gadget that was not made as a document or another format.
 */
export const isApp = (output: { type: 'gadget' | 'worktree'; format?: unknown }) => output.type === 'gadget' && !output.format

/** Where an item is shown on its own: an app as an app, anything else in the library. */
export const itemPage = (workspaceId: string, ref: AsideRef, app: boolean) =>
  app
    ? ({ to: '/app/$itemId', params: { itemId: itemPageId(workspaceId, ref) } } as const)
    : ({ to: '/library/$itemId', params: { itemId: itemPageId(workspaceId, ref) } } as const)

/** Where an output the library lists is on its own: listed outputs are what was made, so one with no format is an app. */
export const outputPage = ({ workspaceId, workpieceId, output }: OutputSummary) => itemPage(workspaceId, { kind: 'output', workpieceId }, !output)

/**
 * An output's settings, whose way back is to the output itself; its title is shown until its own
 * arrives. `pickingIcon` opens them on what its icon can be drawn as.
 */
export const outputSettings = ({ workspaceId, workpieceId, title }: OutputSummary, pickingIcon = false) =>
  ({ to: '/app/$itemId/settings', params: { itemId: itemPageId(workspaceId, { kind: 'output', workpieceId }) }, search: {}, state: { gadgetTitle: title, pickingIcon: pickingIcon ? Date.now() : undefined } }) as const

/** Where a shown item is on its own: nowhere for a connection, which is shown beside a chat alone. */
export const pageOf = (workspaceId: string, item: AsideItem) =>
  item.kind === 'connection' ? undefined : itemPage(workspaceId, parseAsideRef(item.key)!, item.kind === 'output' && isApp(item.output))

/**
 * What `ref` names, in the workspace `workspaceId`: one of `known` when it is among them, and
 * otherwise as much as the ref alone says, which the item's own connection fills in once it is
 * shown, such as an output's title. An output is shown with the changes proposed in `chatId`.
 */
export const asideItemFor = (workspaceId: string, ref: AsideRef, chatId: number | undefined, known: AsideItem[] = []): AsideItem => {
  const key = formatAsideRef(ref)
  const found = known.find((item) => item.key === key)
  if (found) return found
  switch (ref.kind) {
    case 'output':
      return { key, title: 'Untitled', kind: 'output', output: { workspaceId, workpieceId: ref.workpieceId, type: 'gadget', chatId } }
    case 'file':
      return { key, title: 'File', kind: 'file', file: { id: ref.fileId, name: 'File', mimeType: '', size: 0, workspaceId, chatId } }
    case 'connection':
      // Read outside any chat: a chat's branch is known only from the chat, which named it then.
      return { key, title: 'Connection', kind: 'connection', connection: { workspaceId, gatekeeperId: ref.gatekeeperId, item: ref.item } }
  }
}

/**
 * `item` as its own page shows it: an output as it is kept, which is what everyone else sees, as
 * a chat's changes are only for beside that chat. A file is fetched through its chat all the same.
 */
export const keptVersion = (item: AsideItem): AsideItem =>
  item.kind === 'output' && item.output.chatId !== undefined ? { ...item, output: { ...item.output, chatId: undefined } } : item

const NO_IDS: readonly number[] = []

/** The connections a chat's actions go through, as far as it is loaded, each once, in a stable order. */
export const actedThrough = (chat: ChatOutline): readonly number[] => {
  if (chat.status !== 'ready') return NO_IDS
  const ids = new Set<number>()
  for (const row of [...chat.items, ...chat.pinned]) if (row.kind === 'action' && row.gatekeeperId !== undefined) ids.add(row.gatekeeperId)
  return ids.size ? [...ids].toSorted((a, b) => a - b) : NO_IDS
}

/**
 * What a chat has to show beside it, as far as the conversation is loaded, most recently made,
 * changed or sent first: the outputs it made or worked on, the files sent in it, and what its
 * actions change through connections that draw it (`previews`: by the connection, and whether the
 * action names the item it changes, which is itself the offer of that item's drawing).
 */
export const chatAsideItems = (
  workspaceId: string,
  chatId: number,
  chat: ChatOutline,
  previews: (gatekeeperId: number, named: boolean) => boolean = (_, named) => named,
): AsideItem[] => {
  if (chat.status !== 'ready') return []
  const rows = [...chat.items, ...chat.pinned]
  // Rows have no time of their own but messages, so each is as late as the last message up to it.
  const times: Array<Date | undefined> = []
  let latest: Date | undefined
  for (const row of rows) {
    if ((row.kind === 'user' || row.kind === 'assistant') && row.sentAt) latest = row.sentAt
    times.push(latest)
  }
  const found = new Map<string, AsideItem>()
  // What a change waits on, whichever of its changes is the latest.
  const waiting = new Set<string>()
  // Later rows go first, and an output's latest row has its latest title.
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]
    if (row.kind === 'user') {
      for (const attachment of row.attachments) {
        const key = formatAsideRef({ kind: 'file', fileId: attachment.id })
        if (!found.has(key)) found.set(key, { key, title: attachment.name, at: row.sentAt, kind: 'file', file: { ...attachment, workspaceId, chatId } })
      }
      continue
    }
    if (row.kind === 'action') {
      // What a change of its waits on, or changed, which its connection's code may draw (`previews`).
      if (row.gatekeeperId === undefined || !previews(row.gatekeeperId, row.location !== undefined)) continue
      const key = formatAsideRef({ kind: 'connection', gatekeeperId: row.gatekeeperId, item: row.location?.anchor })
      if (row.state === 'pending') waiting.add(key)
      const later = found.get(key)
      // A file made in the chat has its address only on the action that made it, once it is saved:
      // the changes made to it since were logged before it had one.
      if (later?.kind === 'connection' && !later.connection.url && !row.location && row.resource?.url) found.set(key, { ...later, connection: { ...later.connection, url: row.resource.url } })
      if (!later) {
        found.set(key, {
          key,
          title: row.location?.label ?? row.resource?.title ?? 'Connection',
          at: times[index],
          kind: 'connection',
          connection: { workspaceId, gatekeeperId: row.gatekeeperId, item: row.location?.anchor, url: row.location ? undefined : row.resource?.url, chatId: chat.mode === 'fork' ? chatId : undefined },
        })
      }
      continue
    }
    if (row.kind !== 'output') continue
    const key = formatAsideRef({ kind: 'output', workpieceId: row.workpieceId })
    if (found.has(key)) continue
    found.set(key, {
      key,
      title: row.title,
      at: times[index],
      kind: 'output',
      output: { workspaceId, workpieceId: row.workpieceId, type: row.type, format: row.format, look: row.look, chatId },
    })
  }
  return [...found.values()]
    .map((item) => (item.kind === 'connection' && waiting.has(item.key) ? { ...item, connection: { ...item.connection, waiting: true as const } } : item))
    .toSorted((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
}

/**
 * Those of what a chat has to show (`chatAsideItems`) that are listed beside it: what it made
 * and the files sent in it, and of what its actions change through connections, only what a
 * change still waits on. The workspace says every action that waits, however far back, so this
 * is the same however much of the conversation is loaded, which what was changed and kept is
 * not. Anything else is opened from where it is in the conversation.
 */
export const listedBesideChat = (chat: readonly AsideItem[]): AsideItem[] => chat.filter((item) => item.kind !== 'connection' || item.connection.waiting === true)

/**
 * How many connections a chat has seen made, as far as it is loaded: one sent with a message, and
 * one the agent asked for that was set up. Nothing says when a workspace gains a connection, so
 * more of these is the reason to read its connections again.
 */
export const connectionsSeen = (chat: ChatOutline): number => {
  if (chat.status !== 'ready') return 0
  let seen = 0
  for (const row of chat.items) {
    if (row.kind === 'user') seen += row.parts.filter(({ type }) => type === 'capsule').length
    else if (row.kind === 'connection' && row.state === 'connected') seen++
  }
  return seen
}

/**
 * What a chat's actions change (`chatAsideItems`), each as its workspace's connection is drawn,
 * once those are read: with its service's logo, and for a whole connection with no address of its
 * own, the connection's. A file made in the chat has one only once it is saved, which the changes
 * made to it before never say; one file of a folder is not opened at its folder's.
 */
const connectionServiceOf = (listed: Pick<ListedConnection, 'service' | 'resourceIconUrl'>) =>
  listed.service
    ? { ...listed.service, logoUrl: listed.resourceIconUrl ?? listed.service.logoUrl }
    : undefined

export const drawnWith = (items: AsideItem[], connections: ReadonlyArray<Pick<ListedConnection, 'id' | 'url' | 'service' | 'resourceIconUrl'>> = []): AsideItem[] =>
  items.map((item) => {
    if (item.kind !== 'connection') return item
    const listed = connections.find(({ id }) => id === item.connection.gatekeeperId)
    if (!listed) return item
    const url = item.connection.url ?? (item.connection.item === undefined ? listed.url : undefined)
    const service = connectionServiceOf(listed)
    return service || url !== item.connection.url ? { ...item, connection: { ...item.connection, url, service: service ?? item.connection.service } } : item
  })

/** A connection of a workspace to one of its services, as what is needed to describe it. */
export type ListedConnection = Pick<AsideConnection, 'url' | 'service'> & { id: number; title: string; resourceIconUrl?: string }

/**
 * Each of a workspace's connections, as a whole, as what describes it once it is shown beside a
 * chat (`asideItemFor`'s `known`): from the pill of the message it was sent with, say, or from
 * the address after a reload. They are not listed: nothing says which chat can reach which.
 * `branch` is the chat, where it holds its changes on a branch of its own (`AsideConnection.chatId`).
 */
export const connectionItems = (workspaceId: string, connections: readonly ListedConnection[], branch?: number): AsideItem[] =>
  connections.map((connection) => ({
    key: formatAsideRef({ kind: 'connection', gatekeeperId: connection.id }),
    title: connection.title || 'Connection',
    kind: 'connection',
    connection: { workspaceId, gatekeeperId: connection.id, url: connection.url, service: connectionServiceOf(connection), chatId: branch },
  }))

/**
 * What a workspace has made, to list beside one of its chats, most recent first: its outputs as
 * the library has them, and what the chat has made that the library does not have yet (a gadget
 * whose changes are still to be accepted, a worktree). Each is as recent as it was made, or as
 * the chat last worked on it if later, and is shown with the changes proposed in `chatId`. The
 * library's title is the current one. What has no time, as a connection the chat has not changed,
 * comes after all that has.
 */
export const workspaceAsideItems = (workspaceId: string, chatId: number | undefined, library: OutputSummary[], chat: AsideItem[]): AsideItem[] => {
  // The chat's first, which are in the order it worked on them, for that to hold between equals:
  // what it made, and what its actions change through a connection.
  const found = new Map(chat.filter(({ kind }) => kind !== 'file').map((item) => [item.key, item]))
  for (const summary of library) {
    if (summary.workspaceId !== workspaceId) continue
    const key = formatAsideRef({ kind: 'output', workpieceId: summary.workpieceId })
    const worked = found.get(key)?.at
    const format = summary.output && { noun: summary.output.noun, icon: summary.output.icon }
    found.set(key, {
      key,
      title: summary.title || 'Untitled',
      at: worked && worked > summary.created ? worked : summary.created,
      kind: 'output',
      output: { workspaceId, workpieceId: summary.workpieceId, type: 'gadget', format, look: summary.look, chatId },
    })
  }
  return [...found.values()].toSorted((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
}
