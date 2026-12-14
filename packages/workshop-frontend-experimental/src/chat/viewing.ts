import type { MessageFocus, OutputSummary } from '@gadgets/workshop-shared/api'
import { paneFocus, type FocusOffer } from '@/aside/PaneFocus'
import type { DraftFocus } from '@/blocks/composerDraft'
import type { ChatItem, ItemFocus } from './chatItems'

/** What the pane offers, as a draft's pill has it. */
export const draftFocusOf = ({ id, focus: { gadgetId, gadgetTitle, spot } }: FocusOffer): DraftFocus =>
  ({ offer: id, gadgetId, title: gadgetTitle, ...(spot && { spot }) })

/** What a draft's pill says, as its message carries it: the workspace stamps the gadget's title itself. */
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
 * Called as a message sets off, gives what to call once it has gone: every offer the pane had
 * made by then was that message's, sent with it or left out of it, and is not made to the next,
 * which is likely about the same thing and has no need to say so again. One made while the
 * message was on its way still stands. A skill or command spends nothing: it cannot carry one.
 */
export const offersUpToNow = () => {
  const latest = paneFocus.latest()
  return () => paneFocus.spend(latest)
}
