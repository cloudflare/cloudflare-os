// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, useEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type {
  ChatGatekeeperInfo, GatekeeperCreationSpec, GatekeeperVendorInfo, Overseer, WorkpieceId,
} from '@gadgets/workshop-shared/api'
import { entry, flushFrames, makeOverseer, makeTestRoot } from '../../action-test-harness'
import { previewOffers, type ConnectionPreview, type LoggedConnectionWork } from './connectionPreview'
import { useChatConnectionPreviews } from './useChatConnectionPreviews'

const CHAT = 4
const spec = (vendorId: string): GatekeeperCreationSpec =>
  ({ type: 'gatekeeper', vendorId, resourceTypeId: 'type', typeUrlPattern: '' })
const VENDORS = [
  { id: 'docs', supportedResources: [{ id: 'type', title: 'Doc', urlPattern: '', icon: { url: 'data:,doc' } }] },
  { id: 'drive', supportedResources: [{ id: 'type', title: 'Folder', urlPattern: '', icon: { url: 'data:,folder' } }] },
] as unknown as GatekeeperVendorInfo[]

const read = (id: number, gatekeeperId: number, chatId = CHAT) =>
  entry(id, { gatekeeperId, chatId, type: 'observation', state: 'approved' })
// A change waiting in the chat to item `anchor` of connection `gatekeeperId`, named `label`, or to the whole of it.
const edit = (id: number, anchor?: string, gatekeeperId = 8, label?: string) => entry(id, {
  gatekeeperId, chatId: CHAT,
  description: { title: 'Edit', description: '', implementsRevert: false, autoApprovable: false, location: anchor === undefined ? undefined : { anchor, label: label ?? anchor } },
})

const view = makeTestRoot()
afterEach(() => view.cleanup())

const mount = async (listing: ChatGatekeeperInfo[], pending: ConnectionPreview[] = [], {
  describe = async () => ({ hasGadgetUi: true }),
  listVendors = async () => VENDORS,
  describing = [],
  logged = [],
}: {
  describe?: (id: WorkpieceId) => Promise<{ hasGadgetUi: boolean }>
  listVendors?: () => Promise<GatekeeperVendorInfo[]>
  /** Connections already being described as the chat is listed. */
  describing?: WorkpieceId[]
  /** What the chat's log is already known to hold as the chat is opened. */
  logged?: LoggedConnectionWork[]
} = {}) => {
  const server = makeOverseer()
  const described: WorkpieceId[] = []
  const listChatGatekeepers = vi.fn<(chatId: number) => Promise<ChatGatekeeperInfo[]>>(async () => listing)
  const overseer = Object.assign(server.overseer, {
    listChatGatekeepers,
    getGatekeeperById: (id: WorkpieceId) => ({
      describe: () => {
        described.push(id)
        return describe(id)
      },
      getCreationSpec: async () => spec('docs'),
      [Symbol.dispose]: () => {},
    }),
  }) as RpcStub<Overseer>
  const offersPreview = previewOffers(listVendors)
  for (const gatekeeperId of describing) void offersPreview(overseer, { gatekeeperId })
  let result!: ReturnType<typeof useChatConnectionPreviews>
  // The chat tells what its log holds from an effect of its own, which runs before its parent's.
  const Chat = ({ ask }: { ask: (work: readonly LoggedConnectionWork[]) => void }) => {
    useEffect(() => ask(logged), [ask])
    return null
  }
  const Probe = () => {
    result = useChatConnectionPreviews(overseer, CHAT, offersPreview, pending)
    return <Chat ask={result.ask} />
  }
  await view.render(<Probe />)
  await act(async () => {})
  return { server, described, listChatGatekeepers, offersPreview, overseer, get result() { return result } }
}

