import { newMessagePortRpcSession, type RpcStub } from 'capnweb'
import { GATEKEEPER_ERROR_CODES, getGatekeeperErrorCode, type ActionLogEntry, type Overseer, type UiBundle } from '@gadgets/workshop-shared/api'
import { ActionUpdates } from '@/chat/ChatSubscriber'
import { itemOf } from '@/chat/viewing'
import { FocusRelay, type FocusKeeper } from './FocusRelay'
import type { GadgetUi } from './GadgetConnection'
import { GadgetFrameRoot, HANDSHAKE_MESSAGE, WorkshopGadgetHost, gadgetPage } from './gadgetSandbox'

/** What a connection's preview shows: never `none`, as a connection that draws nothing offers none. */
export type ConnectionUi = Exclude<GadgetUi, { status: 'none' | 'unconfirmed' }>

/** A stub, which says when what it reaches can no longer be reached. */
type Breakable = { onRpcBroken(callback: (error: unknown) => void): void }

/** The part of a connection the preview uses, and the lease that must be disposed. */
export type PreviewGatekeeper = {
  /** The code its gatekeeper supplies to draw what it reaches (`Gatekeeper.getGadgetUi()`). */
  getUiBundle(): Promise<UiBundle | null>
  /** A session to the connection, for that code to read through: on the chat's branch where one is given. */
  connectToGadget(chatId?: number): Promise<Disposable & Breakable> & Disposable & Breakable
} & Disposable

/** The part of a workspace's Overseer the preview uses, and the lease that must be disposed. */
export type PreviewOverseer = {
  getGatekeeperById(id: number): PreviewGatekeeper
  subscribeToActions(subscriber: Parameters<RpcStub<Overseer>['subscribeToActions']>[0], startAfter?: Date): Promise<Disposable>
} & Disposable & Breakable

export type ConnectionPreviewOptions = {
  /**
   * The one item drawn, which the connection's code is sent to once it asks how
   * (`GadgetHost.onNavigate`), where whoever keeps where the user is in it has no spot in it yet.
   */
  item?: string
  /** Reads on this chat's branch (Fork), which shows its changes and the user's own there. */
  chatId?: number
  /** Escape was pressed in the page, which keeps its keys from the app. */
  onEscape?: () => void
  /** Where the pointer is over the page, as far down its frame: a frame keeps its pointer from the window. */
  onPointerAt?: (y: number) => void
}

// Not a latency budget: past this, the reply is taken to be never coming, and a retry is offered.
const UI_TIMEOUT = 20_000
// Long enough to fold a burst of queued edits into one redraw.
const REFRESH_DELAY = 300
// After its workspace was lost, it is drawn again at once, then after these, doubling.
const RETRY_DELAY = { first: 1000, most: 10_000 }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * What a connection reaches, drawn by the code its gatekeeper supplies (`hasGadgetUi`), live:
 * loaded into a page for a sandboxed frame as a gadget's UI is, and connected, once the page asks,
 * to a session to the connection, which stands where a gadget's server would. The page only
 * reads. Its reads show the changes waiting on the connection, marked, and it is told to read again
 * (`{ type: 'refresh' }`) as the actions on what it draws change. When its workspace goes, as when
 * it restarts, it is loaded again, the page staying until the new one takes its place. Where the
 * user is in it is passed on and sent back as a gadget's is (`FocusRelay`), starting at the one item
 * drawn. Observable through `subscribe`/`getSnapshot` (for `useSyncExternalStore`).
 */
