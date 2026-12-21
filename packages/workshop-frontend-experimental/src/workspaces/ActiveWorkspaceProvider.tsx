import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { usePreferences, usePreferencesSnapshot } from '@/prefs/UserPreferencesContext'
import { useApi } from '@/rpc/ApiContext'
import { DEFAULT_WORKSPACE_TITLE, resolveActiveWorkspace } from './activeWorkspace'
import { ActiveWorkspaceContext, type ActiveWorkspaceContextValue } from './ActiveWorkspaceContext'
import { useWorkspaces } from './WorkspacesContext'
import { joinedWorkspaces } from './workspaceList'

export type ActiveWorkspaceProviderProps = {
  /** The workspace named by the current URL, when on a workspace or chat route. */
  routeWorkspaceId?: string
  children: ReactNode
}

/**
 * Tracks the user's active workspace and ensures every user has a default workspace to land on.
 * Navigating to a workspace route syncs it as active; if a new user has no joined workspaces yet,
 * a default workspace is created once and selected automatically.
 */
export const ActiveWorkspaceProvider = ({ routeWorkspaceId, children }: ActiveWorkspaceProviderProps) => {
  const { api, user, reconnecting } = useApi()
  const workspacesState = useWorkspaces()
  const preferences = usePreferences()
  const { activeWorkspace: savedWorkspaceId } = usePreferencesSnapshot()
  // Local override so switching or creating a workspace updates immediately even before preferences sync.
  const [selectedId, setSelectedId] = useState<string>()
  const [creating, setCreating] = useState(false)
  // Guards against creating more than one default workspace per user.
  const ensuredForUser = useRef<string | undefined>(undefined)

  const workspaces = workspacesState.status === 'ready' ? workspacesState.workspaces : []
  const joined = useMemo(() => joinedWorkspaces(workspaces), [workspaces])
  const preferredId = selectedId ?? (savedWorkspaceId || undefined)
  const resolved = resolveActiveWorkspace(workspaces, preferredId, routeWorkspaceId)

  const selectWorkspace = useCallback((id: string) => {
    setSelectedId(id)
    preferences.change(() => ({ activeWorkspace: id }))
  }, [preferences])

  // Keep the saved active workspace in sync when the user opens another workspace directly (e.g. via link or search).
  useEffect(() => {
    if (!routeWorkspaceId) return
    if (!joined.some(({ id }) => id === routeWorkspaceId)) return
    if (savedWorkspaceId === routeWorkspaceId && selectedId === routeWorkspaceId) return
    setSelectedId(routeWorkspaceId)
    preferences.change(() => ({ activeWorkspace: routeWorkspaceId }))
  }, [routeWorkspaceId, joined, savedWorkspaceId, selectedId, preferences])

  // Ensure a brand-new user with no joined workspaces gets a default workspace to land on.
  useEffect(() => {
    if (reconnecting || workspacesState.status !== 'ready' || joined.length > 0) return
    if (ensuredForUser.current === user.id) return
    ensuredForUser.current = user.id
    let cancelled = false
    setCreating(true)
    const overseer = api.newWorkspace()
    void (async () => {
      try {
        await overseer.setTitle(DEFAULT_WORKSPACE_TITLE)
        const { id } = await overseer.getMetadata()
        if (cancelled) return
        setSelectedId(id)
        preferences.change(() => ({ activeWorkspace: id }))
      } catch {
        // Allow retry on next reconnect/render if creation failed.
        if (ensuredForUser.current === user.id) ensuredForUser.current = undefined
      } finally {
        overseer[Symbol.dispose]()
        if (!cancelled) setCreating(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [api, user.id, reconnecting, workspacesState.status, joined.length, preferences])

  const createWorkspace = useCallback(async () => {
    setCreating(true)
    const overseer = api.newWorkspace()
    try {
      const { id } = await overseer.getMetadata()
      setSelectedId(id)
      preferences.change(() => ({ activeWorkspace: id }))
      return id
    } finally {
      overseer[Symbol.dispose]()
      setCreating(false)
    }
  }, [api, preferences])

  // If a workspace was just created, expose its id immediately even before the workspaces feed emits it.
  const activeWorkspaceId = resolved?.id ?? (workspacesState.status === 'loading' ? preferredId : selectedId)

  const value = useMemo<ActiveWorkspaceContextValue>(() => ({
    activeWorkspace: resolved,
    activeWorkspaceId,
    creating,
    selectWorkspace,
    createWorkspace,
  }), [resolved, activeWorkspaceId, creating, selectWorkspace, createWorkspace])

  return <ActiveWorkspaceContext value={value}>{children}</ActiveWorkspaceContext>
}