it('previews each connection with a preview of its own and each item changed, with what is waiting', async () => {
  const mounted = await mount([
    { id: 7, resourceTitle: 'Plan', hasGadgetUi: true, creationSpec: spec('docs') },
    { id: 8, resourceTitle: 'Finance', hasGadgetUi: false, creationSpec: spec('drive'), items: [{ anchor: 'a', label: 'File a' }] },
    // Recorded before its listing could tell, so it is described.
    { id: 9, resourceTitle: 'Old', creationSpec: spec('docs') },
    { id: 10, resourceTitle: 'Inbox', hasGadgetUi: false, creationSpec: spec('docs') },
  ], [
    { gatekeeperId: 8, item: 'a', title: 'File a' },
    // Not listed yet: drawn under its connection's icon all the same.
    { gatekeeperId: 8, item: 'b', title: 'File b', connectionTitle: 'Finance' },
  ])
  await mounted.server.emit(edit(1, 'a'))
  await mounted.server.emit(edit(2, 'b'))
  flushFrames()

  expect(mounted.result.previews).toEqual([
    { preview: { gatekeeperId: 7, title: 'Plan', iconUrl: 'data:,doc' }, hasPending: false },
    {
      preview: { gatekeeperId: 8, item: 'a', title: 'File a', connectionTitle: 'Finance', iconUrl: 'data:,folder' },
      hasPending: true,
    },
    { preview: { gatekeeperId: 9, title: 'Old', iconUrl: 'data:,doc' }, hasPending: false },
    {
      preview: { gatekeeperId: 8, item: 'b', title: 'File b', connectionTitle: 'Finance', iconUrl: 'data:,folder' },
      hasPending: true,
    },
  ])
  expect([...mounted.result.whole.keys()]).toEqual([7, 9])
  expect(mounted.described).toEqual([9])

  // What the listing told is kept: asking again describes none of them.
  await Promise.all([7, 8, 9, 10].map(gatekeeperId => mounted.offersPreview(mounted.overseer, { gatekeeperId })))
  expect(mounted.described).toEqual([9])
})

// A connection known to offer a preview, a folder with a file changed, and one recorded before its
// listing could tell, which must be described.
const PLAN: ChatGatekeeperInfo = { id: 7, resourceTitle: 'Plan', hasGadgetUi: true, creationSpec: spec('docs') }
const FINANCE: ChatGatekeeperInfo = {
  id: 8, resourceTitle: 'Finance', hasGadgetUi: false, creationSpec: spec('drive'), items: [{ anchor: 'a', label: 'File a' }],
}
const OLD: ChatGatekeeperInfo = { id: 9, resourceTitle: 'Old', creationSpec: spec('docs') }
const titles = (previews: { preview: ConnectionPreview }[]) => previews.map(({ preview }) => preview.title)

it('shows what the listing tells while an older connection is still being described, then adds it in place', async () => {
  const describing = Promise.withResolvers<{ hasGadgetUi: boolean }>()
  const mounted = await mount([OLD, PLAN, FINANCE], [], { describe: () => describing.promise })

  expect(mounted.result.previews).toEqual([
    { preview: { gatekeeperId: 7, title: 'Plan', iconUrl: 'data:,doc' }, hasPending: false },
    {
      preview: { gatekeeperId: 8, item: 'a', title: 'File a', connectionTitle: 'Finance', iconUrl: 'data:,folder' },
      hasPending: false,
    },
  ])

  await act(async () => describing.resolve({ hasGadgetUi: true }))
  expect(mounted.result.previews).toEqual([
    { preview: { gatekeeperId: 9, title: 'Old', iconUrl: 'data:,doc' }, hasPending: false },
    { preview: { gatekeeperId: 7, title: 'Plan', iconUrl: 'data:,doc' }, hasPending: false },
    {
      preview: { gatekeeperId: 8, item: 'a', title: 'File a', connectionTitle: 'Finance', iconUrl: 'data:,folder' },
      hasPending: false,
    },
  ])
})

it('marks what has changes waiting while another connection with changes waiting is still being described', async () => {
  // Its changes' previews wait on every connection with changes waiting (usePendingConnectionPreviews).
  const mounted = await mount([OLD, PLAN], [], { describe: () => new Promise(() => {}) })
  await mounted.server.emit(edit(1, undefined, PLAN.id))
  await mounted.server.emit(edit(2, undefined, OLD.id))
  flushFrames()

  expect(mounted.result.previews).toEqual([
    { preview: { gatekeeperId: 7, title: 'Plan', iconUrl: 'data:,doc' }, hasPending: true },
  ])

  // Its change decided, nothing of it waits.
  await mounted.server.emit({ ...edit(1, undefined, PLAN.id), state: 'approved' })
  flushFrames()
  expect(mounted.result.previews).toEqual([
    { preview: { gatekeeperId: 7, title: 'Plan', iconUrl: 'data:,doc' }, hasPending: false },
  ])
})

it('shows the rest when an older connection cannot be described', async () => {
  const mounted = await mount([OLD, PLAN, FINANCE], [], {
    describe: async () => { throw new Error('The provider is down') },
  })

  expect(titles(mounted.result.previews)).toEqual(['Plan', 'File a'])
})

it('asks again of an older connection that could not be described, at its next work', async () => {
  let describes = 0
  const mounted = await mount([OLD, PLAN], [], {
    describe: async () => {
      if (++describes === 1) throw new Error('The provider is down')
      return { hasGadgetUi: true }
    },
  })
  expect(titles(mounted.result.previews)).toEqual(['Plan'])

  await act(async () => mounted.result.ask([{ gatekeeperId: OLD.id }]))

  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(2)
  expect(titles(mounted.result.previews)).toEqual(['Old', 'Plan'])
})

