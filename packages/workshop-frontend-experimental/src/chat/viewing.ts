import type { MessageFocus, OutputSummary } from '@gadgets/workshop-shared/api'
import { paneFocus, type FocusOffer } from '@/aside/PaneFocus'
import type { DraftFocus } from '@/blocks/composerDraft'
import { gadgetLookOf } from '@/components/gadgetLook'
import type { FormatIconName } from '@/components/FormatIcon'
import type { GadgetLook } from '@/prefs/preferenceFields'
import type { ChatItem, ItemFocus } from './chatItems'

// Prefer the chat's live workpiece look when available so closing the pane on a narrow screen
// still reflects background icon completion/failure, while keeping any format-derived preset icon.
const resolveOfferLook = (
  offerLook: GadgetLook | undefined,
  liveLooks: ReadonlyMap<number, GadgetLook | undefined> | undefined,
  gadgetId: number,
): GadgetLook | undefined => {
  if (!liveLooks?.has(gadgetId)) return offerLook
  const live = liveLooks.get(gadgetId)
  if (live) {
    return !live.icon && offerLook?.icon && offerLook.icon !== 'custom'
      ? { ...live, icon: offerLook.icon }
      : live
  }
  if (!offerLook) return undefined
  const icon = offerLook.icon && offerLook.icon !== 'custom' ? offerLook.icon : undefined
  return icon || offerLook.color ? { ...(icon ? { icon } : {}), ...(offerLook.color ? { color: offerLook.color } : {}) } : undefined
}

/** What the pane offers, as a draft has it. */
export const draftFocusOf = (
  { id, look, focus: { gadgetId, gadgetTitle, spot } }: FocusOffer,
  liveLooks?: ReadonlyMap<number, GadgetLook | undefined>,
): DraftFocus => {
  const resolved = resolveOfferLook(look, liveLooks, gadgetId)
  return { offer: id, gadgetId, title: gadgetTitle, ...(spot && { spot }), ...(resolved && { look: resolved }) }
}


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

// A gadget's icon as it is drawn, whole, where anything says how: its own look, or what it was made as.
const drawnAs = (look: GadgetLook | undefined, format: FormatIconName | undefined) => (look || format ? gadgetLookOf(look, format) : undefined)

/**
 * How the gadgets a chat's messages say were in view are drawn, by gadget, for each focus to be
 * drawn as the pane draws its gadget: as the library lists it, or as the chat that made it shows
 * it. Nothing for an app with no icon of its own, or for what is not known, which is drawn as an
 * app is.
 */
export const focusLooksOf = (
  rows: readonly ChatItem[],
  workspaceId: string,
  outputs: readonly OutputSummary[] | undefined,
  liveLooks?: ReadonlyMap<number, GadgetLook | undefined>,
): Record<number, GadgetLook> => {
  // The gadgets the messages name, and how the chat shows each of its own: the rows are read once.
  const named = new Set<number>()
  const made = new Map<number, GadgetLook>()
  for (const row of rows) {
    if (row.kind === 'user' && row.focus) named.add(row.focus.gadgetId)
    else if (row.kind === 'output' && !made.has(row.workpieceId)) {
      const resolved = liveLooks?.has(row.workpieceId) ? liveLooks.get(row.workpieceId) : row.look
      const look = drawnAs(resolved, row.format?.icon)
      if (look) made.set(row.workpieceId, look)
    }
  }
  const looks: Record<number, GadgetLook> = {}
  if (named.size === 0) return looks
  for (const output of outputs ?? []) {
    const resolved = liveLooks?.has(output.workpieceId) ? liveLooks.get(output.workpieceId) : output.look
    const look = output.workspaceId === workspaceId && named.has(output.workpieceId) ? drawnAs(resolved, output.output?.icon) : undefined
    if (look) looks[output.workpieceId] = look
  }
  for (const gadgetId of named) {
    const live = liveLooks?.get(gadgetId)
    const look = looks[gadgetId] ?? made.get(gadgetId) ?? (live ? drawnAs(live, undefined) : undefined)
    if (look) looks[gadgetId] = look
  }
  return looks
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
