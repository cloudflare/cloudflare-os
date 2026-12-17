import { useEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { WorkspaceLookChange, WorkspaceMetadataWithTimestamps } from '@gadgets/workshop-shared/api'
import type { MuteDuration } from '@/blocks/muteDurations'
import type { WorkspaceRemoval } from '@/blocks/WorkspaceMoreMenu'
import { useApi } from '@/rpc/ApiContext'
import { WorkspacesFeed } from './WorkspacesFeed'
import { WorkspacesContext } from './WorkspacesContext'
import { inTurn } from './inTurn'
import { muteFor, nextMuteEnd } from './workspaceMute'
import { removeWorkspace } from './workspaceRemoval'

// The longest a timer can be set for.
const LONGEST_WAIT = 2 ** 31 - 1

/**
 * Keeps the user's workspaces live for everything beneath it (`subscribeToWorkspaces()`): one
 * subscription for the whole app, made again on each new connection, with the list kept shown
 * meanwhile. A change made here shows at once and is undone if the server refuses it.
 */
export const WorkspacesProvider = ({ children }: { children: ReactNode }) => {
  const { api, reconnecting } = useApi()
  const [list] = useState(() => new WorkspacesFeed())
  const state = useSyncExternalStore(list.subscribe, list.getSnapshot)
  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` subscribes.
    if (reconnecting) return
    list.start({ subscribe: (listener) => api.subscribeToWorkspaces(listener) })
    return () => list.stop()
  }, [api, reconnecting, list])

  // A mute that runs out by itself changes nothing in the list, so everything beneath is drawn
  // again as the first of them ends, to say that the workspace is no longer muted.
  const [muteChecks, setMuteChecks] = useState(0)
  const muteEnd = state.status === 'ready' ? nextMuteEnd(state.workspaces) : undefined
  useEffect(() => {
    if (muteEnd === undefined) return
    const timer = setTimeout(() => setMuteChecks((count) => count + 1), Math.min(muteEnd - Date.now(), LONGEST_WAIT))
    return () => clearTimeout(timer)
    // After each check, too: a timer cut short, or one that rang a moment early, is set again.
  }, [muteEnd, muteChecks])

  // Shows `change` at once, and puts back what it replaced if `send` fails.
  const optimistic = async (id: string, change: Partial<WorkspaceMetadataWithTimestamps>, send: () => Promise<void>) => {
    const current = list.getSnapshot()
    const row = current.status === 'ready' ? current.workspaces.find((workspace) => workspace.id === id) : undefined
    const before = Object.fromEntries(Object.keys(change).map((key) => [key, row?.[key as keyof typeof change]]))
    list.mark(id, change)
    try {
      await send()
    } catch (error) {
      list.mark(id, before)
      throw error
    }
  }
  const setPinned = (id: string, pinned: boolean) => optimistic(id, { pinned }, () => api.setWorkspacePinned(id, pinned))
  // In the workspace itself, opened for the one change.
  const inWorkspace = async (id: string, change: (overseer: ReturnType<typeof api.openWorkspace>) => Promise<void>) => {
    const overseer = api.openWorkspace(id)
    try {
      await change(overseer)
    } finally {
      overseer[Symbol.dispose]()
    }
  }
  const rename = (id: string, title: string) => optimistic(id, { title }, () => inWorkspace(id, (overseer) => overseer.setTitle(title)))
  // One at a time for each workspace: a shape and then a colour are chosen one after the other,
  // each opens the workspace anew, and one slower to open must not land after the next.
  const [lookSaves] = useState(() => new Map<string, Promise<unknown>>())
  const setLook = async (id: string, look: WorkspaceLookChange) => {
    const opId = list.beginLookChange(id, look)
    let accepted = false
    try {
      await inTurn(lookSaves, id, () => inWorkspace(id, (overseer) => overseer.setLook(look)))
      accepted = true
    } finally {
      list.finishLookChange(id, opId, accepted)
    }
  }

  const setMuted = (id: string, duration: MuteDuration | false) => {
    // Counted from now, once: what is shown at once is what the server is given.
    const mute = duration === false ? undefined : muteFor(duration)
    return optimistic(id, { notificationMute: mute }, () => api.setWorkspaceNotificationMute(id, mute ?? null))
  }
  const remove = (id: string, removal: WorkspaceRemoval) => removeWorkspace(api, id, removal)

  return <WorkspacesContext value={{ state, setPinned, rename, setLook, setMuted, remove, update: list.live, clearLive: list.clearLive }}>{children}</WorkspacesContext>
}
