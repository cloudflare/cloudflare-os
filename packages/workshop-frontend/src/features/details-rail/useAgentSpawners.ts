import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { AgentSpawnerInfo, Overseer } from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'

const NO_SPAWNERS: readonly AgentSpawnerInfo[] = []

/**
 * The project's background agents (`Overseer.listAgentSpawners(chatId)`), read again whenever
 * `version` changes. Empty until the first read.
 */
export const useAgentSpawners = ({ overseer, chatId, version, enabled }: {
  overseer: RpcStub<Overseer> | null
  chatId: number | null
  /** Changes whenever a spawner may have been added or bound: new runs, a commit, a proposed change. */
  version: string
  /** Not available in use-only sessions. */
  enabled: boolean
}): readonly AgentSpawnerInfo[] => {
  // Tagged with the overseer and the chat, so another workspace's (or chat's provisional) agents are never shown.
  const [result, setResult] =
    useState<{ overseer: RpcStub<Overseer>; chatId: number | null; spawners: AgentSpawnerInfo[] } | null>(null)

  useEffect(() => {
    if (!overseer || !enabled) return
    let cancelled = false
    overseer.listAgentSpawners(chatId ?? undefined).then(
      spawners => { if (!cancelled) setResult({ overseer, chatId, spawners }) },
      err => logRpcFailure('Failed to list background agents:', err),
    )
    return () => { cancelled = true }
  }, [overseer, chatId, version, enabled])

  return result !== null && result.overseer === overseer && result.chatId === chatId ? result.spawners : NO_SPAWNERS
}
