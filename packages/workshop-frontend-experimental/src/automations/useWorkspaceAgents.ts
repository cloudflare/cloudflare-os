import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { noteAgentRuns } from '@/prefs/agentRuns'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { recentChatKey } from '@/workspaces/recentChats'
import { WorkspaceAgents } from './WorkspaceAgents'

// Every reader of each workspace's agents now mounted: a page and a gadget's header beside it
// read them apart, and the workspace does not say when one is edited.
const READERS = new Map<string, Set<WorkspaceAgents>>()

const readSetUp = (workspaceId: string) => {
  for (const reader of READERS.get(workspaceId) ?? []) reader.readSetUp()
}

/**
 * A workspace's agents (`WorkspaceAgents`), live while mounted; the caller keys it by the
 * workspace. A new API, from a new connection, opens the workspace again, keeping what is shown
 * meanwhile. `retry` reads them again, after they could not be, and `readSetUp` only what they
 * are, after one was edited, wherever the workspace's agents are shown.
 */
export const useWorkspaceAgents = (workspaceId: string) => {
  const { api } = useApi()
  const notice = useConnectionNotice()
  // The API it opens the workspace with, read when it does.
  const latestApi = useRef(api)
  const [agents] = useState(() => new WorkspaceAgents(() => latestApi.current.openWorkspace(workspaceId), { connection: notice ?? undefined }))

  useEffect(() => {
    agents.start()
    const readers = READERS.get(workspaceId) ?? new Set()
    READERS.set(workspaceId, readers.add(agents))
    return () => {
      readers.delete(agents)
      if (readers.size === 0) READERS.delete(workspaceId)
      agents.stop()
    }
  }, [agents, workspaceId])

  useLayoutEffect(() => {
    if (latestApi.current === api) return
    latestApi.current = api
    agents.restart()
  }, [api, agents])

  const snapshot = useSyncExternalStore(agents.subscribe, agents.getSnapshot)
  // Its runs, which the sidebar's chats are told by, as the account does not say.
  useEffect(() => {
    if (snapshot.status === 'ready') noteAgentRuns(snapshot.agents.flatMap(({ runs }) => runs.map(({ chatId }) => recentChatKey(workspaceId, chatId))))
  }, [snapshot, workspaceId])
  return { state: snapshot, retry: () => agents.restart(), readSetUp: () => readSetUp(workspaceId) }
}
