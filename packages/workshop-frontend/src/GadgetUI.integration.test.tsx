// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { newMessagePortRpcSession, RpcPromise, RpcStub, RpcTarget } from 'capnweb'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleLogEvent, GadgetClient, UiBundle } from '@gadgets/workshop-shared/api'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) {
    delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  } else {
    testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  }
})

vi.mock('@cloudflare/kumo', () => ({
  Banner: Object.assign(
    ({ description }: { description: ReactNode }) => description,
    { Action: () => null },
  ),
  Loader: () => null,
  Text: ({ children }: { children: ReactNode }) => children,
}))

import GadgetUI from './GadgetUI'

interface TestGadget {
  read(): string
  child(): TestChild
  subscribe(callback: RpcStub<TestSubscriber>): TestSubscription
}

// The main object of the frame's session, as the runtime sees it.
interface TestFrameRoot {
  gadget: TestGadget
  host: { openAgentChat(chatToken: unknown): Promise<void> }
  reportConsole(level: ConsoleLogEvent['level'], message: string[],
                at?: { url?: string; line?: number; column?: number }): void
  escape(): void
  used(): void
}

interface TestChild {
  read(): string
}

interface TestSubscriber {
  update(value: string): void
}

interface TestSubscription {}

class TestChildTarget extends RpcTarget implements TestChild {
  constructor(private value: string) {
    super()
  }

  read() {
    return this.value
  }
}

class TestSubscriptionTarget extends RpcTarget implements TestSubscription {
  constructor(private unsubscribe: () => void) {
    super()
  }

  [Symbol.dispose]() {
    this.unsubscribe()
  }
}

class TestGadgetTarget extends RpcTarget implements TestGadget {
  private subscribers = new Set<RpcStub<TestSubscriber>>()

  constructor(private value: string, private onDispose?: () => void) {
    super()
  }

  read() {
    return this.value
  }

  child() {
    return new TestChildTarget(this.value)
  }

  async subscribe(callback: RpcStub<TestSubscriber>) {
    const subscriber = callback.dup()
    this.subscribers.add(subscriber)
    const unsubscribe = () => {
      if (this.subscribers.delete(subscriber)) subscriber[Symbol.dispose]()
    }
    subscriber.onRpcBroken(unsubscribe)
    try {
      await subscriber.update(this.value)
      return new TestSubscriptionTarget(unsubscribe)
    } catch (error) {
      unsubscribe()
      throw error
    }
  }

  [Symbol.dispose]() {
    for (const subscriber of this.subscribers) subscriber[Symbol.dispose]()
    this.subscribers.clear()
    this.onDispose?.()
  }
}

// As the kernel fails a call when it restarts the gadget.
const restartError = () =>
  Object.assign(new Error('Gadget restarted to test proposed changes.'), { gadgetRestart: true })

// A gadget the kernel can restart: from then on, a call on a stub made before fails as the kernel
// fails it.
class RestartableGadgetTarget extends TestGadgetTarget {
  restarted = false
  // Settles a call that was in flight when the gadget restarted.
  readonly inFlight = deferred<string>()

  read() {
    if (this.restarted) throw restartError()
    return super.read()
  }

  slow() {
    return this.inFlight.promise
  }

  about() {
    return { name: this.read() }
  }

  async slowAbout() {
    await this.inFlight.promise
    return { name: this.read() }
  }

  // A result one of whose fields is still to come, and fails.
  split() {
    const unrelated = new RpcStub(new FailingChildTarget())
    return { label: this.read(), broken: unrelated.read() }
  }
}

class FailingChildTarget extends RpcTarget implements TestChild {
  read(): string {
    throw new Error('An unrelated failure.')
  }
}

class TestGadgetClientTarget extends RpcTarget {
  constructor(private value: string) {
    super()
  }

  connectToGadget() {
    return new TestGadgetTarget(this.value)
  }
}

class TestCallbacks extends RpcTarget implements TestSubscriber {
  closed = false

  constructor(private values: string[], private reconnect: () => void) {
    super()
  }

  update(value: string) {
    this.values.push(value)
  }

  [Symbol.dispose]() {
    if (!this.closed) this.reconnect()
  }
}

