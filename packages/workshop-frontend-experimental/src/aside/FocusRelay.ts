import type { GadgetFocus } from '@gadgets/workshop-shared/api'
import type { HostEvents, NavigateStub } from './gadgetSandbox'

/** Who keeps where the user is in a gadget, which its pages report and are sent back to. */
export type FocusKeeper = {
  /**
   * The spot a page is sent to as it registers: the one kept, once the reports so far have
   * reached it. A reload can replace the page while its last report is still on its way there.
   */
  latestAnchor(): string | undefined
  /** The page reported where the user is. Null also clears a spot that no longer resolves. */
  onReport(focus: GadgetFocus | null): void
  /**
   * What the page reported no longer stands: it was replaced, or is being sent to a spot, which
   * it may never report. The spot kept stays, as the page is about to be sent to it.
   */
  onReset(): void
}

// What is held of the page showing, through its host.
type Page = {
  /** Our own copy of how the page registered to be sent to a spot. */
  navigate: NavigateStub | null
  /** The sends, each started once the one before has settled. */
  navigating: Promise<void>
  /** Counts what the page was to be sent to, a spot taken away among them, so that one replaced while it waited is never sent. */
  targets: number
  /** Whether a send is under way, and whether one waits to start after it: while one waits, what the page reports is of a spot it is about to leave. */
  running: boolean
  waiting: boolean
}

/**
 * Between a gadget's pages and whoever keeps where the user is in it (`GadgetHost.reportFocus`
 * and `onNavigate`), ported from workshop-frontend's `GadgetUI`: what a page reports is passed
 * on, and a page is sent to the spot kept as it registers, which is how a gadget is where it was
 * left after its code changes or the app is loaded again, and to a spot the user goes to some
 * other way (`sendTo`). A page's sends never overlap: each waits for the one before, and one
 * replaced while it waited is skipped. A send that fails, or that the page says no longer
 * resolves, clears the spot kept, unless anything has happened since: by then the user has moved
 * on, or the failure is only that of a page or a registration that was replaced.
 */
export class FocusRelay {
  #keeper: FocusKeeper | undefined
  #page: Page | undefined
  // Counts every report, send, registration and replaced page: a send that fails clears the spot only if this has not moved since.
  #epoch = 0

  constructor(private readonly reportProblem: (message: string) => void) {}

  /** Says who keeps the spot. With no one, what a page reports goes nowhere and it is never sent anywhere. */
  listen(keeper: FocusKeeper | undefined) {
    this.#keeper = keeper
  }

  /** A page connected, in place of any before it: what its host passes on of where the user is. */
  connect(): Pick<HostEvents, 'reportFocus' | 'onNavigate'> {
    this.disconnect()
    const page: Page = { navigate: null, navigating: Promise.resolve(), targets: 0, running: false, waiting: false }
    this.#page = page
    return {
      reportFocus: (focus) => {
        if (this.#page !== page || !this.#keeper) return
        if (page.running && page.waiting) return
        ++this.#epoch
        this.#keeper.onReport(focus)
      },
      onNavigate: async (navigate) => {
        if (this.#page !== page || !this.#keeper) return
        // What the registration before was sent no longer decides where the page ends up.
        ++this.#epoch
        page.navigate?.[Symbol.dispose]()
        page.navigate = navigate.dup()
        const anchor = this.#keeper.latestAnchor()
        if (anchor !== undefined) await this.#send(page, anchor)
      },
    }
  }

  /**
   * The page has gone, or is about to: what it said is dropped. `quietly`, as when the gadget is
   * no longer shown at all, the keeper is not told, and what it last heard stands.
   */
  disconnect(quietly = false) {
    const page = this.#page
    if (!page) return
    this.#page = undefined
    ++this.#epoch
    page.navigate?.[Symbol.dispose]()
    if (!quietly) this.#keeper?.onReset()
  }

  /**
   * The spot kept was set by something other than the page's own report, such as a link that was
   * followed: the page is sent there. With none (`undefined`), a send that waits is dropped; one
   * under way goes on, and what it draws stays.
   */
  sendTo(anchor: string | undefined) {
    // Newer than a send still under way, even with no page to send.
    ++this.#epoch
    const page = this.#page
    if (page && anchor === undefined) {
      ++page.targets
      page.waiting = false
    }
    if (!page?.navigate || anchor === undefined) return
    this.#keeper?.onReset()
    void this.#send(page, anchor)
  }

  // Sends the page to `anchor` once its earlier sends have settled, as a slow one finishing last
  // would undo it, and only if nothing newer has come meanwhile.
  #send(page: Page, anchor: string) {
    const target = ++page.targets
    page.waiting = true
    page.navigating = page.navigating.then(async () => {
      if (target !== page.targets) return
      page.waiting = false
      if (!page.navigate || this.#page !== page) return
      page.running = true
      await this.#call(page.navigate, anchor)
      page.running = false
    })
    return page.navigating
  }

  async #call(navigate: NavigateStub, anchor: string) {
    const epoch = ++this.#epoch
    let resolved: boolean
    try {
      const result: unknown = await navigate(anchor)
      // Anything but false: a page that forgets to answer does not lose the user's place.
      resolved = result !== false
      // One that answers with an object or a stub by mistake does not leave it held.
      if ((typeof result === 'object' && result !== null) || typeof result === 'function') (result as Partial<Disposable>)[Symbol.dispose]?.()
    } catch (error) {
      resolved = false
      if (epoch === this.#epoch) this.reportProblem(`host.onNavigate()'s callback failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (resolved || epoch !== this.#epoch) return
    this.#keeper?.onReport(null)
  }
}
