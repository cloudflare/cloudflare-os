import { useCallback, useState } from 'react'
import type { GadgetFocus, GadgetSummary, MessageFocus, WorkpieceId } from '@gadgets/workshop-shared/api'
import type { GadgetUIFocus } from '../../GadgetUI'
import type { PaneFocus } from './paneFocus'

// A spot, tagged with the gadget and the item of it (see `item`) whose frame reported it.
type GadgetSpot = { gadgetId: WorkpieceId; item?: string; spot: GadgetFocus }

// Offers are numbered in the order they are made, whichever pane makes them (see `FocusOffer`).
let offers = 0
const nextOffer = () => ++offers

/**
 * What the workspace pane shows: the selected workpiece (any of its tabs), activity, or nothing,
 * when it is closed.
 */
export type PaneView = 'workpiece' | 'activity' | null

/**
 * Keeps the spot the selected gadget's frame last reported, for the composer's focus chip. A
 * connection's preview is drawn in a gadget's place, and is one here: `gadget` is its connection.
 * Returns the `GadgetUI` focus to give that frame, wrapping `uiFocus` (from `useFocusUrl`), and
 * the focus the pane offers a message: the gadget whenever the pane is showing it, with the spot
 * once the current frame has reported one, or once a sent message's chip has sent it there.
 * Each new focus signal, the user moving into the frame among them, is a new offer (see `FocusOffer`).
 * Call `onFocusOpened` with that chip's focus as it opens it, `onWorkpieceSelected` as the user
 * picks a workpiece (even the one already selected, which is still a return to it), and
 * `onWorkspaceChange` when the editor moves to another workspace, whose pane has shown nothing yet.
 */
