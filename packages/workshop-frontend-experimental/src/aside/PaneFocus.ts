import type { GadgetFocus, MessageFocus } from '@gadgets/workshop-shared/api'
import type { FormatIconName } from '@/components/FormatIcon'
import { sameGadgetLook } from '@/components/gadgetLook'
import type { GadgetLook } from '@/prefs/preferenceFields'

/** A gadget the pane beside the page shows, as a message's focus names it. */
export type ShownGadget = {
  workspaceId: string
  gadgetId: number
  /**
   * Its title as it is now, once its workspace has said it is one of its gadgets. Until then
   * what its page reports is kept, but it is not offered: a message that names what the
   * workspace does not have is refused whole.
   */
  title?: string
  /** The chat it is still to be kept in, where it is one a chat made that nobody has kept yet. */
  pendingChatId?: number
  /** The gadget's format icon, for resolving live look updates after the pane unmounts. */
  format?: FormatIconName
  /** How the pane draws its icon: as an app's, without one. */
  look?: GadgetLook
}

/** A message's focus with the title of its gadget, as it is drawn. */
export type TitledFocus = MessageFocus & { gadgetTitle: string }

/** What the pane shows, offered to the next message as what it is about. */
export type FocusOffer = {
  /**
   * Counts up with each new sign of where the user is (the gadget shown, even again; a spot
   * other than the last reported; the user going into its page; a sent message's focus opened),
   * so that taking it off a draft, or sending a message, turns down only this one. The same
   * spot reported again, or a new page sent back to it, is the same offer.
   */
  id: number
  /** The workspace the gadget is in, which is the only one whose chats can say it. */
  workspaceId: string
  focus: TitledFocus
  /** The chat the gadget is still to be kept in, which is the only one that can say it meanwhile. */
  pendingChatId?: number
  /** The gadget's format icon, for resolving live look updates after the pane unmounts. */
  format?: FormatIconName
  /** How the gadget's icon is drawn, for the offer to be drawn as the pane draws it. */
  look?: GadgetLook
}

const keyOf = ({ workspaceId, gadgetId }: Pick<ShownGadget, 'workspaceId' | 'gadgetId'>) => `${workspaceId}/${gadgetId}`

const sameSpot = (a: GadgetFocus | undefined, b: GadgetFocus | undefined) =>
  a?.anchor === b?.anchor && a?.label === b?.label && a?.context === b?.context

const sameOffer = (a: FocusOffer | undefined, b: FocusOffer | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.id === b.id && a.workspaceId === b.workspaceId && a.pendingChatId === b.pendingChatId && a.format === b.format && sameGadgetLook(a.look, b.look) &&
    a.focus.gadgetId === b.focus.gadgetId && a.focus.gadgetTitle === b.focus.gadgetTitle && sameSpot(a.focus.spot, b.focus.spot))

/**
 * What the pane beside the page shows of a gadget, for the composer to offer a message as its
 * focus: the gadget whenever the pane shows one, with the spot its page last reported, or the one
 * a sent message's focus sent it to. The rules are workshop-frontend's `usePaneFocus`, with no
 * React. An offer goes with one message at most: sending one, with it or without, turns down
 * every offer made so far (`spend`), until a new sign of where the user is makes another.
 * Observable through `subscribe`/`getSnapshot` (for `useSyncExternalStore`).
 */
export class PaneFocus {
  #listeners = new Set<() => void>()
  #offers = 0
  // The gadget the pane shows, or showed when it was last put away on a narrow screen (`leave`),
  // which it then is (`away`) until the pane shows something again.
  #shown: ShownGadget | undefined
  #away = false
  // What its page last reported, dropped as the page is replaced or sent elsewhere.
  #reported: GadgetFocus | undefined
  // The anchor the address names for it.
  #anchor: string | undefined
  // The spot a sent message's focus sent a gadget to, as that message has it, since a gadget
  // need not report the spot it is sent to. Opening it says so before the pane shows the gadget
  // there, so it waits for that (`shown`), and stands until the address moves on or the gadget reports.
  #opened: { key: string; spot: GadgetFocus; shown: boolean } | undefined
  // The latest offer: whose it is, and the anchor it was made for, which a page being replaced
  // leaves, so that a new page sent back to the spot is the same offer.
  #offer: { id: number; key: string | undefined; anchor: string | undefined } = { id: 0, key: undefined, anchor: undefined }
  // Every offer up to this one went with a message, or was passed over by one.
  #spent = 0
  #snapshot: FocusOffer | undefined

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  /** The offer that stands, if any: nothing while the pane shows no gadget, or once a message has gone since it was made. */
  getSnapshot = () => this.#snapshot

