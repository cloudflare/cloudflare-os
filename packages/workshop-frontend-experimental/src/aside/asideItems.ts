import { MAX_FOCUS_ANCHOR_LENGTH, MAX_FOCUS_LABEL_LENGTH, type GadgetFocus, type OutputSummary } from '@gadgets/workshop-shared/api'
import type { ChatOutline } from '@/chat/useChatSession'
import type { ChatAttachment, ChatItem, OutputFormat, WorkEntry } from '@/chat/chatItems'
import type { ChatSnapshot } from '@/chat/ChatSession'

/** An output, as what is needed to show it: where it is, and what it is. */
export type AsideOutput = {
  workspaceId: string
  workpieceId: number
  type: 'gadget' | 'worktree'
  format?: OutputFormat
  /** The chat it is shown from: it is shown with the changes proposed there. */
  chatId?: number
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
  /** The title of the connection, where the one item drawn has a title of its own: what a message's focus on it names. */
  connectionTitle?: string
  /** Where it is at its service, to open it there, which is where it is edited. */
  url?: string
  /** The service it goes through, as it is drawn, once the chat's connections are read. */
  service?: { name: string; logoUrl?: string; color?: string }
  /**
   * The chat it is shown beside, where that chat holds its changes on a branch of its own (Fork),
   * which its reads are then on. Any other chat's waiting changes show without it.
   */
  chatId?: number
  /** A change of the chat's waits on it. */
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

/** An output's settings, whose way back is to the output itself; its title is shown until its own arrives. */
export const outputSettings = ({ workspaceId, workpieceId, title }: OutputSummary) =>
  ({ to: '/app/$itemId/settings', params: { itemId: itemPageId(workspaceId, { kind: 'output', workpieceId }) }, search: {}, state: { gadgetTitle: title } }) as const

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
    case 'connection': {
      // An item of a connection known as a whole, as a file of a folder named by a message's
      // focus, is shown as that connection is: on the chat's branch, through its service. One
      // known not at all is read outside any chat, whose branch only the chat names.
      const whole = known.find((item) => item.key === formatAsideRef({ kind: 'connection', gatekeeperId: ref.gatekeeperId }))
      if (whole?.kind !== 'connection' || ref.item === undefined) {
        return { key, title: 'Connection', kind: 'connection', connection: { workspaceId, gatekeeperId: ref.gatekeeperId, item: ref.item } }
      }
      const { chatId: branch, service } = whole.connection
      return { key, title: whole.title, kind: 'connection', connection: { workspaceId, gatekeeperId: ref.gatekeeperId, item: ref.item, connectionTitle: whole.title, service, chatId: branch } }
    }
  }
}

/**
 * What a pane drawing `connection` offers a message to be focused on: the connection by its id and
 * title, once its code has loaded (`drawn`), which says the workspace has it, as a message naming
 * one it does not have is refused whole (one a stale link names, or one deleted while shown, which
 * its preview then fails to draw); and the one item of it drawn, until its page says where in it
 * the reader is (see `itemFocusOf`). Offered only beside a chat, `chatId`, and only to it, as a
 * message gives its chat the connection: beside a new chat, or none, it is offered to nothing.
 */
export const connectionFocusOf = (connection: AsideConnection, title: string, drawn: boolean, chatId: number | undefined) => ({
  workspaceId: connection.workspaceId,
  gadgetId: connection.gatekeeperId,
  title: drawn && chatId !== undefined ? connection.connectionTitle ?? title : undefined,
  chatId,
  spot: itemFocusOf(connection, title),
  picks: true,
})

