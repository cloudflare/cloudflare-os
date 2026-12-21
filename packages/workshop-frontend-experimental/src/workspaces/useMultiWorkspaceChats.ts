import { useEffect, useRef, useState } from 'react'
import { useApi } from '@/rpc/ApiContext'
import { WorkspaceChats, type WorkspaceChatsState } from './WorkspaceChats'

const LOADING: WorkspaceChatsState = { status: 'loading' }

/**
 * Keeps live `WorkspaceChats` subscriptions for each currently expanded workspace folder, stopping
 * and disposing a workspace's subscription as soon as its folder is collapsed or unmounted.
 */
export const useMultiWorkspaceChats = (workspaceIds: readonly string[]): ReadonlyMap<string, WorkspaceChatsState> => {
  const { api, reconnecting } = useApi()
  const [snapshots, setSnapshots] = useState<ReadonlyMap<string, WorkspaceChatsState>>(() => new Map())
  const storesRef = useRef(new Map<string, { chats: WorkspaceChats; unsubscribe: () => void }>())
  const key = workspaceIds.join('\0')

  // Reset all subscriptions when the API connection changes or goes into reconnecting.
  useEffect(() => {
    const stores = storesRef.current
    return () => {
      for (const entry of stores.values()) {
        entry.unsubscribe()
        entry.chats.stop()
      }
      stores.clear()
    }
  }, [api, reconnecting])

  useEffect(() => {
    if (reconnecting) return
    const wanted = new Set(workspaceIds)
    const stores = storesRef.current
    let changed = false

    // Stop subscriptions for folders that were collapsed.
    for (const [id, entry] of stores) {
      if (!wanted.has(id)) {
        entry.unsubscribe()
        entry.chats.stop()
        stores.delete(id)
        changed = true
      }
    }

    // Start subscriptions for newly expanded folders.
    for (const id of wanted) {
      if (stores.has(id)) continue
      const chats = new WorkspaceChats(() => api.openWorkspace(id))
      const unsubscribe = chats.subscribe(() => {
        setSnapshots((prev) => {
          const next = new Map(prev)
          next.set(id, chats.getSnapshot())
          return next
        })
      })
      stores.set(id, { chats, unsubscribe })
      chats.start()
      changed = true
    }

    if (changed) {
      setSnapshots(() => {
        const next = new Map<string, WorkspaceChatsState>()
        for (const id of wanted) {
          const entry = stores.get(id)
          next.set(id, entry ? entry.chats.getSnapshot() : LOADING)
        }
        return next
      })
    }
  // `key` fingerprints `workspaceIds` so callers can pass a freshly created array each render.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, reconnecting, key])

  return snapshots
}