function fakeGadget(
  value: string,
  bundle: string | UiBundle,
  connectToGadget = vi.fn<() => Promise<RpcStub<TestGadget>>>(
    async () => new RpcStub(new TestGadgetTarget(value)) as unknown as RpcStub<TestGadget>,
  ),
) {
  const getUiBundle = vi.fn<() => Promise<UiBundle | null>>(
    async () => typeof bundle === 'string' ? { jsCode: bundle } : bundle,
  )
  return {
    connectToGadget,
    getUiBundle,
    stub: { connectToGadget, getUiBundle } as unknown as RpcStub<GadgetClient>,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, reject, resolve }
}

function dispatchIframeHandshake(iframe: HTMLIFrameElement, port: MessagePort) {
  window.dispatchEvent(new MessageEvent('message', {
    data: 'handshake',
    origin: 'null',
    source: iframe.contentWindow,
    ports: [port],
  }))
}

// The iframe page's import map, from module key to data: URL.
function importMapOf(iframe: HTMLIFrameElement | null): Record<string, string> {
  const json = iframe?.srcdoc.match(/<script type="importmap">(.*?)<\/script>/)?.[1]
  if (!json) return {}
  const { imports }: { imports: Record<string, string> } = JSON.parse(json)
  return imports
}

// The source of every gadget module the page of the iframe in `container` maps, decoded from its
// data: URLs.
function loadedCode(container: HTMLElement): string {
  const { capnweb: _, ...imports } = importMapOf(container.querySelector('iframe'))
  return Object.values(imports).map(url => {
    const binary = atob(url.slice(url.indexOf(',') + 1))
    return new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)))
  }).join('\n')
}

// A call awaited as the frame's code awaits it. A Cap'n Web promise is callable, and `rejects`
// calls what is callable, which would be a call on the result rather than a wait for it.
const failing = (call: PromiseLike<unknown>) => Promise.resolve(call)

