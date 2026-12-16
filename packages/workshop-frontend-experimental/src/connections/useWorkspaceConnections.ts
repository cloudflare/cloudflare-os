import { useEffect, useState } from 'react'
import { useApi } from '@/rpc/ApiContext'
import { readWorkspaceConnections, type WorkspaceConnection } from './workspaceConnections'

/**
 * The connections a workspace has (`readWorkspaceConnections`), read while `open` and again each
 * time it opens, as a dialog that stays mounted is: undefined until they are read, and none where
 * they could not be, as whatever offers them goes on without. The workspace is opened for the
 * read alone, and let go after. Nothing says when a connection is made, so what stays open while
 * one may be reads them again whenever `revision` changes, and has the last until the new are in.
 */
export const useWorkspaceConnections = (workspaceId: string, open = true, revision: number | string = 0): WorkspaceConnection[] | undefined => {
  const { api, reconnecting } = useApi()
  const [read, setRead] = useState<{ workspaceId: string; connections: WorkspaceConnection[] }>()

  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` reads them.
    if (!open || reconnecting) return
    let current = true
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId)
    readWorkspaceConnections(overseer, () => api.listGatekeeperVendors()).then(
      (connections) => {
        if (current) setRead({ workspaceId, connections })
      },
      () => {
        // What was read before stands where reading again could not.
        if (current) setRead((was) => (was?.workspaceId === workspaceId ? was : { workspaceId, connections: [] }))
      },
    ).finally(() => overseer[Symbol.dispose]())
    return () => {
      current = false
    }
  }, [api, reconnecting, workspaceId, open, revision])
  // The next opening's are read anew: one may have been made or deleted meanwhile.
  useEffect(() => {
    if (!open) return
    return () => setRead(undefined)
  }, [workspaceId, open])

  return read?.workspaceId === workspaceId ? read.connections : undefined
}