// What is not seen and can change how the text beside it reads, as a label leaves it out: control
// characters and the marks that turn the direction text runs in.
// oxlint-disable-next-line no-control-regex -- matching exactly these characters is the point
const UNSEEN = /[\p{Cc}\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu

/**
 * The one item of a connection drawn, as a message's focus names it until its page says where the
 * reader is in it: at the item's own anchor, by its title on one line, with nothing in it that is
 * not seen, cut to what a focus holds at no half of a character (the workspace refuses a whole
 * message whose focus is longer). Nothing for a whole connection.
 */
export const itemFocusOf = ({ item }: Pick<AsideConnection, 'item'>, title: string): GadgetFocus | undefined => {
  if (item === undefined) return undefined
  const label = title.replace(/[\t\n\r]+/g, ' ').replace(UNSEEN, '')
  return {
    anchor: item,
    label: label.length > MAX_FOCUS_LABEL_LENGTH ? `${label.slice(0, MAX_FOCUS_LABEL_LENGTH - 1).replace(/[\ud800-\udbff]$/, '')}…` : label,
  }
}

/**
 * `item` as its own page shows it: an output as it is kept, which is what everyone else sees, as
 * a chat's changes are only for beside that chat. A file is fetched through its chat all the same.
 */
export const keptVersion = (item: AsideItem): AsideItem =>
  item.kind === 'output' && item.output.chatId !== undefined ? { ...item, output: { ...item.output, chatId: undefined } } : item

/**
 * What a chat has to show beside it, as far as the conversation is loaded, most recently made,
 * changed or sent first: the outputs it made or worked on, the files sent in it, and what its
 * actions changed and its reads read through connections that draw it (`previews`: by the
 * connection, and whether the row names the item it is of, which is itself the offer of that
 * item's drawing).
 */
export const chatAsideItems = (
  workspaceId: string,
  chatId: number,
  chat: ChatOutline | ChatSnapshot,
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
  const branch = chat.mode === 'fork' ? chatId : undefined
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
    if (row.kind === 'preview') {
      // What a turn read or changed through a connection that draws it, as its card offers it.
      const key = formatAsideRef({ kind: 'connection', gatekeeperId: row.gatekeeperId, item: row.item })
      if (row.hasPending) waiting.add(key)
      if (!found.has(key)) {
        found.set(key, {
          key,
          title: row.title,
          at: times[index],
          kind: 'connection',
          connection: { workspaceId, gatekeeperId: row.gatekeeperId, item: row.item, connectionTitle: row.connectionTitle, url: row.url, chatId: branch },
        })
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
          connection: {
            workspaceId,
            gatekeeperId: row.gatekeeperId,
            item: row.location?.anchor,
            connectionTitle: row.location ? row.resource?.title : undefined,
            url: row.location ? undefined : row.resource?.url,
            chatId: branch,
          },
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
      output: { workspaceId, workpieceId: row.workpieceId, type: row.type, format: row.format, chatId },
    })
  }
  return [...found.values()]
    .map((item) => (item.kind === 'connection' && waiting.has(item.key) ? { ...item, connection: { ...item.connection, waiting: true as const } } : item))
    .toSorted((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
}

/**
 * What a chat has shown, as far as it is loaded, of the connections it can see and what they
 * draw, written out so that what could change their listing changes this, and nothing else does:
 * each connection its actions went through, with each item they named, and each one denied (a
 * creation denied deletes its connection, and one removed denies what waited on it), and how each
 * creation stands; each connection read, in the replies or in the work under way (`work`, whose
 * step being written reads nothing; not a connection's reads of itself, as its own preview); each
 * message sent with connections, and what each message's focus was on once it is in the chat's log
 * (`sentAt`), as a steer still waiting for the agent is not; and each
 * connection the agent asked for and how that stands. Another action or read on what is listed
 * already lists nothing new, nor does a read moving from the work under way into its reply.
 * Nothing says when a chat gains a connection or loses one, so a change here is the reason to read
 * them again.
 */
export const gatekeepersSeen = (chat: { items: readonly ChatItem[]; pinned: readonly ChatItem[]; work: readonly WorkEntry[] }): string => {
  const seen = new Set<string>()
  const read = (steps: readonly WorkEntry[]) => {
    for (const step of steps) if (step.type === 'observation' && step.gatekeeperId !== undefined) seen.add(`o${step.gatekeeperId}`)
  }
  for (const row of [...chat.items, ...chat.pinned]) {
    if (row.kind === 'action') seen.add(`a${row.gatekeeperId}:${row.location?.anchor ?? ''}${row.creation || row.state === 'denied' ? `:${row.actionId}${row.state}` : ''}`)
    else if (row.kind === 'user') {
      if (row.parts.some(({ type }) => type === 'capsule')) seen.add(`c${row.key}`)
      if (row.focus && row.sentAt) seen.add(`f${row.focus.gadgetId}`)
    } else if (row.kind === 'assistant') read(row.trace)
    else if (row.kind === 'connection') seen.add(`r${row.requestId}${row.state}`)
  }
  read(chat.work)
  return [...seen].toSorted().join()
}

/** A connection of a workspace to one of its services, as what is needed to describe it. */
export type ListedConnection = Pick<AsideConnection, 'url' | 'service'> & { id: number; title: string }

/**
 * Each of a chat's connections, as a whole, as what describes it once it is shown beside the chat
 * (`asideItemFor`'s `known`), whether or not it draws: from the pill of the message it was sent
 * with, say, or from the address after a reload. `branch` is the chat, where it holds its changes
 * on a branch of its own (`AsideConnection.chatId`).
 */
export const connectionItems = (workspaceId: string, connections: readonly ListedConnection[], branch?: number): AsideItem[] =>
  connections.map(({ id, title, url, service }) => ({
    key: formatAsideRef({ kind: 'connection', gatekeeperId: id }),
    title: title || 'Connection',
    kind: 'connection',
    connection: { workspaceId, gatekeeperId: id, url, service, chatId: branch },
  }))

/**
 * What a chat's connections draw (`Overseer.listChatGatekeepers()`), to list beside it: the whole
 * of each that draws what it reaches (`hasGadgetUi`), and each item of one the chat's actions
 * changed, however long ago and however much of the conversation is loaded. With no time, as
 * nothing says when; the chat's own rows say that of what they show (`withChatConnections`).
 */
export const chatConnectionItems = (
  workspaceId: string,
  gatekeepers: ReadonlyArray<ListedConnection & { hasGadgetUi?: boolean; items: ReadonlyArray<{ anchor: string; label: string }> }>,
  branch?: number,
): AsideItem[] =>
  gatekeepers.flatMap(({ id, title, url, service, hasGadgetUi, items }): AsideItem[] => [
    ...(hasGadgetUi ? connectionItems(workspaceId, [{ id, title, url, service }], branch) : []),
    ...items.map(({ anchor, label }): AsideItem => ({
      key: formatAsideRef({ kind: 'connection', gatekeeperId: id, item: anchor }),
      title: label || title || 'Connection',
      kind: 'connection',
      connection: { workspaceId, gatekeeperId: id, item: anchor, connectionTitle: title || undefined, service, chatId: branch },
    })),
  ])

/**
 * What a chat has to show (`chatAsideItems`) with what its connections draw
 * (`chatConnectionItems`), each once: the chat's own row says when it was last worked on and
 * whether a change waits on it, the connection's listing what its service is and where it is.
 * What the loaded conversation does not show, as what was read or changed further back, is listed
 * all the same.
 */
export const withChatConnections = (chat: readonly AsideItem[], listed: readonly AsideItem[], visible?: ReadonlySet<number>): AsideItem[] => {
  const byKey = new Map(listed.map((item) => [item.key, item]))
  // What no change waits on, of a connection the listing leaves out, as one since removed, is not
  // there to draw: it is opened from the conversation, where its preview says so.
  const kept = visible === undefined ? chat : chat.filter((item) => item.kind !== 'connection' || item.connection.waiting || visible.has(item.connection.gatekeeperId))
  const merged = kept.map((item) => {
    const known = byKey.get(item.key)
    byKey.delete(item.key)
    if (item.kind !== 'connection' || known?.kind !== 'connection') return item
    const { url, service, connectionTitle } = known.connection
    return { ...item, connection: { ...item.connection, url: item.connection.url ?? url, service: item.connection.service ?? service, connectionTitle: item.connection.connectionTitle ?? connectionTitle } }
  })
  return [...merged, ...byKey.values()]
}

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
      output: { workspaceId, workpieceId: summary.workpieceId, type: 'gadget', format, chatId },
    })
  }
  return [...found.values()].toSorted((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
}
