import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { AgentRunList, type AgentRunListSnapshot } from './AgentRunList'

const IDLE: AgentRunListSnapshot = { status: 'loading' }
const NOTHING = () => () => {}

/**
 * One agent's runs (`AgentRunList`), by its spawner's id, live while mounted; the caller keys it
 * by the workspace and the agent. A new API, from a new connection, reads them again, keeping what
 * is shown meanwhile. `more` reads the next page, and `retry` reads them again, after they could
 * not be. Given a `search`, the runs that match it, read afresh as it changes; `off`, nothing is
 * read, and it stays loading.
 */
export const useAgentRunList = (workspaceId: string, spawnerId: number, { search, off = false }: { search?: string; off?: boolean } = {}) => {
  const { api } = useApi()
  const notice = useConnectionNotice()
  // The API it opens the workspace with, read when it does.
  const latestApi = useRef(api)
  const make = () => (off ? undefined : new AgentRunList(() => latestApi.current.openWorkspace(workspaceId), spawnerId, { connection: notice ?? undefined, search }))
  const [held, setHeld] = useState(() => ({ search, off, runs: make() }))
  // Another search is another list, made as it is asked for and started once it is drawn.
  if (held.search !== search || held.off !== off) setHeld({ search, off, runs: make() })
  const { runs } = held

  useEffect(() => {
    if (!runs) return
    runs.start()
    return () => runs.stop()
  }, [runs])

  useLayoutEffect(() => {
    if (latestApi.current === api) return
    latestApi.current = api
    runs?.restart()
  }, [api, runs])

  const snapshot = useSyncExternalStore(runs?.subscribe ?? NOTHING, runs?.getSnapshot ?? (() => IDLE))
  return { state: snapshot, more: () => runs?.more(), retry: () => runs?.restart() }
}
