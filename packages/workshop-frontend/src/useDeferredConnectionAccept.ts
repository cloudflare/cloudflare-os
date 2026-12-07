import { useEffect, useRef } from 'react'
import type { RpcStub } from 'capnweb'
import type { Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'

/** An agent's connection request whose acceptance the workspace's restart interrupted. */
export type DeferredConnectionAccept = {
  requestId: string
  gatekeeperId: WorkpieceId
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

/**
 * Accepts an agent's connection request on the replacement session when its acceptance failed
 * because the workspace restarted under the new connection (see isCuredByReplacementSession).
 * Returns the function that hands such a request over. A retry of a request the dying session did
 * accept is refused as no longer pending, and the request's card already says it was accepted.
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
    try {
      await current.acceptConnectionRequest(pending.requestId, { gatekeeperId: pending.gatekeeperId })
    } catch (error) {
      callbacksRef.current.onError(error)
    } finally {
      callbacksRef.current.onSettled(pending.requestId)
    }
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