describe('GadgetUI RPC recovery', () => {
  let container: HTMLDivElement
  let root: Root
  const childSessions: RpcStub<TestFrameRoot>[] = []

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    vi.useRealTimers()
    for (const session of childSessions.splice(0)) session[Symbol.dispose]()
    await act(async () => root.unmount())
    container.remove()
  })

  // Connects as the frame's runtime does, returning the gadget it reaches through the session's
  // main object.
  function connectIframe(iframe: HTMLIFrameElement) {
    const { port1, port2 } = new MessageChannel()
    const root = newMessagePortRpcSession<TestFrameRoot>(port1)
    childSessions.push(root)
    dispatchIframeHandshake(iframe, port2)
    return root.gadget
  }

  it('lays out gadget UI against the device-width viewport', async () => {
    const gadget = fakeGadget('responsive', 'document.body.textContent = "responsive"')
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" />)
    })

    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    expect(container.querySelector('iframe')!.srcdoc).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    )
  })

  it('keeps the iframe while redirecting calls to the replacement gadget client', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const firstIframe = container.querySelector('iframe')!
    const firstChild = connectIframe(firstIframe)
    await expect(firstChild.read()).resolves.toBe('first')
    await expect((firstChild as any).child().read()).resolves.toBe('first')

    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })

    await vi.waitFor(() => expect(replacement.connectToGadget).toHaveBeenCalledOnce())
    expect(container.querySelector('iframe')).toBe(firstIframe)
    await expect(firstChild.read()).resolves.toBe('replacement')
    await expect((firstChild as any).child().read()).resolves.toBe('replacement')
  })

  it('queues calls while the replacement connection is pending', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    const connection = deferred<RpcStub<TestGadget>>()
    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
      vi.fn(() => connection.promise),
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(replacement.connectToGadget).toHaveBeenCalledOnce())

    const read = child.read()
    const replacementStub = new RpcStub(
      new TestGadgetTarget('replacement'),
    ) as unknown as RpcStub<TestGadget>
    connection.resolve(replacementStub)

    await expect(read).resolves.toBe('replacement')
    expect(container.querySelector('iframe')).toBe(iframe)
  })

  it('abandons queued calls when a code reload replaces the iframe', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" reloadTrigger={0} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    const connection = deferred<RpcStub<TestGadget>>()
    const connectToGadget = vi.fn<() => Promise<RpcStub<TestGadget>>>()
      .mockReturnValueOnce(connection.promise)
      .mockResolvedValueOnce(
        new RpcStub(new TestGadgetTarget('reloaded')) as unknown as RpcStub<TestGadget>,
      )
    const replacement = fakeGadget('replacement', 'unused', connectToGadget)
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" reloadTrigger={0} />)
    })
    const read = child.read()

    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" reloadTrigger={1} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBe(iframe))
    const reloadedChild = connectIframe(container.querySelector('iframe')!)
    await expect(read).rejects.toBeDefined()
    await expect(reloadedChild.read()).resolves.toBe('reloaded')
  })

  it('re-subscribes disposed callbacks without restoring an intentional unsubscribe', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    const values: string[] = []
    let callbacks: TestCallbacks | undefined
    let subscription: RpcStub<TestSubscription> | undefined
    let subscribeCount = 0
    const subscribe = async () => {
      callbacks = new TestCallbacks(values, () => void subscribe())
      subscription = await child.subscribe(callbacks) as unknown as RpcStub<TestSubscription>
      subscribeCount++
    }
    await subscribe()
    expect(values).toEqual(['first'])

    const replacement = fakeGadget('replacement', 'unused')
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(values).toEqual(['first', 'replacement']))
    expect(container.querySelector('iframe')).toBe(iframe)

    callbacks!.closed = true
    subscription![Symbol.dispose]()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(subscribeCount).toBe(2)
  })

  it('reloads after a replacement timeout and disposes the late capability', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    const connection = deferred<RpcStub<TestGadget>>()
    const replacement = fakeGadget('replacement', 'unused', vi.fn(() => connection.promise))
    vi.useFakeTimers()
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    expect(replacement.connectToGadget).toHaveBeenCalledOnce()
    const read = child.read()

    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    vi.useRealTimers()
    await expect(read).rejects.toBeDefined()
    expect(container.querySelector('iframe')).not.toBe(iframe)

    const disposed = vi.fn<() => void>()
    connection.resolve(
      new RpcStub(new TestGadgetTarget('late', disposed)) as unknown as RpcStub<TestGadget>,
    )
    await connection.promise
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce())
  })

  it('keeps the iframe for as long as the replacement gadget client is unresolved', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    // As during an outage: a client pipelined on a connection that has not been made yet.
    const connection = deferred<RpcStub<GadgetClient>>()
    const pending = new RpcPromise<GadgetClient>(connection.promise)
    vi.useFakeTimers()
    await act(async () => {
      root.render(<GadgetUI gadget={pending} height="100px" />)
    })
    const read = child.read()
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    vi.useRealTimers()
    expect(container.querySelector('iframe')).toBe(iframe)

    connection.resolve(
      new RpcStub(new TestGadgetClientTarget('restored')) as unknown as RpcStub<GadgetClient>,
    )
    await expect(read).resolves.toBe('restored')
    expect(container.querySelector('iframe')).toBe(iframe)
  })

  it('connects a replacement gadget client after a handshake on a failed one', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = fakeGadget(
      'failed',
      'document.body.textContent = "bundle"',
      vi.fn(async () => { throw new Error('workspace failed to reopen') }),
    )
    await act(async () => {
      root.render(<GadgetUI gadget={failed.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    dispatchIframeHandshake(container.querySelector('iframe')!, new MessageChannel().port2)
    await vi.waitFor(() => expect(container.querySelector('iframe')).toBeNull())
    consoleError.mockRestore()

    const replacement = fakeGadget('replacement', 'unused')
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    const child = connectIframe(container.querySelector('iframe')!)
    await expect(child.read()).resolves.toBe('replacement')
    expect(replacement.getUiBundle).not.toHaveBeenCalled()
  })

  it('ignores a superseded replacement connection', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    const staleConnection = deferred<RpcStub<TestGadget>>()
    const stale = fakeGadget('stale', 'unused', vi.fn(() => staleConnection.promise))
    await act(async () => root.render(<GadgetUI gadget={stale.stub} height="100px" />))
    await vi.waitFor(() => expect(stale.connectToGadget).toHaveBeenCalledOnce())

    const current = fakeGadget('current', 'unused')
    await act(async () => root.render(<GadgetUI gadget={current.stub} height="100px" />))
    await vi.waitFor(() => expect(current.connectToGadget).toHaveBeenCalledOnce())
    await expect(child.read()).resolves.toBe('current')

    const disposed = vi.fn<() => void>()
    staleConnection.resolve(
      new RpcStub(new TestGadgetTarget('stale', disposed)) as unknown as RpcStub<TestGadget>,
    )
    await staleConnection.promise
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce())
    expect(container.querySelector('iframe')).toBe(iframe)
    await expect(child.read()).resolves.toBe('current')
  })

  it('ignores an old bundle that resolves after the gadget client is replaced', async () => {
    const oldBundle = deferred<UiBundle>()
    const first = fakeGadget('first', 'unused')
    first.getUiBundle.mockReturnValue(oldBundle.promise)
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })

    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => {
      expect(loadedCode(container)).toContain('replacement')
    })

    await act(async () => {
      oldBundle.resolve({ jsCode: 'document.body.textContent = "stale"' })
      await oldBundle.promise
    })

    expect(loadedCode(container)).toContain('replacement')
    expect(loadedCode(container)).not.toContain('stale')
  })

  it('retries a failed bundle load on the replacement gadget client', async () => {
    const first = fakeGadget('first', 'unused')
    first.getUiBundle.mockRejectedValue(new Error('RPC session was disconnected'))
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.textContent).toContain('RPC session was disconnected'))

    const replacement = fakeGadget('replacement', 'document.body.textContent = "recovered"')
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(loadedCode(container)).toContain('recovered'))
  })

  it('ignores an old bundle while its replacement is hidden', async () => {
    const oldBundle = deferred<UiBundle>()
    const first = fakeGadget('first', 'unused')
    first.getUiBundle.mockReturnValue(oldBundle.promise)
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })

    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" isVisible={false} />)
    })
    expect(replacement.getUiBundle).not.toHaveBeenCalled()

    await act(async () => {
      oldBundle.resolve({ jsCode: 'document.body.textContent = "stale"' })
      await oldBundle.promise
    })

    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" isVisible />)
    })
    await vi.waitFor(() => {
      expect(replacement.getUiBundle).toHaveBeenCalledOnce()
      expect(loadedCode(container)).toContain('replacement')
    })
    expect(loadedCode(container)).not.toContain('stale')
  })

  it('disposes a connection that resolves after the gadget client is replaced', async () => {
    const oldConnection = deferred<RpcStub<TestGadget>>()
    const first = fakeGadget(
      'first',
      'document.body.textContent = "first"',
      vi.fn(() => oldConnection.promise),
    )
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const firstIframe = container.querySelector('iframe')!
    dispatchIframeHandshake(firstIframe, new MessageChannel().port2)

    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBe(firstIframe))

    const disposed = vi.fn<() => void>()
    await act(async () => {
      oldConnection.resolve(
        new RpcStub(new TestGadgetTarget('stale', disposed)) as unknown as RpcStub<TestGadget>,
      )
      await oldConnection.promise
    })
    expect(disposed).toHaveBeenCalledOnce()

    const replacementChild = connectIframe(container.querySelector('iframe')!)
    await expect(replacementChild.read()).resolves.toBe('replacement')
  })

  it('ignores a handshake rejection from an iframe that was reloaded', async () => {
    const oldConnection = deferred<RpcStub<TestGadget>>()
    const connectToGadget = vi.fn<() => Promise<RpcStub<TestGadget>>>()
      .mockReturnValueOnce(oldConnection.promise)
      .mockResolvedValueOnce(
        new RpcStub(new TestGadgetTarget('reloaded')) as unknown as RpcStub<TestGadget>,
      )
    const gadget = fakeGadget(
      'initial',
      'document.body.textContent = "bundle"',
      connectToGadget,
    )
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={0} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const oldIframe = container.querySelector('iframe')!
    dispatchIframeHandshake(oldIframe, new MessageChannel().port2)

    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={1} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBe(oldIframe))

    await act(async () => {
      oldConnection.reject(new Error('old connection lost'))
      await oldConnection.promise.catch(() => {})
    })
    expect(container.querySelector('iframe')).not.toBeNull()

    const reloadedChild = connectIframe(container.querySelector('iframe')!)
    await expect(reloadedChild.read()).resolves.toBe('reloaded')
  })

  // Renders a gadget whose connections are `targets` in turn, all reached over one session as the
  // backend's gadgets are, so that what they throw arrives as Cap'n Web carries it. Returns its
  // frame's `gadget`.
  async function connectInTurn(targets: TestGadgetTarget[]) {
    class Backend extends RpcTarget {
      connect() {
        return targets.shift()!
      }
    }
    const { port1, port2 } = new MessageChannel()
    const served = newMessagePortRpcSession(port1, new Backend())
    const backend = newMessagePortRpcSession<{ connect(): TestGadget }>(port2)
    childSessions.push(served as unknown as RpcStub<TestFrameRoot>, backend as unknown as RpcStub<TestFrameRoot>)
    const connectToGadget = vi.fn<() => Promise<RpcStub<TestGadget>>>(
      async () => await backend.connect() as unknown as RpcStub<TestGadget>,
    )
    const gadget = fakeGadget('unused', 'document.body.textContent = "restartable"', connectToGadget)
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    // As the frame's runtime says that someone pressed the pointer or a key in it.
    const use = () => (childSessions.at(-1) as RpcStub<TestFrameRoot>).used()
    return { child, connectToGadget, iframe, use }
  }

  const RESTARTED = { message: 'Gadget restarted to test proposed changes.', gadgetRestart: true }

  it('connects again as the frame next calls, once a restart has cut the gadget off', async () => {
    const first = new RestartableGadgetTarget('first')
    const { child, connectToGadget, iframe, use } = await connectInTurn([first, new TestGadgetTarget('second')])
    await use()
    await expect(child.read()).resolves.toBe('first')

    first.restarted = true
    // The call that finds the stub dead fails, as the frame's code is told.
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    expect(connectToGadget).toHaveBeenCalledOnce()

    await expect(child.read()).resolves.toBe('second')
    expect(connectToGadget).toHaveBeenCalledTimes(2)
    expect(container.querySelector('iframe')).toBe(iframe)
  })

  it('leaves a frame nobody is using cut off, though its code goes on calling', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = new RestartableGadgetTarget('first')
    const { child, connectToGadget, use } = await connectInTurn([first, new TestGadgetTarget('second')])
    first.restarted = true
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    expect(connectToGadget).toHaveBeenCalledOnce()

    // Used ten seconds ago is no longer in use.
    await use()
    vi.setSystemTime(Date.now() + 10_000)
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    expect(connectToGadget).toHaveBeenCalledOnce()

    await use()
    await expect(child.read()).resolves.toBe('second')
  })

  it('waits before connecting again when the replacement is cut off soon after', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = new RestartableGadgetTarget('first')
    const second = new RestartableGadgetTarget('second')
    const { child, connectToGadget, use } = await connectInTurn([first, second, new TestGadgetTarget('third')])
    await use()
    first.restarted = true
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    await expect(child.read()).resolves.toBe('second')

    second.restarted = true
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    expect(connectToGadget).toHaveBeenCalledTimes(2)

    vi.setSystemTime(Date.now() + 1_000)
    await expect(child.read()).resolves.toBe('third')
    expect(connectToGadget).toHaveBeenCalledTimes(3)
  })

  it('keeps the replacement when a call still in flight on the old stub fails after it', async () => {
    const first = new RestartableGadgetTarget('first')
    const { child, connectToGadget, use } = await connectInTurn([first, new TestGadgetTarget('second')])
    await use()
    const slow = (child as unknown as { slow(): Promise<string> }).slow()
    await expect(child.read()).resolves.toBe('first')

    first.restarted = true
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    await expect(child.read()).resolves.toBe('second')

    first.inFlight.reject(restartError())
    await expect(failing(slow)).rejects.toMatchObject(RESTARTED)
    await expect(child.read()).resolves.toBe('second')
    expect(connectToGadget).toHaveBeenCalledTimes(2)
  })

  it('connects again though the frame only reads one field of each call\'s result', async () => {
    const first = new RestartableGadgetTarget('first')
    const { child, connectToGadget, use } = await connectInTurn([first, new RestartableGadgetTarget('second')])
    // The call itself is never waited for, so it never fails: only the read of its field does.
    const name = () => failing((child as unknown as { about(): { name: Promise<string> } }).about().name)
    await use()
    await expect(name()).resolves.toBe('first')

    first.restarted = true
    await expect(name()).rejects.toMatchObject(RESTARTED)
    await expect(name()).resolves.toBe('second')
    expect(connectToGadget).toHaveBeenCalledTimes(2)
  })

  it('keeps the replacement when a read still in flight on the old stub fails after the frame has called it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const first = new RestartableGadgetTarget('first')
    const { child, connectToGadget, use } = await connectInTurn([first, new TestGadgetTarget('second')])
    await use()
    // Only its field is waited for, so the call itself never fails.
    const slow = failing((child as unknown as { slowAbout(): { name: Promise<string> } }).slowAbout().name)
    await expect(child.read()).resolves.toBe('first')

    first.restarted = true
    await expect(failing(child.read())).rejects.toMatchObject(RESTARTED)
    await expect(child.read()).resolves.toBe('second')

    first.inFlight.resolve('late')
    await expect(slow).rejects.toMatchObject(RESTARTED)
    // However long after, with someone using the frame: the replacement was never cut off.
    vi.setSystemTime(Date.now() + 10_000)
    await use()
    await expect(child.read()).resolves.toBe('second')
    expect(connectToGadget).toHaveBeenCalledTimes(2)
  })

  it('lets the call that connects again read one field of its result, though another fails', async () => {
    const first = new RestartableGadgetTarget('first')
    const { child, connectToGadget, use } = await connectInTurn([first, new RestartableGadgetTarget('second')])
    const label = () => failing((child as unknown as { split(): { label: Promise<string> } }).split().label)
    await use()
    first.restarted = true
    await expect(label()).rejects.toMatchObject(RESTARTED)
    // This call is the one that connects again, and waits for the new stub.
    await expect(label()).resolves.toBe('second')
    expect(connectToGadget).toHaveBeenCalledTimes(2)
  })

  it('passes each result on as it is, so a field can be read though another fails', async () => {
    const { child } = await connectInTurn([new RestartableGadgetTarget('first')])
    const split = () => (child as unknown as { split(): { label: Promise<string> } & Promise<unknown> }).split()
    await expect(split().label).resolves.toBe('first')
    await expect(failing(split())).rejects.toThrow('An unrelated failure.')
  })

  it('loads the frame again when the head of the gadget shown moves', async () => {
    const gadget = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" head="a" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    expect(gadget.getUiBundle).toHaveBeenCalledOnce()

    // As when another chat's changes to it are accepted.
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" head="b" />)
    })
    await vi.waitFor(() => expect(gadget.getUiBundle).toHaveBeenCalledTimes(2))
    expect(container.querySelector('iframe')).not.toBe(iframe)
  })

  it('stays connected when a call fails for another reason', async () => {
    class FailingGadgetTarget extends TestGadgetTarget {
      read(): string {
        throw new Error('The gadget failed.')
      }
    }
    const { child, connectToGadget } = await connectInTurn([new FailingGadgetTarget('first')])
    await expect(failing(child.read())).rejects.toThrow('The gadget failed.')
    await expect(failing(child.read())).rejects.toThrow('The gadget failed.')
    expect(connectToGadget).toHaveBeenCalledOnce()
  })
})

