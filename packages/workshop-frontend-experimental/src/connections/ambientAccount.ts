import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { ConnectedAccounts } from './ConnectedAccounts'
import type { ConnectedAccount } from './connectionList'

type Api = Pick<RpcStub<AuthenticatedApi>, 'provisionAmbientAccount' | 'subscribeConnectedAccounts'>

// The account the user has on the service, where they have one, as the backend tells of it.
const accountOf = async (api: Api, vendorId: string): Promise<ConnectedAccount | undefined> => {
  let subscription: ReturnType<typeof api.subscribeConnectedAccounts> | undefined
  const accounts = await new Promise<ConnectedAccount[]>((resolve, reject) => {
    subscription = api.subscribeConnectedAccounts(new ConnectedAccounts(resolve), { vendorIds: [vendorId], includeForcedAutoProvisionedAccounts: true })
    // A connection lost before it is told would otherwise leave it waiting for good.
    subscription.then((lease) => lease.onRpcBroken(reject), reject)
  }).finally(() => subscription?.[Symbol.dispose]())
  return accounts.find((each) => each.vendorId === vendorId)
}

/**
 * The user's one account on a service that is added as it is (`autoProvisionsAccount`), added
 * where they have none (`provisionAmbientAccount`). Read first, and added only where that finds
 * none: one the deployment adds for everyone is added as it is read, and adding it here as well
 * while that is under way could leave the user with two. Read on its own, as `useConnections`
 * does not list one the deployment adds for everyone, which has nothing to manage on the
 * Connections page.
 */
export const ambientAccountOf = async (api: Api, vendorId: string): Promise<ConnectedAccount> => {
  let account = await accountOf(api, vendorId)
  if (!account) {
    await api.provisionAmbientAccount(vendorId)
    account = await accountOf(api, vendorId)
  }
  if (!account) throw new Error('This service isn’t offered here anymore.')
  return account
}
