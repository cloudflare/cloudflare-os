import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ActionLogEntry, ActionsSubscriber, UiBundle } from '@gadgets/workshop-shared/api'
import { pipelined } from '@/chat/mock/pipelined'
import { ConnectionPreview, type PreviewGatekeeper, type PreviewOverseer } from './ConnectionPreview'
import type { GadgetFrameRoot } from './gadgetSandbox'

// The root each page's session was given, in place of a real session over the port.
const roots: GadgetFrameRoot[] = []
vi.mock('capnweb', async (actual) => ({
  ...(await actual<typeof import('capnweb')>()),
  newMessagePortRpcSession: (_port: MessagePort, root: GadgetFrameRoot) => {
    roots.push(root)
    return { [Symbol.dispose]: () => {} }
  },
}))

// What the preview listens to: the page's messages arrive on the window.
let received: ((event: Partial<MessageEvent>) => void) | undefined
beforeEach(() => {
  vi.stubGlobal('window', {
    addEventListener: (_: string, listener: typeof received) => (received = listener),
    removeEventListener: () => (received = undefined),
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
  received = undefined
  roots.length = 0
})

const action = (gatekeeperId: number, state: ActionLogEntry['state'], anchor?: string) => ({
  id: 1, type: 'action', gatekeeperId, state, from: 'agent', resourceTitle: 'Doc', createdAt: new Date(0),
  description: { title: 'Edit', description: '', implementsRevert: false, location: anchor === undefined ? undefined : { anchor, label: anchor } },
}) as unknown as ActionLogEntry

const setUp = ({ bundle = Promise.resolve<UiBundle | null>({ modules: [{ path: 'client.js', code: 'export default { main() {} }' }] }), item }: { bundle?: Promise<UiBundle | null>; item?: string } = {}) => {
  const disposed: string[] = []
  let actions: ActionsSubscriber | undefined
  const gatekeeper: PreviewGatekeeper = {
    getUiBundle: vi.fn<PreviewGatekeeper['getUiBundle']>(() => bundle),
    connectToGadget: vi.fn<PreviewGatekeeper['connectToGadget']>(() => pipelined(Promise.resolve({ [Symbol.dispose]: () => disposed.push('session'), onRpcBroken: () => {} }))),
    [Symbol.dispose]: () => disposed.push('gatekeeper'),
  }
  const overseer: PreviewOverseer = {
    getGatekeeperById: vi.fn<PreviewOverseer['getGatekeeperById']>(() => gatekeeper),
    subscribeToActions: vi.fn<PreviewOverseer['subscribeToActions']>(async (subscriber) => {
      actions = subscriber as unknown as ActionsSubscriber
      return { [Symbol.dispose]: () => disposed.push('actions') }
    }),
    [Symbol.dispose]: () => disposed.push('overseer'),
  }
  const frame = { postMessage: vi.fn<Window['postMessage']>() }
  const preview = new ConnectionPreview(() => overseer, 61, { item, chatId: 3 })
  preview.showIn(() => frame as unknown as Window)
  const handshake = () => received?.({ source: frame as unknown as Window, origin: 'null', data: 'handshake', ports: [{ close: vi.fn<() => void>() } as unknown as MessagePort] })
  return { preview, gatekeeper, overseer, frame, disposed, handshake, actions: () => actions! }
}

describe('ConnectionPreview', () => {
  it('draws the connection with the code its gatekeeper supplies, connected on the chat’s branch where it is given one', async () => {
    const { preview, gatekeeper, handshake } = setUp()
    preview.start()
    await vi.waitFor(() => expect(preview.getSnapshot()).toMatchObject({ status: 'ready' }))
    handshake()
    expect(gatekeeper.connectToGadget).toHaveBeenCalledExactlyOnceWith(3)
    expect(roots).toHaveLength(1)
  })

  it('sends the page to the one item it draws, once it asks how', async () => {
    const { preview, handshake } = setUp({ item: 'doc-1' })
    preview.start()
    await vi.waitFor(() => expect(preview.getSnapshot()).toMatchObject({ status: 'ready' }))
    handshake()
    const navigate = vi.fn<(anchor: string) => Promise<boolean>>(async () => true)
    await roots[0].host.onNavigate(navigate)
    expect(navigate).toHaveBeenCalledExactlyOnceWith('doc-1')
  })

  it('says why it could not be drawn, and draws it again when asked', async () => {
    const { preview, gatekeeper } = setUp({ bundle: Promise.reject(new Error('Its service is down.')) })
    preview.start()
    await vi.waitFor(() => expect(preview.getSnapshot()).toEqual({ status: 'failed', message: 'Its service is down.' }))
    vi.mocked(gatekeeper.getUiBundle).mockResolvedValueOnce({ modules: [] })
    preview.reload()
    await vi.waitFor(() => expect(preview.getSnapshot()).toMatchObject({ status: 'ready' }))
  })

  it('tells the page to read again, once, after a burst of changes to what it draws, and not for anything else', async () => {
    const { preview, overseer, frame, actions } = setUp({ item: 'doc-1' })
    preview.start()
    await vi.waitFor(() => expect(overseer.subscribeToActions).toHaveBeenCalled())
    vi.useFakeTimers()
    actions().entry(action(61, 'pending', 'doc-1'))
    actions().entry(action(61, 'approved', 'doc-1'))
    // Another item, another connection, and a read, which is logged too.
    actions().entry(action(61, 'pending', 'doc-2'))
    actions().entry(action(62, 'approved', 'doc-1'))
    actions().entry({ ...action(61, 'approved', 'doc-1'), type: 'observation' } as unknown as ActionLogEntry)
    vi.advanceTimersByTime(300)
    expect(frame.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'refresh' }, '*')
    // Carried out on the connection as a whole, a change may move the item out of reach.
    actions().entry(action(61, 'approved'))
    vi.advanceTimersByTime(300)
    expect(frame.postMessage).toHaveBeenCalledTimes(2)
  })

  it('tells the page it lays nothing over its foot, when the page asks', () => {
    const { preview, frame } = setUp()
    preview.start()
    received?.({ source: frame as unknown as Window, origin: 'null', data: { type: 'foot' } })
    expect(frame.postMessage).toHaveBeenCalledExactlyOnceWith({ type: 'foot', covers: 0 }, '*')
    // Only the page's own asking is answered.
    received?.({ source: {} as Window, origin: 'null', data: { type: 'foot' } })
    expect(frame.postMessage).toHaveBeenCalledOnce()
  })

  it('lets everything go when it stops', async () => {
    const { preview, disposed, handshake } = setUp()
    preview.start()
    await vi.waitFor(() => expect(preview.getSnapshot()).toMatchObject({ status: 'ready' }))
    handshake()
    preview.stop()
    await vi.waitFor(() => expect(disposed.toSorted()).toEqual(['actions', 'gatekeeper', 'overseer', 'session']))
  })
})
