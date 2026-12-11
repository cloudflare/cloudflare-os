import { MAX_FOCUS_ANCHOR_LENGTH, type OutputSummary } from '@gadgets/workshop-shared/api'
import type { ChatSnapshot } from '@/chat/ChatSession'
import type { ChatAttachment, OutputFormat } from '@/chat/chatItems'

/** An output, as what is needed to show it: where it is, and what it is. */
export type AsideOutput = {
  workspaceId: string
  workpieceId: number
  type: 'gadget' | 'worktree'
  format?: OutputFormat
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
} & ({ kind: 'file'; file: AsideFile } | { kind: 'output'; output: AsideOutput })

/** A file, as what is needed to show it: what it is, and where its bytes are. */
export type AsideFile = ChatAttachment & {
  workspaceId: string
  /** The chat it was sent in, which its bytes are fetched through. Unknown for one named by a link alone. */
  chatId?: number
}

/**
 * Something within a workspace that can be shown, as the URL names it: `12` for what was made
 * there (an app, a document), `file-<id>` for a file sent there. Beside a chat or the workspace's
 * page that is all of it (`?open=`); on its own page the workspace goes in front (see `itemPageId`).
 */
export type AsideRef = { kind: 'output'; workpieceId: number } | { kind: 'file'; fileId: string }

const FILE = 'file-'

export const formatAsideRef = (ref: AsideRef): string => (ref.kind === 'output' ? String(ref.workpieceId) : `${FILE}${ref.fileId}`)

/** The ref `value` writes out, or nothing when it is not one. A number is one read from the URL. */
export const parseAsideRef = (value: unknown): AsideRef | undefined => {
  const written = typeof value === 'number' ? String(value) : value
  if (typeof written !== 'string') return undefined
  if (written.startsWith(FILE) && written.length > FILE.length) return { kind: 'file', fileId: written.slice(FILE.length) }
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
 * 32 lowercase hex digits, fixed for the gadget's life.
 */
export type GadgetLink = { workspaceId: string; urlId: string }

/**
 * The gadget a link page's id names alone, or nothing when it is not one. Its link id is never a
 * gadget's number (no safe integer has 32 digits) nor a file's ref, so it is never an item's id.
 */
export const parseGadgetLinkId = (id: string): GadgetLink | undefined => {
  const found = /^([^-]+)-([0-9a-f]{32})$/.exec(id)
  return found ? { workspaceId: found[1], urlId: found[2] } : undefined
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

/** Where a shown item is on its own. */
export const pageOf = (workspaceId: string, item: AsideItem) =>
  itemPage(workspaceId, parseAsideRef(item.key)!, item.kind === 'output' && isApp(item.output))

/**
 * What `ref` names, in the workspace `workspaceId`: one of `known` when it is among them, and
 * otherwise as much as the ref alone says, which the item's own connection fills in once it is
 * shown, such as an output's title. An output is shown with the changes proposed in `chatId`.
 */
export const asideItemFor = (workspaceId: string, ref: AsideRef, chatId: number | undefined, known: AsideItem[] = []): AsideItem => {
  const key = formatAsideRef(ref)
  const found = known.find((item) => item.key === key)
  if (found) return found
  return ref.kind === 'output'
    ? { key, title: 'Untitled', kind: 'output', output: { workspaceId, workpieceId: ref.workpieceId, type: 'gadget', chatId } }
    : { key, title: 'File', kind: 'file', file: { id: ref.fileId, name: 'File', mimeType: '', size: 0, workspaceId, chatId } }
}

/**
 * `item` as its own page shows it: an output as it is kept, which is what everyone else sees, as
 * a chat's changes are only for beside that chat. A file is fetched through its chat all the same.
 */
export const keptVersion = (item: AsideItem): AsideItem =>
  item.kind === 'output' && item.output.chatId !== undefined ? { ...item, output: { ...item.output, chatId: undefined } } : item

/**
 * What a chat has to show beside it, as far as the conversation is loaded, most recently made,
 * changed or sent first: the outputs it made or worked on, and the files sent in it.
 */
export const chatAsideItems = (workspaceId: string, chatId: number, chat: ChatSnapshot): AsideItem[] => {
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
  return [...found.values()].toSorted((a, b) => (b.at?.getTime() ?? 0) - (a.at?.getTime() ?? 0))
}

/**
 * What a workspace has made, to list beside one of its chats, most recent first: its outputs as
 * the library has them, and what the chat has made that the library does not have yet (a gadget
 * whose changes are still to be accepted, a worktree). Each is as recent as it was made, or as
 * the chat last worked on it if later, and is shown with the changes proposed in `chatId`. The
 * library's title is the current one.
 */
export const workspaceAsideItems = (workspaceId: string, chatId: number | undefined, library: OutputSummary[], chat: AsideItem[]): AsideItem[] => {
  // The chat's first, which are in the order it worked on them, for that to hold between equals.
  const found = new Map(chat.filter(({ kind }) => kind === 'output').map((item) => [item.key, item]))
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