export class ConnectionPreview {
  #listeners = new Set<() => void>()
  #ui: ConnectionUi = { status: 'loading' }
  #run = 0
  #loads = 0
  #overseer: PreviewOverseer | undefined
  #gatekeeper: PreviewGatekeeper | undefined
  #actions: Promise<Disposable> | undefined
  #link: { session: Disposable; server: Disposable } | undefined
  #frame: () => Window | null | undefined = () => undefined
  #refresh: ReturnType<typeof setTimeout> | undefined
  #retryDelay = 0
  #retry: ReturnType<typeof setTimeout> | undefined
  #created: number | undefined
  // Between its pages and whoever keeps where the user is in it. What a page asks of the app that
  // cannot be taken goes nowhere: a preview's code is its service's, with no agent to read its console.
  #focus = new FocusRelay(() => {})
  // Whoever keeps the spot, with the one item drawn as where a page starts where they have none in
  // it, as an address edited by hand may name a spot in another item, which would be drawn under this one's name.
  #startingAtItem = (keeper?: FocusKeeper): FocusKeeper => ({
    latestAnchor: () => {
      const { item } = this.options
      const kept = keeper?.latestAnchor()
      return kept === undefined || (item !== undefined && itemOf(kept) !== item) ? item : kept
    },
    onReport: (focus) => keeper?.onReport(focus),
    onReset: () => keeper?.onReset(),
  })

  /** `open` connects to the connection's workspace; the preview disposes what it returns. */
  constructor(
    private readonly open: () => PreviewOverseer,
    private readonly gatekeeperId: number,
    private readonly options: ConnectionPreviewOptions = {},
  ) {
    this.#focus.listen(this.#startingAtItem())
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getSnapshot = () => this.#ui

  /** Says which window the page is showing in. Only that one is listened to: anything can post to this window. */
  showIn = (frame: () => Window | null | undefined) => {
    this.#frame = frame
  }

  /**
   * Says who keeps where the user is in what is drawn (`GadgetHost.reportFocus`): they hear what its
   * pages report, and each page is sent to the spot they keep as it asks how, or else to the one
   * item drawn. With no one, a page's reports go nowhere.
   */
  keepFocus = (keeper: FocusKeeper | undefined) => this.#focus.listen(this.#startingAtItem(keeper))

  /** Sends the page shown to a spot the user went to some other way than in it, such as a sent message's focus (see `FocusRelay.sendTo`). */
  sendTo = (anchor: string | undefined) => this.#focus.sendTo(anchor)

  start() {
    window.addEventListener('message', this.#received)
    void this.#load(++this.#run)
  }

  /** Lets it go. Whoever keeps where the user was in it is not told its page went, so what they last heard stands. */
  stop() {
    this.#run++
    window.removeEventListener('message', this.#received)
    clearTimeout(this.#refresh)
    clearTimeout(this.#retry)
    this.#close(true)
  }

  /** Loads it again from the start, as after it could not be. */
  reload = () => {
    const run = ++this.#run
    clearTimeout(this.#retry)
    this.#retryDelay = 0
    this.#close()
    void this.#load(run)
  }

  /**
   * Run `run` lost the connection, such as when its workspace restarted, and with it the page's
   * reads. A page that is shown is loaded again, again and again until one loads, staying until
   * the new one takes its place; anything else is left to the load, which says why it failed.
   */
  #lost(run: number) {
    if (run !== this.#run || this.#ui.status !== 'ready') return
    const next = ++this.#run
    this.#close()
    // At once the first time, then after growing waits until one loads: with the workspace still
    // away, each new connection to it is lost as soon as it is made.
    const delay = this.#retryDelay
    this.#retryDelay = Math.min(delay ? delay * 2 : RETRY_DELAY.first, RETRY_DELAY.most)
    if (delay === 0) return void this.#load(next, true)
    this.#retry = setTimeout(() => {
      if (next === this.#run) void this.#load(next, true)
    }, delay)
  }

  /**
   * Whether an action restarted the connection: saving what it was to create moves it onto what
   * was created, which ends every session to it without the session saying so. Said once: a new
   * subscription may be told of the same one again, where this clock is behind the server's.
   */
  #restarts(entry: ActionLogEntry) {
    if (entry.type !== 'action' || entry.gatekeeperId !== this.gatekeeperId || !entry.creation || entry.state !== 'approved') return false
    if (this.#created === entry.id) return false
    this.#created = entry.id
    return true
  }

  /**
   * Whether an action deleted the connection: denying what it was to create (`creation`) discards
   * it, so that there is nothing left to draw, nor for a message to name.
   */
  #discards(entry: ActionLogEntry) {
    return entry.type === 'action' && entry.gatekeeperId === this.gatekeeperId && entry.creation === true && entry.state === 'rejected'
  }

  /** The connection is gone: what was drawn of it goes, and is not loaded again. */
  #discarded() {
    this.#run++
    clearTimeout(this.#refresh)
    clearTimeout(this.#retry)
    this.#close()
    this.#publish({ status: 'failed', message: 'It was discarded, so there is nothing to show.' })
  }

  /** Run `run`'s connection was restarted: it is loaded again, a page that is shown staying until then. */
  #restarted(run: number) {
    if (this.#ui.status !== 'ready') return this.reload()
    this.#retryDelay = 0
    this.#lost(run)
  }

  #publish(ui: ConnectionUi) {
    this.#ui = ui
    for (const listener of this.#listeners) listener()
  }

  async #load(run: number, quietly = false) {
    const load = ++this.#loads
    if (!quietly) this.#publish({ status: 'loading' })
    const overseer = (this.#overseer = this.open())
    overseer.onRpcBroken(() => this.#lost(run))
    const gatekeeper = (this.#gatekeeper = overseer.getGatekeeperById(this.gatekeeperId))
    // Entries from before it opened are skipped: its first read already shows them.
    this.#actions = overseer.subscribeToActions(new ActionUpdates((entry) => {
      if (run !== this.#run) return
      if (this.#discards(entry)) this.#discarded()
      else if (this.#restarts(entry)) this.#restarted(run)
      else if (this.#redraws(entry)) this.#refreshSoon()
    }), new Date())
    this.#actions.catch(() => {})
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const bundle = await Promise.race([
        gatekeeper.getUiBundle(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Timed out loading this preview.')), UI_TIMEOUT)
        }),
      ])
      if (run !== this.#run) return
      this.#retryDelay = 0
      if (!bundle) throw new Error('Its service draws nothing for it.')
      this.#publish({ status: 'ready', page: gadgetPage(bundle).html, load })
    } catch (error) {
      if (run !== this.#run) return
      // Held back until its workspace restarts, as after a creation in one a collaborator has
      // open: the page stays, and it is tried again as after a lost connection.
      if (quietly && getGatekeeperErrorCode(error) === GATEKEEPER_ERROR_CODES.pendingRestart) return this.#lost(run)
      this.#publish({ status: 'failed', message: messageOf(error) })
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Whether an action changes what is drawn: the connection's own, or the one item's. Its own
   * reads are logged on it as observations, which would never stop it reading again. A change to
   * the connection as a whole that was carried out, such as a move, may leave an item out of reach,
   * which its next read says.
   */
  #redraws(entry: ActionLogEntry) {
    if (entry.type !== 'action' || entry.gatekeeperId !== this.gatekeeperId) return false
    const { item } = this.options
    const anchor = entry.description.location?.anchor
    return item === undefined || anchor === item || (anchor === undefined && entry.state === 'approved')
  }

  #refreshSoon() {
    clearTimeout(this.#refresh)
    this.#refresh = setTimeout(() => this.#frame()?.postMessage({ type: 'refresh' }, '*'), REFRESH_DELAY)
  }

  #received = (event: MessageEvent) => {
    // The frame has no origin, which reads as "null".
    if (!event.source || event.source !== this.#frame() || event.origin !== 'null') return
    if (event.data === HANDSHAKE_MESSAGE && event.ports[0]) this.#connect(event.ports[0])
    // A preview asks how much of its foot the app covers, to keep what it puts there clear: the
    // pane lays nothing over it.
    else if ((event.data as { type?: unknown } | null)?.type === 'foot') this.#frame()?.postMessage({ type: 'foot', covers: 0 }, '*')
  }

  #connect(port: MessagePort) {
    const gatekeeper = this.#gatekeeper
    if (!gatekeeper || this.#ui.status !== 'ready') {
      port.close()
      return
    }
    this.#unlink()
    // Not waited for: the page's first calls are pipelined on it.
    const server = gatekeeper.connectToGadget(this.options.chatId)
    const run = this.#run
    let connected = false
    server.then(() => {
      connected = true
    }, (error: unknown) => {
      if (run !== this.#run || this.#link?.server !== server) return
      this.#unlink()
      this.#publish({ status: 'failed', message: `Couldn’t connect to it: ${messageOf(error)}` })
    })
    const host = new WorkshopGadgetHost({
      // Where the reader is in it, for the address and the composer, and sent back there, or to the one item.
      ...this.#focus.connect(),
      reportProblem: () => {},
      openAgentChat: () => Promise.reject(new Error('A preview starts no chats.')),
    })
    const root = new GadgetFrameRoot(server, host, {
      reportConsole: () => {},
      escape: () => this.options.onEscape?.(),
      pointerAt: (y) => this.options.onPointerAt?.(y),
    })
    this.#link = { server, session: newMessagePortRpcSession(port, root) }
    // The page reads through the session, which can go without the rest. One that never connected
    // says so instead.
    server.onRpcBroken(() => {
      if (connected && this.#link?.server === server) this.#lost(run)
    })
  }

  // `quietly`, as when it is no longer shown at all, whoever keeps the spot is not told the page went.
  #unlink(quietly = false) {
    this.#focus.disconnect(quietly)
    this.#link?.session[Symbol.dispose]()
    this.#link?.server[Symbol.dispose]()
    this.#link = undefined
  }

  #close(quietly = false) {
    this.#unlink(quietly)
    void this.#actions?.then((subscription) => subscription[Symbol.dispose](), () => {})
    this.#actions = undefined
    this.#gatekeeper?.[Symbol.dispose]()
    this.#gatekeeper = undefined
    this.#overseer?.[Symbol.dispose]()
    this.#overseer = undefined
  }
}
