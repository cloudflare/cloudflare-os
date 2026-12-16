import { useEffect, useState, useSyncExternalStore } from 'react'
import type { BlueprintGadgetSummary } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import { madeStateOf } from './madeTemplates'
import { templateStore } from './useTemplates'

/**
 * A gadget's templates. The owner's rows already arrive through the account feed; a builder
 * lists the workspace's from it when needed, after local changes, and on reconnect. The owner
 * lists them then too, for what the account does not say: which stopped part-way through their
 * last change (`withUnfinished`). The workspace is asked afresh each time they are looked at
 * again and after each change (`refresh`), and that there are none is only said once it has
 * answered that asking (`madeStateOf`).
 */
export const useMadeTemplates = (workspaceId: string | undefined, workpieceId: number | undefined, paused: boolean) => {
  const { api, user, reconnecting } = useApi()
  const workspaces = useWorkspaces()
  const workspace = workspaces.status === 'ready' ? workspaces.workspaces.find(({ id }) => id === workspaceId) : undefined
  const ownsWorkspace = workspace !== undefined && workspace.owner === undefined
  useEffect(() => {
    if (workspaceId !== undefined && !reconnecting) templateStore.connect(api, user.id)
  }, [api, user.id, reconnecting, workspaceId])
  const own = useSyncExternalStore(templateStore.subscribe, templateStore.getOwnSnapshot)
  // The workspace's templates as last read, of all its gadgets: which gadget's are shown is chosen on render.
  // With which asking it answered, and, where that one failed, what it said the time before.
  const [read, setRead] = useState<{ workspaceId: string; revision: number; summaries?: BlueprintGadgetSummary[]; failed?: string }>()
  const [revision, setRevision] = useState(0)
  // Looked at again, they are asked for again: what was read for an earlier look may not be so by now.
  const [looking, setLooking] = useState(!paused)
  if (looking === paused) {
    setLooking(!paused)
    if (!paused) setRevision((was) => was + 1)
  }
  const canReadWorkspace = workspaces.status !== 'loading' && workspace?.role !== 'use'

  useEffect(() => {
    if (paused || reconnecting || !canReadWorkspace || workspaceId === undefined) return
    let current = true
    templateStore.createdFrom(workspaceId).then(
      (summaries) => {
        if (current) setRead({ workspaceId, revision, summaries })
      },
      (error: unknown) => {
        if (!current) return
        const failed = error instanceof Error ? error.message : String(error)
        setRead((was) => ({ workspaceId, revision, failed, summaries: was?.workspaceId === workspaceId ? was.summaries : undefined }))
      },
    )
    return () => {
      current = false
    }
  }, [api, canReadWorkspace, paused, reconnecting, revision, workspaceId])

  // The account's are shown whether or not the workspace could be read for the rest.
  const mine = ownsWorkspace && own ? own.filter(({ source }) => source.type === 'workspace' && source.workspaceId === workspaceId && source.gadgetId === workpieceId) : undefined
  const listed = (mine !== undefined || canReadWorkspace) && read !== undefined && read.workspaceId === workspaceId
    ? { ...read, summaries: read.summaries?.filter(({ gadgetId }) => gadgetId === workpieceId) }
    : undefined
  const state = madeStateOf(mine, listed, revision)
  return {
    state,
    templates: state.status === 'ready' ? state.templates : undefined,
    refresh: () => setRevision((was) => was + 1),
  }
}
