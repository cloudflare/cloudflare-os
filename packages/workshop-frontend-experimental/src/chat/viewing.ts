import type { MessageFocus, OutputSummary } from '@gadgets/workshop-shared/api'
import { paneFocus, type FocusOffer } from '@/aside/PaneFocus'
import type { DraftFocus } from '@/blocks/composerDraft'
import type { FormatIconName } from '@/components/FormatIcon'
import type { ChatItem, ItemFocus } from './chatItems'

/** What the pane offers, as a draft has it. */
export const draftFocusOf = ({ id, icon, focus: { gadgetId, gadgetTitle, spot } }: FocusOffer): DraftFocus =>
  ({ offer: id, gadgetId, title: gadgetTitle, ...(spot && { spot }), ...(icon && { icon }) })

/**
 * What the pane offers (`viewing`), unless it is a connection whose creation the chat denied, which
 * discarded it: a message naming it is refused. Its preview withdraws the offer as it hears of
 * that, but on a narrow screen the pane, put away beforehand, offers it still.
 */
export const undiscarded = (viewing: DraftFocus | undefined, chat: { items: readonly ChatItem[]; pinned: readonly ChatItem[] } | undefined) =>
  viewing && chat && [chat.items, chat.pinned].some((rows) =>
    rows.some((row) => row.kind === 'action' && row.state === 'denied' && row.creation?.gatekeeperId === viewing.gadgetId))
    ? undefined
    : viewing

/** What a draft says the viewer is looking at, as its message carries it: the workspace stamps the gadget's title itself. */
export const messageFocusOf = ({ gadgetId, spot }: DraftFocus): MessageFocus => (spot ? { gadgetId, spot } : { gadgetId })

/** What a sent message's focus opens beside its chat: a gadget, or what a connection draws, whole or one item of it. */
export type FocusTarget = { kind: 'output'; workpieceId: number } | { kind: 'connection'; gatekeeperId: number; item?: string }

/**
 * A connection the chat can see, as far as telling what a focus on it opens: whether it draws the
 * whole (undefined until it has said), and the items of it the chat changed.
 */
export type FocusConnection = { id: number; hasGadgetUi?: boolean; items: ReadonlyArray<{ anchor: string }> }

/**
 * The item of a connection a spot is in, by its anchor: the item's own anchor, which its preview
 * reports while nothing in it is chosen, or that and the spot within it after a space, as a
 * folder's preview names where the reader is in one of its files.
 */
export const itemOf = (anchor: string) => anchor.split(' ', 1)[0]

/**
 * What a sent message's focus opens beside its chat: a gadget, or what a connection draws; nothing
 * where it cannot be shown; or `pending` while that cannot be told yet, until the chat's
 * connections are read (`gatekeepers`), rather than a guess that would name the wrong thing.
 *
 * A connection the chat can see opens at the item the spot is in where the chat changed or read
 * that item, else as a whole where it draws one, else at the item, as a connection that draws no
 * whole draws its items, which waits for one not known yet to say whether it draws its whole.
 * Before the chat's connections are read, its loaded rows tell only what they show for certain: an
 * item they name exactly, or a whole that a turn's card offered. A gadget its workspace has kept
 * (`outputs`, the library, once it is read), or one the chat made, opens as one; until the library
 * is read, one the chat's connections, once read, do not explain is taken to be one.
 */
export const resolveFocusTarget = (
  { gadgetId, spot }: ItemFocus,
  { workspaceId, outputs, rows, gatekeepers }: { workspaceId: string; outputs: readonly OutputSummary[] | undefined; rows: readonly ChatItem[]; gatekeepers?: readonly FocusConnection[] },
): FocusTarget | 'pending' | undefined => {
  const item = spot && itemOf(spot.anchor)
  const connection = (at?: string): FocusTarget => (at === undefined ? { kind: 'connection', gatekeeperId: gadgetId } : { kind: 'connection', gatekeeperId: gadgetId, item: at })
  const through = rows.filter((row) => (row.kind === 'action' || row.kind === 'preview') && row.gatekeeperId === gadgetId)
  const named = item !== undefined && through.some((row) => (row.kind === 'action' ? row.location?.anchor : row.kind === 'preview' ? row.item : undefined) === item)
  const offeredWhole = through.some((row) => row.kind === 'preview' && row.item === undefined)
  const listed = gatekeepers?.find(({ id }) => id === gadgetId)
  if (listed) {
    if (named || (item !== undefined && listed.items.some(({ anchor }) => anchor === item))) return connection(item)
    if (listed.hasGadgetUi || offeredWhole) return connection()
    if (listed.hasGadgetUi === undefined) return 'pending'
    return item === undefined ? undefined : connection(item)
  }
  const gadget = outputs?.some((output) => output.workspaceId === workspaceId && output.workpieceId === gadgetId) ||
    rows.some((row) => row.kind === 'output' && row.type === 'gadget' && row.workpieceId === gadgetId)
  if (gadget) return { kind: 'output', workpieceId: gadgetId }
  if (gatekeepers === undefined) {
    if (named) return connection(item)
    if (offeredWhole) return connection()
    return 'pending'
  }
  return outputs === undefined ? { kind: 'output', workpieceId: gadgetId } : undefined
}

/**
 * What the gadgets a chat's messages say were in view were made as, by gadget, for each focus to
 * be drawn as the pane draws its gadget: as the library lists it, or as the chat that made it
 * shows it. Nothing for an app, or for what is not known, which is drawn as an app is.
 */
export const focusIconsOf = (rows: readonly ChatItem[], workspaceId: string, outputs: readonly OutputSummary[] | undefined): Record<number, FormatIconName> => {
  // The gadgets the messages name, and what the chat made each of its own as: the rows are read once.
  const named = new Set<number>()
  const made = new Map<number, FormatIconName>()
  for (const row of rows) {
    if (row.kind === 'user' && row.focus) named.add(row.focus.gadgetId)
    else if (row.kind === 'output' && row.format && !made.has(row.workpieceId)) made.set(row.workpieceId, row.format.icon)
  }
  const icons: Record<number, FormatIconName> = {}
  if (named.size === 0) return icons
  for (const output of outputs ?? []) {
    if (output.workspaceId === workspaceId && output.output && named.has(output.workpieceId)) icons[output.workpieceId] = output.output.icon
  }
  for (const gadgetId of named) {
    const icon = icons[gadgetId] ?? made.get(gadgetId)
    if (icon) icons[gadgetId] = icon
  }
  return icons
}

/**
 * Called as a message sets off, gives what to call once it has gone: every offer the pane had
 * made by then was that message's, sent with it or left out of it, and is not made to the next,
 * which is likely about the same thing and has no need to say so again. One made while the
 * message was on its way still stands. A skill or command spends nothing: it cannot carry one.
 */
export const offersUpToNow = () => {
  const latest = paneFocus.latest()
  return () => paneFocus.spend(latest)
}
