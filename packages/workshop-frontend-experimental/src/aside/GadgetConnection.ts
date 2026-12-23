import { RpcTarget, newMessagePortRpcSession, type RpcStub } from 'capnweb'
import {
  getAccessConfirmationErrorCode,
  getOpenWorkspaceErrorCode,
  getSnapshotSharingErrorCode,
  OPEN_WORKSPACE_ERROR_CODES,
  SNAPSHOT_SHARING_ERROR_CODES,
  type AiChatAuthorInfo,
  type AiChatMetadata,
  type AiChatSubscriber,
  type ConsoleLogEvent,
  type GadgetLook,
  type GadgetUpstream,
  type Overseer,
  type PresenceParticipant,
  type PresenceSubscriber,
  type UiBundle,
  type WorkpieceSummary,
  type WorkpiecesSubscriber,
} from '@gadgets/workshop-shared/api'
import type { CodeChange } from '@gadgets/workshop-shared/code-change'
import { FocusRelay, type FocusKeeper } from './FocusRelay'
import { GadgetServer } from './GadgetServer'
import { GadgetFrameRoot, HANDSHAKE_MESSAGE, WorkshopGadgetHost, gadgetPage, logLocation } from './gadgetSandbox'

/** A gadget's UI, as far as it has got. */
export type GadgetUi =
  | { status: 'loading' }
  /**
   * The page to show it in a frame. `load` is different each time it is loaded, for a frame that
   * is made again with it: its page starts over, and connects again.
   */
  | { status: 'ready'; page: string; load: number }
  /** The gadget has no UI: it is new, or an agent with no code. */
  | { status: 'none' }
  /**
   * Shared with the user, it reads what is kept at other services, and their access to that was
   * not confirmed (`ACCESS_CONFIRMATION_ERROR_CODES`): asking them again can put it right.
   */
  | { status: 'unconfirmed' }
  /**
   * It could not be loaded, and why: `refused` where its workspace does not let the viewer in, and
   * `gone` where there is no such workspace, as one that was deleted.
   */
  | { status: 'failed'; message: string; reason?: 'refused' | 'gone' }

export type GadgetSnapshot = {
  ui: GadgetUi
  /** Who else has the gadget's workspace open, each once. */
  people: AiChatAuthorInfo[]
  /** The gadget's title as it is now, once the workspace has said, and until it says the gadget is gone from it. */
  title?: string
  /** The commit its code was last kept in (its head), once the workspace has said: none before it has any. */
  commitId?: string
  /** The template it follows, and how much of it it has taken, where the workspace says (to whoever builds there). */
  upstream?: GadgetUpstream
  /** The chat it is still to be kept in, where it is one a chat made that nobody has kept yet (`GadgetSummary.chatId`). */
  pendingChatId?: number
  /** How its icon is drawn, as the workspace has it now (`GadgetSummary.look`), which the library does not say of one still to be kept. */
  look?: GadgetLook
  /**
   * It is a static snapshot, as the viewer may only view it (`mayBeViewOnly`), taken at
   * `refreshedAt` once the workspace has said.
   */
  viewOnly?: { refreshedAt?: Date }
}

/** A stub, which says when what it reaches can no longer be reached, such as when it restarted. */
type Breakable = { onRpcBroken(callback: (error: unknown) => void): void }

/** The part of a gadget the pane uses, and the lease that must be disposed. */
export type GadgetHandle = {
  getUiBundle(chatId?: number): Promise<UiBundle | null>
  /**
   * Its server side, for its page to call. Used before it resolves, as Cap'n Web's promises can
   * be, so the result is a stub too.
   */
  connectToGadget(chatId?: number): Promise<Disposable & Breakable> & Disposable & Breakable
} & Disposable & Breakable

/** A static snapshot of a gadget, which can be taken again. */
export type GadgetSnapshotHandle = GadgetHandle & {
  getRefreshedAt(): Promise<Date>
  /** Takes it again, as it is now, and says when. Its page's connection goes with the old copy. */
  refresh(): Promise<Date>
}

