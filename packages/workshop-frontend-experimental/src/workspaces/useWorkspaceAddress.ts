import { useEffect, useSyncExternalStore } from 'react'
import { useLocation, useRouter } from '@tanstack/react-router'
import { showWorkspaceUrlId } from './workspaceAddress'
import { subscribeToWorkspaceUrlIds, workspaceAddressOf } from './workspaceUrlIds'

/**
 * Keeps the address of the open workspace's pages (`workspaceId`, as their routes read it, which
 * is always its id) naming it by its url id, from as soon as this browser knows that: as the
 * workspace says it to whoever builds in it (`useLiveWorkspace`), or straight away where it was
 * learned on an earlier visit and the address was come to by its id. Nothing, for no workspace.
 */
export const useWorkspaceAddress = (workspaceId: string | undefined) => {
  const router = useRouter()
  const address = useSyncExternalStore(subscribeToWorkspaceUrlIds, () => (workspaceId === undefined ? undefined : workspaceAddressOf(workspaceId)))
  const pathname = useLocation({ select: (location) => location.pathname })
  useEffect(() => {
    // Looked at again whenever either changes: once its url id is learned, and on each of its pages.
    if (workspaceId !== undefined && address !== workspaceId) void showWorkspaceUrlId(router, workspaceId)
  }, [router, workspaceId, address, pathname])
}