export const usePaneFocus = ({ uiFocus, gadget, pane, singlePane, picks = false, item: itemSpot }: {
  uiFocus: GadgetUIFocus | undefined
  /** The selected workpiece, when it is a gadget. */
  gadget: Pick<GadgetSummary, 'id' | 'title' | 'chatId'> | undefined
  pane: PaneView
  /**
   * Whether the chat and the pane take turns on screen. Closing the pane is then only switching to
   * the chat, so the composer offers what the pane showed when it was last open. Beside the chat,
   * closing it is deliberate, and offers nothing.
   */
  singlePane: boolean
  /**
   * Whether the frame's reader picks things at a spot, as a preview's does: a report with another
   * context under the same anchor is then another thing picked, and a new offer. A gadget's
   * context is what its spot holds, which can change by itself.
   */
  picks?: boolean
  /**
   * The item a preview shows of a connection that reaches several, as a spot: what its frame
   * reports where it has nothing finer to tell, as no spot is for a preview of the connection's
   * one item, and so the spot offered until the frame reports, which a file may take a while to
   * open for. Another item is shown in a frame of its own, and is offered as another gadget is.
   */
  item?: GadgetFocus
}): {
  uiFocus: GadgetUIFocus | undefined
  paneFocus: PaneFocus | undefined
  /** The pane's last offer, made whether or not the pane is showing its gadget. */
  latestOfferId: number
  onFocusOpened: (focus: MessageFocus) => void
  onWorkpieceSelected: () => void
  onWorkspaceChange: () => void
} => {
  const item = itemSpot?.anchor
  // The gadget the pane showed when last open in this workspace; null if it showed something else
  // or hasn't been open. Kept by id, because the selection can move while the pane is closed (the
  // agent's edits pull it along, and a workpiece the pane remembers may be deleted), and the user
  // hasn't seen the gadget it moves to.
  const [lastShown, setLastShown] = useState<WorkpieceId | null>(null)
  const showing = pane === 'workpiece' ? gadget?.id ?? null : null
  if (pane !== null && showing !== lastShown) setLastShown(showing)
  const onWorkspaceChange = useCallback(() => setLastShown(null), [])
  const showsGadget = pane === 'workpiece' ||
    (pane === null && singlePane && gadget !== undefined && gadget.id === lastShown)
  // Tagged with its gadget and item, and dropped once another is selected: the frame a returning
  // selection gets is a new one, which hasn't reported yet.
  const [reported, setReported] = useState<GadgetSpot | null>(null)
  if (reported !== null && (reported.gadgetId !== gadget?.id || reported.item !== item)) setReported(null)
  // The spot a sent message's chip sent the gadget to, as that message recorded it, since a gadget
  // need not report the spot it is sent to. The click records it before the URL selects the gadget
  // and anchor, so it waits for them (`shown`), and stands until the URL moves on or the gadget
  // reports. A frame reset leaves it: opening another gadget's spot starts a new frame.
  const [opened, setOpened] = useState<GadgetSpot & { shown: boolean } | null>(null)
  const showsOpened = opened !== null && opened.gadgetId === gadget?.id && opened.spot.anchor === uiFocus?.anchor
  if (showsOpened && !opened.shown) setOpened({ ...opened, shown: true })
  if (!showsOpened && opened?.shown) setOpened(null)
  // The anchor is the selected gadget's last report, which a frame reset leaves, so a new frame
  // restored to the spot is the same offer. A chip opening another gadget's spot records it before
  // the URL selects that gadget, so it is carried over here, as it is to another item.
  const [offer, setOffer] = useState<{
    id: number; gadgetId: WorkpieceId | undefined; item: string | undefined; anchor: string | undefined; context?: string
  }>(() => ({ id: nextOffer(), gadgetId: gadget?.id, item, anchor: undefined }))
  if (offer.gadgetId !== gadget?.id || offer.item !== item) {
    const anchor = opened?.gadgetId === gadget?.id ? opened?.spot.anchor : undefined
    setOffer({ id: nextOffer(), gadgetId: gadget?.id, item, anchor })
  }
  // Picking another workpiece moves `gadget` along, which is a new offer anyway.
  const onWorkpieceSelected = useCallback(
    () => setOffer(current => ({ ...current, id: nextOffer() })), [])
  const onFocusOpened = ({ gadgetId, spot }: MessageFocus) => {
    // A click that leaves `at` as it is sends the frame nowhere, so its report still stands.
    const opens = spot && !(gadgetId === gadget?.id && spot.anchor === uiFocus?.anchor) ? spot : undefined
    // Opening a chip asks for its focus, even one just dismissed, and a spot it opens is the one the
    // gadget's next report moves from.
    setOffer(current => ({ ...current, id: nextOffer(), anchor: opens ? opens.anchor : current.anchor }))
    if (opens) setOpened({ gadgetId, spot: opens, shown: false })
  }
  if (gadget === undefined) {
    return { uiFocus, paneFocus: undefined, latestOfferId: offer.id, onFocusOpened, onWorkpieceSelected, onWorkspaceChange }
  }
  const gadgetId = gadget.id
  const spot = showsOpened ? opened.spot
    : reported?.gadgetId === gadgetId && reported.item === item ? reported.spot : itemSpot
  return {
    uiFocus: uiFocus && {
      ...uiFocus,
      onFocusChange: focus => {
        uiFocus.onFocusChange(focus)
        setReported(focus && { gadgetId, item, spot: focus })
        setOffer(current => {
          if (current.gadgetId !== gadgetId || current.item !== item) return current
          // What a reader picks is told by the context: another is asked about anew, and one let
          // go asks nothing, wherever the preview then says the reader is, as a cell let go is told
          // by its sheet. Nor does a reader's spot withdrawn, as a refresh lets a pick go, even one
          // that held nothing to tell: the reader asked for nothing, so a chip they turned down
          // stays down.
          const context = picks ? focus?.context : undefined
          const moved = current.anchor !== focus?.anchor
          const withdrawn = focus === null || focus.anchor === item
          const letGo = picks && (withdrawn || (current.context !== undefined && context === undefined))
          const fresh = !letGo && (moved || (context !== undefined && context !== current.context))
          return moved || context !== current.context
            ? { id: fresh ? nextOffer() : current.id, gadgetId, item, anchor: focus?.anchor, context }
            : current
        })
        // A report from the gadget being left mustn't cancel the spot the click is opening.
        setOpened(current => current?.gadgetId === gadgetId ? null : current)
      },
      // A new frame may be running different code, so the old frame's label must not show while
      // it starts, and a frame sent elsewhere has left the spot it reported. The URL keeps the
      // anchor, which the frame is sent to.
      onFocusReset: () => setReported(null),
      // The user's return to the gadget asks for its focus again, even one dismissed or already sent.
      onFocusEnter: () => setOffer(current =>
        current.gadgetId === gadgetId && current.item === item ? { ...current, id: nextOffer() } : current),
    },
    paneFocus: showsGadget
      ? {
          focus: { gadgetId, gadgetTitle: gadget.title, ...(spot && { spot }) },
          offerId: offer.id,
          pendingChatId: gadget.chatId,
        }
      : undefined,
    latestOfferId: offer.id,
    onFocusOpened,
    onWorkpieceSelected,
    onWorkspaceChange,
  }
}
