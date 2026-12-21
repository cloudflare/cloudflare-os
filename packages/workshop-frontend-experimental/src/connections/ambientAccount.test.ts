import { describe, expect, it, vi } from 'vitest'
import type { ConnectedAccountsFilter, ConnectedAccountsSubscriber } from '@gadgets/workshop-shared/api'
import { ambientAccountOf } from './ambientAccount'

type Api = Parameters<typeof ambientAccountOf>[0]

const VENDOR = { displayName: 'Linux Container', url: 'https://workers.example', autoProvisionsAccount: true }

// The backend as far as this asks it: the accounts it tells of as a subscriber is given them
// (`told`, never where it is null), and those it tells of once one is added (`added`).
const fakeApi = ({ provision = async () => {}, told = [7], added = told }: { provision?: () => Promise<void>; told?: number[] | null; added?: number[] | null } = {}) => {
  const order: string[] = []
  const filters: (ConnectedAccountsFilter | undefined)[] = []
  const disposed = vi.fn<() => void>()
  const broken: { lose?: (error: unknown) => void } = {}
  let accounts = told
  const api = {
    provisionAmbientAccount: vi.fn<(vendorId: string) => Promise<void>>(async (vendorId) => {
      order.push(`provision ${vendorId}`)
      await provision()
      accounts = added
    }),
    subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber, filter?: ConnectedAccountsFilter) => {
      order.push('subscribe')
      filters.push(filter)
      const listed = accounts
      if (listed) {
        queueMicrotask(() => {
          for (const id of listed) subscriber.add(id, { uniqueName: 'Linux Container', avatar: { url: '' } }, VENDOR, [], true, 'container')
          subscriber.ready()
        })
      }
      const lease = { onRpcBroken: (lose: (error: unknown) => void) => { broken.lose = lose } }
      return Object.assign(Promise.resolve(lease), { [Symbol.dispose]: disposed })
    },
  } as unknown as Api
  return { api, order, filters, disposed, broken }
}

describe('ambientAccountOf', () => {
  it('reads the account there is without adding one, and one the deployment adds for everyone too', async () => {
    const { api, order, filters, disposed } = fakeApi()
    const account = await ambientAccountOf(api, 'container')
    expect(account.id).toBe(7)
    expect(order).toEqual(['subscribe'])
    expect(filters).toEqual([{ vendorIds: ['container'], includeForcedAutoProvisionedAccounts: true }])
    expect(disposed).toHaveBeenCalledOnce()
  })

  it('adds the account where there is none, and reads it again', async () => {
    const { api, order, disposed } = fakeApi({ told: [], added: [7] })
    const account = await ambientAccountOf(api, 'container')
    expect(account.id).toBe(7)
    expect(order).toEqual(['subscribe', 'provision container', 'subscribe'])
    expect(disposed).toHaveBeenCalledTimes(2)
  })

  it('reads nothing more where it could not be added, and says why', async () => {
    const { api, order } = fakeApi({ told: [], provision: async () => { throw new Error('The "container" gatekeeper is disabled on this deployment.') } })
    await expect(ambientAccountOf(api, 'container')).rejects.toThrow('disabled')
    expect(order).toEqual(['subscribe', 'provision container'])
  })

  it('says the service is gone where it has no account to tell of once added', async () => {
    const { api, disposed } = fakeApi({ told: [] })
    await expect(ambientAccountOf(api, 'container')).rejects.toThrow('isn’t offered here anymore')
    expect(disposed).toHaveBeenCalledTimes(2)
  })

  it('gives up, rather than waiting for good, where the connection is lost before it is told', async () => {
    const { api, disposed, broken } = fakeApi({ told: null })
    const read = ambientAccountOf(api, 'container')
    await vi.waitFor(() => expect(broken.lose).toBeDefined())
    broken.lose!(new Error('Connection lost'))
    await expect(read).rejects.toThrow('Connection lost')
    expect(disposed).toHaveBeenCalledOnce()
  })
})
