// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { GatekeeperVendorInfo, Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { entry, flushFrames, makeOverseer, makeTestRoot } from '../../action-test-harness'
import type { ConnectionPreview, OffersPreview } from './connectionPreview'
import { previewOffers } from './connectionPreview'
import { usePendingConnectionPreviews } from './usePendingConnectionPreviews'

const DOC = 7
const PLAIN = 8

// The vendor names its types of resource; a connection says which of them it is.
const listVendors = async () => [{
  id: 'example',
  supportedResources: [
    { id: 'sheet', icon: { url: 'data:,sheet' } },
    { id: 'doc', icon: { url: 'data:,doc' } },
  ],
}] as unknown as GatekeeperVendorInfo[]

// A connection to a document that exists names it: one yet to be created names none.
const SPEC = { type: 'gatekeeper', vendorId: 'example', resourceTypeId: 'doc', resourceUrl: 'https://example.com/documents/1' }

const view = makeTestRoot()
afterEach(() => view.cleanup())

it('lists each connection with changes waiting that offers a preview, once', async () => {
  const server = makeOverseer()
  const overseer = Object.assign(server.overseer, {
    getGatekeeperById: (id: WorkpieceId) => ({
      describe: async () => ({ hasGadgetUi: id === DOC ? true : undefined }),
      getCreationSpec: async () => SPEC,
      [Symbol.dispose]: () => {},
    }),
  }) as RpcStub<Overseer>
  const offersPreview = previewOffers(listVendors)
  let previews: ConnectionPreview[] = []
  const Probe = () => {
    previews = usePendingConnectionPreviews(overseer, offersPreview, null)
    return null
  }
  await view.render(<Probe />)
  await server.resolveSubscription()

  await server.resolvePendingQuery({
    entries: [
      entry(1, { gatekeeperId: DOC, resourceTitle: 'Notes' }),
      entry(2, { gatekeeperId: DOC, resourceTitle: 'Notes' }),
      entry(3, { gatekeeperId: PLAIN }),
      entry(4),
    ],
  })
  await act(async () => {})

  expect(previews).toEqual([{ gatekeeperId: DOC, title: 'Notes', iconUrl: 'data:,doc' }])
})

it('lists what waits in the open chat, with what no chat made on the same connections', async () => {
  const server = makeOverseer()
  const overseer = Object.assign(server.overseer, {
    getGatekeeperById: () => ({
      describe: async () => ({ hasGadgetUi: true }),
      getCreationSpec: async () => SPEC,
      [Symbol.dispose]: () => {},
    }),
  }) as RpcStub<Overseer>
  const offersPreview = previewOffers(listVendors)
  let previews: ConnectionPreview[] = []
  const Probe = ({ chatId }: { chatId: number | null }) => {
    previews = usePendingConnectionPreviews(overseer, offersPreview, chatId)
    return null
  }
  await view.render(<Probe chatId={1} />)
  await server.resolveSubscription()
  await server.resolvePendingQuery({
    entries: [
      entry(1, { gatekeeperId: DOC, resourceTitle: 'Notes', chatId: 1 }),
      entry(2, { gatekeeperId: PLAIN, resourceTitle: 'Plan', chatId: 2 }),
      entry(3, { gatekeeperId: 9, resourceTitle: 'Log' }),
    ],
  })
  await act(async () => {})
  expect(previews.map(({ title }) => title)).toEqual(['Notes'])

  // Outside any chat, only what no chat's accept covers.
  await view.render(<Probe chatId={null} />)
  await act(async () => {})
  expect(previews.map(({ title }) => title)).toEqual(['Log'])
})

it('lists a file a change names at once, while its folder is still being asked', async () => {
  const server = makeOverseer()
  const overseer = Object.assign(server.overseer, {
    // The folder's own answer never comes.
    getGatekeeperById: () => ({ describe: () => new Promise(() => {}), [Symbol.dispose]: () => {} }),
  }) as RpcStub<Overseer>
  const offersPreview = previewOffers(listVendors)
  let previews: ConnectionPreview[] = []
  const Probe = () => {
    previews = usePendingConnectionPreviews(overseer, offersPreview, null)
    return null
  }
  await view.render(<Probe />)
  await server.resolveSubscription()

  const folder = { gatekeeperId: DOC, resourceTitle: 'Folder', resourceUrl: 'https://example.com/folders/1' }
  await server.resolvePendingQuery({
    entries: [
      entry(1, { ...folder, description: { title: 'Edit', description: '', location: { anchor: 'file', label: 'Notes' } } }),
      entry(2, folder),
    ],
  })

  expect(previews).toEqual([
    { gatekeeperId: DOC, item: 'file', title: 'Notes', connectionTitle: 'Folder', iconUrl: undefined },
  ])
})

