import { useEffect, useState } from 'react'
import { getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES, type GadgetSummary } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'
import { findGadget } from './gadgetLink'

/**
 * What a link to one gadget opens, as far as it has got: the gadget, `found` among what the
 * session lists, to use alone, as everyone, its owner included, is given it, in the workspace
 * the session says it is of (`workspaceId`), which the link itself does not; or nothing, as the
 * session it opened lists nothing (`missing`: their access does not include the gadget, or the
 * link names none), or it could not be opened at all (`gone` where the link finds nothing, as
 * one whose workspace was deleted does, and one only just made may for a moment).
 */
export type GadgetLinkState =
  | { status: 'opening' }
  | { status: 'found'; workspaceId: string; gadget: GadgetSummary }
  | { status: 'missing' }
  | { status: 'failed'; message: string; gone: boolean }

const OPENING: GadgetLinkState = { status: 'opening' }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Opens what a gadget's link names (`openGadget`, by its link id, `urlId`), once, to find which
 * workspace it is of and which of that workspace's gadgets it is, then lets the session go: the
 * gadget is shown through a connection of its own (`GadgetConnection`, over `overseerFor`), which
 * opens the link again, and again over a new connection, by itself. A failure is read again on
 * `retry`.
 */
export const useGadgetLink = (urlId: string) => {
  const { api, reconnecting } = useApi()
  const [attempt, setAttempt] = useState(0)
  const key = `${urlId}/${attempt}`
  const [read, setRead] = useState<{ key: string; state: GadgetLinkState }>()
  const known = read !== undefined && read.key === key

  useEffect(() => {
    if (known || reconnecting) return
    // Left, the lookup is abandoned and the session let go at once, not when it would have ended:
    // the open may still be parked on the server.
    const left = new AbortController()
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openGadget(urlId)
    let released = false
    const release = () => {
      if (released) return
      released = true
      overseer[Symbol.dispose]()
    }
    // Both over the one session, pipelined: which workspace it is, and the gadget as it lists it.
    Promise.all([overseer.getMetadata(), findGadget(overseer, (summary) => summary.urlId === urlId, left.signal)]).then(
      ([{ id: workspaceId }, gadget]) => {
        if (!left.signal.aborted) setRead({ key, state: gadget ? { status: 'found', workspaceId, gadget } : { status: 'missing' } })
      },
      (error: unknown) => {
        if (left.signal.aborted) return
        const gone = getOpenWorkspaceErrorCode(error) === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound
        setRead({ key, state: { status: 'failed', message: messageOf(error), gone } })
      },
    ).finally(release)
    return () => {
      left.abort()
      release()
    }
  }, [api, reconnecting, known, key, urlId])

  return { state: known ? read.state : OPENING, retry: () => setAttempt((was) => was + 1) }
}
