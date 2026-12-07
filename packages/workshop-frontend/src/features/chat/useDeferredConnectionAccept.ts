import { useEffect, useRef } from 'react'
import type { RpcStub } from 'capnweb'
import type { Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { isCuredByReplacementSession, isTransientRpcError } from '../../rpcErrors'

/** An agent's connection request whose acceptance the workspace's restart interrupted. */
export type DeferredConnectionAccept = {
  requestId: string
  gatekeeperId: WorkpieceId
  /** Where the request's card is, to tell whether the dying session's acceptance landed. */
  card?: { chatId: number; sequence: number }
  /** The session the connection was created in, which the restart is replacing. */
  session: RpcStub<Overseer>
}

type Callbacks = {
  /** The request is being accepted on the replacement session. */
  onStart: (requestId: string) => void
  /** That acceptance has finished, either way. */
  onSettled: (requestId: string) => void
  onError: (error: unknown) => void
}

// Whether the request's card says it was accepted with this connection: the dying session's
// acceptance landed and only its reply was lost.
const acceptanceLanded = async (overseer: RpcStub<Overseer>, request: DeferredConnectionAccept) => {
  if (!request.card) return false
  try {
    const card = await overseer.getChatMessage(request.card.chatId, request.card.sequence)
    return card?.type === 'connectionRequest' && card.requestId === request.requestId &&
      card.state === 'accepted' && card.gatekeeperId === request.gatekeeperId
  } catch {
    return false
  }
}

/**
 * Accepts an agent's connection request on the replacement session when its acceptance failed
 * because the workspace restarted under the new connection (see isCuredByReplacementSession).
 * Returns the function that hands such a request over. A session that fails transiently hands the
 * request to the next one: a reopen can fail and then recover, and its stub is published before
 * its open settles. A retry the request's card shows already landed is not an error.
 */
export const useDeferredConnectionAccept = (
  overseer: RpcStub<Overseer>,
  callbacks: Callbacks,
): ((request: DeferredConnectionAccept) => void) => {
  const pendingRef = useRef<DeferredConnectionAccept | undefined>(undefined)
  const overseerRef = useRef(overseer)
  const callbacksRef = useRef(callbacks)
  overseerRef.current = overseer
  callbacksRef.current = callbacks

  const finish = async () => {
    const pending = pendingRef.current
    const current = overseerRef.current
    if (!pending || current === pending.session) return
    pendingRef.current = undefined
    callbacksRef.current.onStart(pending.requestId)
    let requeued = false
    try {
      await current.acceptConnectionRequest(pending.requestId, { gatekeeperId: pending.gatekeeperId })
    } catch (error) {
      if (isTransientRpcError(error) || isCuredByReplacementSession(error)) {
        requeued = true
        pendingRef.current ??= { ...pending, session: current }
      } else if (!await acceptanceLanded(current, pending)) {
        callbacksRef.current.onError(error)
      }
    } finally {
      callbacksRef.current.onSettled(pending.requestId)
    }
    // A session published while this one failed takes the request at once.
    if (requeued) void finish()
  }

  // Keyed on `overseer` alone: a new stub is a new session.
  useEffect(() => {
    void finish()
  }, [overseer])

  return (request) => {
    pendingRef.current = request
    // The session may have been replaced already, before the failure arrived.
    void finish()
  }
}
