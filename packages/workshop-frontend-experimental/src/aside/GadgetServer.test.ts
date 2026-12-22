import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GadgetServer } from './GadgetServer'

// As the kernel fails a call when it restarts the gadget.
const restarted = () => Object.assign(new Error('Gadget restarted to test proposed changes.'), { gadgetRestart: true })

const setUp = (mayConnect?: () => boolean) => {
  const disposed: number[] = []
  // Each stub is numbered, from 1, in the order it was connected.
  let connected = 0
  const connect = vi.fn<() => Disposable & { read(): number }>(() => {
    const id = ++connected
    return { read: () => id, [Symbol.dispose]: () => void disposed.push(id) }
  })
  const server = new GadgetServer(connect, mayConnect)
  // The gadget, as the page calls it.
  const page = server.target as unknown as { read(): number }
  return { server, page, connect, disposed }
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('GadgetServer', () => {
  it('gives the page’s calls to the stub connected, and to a new one once a restart has cut that off', () => {
    const { server, page, connect, disposed } = setUp()
    expect(page.read()).toBe(1)

    server.sent(restarted())
    // Not until the page calls.
    expect(connect).toHaveBeenCalledTimes(1)
    expect(page.read()).toBe(2)
    expect(page.read()).toBe(2)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(disposed).toEqual([1])

    server[Symbol.dispose]()
    expect(disposed).toEqual([1, 2])
  })

  it('stays connected when the page is sent any other error', () => {
    const { server, page, connect } = setUp()
    server.sent(new Error('The gadget failed.'))
    server.sent(Object.assign(new Error('Not the kernel’s.'), { gadgetRestart: 'yes' }))
    server.sent('Gadget restarted to test proposed changes.')
    expect(page.read()).toBe(1)
    expect(connect).toHaveBeenCalledTimes(1)
  })

  it('waits longer each time the new one is cut off again soon after, and not at all once it has lasted', () => {
    const { server, page } = setUp()
    server.sent(restarted())
    expect(page.read()).toBe(2)

    // Cut off again at once: something else is running the gadget, and is left a second, then two.
    server.sent(restarted())
    vi.advanceTimersByTime(999)
    expect(page.read()).toBe(2)
    vi.advanceTimersByTime(1)
    expect(page.read()).toBe(3)

    server.sent(restarted())
    vi.advanceTimersByTime(1_999)
    expect(page.read()).toBe(3)
    vi.advanceTimersByTime(1)
    expect(page.read()).toBe(4)

    // Ten seconds at the most.
    for (const id of [5, 6, 7]) {
      server.sent(restarted())
      vi.advanceTimersByTime(10_000)
      expect(page.read()).toBe(id)
    }
    server.sent(restarted())
    vi.advanceTimersByTime(9_999)
    expect(page.read()).toBe(7)
    vi.advanceTimersByTime(1)
    expect(page.read()).toBe(8)

    vi.advanceTimersByTime(30_000)
    server.sent(restarted())
    expect(page.read()).toBe(9)
  })

  it('connects no new one while it may not', () => {
    let may = false
    const { server, page } = setUp(() => may)
    server.sent(restarted())
    expect(page.read()).toBe(1)
    may = true
    expect(page.read()).toBe(2)
  })
})
