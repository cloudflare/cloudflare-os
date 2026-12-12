import { useEffect, useState } from 'react'
import { getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES, type GadgetSummary } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'
import type { GadgetLink } from './asideItems'
import { readGadgetLink } from './gadgetLink'

/**
 * What a link to one gadget opens, as far as it has got: the gadget, `shared` with the viewer to
 * use alone, or `owned` by them, who have its whole workspace; or nothing, as the session it
 * opened lists nothing (`missing`: their access does not include the gadget, or the link names
 * none), or it could not be opened at all (`refused` where the workspace does not let them in,
 * `gone` where there is no such workspace).
 */
export type GadgetLinkState =
  | { status: 'opening' }
  | { status: 'shared' | 'owned'; gadget: GadgetSummary }
  | { status: 'missing' }
  | { status: 'failed'; message: string; reason?: 'refused' | 'gone' }

const OPENING: GadgetLinkState = { status: 'opening' }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Opens what a gadget's link names (`openGadget`), once, to find which of its workspace's
 * gadgets it is and whether the viewer owns it, then lets the session go: the gadget is shown
 * through a connection of its own (`GadgetConnection`, over `overseerFor`), which opens the link
 * again, and again over a new connection, by itself. A failure is read again on `retry`.
 */
export const useGadgetLink = ({ workspaceId, urlId }: GadgetLink) => {
  const { api, reconnecting } = useApi()
  const [attempt, setAttempt] = useState(0)
  const key = `${workspaceId}-${urlId}/${attempt}`
  const [read, setRead] = useState<{ key: string; state: GadgetLinkState }>()
  const known = read !== undefined && read.key === key

  useEffect(() => {
    if (known || reconnecting) return
    // Left, the lookup is abandoned and the session let go at once, not when it would have ended:
    // the open may still be parked on the server.
    const left = new AbortController()
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openGadget(workspaceId, urlId)
    let released = false
    const release = () => {
      if (released) return
      released = true
      overseer[Symbol.dispose]()
    }
    readGadgetLink(overseer, urlId, left.signal).then(
      ({ owner, gadget }) => {
        if (!left.signal.aborted) setRead({ key, state: !gadget ? { status: 'missing' } : { status: owner ? 'owned' : 'shared', gadget } })
      },
      (error: unknown) => {
        if (left.signal.aborted) return
        const code = getOpenWorkspaceErrorCode(error)
        const reason = code === OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied ? 'refused' : code === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound ? 'gone' : undefined
        setRead({ key, state: { status: 'failed', message: messageOf(error), ...(reason ? { reason } : {}) } })
      },
    ).finally(release)
    return () => {
      left.abort()
      release()
    }
  }, [api, reconnecting, known, key, workspaceId, urlId])

  return { state: known ? read.state : OPENING, retry: () => setAttempt((was) => was + 1) }
}
