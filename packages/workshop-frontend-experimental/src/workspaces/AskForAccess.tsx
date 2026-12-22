import { useEffect, useState } from 'react'
import { getOpenWorkspaceErrorCode, OPEN_WORKSPACE_ERROR_CODES, type AccessRequest } from '@gadgets/workshop-shared/api'
import { AccessRequestNotice, type AccessRequestNoticeProps } from '@/blocks/AccessRequestNotice'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'

export type AskForAccessProps = Pick<AccessRequestNoticeProps, 'onTryAgain' | 'onTint' | 'unrequested' | 'askLabel' | 'actions'> & {
  /** What is asked for, which the page names it as, and the server is told it is (`AuthenticatedApi.requestAccess()`). */
  what: 'workspace' | 'gadget'
  /**
   * What is asked for, as an address names it: a workspace by its id or its url id, or a gadget
   * by its url id.
   */
  id: string
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * In place of a workspace or a gadget the viewer was refused: their request for access to it, read
 * as it is shown (`getMyAccessRequest`), or the way to make one. A request that can't be read says
 * so, with Try again, rather than offering to ask, which would replace what they wrote; a draft
 * being written stays. Read again on a new connection, and with Try again, which opens it again:
 * still refused, their request may have been denied meanwhile. Nothing is sent while the
 * connection is down (`useConnectionNotice`): the draft stays as it is.
 */
export const AskForAccess = ({ id, what, onTryAgain, ...notice }: AskForAccessProps) => {
  const { api, reconnecting } = useApi()
  const connection = useConnectionNotice()
  const [request, setRequest] = useState<AccessRequest | null>()
  const [failed, setFailed] = useState<string>()
  // Bumped to read it again.
  const [attempt, setAttempt] = useState(0)
  const readAgain = () => setAttempt((count) => count + 1)

  useEffect(() => {
    if (reconnecting) return
    let left = false
    api.getMyAccessRequest(what, id).then(
      (pending) => {
        if (left) return
        setRequest(pending)
        setFailed(undefined)
      },
      (error: unknown) => { if (!left) setFailed(messageOf(error) || 'It couldn’t be read.') },
    )
    return () => {
      left = true
    }
  }, [api, reconnecting, what, id, attempt])

  const send = async (message: string) => {
    if (connection?.blocked()) return false
    try {
      setRequest(await api.requestAccess(what, id, message || undefined))
      setFailed(undefined)
      return true
    } catch (error) {
      throw new Error(getOpenWorkspaceErrorCode(error) === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound
        ? `There’s no ${what} at this address anymore.`
        : messageOf(error), { cause: error })
    }
  }

  return (
    <AccessRequestNotice
      {...notice}
      what={what}
      request={request}
      onSend={send}
      onTryAgain={onTryAgain && (() => {
        onTryAgain()
        readAgain()
      })}
      unread={failed === undefined ? undefined : {
        message: failed,
        onRetry: () => {
          setFailed(undefined)
          readAgain()
        },
      }}
    />
  )
}
