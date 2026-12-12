import { useEffect, useMemo, useRef, useSyncExternalStore } from 'react'
import { useApi } from '@/rpc/ApiContext'
import type { AsideConnection } from './asideItems'
import { ConnectionPreview, type ConnectionUi } from './ConnectionPreview'

const LOADING: ConnectionUi = { status: 'loading' }
const noSubscription = () => () => {}
const loading = () => LOADING

/**
 * The preview of a connection, live, while it is the one shown; nothing for anything else. A new
 * API, from a new connection to the backend, starts it again. `onEscape` is the one it was first
 * given for the connection, so it must not need to change.
 */
export const useConnectionPreview = (connection: AsideConnection | undefined, onEscape: () => void) => {
  const { api } = useApi()
  const escape = useRef(onEscape)
  const workspaceId = connection?.workspaceId
  const gatekeeperId = connection?.gatekeeperId
  const item = connection?.item
  const chatId = connection?.chatId
  const preview = useMemo(
    () => workspaceId === undefined || gatekeeperId === undefined
      ? undefined
      : new ConnectionPreview(() => api.openWorkspace(workspaceId), gatekeeperId, { item, chatId, onEscape: () => escape.current() }),
    [api, workspaceId, gatekeeperId, item, chatId],
  )
  useEffect(() => {
    preview?.start()
    return () => preview?.stop()
  }, [preview])
  const ui = useSyncExternalStore(preview?.subscribe ?? noSubscription, preview?.getSnapshot ?? loading)
  return { preview, ui }
}