// GadgetEditor auto-switches to the code tab only while this reports true, so a gadget whose UI
// is merely reloading must never report it.
describe('GadgetUI no-UI placeholder reporting', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('reports the placeholder only once a load confirms there is no UI, and retracts it', async () => {
    const gadget = fakeGadget('draft', 'document.body.textContent = "ui"')
    const noUi = deferred<UiBundle | null>()
    gadget.getUiBundle.mockReturnValueOnce(noUi.promise)
    const onNoUiChange = vi.fn<(showsNoUi: boolean) => void>()
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger}
        onNoUiChange={onNoUiChange} />,
    )

    await act(async () => render(0))
    expect(onNoUiChange).not.toHaveBeenCalled()

    await act(async () => {
      noUi.resolve(null)
      await noUi.promise
    })
    await vi.waitFor(() => expect(onNoUiChange).toHaveBeenLastCalledWith(true))

    await act(async () => render(1))
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    expect(onNoUiChange).toHaveBeenLastCalledWith(false)
  })

  it('retracts the placeholder as soon as a reload starts', async () => {
    const gadget = fakeGadget('draft', 'document.body.textContent = "ui"')
    gadget.getUiBundle.mockResolvedValueOnce(null)
    const onNoUiChange = vi.fn<(showsNoUi: boolean) => void>()
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger}
        onNoUiChange={onNoUiChange} />,
    )

    await act(async () => render(0))
    await vi.waitFor(() => expect(onNoUiChange).toHaveBeenLastCalledWith(true))

    const reload = deferred<UiBundle | null>()
    gadget.getUiBundle.mockReturnValueOnce(reload.promise)
    await act(async () => render(1))
    expect(onNoUiChange).toHaveBeenLastCalledWith(false)

    await act(async () => {
      reload.resolve({ jsCode: 'document.body.textContent = "ui v2"' })
      await reload.promise
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    expect(onNoUiChange).toHaveBeenLastCalledWith(false)
  })

  it('never reports the placeholder while an existing UI reloads', async () => {
    const gadget = fakeGadget('live', 'document.body.textContent = "ui"')
    const reload = deferred<UiBundle | null>()
    const onNoUiChange = vi.fn<(showsNoUi: boolean) => void>()
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger}
        onNoUiChange={onNoUiChange} />,
    )

    await act(async () => render(0))
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())

    gadget.getUiBundle.mockReturnValueOnce(reload.promise)
    await act(async () => render(1))
    await act(async () => {
      reload.resolve({ jsCode: 'document.body.textContent = "ui v2"' })
      await reload.promise
    })
    await vi.waitFor(() => expect(loadedCode(container)).toContain('v2'))
    expect(onNoUiChange).not.toHaveBeenCalled()
  })
})

