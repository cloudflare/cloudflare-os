// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { afterEach, expect, it } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { Overseer, WorkpieceId } from '@gadgets/workshop-shared/api'
import { entry, makeOverseer, makeTestRoot } from '../../action-test-harness'
import type { ConnectionPreview } from './connectionPreview'
import { previewOffers } from './connectionPreview'
import { useAutoOpenConnectionPreview } from './useAutoOpenConnectionPreview'

const DOC = 7
const PLAIN = 8
// Cannot be asked the first time.
const BUSY = 9
// Answers only once the test lets it.
const SLOW = 10
// The chat the editor has open.
const CHAT = 4
const onDoc = { gatekeeperId: DOC, resourceTitle: 'Notes', resourceUrl: 'https://docs.example/notes' }
const read = (id: number, over = {}) => entry(id, { type: 'observation', state: 'approved', ...over })

const view = makeTestRoot()
afterEach(() => view.cleanup())

const mount = async () => {
  const server = makeOverseer()
  const described: WorkpieceId[] = []
  let answer = () => {}
  const slow = new Promise<void>(resolve => { answer = resolve })
  const overseer = Object.assign(server.overseer, {
    getGatekeeperById: (id: WorkpieceId) => ({
      describe: async () => {
        described.push(id)
        if (id === BUSY && described.length === 1) throw new Error('The service is busy')
        if (id === SLOW) await slow
        return { hasGadgetUi: [DOC, BUSY, SLOW].includes(id) ? true : undefined }
      },
      getCreationSpec: async () => (
        { type: 'gatekeeper', vendorId: 'example', resourceUrl: 'https://example.com/documents/1' }),
      [Symbol.dispose]: () => {},
    }),
  }) as RpcStub<Overseer>
  const offersPreview = previewOffers(async () => [])
  const opened: ConnectionPreview[] = []
  const discarded: WorkpieceId[] = []
  let dismiss: (preview: Pick<ConnectionPreview, 'gatekeeperId' | 'item'>) => void = () => {}
  const Probe = ({ workspace }: { workspace: string }) => {
    dismiss = useAutoOpenConnectionPreview(
      overseer, workspace, preview => opened.push(preview), offersPreview, id => discarded.push(id), CHAT)
    return null
  }
  const enter = (workspace: string) => view.render(<Probe workspace={workspace} />)
  await enter('a')
  return { server, opened, discarded, described, enter, answer, dismiss: (gatekeeperId: WorkpieceId, item?: string) => dismiss({ gatekeeperId, item }) }
}

it('opens a connection at its first read and at each change queued after', async () => {
  const { server, opened, described } = await mount()

  // A person's read, as a connection's slash command makes, is work as the agent's is.
  await server.emit(read(1, { ...onDoc, from: 'user' }))
  expect(opened).toEqual([{ gatekeeperId: DOC, title: 'Notes' }])

  // A later read starts no work.
  await server.emit(read(2, onDoc))
  expect(opened).toHaveLength(1)

  await server.emit(entry(3, onDoc))
  expect(opened).toHaveLength(2)

  // The same change again, now resolved, is not new work.
  await server.emit(entry(3, { ...onDoc, state: 'approved' }))
  expect(opened).toHaveLength(2)
  expect(described).toEqual([DOC])
})

it('opens for the open chat\'s work and work outside any chat, not another chat\'s', async () => {
  const { server, opened } = await mount()

  // Its preview would draw that chat's changes, which are not the ones waiting here.
  await server.emit(entry(1, { ...onDoc, chatId: CHAT + 1 }))
  expect(opened).toEqual([])

  await server.emit(entry(2, { ...onDoc, chatId: CHAT }))
  await server.emit(entry(3, onDoc))
  expect(opened).toHaveLength(2)
})

it('takes no read by the preview itself for work on its connection', async () => {
  const { server, opened } = await mount()

  // As when somebody opens the preview by hand: the log names the connection as what read.
  await server.emit(read(1, { ...onDoc, from: 'gadget', gadgetId: DOC }))
  expect(opened).toEqual([])

})

