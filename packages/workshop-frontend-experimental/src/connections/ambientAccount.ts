import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi } from '@gadgets/workshop-shared/api'
import { ConnectedAccounts } from './ConnectedAccounts'
import type { ConnectedAccount } from './connectionList'

/**
 * The user's one account on a service that is added as it is (`autoProvisionsAccount`), added
 * first where they have none (`provisionAmbientAccount`, which does nothing where they do). Read
 * on its own, as `useConnections` does not list one the deployment adds for everyone, which has
 * nothing to manage on the Connections page.
 */
export const ambientAccountOf = async (
  api: Pick<RpcStub<AuthenticatedApi>, 'provisionAmbientAccount' | 'subscribeConnectedAccounts'>,
  vendorId: string,
): Promise<ConnectedAccount> => {
  await api.provisionAmbientAccount(vendorId)
  let subscription: ReturnType<typeof api.subscribeConnectedAccounts> | undefined
  const accounts = await new Promise<ConnectedAccount[]>((resolve, reject) => {
    subscription = api.subscribeConnectedAccounts(new ConnectedAccounts(resolve), { vendorIds: [vendorId], includeForcedAutoProvisionedAccounts: true })
    // A connection lost before it is told would otherwise leave it waiting for good.
    subscription.then((lease) => lease.onRpcBroken(reject), reject)
  }).finally(() => subscription?.[Symbol.dispose]())
  const account = accounts.find((each) => each.vendorId === vendorId)
  if (!account) throw new Error('This service isn’t offered here anymore.')
  return account
}
