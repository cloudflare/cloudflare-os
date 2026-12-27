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
  /** The request was handed over, and is busy until onSettled: a replacement session accepts it. */
  onStart: (requestId: string) => void
  /** Its acceptance has finished, accepted or reported; not when it waits for another session. */
  onSettled: (requestId: string) => void
  onError: (error: unknown) => void
}

// Whether the request's card, read on `overseer`, says it was accepted with this connection: the
// dying session's acceptance landed and only its reply was lost. Rejects as the read does.
const acceptanceLanded = async (overseer: RpcStub<Overseer>, request: DeferredConnectionAccept) => {
  if (!request.card) return false
  const card = await overseer.getChatMessage(request.card.chatId, request.card.sequence)
  return card?.type === 'connectionRequest' && card.requestId === request.requestId &&
    card.state === 'accepted' && card.gatekeeperId === request.gatekeeperId
}

/**
 * Accepts an agent's connection request on the replacement session when its acceptance failed
 * because the workspace restarted under the new connection (see isCuredByReplacementSession).
 * Returns the function that hands such a request over. A retry the request's card shows already
 * landed is not an error. When the card cannot be read either, the session itself is failing (a
 * reopen can fail and then recover, and its stub is published before its open settles), so the next
 * one tries again; a failure the card read survives, such as a reset downstream, is reported.
 */
export const useDeferredConnectionAccept = (
  overseer: RpcStub<Overseer>,
  callbacks: Callbacks,
): ((request: DeferredConnectionAccept) => void) => {
  // Keyed by request: a second request can be set up while the first waits.
  const pendingRef = useRef(new Map<string, DeferredConnectionAccept & { inFlight?: boolean }>())
  const overseerRef = useRef(overseer)
  const callbacksRef = useRef(callbacks)
  overseerRef.current = overseer
  callbacksRef.current = callbacks

  const finish = async (requestId: string) => {
    const pending = pendingRef.current.get(requestId)
    const current = overseerRef.current
    if (!pending || pending.inFlight || current === pending.session) return
    pending.inFlight = true
    let requeued = false
    let failure: { error: unknown } | undefined
    try {
      await current.acceptConnectionRequest(requestId, { gatekeeperId: pending.gatekeeperId })
    } catch (error) {
      requeued = isCuredByReplacementSession(error)
      if (!requeued) {
        try {
          if (!await acceptanceLanded(current, pending)) failure = { error }
        } catch (readError) {
          requeued = isTransientRpcError(readError) || isCuredByReplacementSession(readError)
          if (!requeued) failure = { error }
        }
      }
    }
    pending.inFlight = false
    // Dropped on unmount: its result would land in whatever workspace the user opened since.
    if (pendingRef.current.get(requestId) !== pending) return
    if (requeued) {
      pending.session = current
      // A session published while this one failed takes the request at once.
      void finish(requestId)
      return
    }
    pendingRef.current.delete(requestId)
    if (failure) callbacksRef.current.onError(failure.error)
    callbacksRef.current.onSettled(requestId)
  }

  // Keyed on `overseer` alone: a new stub is a new session.
  useEffect(() => {
    for (const requestId of pendingRef.current.keys()) void finish(requestId)
  }, [overseer])

  useEffect(() => {
    const pending = pendingRef.current
    return () => pending.clear()
  }, [])

  return (request) => {
    if (pendingRef.current.get(request.requestId)?.inFlight) return
    pendingRef.current.set(request.requestId, { ...request })
    callbacksRef.current.onStart(request.requestId)
    // The session may have been replaced already, before the failure arrived.
    void finish(request.requestId)
  }
}