describe('GadgetUI bundle errors and modules', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  // Renders a gadget serving `bundle`, returning the console the UI reports to.
  const renderBundle = async (bundle: UiBundle) => {
    const onConsoleLog = vi.fn<(log: ConsoleLogEvent) => void>()
    const gadget = fakeGadget('unused', bundle)
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" onConsoleLog={onConsoleLog} />)
    })
    return onConsoleLog
  }

  it('shows a failed load in place of the frame, reports it, and reloads on the next code change', async () => {
    const missingImport = 'client.js:1: "./missing.js" resolves to missing.js, which does not exist'
    const onConsoleLog = vi.fn<(log: ConsoleLogEvent) => void>()
    const gadget = fakeGadget('unused', 'document.body.textContent = "v1"')
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger} onConsoleLog={onConsoleLog} />,
    )
    await act(async () => render(0))
    await vi.waitFor(() => expect(loadedCode(container)).toContain('v1'))

    gadget.getUiBundle.mockRejectedValueOnce(new Error(missingImport))
    await act(async () => render(1))
    await vi.waitFor(() => expect(container.textContent).toContain(missingImport))
    expect(container.querySelector('iframe')).toBeNull()
    expect(onConsoleLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', message: [missingImport] }),
    )

    gadget.getUiBundle.mockResolvedValueOnce({ jsCode: 'document.body.textContent = "v2"' })
    await act(async () => render(2))
    await vi.waitFor(() => expect(loadedCode(container)).toContain('v2'))
  })

  // Browsers other than Chrome may name a module by its data: URL rather than its sourceURL.
  it('names the file of an error reported by data: URL', async () => {
    const onConsoleLog = await renderBundle({ modules: [
      { path: 'client.js', code: 'import "gadget:ui/list.js"' },
      { path: 'ui/list.js', code: 'setTimeout(() => {\n  throw new Error("boom")\n})' },
    ] })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!

    // As the frame's runtime reports it.
    const { port1, port2 } = new MessageChannel()
    using frame = newMessagePortRpcSession<TestFrameRoot>(port1)
    dispatchIframeHandshake(iframe, port2)
    await frame.reportConsole('error', ['Uncaught', 'Error: boom'],
        { url: importMapOf(iframe)['gadget:ui/list.js'], line: 2, column: 9 })

    expect(onConsoleLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', message: ['Uncaught', 'Error: boom', 'at ui/list.js:2:9'] }),
    )
  })

  it('loads a module whose path contains </script>', async () => {
    await renderBundle({ modules: [
      { path: 'client.js', code: 'import "gadget:</script>.js"' },
      { path: '</script>.js', code: 'document.body.textContent = "escaped"' },
    ] })

    await vi.waitFor(() => expect(loadedCode(container)).toContain('"escaped"'))
  })
})

