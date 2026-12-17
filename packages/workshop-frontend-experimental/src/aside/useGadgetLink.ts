import { useEffect, useState } from 'react'
import { getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES, type GadgetSummary } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'
import { findGadget } from './gadgetLink'

/**
 * What a link to one gadget opens, as far as it has got: the gadget, `found` among what the
 * session lists, to use alone, as everyone, its owner included, is given it, in the workspace
 * the session says it is of (`workspaceId`), which the link itself does not; or nothing
 * (`failed`), with why, as the page says it (`description`). `refused` where the viewer's access
 * does not include it, which they may ask for (`AskForAccess`): the workspace did not let them in,
 * or let them in and lists no such gadget, as for one deleted since, whose request then fails.
 */
export type GadgetLinkState =
  | { status: 'opening' }
  | { status: 'found'; workspaceId: string; gadget: GadgetSummary }
  | { status: 'failed'; description: string; refused?: true }

const OPENING: GadgetLinkState = { status: 'opening' }

// The link finds nothing, as one whose workspace was deleted does, and one only just made may for a moment.
const UNFOUND = 'The link may be too new to work yet, or the app was deleted. If it was only just shared with you, try again in a moment.'
// The viewer's access does not include it, or the link names none.
const REFUSED = { status: 'failed', description: 'It isn’t shared with you.', refused: true } as const

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Opens what a gadget's link names (`openGadget`, by its url id, `urlId`), once, to find which
 * workspace it is of and which of that workspace's gadgets it is, then lets the session go: the
 * gadget is shown through a connection of its own (`GadgetConnection`, over `overseerFor`), which
 * opens the link again, and again over a new connection, by itself. A failure is read again on
 * `retry`. One link for as long as it is mounted: what uses it is keyed by `urlId`.
 */
export const useGadgetLink = (urlId: string) => {
  const { api, reconnecting } = useApi()
  const [state, setState] = useState<GadgetLinkState>(OPENING)
  const opening = state.status === 'opening'

  useEffect(() => {
    if (!opening || reconnecting) return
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
        if (!left.signal.aborted) setState(gadget ? { status: 'found', workspaceId, gadget } : REFUSED)
      },
      (error: unknown) => {
        if (left.signal.aborted) return
        const code = getOpenWorkspaceErrorCode(error)
        if (code === OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied) setState(REFUSED)
        else setState({ status: 'failed', description: code === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound ? UNFOUND : messageOf(error) })
      },
    ).finally(release)
    return () => {
      left.abort()
      release()
    }
  }, [api, reconnecting, opening, urlId])

  return { state, retry: () => setState(OPENING) }
}
