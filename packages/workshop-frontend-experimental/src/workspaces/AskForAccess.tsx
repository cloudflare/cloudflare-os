import { useEffect, useState } from 'react'
import { getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES, type AccessRequest } from '@gadgets/workshop-shared/api'
import { AccessRequestNotice, type AccessRequestNoticeProps } from '@/blocks/AccessRequestNotice'
import { useApi } from '@/rpc/ApiContext'

export type AskForAccessProps = Pick<AccessRequestNoticeProps, 'what' | 'onTryAgain' | 'onTint' | 'unrequested' | 'askLabel' | 'actions'> & {
  /**
   * What is asked for, as an address names it: a workspace by its id or its url id, or a gadget
   * by its url id (`AuthenticatedApi.requestAccess()`).
   */
  id: string
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * In place of a workspace or a gadget the viewer was refused: their request for access to it, read
 * as it is shown (`getMyAccessRequest`), or the way to make one. A request that can't be read is
 * taken for none, which asking again then replaces. Read again on a new connection.
 */
export const AskForAccess = ({ id, ...notice }: AskForAccessProps) => {
  const { api, reconnecting } = useApi()
  const [request, setRequest] = useState<AccessRequest | null>()

  useEffect(() => {
    if (reconnecting) return
    let left = false
    api.getMyAccessRequest(id).then(
      (pending) => { if (!left) setRequest(pending) },
      () => { if (!left) setRequest(null) },
    )
    return () => {
      left = true
    }
  }, [api, reconnecting, id])

  const send = async (message: string) => {
    try {
      setRequest(await api.requestAccess(id, message || undefined))
    } catch (error) {
      throw new Error(getOpenWorkspaceErrorCode(error) === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound
        ? `There’s no ${notice.what} at this address anymore.`
        : messageOf(error), { cause: error })
    }
  }

  return <AccessRequestNotice {...notice} request={request} onSend={send} />
}