/** The part of a workspace's Overseer the pane uses, and the lease that must be disposed. */
export type GadgetOverseer = {
  getGadget(id: number): GadgetHandle
  /** A static snapshot of the gadget, for whoever may only view it (`isViewOnly`). */
  getGadgetSnapshot(id: number): GadgetSnapshotHandle
  isViewOnly(id: number): Promise<boolean>
  getChatMetadata(chatId: number): Promise<AiChatMetadata | undefined>
  subscribeToPresence(subscriber: Parameters<RpcStub<Overseer>['subscribeToPresence']>[0]): Promise<Disposable>
  subscribeToChat(subscriber: Parameters<RpcStub<Overseer>['subscribeToChat']>[0]): Promise<Disposable>
  subscribeToWorkpieces(subscriber: Parameters<RpcStub<Overseer>['subscribeToWorkpieces']>[0]): Promise<Disposable>
} & Disposable & Breakable

export type GadgetConnectionOptions = {
  /** Shows the gadget with the changes proposed in this chat, to start with (see `showWith`). */
  chatId?: number
  /** What is shown is a snapshot of the gadget, which its page is told (`gadgetPage`). */
  renderMode?: 'snapshot'
  /**
   * Whether the viewer may be someone the gadget was shared with to view only, read each time it
   * is opened: the workspace is then asked first (`isViewOnly`), and a gadget they may only view is
   * opened as a static snapshot (`getGadgetSnapshot`), told so as with `renderMode`, without the
   * chat's changes. Any other is opened live, verifying them as it always does: a live open that
   * fails is never taken back to a snapshot. Left out, it is opened live without asking.
   */
  mayBeViewOnly?: () => boolean
  /** The signed-in user, who is not among the `people`. */
  viewerId?: string
  /** Escape was pressed in the gadget's page, which keeps its keys from the app. */
  onEscape?: () => void
  /** The pointer moved over the gadget's page, to `y` pixels below its top, which the app does not hear of otherwise. */
  onPointerAt?: (y: number) => void
  /**
   * Something the gadget's page logged, or an error it did not catch, with where it happened at
   * the end of what it says, and the chat it is shown with then.
   */
  onConsoleLog?: (log: ConsoleLogEvent, chatId: number | undefined) => void
  /**
   * Shows the chat of an agent the gadget started, named by its token (`GadgetHost`). Without it,
   * the page's asking does nothing. `signal` aborts once the page's connection has gone.
   */
  onOpenAgentChat?: (chatToken: string, signal: AbortSignal) => Promise<void>
  /**
   * The app's connection to the backend, which may be `down` while it is made again. Meanwhile
   * what is shown stays as it is, and `reconnect()` follows once it is back.
   */
  connection?: { readonly down: boolean }
  /**
   * Whether loading it waits on the viewer, as while they are asked to confirm their access to it:
   * meanwhile it takes as long as it takes, rather than timing out.
   */
  waitsOnViewer?: () => boolean
}

// Not a latency budget: past this, the reply is taken to be never coming, and a retry is offered.
const UI_TIMEOUT = 20_000
// The agent edits a file at a time, often several in a row: the gadget is loaded again once they
// have stopped coming for this long, not for each.
const REFRESH_DELAY = 300
const LOADING: GadgetUi = { status: 'loading' }
// After the gadget was lost, it is connected to again at once, then after these, doubling.
const RETRY_DELAY = { first: 1000, most: 10_000 }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** What the server calls as people open and leave the workspace. A class, for a single stub. */
class PresenceListener extends RpcTarget implements PresenceSubscriber {
  constructor(private readonly changed: (participants: Map<string, PresenceParticipant>) => void) {
    super()
  }

  #participants = new Map<string, PresenceParticipant>()

