import { useEffect, useMemo, useSyncExternalStore } from 'react'
import { useHandler } from '@/hooks/useHandler'
import { useApi } from '@/rpc/ApiContext'
import type { AsideConnection } from './asideItems'
import { ConnectionPreview, type ConnectionUi } from './ConnectionPreview'

const LOADING: ConnectionUi = { status: 'loading' }
const noSubscription = () => () => {}
const loading = () => LOADING

/**
 * The preview of a connection, live, while it is the one shown; nothing for anything else. A new
 * API, from a new connection to the backend, starts it again. Escape pressed in its page, and where
 * the pointer is over it, are told to whichever handlers it was last given.
 */
export const useConnectionPreview = (connection: AsideConnection | undefined, { onEscape, onPointerAt }: { onEscape: () => void; onPointerAt: (y: number) => void }) => {
  const { api } = useApi()
  const escape = useHandler(onEscape)
  const pointerAt = useHandler(onPointerAt)
  const workspaceId = connection?.workspaceId
  const gatekeeperId = connection?.gatekeeperId
  const item = connection?.item
  const chatId = connection?.chatId
  const preview = useMemo(
    () => workspaceId === undefined || gatekeeperId === undefined
      ? undefined
      : new ConnectionPreview(() => api.openWorkspace(workspaceId), gatekeeperId, { item, chatId, onEscape: escape, onPointerAt: pointerAt }),
    [api, workspaceId, gatekeeperId, item, chatId, escape, pointerAt],
  )
  useEffect(() => {
    preview?.start()
    return () => preview?.stop()
  }, [preview])
  const ui = useSyncExternalStore(preview?.subscribe ?? noSubscription, preview?.getSnapshot ?? loading)
  return { preview, ui }
}
