import { describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { loadGatekeeperVendors } from './useGatekeeperVendors'

const vendor = (id: string, unavailable?: true) =>
  ({ id, unavailable, description: { displayName: id, url: '', tagline: '', description: '' }, supportedResources: [] }) as GatekeeperVendorInfo

// A session whose listings answer in turn with `answers`.
const session = (...answers: Array<GatekeeperVendorInfo[] | Error>) => {
  const listGatekeeperVendors = vi.fn<() => Promise<GatekeeperVendorInfo[]>>()
  for (const answer of answers) listGatekeeperVendors.mockImplementationOnce(async () => {
    if (answer instanceof Error) throw answer
    return answer
  })
  // Only the one method is called.
  const api = { listGatekeeperVendors } as unknown as RpcStub<AuthenticatedApi>
  return { api, listGatekeeperVendors }
}

describe('loadGatekeeperVendors', () => {
  it('lists the vendors once a session, however often asked', async () => {
    const { api, listGatekeeperVendors } = session([vendor('docs')])
    await Promise.all([loadGatekeeperVendors(api), loadGatekeeperVendors(api)])
    expect(await loadGatekeeperVendors(api)).toEqual([vendor('docs')])
    expect(listGatekeeperVendors).toHaveBeenCalledTimes(1)
  })

  it('lists them again after a listing that failed, or had a vendor it could not load', async () => {
    const { api, listGatekeeperVendors } = session(new Error('down'), [vendor('docs', true)], [vendor('docs')])
    await expect(loadGatekeeperVendors(api)).rejects.toThrow('down')
    expect(await loadGatekeeperVendors(api)).toEqual([vendor('docs', true)])
    expect(await loadGatekeeperVendors(api)).toEqual([vendor('docs')])
    expect(await loadGatekeeperVendors(api)).toEqual([vendor('docs')])
    expect(listGatekeeperVendors).toHaveBeenCalledTimes(3)
  })
})
