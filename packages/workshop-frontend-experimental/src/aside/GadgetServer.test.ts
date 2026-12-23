import { RpcStub, RpcTarget } from 'capnweb'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GadgetServer } from './GadgetServer'

// As the kernel fails a call when it restarts the gadget.
const restarted = () => Object.assign(new Error('Gadget restarted to test proposed changes.'), { gadgetRestart: true })

/** The gadget's server side, as one connection to it reaches it: numbered from 1, in the order connected. */
class Server extends RpcTarget {
  /** A restart has cut this connection off: its calls fail as the kernel fails them. */
  cut = false
  /** Lets slow() go on. */
  readonly go = Promise.withResolvers<void>()

  constructor(
    private readonly id: number,
    private readonly disposed: number[],
  ) {
    super()
  }

  read() {
    if (this.cut) throw restarted()
    return this.id
  }

  about() {
    return { id: this.read() }
  }

  async slow() {
    await this.go.promise
    return { id: this.read() }
  }

  fail() {
    throw new Error('The gadget failed.')
  }

  [Symbol.dispose]() {
    this.disposed.push(this.id)
  }
}

/** The gadget, as its page calls it: each call's result is Cap'n Web's, which can be read a field at a time. */
type Page = { read(): PromiseLike<number>; about(): { id: PromiseLike<number> }; slow(): { id: PromiseLike<number> }; fail(): PromiseLike<never> }

// A call waited for as a page waits for it. Cap'n Web's promise is callable, and `rejects` calls
// what is callable, which would be a call on the result rather than a wait for it.
const settled = <T,>(call: PromiseLike<T>) => Promise.resolve(call)

const setUp = () => {
  const disposed: number[] = []
  const servers: Server[] = []
  const connect = vi.fn<() => Disposable>(() => {
    servers.push(new Server(servers.length + 1, disposed))
    return new RpcStub(servers.at(-1)!)
  })
  const server = new GadgetServer(connect)
  const page = server.target as unknown as Page
  /** A restart cuts off the connection made last, which the page's next call finds. */
  const restart = async () => {
    servers.at(-1)!.cut = true
    await expect(settled(page.read())).rejects.toThrow('Gadget restarted')
  }
  return { server, page, connect, disposed, servers, restart }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('GadgetServer', () => {
  it('makes the page’s calls on the stub connected, and on a new one once a restart has cut that off', async () => {
    const { server, page, connect, disposed, restart } = setUp()
    server.used()
    expect(await page.read()).toBe(1)

    await restart()
    // Not until the page calls again.
    expect(connect).toHaveBeenCalledTimes(1)
    expect(await page.read()).toBe(2)
    expect(await page.read()).toBe(2)
    expect(connect).toHaveBeenCalledTimes(2)

    server[Symbol.dispose]()
    await vi.waitFor(() => expect(disposed.toSorted()).toEqual([1, 2]))
  })

  it('gives the page each call’s result as it came, so that it can read one field of it', async () => {
    const { server, page, connect, servers } = setUp()
    server.used()
    expect(await page.about().id).toBe(1)

    // The read of the field fails, though the call itself is never waited for.
    servers[0]!.cut = true
    await expect(settled(page.about().id)).rejects.toThrow('Gadget restarted')
    expect(await page.about().id).toBe(2)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('connects no new one for a page nobody is using, which may call on its own', async () => {
    const { server, page, connect, restart } = setUp()
    await restart()
    await expect(settled(page.read())).rejects.toThrow('Gadget restarted')
    expect(connect).toHaveBeenCalledTimes(1)

    // A press of the pointer or a key, and its calls for a while after.
    server.used()
    vi.advanceTimersByTime(9_999)
    expect(await page.read()).toBe(2)

    await restart()
    vi.advanceTimersByTime(10_000)
    await expect(settled(page.read())).rejects.toThrow('Gadget restarted')
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('stays connected when a call fails any other way', async () => {
    const { server, page, connect } = setUp()
    server.used()
    await expect(settled(page.fail())).rejects.toThrow('The gadget failed.')
    expect(await page.read()).toBe(1)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('keeps the new stub when a read still in flight on the old one fails after the page has called it', async () => {
    const { server, page, connect, servers, restart } = setUp()
    server.used()
    const inFlight = settled(page.slow().id)
    await restart()
    expect(await page.read()).toBe(2)

    servers[0]!.go.resolve()
    await expect(inFlight).rejects.toThrow('Gadget restarted')
    // However long after, with someone using the page: the new stub was never cut off.
    vi.advanceTimersByTime(10_000)
    server.used()
    expect(await page.read()).toBe(2)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('waits longer each time the new one is cut off again soon after, and not at all once it has lasted', async () => {
    const { server, page, restart } = setUp()
    /** Time passes, with someone still using the page. */
    const wait = (ms: number) => {
      vi.advanceTimersByTime(ms)
      server.used()
    }
    server.used()
    await restart()
    expect(await page.read()).toBe(2)

    // Cut off again at once: something else is running the gadget, and is left a second, then two.
    await restart()
    wait(999)
    await expect(settled(page.read())).rejects.toThrow('Gadget restarted')
    wait(1)
    expect(await page.read()).toBe(3)

    await restart()
    wait(1_999)
    await expect(settled(page.read())).rejects.toThrow('Gadget restarted')
    wait(1)
    expect(await page.read()).toBe(4)

    // Ten seconds at the most.
    for (const id of [5, 6, 7]) {
      await restart()
      wait(10_000)
      expect(await page.read()).toBe(id)
    }
    await restart()
    wait(9_999)
    await expect(settled(page.read())).rejects.toThrow('Gadget restarted')
    wait(1)
    expect(await page.read()).toBe(8)

    wait(30_000)
    await restart()
    expect(await page.read()).toBe(9)
  })

  it('lets a stub go once the one after it has been replaced too', async () => {
    const { server, page, disposed, restart } = setUp()
    server.used()
    await restart()
    expect(await page.read()).toBe(2)
    // Kept, for what it may still have in flight.
    expect(disposed).toEqual([])

    vi.advanceTimersByTime(30_000)
    server.used()
    await restart()
    expect(await page.read()).toBe(3)
    await vi.waitFor(() => expect(disposed).toEqual([1]))
  })

  it('connects no new one for a page that is to be replaced', async () => {
    const { server, page, connect, restart } = setUp()
    server.used()
    await restart()
    server.retire()
    await expect(settled(page.read())).rejects.toThrow('Gadget restarted')
    expect(connect).toHaveBeenCalledTimes(1)
  })
})
