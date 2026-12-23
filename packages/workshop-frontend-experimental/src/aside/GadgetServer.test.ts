import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GadgetServer } from './GadgetServer'

// As the kernel fails a call when it restarts the gadget.
const restarted = () => Object.assign(new Error('Gadget restarted to test proposed changes.'), { gadgetRestart: true })

/** A call's result, as Cap'n Web gives it: a promise that says when it fails, without being awaited. */
const result = <T,>(promise: Promise<T>) => Object.assign(promise, { onRpcBroken: (callback: (error: unknown) => void) => void promise.catch(callback) })

type Stub = Disposable & { read(): Promise<number>; slow(): Promise<number>; fail(): Promise<never> }

const setUp = () => {
  const disposed: number[] = []
  // The stubs a restart has cut off, each by its number: numbered from 1, in the order connected.
  const cut = new Set<number>()
  // What settles each stub's slow(), a call still in flight.
  const slow = new Map<number, PromiseWithResolvers<number>>()
  let connected = 0
  const connect = vi.fn<() => Stub>(() => {
    const id = ++connected
    slow.set(id, Promise.withResolvers<number>())
    return {
      read: () => result(cut.has(id) ? Promise.reject(restarted()) : Promise.resolve(id)),
      slow: () => result(slow.get(id)!.promise),
      fail: () => result(Promise.reject(new Error('The gadget failed.'))),
      [Symbol.dispose]: () => void disposed.push(id),
    }
  })
  const server = new GadgetServer(connect)
  // The gadget, as the page calls it.
  const page = server.target as unknown as Stub
  /** A restart cuts off the stub connected, which the page's next call finds. */
  const restart = async () => {
    cut.add(connected)
    await expect(page.read()).rejects.toThrow('Gadget restarted')
  }
  return { server, page, connect, disposed, slow, restart }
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
    expect(disposed).toEqual([1])

    server[Symbol.dispose]()
    expect(disposed).toEqual([1, 2])
  })

  it('gives the page each call’s result as the stub gave it, to pipeline on', () => {
    const { page, slow } = setUp()
    expect(page.slow()).toBe(slow.get(1)!.promise)
  })

  it('connects no new one for a page nobody is using, which may call on its own', async () => {
    const { server, page, connect, restart } = setUp()
    await restart()
    await expect(page.read()).rejects.toThrow('Gadget restarted')
    expect(connect).toHaveBeenCalledTimes(1)

    // A press of the pointer or a key, and its calls for a while after.
    server.used()
    vi.advanceTimersByTime(9_999)
    expect(await page.read()).toBe(2)

    await restart()
    vi.advanceTimersByTime(10_000)
    await expect(page.read()).rejects.toThrow('Gadget restarted')
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('stays connected when a call fails any other way', async () => {
    const { server, page, connect } = setUp()
    server.used()
    await expect(page.fail()).rejects.toThrow('The gadget failed.')
    expect(await page.read()).toBe(1)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('keeps the new stub when a call still in flight on the old one fails after it was replaced', async () => {
    const { server, page, connect, slow, restart } = setUp()
    server.used()
    const inFlight = page.slow()
    await restart()
    expect(await page.read()).toBe(2)

    slow.get(1)!.reject(restarted())
    await expect(inFlight).rejects.toThrow('Gadget restarted')
    expect(await page.read()).toBe(2)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('takes a restart from what the page does with a call’s result too, which the call never hears of', async () => {
    const { server, page, connect } = setUp()
    server.used()
    // As a read of one field of the result: the call itself is never waited for.
    void page.slow()
    server.sent(restarted())
    expect(await page.read()).toBe(2)

    // Sent before the page has called the new stub, it came of one already replaced.
    server.sent(restarted())
    expect(await page.read()).toBe(2)
    expect(connect).toHaveBeenCalledTimes(2)
  })

  it('takes a restart once, though the call that failed heard it and the page is sent it', async () => {
    const { server, page, connect, slow, restart } = setUp()
    server.used()
    const inFlight = page.slow()
    await restart()
    expect(await page.read()).toBe(2)

    // The old stub's call fails late: heard as its own, the error is not taken for the new stub's
    // as it goes on to the page.
    const late = restarted()
    slow.get(1)!.reject(late)
    await expect(inFlight).rejects.toThrow('Gadget restarted')
    server.sent(late)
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
    await expect(page.read()).rejects.toThrow('Gadget restarted')
    wait(1)
    expect(await page.read()).toBe(3)

    await restart()
    wait(1_999)
    await expect(page.read()).rejects.toThrow('Gadget restarted')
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
    await expect(page.read()).rejects.toThrow('Gadget restarted')
    wait(1)
    expect(await page.read()).toBe(8)

    wait(30_000)
    await restart()
    expect(await page.read()).toBe(9)
  })

  it('connects no new one for a page that is to be replaced', async () => {
    const { server, page, connect, restart } = setUp()
    server.used()
    await restart()
    server.retire()
    await expect(page.read()).rejects.toThrow('Gadget restarted')
    expect(connect).toHaveBeenCalledTimes(1)
  })
})
