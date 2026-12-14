import { expect, it } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AuthenticatedApi, ChatGatekeeperInfo, GatekeeperVendorInfo, Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { loadGatekeeperVendors } from '../../useGatekeeperVendors'
import {
  itemFocusOf, previewAt, previewKey, previewOffers, type ConnectionPreview, type PreviewOffer,
} from './connectionPreview'

const DOC: ConnectionPreview = { gatekeeperId: 7, title: 'Plan', iconUrl: 'data:,doc' }
const FILE: ConnectionPreview = {
  gatekeeperId: 8, item: 'files:folder/file', title: 'Budget', connectionTitle: 'Finance',
}
const focus = (gadgetId: number, anchor?: string) => ({
  gadgetId, gadgetTitle: 'Finance', ...anchor !== undefined && { spot: { anchor, label: 'Costs' } },
})
// What the connection offers of itself: a preview of its own, none, or no answer. A connection
// that reaches many files may offer none (its describe() reports no `hasGadgetUi`): each file's
// preview is one of its actions' `location`.
const offers = (offer?: PreviewOffer) => async () => offer
const gone = async () => { throw new Error('gone') }

it('opens the preview with changes waiting that a focus was on', async () => {
  const pending = [DOC, FILE, { ...FILE, item: 'files:other' }]
  expect(await previewAt(focus(7), pending, gone)).toBe(DOC)
  expect(await previewAt(focus(7, '?part=2#costs'), pending, gone)).toBe(DOC)
  expect(await previewAt(focus(8, 'files:folder/file'), pending, gone)).toBe(FILE)
  expect(await previewAt(focus(8, 'files:folder/file ?part=2'), pending, gone)).toBe(FILE)
})

it('tells a preview with none from what its connection offers', async () => {
  // A connection with a preview of its own is drawn whole, wherever the spot is.
  expect(await previewAt(focus(7, '?part=2'), [], offers({ iconUrl: DOC.iconUrl }))).toEqual(
    { gatekeeperId: 7, title: 'Finance', iconUrl: DOC.iconUrl })
  // One with none draws the item its anchor starts with, under the only title the message kept.
  expect(await previewAt(focus(8, 'files:folder/file ?part=2'), [{ ...FILE, item: 'files:other' }], offers()))
    .toEqual({ gatekeeperId: 8, item: 'files:folder/file', title: 'Finance' })
  expect(await previewAt(focus(8), [FILE], offers())).toBeUndefined()
  await expect(previewAt(focus(8, 'files:folder/file'), [], gone)).rejects.toThrow('gone')
})

it('opens one file of a connection after another, each as a preview of its own', async () => {
  const [y, z] = await Promise.all(['files:folder/y', 'files:folder/z ?part=2'].map(anchor =>
    previewAt(focus(8, anchor), [], offers())))
  expect([y, z]).toEqual([
    { gatekeeperId: 8, item: 'files:folder/y', title: 'Finance' }, { gatekeeperId: 8, item: 'files:folder/z', title: 'Finance' },
  ])
  // Each is keyed apart, so the frame of the first is not the one sent to the second's spot.
  expect(previewKey(y!)).not.toBe(previewKey(z!))
  // Nor is the first, still open, taken for the second.
  expect(await previewAt(focus(8, 'files:folder/z ?part=2'), [y!], offers())).toEqual(z)
})

it('names the item a preview shows as its frame would, with nothing that reorders its text, cut whole', () => {
  expect(itemFocusOf({ gatekeeperId: 8, title: 'Finance' })).toBeUndefined()
  expect(itemFocusOf({ gatekeeperId: 8, item: 'files:a', title: 'invoice\u202Efdp.exe\u0007\tQ3\nfinal' }))
    .toStrictEqual({ anchor: 'files:a', label: 'invoicefdp.exe Q3 final' })
  // An emoji across the cut is left out whole, not half of it.
  const label = itemFocusOf({ gatekeeperId: 8, item: 'files:a', title: `${'a'.repeat(118)}😀b` })!.label
  expect([label.length, label.endsWith(`${'a'.repeat(118)}…`)]).toStrictEqual([119, true])
})

