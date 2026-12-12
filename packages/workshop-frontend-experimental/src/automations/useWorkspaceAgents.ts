import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { noteAgentRuns } from '@/prefs/agentRuns'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { recentChatKey } from '@/workspaces/recentChats'
import { WorkspaceAgents } from './WorkspaceAgents'

/**
 * A workspace's agents (`WorkspaceAgents`), live while mounted; the caller keys it by the
 * workspace. A new API, from a new connection, opens the workspace again, keeping what is shown
 * meanwhile. `retry` reads them again, after they could not be.
 */
export const useWorkspaceAgents = (workspaceId: string) => {
  const { api } = useApi()
  const notice = useConnectionNotice()
  // The API it opens the workspace with, read when it does.
  const latestApi = useRef(api)
  const [agents] = useState(() => new WorkspaceAgents(() => latestApi.current.openWorkspace(workspaceId), { connection: notice ?? undefined }))

  useEffect(() => {
    agents.start()
    return () => agents.stop()
  }, [agents])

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
  return { state: snapshot, retry: () => agents.restart() }
}