it('asks a connection again after a lookup that failed, and no more once it has answered', async () => {
  let asked = 0
  const overseer = {
    getGatekeeperById: () => ({
      describe: async () => {
        if (++asked === 1) throw new Error('The service is busy')
        return { hasGadgetUi: true }
      },
      // A connection whose type cannot be told is drawn without an icon.
      getCreationSpec: async () => { throw new Error('Not a gatekeeper') },
      [Symbol.dispose]: () => {},
    }),
  } as unknown as RpcStub<Overseer>
  const offersPreview = previewOffers(listVendors)

  await expect(offersPreview(overseer, { gatekeeperId: DOC })).rejects.toThrow('The service is busy')
  expect(await offersPreview(overseer, { gatekeeperId: DOC })).toEqual({ iconUrl: undefined })
  await offersPreview(overseer, { gatekeeperId: DOC })
  expect(asked).toBe(2)
})

it('lists a connection that could not be asked once it can be, and nothing another workspace was offered', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const server = makeOverseer()
  let asked = 0
  const overseer = Object.assign(server.overseer, {
    getGatekeeperById: () => ({
      describe: async () => {
        if (++asked === 1) throw new Error('The service is busy')
        return { hasGadgetUi: true }
      },
      getCreationSpec: async () => SPEC,
      [Symbol.dispose]: () => {},
    }),
  }) as RpcStub<Overseer>
  let previews: ConnectionPreview[] = []
  const Probe = ({ offersPreview }: { offersPreview: OffersPreview }) => {
    previews = usePendingConnectionPreviews(overseer, offersPreview, null)
    return null
  }
  const here = previewOffers(listVendors)
  await view.render(<Probe offersPreview={here} />)
  await server.resolveSubscription()
  await server.resolvePendingQuery({ entries: [entry(1, { gatekeeperId: DOC, resourceTitle: 'Notes' })] })
  await act(async () => {})
  expect(previews).toEqual([])

  await act(() => vi.advanceTimersByTimeAsync(2_000))
  expect(previews).toHaveLength(1)

  // In another workspace the same number is another connection, which has not answered yet.
  await view.render(<Probe offersPreview={() => new Promise(() => {})} />)
  expect(previews).toEqual([])
  vi.useRealTimers()
})

it('asks again as soon as at first once every connection has answered', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const server = makeOverseer()
  let asked = 0
  const overseer = Object.assign(server.overseer, {
    getGatekeeperById: () => ({
      // Each connection fails the first time it is asked.
      describe: async () => {
        if (++asked % 2) throw new Error('The service is busy')
        return { hasGadgetUi: true }
      },
      getCreationSpec: async () => SPEC,
      [Symbol.dispose]: () => {},
    }),
  }) as RpcStub<Overseer>
  const offersPreview = previewOffers(listVendors)
  let previews: ConnectionPreview[] = []
  const Probe = () => {
    previews = usePendingConnectionPreviews(overseer, offersPreview, null)
    return null
  }
  await view.render(<Probe />)
  await server.resolveSubscription()
  await server.resolvePendingQuery({ entries: [entry(1, { gatekeeperId: DOC, resourceTitle: 'Notes' })] })
  await act(async () => {})
  await act(() => vi.advanceTimersByTimeAsync(2_000))
  expect(previews).toHaveLength(1)

  await server.emit(entry(2, { gatekeeperId: PLAIN, resourceTitle: 'Plan' }))
  await act(async () => flushFrames())
  expect(previews).toHaveLength(1)
  await act(() => vi.advanceTimersByTimeAsync(2_000))
  expect(previews).toHaveLength(2)
  vi.useRealTimers()
})
