/**
 * How long after a write to the address later reports are held back, the last of them written
 * when it ends: browsers limit how often an address is replaced, and a drag across a gadget
 * reports with every move.
 */
export const FOCUS_ADDRESS_WRITE_DELAY = 300

// Open for the delay after a write, holding the latest report since.
type Hold = { timer: ReturnType<typeof setTimeout>; pending: { anchor: string | undefined } | null }

/**
 * Keeps the spot a gadget's page reports in the address (`at`), and tells its own writes coming
 * back from the address being set any other way: a link that was followed, a sent message's
 * focus that was opened, going back. Ported from workshop-frontend's `useFocusUrl`, with no React.
 * A report after a quiet spell is written at once, and a burst at most every
 * `FOCUS_ADDRESS_WRITE_DELAY`. One for each gadget shown: what is held for one never lands on the
 * next.
 */
export class FocusAddress {
  // The anchor the address names, as far as it has said.
  #anchor: string | undefined
  // The hold a write opens. A report that finds none is written at once.
  #hold: Hold | undefined
  // The anchors written that have not come back through the address yet, oldest first. The
  // address changing to one of them is that write landing; to anything else, it was set elsewhere.
  #unacknowledged: (string | undefined)[] = []

  /** `write` replaces the address's anchor, which then comes back through `addressed`; `anchor` is what it names to start with. */
  constructor(private readonly write: (anchor: string | undefined) => void, anchor?: string) {
    this.#anchor = anchor
  }

  /**
   * The address names `anchor` now. Says whether it was set elsewhere rather than by a write
   * from here landing, which is when the page is to be sent there; a report still waiting to be
   * written is then dropped, as the address is newer than it.
   */
  addressed(anchor: string | undefined): boolean {
    if (anchor === this.#anchor) return false
    this.#anchor = anchor
    const landed = this.#unacknowledged.indexOf(anchor)
    this.#unacknowledged = landed < 0 ? [] : this.#unacknowledged.slice(landed + 1)
    if (landed < 0) this.#release()
    return landed < 0
  }

  /** The page reported the spot the user is at, or none. */
  report(anchor: string | undefined) {
    // A page that only ever reports none has nothing to clear. The address may not show the last write yet, which none must still clear.
    const pending = anchor === undefined && this.#written() === undefined ? null : { anchor }
    if (this.#hold) this.#hold.pending = pending
    else if (pending) this.#write(pending.anchor)
  }

  /** The anchor the address will name once every report so far has reached it. */
  latestAnchor = () => (this.#hold?.pending ? this.#hold.pending.anchor : this.#written())

  /** Drops what waits to be written, as when another gadget is shown. */
  stop() {
    this.#release()
    this.#unacknowledged = []
  }

  // The anchor the address will name once every write so far has landed.
  #written() {
    return this.#unacknowledged.length > 0 ? this.#unacknowledged.at(-1) : this.#anchor
  }

  #write(anchor: string | undefined) {
    // A write that leaves the anchor as it is never comes back as a change.
    if (anchor !== this.#written()) this.#unacknowledged.push(anchor)
    const hold: Hold = {
      timer: setTimeout(() => {
        this.#hold = undefined
        if (hold.pending) this.#write(hold.pending.anchor)
      }, FOCUS_ADDRESS_WRITE_DELAY),
      pending: null,
    }
    this.#hold = hold
    this.write(anchor)
  }

  // Ends the hold too, so that the next report is not held back behind a write it has nothing to do with.
  #release() {
    if (!this.#hold) return
    clearTimeout(this.#hold.timer)
    this.#hold = undefined
  }
}