it("draws the icon of a connection found to offer a preview after its listing's flag was read", async () => {
  // Listed with the flag stored before a describing already under way answered.
  const stored = { id: 11, resourceTitle: 'Notes', hasGadgetUi: false, creationSpec: spec('docs') }
  const mounted = await mount([stored], [], { describing: [11] })

  expect(mounted.result.previews).toEqual([
    { preview: { gatekeeperId: 11, title: 'Notes', iconUrl: 'data:,doc' }, hasPending: false },
  ])
})

it('shows every preview before the vendors are listed, each icon following', async () => {
  const vendors = Promise.withResolvers<GatekeeperVendorInfo[]>()
  const mounted = await mount([OLD, PLAN, FINANCE], [], { listVendors: () => vendors.promise })

  // Described as offering one, the older connection waits on nothing more.
  expect(mounted.result.previews.map(({ preview }) => [preview.title, preview.iconUrl]))
    .toEqual([['Old', undefined], ['Plan', undefined], ['File a', undefined]])

  await act(async () => vendors.resolve(VENDORS))
  expect(mounted.result.previews.map(({ preview }) => preview.iconUrl))
    .toEqual(['data:,doc', 'data:,doc', 'data:,folder'])
})

const item = (label: string): LoggedConnectionWork => ({ gatekeeperId: 8, item: { anchor: 'a', label } })

it('lists the chat again only when its log holds a connection or item not listed', async () => {
  const mounted = await mount([PLAN])
  const ask = (work: LoggedConnectionWork[]) => act(async () => mounted.result.ask(work))
  expect(mounted.listChatGatekeepers).toHaveBeenCalledExactlyOnceWith(CHAT)

  await ask([{ gatekeeperId: 7 }])
  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(1)

  // One the listing leaves out is answered for all the same.
  await ask([{ gatekeeperId: 7 }, { gatekeeperId: 8 }])
  await ask([{ gatekeeperId: 7 }, { gatekeeperId: 8 }])
  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(2)

  await ask([{ gatekeeperId: 7 }, { gatekeeperId: 8 }, item('File a')])
  await ask([{ gatekeeperId: 7 }, { gatekeeperId: 8 }, item('File a')])
  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(3)
})

it('lists the chat once as it is opened, with its log already known', async () => {
  const mounted = await mount([PLAN], [], { logged: [{ gatekeeperId: 7 }, { gatekeeperId: 8 }] })

  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(1)
  expect(titles(mounted.result.previews)).toEqual(['Plan'])
})

it('lists the chat again when its log names a listed item anew, as a file renamed, and shows the new name', async () => {
  const mounted = await mount([FINANCE])
  await act(async () => mounted.result.ask([item('File a')]))
  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(1)

  mounted.listChatGatekeepers.mockResolvedValue([{ ...FINANCE, items: [{ anchor: 'a', label: 'File a (final)' }] }])
  await act(async () => mounted.result.ask([item('File a (final)')]))
  await act(async () => mounted.result.ask([item('File a (final)')]))
  flushFrames()

  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(2)
  expect(titles(mounted.result.previews)).toEqual(['File a (final)'])

  // Named back again.
  mounted.listChatGatekeepers.mockResolvedValue([FINANCE])
  await act(async () => mounted.result.ask([item('File a')]))
  flushFrames()

  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(3)
  expect(titles(mounted.result.previews)).toEqual(['File a'])
})

it('lists what an action worked on once the chat logs it, not as it is announced, when the listing may not hold it', async () => {
  const mounted = await mount([])
  await mounted.server.emit(read(1, 7))
  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(1)

  mounted.listChatGatekeepers.mockResolvedValue([PLAN])
  await act(async () => mounted.result.ask([{ gatekeeperId: 7 }]))
  flushFrames()

  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(2)
  expect(titles(mounted.result.previews)).toEqual(['Plan'])
})

it('lists again for what is asked for anew, where the listing it was asked of failed', async () => {
  const mounted = await mount([])
  mounted.listChatGatekeepers.mockRejectedValueOnce(new Error('The workspace is busy'))
  await act(async () => mounted.result.ask([{ gatekeeperId: 7 }]))
  await act(async () => mounted.result.ask([{ gatekeeperId: 7 }]))

  // The first listing, the one that failed, and the one asked anew.
  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(3)
})

it('lists the chat again when asked to, as when a connection is deleted', async () => {
  const mounted = await mount([])

  await act(async () => mounted.result.refresh())

  expect(mounted.listChatGatekeepers).toHaveBeenCalledTimes(2)
})
