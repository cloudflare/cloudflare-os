import { useEffect, useState } from 'react'
import { useApi, type ApiSession } from '@/rpc/ApiContext'
import { readWorkspaceConnections, type WorkspaceConnection } from './workspaceConnections'

type ActiveRead = {
  refs: number
  promise: Promise<WorkspaceConnection[]>
}

// Share one in-flight/active read across mounted consumers of the same (api, workspaceId, revision)
// — e.g. the app frame's library, the header picker and ChatPane — so opening a chat does not run
// duplicate `listObserverRequirements` / `listAgentSpawners` scans. Evicted as soon as the last
// consumer closes or unmounts so dialogs still read afresh on reopen.
const activeReads = new WeakMap<object, Map<string, ActiveRead>>()

const acquireConnections = (
  api: ApiSession['api'],
  workspaceId: string,
  revision: number,
): { promise: Promise<WorkspaceConnection[]>; release: () => void } => {
  let byKey = activeReads.get(api)
  if (!byKey) {
    byKey = new Map()
    activeReads.set(api, byKey)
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
    // Don't pin a rejected read for later subscribers once the caller sees it fail.
    promise.catch(() => {
      if (byKey.get(key) === entry) byKey.delete(key)
    })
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