  /**
   * What the pane shows: a gadget, where another than before is a new offer and the same one
   * again only takes its title; or anything else (a file, a worktree), which offers nothing. A
   * gadget shown again after the pane was put away with it (`leave`) is offered anew, where it was.
   */
  show(gadget: ShownGadget | undefined) {
    const key = gadget && keyOf(gadget)
    const back = this.#away
    this.#away = false
    if (key === undefined || this.#shown === undefined || keyOf(this.#shown) !== key) this.#reported = this.#anchor = undefined
    this.#shown = gadget
    if (this.#offer.key !== key) this.#offer = { id: ++this.#offers, key, anchor: key !== undefined && this.#opened?.key === key ? this.#opened.spot.anchor : undefined }
    else if (back && key !== undefined) this.#offer = { ...this.#offer, id: ++this.#offers }
    this.#publish()
  }

  /**
   * The pane has gone. Beside the page that is deliberate, and offers nothing. `keep`, on a
   * narrow screen, where the pane is over the chat and putting it away is the only way to the
   * composer, what it showed is still offered, with the spot last reported, until it shows
   * something else.
   */
  leave(keep: boolean) {
    if (keep) this.#away = this.#shown !== undefined
    else this.show(undefined)
  }

  /** The address names `anchor` for the gadget shown. */
  addressed(anchor: string | undefined) {
    this.#anchor = anchor
    this.#publish()
  }

  /** The gadget's page reported where the user is, or nowhere more than the gadget itself. */
  report(focus: GadgetFocus | null) {
    const key = this.#shown && keyOf(this.#shown)
    if (key === undefined) return
    this.#reported = focus ?? undefined
    if (this.#offer.key === key && this.#offer.anchor !== focus?.anchor) this.#offer = { id: ++this.#offers, key, anchor: focus?.anchor }
    // A report from the gadget being left does not cancel the spot being opened in another.
    if (this.#opened?.key === key) this.#opened = undefined
    this.#publish()
  }

  /**
   * What the page reported no longer stands: a new page may run other code, whose label is not
   * this one's, and a page sent elsewhere has left the spot. The offer stays as it is.
   */
  reset() {
    if (this.#reported === undefined) return
    this.#reported = undefined
    this.#publish()
  }

  /**
   * The user came back to what the pane shows: by going into the gadget's page, with a click or
   * Tab, or by choosing to show it where it is shown already. That asks for its focus again,
   * even one turned down or sent.
   */
  returned() {
    if (!this.#shown) return
    this.#offer = { ...this.#offer, id: ++this.#offers }
    this.#publish()
  }

  /**
   * A sent message's focus is being opened, in `workspaceId`: that asks for it again, and the
   * spot it names is the one the gadget's next report moves from.
   */
  open(workspaceId: string, { gadgetId, spot }: MessageFocus) {
    const key = keyOf({ workspaceId, gadgetId })
    const here = this.#shown !== undefined && keyOf(this.#shown) === key
    // One that leaves the address as it is sends the page nowhere, so what it reported stands.
    const opens = spot && !(here && spot.anchor === this.#anchor) ? spot : undefined
    this.#offer = { ...this.#offer, id: ++this.#offers, anchor: opens ? opens.anchor : this.#offer.anchor }
    if (opens) this.#opened = { key, spot: opens, shown: false }
    this.#publish()
  }

  /** The latest offer made, whether or not it stands. */
  latest = () => this.#offer.id

  /** A message went: every offer up to `offer` was its, sent with it or not. One made since stands. */
  spend(offer: number) {
    if (offer <= this.#spent) return
    this.#spent = offer
    this.#publish()
  }

  #publish() {
    const shown = this.#shown
    const key = shown && keyOf(shown)
    // The spot opened is the composer's once the pane shows its gadget there, until the address moves on.
    const opened = this.#opened
    const showsOpened = opened !== undefined && opened.key === key && opened.spot.anchor === this.#anchor
    if (opened && showsOpened && !opened.shown) this.#opened = { ...opened, shown: true }
    if (opened?.shown && !showsOpened) this.#opened = undefined
    const spot = showsOpened ? opened.spot : this.#reported
    const title = shown?.title
    const next: FocusOffer | undefined = shown && title !== undefined && this.#offer.key === key && this.#offer.id > this.#spent
      ? {
          id: this.#offer.id,
          workspaceId: shown.workspaceId,
          focus: { gadgetId: shown.gadgetId, gadgetTitle: title, ...(spot && { spot }) },
          ...(shown.pendingChatId !== undefined && { pendingChatId: shown.pendingChatId }),
          ...(shown.format !== undefined && { format: shown.format }),
          ...(shown.look && { look: shown.look }),

        }
      : undefined
    if (sameOffer(this.#snapshot, next)) return
    this.#snapshot = next
    for (const listener of this.#listeners) listener()
  }
}

/** What the pane beside the page offers: the app has one pane, and so one of these. */
export const paneFocus = new PaneFocus()

/**
 * The offer as a message to a chat may carry it: `chatId` in `workspaceId`, or with no chat, one
 * still to start there. The server refuses a whole message whose focus names a gadget of another
 * workspace, or one still to be kept in another chat, so such a focus is not offered at all.
 */
export const focusFor = (offer: FocusOffer | undefined, workspaceId: string | undefined, chatId?: number): FocusOffer | undefined =>
  offer && offer.workspaceId === workspaceId && (offer.pendingChatId === undefined || offer.pendingChatId === chatId) ? offer : undefined