describe('GadgetUI host', () => {
  let container: HTMLDivElement
  let root: Root
  const childSessions: RpcStub<TestFrameRoot>[] = []

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    for (const session of childSessions.splice(0)) session[Symbol.dispose]()
    await act(async () => root.unmount())
    container.remove()
  })

  // Renders the gadget and connects to it as the frame's runtime does, returning the host.
  async function renderHost(
      onOpenAgentChat?: (chatToken: string, signal: AbortSignal) => Promise<void>) {
    const gadget = fakeGadget('value', 'document.body.textContent = "ui"')
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px"
        onOpenAgentChat={onOpenAgentChat} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const { port1, port2 } = new MessageChannel()
    const frameRoot = newMessagePortRpcSession<TestFrameRoot>(port1)
    childSessions.push(frameRoot)
    dispatchIframeHandshake(container.querySelector('iframe')!, port2)
    await expect(frameRoot.gadget.read()).resolves.toBe('value')
    return frameRoot.host
  }

  it('hands openAgentChat() to the page with the token', async () => {
    const onOpenAgentChat = vi.fn<(chatToken: string, signal: AbortSignal) => Promise<void>>(async () => {})
    const host = await renderHost(onOpenAgentChat)

    await host.openAgentChat('tok-a')
    expect(onOpenAgentChat).toHaveBeenCalledWith('tok-a', expect.any(AbortSignal))
  })

  it('refuses a token that is not a string, and does nothing without a handler', async () => {
    const onOpenAgentChat = vi.fn<(chatToken: string, signal: AbortSignal) => Promise<void>>(async () => {})
    const host = await renderHost(onOpenAgentChat)
    await expect(host.openAgentChat(7)).rejects.toThrow('chatToken must be a string.')
    expect(onOpenAgentChat).not.toHaveBeenCalled()

    await act(async () => root.unmount())
    root = createRoot(container)
    const unhandled = await renderHost()
    await expect(unhandled.openAgentChat('tok-a')).resolves.toBeUndefined()
  })

  it("aborts a request still in progress once the frame's session ends", async () => {
    let signal!: AbortSignal
    const opened = deferred<void>()
    const host = await renderHost(async (_chatToken, requestSignal) => {
      signal = requestSignal
      await opened.promise
    })
    void host.openAgentChat('tok-a').catch(() => {})
    await vi.waitFor(() => expect(signal).toBeDefined())
    expect(signal.aborted).toBe(false)

    await act(async () => root.unmount())
    expect(signal.aborted).toBe(true)
    opened.resolve()
    root = createRoot(container)
  })

  it('aborts a request still in progress once the frame disposes its session', async () => {
    let signal!: AbortSignal
    const opened = deferred<void>()
    const host = await renderHost(async (_chatToken, requestSignal) => {
      signal = requestSignal
      await opened.promise
    })
    void host.openAgentChat('tok-a').catch(() => {})
    await vi.waitFor(() => expect(signal).toBeDefined())

    childSessions.pop()![Symbol.dispose]()
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
    opened.resolve()
  })

  it('aborts a request still in progress once a reload replaces its frame', async () => {
    let signal!: AbortSignal
    const opened = deferred<void>()
    const onOpenAgentChat = async (_chatToken: string, requestSignal: AbortSignal) => {
      signal = requestSignal
      await opened.promise
    }
    const gadget = fakeGadget('value', 'document.body.textContent = "ui"')
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger}
        onOpenAgentChat={onOpenAgentChat} />,
    )
    await act(async () => render(0))
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const { port1, port2 } = new MessageChannel()
    const frameRoot = newMessagePortRpcSession<TestFrameRoot>(port1)
    childSessions.push(frameRoot)
    dispatchIframeHandshake(iframe, port2)
    await expect(frameRoot.gadget.read()).resolves.toBe('value')
    void frameRoot.host.openAgentChat('tok-a').catch(() => {})
    await vi.waitFor(() => expect(signal).toBeDefined())

    // No new frame has connected yet, so only the replacement itself can end the request.
    await act(async () => render(1))
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBe(iframe))
    expect(signal.aborted).toBe(true)
    opened.resolve()
  })
})
