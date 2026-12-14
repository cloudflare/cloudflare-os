import type { MessageFocus, OutputSummary } from '@gadgets/workshop-shared/api'
import { paneFocus, type FocusOffer } from '@/aside/PaneFocus'
import type { DraftFocus } from '@/blocks/composerDraft'
import type { FormatIconName } from '@/components/FormatIcon'
import type { ChatItem, ItemFocus } from './chatItems'

/** What the pane offers, as a draft has it. */
export const draftFocusOf = ({ id, icon, focus: { gadgetId, gadgetTitle, spot } }: FocusOffer): DraftFocus =>
  ({ offer: id, gadgetId, title: gadgetTitle, ...(spot && { spot }), ...(icon && { icon }) })

/** What a draft says the viewer is looking at, as its message carries it: the workspace stamps the gadget's title itself. */
export const messageFocusOf = ({ gadgetId, spot }: DraftFocus): MessageFocus => (spot ? { gadgetId, spot } : { gadgetId })

/**
 * Whether what a sent message's focus names can be shown beside its chat: a gadget its workspace
 * has kept (`outputs`, the library, once it is read), or one the chat made (`rows`). Not a
 * connection, which the old app shows in a gadget's place and this one does not, nor a gadget
 * that has gone since. Until the library is read, it is taken to be one.
 */
export const canShowFocus = ({ gadgetId }: ItemFocus, workspaceId: string, outputs: readonly OutputSummary[] | undefined, rows: readonly ChatItem[]) =>
  outputs === undefined ||
  outputs.some((output) => output.workspaceId === workspaceId && output.workpieceId === gadgetId) ||
  rows.some((row) => row.kind === 'output' && row.type === 'gadget' && row.workpieceId === gadgetId)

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