  init(participants: PresenceParticipant[]) {
    this.#participants = new Map(participants.map((participant) => [participant.key, participant]))
    this.changed(this.#participants)
  }

  add(participant: PresenceParticipant) {
    this.#participants.set(participant.key, participant)
    this.changed(this.#participants)
  }

  remove(key: string) {
    this.#participants.delete(key)
    this.changed(this.#participants)
  }
}

/** Whether a chat has the gadget on its branch: its changes to it, or it runs there (`branchGadgets`). */
const onBranchOf = (chat: AiChatMetadata, gadgetId: number) =>
  (chat.branchGadgets ?? []).includes(gadgetId) || (chat.proposedChangeWorkpieces ?? []).includes(gadgetId)

/**
 * What the server calls with chat activity, of which only what bears on the gadget is of
 * interest: each chat's metadata, and a change to one of the gadget's files.
 */
class ChatListener extends RpcTarget implements AiChatSubscriber {
  constructor(
    private readonly gadgetId: number,
    private readonly heard: { metadata: (chat: AiChatMetadata) => void; changed: (chatId: number) => void },
  ) {
    super()
  }

  metadata(chat: AiChatMetadata) {
    this.heard.metadata(chat)
  }

  changeApplied(chatId: number, _generation: number, _revision: number, _author: AiChatAuthorInfo, change: CodeChange) {
    if (Object.hasOwn(change, this.gadgetId)) this.heard.changed(chatId)
  }

  streamGeneration() {}
  message() {}
  stream() {}
  deleted() {}
}

/** What the server calls as the workspace's workpieces change: here, the gadget's head moving, its title, and its going. */
class HeadListener extends RpcTarget implements WorkpiecesSubscriber {
  constructor(
    private readonly gadgetId: number,
    private readonly changed: () => void,
    private readonly summarized: (summary: { title: string; commitId?: string; upstream?: GadgetUpstream; pendingChatId?: number; look?: GadgetLook }) => void,
    private readonly gone: () => void,
  ) {
    super()
  }

  #head: { commitId?: string } | undefined

  entry(summary: WorkpieceSummary) {
    if (summary.id !== this.gadgetId || summary.type !== 'gadget') return
    this.summarized({ title: summary.title, commitId: summary.commitId, upstream: summary.upstream, pendingChatId: summary.chatId, look: summary.look })
    // Its other changes, such as a new title, leave the code as it was.
    if (this.#head && summary.commitId !== this.#head.commitId) this.changed()
    this.#head = { commitId: summary.commitId }
  }

  removed(id: number) {
    if (id !== this.gadgetId) return
    this.#head = undefined
    this.gone()
  }

  ready() {}
}

/**
 * One gadget's UI, live: its code, loaded into a page for a sandboxed frame, and the page
 * connected to the gadget's server side once it asks. When its code changes, in the chat it is
 * shown with or by its head moving, it is loaded again, and the new page takes the old one's place
 * once it is there. Shown with another chat, or none (`showWith`), the page stays as it is where
 * that shows the same gadget, as neither chat has it on its branch, and is otherwise loaded again
 * the same way. Someone it was shared with to view only is shown a static snapshot of it
 * instead (`mayBeViewOnly`). Observable through `subscribe`/`getSnapshot` (for `useSyncExternalStore`).
 */
export class GadgetConnection {
  #listeners = new Set<() => void>()
  #snapshot: GadgetSnapshot = { ui: LOADING, people: [] }
  #run = 0
  #loads = 0
  #overseer: GadgetOverseer | undefined
  #gadget: GadgetHandle | undefined
  // The gadget open, where it is a static snapshot of it (`mayBeViewOnly`), which is mainline
  // only: the chat's changes are not in it.
  #snapshotHandle: GadgetSnapshotHandle | undefined
  #subscriptions: Promise<Disposable>[] = []
  #refresh: ReturnType<typeof setTimeout> | undefined
  // The page's connection to the gadget's server side, and which handshake made it: one that is
  // overtaken by another, or by a reload, is let go as soon as it is made. `chatId` is the one
  // `connectToGadget()` was called with (`undefined` for a chat-neutral mainline link), and `load`
  // is the `#loads` counter it belongs to so an already-in-flight reload is not duplicated.
  #handshakes = 0
  #link: { session: Disposable; server: GadgetServer<Disposable>; gone: AbortController; chatId: number | undefined; load: number } | undefined
  // The modules of the page shown, by the data: URL each is loaded from, to name where a log came from.
  #pathsByUrl: ReadonlyMap<string, string> = new Map()
  #frame: () => Window | null | undefined = () => undefined
  // What a page asked of the app that could not be taken, said as the page's own errors are, for the gadget's agent to read.
  #refused = (message: string) => this.options.onConsoleLog?.({ timestamp: new Date(), level: 'error', message: [message] }, this.#chatId)
  // Between its pages and whoever keeps where the user is in it.
  #focus = new FocusRelay(this.#refused)
  #started = false
  // Between attempts to connect again after the gadget was lost: how long the next waits.
  #retryDelay = 0
  #retry: ReturnType<typeof setTimeout> | undefined
  // The chat it is shown with, and the load contexts of what is currently shown (`#published`) and
  // what is being fetched to replace it (`#loading`). Each records the chat `getUiBundle` was asked
  // for and the branch that page is actually on (`null` = mainline, a chat id = that chat's branch,
  // `undefined` = still asking), kept apart from `#chats` so a chat leaving its branch (such as
  // Fork -> Review) still reloads a frame connected to that branch and a quiet reload never changes
  // the connection context of the frame still on screen.
  #chatId: number | undefined
  #published: { load: number; chat: number | undefined; branch: number | null | undefined; hasPage: boolean } | undefined
  #loading: { load: number; chat: number | undefined; branch: number | null | undefined } | undefined
  // What each chat heard of says: whether it has the gadget on its branch, and the generation of
  // its changes once heard from the stream. Asked for where a chat it is shown with was not heard of yet.
  #chats = new Map<number, { onBranch: boolean; generation?: number }>()
  #asked = new Set<number>()
  #hearsChats = false

  /** `open` connects to the gadget's workspace; the connection disposes what it returns. */
  constructor(
    private readonly open: () => GadgetOverseer,
    private readonly workpieceId: number,
    private readonly options: GadgetConnectionOptions = {},
  ) {
    this.#chatId = options.chatId
  }

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getSnapshot = () => this.#snapshot

  /**
   * Says which window the page is showing in. Only that one is listened to: anything can post to
   * this window.
   */
  showIn = (frame: () => Window | null | undefined) => {
    this.#frame = frame
  }

  /**
   * Says who keeps where the user is in the gadget (`GadgetHost.reportFocus`): they hear what its
   * pages report, and each page is sent to the spot they keep as it asks how (`onNavigate`), which
   * is how it is where it was left once it is loaded again. With no one, a page's reports go nowhere.
   */
  keepFocus = (keeper: FocusKeeper | undefined) => this.#focus.listen(keeper)

  /** Sends the page shown to a spot the user went to some other way than in it, such as by a link (see `FocusRelay.sendTo`). */
  sendTo = (anchor: string | undefined) => this.#focus.sendTo(anchor)

  start() {
    this.#started = true
    window.addEventListener('message', this.#received)
    this.#open(++this.#run, false)
  }

  /** Lets the gadget go. Whoever keeps where the user was in it is not told its page went, so what they last heard stands. */
  stop() {
    this.#run++
    this.#started = false
    this.#retryDelay = 0
    clearTimeout(this.#retry)
    window.removeEventListener('message', this.#received)
    this.#release(true)
  }

  /**
   * Connects to the gadget again, such as over a new connection to the backend, and loads its UI
   * again. The page shown stays until the new one takes its place. Nothing, when not started.
   */
  reconnect() {
    if (!this.#started) return
    this.#retryDelay = 0
    this.#reconnect(0)
  }

  #reconnect(delay: number) {
    const run = ++this.#run
    clearTimeout(this.#retry)
    // The page's connection went with the old one, so the page is only kept to be looked at.
    const quietly = this.#snapshot.ui.status === 'ready'
    this.#release()
    if (delay === 0) return this.#open(run, quietly)
    this.#retry = setTimeout(() => {
      if (run === this.#run) this.#open(run, quietly)
    }, delay)
  }

  /**
   * Run `run` lost the gadget, such as when its workspace restarted, and with it the page's
   * calls. A page that is shown is loaded again quietly, again and again with growing waits until
   * one loads; anything else is left to the load, which says why it failed.
   */
  #lost(run: number) {
    if (run !== this.#run || this.#snapshot.ui.status !== 'ready' || this.options.connection?.down) return
    const delay = this.#retryDelay
    this.#retryDelay = Math.min(delay ? delay * 2 : RETRY_DELAY.first, RETRY_DELAY.most)
    this.#reconnect(delay)
  }

  /**
   * Shows it with the changes proposed in another chat, or none. The page stays as it is, still
   * connected, where neither the chat it was loaded with nor this one has the gadget on its branch
   * (`branchGadgets`), which would show it otherwise: there is nothing to load again. Otherwise it
   * is loaded again, the page shown staying until the new one takes its place.
   */
  showWith(chatId: number | undefined) {
    if (chatId === this.#chatId) return
    this.#chatId = chatId
    if (!this.#started) return
    this.#hearChats(this.#run)
    this.#follow()
  }

  /** Fills in an unresolved branch for an in-flight or published load of `chatId`. */
  #resolvePageBranch(chatId: number, onBranch: boolean) {
    const branch = onBranch ? chatId : null
    if (this.#loading && this.#loading.chat === chatId && this.#loading.branch === undefined) {
      this.#loading.branch = branch
    }
    if (this.#published && this.#published.chat === chatId && this.#published.branch === undefined) {
      this.#published.branch = branch
    }
  }

  /** Whether chat `chatId` has the gadget on its branch, and nothing, until it is known: asked for once. */
  #onBranch(chatId: number | undefined): boolean | undefined {
    if (chatId === undefined) return false
    const heard = this.#chats.get(chatId)
    if (heard) return heard.onBranch
    const overseer = this.#overseer
    if (overseer && !this.#asked.has(chatId)) {
      this.#asked.add(chatId)
      const run = this.#run
      overseer.getChatMetadata(chatId).then((chat) => {
        if (run !== this.#run) return
        const onBranch = chat ? onBranchOf(chat, this.workpieceId) : false
        if (!this.#chats.has(chatId)) this.#chats.set(chatId, { onBranch })
        this.#resolvePageBranch(chatId, onBranch)
        this.#follow()
      }, () => {})
    }
    return undefined
  }

  /**
   * Loads the page again where the branch it was loaded on differs from what the current chat
   * needs, or where a retained server link is still attributed to another chat. Until both sides
   * are known, it stays as it is.
   */
  #follow() {
    if (!this.#gadget || this.#snapshotHandle) return
    const active = this.#loading ?? this.#published
    if (!active) return
    const wanted = this.#chatId
    const now = this.#onBranch(wanted)
    const before = active.branch
    if (before === undefined || now === undefined) return
    const wantedBranch = now ? wanted! : null
    const staleAttribution = !this.#loading && this.#link !== undefined && this.#link.load === active.load && this.#link.chatId !== undefined && this.#link.chatId !== wanted
    if (before === wantedBranch && !staleAttribution) return
    clearTimeout(this.#refresh)
    void this.#load(this.#run, this.#snapshot.ui.status === 'ready')
  }

  /** Listens to the workspace's chats for the gadget, from when it is first shown with one. */
  #hearChats(run: number) {
    if (this.#hearsChats || this.#chatId === undefined || !this.#overseer) return
    this.#hearsChats = true
    const subscription = this.#overseer.subscribeToChat(new ChatListener(this.workpieceId, {
      metadata: (chat) => {
        if (run !== this.#run) return
        const was = this.#chats.get(chat.id)
        const now = { onBranch: onBranchOf(chat, this.workpieceId), generation: chat.codeBase?.generation ?? 0 }
        this.#chats.set(chat.id, now)
        this.#resolvePageBranch(chat.id, now.onBranch)
        // The changes of the chat shown starting over: accepted, reverted or discarded.
        if (chat.id === this.#chatId && was?.generation !== undefined && was.generation !== now.generation) return this.#changed(run)
        const active = this.#loading ?? this.#published
        if (was?.onBranch !== now.onBranch || chat.id === this.#chatId || active?.branch === chat.id) this.#follow()
      },
      changed: (chatId) => {
        if (run !== this.#run) return
        const was = this.#chats.get(chatId)
        this.#chats.set(chatId, { onBranch: true, generation: was?.generation })
        this.#resolvePageBranch(chatId, true)
        if (chatId === this.#chatId) return this.#changed(run)
        if ((this.#loading ?? this.#published)?.branch === chatId) this.#follow()
      },
    }))
    subscription.catch(() => {})
    this.#subscriptions.push(subscription)
  }

  /** The code shown changed: it is loaded again once the changes have stopped coming for a moment. */
  #changed(run: number) {
    if (run !== this.#run) return
    // From now, though the load waits: the page shown was written for the code as it was.
    this.#link?.server.retire()
    clearTimeout(this.#refresh)
    this.#refresh = setTimeout(() => void this.#load(run, true), REFRESH_DELAY)
  }

  /** Loads the UI again, and starts its page over. */
  reload = () => {
    clearTimeout(this.#refresh)
    if (this.#gadget) void this.#load(this.#run)
  }

  /**
   * Takes the snapshot shown again, as it is now, and starts its page over on the new copy, as the
   * old one's connection went with it. Nothing for a gadget shown live. Rejects with why.
   */
  refreshSnapshot = async () => {
    const snapshot = this.#snapshotHandle
    const run = this.#run
    if (!snapshot) return
    const refreshedAt = await snapshot.refresh()
    if (run !== this.#run) return
    this.#publish({ viewOnly: { refreshedAt } })
    this.reload()
  }

  #open(run: number, quietly: boolean) {
    const overseer = (this.#overseer = this.open())
    const changed = () => this.#changed(run)
    // Before the code is loaded, so that no change can come between.
    this.#subscriptions = [
      overseer.subscribeToWorkpieces(new HeadListener(this.workpieceId, changed, ({ title, commitId, upstream, pendingChatId, look }) => {
        const was = this.#snapshot
        const moved = upstream?.blueprintId !== was.upstream?.blueprintId || upstream?.commitId !== was.upstream?.commitId
        const redrawn = look?.icon !== was.look?.icon || look?.color !== was.look?.color
        if (run === this.#run && (title !== was.title || commitId !== was.commitId || moved || pendingChatId !== was.pendingChatId || redrawn)) this.#publish({ title, commitId, upstream, pendingChatId, look })
      }, () => {
        // Deleted, as by someone else there: no longer one of the workspace's gadgets, which is
        // what its title says it is, to whoever would name it in a message.
        if (run === this.#run && (this.#snapshot.title !== undefined || this.#snapshot.pendingChatId !== undefined)) this.#publish({ title: undefined, pendingChatId: undefined })
      })),
      overseer.subscribeToPresence(
        new PresenceListener((participants) => {
          if (run === this.#run) this.#seen(participants)
        }),
      ),
    ]
    // Each is extra: the gadget shows without them.
    for (const subscription of this.#subscriptions) subscription.catch(() => {})
    this.#hearChats(run)
    if (this.options.mayBeViewOnly?.()) {
      // Asked on every open, as a share can change between one and the next. A gadget the viewer
      // holds live is opened live alone: there is no taking it back to a snapshot if that fails.
      if (!quietly) {
        this.#unlink()
        this.#publish({ ui: LOADING })
      }
      overseer.isViewOnly(this.workpieceId).then(
        (viewOnly) => {
          if (run !== this.#run) return
          if (viewOnly) {
            const snapshot = overseer.getGadgetSnapshot(this.workpieceId)
            this.#opened(run, snapshot, quietly, snapshot)
          } else {
            this.#opened(run, overseer.getGadget(this.workpieceId), quietly)
          }
        },
        (error: unknown) => {
          if (run !== this.#run || this.options.connection?.down) return
          this.#unlink()
          this.#failed(error)
        },
      )
    } else {
      this.#opened(run, overseer.getGadget(this.workpieceId), quietly)
    }
    // Last, as it can be called at once, for a workspace that cannot be reached.
    overseer.onRpcBroken(() => this.#lost(run))
  }

  /** Run `run` has the gadget, live or, as `snapshot`, a static snapshot of it: its UI is loaded. */
  #opened(run: number, gadget: GadgetHandle, quietly: boolean, snapshot?: GadgetSnapshotHandle) {
    this.#gadget = gadget
    this.#snapshotHandle = snapshot
    if (snapshot) {
      // When it was taken is extra: it shows without it.
      this.#publish({ viewOnly: { refreshedAt: this.#snapshot.viewOnly?.refreshedAt } })
      snapshot.getRefreshedAt().then((refreshedAt) => {
        if (run === this.#run) this.#publish({ viewOnly: { refreshedAt } })
      }, () => {})
    } else if (this.#snapshot.viewOnly) {
      this.#publish({ viewOnly: undefined })
    }
    void this.#load(run, quietly)
    // After, as it can be called at once, for a gadget that cannot be reached.
    gadget.onRpcBroken(() => this.#lost(run))
  }

  #release(stopping = false) {
    clearTimeout(this.#refresh)
    this.#unlink(stopping)
    for (const subscription of this.#subscriptions.splice(0)) {
      void subscription.then(
        (lease) => lease[Symbol.dispose](),
        () => {},
      )
    }
    this.#gadget?.[Symbol.dispose]()
    this.#overseer?.[Symbol.dispose]()
    this.#gadget = this.#overseer = this.#snapshotHandle = undefined
    this.#published = this.#loading = undefined
    // Heard of again over the next connection.
    this.#hearsChats = false
    this.#chats.clear()
    this.#asked.clear()
  }

  #publish(snapshot: Partial<GadgetSnapshot>) {
    this.#snapshot = { ...this.#snapshot, ...snapshot }
    for (const listener of this.#listeners) listener()
  }

  #seen(participants: Map<string, PresenceParticipant>) {
    const people = new Map<string, AiChatAuthorInfo>()
    for (const { user } of participants.values()) if (user.id !== this.options.viewerId) people.set(user.id, user)
    const before = this.#snapshot.people
    if (before.length === people.size && before.every(({ id }) => people.has(id))) return
    this.#publish({ people: [...people.values()] })
  }

  /**
   * Loads the UI into a new page. `quietly`, for code that changed, the page shown stays until the
   * new one is there, connected as it was: the new page's handshake lets that connection go.
   */
  async #load(run: number, quietly = false) {
    const load = ++this.#loads
    const current = () => run === this.#run && load === this.#loads
    // The page shown stays only until the new one takes its place, which connects for itself.
    this.#link?.server.retire()
    if (!quietly) {
      this.#unlink()
      this.#published = undefined
      this.#publish({ ui: LOADING })
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    // The chat it is loaded with, and whether it is on that chat's branch. Known clean chats load
    // and connect chat-neutrally (`undefined`) so a retained mainline view attributes server errors
    // to whichever chat shows it.
    const chatId = this.#snapshotHandle ? undefined : this.#chatId
    const onBranch = this.#onBranch(chatId)
    const loadChat = onBranch === false ? undefined : chatId
    const entry = { load, chat: loadChat, branch: onBranch === undefined ? undefined : onBranch ? chatId : null }
    this.#loading = entry
    try {
      const bundle = await Promise.race([
        this.#gadget!.getUiBundle(loadChat),
        new Promise<never>((_, reject) => {
          const expire = () => {
            if (this.options.waitsOnViewer?.()) timer = setTimeout(expire, UI_TIMEOUT)
            else reject(new Error('Timed out loading this view.'))
          }
          timer = setTimeout(expire, UI_TIMEOUT)
        }),
      ])
      if (!current()) return
      this.#retryDelay = 0
      this.#loading = undefined
      if (!bundle) this.#unlink()
      const page = bundle && gadgetPage(bundle, this.options.renderMode ?? (this.#snapshotHandle ? 'snapshot' : undefined))
      if (page) this.#pathsByUrl = page.pathsByUrl
      this.#published = { ...entry, hasPage: Boolean(page) }
      this.#publish({ ui: page ? { status: 'ready', page: page.html, load } : { status: 'none' } })
    } catch (error) {
      // Still loading, or showing what it did, until the connection is back.
      if (!current() || this.options.connection?.down) return
      this.#loading = undefined
      this.#published = undefined
      this.#unlink()
      this.#failed(error)
    } finally {
      clearTimeout(timer)
    }
  }

  /** Says why the gadget could not be opened or its UI loaded. */
  #failed(error: unknown) {
    if (getAccessConfirmationErrorCode(error)) {
      this.#publish({ ui: { status: 'unconfirmed' } })
      return
    }
    if (getSnapshotSharingErrorCode(error) === SNAPSHOT_SHARING_ERROR_CODES.disabled) {
      this.#publish({ ui: { status: 'failed', message: 'Viewing gadget snapshots is turned off on this deployment.' } })
      return
    }
    const code = getOpenWorkspaceErrorCode(error)
    const reason = code === OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied ? 'refused' : code === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound ? 'gone' : undefined
    this.#publish({ ui: { status: 'failed', message: messageOf(error), ...(reason ? { reason } : {}) } })
  }

  #received = (event: MessageEvent) => {
    // The frame has no origin, which reads as "null". It cannot browse away, but just in case.
    if (!event.source || event.source !== this.#frame() || event.origin !== 'null') return
    if (event.data === HANDSHAKE_MESSAGE && event.ports[0]) this.#connect(event.ports[0])
  }

  #connect(port: MessagePort) {
    const published = this.#published
    // During a quiet reconnect, `#published` was cleared while the old frame stays shown; reject
    // any late handshake from that old frame until the replacement load publishes.
    const quietReconnect = this.#snapshot.ui.status === 'ready' && published === undefined
    const target = published ? (published.hasPage ? published : undefined) : this.#loading
    const superseded = published !== undefined && this.#loading !== undefined
      && (this.#loading.branch !== published.branch || (published.branch === undefined && this.#loading.chat !== published.chat))
    if (quietReconnect || !target || superseded) {
      port.close()
      return
    }
    this.#unlink()
    const handshake = this.#handshakes
    const run = this.#run
    // Not waited for: the page's first calls are pipelined on it, so that they go as soon as the
    // page makes them rather than a round trip later. A page known to be on mainline connects
    // chat-neutrally so server-side errors follow whichever chat shows the retained frame.
    const connectChat = target.branch === null ? undefined : target.chat
    const gadget = this.#gadget!
    const connect = () => {
      const stub = gadget.connectToGadget(connectChat)
      let connected = false
      stub.then(
        () => {
          connected = true
        },
        (error: unknown) => {
          if (handshake !== this.#handshakes) return
          this.#unlink()
          port.close()
          this.#publish({ ui: { status: 'failed', message: `Couldn’t connect to the gadget: ${messageOf(error)}` } })
        },
      )
      // The page's calls go to the gadget's server side, which can go without the rest. One that
      // never connected says so instead.
      stub.onRpcBroken(() => {
        if (connected && this.#link?.server.stub === stub) this.#lost(run)
      })
      return stub
    }
    const server = new GadgetServer(connect)
    const gone = new AbortController()
    const host = new WorkshopGadgetHost({
      ...this.#focus.connect(),
      reportProblem: this.#refused,
      openAgentChat: async (chatToken) => {
        await this.options.onOpenAgentChat?.(chatToken, gone.signal)
      },
    })
    const root = new GadgetFrameRoot(server.target, host, {
      reportConsole: (level, message, at) => {
        const where = logLocation(at, this.#pathsByUrl)
        this.options.onConsoleLog?.({ timestamp: new Date(), level, message: where ? [...message, `at ${where}`] : message }, this.#chatId)
      },
      escape: () => this.options.onEscape?.(),
      pointerAt: (y) => this.options.onPointerAt?.(y),
      used: () => server.used(),
    })
    // Every error the page is sent passes here, among them those of what it does with a call's
    // result, which the call never hears of.
    const session = newMessagePortRpcSession(port, root, { onSendError: (error) => server.sent(error) })
    this.#link = { server, session, gone, chatId: connectChat, load: target.load }
  }

  #unlink(stopping = false) {
    this.#handshakes++
    this.#focus.disconnect(stopping)
    this.#link?.gone.abort(new Error('The gadget’s page was replaced.'))
    this.#link?.session[Symbol.dispose]()
    this.#link?.server[Symbol.dispose]()
    this.#link = undefined
  }
}
