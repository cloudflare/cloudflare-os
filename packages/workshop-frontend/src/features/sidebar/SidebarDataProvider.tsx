import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react'
import type { AiChatMetadata } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import { useUnreadState } from '../notifications/UnreadStateBridge'
import { useWorkspaces } from './useWorkspaces'
import { useRecentChats } from './useRecentChats'
import { useOutputs } from './useOutputs'
import { useWorkspaceSummaries } from './useWorkspaceSummaries'
import {
  buildSidebarModel,
  rememberRuns,
  type KnownRuns,
  type OpenProject,
  type SidebarModel,
} from './sidebarModel'

export type SidebarData = {
  model: SidebarModel
  /** True until the workspaces, recent chats and outputs have each delivered a first snapshot. */
  loading: boolean
  /** The actions waiting on the user in the open workspace, as its page counts them live. */
  openPendingActions: { workspaceId: string; count: number } | undefined
}

/**
 * Reports the open workspace's chats, runs included, as its page lists them, and how many actions
 * wait on the user there, or `null` once the page leaves that workspace.
 */
export type ReportOpenProject = (
  workspaceId: string, chats: readonly AiChatMetadata[] | null, agents?: OpenProject['agents'], pendingActions?: number,
) => void

const SidebarDataContext = createContext<SidebarData | null>(null)
// Apart from the data, so the workspace page reporting into it doesn't re-render on every change.
const ReportOpenProjectContext = createContext<ReportOpenProject>(() => {})

const KNOWN_RUNS_KEY = 'gadgets:sidebar-known-runs'

const readKnownRuns = (): KnownRuns => {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KNOWN_RUNS_KEY) ?? '{}')
    if (!stored || typeof stored !== 'object') return new Map()
    return new Map(Object.entries(stored).flatMap(([workspaceId, ids]) =>
      Array.isArray(ids) ? [[workspaceId, new Set(ids.filter((id) => typeof id === 'number'))]] : []))
  } catch {
    return new Map()
  }
}

// Merged into what is stored now, which another tab may have added to since this one read it.
const writeKnownRuns = (known: KnownRuns) => {
  const merged = new Map(readKnownRuns())
  for (const [workspaceId, ids] of known) {
    merged.set(workspaceId, new Set([...merged.get(workspaceId) ?? [], ...ids]))
  }
  try {
    localStorage.setItem(KNOWN_RUNS_KEY, JSON.stringify(
      Object.fromEntries([...merged].map(([workspaceId, ids]) => [workspaceId, [...ids]]))))
  } catch {}
}

/**
 * Holds the account-level subscriptions the sidebar is built from, and the open project's chats
 * that its page reports up, and provides the sidebar model built from them.
 */
export const SidebarDataProvider = ({ children }: { children: ReactNode }) => {
  const { authenticatedApi, currentUser } = useAuthenticatedApi()
  const workspaces = useWorkspaces(authenticatedApi)
  const recent = useRecentChats(authenticatedApi)
  const outputs = useOutputs(authenticatedApi)
  const summaries = useWorkspaceSummaries(authenticatedApi)
  const openReadStates = useUnreadState()?.chats

  const [openProject, setOpenProject] = useState<OpenProject & { pendingActions?: number }>()
  const [knownRuns, setKnownRuns] = useState<KnownRuns>(readKnownRuns)
  const knownRunsRef = useRef(knownRuns)

  const report = useCallback<ReportOpenProject>((workspaceId, chats, agents, pendingActions) => {
    if (!chats) {
      setOpenProject((previous) => previous?.workspaceId === workspaceId ? undefined : previous)
      return
    }
    const project = { workspaceId, chats, agents, pendingActions }
    setOpenProject(project)
    const known = rememberRuns(knownRunsRef.current, project)
    if (known !== knownRunsRef.current) {
      knownRunsRef.current = known
      writeKnownRuns(known)
      setKnownRuns(known)
    }
  }, [])

  const currentUserId = currentUser?.id
  const data = useMemo((): SidebarData => ({
    model: buildSidebarModel({
      workspaces: workspaces ?? new Map(),
      recent,
      outputs,
      summaries,
      openProject,
      openReadStates,
      knownRuns,
      currentUserId,
    }),
    loading: !workspaces || !recent || !outputs,
    openPendingActions: openProject?.pendingActions === undefined
      ? undefined
      : { workspaceId: openProject.workspaceId, count: openProject.pendingActions },
  }), [workspaces, recent, outputs, summaries, openProject, openReadStates, knownRuns, currentUserId])

  return (
    <ReportOpenProjectContext.Provider value={report}>
      <SidebarDataContext.Provider value={data}>{children}</SidebarDataContext.Provider>
    </ReportOpenProjectContext.Provider>
  )
}

/** The sidebar model and its loading state. Must be rendered inside SidebarDataProvider. */
export const useSidebarData = (): SidebarData => {
  const data = useContext(SidebarDataContext)
  if (!data) throw new Error('useSidebarData must be used inside SidebarDataProvider')
  return data
}

/** How the workspace page reports its chats up to the sidebar; a no-op outside the shell. */
export const useReportOpenProject = () => useContext(ReportOpenProjectContext)