it('offers nothing of a connection once it is deleted, cached, being described, or of an item', async () => {
  const describing = Promise.withResolvers<{ hasGadgetUi: boolean }>()
  const overseer = {
    getGatekeeperById: (id: WorkpieceId) => ({
      describe: () => id === 8 ? describing.promise : Promise.resolve({ hasGadgetUi: true }),
      getCreationSpec: async () => ({ type: 'ambient' }),
      [Symbol.dispose]: () => {},
    }),
  } as unknown as RpcStub<Overseer>
  const offersPreview = previewOffers(async () => [])
  expect(await offersPreview(overseer, { gatekeeperId: 7 })).toEqual({ iconUrl: undefined })
  const inFlight = offersPreview(overseer, { gatekeeperId: 8 })

  offersPreview.deleted(7)
  offersPreview.deleted(8)
  describing.resolve({ hasGadgetUi: true })
  await expect(inFlight).rejects.toThrow('deleted')
  await expect(offersPreview(overseer, { gatekeeperId: 7 })).rejects.toThrow('deleted')
  await expect(offersPreview(overseer, { gatekeeperId: 8, item: 'files:a' })).rejects.toThrow('deleted')
  // Another connection of the workspace is still offered.
  expect(await offersPreview(overseer, { gatekeeperId: 9 })).toEqual({ iconUrl: undefined })
})

it('says neither that a connection deleted while it is described offers no preview nor that it does', async () => {
  const describing = Promise.withResolvers<{ hasGadgetUi: boolean }>()
  const overseer = {
    getGatekeeperById: () => ({
      describe: () => describing.promise, getCreationSpec: async () => ({ type: 'ambient' }), [Symbol.dispose]: () => {},
    }),
  } as unknown as RpcStub<Overseer>
  const offersPreview = previewOffers(async () => [])
  const legacy = { id: 7, creationSpec: { type: 'ambient' } } as ChatGatekeeperInfo
  // An answer of none would let a sent message's chip open the item it saved, of a connection gone.
  const offered = offersPreview(overseer, { gatekeeperId: 7 })
  const listed = offersPreview.listed(overseer, legacy)

  offersPreview.deleted(7)
  describing.resolve({ hasGadgetUi: false })

  await expect(offered).rejects.toThrow('deleted')
  await expect(listed).rejects.toThrow('deleted')
})

it('keeps what a listing says of a connection when a describing already under way fails', async () => {
  const describing = Promise.withResolvers<{ hasGadgetUi: boolean }>()
  let describes = 0
  const overseer = {
    getGatekeeperById: () => ({
      describe: () => {
        describes++
        return describing.promise
      },
      getCreationSpec: async () => ({ type: 'ambient' }), [Symbol.dispose]: () => {},
    }),
  } as unknown as RpcStub<Overseer>
  const offersPreview = previewOffers(async () => [])
  // Its changes waiting asked first, before the listing came.
  const offered = offersPreview(overseer, { gatekeeperId: 7 })
  const listed = offersPreview.listed(overseer, { id: 7, creationSpec: { type: 'ambient' }, hasGadgetUi: true } as ChatGatekeeperInfo)

  describing.reject(new Error('provider down'))

  await expect(offered).rejects.toThrow('provider down')
  expect(await listed).toBe(true)
  // Asked again, as a sent message's chip asks, it answers as listed without asking the provider.
  expect(await offersPreview(overseer, { gatekeeperId: 7 })).toEqual({ iconUrl: undefined })
  expect(describes).toBe(1)
})

it('takes a later listing over what an earlier one said of a connection', async () => {
  const overseer = {
    getGatekeeperById: () => { throw new Error('not described') },
  } as unknown as RpcStub<Overseer>
  const offersPreview = previewOffers(async () => [])
  const info = { id: 7, creationSpec: { type: 'ambient' } } as ChatGatekeeperInfo
  expect(await offersPreview.listed(overseer, { ...info, hasGadgetUi: false })).toBe(false)
  expect(await offersPreview(overseer, { gatekeeperId: 7 })).toBeUndefined()
  // Its gatekeeper has drawn a preview since, as its describing recorded.
  expect(await offersPreview.listed(overseer, { ...info, hasGadgetUi: true })).toBe(true)
  expect(await offersPreview(overseer, { gatekeeperId: 7 })).toEqual({ iconUrl: undefined })
})

it('draws a type’s icon once its vendor, which could not be loaded when first listed, can be', async () => {
  const docs = { id: 'docs', supportedResources: [{ id: 'doc', title: 'Doc', urlPattern: '', icon: { url: 'data:,doc' } }] }
  const answers = [[{ id: 'docs', unavailable: true, supportedResources: [] }], [docs]] as unknown as GatekeeperVendorInfo[][]
  const api = { listGatekeeperVendors: async () => answers.shift() } as unknown as RpcStub<AuthenticatedApi>
  const offersPreview = previewOffers(() => loadGatekeeperVendors(api))
  const spec = { type: 'gatekeeper', vendorId: 'docs', resourceTypeId: 'doc', typeUrlPattern: '' } as const
  expect(await offersPreview.iconOf(spec)).toBeUndefined()
  expect(await offersPreview.iconOf(spec)).toBe('data:,doc')
})
