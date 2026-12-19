import { useEffect, useState } from 'react'
import type { ChatBinding } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'

/** What a chat's agent env binds, by workpiece (`ChatBinding`). */
export type ChatReach = ReadonlyMap<number, ChatBinding>

/** `bindings` by workpiece, once read. */
export const reachOf = (bindings: readonly ChatBinding[] | undefined): ChatReach | undefined =>
  bindings && new Map(bindings.map((binding) => [binding.target, binding]))

// What a new chat in each workspace would be handed, as last read, for this page's life.
const lastRead = new Map<string, ChatReach>()

/**
 * What a new chat in a workspace would be handed (`Overseer.listChatBindings`), which a chat
 * itself has with it (`ChatSnapshot.bindings`). Read again whenever `revision` changes, keeping
 * the last until the new is in, and in a workspace read before, what was last read there.
 * Undefined until read, and none where it could not be, so that whatever waits on it goes on
 * without.
 */
export const useNewChatBindings = (workspaceId: string | undefined, revision: string | number = 0): ChatReach | undefined => {
  const { api, reconnecting } = useApi()
  const [read, setRead] = useState<{ workspaceId: string; reach: ChatReach }>()

  useEffect(() => {
    if (workspaceId === undefined || reconnecting) return
    let current = true
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(workspaceId)
    overseer
      .listChatBindings()
      .then(
        (bindings) => {
          if (!current) return
          const reach = reachOf(bindings)!
          lastRead.set(workspaceId, reach)
          setRead({ workspaceId, reach })
        },
        () => {
          // What was read before stands where reading again could not.
          if (current) setRead((was) => (was?.workspaceId === workspaceId ? was : { workspaceId, reach: new Map() }))
        },
      )
      .finally(() => overseer[Symbol.dispose]())
    return () => {
      current = false
    }
  }, [api, reconnecting, workspaceId, revision])

  if (workspaceId === undefined) return undefined
  return read?.workspaceId === workspaceId ? read.reach : lastRead.get(workspaceId)
}
