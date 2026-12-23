import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACCESS_CONFIRMATION_ERROR_CODES, createAccessConfirmationError, createOpenWorkspaceError, OPEN_WORKSPACE_ERROR_CODES, type AiChatAuthorInfo, type AiChatMetadata, type ConsoleLogEvent, type AiChatSubscriber, type PresenceSubscriber, type UiBundle, type WorkpieceSummary, type WorkpiecesSubscriber } from '@gadgets/workshop-shared/api'
import { GadgetConnection, type GadgetHandle, type GadgetOverseer, type GadgetUi } from './GadgetConnection'
import { pipelined } from '@/chat/mock/pipelined'

// The root each page's session was given, in place of a real session over the port, and what the
// session tells of each error it sends the page.
const roots: object[] = []
const sends: Array<(error: Error) => void> = []
vi.mock('capnweb', async (actual) => ({
  ...(await actual<typeof import('capnweb')>()),
  newMessagePortRpcSession: (_port: MessagePort, root: object, options?: { onSendError?: (error: Error) => void }) => {
    roots.push(root)
    sends.push(options?.onSendError ?? (() => {}))
    return { [Symbol.dispose]: () => {} }
  },
}))

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const person = (id: string): AiChatAuthorInfo => ({ type: 'user', id, name: id.toUpperCase() })
const chat = (generation: number): AiChatMetadata => ({ id: 3, title: 'Chat', started: new Date(0), lastActive: new Date(0), mode: 'review', codeBase: { pins: [], generation, revision: 0 } })
const head = (commitId: string, title = 'Review'): WorkpieceSummary => ({ id: 41, type: 'gadget', title, commitId } as WorkpieceSummary)

// What the connection listens to: the page's messages arrive on the window.
let received: ((event: Partial<MessageEvent>) => void) | undefined
beforeEach(() => {
  vi.stubGlobal('window', {
    addEventListener: (_: string, listener: typeof received) => (received = listener),
    removeEventListener: () => (received = undefined),
  })
})
afterEach(() => {
  vi.unstubAllGlobals()
  received = undefined
  roots.length = 0
  sends.length = 0
})

const setUp = ({ bundle = Promise.resolve<UiBundle | null>({ jsCode: 'render()' }), waitsOnViewer, viewOnly, branched = [] }: { bundle?: Promise<UiBundle | null>; waitsOnViewer?: () => boolean; viewOnly?: boolean; branched?: number[] } = {}) => {
  const disposed: string[] = []
  const servers: { [Symbol.dispose]: () => void }[] = []
  // The server sides a restart has cut off, by name: a call on one fails as the kernel fails it.
  const cutOff = new Set<string>()
  const lease = (name: string) => ({ [Symbol.dispose]: () => disposed.push(name) })
  // Whoever is told when a stub breaks, by the stub's name.
  const onBroken = new Map<string, Array<(error: unknown) => void>>()
  const breakable = (name: string) => ({
    ...lease(name),
    onRpcBroken: (callback: (error: unknown) => void) => void onBroken.set(name, [...(onBroken.get(name) ?? []), callback]),
  })
  let presence: PresenceSubscriber | undefined
  let chats: AiChatSubscriber | undefined
  let workpieces: WorkpiecesSubscriber | undefined
  const gadget: GadgetHandle = {
    getUiBundle: vi.fn<GadgetHandle['getUiBundle']>(() => bundle),
    connectToGadget: vi.fn<GadgetHandle['connectToGadget']>(() => {
      const name = `server ${servers.length}`
      const server = breakable(name)
      servers.push(server)
      // A method of the gadget's, as its page calls it before the server side is reached. Its
      // result says when it fails, as Cap'n Web's does.
      const call = () => {
        const result = cutOff.has(name) ? Promise.reject(Object.assign(new Error('Gadget restarted to test proposed changes.'), { gadgetRestart: true })) : Promise.resolve(name)
        return Object.assign(result, { onRpcBroken: (callback: (error: unknown) => void) => void result.catch(callback) })
      }
      return Object.assign(pipelined(Promise.resolve(server)), { name: call })
    }),
    ...breakable('gadget'),
  }
  const overseer: GadgetOverseer = {
    getGadget: vi.fn<GadgetOverseer['getGadget']>(() => gadget),
    getGadgetSnapshot: vi.fn<GadgetOverseer['getGadgetSnapshot']>(() => ({ ...gadget, getRefreshedAt: async () => new Date(5), refresh: async () => new Date(9) })),
    isViewOnly: vi.fn<GadgetOverseer['isViewOnly']>(async () => viewOnly === true),
    // The chats named in `branched` have the gadget on their branch.
    getChatMetadata: vi.fn<GadgetOverseer['getChatMetadata']>(async (id) => ({ ...chat(0), id, branchGadgets: branched.includes(id) ? [41] : undefined })),
    subscribeToPresence: async (subscriber) => {
      presence = subscriber as unknown as PresenceSubscriber
      return lease('presence')
    },
    subscribeToChat: async (subscriber) => {
      chats = subscriber as unknown as AiChatSubscriber
      return lease('chat')
    },
    subscribeToWorkpieces: async (subscriber) => {
      workpieces = subscriber as unknown as WorkpiecesSubscriber
      return lease('workpieces')
    },
    ...breakable('overseer'),
  }
  const onEscape = vi.fn<() => void>()
  const onConsoleLog = vi.fn<(log: ConsoleLogEvent, chatId: number | undefined) => void>()
  const onPointerAt = vi.fn<(y: number) => void>()
  // Asked whether it is view only only where the test says what it is.
  const mayBeViewOnly = viewOnly === undefined ? undefined : () => true
  const connection = new GadgetConnection(() => overseer, 41, { chatId: 3, viewerId: 'me', onEscape, onConsoleLog, onPointerAt, waitsOnViewer, mayBeViewOnly })
  const frame = {} as Window
  connection.showIn(() => frame)
  /** The stub named `name` can no longer reach what it did, as when the workspace restarted. */
  const breaks = (name: string) => onBroken.get(name)?.forEach((callback) => callback(new Error('Durable Object reset')))
  return { connection, overseer, gadget, frame, disposed, cutOff, onEscape, onConsoleLog, onPointerAt, links: () => roots, breaks, presence: () => presence!, chats: () => chats!, workpieces: () => workpieces! }
}

