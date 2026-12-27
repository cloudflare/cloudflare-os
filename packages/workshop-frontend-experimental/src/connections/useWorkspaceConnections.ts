import { useEffect, useState } from 'react'
import { useApi, type ApiSession } from '@/rpc/ApiContext'
import { readWorkspaceConnections, type WorkspaceConnection } from './workspaceConnections'

type ActiveRead = {
  refs: number
  promise: Promise<WorkspaceConnection[]>
}

// Share one in-flight read across consumers mounting together for the same (api, workspaceId,
// revision) — e.g. the chat library and ChatPane — without pinning a settled snapshot: the entry
// evicts as soon as the promise settles (or every caller unmounts), so dialogs reopened later read
// afresh even when a chat remains mounted at revision 0.
const inFlightReads = new WeakMap<object, Map<string, ActiveRead>>()

/** @internal Exposed for unit tests covering concurrent dedup and fresh reads after settle. */
export const acquireConnections = (
  api: Pick<ApiSession['api'], 'openWorkspace' | 'listGatekeeperVendors'>,
  workspaceId: string,
  revision: number,
): { promise: Promise<WorkspaceConnection[]>; release: () => void } => {
  let byKey = inFlightReads.get(api)
  if (!byKey) {
    byKey = new Map()
    inFlightReads.set(api, byKey)
  }
  const key = `${workspaceId}\0${revision}`
  let entry = byKey.get(key)
  if (!entry) {
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId)
    const promise = readWorkspaceConnections(overseer, () => api.listGatekeeperVendors())
      .finally(() => overseer[Symbol.dispose]())
    entry = { refs: 0, promise }
    byKey.set(key, entry)
    const evict = () => {
      if (byKey.get(key) === entry) byKey.delete(key)
    }
    // Use two-arg `.then(evict, evict)` rather than `.finally(evict)` so a rejected read does not
    // create an unhandled derived rejection when callers attach their own error handler.
    promise.then(evict, evict)
  }
  entry.refs++
  let released = false
  return {
    promise: entry.promise,
    release: () => {
      if (released) return
      released = true
      entry.refs--
      if (entry.refs <= 0 && byKey.get(key) === entry) byKey.delete(key)
    },
  }
}

/**
 * The connections a workspace has (`readWorkspaceConnections`), read while `open` and again each
 * time it opens, as a dialog that stays mounted is: undefined until they are read, and none where
 * they could not be, as whatever offers them goes on without. The workspace is opened for the
 * read alone, and let go after. Nothing says when a connection is made, so what stays open while
 * one may be reads them again whenever `revision` changes, and has the last until the new are in.
 */
export const useWorkspaceConnections = (workspaceId: string, open = true, revision = 0): WorkspaceConnection[] | undefined => {
  const { api, reconnecting } = useApi()
  const [read, setRead] = useState<{ workspaceId: string; connections: WorkspaceConnection[] }>()

  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` reads them.
    if (!open || reconnecting) return
    let current = true
    const { promise, release } = acquireConnections(api, workspaceId, revision)
    promise.then(
      (connections) => {
        if (current) setRead({ workspaceId, connections })
      },
      () => {
        // What was read before stands where reading again could not.
        if (current) setRead((was) => (was?.workspaceId === workspaceId ? was : { workspaceId, connections: [] }))
      },
    )
    return () => {
      current = false
      release()
    }
  }, [api, reconnecting, workspaceId, open, revision])
  // The next opening's are read anew: one may have been made or deleted meanwhile.
  useEffect(() => {
    if (!open) return
    return () => setRead(undefined)
  }, [workspaceId, open])

  return read?.workspaceId === workspaceId ? read.connections : undefined
}
