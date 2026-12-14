import type { GadgetFocus, MessageFocus } from '@gadgets/workshop-shared/api'
import type { FormatIconName } from '@/components/FormatIcon'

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
  /**
   * The one chat whose messages may name it: the chat it is still to be kept in, where it is one a
   * chat made that nobody has kept yet, or the chat a connection was shown beside.
   */
  chatId?: number
  /** What it was made as, which the pane draws it with: nothing for an app. */
  icon?: FormatIconName
  /**
   * Where it is offered at until its page reports a spot: the one item of a connection drawn, so
   * that a message sent before its page has said anything still names that item.
   */
  spot?: GadgetFocus
  /**
   * Whether its page's reader picks things at a spot, as a connection's preview does: a report
   * with another context under the same anchor is then another thing picked, and a new offer. A
   * gadget's context is what its spot holds, which can change by itself.
   */
  picks?: boolean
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
  /** The one chat that can say it (`ShownGadget.chatId`). */
  chatId?: number
  /** What the gadget was made as, for the offer to be drawn as the pane draws it. */
  icon?: FormatIconName
}

const keyOf = ({ workspaceId, gadgetId }: Pick<ShownGadget, 'workspaceId' | 'gadgetId'>) => `${workspaceId}/${gadgetId}`

const sameSpot = (a: GadgetFocus | undefined, b: GadgetFocus | undefined) =>
  a?.anchor === b?.anchor && a?.label === b?.label && a?.context === b?.context

const sameOffer = (a: FocusOffer | undefined, b: FocusOffer | undefined) =>
  a === b || (a !== undefined && b !== undefined && a.id === b.id && a.workspaceId === b.workspaceId && a.chatId === b.chatId && a.icon === b.icon &&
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
  #offer: { id: number; key: string | undefined; anchor: string | undefined; context?: string } = { id: 0, key: undefined, anchor: undefined }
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
   * Another item of one connection, as another file of one folder, is another thing shown, as is
   * one connection shown beside another chat: what was reported and turned down was the last one's.
   */
  show(gadget: ShownGadget | undefined) {
    const key = gadget && keyOf(gadget)
    const back = this.#away
    this.#away = false
    const other = gadget !== undefined && (gadget.spot?.anchor !== this.#shown?.spot?.anchor ||
      // A gadget still to be kept losing its chat, as it is kept, is the same thing shown; a
      // preview's chat changes only as it is shown beside another, or none.
      (gadget.picks ? gadget.chatId !== this.#shown?.chatId
        : gadget.chatId !== undefined && this.#shown?.chatId !== undefined && gadget.chatId !== this.#shown.chatId))
    if (key === undefined || other || this.#shown === undefined || keyOf(this.#shown) !== key) this.#reported = this.#anchor = undefined
    this.#shown = gadget
    // Made at the spot it is offered at, and a preview's for what is picked there: the one being
    // opened, else the item drawn, which its page reporting is then no new sign.
    if (this.#offer.key !== key || other) {
      const at = key !== undefined && this.#opened?.key === key ? this.#opened.spot : gadget?.spot
      this.#offer = { id: ++this.#offers, key, anchor: at?.anchor, context: gadget?.picks ? at?.context : undefined }
    } else if (back && key !== undefined) this.#offer = { ...this.#offer, id: ++this.#offers }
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
    const shown = this.#shown
    if (shown === undefined) return
    const key = keyOf(shown)
    this.#reported = focus ?? undefined
    const offer = this.#offer
    // What a reader picks is told by the context: another is asked about anew, and one let go,
    // as a refresh lets a pick go, asks nothing, nor does a return to the item drawn: the reader
    // asked for nothing, so an offer that went stays gone.
    const context = shown.picks ? focus?.context : undefined
    const moved = offer.anchor !== focus?.anchor
    if (offer.key === key && (moved || context !== offer.context)) {
      const letGo = shown.picks === true &&
        (focus === null || focus.anchor === shown.spot?.anchor || (offer.context !== undefined && context === undefined))
      this.#offer = { id: letGo ? offer.id : ++this.#offers, key, anchor: focus?.anchor, context }
    }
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
   * even one turned down or sent. Going into its page (`entered`) is going to what it reported
   * there, over a spot a sent message's focus opened.
   */
  returned(entered = false) {
    if (!this.#shown) return
    const live = entered && this.#opened?.shown ? this.#reported : undefined
    if (live) this.#opened = undefined
    this.#offer = { ...this.#offer, id: ++this.#offers, ...live && { anchor: live.anchor, context: this.#shown.picks ? live.context : undefined } }
    this.#publish()
  }

  /**
   * A sent message's focus is being opened, in `workspaceId`: that asks for it again, and the
   * spot it names is the one the gadget's next report moves from.
   */
  open(workspaceId: string, { gadgetId, spot }: MessageFocus) {
    const key = keyOf({ workspaceId, gadgetId })
    const here = this.#shown !== undefined && keyOf(this.#shown) === key
    // One that leaves the address as it is sends the page nowhere, so what it reported stands,
    // unless what it names is a preview's pick, which no address holds.
    const opens = spot && !(here && spot.anchor === this.#anchor && !this.#shown?.picks) ? spot : undefined
    const at = opens ?? this.#reported
    this.#offer = { ...this.#offer, id: ++this.#offers, ...at && { anchor: at.anchor, context: this.#shown?.picks ? at.context : undefined } }
    this.#opened = opens && { key, spot: opens, shown: false }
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
    const spot = showsOpened ? opened.spot : this.#reported ?? shown?.spot
    const title = shown?.title
    const next: FocusOffer | undefined = shown && title !== undefined && this.#offer.key === key && this.#offer.id > this.#spent
      ? {
          id: this.#offer.id,
          workspaceId: shown.workspaceId,
          focus: { gadgetId: shown.gadgetId, gadgetTitle: title, ...(spot && { spot }) },
          ...(shown.chatId !== undefined && { chatId: shown.chatId }),
          ...(shown.icon !== undefined && { icon: shown.icon }),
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
 * workspace, or one still to be kept in another chat, so such a focus is not offered at all; and
 * one on a connection, which the message would give its chat, is offered only beside the chat
 * that showed it, as a wide screen, which shows it beside that chat alone, has it.
 */
export const focusFor = (offer: FocusOffer | undefined, workspaceId: string | undefined, chatId?: number): FocusOffer | undefined =>
  offer && offer.workspaceId === workspaceId && (offer.chatId === undefined || offer.chatId === chatId) ? offer : undefined
