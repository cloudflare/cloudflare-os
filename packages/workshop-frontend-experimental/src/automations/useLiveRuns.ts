import { useEffect, useState, useSyncExternalStore } from 'react'
import { useChatSessions } from '@/chat/ChatSessionsContext'
import type { LiveRun } from './gadgetCrew'
import { LiveRuns } from './LiveRuns'

/**
 * What each of these runs of a workspace is doing, live, while the calling component is mounted
 * (`LiveRuns`): only those at work say anything. The caller keys it by the workspace.
 */
export const useLiveRuns = (workspaceId: string, chatIds: readonly number[]): ReadonlyMap<number, LiveRun> => {
  const sessions = useChatSessions()
  const [runs] = useState(() => new LiveRuns(sessions, workspaceId))
  const wanted = chatIds.join()
  useEffect(() => runs.watch(wanted === '' ? [] : wanted.split(',').map(Number)), [runs, wanted])
  useEffect(() => () => runs.stop(), [runs])
  return useSyncExternalStore(runs.subscribe, runs.getSnapshot)
}