const handshake = (source: unknown, origin = 'null') => {
  const { port1 } = new MessageChannel()
  received!({ source: source as Window, origin, data: 'handshake', ports: [port1] })
  return port1
}

// How a page registers to be sent to a spot, as its host is handed it: a stub, which is the host's only for the call.
const registration = (navigate: (anchor: string) => unknown) => {
  const make = (): unknown => Object.assign((anchor: string) => navigate(anchor), { dup: make, [Symbol.dispose]: () => {} })
  return make()
}

describe('GadgetConnection', () => {
  it('loads the gadget’s UI, with the changes of the chat it was opened from, into a page', async () => {
    const { connection, overseer, gadget } = setUp()
    connection.start()
    expect(connection.getSnapshot().ui).toEqual({ status: 'loading' })
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    expect(overseer.getGadget).toHaveBeenCalledWith(41)
    expect(gadget.getUiBundle).toHaveBeenCalledWith(3)
    const ui = connection.getSnapshot().ui
    // Each module of the bundle is a data: URL in the page's import map.
    expect(ui.status === 'ready' && ui.page).toContain(btoa('render()\n//# sourceURL=client.js'))
    connection.stop()
  })

  it('opens a gadget the viewer may only view as a static snapshot, without the chat’s changes, and any other live', async () => {
    const viewer = setUp({ viewOnly: true })
    viewer.connection.start()
    await vi.waitFor(() => expect(viewer.connection.getSnapshot().ui.status).toBe('ready'))
    expect(viewer.overseer.isViewOnly).toHaveBeenCalledWith(41)
    expect(viewer.overseer.getGadgetSnapshot).toHaveBeenCalledWith(41)
    expect(viewer.overseer.getGadget).not.toHaveBeenCalled()
    expect(viewer.gadget.getUiBundle).toHaveBeenCalledWith(undefined)
    const ui = viewer.connection.getSnapshot().ui
    // Its page is told it is a snapshot.
    expect(ui.status === 'ready' && ui.page).toContain(encodeURIComponent('globalThis.gadgetRenderMode = "snapshot";'))
    await vi.waitFor(() => expect(viewer.connection.getSnapshot().viewOnly).toEqual({ refreshedAt: new Date(5) }))
    // Taken again, its page starts over on the new copy.
    await viewer.connection.refreshSnapshot()
    expect(viewer.connection.getSnapshot().viewOnly).toEqual({ refreshedAt: new Date(9) })
    expect(viewer.gadget.getUiBundle).toHaveBeenCalledTimes(2)
    viewer.connection.stop()

    const user = setUp({ viewOnly: false })
    user.connection.start()
    await vi.waitFor(() => expect(user.connection.getSnapshot().ui.status).toBe('ready'))
    expect(user.overseer.getGadget).toHaveBeenCalledWith(41)
    expect(user.overseer.getGadgetSnapshot).not.toHaveBeenCalled()
    expect(user.gadget.getUiBundle).toHaveBeenCalledWith(3)
    const live = user.connection.getSnapshot().ui
    expect(live.status === 'ready' && live.page).not.toContain('gadgetRenderMode')
    expect(user.connection.getSnapshot().viewOnly).toBeUndefined()
    user.connection.stop()
  })

  it('keeps a gadget held live on the live path when verifying the viewer fails, rather than showing a snapshot', async () => {
    const { connection, overseer } = setUp({ viewOnly: false, bundle: Promise.reject(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.cancelled, { workspaceId: 'ws', gadgetId: 41 })) })
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui).toEqual({ status: 'unconfirmed' }))
    expect(overseer.getGadgetSnapshot).not.toHaveBeenCalled()
    connection.stop()
  })

  it('says when the gadget has no UI, and why one could not be loaded', async () => {
    const empty = setUp({ bundle: Promise.resolve(null) })
    empty.connection.start()
    await vi.waitFor(() => expect(empty.connection.getSnapshot().ui).toEqual({ status: 'none' }))
    empty.connection.stop()

    const broken = setUp({ bundle: Promise.reject(new Error('No such gadget')) })
    broken.connection.start()
    await vi.waitFor(() => expect(broken.connection.getSnapshot().ui).toEqual({ status: 'failed', message: 'No such gadget' }))
    broken.connection.stop()
  })

  it('says when its workspace does not let the viewer in, or is not there', async () => {
    for (const [code, reason] of [[OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied, 'refused'], [OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound, 'gone']] as const) {
      const { connection } = setUp({ bundle: Promise.reject(createOpenWorkspaceError(code)) })
      connection.start()
      await vi.waitFor(() => expect(connection.getSnapshot().ui).toMatchObject({ status: 'failed', reason }))
      connection.stop()
    }
  })

  it('waits as long as it takes while the viewer is asked something its loading waits on, and times out after', async () => {
    vi.useFakeTimers()
    let asked = true
    const { connection } = setUp({ bundle: new Promise(() => {}), waitsOnViewer: () => asked })
    connection.start()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(connection.getSnapshot().ui).toEqual({ status: 'loading' })
    asked = false
    await vi.advanceTimersByTimeAsync(20_000)
    expect(connection.getSnapshot().ui).toEqual({ status: 'failed', message: 'Timed out loading this view.' })
    connection.stop()
    vi.useRealTimers()
  })

  it('tells a gadget the user did not confirm their access to by its code, not its message', async () => {
    const refusal = Object.assign(createAccessConfirmationError(ACCESS_CONFIRMATION_ERROR_CODES.cancelled, { workspaceId: 'ws', gadgetId: 41 }), { message: 'Reworded' })
    const unconfirmed = setUp({ bundle: Promise.reject(refusal) })
    unconfirmed.connection.start()
    await vi.waitFor(() => expect(unconfirmed.connection.getSnapshot().ui).toEqual({ status: 'unconfirmed' }))
    unconfirmed.connection.stop()
  })

  it('connects only the page in its own frame, which has no origin', async () => {
    const { connection, gadget, frame } = setUp({ branched: [3] })
    connection.start()
    handshake({})
    handshake(frame, 'https://example.com')
    await Promise.resolve()
    expect(gadget.connectToGadget).not.toHaveBeenCalled()

    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenCalledWith(3))
    connection.stop()
  })

  it('lets go of a connection the page no longer needs: one overtaken by a reload, and the last on stopping', async () => {
    const { connection, gadget, frame, disposed } = setUp()
    connection.start()
    const pending = deferred<Awaited<ReturnType<GadgetHandle['connectToGadget']>>>()
    vi.mocked(gadget.connectToGadget).mockReturnValueOnce(pipelined(pending.promise))
    handshake(frame)
    connection.reload()
    pending.resolve({ [Symbol.dispose]: () => disposed.push('overtaken'), onRpcBroken: () => {} })
    await vi.waitFor(() => expect(disposed).toContain('overtaken'))

    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenCalledTimes(2))
    await Promise.resolve()
    connection.stop()
    await vi.waitFor(() => expect(disposed).toEqual(expect.arrayContaining(['server 0', 'gadget', 'overseer', 'presence', 'chat', 'workpieces'])))
  })

  it('connects the page at once, its calls pipelined on the gadget’s server side before that is reached', async () => {
    const { connection, gadget, frame, links } = setUp()
    connection.start()
    const pending = deferred<Awaited<ReturnType<GadgetHandle['connectToGadget']>>>()
    const server = Object.assign(pipelined(pending.promise), { read: () => Promise.resolve('read') })
    vi.mocked(gadget.connectToGadget).mockReturnValueOnce(server)
    handshake(frame)
    await vi.waitFor(() => expect(links()).toHaveLength(1))
    expect(await (links()[0]! as unknown as { gadget: typeof server }).gadget.read()).toBe('read')
    connection.stop()
  })

  it('connects to its server side again as its page next calls, once a restart has cut that off, the page staying', async () => {
    const { connection, gadget, frame, disposed, cutOff, links } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    const shown = connection.getSnapshot().ui
    handshake(frame)
    const root = links()[0]! as unknown as { gadget: { name(): Promise<string> }; used(): void }
    const page = root.gadget
    expect(await page.name()).toBe('server 0')

    cutOff.add('server 0')
    // The call that finds it cut off fails, as the page's code is told.
    await expect(page.name()).rejects.toThrow('Gadget restarted to test proposed changes.')
    // Nobody is using the page, which may call on its own: connecting would restart the gadget
    // for whatever else is running it.
    await expect(page.name()).rejects.toThrow('Gadget restarted to test proposed changes.')
    expect(gadget.connectToGadget).toHaveBeenCalledTimes(1)
    root.used()
    expect(await page.name()).toBe('server 1')
    expect(gadget.connectToGadget).toHaveBeenCalledTimes(2)
    expect(gadget.connectToGadget).toHaveBeenLastCalledWith(undefined)
    await vi.waitFor(() => expect(disposed).toContain('server 0'))
    expect(connection.getSnapshot().ui).toBe(shown)
    connection.stop()
  })

  it('connects again where the page is sent a restart’s error that no call’s failing gave', async () => {
    const { connection, gadget, frame, links } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    handshake(frame)
    const root = links()[0]! as unknown as { gadget: { name(): Promise<string> }; used(): void }
    expect(await root.gadget.name()).toBe('server 0')

    // As when the page reads one field of a call's result: the call itself never fails.
    sends[0]!(Object.assign(new Error('Gadget restarted to test proposed changes.'), { gadgetRestart: true }))
    root.used()
    expect(await root.gadget.name()).toBe('server 1')
    expect(gadget.connectToGadget).toHaveBeenCalledTimes(2)
    connection.stop()
  })

  it('leaves a page that is to be replaced as it is, though a restart cut its server side off', async () => {
    // The chat it is shown with comes to have it on its branch, as when its agent calls it, which
    // is what restarted it: the new page connects for that chat, and this one must not for none.
    const branched = setUp()
    branched.connection.start()
    await vi.waitFor(() => expect(branched.connection.getSnapshot().ui.status).toBe('ready'))
    handshake(branched.frame)
    const besideRoot = branched.links()[0]! as unknown as { gadget: { name(): Promise<string> }; used(): void }
    const beside = besideRoot.gadget
    besideRoot.used()
    vi.mocked(branched.gadget.getUiBundle).mockReturnValueOnce(new Promise(() => {}))
    branched.chats().metadata({ ...chat(0), branchGadgets: [41] })
    branched.cutOff.add('server 0')
    await expect(beside.name()).rejects.toThrow('Gadget restarted')
    await expect(beside.name()).rejects.toThrow('Gadget restarted')
    expect(branched.gadget.connectToGadget).toHaveBeenCalledTimes(1)
    branched.connection.stop()

    // Its code changed, which restarted it: from then on, though the new page's load waits a
    // moment, as the page shown was written for the code as it was.
    const changed = setUp()
    changed.connection.start()
    await vi.waitFor(() => expect(changed.connection.getSnapshot().ui.status).toBe('ready'))
    handshake(changed.frame)
    const oldRoot = changed.links()[roots.length - 1]! as unknown as { gadget: { name(): Promise<string> }; used(): void }
    const old = oldRoot.gadget
    oldRoot.used()
    changed.workpieces().entry(head('a'))
    changed.workpieces().entry(head('b'))
    changed.cutOff.add('server 0')
    await expect(old.name()).rejects.toThrow('Gadget restarted')
    await expect(old.name()).rejects.toThrow('Gadget restarted')
    expect(changed.gadget.connectToGadget).toHaveBeenCalledTimes(1)
    changed.connection.stop()
  })

  it('says the gadget could not be connected to, when its server side could not be reached', async () => {
    const { connection, gadget, frame } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    vi.mocked(gadget.connectToGadget).mockReturnValueOnce(pipelined(Promise.reject(new Error('gone'))))
    handshake(frame)
    await vi.waitFor(() => expect(connection.getSnapshot().ui).toEqual({ status: 'failed', message: 'Couldn’t connect to the gadget: gone' }))
    connection.stop()
  })

  it('passes on Escape, what the page logs and where the pointer is, through the root its page connects to', async () => {
    const { connection, frame, onEscape, onConsoleLog, onPointerAt, links } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    handshake(frame)
    await vi.waitFor(() => expect(links()).toHaveLength(1))
    const root = links()[0]! as unknown as { escape(): void; reportConsole(level: unknown, message: unknown, at?: unknown): void; pointerAt(y: unknown): void; gadget: unknown }
    root.escape()
    expect(onEscape).toHaveBeenCalledOnce()
    root.pointerAt(42)
    root.pointerAt('42')
    root.pointerAt(Number.NaN)
    expect(onPointerAt.mock.calls).toEqual([[42]])
    root.reportConsole('error', ['Uncaught', 'boom'], { url: 'https://elsewhere.example/x.js', line: 3, column: 7 })
    root.reportConsole('shout', ['not a level'])
    expect(onConsoleLog).toHaveBeenCalledOnce()
    expect(onConsoleLog.mock.calls[0]![0]).toMatchObject({ level: 'error', message: ['Uncaught', 'boom', 'at https://elsewhere.example/x.js:3:7'] })
    expect(root.gadget).toBeDefined()
    connection.stop()
  })

  it('builds a page that starts a UI of modules with main(), and a legacy one with globals', async () => {
    const modules = setUp({ bundle: Promise.resolve<UiBundle | null>({ modules: [{ path: 'client.js', code: 'export default { main() {} }' }] }) })
    modules.connection.start()
    await vi.waitFor(() => expect(modules.connection.getSnapshot().ui.status).toBe('ready'))
    const page = (ui: GadgetUi) => (ui.status === 'ready' ? decodeURIComponent(ui.page) : '')
    expect(page(modules.connection.getSnapshot().ui)).toContain('<script type="importmap">')
    expect(page(modules.connection.getSnapshot().ui)).toContain('main.call(entry.default, gadget, host)')
    modules.connection.stop()

    const legacy = setUp()
    legacy.connection.start()
    await vi.waitFor(() => expect(legacy.connection.getSnapshot().ui.status).toBe('ready'))
    expect(page(legacy.connection.getSnapshot().ui)).toContain('globalThis.gadget = gadget')
    legacy.connection.stop()
  })

  it('loads the UI again, once, when the chat it is shown with changes its code, keeping the page shown meanwhile', async () => {
    const { connection, gadget, chats } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    const author = person('agent')
    const statuses: string[] = []
    connection.subscribe(() => statuses.push(connection.getSnapshot().ui.status))

    chats().changeApplied(9, 0, 1, author, { 41: [] })
    chats().changeApplied(3, 0, 1, author, { 42: [] })
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(gadget.getUiBundle).toHaveBeenCalledTimes(1)

    chats().changeApplied(3, 0, 2, author, { 41: [] })
    chats().changeApplied(3, 0, 3, author, { 41: [], 42: [] })
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(statuses).toEqual(['ready']))
    const ui = connection.getSnapshot().ui
    expect(ui.status === 'ready' && ui.load).toBe(2)
    connection.stop()
  })

  it('loads the UI again when the chat’s changes start over, or the gadget’s head moves', async () => {
    const { connection, gadget, chats, workpieces } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))

    chats().metadata(chat(1))
    chats().metadata(chat(1))
    workpieces().entry(head('a'))
    workpieces().entry(head('a', 'Renamed'))
    await new Promise((resolve) => setTimeout(resolve, 400))
    expect(gadget.getUiBundle).toHaveBeenCalledTimes(1)

    chats().metadata(chat(2))
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    workpieces().entry(head('b'))
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(3))
    connection.stop()
  })

  it('keeps its page, still connected, shown with another chat or none that shows the gadget the same', async () => {
    const { connection, gadget, frame, links, disposed, onConsoleLog } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    handshake(frame)
    await vi.waitFor(() => expect(links()).toHaveLength(1))
    const statuses: string[] = []
    connection.subscribe(() => statuses.push(connection.getSnapshot().ui.status))

    connection.showWith(5)
    connection.showWith(undefined)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(gadget.getUiBundle).toHaveBeenCalledTimes(1)
    expect(gadget.connectToGadget).toHaveBeenCalledTimes(1)
    expect(gadget.connectToGadget).toHaveBeenCalledWith(undefined)
    expect(statuses).toEqual([])
    expect(disposed).not.toContain('server 0')
    // What its page logs goes to the chat it is shown with now: none.
    const root = links()[0]! as unknown as { reportConsole(level: unknown, message: unknown): void }
    root.reportConsole('log', ['hi'])
    expect(onConsoleLog.mock.calls[0]![1]).toBeUndefined()
    connection.stop()
  })

  it('reloads onto mainline when a branched chat leaves its branch, even if shown with none next', async () => {
    const { connection, gadget, frame, chats } = setUp({ branched: [3] })
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenCalledWith(3))

    // Fork switched to Review with no pending changes: metadata flips onBranch true -> false.
    chats().metadata({ ...chat(0), branchGadgets: undefined })
    connection.showWith(undefined)
    await vi.waitFor(() => expect(connection.getSnapshot().ui).toMatchObject({ status: 'ready', load: 2 }))
    expect(gadget.getUiBundle).toHaveBeenLastCalledWith(undefined)
    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenLastCalledWith(undefined))
    connection.stop()
  })

  it('refreshes a chat-attributed server link when moving to another clean chat if handshake beat metadata', async () => {
    const meta = deferred<AiChatMetadata | undefined>()
    const { connection, overseer, gadget, frame } = setUp()
    vi.mocked(overseer.getChatMetadata).mockImplementationOnce(() => meta.promise)
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    // Handshake happens before metadata for chat 3 resolves, so the link is attributed to chat 3.
    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenCalledWith(3))

    meta.resolve({ ...chat(0), id: 3 })
    await Promise.resolve()
    // Moving to another clean chat refreshes so server errors are no longer tagged with chat 3.
    connection.showWith(5)
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    expect(gadget.getUiBundle).toHaveBeenLastCalledWith(undefined)
    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenLastCalledWith(undefined))
    connection.stop()
  })

  it('replaces an in-flight forked load when switching to a clean chat even if an edit replay beats metadata', async () => {
    const meta3 = deferred<AiChatMetadata | undefined>()
    const bundle3 = deferred<UiBundle | null>()
    const { connection, overseer, gadget, chats } = setUp()
    vi.mocked(overseer.getChatMetadata).mockImplementation((chatId) => (chatId === 3 ? meta3.promise : Promise.resolve({ ...chat(0), id: chatId })))
    vi.mocked(gadget.getUiBundle)
      .mockImplementationOnce(() => bundle3.promise)
      .mockImplementationOnce(async () => ({ jsCode: 'render()' }))
    connection.start()
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledWith(3))

    // Switch to clean chat 5 while chat 3 is still loading, then replay an edit for chat 3 before metadata resolves.
    connection.showWith(5)
    chats().changeApplied(3, 0, 1, person('agent'), { 41: [] })
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    expect(gadget.getUiBundle).toHaveBeenLastCalledWith(undefined)

    // Even if chat 3's deferred bundle and metadata settle afterwards, mainline stays shown for chat 5.
    meta3.resolve({ ...chat(0), id: 3, branchGadgets: [41] })
    bundle3.resolve({ jsCode: 'render()' })
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    const ui = connection.getSnapshot().ui
    expect(ui.status === 'ready' && ui.load).toBe(2)
    connection.stop()
  })

  it('ignores a late handshake from a published fork frame once a mainline replacement load is in flight', async () => {
    const replacement = deferred<UiBundle | null>()
    const { connection, gadget, frame } = setUp({ branched: [3] })
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    vi.mocked(gadget.getUiBundle).mockImplementationOnce(() => replacement.promise)

    // Switch to clean chat 5: quiet reload starts fetching mainline while load 1's fork frame is still published.
    connection.showWith(5)
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    expect(gadget.getUiBundle).toHaveBeenLastCalledWith(undefined)

    // A late handshake from load 1's fork iframe must not connect to load 2's mainline server.
    handshake(frame)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(gadget.connectToGadget).not.toHaveBeenCalled()

    // Once load 2 publishes, its iframe connects cleanly to mainline.
    replacement.resolve({ jsCode: 'render()' })
    await vi.waitFor(() => {
      const ui = connection.getSnapshot().ui
      expect(ui.status === 'ready' && ui.load).toBe(2)
    })
    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenCalledOnce())
    expect(gadget.connectToGadget).toHaveBeenCalledWith(undefined)
    connection.stop()
  })

  it('reloads when switching from a no-UI mainline gadget to a chat that adds its UI on a branch', async () => {
    const { connection, gadget } = setUp({ bundle: Promise.resolve(null), branched: [5] })
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui).toEqual({ status: 'none' }))

    vi.mocked(gadget.getUiBundle).mockImplementationOnce(async () => ({ jsCode: 'render()' }))
    connection.showWith(5)
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    expect(gadget.getUiBundle).toHaveBeenLastCalledWith(5)
    connection.stop()
  })

  it('ignores a late handshake from the old frame during a quiet reconnect until the replacement publishes', async () => {
    const replacement = deferred<UiBundle | null>()
    const { connection, gadget, frame } = setUp({ branched: [3] })
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))

    vi.mocked(gadget.getUiBundle).mockImplementationOnce(() => replacement.promise)
    connection.showWith(5)
    connection.reconnect()
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))

    // Old fork frame is still on screen while the quiet reconnect fetches mainline; reject its late handshake.
    handshake(frame)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(gadget.connectToGadget).not.toHaveBeenCalled()

    replacement.resolve({ jsCode: 'render()' })
    await vi.waitFor(() => {
      const ui = connection.getSnapshot().ui
      expect(ui.status === 'ready' && ui.load).toBe(2)
    })
    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenCalledOnce())
    expect(gadget.connectToGadget).toHaveBeenCalledWith(undefined)
    connection.stop()
  })

  it('loads it again quietly, the page shown staying, where the other chat has the gadget on its branch', async () => {
    const { connection, gadget } = setUp({ branched: [5] })
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    const statuses: string[] = []
    connection.subscribe(() => statuses.push(connection.getSnapshot().ui.status))

    connection.showWith(5)
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenLastCalledWith(5))
    await vi.waitFor(() => expect(statuses).toEqual(['ready']))
    const ui = connection.getSnapshot().ui
    expect(ui.status === 'ready' && ui.load).toBe(2)
    connection.stop()
  })

  it('loads it again once the chat it is shown with comes to have the gadget on its branch', async () => {
    const { connection, gadget, chats } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    connection.showWith(5)
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(gadget.getUiBundle).toHaveBeenCalledTimes(1)

    // Another chat gaining a branch does not disturb a mainline page kept for chat 5.
    chats().metadata({ ...chat(0), id: 9, branchGadgets: [41] })
    chats().metadata({ ...chat(0), id: 3, branchGadgets: [41] })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(gadget.getUiBundle).toHaveBeenCalledTimes(1)

    chats().metadata({ ...chat(0), id: 5, branchGadgets: [41] })
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenLastCalledWith(5))
    connection.stop()
  })

  it('says which template the gadget follows, and how much of it it has, as the workspace says it', async () => {
    const { connection, gadget, workpieces } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    workpieces().entry(head('a'))
    expect(connection.getSnapshot().upstream).toBeUndefined()
    workpieces().entry({ ...head('a'), upstream: { blueprintId: 'tip-jar', commitId: 'r1' } } as WorkpieceSummary)
    expect(connection.getSnapshot().upstream).toEqual({ blueprintId: 'tip-jar', commitId: 'r1' })
    // Taking an update moves its head and the release it has together.
    workpieces().entry({ ...head('b'), upstream: { blueprintId: 'tip-jar', commitId: 'r2' } } as WorkpieceSummary)
    expect(connection.getSnapshot()).toMatchObject({ commitId: 'b', upstream: { commitId: 'r2' } })
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    connection.stop()
  })

  it('connects again quietly: the page shown stays until the new one is loaded', async () => {
    const { connection, gadget, frame, disposed } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenCalledOnce())
    await Promise.resolve()
    const statuses: string[] = []
    connection.subscribe(() => statuses.push(connection.getSnapshot().ui.status))

    connection.reconnect()

    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(statuses).toEqual(['ready']))
    expect(disposed).toEqual(expect.arrayContaining(['server 0', 'gadget', 'overseer', 'presence', 'chat', 'workpieces']))
    const ui = connection.getSnapshot().ui
    expect(ui.status === 'ready' && ui.load).toBe(2)
    connection.stop()
  })

  it.each(['overseer', 'gadget', 'server 0'])('loads again quietly when the %s breaks, keeping the page shown until the new one is there', async (stub) => {
    const { connection, gadget, frame, breaks } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    handshake(frame)
    await vi.waitFor(() => expect(gadget.connectToGadget).toHaveBeenCalledOnce())
    await Promise.resolve()
    const statuses: string[] = []
    connection.subscribe(() => statuses.push(connection.getSnapshot().ui.status))

    breaks(stub)

    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(statuses).toEqual(['ready']))
    connection.stop()
  })

  it('keeps trying, with growing waits, while the gadget cannot be reached', async () => {
    vi.useFakeTimers()
    const { connection, gadget, overseer, breaks } = setUp()
    connection.start()
    await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
    vi.mocked(gadget.getUiBundle).mockReturnValue(new Promise(() => {}))

    breaks('overseer')
    expect(overseer.getGadget).toHaveBeenCalledTimes(2)
    breaks('overseer')
    expect(overseer.getGadget).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(overseer.getGadget).toHaveBeenCalledTimes(3)
    breaks('overseer')
    await vi.advanceTimersByTimeAsync(1000)
    expect(overseer.getGadget).toHaveBeenCalledTimes(3)
    await vi.advanceTimersByTimeAsync(1000)
    expect(overseer.getGadget).toHaveBeenCalledTimes(4)
    expect(connection.getSnapshot().ui.status).toBe('ready')
    connection.stop()
    vi.useRealTimers()
  })

  it('leaves a gadget that never loaded to say why', async () => {
    const pending = deferred<UiBundle | null>()
    const { connection, overseer, breaks } = setUp({ bundle: pending.promise })
    connection.start()
    breaks('overseer')
    pending.reject(new Error('The workspace restarted.'))
    await vi.waitFor(() => expect(connection.getSnapshot().ui).toEqual({ status: 'failed', message: 'The workspace restarted.' }))
    expect(overseer.getGadget).toHaveBeenCalledOnce()
    connection.stop()
  })

  it('lists who else is there once each, and not the viewer', async () => {
    const { connection, presence } = setUp()
    connection.start()
    await vi.waitFor(() => expect(presence()).toBeDefined())
    presence().init([
      { key: '1', user: person('me'), role: 'build' },
      { key: '2', user: person('grace'), role: 'build' },
      { key: '3', user: person('grace'), role: 'build' },
    ])
    expect(connection.getSnapshot().people).toEqual([person('grace')])
    presence().add({ key: '4', user: person('alan'), role: 'use' })
    presence().remove('2')
    expect(connection.getSnapshot().people).toEqual([person('grace'), person('alan')])
    presence().remove('3')
    expect(connection.getSnapshot().people).toEqual([person('alan')])
    connection.stop()
  })

  describe('where the user is in it', () => {
    // The page's host, as its code is handed it.
    type Host = { reportFocus(focus: unknown): void; onNavigate(navigate: unknown): Promise<void> }
    const hostOf = (root: object | undefined) => (root as { host: Host }).host
    const connected = async (anchor?: string) => {
      const made = setUp()
      const kept = { anchor }
      const reports: unknown[] = []
      const onReset = vi.fn<() => void>()
      made.connection.keepFocus({ latestAnchor: () => kept.anchor, onReport: (focus) => void reports.push(focus), onReset })
      made.connection.start()
      await vi.waitFor(() => expect(made.connection.getSnapshot().ui.status).toBe('ready'))
      handshake(made.frame)
      return { ...made, kept, reports, onReset, host: () => hostOf(made.links().at(-1)) }
    }

    it('passes on what its page reports, as only the fields a focus has', async () => {
      const { connection, host, reports } = await connected()
      host().reportFocus({ anchor: 'cell/B7', label: 'Q3 › cell B7', context: 'Net revenue', more: 'left out' })
      host().reportFocus({ anchor: 'cell/C1', label: 'Q3 › cell C1' })
      host().reportFocus(null)
      expect(reports).toEqual([{ anchor: 'cell/B7', label: 'Q3 › cell B7', context: 'Net revenue' }, { anchor: 'cell/C1', label: 'Q3 › cell C1' }, null])
      connection.stop()
    })

    it('drops a report that is not a focus, or is longer than one may be, saying why where the gadget’s agent reads it', async () => {
      const { connection, host, reports, onConsoleLog } = await connected()
      host().reportFocus('cell/B7')
      host().reportFocus({ anchor: 7, label: 'B7' })
      host().reportFocus({ anchor: 'a'.repeat(257), label: 'B7' })
      host().reportFocus({ anchor: 'cell/B7', label: 'b'.repeat(121) })
      host().reportFocus({ anchor: 'cell/B7', label: 'B7', context: 'c'.repeat(2001) })
      await host().onNavigate('cell/B7')
      expect(reports).toEqual([])
      expect(onConsoleLog.mock.calls.map(([log]) => [log.level, log.message[0]])).toEqual([
        ['error', 'host.reportFocus() ignored a focus because it is not a GadgetFocus object or null.'],
        ['error', 'host.reportFocus() ignored a focus because its anchor is not a string.'],
        ['error', 'host.reportFocus() ignored a focus because its anchor is longer than 256 characters.'],
        ['error', 'host.reportFocus() ignored a focus because its label is longer than 120 characters.'],
        ['error', 'host.reportFocus() ignored a focus because its context is longer than 2000 characters.'],
        ['error', 'host.onNavigate() ignored a registration that is not a function.'],
      ])
      connection.stop()
    })

    it('sends its page to the spot kept as the page asks how, and each page that takes its place', async () => {
      const { connection, frame, host, links, chats, onReset } = await connected('cell/B7')
      const first = vi.fn<(anchor: string) => boolean>(() => true)
      await host().onNavigate(registration(first))
      expect(first).toHaveBeenCalledWith('cell/B7')
      // Its code changed: the page that takes its place is sent there too, and what the old one said no longer stands.
      chats().changeApplied(3, 0, 1, person('agent'), { 41: {} } as never)
      await vi.waitFor(() => expect(connection.getSnapshot().ui).toMatchObject({ status: 'ready', load: 2 }))
      handshake(frame)
      expect(links()).toHaveLength(2)
      expect(onReset).toHaveBeenCalledTimes(1)
      const second = vi.fn<(anchor: string) => boolean>(() => true)
      await host().onNavigate(registration(second))
      expect(second).toHaveBeenCalledWith('cell/B7')
      connection.stop()
    })

    it('sends its page to a spot the user went to some other way', async () => {
      const { connection, host, onReset } = await connected()
      const navigate = vi.fn<(anchor: string) => boolean>(() => true)
      await host().onNavigate(registration(navigate))
      expect(navigate).not.toHaveBeenCalled()
      connection.sendTo('cell/C1')
      await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith('cell/C1'))
      expect(onReset).toHaveBeenCalledTimes(1)
      connection.stop()
    })

    it('says nothing of its page going as it is let go, so what was last reported stands', async () => {
      const { connection, host, onReset } = await connected()
      host().reportFocus({ anchor: 'cell/B7', label: 'B7' })
      connection.stop()
      expect(onReset).not.toHaveBeenCalled()
    })

    it('no longer says the gadget is one of its workspace’s once it is deleted there', async () => {
      const { connection, workpieces } = setUp()
      connection.start()
      await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
      workpieces().entry({ ...head('a'), chatId: 3 } as WorkpieceSummary)
      expect(connection.getSnapshot()).toMatchObject({ title: 'Review', pendingChatId: 3 })
      // Another's going is not this one's.
      workpieces().removed(7)
      expect(connection.getSnapshot().title).toBe('Review')
      // Its own: with no title, nothing offers it to a message, which would be refused for naming it.
      workpieces().removed(41)
      expect(connection.getSnapshot().title).toBeUndefined()
      expect(connection.getSnapshot().pendingChatId).toBeUndefined()
      connection.stop()
    })

    it('says which chat a gadget is still to be kept in', async () => {
      const { connection, workpieces } = setUp()
      connection.start()
      await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
      workpieces().entry({ ...head('a'), chatId: 3 } as WorkpieceSummary)
      expect(connection.getSnapshot().pendingChatId).toBe(3)
      workpieces().entry(head('a'))
      expect(connection.getSnapshot().pendingChatId).toBeUndefined()
      connection.stop()
    })

    it('says how the gadget’s icon is drawn, as the workspace says it, one still to be kept included', async () => {
      const { connection, workpieces } = setUp()
      connection.start()
      await vi.waitFor(() => expect(connection.getSnapshot().ui.status).toBe('ready'))
      workpieces().entry({ ...head('a'), chatId: 3, look: { icon: 'wallet' } } as WorkpieceSummary)
      expect(connection.getSnapshot().look).toEqual({ icon: 'wallet' })
      workpieces().entry({ ...head('a'), chatId: 3, look: { icon: 'wallet', color: 'teal' } } as WorkpieceSummary)
      expect(connection.getSnapshot().look).toEqual({ icon: 'wallet', color: 'teal' })
      connection.stop()
    })
  })
})
