import { RpcTarget, type RpcStub } from 'capnweb'
import type {
  AuthenticatedApi, WorkspaceLook, WorkspaceLookChange,
  WorkspaceMetadataWithTimestamps, WorkspacesSubscriber,
} from '@gadgets/workshop-shared/api'
import { sameLiveFields, type LiveWorkspaceFields } from './LiveWorkspace'

type PendingLookPatch = {
  id: number
  patch: WorkspaceLookChange
  baseShape: string | undefined
  baseColor: string | undefined
  settledByFeedShape?: boolean
  settledByFeedColor?: boolean
}

export type WorkspacesState =
  | { status: 'loading' }
  | {
      status: 'ready'
      workspaces: WorkspaceMetadataWithTimestamps[]
      /** Workspaces whose live metadata (`containsRestrictedData`, cost, storage) has arrived on this connection. */
      liveIds?: ReadonlySet<string>
    }
  | { status: 'failed'; message: string }

/**
 * What the server calls with the list. A class, because the server must receive a single stub for
 * the object. The server letting go of it (`Symbol.dispose`), which it does when the account
 * restarts and forgets its subscribers, is said through `onReleased`.
 */
class ListListener extends RpcTarget implements WorkspacesSubscriber {
  constructor(
    private readonly onSnapshot: (workspaces: WorkspaceMetadataWithTimestamps[]) => void,
    private readonly onUpdated: (workspaceId: string, workspace: WorkspaceMetadataWithTimestamps | null) => void,
    private readonly onReleased: () => void,
  ) {
    super()
  }

  async snapshot(workspaces: WorkspaceMetadataWithTimestamps[]) {
    this.onSnapshot(workspaces)
  }

  async updated(workspaceId: string, workspace: WorkspaceMetadataWithTimestamps | null) {
    this.onUpdated(workspaceId, workspace)
  }

  [Symbol.dispose]() {
    this.onReleased()
  }
}

/**
 * The part of the backend the list uses. The subscribe call takes the listener itself, as a call
 * through a stub does, and its lease must be disposed.
 */
export type ListBackend = {
  subscribe(listener: Parameters<RpcStub<AuthenticatedApi>['subscribeToWorkspaces']>[0]): Promise<Disposable>
}

// After a subscription fails, it is tried again after these, doubling.
const RETRY_DELAY = { first: 1000, most: 30_000 }

/**
 * The user's workspaces, live (`subscribeToWorkspaces()`), most recently active first: what another
 * tab or device adds, removes, renames, stars, orders, mutes or draws differently shows here as it
 * happens. Observable through `subscribe`/`getSnapshot`.
 *
 * A change made here shows at once (`mark`), and what the account says next replaces it. What an
 * open workspace says of itself that the list does not keep (`LiveWorkspaceFields`) is laid over
 * its row (`live`).
 *
 * A failed subscription is tried again with growing waits, and one the account forgot, as it does
 * when it restarts, is made again. Each new connection is started anew (`start`), keeping the list
 * shown meanwhile.
 */
export class WorkspacesFeed {
  #state: WorkspacesState = { status: 'loading' }
  // Authoritative rows from the account (plus synchronous `mark()` edits), by id.
  #rows: ReadonlyMap<string, WorkspaceMetadataWithTimestamps> | undefined
  #liveFields = new Map<string, LiveWorkspaceFields>()
  #pendingLooks = new Map<string, PendingLookPatch[]>()
  #lookOpId = 0
  // Tracks workspaces whose active `LiveWorkspace` subscription has delivered fresh metadata on
  // the current connection. Cleared independently of `#liveFields` on disconnect/restart so an
  // existing restricted-data warning stays visible while previews wait for a fresh policy snapshot.
  #liveReady = new Set<string>()
  #listeners = new Set<() => void>()
  #backend: ListBackend | undefined
  #lease: Promise<Disposable> | undefined
  #retry: ReturnType<typeof setTimeout> | undefined
  #retryDelay = 0
  // Bumped by every subscription and stop(), so a call from an earlier one can tell it is stale.
  #run = 0

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  getSnapshot = () => this.#state

