import { useEffect, useState } from 'react'
import { getAccessConfirmationErrorCode, getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES } from '@gadgets/workshop-shared/api'
import { useApi } from '@/rpc/ApiContext'
import { rememberWorkspaceUrlId, workspaceIdOf } from './workspaceUrlIds'

/**
 * Which workspace an address names by a url id, as far as that is known: `found`, or why it could
 * not be: there is none at the address (`gone`, which one only just made is for a moment too),
 * the viewer is not let in to it (`refused`), or they did not confirm their access to what it
 * reads when asked (`unconfirmed`).
 */
export type WorkspaceUrlIdState =
  | { status: 'opening' }
  | { status: 'found'; workspaceId: string }
  | { status: 'failed'; message: string; reason?: 'gone' | 'refused' | 'unconfirmed' }

const OPENING: WorkspaceUrlIdState = { status: 'opening' }

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

const reasonOf = (error: unknown): 'gone' | 'refused' | 'unconfirmed' | undefined => {
  if (getAccessConfirmationErrorCode(error)) return 'unconfirmed'
  const code = getOpenWorkspaceErrorCode(error)
  return code === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound ? 'gone' : code === OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied ? 'refused' : undefined
}

/**
 * Finds which workspace the address names by `urlId`, where this browser is yet to learn it
 * (`workspaceUrlIds`): the server says, to whoever it lets in, as it opens the workspace by it
 * (`openWorkspace`, which takes either its id or its url id), once, the session let go as soon as
 * it has said its id, which is then remembered. Opened like any workspace, so what it reads is
 * asked about as the page (`ObserverAccessProvider`); a shared link's key is not sent here, but
 * with the one open that lets its holder in (`ShareLinkGate`), which is before this and
 * remembers what that says, so that this opens nothing after it. A failure is read again on
 * `retry`. One address for as long as it is mounted: what uses it is keyed by `urlId`.
 *
 * With `admit`, it is opened by `urlId` all the same where this browser knows which workspace it
 * is: the viewer is not among those who build in it, and its link lets in only whoever opens it
 * by its url id (`AuthenticatedApi.openWorkspace()`), which nothing on its pages does.
 */
export const useWorkspaceUrlId = (urlId: string, admit = false) => {
  const { api, reconnecting } = useApi()
  const [opened, setOpened] = useState<WorkspaceUrlIdState>()
  const remembered = admit ? undefined : workspaceIdOf(urlId)
  const known = remembered !== undefined || opened !== undefined

  useEffect(() => {
    if (known || reconnecting) return
    // Left, the session is let go at once, not when it would have ended: the open may still be
    // parked on the server, waiting on the viewer to confirm their access.
    let left = false
    // Disposed by hand: `using` is not lowered for every browser this runs in.
    const overseer = api.openWorkspace(urlId)
    let released = false
    const release = () => {
      if (released) return
      released = true
      overseer[Symbol.dispose]()
    }
    overseer.getMetadata().then(
      ({ id }) => {
        rememberWorkspaceUrlId(id, urlId)
        if (!left) setOpened({ status: 'found', workspaceId: id })
      },
      (error: unknown) => {
        if (!left) setOpened({ status: 'failed', message: messageOf(error), reason: reasonOf(error) })
      },
    ).finally(release)
    return () => {
      left = true
      release()
    }
  }, [api, reconnecting, known, urlId])

  const state: WorkspaceUrlIdState = remembered !== undefined ? { status: 'found', workspaceId: remembered } : opened ?? OPENING
  return { state, retry: () => setOpened(undefined) }
}
