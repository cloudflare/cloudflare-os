import { describe, expect, it, vi } from 'vitest'
import type { ConnectedAccountsFilter, ConnectedAccountsSubscriber } from '@gadgets/workshop-shared/api'
import { ambientAccountOf } from './ambientAccount'

type Api = Parameters<typeof ambientAccountOf>[0]

const VENDOR = { displayName: 'Linux Container', url: 'https://workers.example', autoProvisionsAccount: true }

// The backend as far as this asks it: what is added, and the accounts it tells of as a subscriber is given them.
const fakeApi = ({ provision = async () => {}, told = [7] }: { provision?: () => Promise<void>; told?: number[] | null } = {}) => {
  const order: string[] = []
  const filters: (ConnectedAccountsFilter | undefined)[] = []
  const disposed = vi.fn<() => void>()
  const broken: { lose?: (error: unknown) => void } = {}
  const api = {
    provisionAmbientAccount: vi.fn<(vendorId: string) => Promise<void>>(async (vendorId) => {
      order.push(`provision ${vendorId}`)
      await provision()
    }),
    subscribeConnectedAccounts: (subscriber: ConnectedAccountsSubscriber, filter?: ConnectedAccountsFilter) => {
      order.push('subscribe')
      filters.push(filter)
      if (told) {
        queueMicrotask(() => {
          for (const id of told) subscriber.add(id, { uniqueName: 'Linux Container', avatar: { url: '' } }, VENDOR, [], true, 'container')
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
  it('adds the account before reading it, and reads one the deployment adds for everyone too', async () => {
    const { api, order, filters, disposed } = fakeApi()
    const account = await ambientAccountOf(api, 'container')
    expect(account.id).toBe(7)
    expect(order).toEqual(['provision container', 'subscribe'])
    expect(filters).toEqual([{ vendorIds: ['container'], includeForcedAutoProvisionedAccounts: true }])
    expect(disposed).toHaveBeenCalledOnce()
  })

  it('reads nothing where it could not be added, and says why', async () => {
    const { api, order } = fakeApi({ provision: async () => { throw new Error('The "container" gatekeeper is disabled on this deployment.') } })
    await expect(ambientAccountOf(api, 'container')).rejects.toThrow('disabled')
    expect(order).toEqual(['provision container'])
  })

  it('says the service is gone where it has no account to tell of', async () => {
    const { api, disposed } = fakeApi({ told: [] })
    await expect(ambientAccountOf(api, 'container')).rejects.toThrow('isn’t offered here anymore')
    expect(disposed).toHaveBeenCalledOnce()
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