  start(backend: ListBackend) {
    this.#backend = backend
    // Invalidate live readiness across reconnects so previews wait for fresh metadata, while
    // retaining `#liveFields` so a known `containsRestrictedData: true` warning never drops if
    // the account listing arrives ahead of the replacement `LiveWorkspace` snapshot.
    this.#liveReady.clear()
    this.#retryDelay = 0
    this.#subscribe()
  }

  stop() {
    this.#run++
    clearTimeout(this.#retry)
    this.#releaseLease()
  }

  /** Shows `change` on one workspace at once, until the account says otherwise. */
  mark(id: string, change: Partial<WorkspaceMetadataWithTimestamps>) {
    const row = this.#rows?.get(id)
    if (row) this.#publish(new Map(this.#rows).set(id, { ...row, ...change }))
  }

  /**
   * Overlays a partial look patch on top of authoritative feed state while its RPC is in flight.
   * Keeping pending patches separate from `#rows` ensures a failed save never reverts a custom
   * icon that arrived meanwhile, and earlier server echoes never overwrite a later local click.
   */
  beginLookChange(id: string, patch: WorkspaceLookChange): number {
    const opId = ++this.#lookOpId
    const authoritative = this.#rows?.get(id)?.look
    const queue = this.#pendingLooks.get(id) ?? []
    queue.push({ id: opId, patch, baseShape: authoritative?.shape, baseColor: authoritative?.color })
    this.#pendingLooks.set(id, queue)
    if (this.#rows) this.#publish(this.#rows)
    return opId
  }

  /**
   * Retires one in-flight look patch. When accepted without being superseded by a newer feed
   * update, applies its fields onto the row (preserving `custom`) so the choice stays shown until
   * the next authoritative feed update replaces it. When rejected, drops the overlay without
   * disturbing any custom icon that arrived meanwhile.
   */
  finishLookChange(id: string, opId: number, accepted: boolean) {
    const queue = this.#pendingLooks.get(id)
    if (!queue) return
    const index = queue.findIndex((entry) => entry.id === opId)
    if (index === -1) return
    const [settled] = queue.splice(index, 1)
    if (queue.length === 0) this.#pendingLooks.delete(id)
    let rows = this.#rows
    if (accepted && settled && rows) {
      const row = rows.get(id)
      const applyShape = settled.patch.shape !== undefined && !settled.settledByFeedShape
      const applyColor = settled.patch.color !== undefined && !settled.settledByFeedColor
      if (row && (applyShape || applyColor)) {
        const nextLook: WorkspaceLook = {
          ...row.look,
          ...(applyShape ? { shape: settled.patch.shape } : {}),
          ...(applyColor ? { color: settled.patch.color } : {}),
        }
        if (applyShape) delete nextLook.generating
        rows = new Map(rows).set(id, { ...row, look: nextLook })
      }
    }
    if (rows) this.#publish(rows)
  }

  /**
   * What the open workspace says of itself that the list does not keep. What it says again

   * unchanged changes nothing. Stable, for the subscription that calls it.
   */
  live = (id: string, fields: LiveWorkspaceFields) => {
    const known = this.#liveFields.get(id)
    const wasReady = this.#liveReady.has(id)
    this.#liveReady.add(id)
    if (known && sameLiveFields(known, fields) && wasReady) return
    this.#liveFields.set(id, fields)
    if (this.#rows) this.#publish(this.#rows)
  }

  /**
   * Marks live metadata stale when leaving a workspace or losing its subscription so previews
   * wait for a fresh snapshot, while preserving any previously known restriction warning.
   */
  clearLive = (id: string) => {
    if (this.#liveReady.delete(id) && this.#rows) this.#publish(this.#rows)
  }

  #subscribe() {
    const run = ++this.#run
    clearTimeout(this.#retry)
    this.#releaseLease()
    let live = false
    let released = false
    const listener = new ListListener(
      (workspaces) => {
        if (run !== this.#run) return
        this.#retryDelay = 0
        const rows = new Map(workspaces.map((workspace) => [workspace.id, workspace]))
        for (const id of this.#pendingLooks.keys()) {
          if (!rows.has(id)) this.#pendingLooks.delete(id)
        }
        this.#publish(rows)
      },
      (workspaceId, workspace) => {
        if (run !== this.#run || !this.#rows) return
        const rows = new Map(this.#rows)
        if (workspace) {
          const prevLook = this.#rows.get(workspaceId)?.look
          const shapeChanged = workspace.look?.shape !== prevLook?.shape
          const colorChanged = workspace.look?.color !== prevLook?.color
          rows.set(workspaceId, workspace)
          const pending = this.#pendingLooks.get(workspaceId)
          if (pending) {
            // Reconcile each field only when the incoming row actually changed that field;
            // unrelated updates (pin, title, activity) carry the previous look and must not
            // retire a pending edit.
            if (shapeChanged) {
              const firstShape = pending.find((op) => op.patch.shape !== undefined && !op.settledByFeedShape)
              if (firstShape) {
                if (workspace.look?.shape === firstShape.patch.shape) {
                  firstShape.settledByFeedShape = true
                } else if (workspace.look?.shape !== firstShape.baseShape) {
                  // Feed delivered a conflicting edit (e.g. from another builder) without echoing ours.
                  for (const op of pending) op.settledByFeedShape = true
                }
              }
            }
            if (colorChanged) {
              const firstColor = pending.find((op) => op.patch.color !== undefined && !op.settledByFeedColor)
              if (firstColor) {
                if (workspace.look?.color === firstColor.patch.color) {
                  firstColor.settledByFeedColor = true
                } else if (workspace.look?.color !== firstColor.baseColor) {
                  for (const op of pending) op.settledByFeedColor = true
                }
              }
            }
          }
        } else {
          rows.delete(workspaceId)
          this.#pendingLooks.delete(workspaceId)
        }
        this.#publish(rows)
      },
      () => {
        released = true
        // Let go of after it took, while still the current one: the account forgot it.
        if (live && run === this.#run) this.#subscribe()
      },
    )
    const lease = this.#backend!.subscribe(listener)
    this.#lease = lease
    lease.then(
      () => {
        if (run !== this.#run) return
        live = true
        if (released) this.#subscribe()
      },
      (error: unknown) => {
        if (run !== this.#run) return
        // What was listed stays shown meanwhile.
        if (!this.#rows) this.#setState({ status: 'failed', message: error instanceof Error ? error.message : String(error) })
        const delay = this.#retryDelay || RETRY_DELAY.first
        this.#retryDelay = Math.min(delay * 2, RETRY_DELAY.most)
        this.#retry = setTimeout(() => {
          if (run === this.#run) this.#subscribe()
        }, delay)
      },
    )
  }

  #releaseLease() {
    void this.#lease?.then((held) => held[Symbol.dispose](), () => {})
    this.#lease = undefined
  }

  #overlayLook(id: string, base: WorkspaceLook | undefined): WorkspaceLook | undefined {
    const pending = this.#pendingLooks.get(id)
    if (!pending?.length) return base
    const next: WorkspaceLook = { ...base }
    for (const { patch, settledByFeedShape, settledByFeedColor } of pending) {
      if (patch.shape !== undefined && !settledByFeedShape) {
        next.shape = patch.shape
        delete next.generating
      }
      if (patch.color !== undefined && !settledByFeedColor) next.color = patch.color
    }
    return next
  }

  #publish(rows: ReadonlyMap<string, WorkspaceMetadataWithTimestamps>) {
    this.#rows = rows
    const workspaces = [...rows.values()]
      .map((workspace) => {
        const fields = this.#liveFields.get(workspace.id)
        const look = this.#overlayLook(workspace.id, workspace.look)
        if (!fields && look === workspace.look) return workspace
        return { ...workspace, ...fields, ...(look !== workspace.look ? { look } : {}) }
      })
      .toSorted((a, b) => b.lastActive.getTime() - a.lastActive.getTime())
    this.#setState({ status: 'ready', workspaces, liveIds: new Set(this.#liveReady) })
  }


  #setState(state: WorkspacesState) {
    this.#state = state
    this.#listeners.forEach((listener) => listener())
  }
}
