import { RpcTarget, type RpcStub } from 'capnweb'
import type { AuthenticatedApi, BoundHookInfo, WorkspaceHooks, WorkspaceHooksSubscriber } from '@gadgets/workshop-shared/api'

export type HooksFeedFailure = {
  message: string
  retry: () => void
}

/**
 * The hooks bound in each workspace the user builds in, as the account has them
 * (`WorkspaceHooks`). `known` is false until the account has said. A workspace that is not listed
 * has none bound, as far as the account knows. Until anything is known, a subscription failure is
 * held in `failure`.
 */
export type HooksSnapshot = {
  known: boolean
  /** By workspace id. A hook is the same object until the account says it changed. */
  workspaces: ReadonlyMap<string, readonly BoundHookInfo[]>
  /** Set when subscribing failed before any snapshot arrived. */
  failure?: HooksFeedFailure
}

/**
 * What the server calls with the hooks. A class, because the server must receive a single stub for
 * the object. The server letting go of it (`Symbol.dispose`), which it does when the account
 * restarts and forgets its subscribers, is said through `onReleased`.
 */
class HooksListener extends RpcTarget implements WorkspaceHooksSubscriber {
  constructor(
    private readonly onSnapshot: (workspaces: WorkspaceHooks[]) => void,
    private readonly onHookUpdated: (workspaceId: string, hookId: number, hook: BoundHookInfo | null) => void,
    private readonly onWorkspaceDropped: (workspaceId: string) => void,
    private readonly onReleased: () => void,
  ) {
    super()
  }

  async snapshot(workspaces: WorkspaceHooks[]) {
    this.onSnapshot(workspaces)
  }

  async hookUpdated(workspaceId: string, hookId: number, hook: BoundHookInfo | null) {
    this.onHookUpdated(workspaceId, hookId, hook)
  }

  async workspaceDropped(workspaceId: string) {
    this.onWorkspaceDropped(workspaceId)
  }

  [Symbol.dispose]() {
    this.onReleased()
  }
}

/**
 * The part of the backend the hooks use. The subscribe call takes the listener itself, as a call
 * through a stub does, and its lease must be disposed.
 */
export type HooksBackend = {
  subscribe(listener: Parameters<RpcStub<AuthenticatedApi>['subscribeToWorkspaceHooks']>[0]): Promise<Disposable>
}

const UNKNOWN: HooksSnapshot = { known: false, workspaces: new Map() }
// After a subscription fails, it is tried again after these, doubling.
const RETRY_DELAY = { first: 1000, most: 30_000 }

/**
 * Every workspace's hooks, live (`subscribeToWorkspaceHooks()`), for the Automations page, without
 * opening any workspace. Observable through `subscribe`/`getSnapshot`.
 *
 * The subscription is the account's, so no workspace restarting breaks it. A failed one is tried
 * again with growing waits, and one the account forgot, as it does when it restarts, is made
 * again. Each new connection starts a subscription on this same store, keeping the hooks shown
 * until its snapshot comes in.
 */
export class WorkspaceHooksFeed {
  #snapshot = UNKNOWN
  #listeners = new Set<() => void>()
  #lease: Promise<Disposable> | undefined
  #retry: ReturnType<typeof setTimeout> | undefined
  #retryDelay = 0
  // Bumped by every subscription and stop(), so a call from an earlier one can tell it is stale.
  #run = 0
  // Bumped only by start() and stop(), so a failure's retry stays callable across backoff retries.
  #session = 0

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getSnapshot = () => this.#snapshot

  start(backend: HooksBackend) {
    this.#session++
    this.#retryDelay = 0
    if (this.#snapshot.failure) this.#publish({ ...this.#snapshot, failure: undefined })
    this.#subscribe(backend)
  }

  stop() {
    this.#session++
    this.#run++
    clearTimeout(this.#retry)
    this.#releaseLease()
  }

  #subscribe(backend: HooksBackend) {
    const run = ++this.#run
    const session = this.#session
    clearTimeout(this.#retry)
    this.#releaseLease()
    let live = false
    let released = false
    let hasSnapshot = false
    const listener = new HooksListener(
      (workspaces) => {
        if (run !== this.#run) return
        hasSnapshot = true
        this.#retryDelay = 0
        this.#publish({ known: true, workspaces: new Map(workspaces.map(({ workspaceId, hooks }) => [workspaceId, hooks])) })
      },
      (workspaceId, hookId, hook) => {
        if (run !== this.#run || !hasSnapshot) return
        // The others stay the objects they were, which tells what changed from what did not.
        const others = (this.#snapshot.workspaces.get(workspaceId) ?? []).filter(({ id }) => id !== hookId)
        const workspaces = new Map(this.#snapshot.workspaces)
        if (hook) workspaces.set(workspaceId, [...others, hook])
        else if (others.length > 0) workspaces.set(workspaceId, others)
        else workspaces.delete(workspaceId)
        this.#publish({ ...this.#snapshot, workspaces })
      },
      (workspaceId) => {
        if (run !== this.#run || !hasSnapshot) return
        const workspaces = new Map(this.#snapshot.workspaces)
        workspaces.delete(workspaceId)
        this.#publish({ ...this.#snapshot, workspaces })
      },
      () => {
        released = true
        // Let go of after it took, while still the current one: the account forgot it.
        if (live && run === this.#run) this.#subscribe(backend)
      },
    )
    const lease = backend.subscribe(listener)
    this.#lease = lease
    lease.then(
      () => {
        if (run !== this.#run) return
        live = true
        if (released) this.#subscribe(backend)
      },
      (error: unknown) => {
        if (run !== this.#run) return
        // What was known stays shown meanwhile; with nothing known, the failure is.
        if (!this.#snapshot.known) {
          const message = error instanceof Error ? error.message : String(error)
          const retry = () => {
            if (session !== this.#session) return
            this.#retryDelay = 0
            this.#subscribe(backend)
          }
          this.#publish({ ...this.#snapshot, failure: { message, retry } })
          if (run !== this.#run) return
        }
        const delay = this.#retryDelay || RETRY_DELAY.first
        this.#retryDelay = Math.min(delay * 2, RETRY_DELAY.most)
        this.#retry = setTimeout(() => {
          if (run === this.#run) this.#subscribe(backend)
        }, delay)
      },
    )
  }

  #releaseLease() {
    void this.#lease?.then((held) => held[Symbol.dispose](), () => {})
    this.#lease = undefined
  }

  #publish(snapshot: HooksSnapshot) {
    this.#snapshot = snapshot
    this.#listeners.forEach((listener) => listener())
  }
}
