import { useEffect, useState } from 'react'
import { useApi } from '@/rpc/ApiContext'
import { sharedConnection } from '@/rpc/sharedConnection'
import { useIsAdmin } from '@/settings/admin/useIsAdmin'
import { useWorkspaces } from '@/workspaces/WorkspacesContext'
import { mayOfferAdminConnection } from './adminConnection'

/**
 * Whether the deployment's admin connection is offered for a workspace, as the old app's picker
 * offered it: only to a deployment admin, in a workspace of their own (`mayOfferAdminConnection`),
 * and only while the deployment has it turned on (`ServerConfig.adminConnectionEnabled`). That is
 * read again each time it is `wanted` by someone it could be offered to, as an admin may have
 * turned it off since the page loaded; until it is read, and for anyone else, it is not offered.
 * The server checks all of it again when one is added.
 */
export const useOffersAdminConnection = ({ workspaceId, ownWorkspaceId, orNew = false, wanted = true }: { workspaceId?: string; ownWorkspaceId?: string; orNew?: boolean; wanted?: boolean }): boolean => {
  const { api, reconnecting } = useApi()
  const admin = useIsAdmin()
  const workspaces = useWorkspaces()
  const asks = wanted && mayOfferAdminConnection({ admin, workspaces: workspaces.status === 'ready' ? workspaces.workspaces : undefined, workspaceId, ownWorkspaceId, orNew })
  const [enabled, setEnabled] = useState(false)

  useEffect(() => {
    // Over a lost connection it could only fail; the new connection's `api` has it read again.
    if (!asks || reconnecting) return
    // Only here, for an admin: the gallery and the scripted chats have no backend to ask.
    const { publicApi } = sharedConnection().getSnapshot()
    if (!publicApi) return
    let current = true
    publicApi.getServerConfig().then(
      ({ adminConnectionEnabled }) => {
        if (current) setEnabled(adminConnectionEnabled === true)
      },
      // Not knowing is not offering it.
      () => {
        if (current) setEnabled(false)
      },
    )
    return () => {
      current = false
    }
  }, [asks, reconnecting, api])

  return asks && enabled
}
