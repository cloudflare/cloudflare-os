import { describe, expect, it, vi } from 'vitest'
import type { GadgetFocus } from '@gadgets/workshop-shared/api'
import { FocusRelay, type FocusKeeper } from './FocusRelay'
import type { NavigateStub } from './gadgetSandbox'

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

// A page's registration as its host is handed it: a stub, kept only as a copy of it.
const registration = (navigate: (anchor: string) => unknown) => {
  const disposed: string[] = []
  const make = (name: string): NavigateStub =>
    Object.assign((anchor: string) => navigate(anchor), { dup: () => make(`${name} copy`), [Symbol.dispose]: () => void disposed.push(name) })
  return { stub: make('stub'), disposed }
}

const setUp = (anchor?: string) => {
  const kept = { anchor }
  const reports: (GadgetFocus | null)[] = []
  const keeper: FocusKeeper & { onReset: ReturnType<typeof vi.fn<() => void>> } = {
    latestAnchor: () => kept.anchor,
    onReport: (focus) => void reports.push(focus),
    onReset: vi.fn<() => void>(),
  }
  const problems: string[] = []
  const relay = new FocusRelay((message) => void problems.push(message))
  relay.listen(keeper)
  return { relay, kept, keeper, reports, problems }
}

const settled = () => new Promise((resolve) => setTimeout(resolve))

describe('FocusRelay', () => {
  it('passes on what a page reports, to whoever keeps the spot, and to no one else', () => {
    const { relay, reports } = setUp()
    const page = relay.connect()
    page.reportFocus({ anchor: 'a', label: 'A' })
    page.reportFocus(null)
    expect(reports).toEqual([{ anchor: 'a', label: 'A' }, null])
    relay.listen(undefined)
    page.reportFocus({ anchor: 'b', label: 'B' })
    expect(reports).toHaveLength(2)
  })

  it('sends a page to the spot kept as it registers, which is settled only once the page is there', async () => {
    const { relay } = setUp('q3')
    const arrived = deferred<boolean>()
    const navigate = vi.fn<(anchor: string) => Promise<boolean>>(() => arrived.promise)
    let registered = false
    void relay.connect().onNavigate(registration(navigate).stub).then(() => (registered = true))
    await settled()
    expect(navigate).toHaveBeenCalledWith('q3')
    expect(registered).toBe(false)
    arrived.resolve(true)
    await settled()
    expect(registered).toBe(true)
  })

  it('sends a page nowhere as it registers with no spot kept, and to one set since, which what it reported no longer stands for', async () => {
    const { relay, keeper } = setUp()
    const navigate = vi.fn<(anchor: string) => boolean>(() => true)
    await relay.connect().onNavigate(registration(navigate).stub)
    expect(navigate).not.toHaveBeenCalled()
    relay.sendTo('q3')
    expect(keeper.onReset).toHaveBeenCalledTimes(1)
    await settled()
    expect(navigate).toHaveBeenCalledWith('q3')
  })

  it('keeps a copy of the registration, and lets it go when another replaces it and when the page goes', async () => {
    const { relay, keeper } = setUp()
    const first = registration(() => true)
    const second = registration(() => true)
    const page = relay.connect()
    await page.onNavigate(first.stub)
    await page.onNavigate(second.stub)
    // Only the copy is ours: the one handed in goes with its call.
    expect(first.disposed).toEqual(['stub copy'])
    relay.disconnect()
    expect(second.disposed).toEqual(['stub copy'])
    expect(keeper.onReset).toHaveBeenCalledTimes(1)
  })

  it('says nothing of a page that went with the gadget no longer being shown', async () => {
    const { relay, keeper } = setUp()
    const page = relay.connect()
    await page.onNavigate(registration(() => true).stub)
    relay.disconnect(true)
    expect(keeper.onReset).not.toHaveBeenCalled()
    // What it says from then on goes nowhere.
    page.reportFocus({ anchor: 'a', label: 'A' })
    relay.sendTo('q3')
    expect(keeper.onReset).not.toHaveBeenCalled()
  })

  it('sends one at a time, skipping one that another replaced while it waited', async () => {
    const { relay } = setUp()
    const calls: string[] = []
    const first = deferred<boolean>()
    const navigate = (anchor: string) => {
      calls.push(anchor)
      return anchor === 'a' ? first.promise : true
    }
    await relay.connect().onNavigate(registration(navigate).stub)
    relay.sendTo('a')
    await settled()
    relay.sendTo('b')
    relay.sendTo('c')
    await settled()
    expect(calls).toEqual(['a'])
    first.resolve(true)
    await settled()
    expect(calls).toEqual(['a', 'c'])
  })

  it('drops what a page reports of a spot it is about to leave, and takes it once nothing waits', async () => {
    const { relay, reports } = setUp()
    const first = deferred<boolean>()
    const page = relay.connect()
    await page.onNavigate(registration((anchor) => (anchor === 'a' ? first.promise : true)).stub)
    relay.sendTo('a')
    await settled()
    relay.sendTo('b')
    page.reportFocus({ anchor: 'a', label: 'A' })
    expect(reports).toEqual([])
    // The spot taken away again: the send under way goes on, and what it draws stays.
    relay.sendTo(undefined)
    page.reportFocus({ anchor: 'a', label: 'A' })
    expect(reports).toEqual([{ anchor: 'a', label: 'A' }])
  })

  it('clears a spot the page says no longer resolves', async () => {
    const { relay, reports } = setUp('gone')
    await relay.connect().onNavigate(registration(() => false).stub)
    expect(reports).toEqual([null])
  })

  it('takes anything but false as there, and lets go of what a page answers by mistake', async () => {
    const { relay, reports } = setUp('q3')
    const answer = { [Symbol.dispose]: vi.fn<() => void>() }
    await relay.connect().onNavigate(registration(() => answer).stub)
    expect(reports).toEqual([])
    expect(answer[Symbol.dispose]).toHaveBeenCalled()
  })

  it('says why a send failed, and clears the spot', async () => {
    const { relay, reports, problems } = setUp('q3')
    await relay.connect().onNavigate(registration(() => Promise.reject(new Error('No such sheet'))).stub)
    expect(reports).toEqual([null])
    expect(problems).toEqual(['host.onNavigate()\'s callback failed: No such sheet'])
  })

  it('leaves the spot where the page has reported since it was sent', async () => {
    const { relay, reports } = setUp()
    const answered = deferred<boolean>()
    const page = relay.connect()
    await page.onNavigate(registration(() => answered.promise).stub)
    relay.sendTo('a')
    await settled()
    page.reportFocus({ anchor: 'b', label: 'B' })
    answered.resolve(false)
    await settled()
    expect(reports).toEqual([{ anchor: 'b', label: 'B' }])
  })

  it('leaves the spot where the page sent there has been replaced, whose send fails with it', async () => {
    const { relay, reports, problems } = setUp('q3')
    const answered = deferred<boolean>()
    void relay.connect().onNavigate(registration(() => answered.promise).stub)
    await settled()
    // The new page is sent there in its turn.
    const navigate = vi.fn<(anchor: string) => boolean>(() => true)
    await relay.connect().onNavigate(registration(navigate).stub)
    answered.reject(new Error('The page was replaced'))
    await settled()
    expect(navigate).toHaveBeenCalledWith('q3')
    expect(reports).toEqual([])
    expect(problems).toEqual([])
  })
})