it('takes no read by a gadget\'s code or a hook for work, and opens at a change either queues', async () => {
  const { server, opened } = await mount()

  // As a gadget that reads its connections on a schedule does, with nobody asking.
  await server.emit(read(1, { ...onDoc, from: 'gadget', gadgetId: 3 }))
  await server.emit(read(2, { ...onDoc, from: 'hook', gadgetId: 3 }))
  await server.emit(read(3, { ...onDoc, from: 'gadget', gadgetId: 3, chatId: CHAT }))
  expect(opened).toEqual([])

  // The agent's first read is still the first.
  await server.emit(read(4, { ...onDoc, from: 'agent', chatId: CHAT }))
  expect(opened).toHaveLength(1)

  // A change waits on a person, whoever queued it.
  await server.emit(entry(5, { ...onDoc, from: 'gadget', gadgetId: 3 }))
  await server.emit(entry(6, { ...onDoc, from: 'hook', gadgetId: 3 }))
  expect(opened).toHaveLength(3)
})

it('asks a connection that could not be asked again at its next read', async () => {
  const { server, opened } = await mount()

  await server.emit(read(1, { gatekeeperId: BUSY }))
  expect(opened).toEqual([])

  await server.emit(read(2, { gatekeeperId: BUSY }))
  expect(opened).toHaveLength(1)
})

it('leaves a connection with no preview alone', async () => {
  const { server, opened } = await mount()

  await server.emit(entry(1, { gatekeeperId: PLAIN }))
  await server.emit(entry(2))

  expect(opened).toEqual([])
})

it('keeps a dismissed connection closed', async () => {
  const { server, opened, dismiss } = await mount()
  await server.emit(entry(1, onDoc))
  expect(opened).toHaveLength(1)

  dismiss(DOC)
  await server.emit(entry(2, onDoc))

  expect(opened).toHaveLength(1)
})

it('leaves closed a draft that is discarded while it is asked for its preview, and says it is gone', async () => {
  const { server, opened, discarded, answer } = await mount()
  const draft = { gatekeeperId: SLOW, creation: true }

  await server.emit(entry(1, draft))
  // A change discarded leaves the document, and its preview, where they were.
  await server.emit(entry(3, { gatekeeperId: SLOW, state: 'rejected' }))
  expect(discarded).toEqual([])
  await server.emit(entry(1, { ...draft, state: 'rejected' }))
  answer()
  await server.emit(entry(2))

  expect([opened, discarded]).toEqual([[], [SLOW]])
})

it('opens an item of a connection when a change to it is queued, and keeps one that was dismissed closed', async () => {
  const { server, opened, described, dismiss } = await mount()
  const onFile = (id: string) => ({
    gatekeeperId: PLAIN,
    description: { title: 'Edit', description: '', location: { anchor: id, label: `File ${id}` } },
  })

  // A read names no item, and its connection offers no preview of itself.
  await server.emit(read(1, { gatekeeperId: PLAIN }))
  expect(opened).toEqual([])

  await server.emit(entry(2, onFile('a')))
  await server.emit(entry(3, onFile('b')))
  expect(opened).toEqual([
    { gatekeeperId: PLAIN, item: 'a', title: 'File a', connectionTitle: 'Resource 2' },
    { gatekeeperId: PLAIN, item: 'b', title: 'File b', connectionTitle: 'Resource 3' },
  ])

  dismiss(PLAIN, 'a')
  await server.emit(entry(4, onFile('a')))
  await server.emit(entry(5, onFile('b')))
  expect(opened.map(preview => preview.item)).toEqual(['a', 'b', 'b'])
  // The change itself is the offer: only the read asked the connection.
  expect(described).toEqual([PLAIN])
})

it('starts afresh in another workspace, where the same numbers name other things', async () => {
  const { server, opened, enter, dismiss } = await mount()
  await server.emit(entry(1, onDoc))
  dismiss(DOC)

  await enter('b')
  await server.emit(entry(1, onDoc))

  expect(opened).toHaveLength(2)
})
