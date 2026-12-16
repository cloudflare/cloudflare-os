import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { FOCUS_ADDRESS_WRITE_DELAY, FocusAddress } from './FocusAddress'

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

// An address that shows a write only once it is told to, as the router shows one a render later.
const setUp = (anchor?: string) => {
  const writes: (string | undefined)[] = []
  const address = new FocusAddress((written) => void writes.push(written), anchor)
  return { address, writes }
}

describe('FocusAddress', () => {
  it('writes a report at once, and only the last of a burst after it', () => {
    const { address, writes } = setUp()
    address.report('a')
    expect(writes).toEqual(['a'])
    address.report('b')
    address.report('c')
    expect(writes).toEqual(['a'])
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    expect(writes).toEqual(['a', 'c'])
    // That write holds the next in turn, and a report after a quiet spell is written at once.
    address.report('d')
    expect(writes).toEqual(['a', 'c'])
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY * 2)
    expect(writes).toEqual(['a', 'c', 'd'])
    address.report('e')
    expect(writes).toEqual(['a', 'c', 'd', 'e'])
  })

  it('takes its own write landing as nothing to go to, and the address set elsewhere as somewhere', () => {
    const { address } = setUp()
    address.report('a')
    expect(address.addressed('a')).toBe(false)
    expect(address.addressed('b')).toBe(true)
    // Unchanged, there is nothing to go to either.
    expect(address.addressed('b')).toBe(false)
    expect(address.addressed(undefined)).toBe(true)
  })

  it('takes the address set back to a spot the page reported on being sent there as somewhere to go, each time', () => {
    const { address } = setUp()
    for (const anchor of ['a', 'b', 'a', 'b']) {
      expect(address.addressed(anchor)).toBe(true)
      // The page reports the spot it was sent to, which leaves the address as it is.
      address.report(anchor)
      vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    }
  })

  it('takes a spot the page reported and left before the address showed it as somewhere to go', () => {
    const { address, writes } = setUp()
    address.report('a')
    address.report('b')
    address.report('c')
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    expect(writes).toEqual(['a', 'c'])
    expect(address.addressed('a')).toBe(false)
    expect(address.addressed('c')).toBe(false)
    // Never written, so a link to it is not a write of ours coming back.
    expect(address.addressed('b')).toBe(true)
  })

  it('takes the address catching up with its writes, or skipping to the last, as nothing to go to', () => {
    const slow = setUp()
    slow.address.report('a')
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    slow.address.report('b')
    expect(slow.address.addressed('a')).toBe(false)
    expect(slow.address.addressed('b')).toBe(false)

    const skipping = setUp()
    skipping.address.report('a')
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    skipping.address.report('b')
    expect(skipping.address.addressed('b')).toBe(false)
    // The one it skipped is not waited for: named later, it was set elsewhere.
    expect(skipping.address.addressed('a')).toBe(true)
  })

  it('lets the address set elsewhere, or cleared, win over a report waiting to be written', () => {
    for (const elsewhere of ['d', undefined]) {
      const { address, writes } = setUp('start')
      address.report('a')
      address.report('b')
      expect(address.addressed(elsewhere)).toBe(true)
      vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
      expect(writes).toEqual(['a'])
      // And the next report is not held back behind it.
      address.report('c')
      expect(writes).toEqual(['a', 'c'])
    }
  })

  it('lets the address set elsewhere back to an anchor it wrote before win over a report waiting to be written', () => {
    const { address, writes } = setUp()
    address.report('a')
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    address.addressed('a')
    address.addressed('d')
    // A write that leaves the address as it is, so nothing is expected back.
    address.report('d')
    address.report('c')
    expect(address.addressed('a')).toBe(true)
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    expect(writes).toEqual(['a', 'd'])
  })

  it('keeps a newer report waiting when its own earlier write lands', () => {
    const { address, writes } = setUp()
    address.report('a')
    address.report('b')
    address.addressed('a')
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    expect(writes).toEqual(['a', 'b'])
  })

  it('gives the latest anchor as the last report, ahead of the address', () => {
    const { address } = setUp('start')
    expect(address.latestAnchor()).toBe('start')
    address.report('a')
    expect(address.latestAnchor()).toBe('a')
    address.report('b')
    expect(address.latestAnchor()).toBe('b')
    address.report(undefined)
    expect(address.latestAnchor()).toBeUndefined()
  })

  it('clears the address when the page reports no spot, and leaves one that names none alone', () => {
    const none = setUp()
    none.address.report(undefined)
    expect(none.writes).toEqual([])

    const { address, writes } = setUp('a')
    address.report(undefined)
    expect(writes).toEqual([undefined])
  })

  it('clears the address when the page reports no spot before its own write of one has come back', () => {
    const { address, writes } = setUp()
    address.report('a')
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    address.report(undefined)
    expect(writes).toEqual(['a', undefined])
  })

  it('never lands what was waiting once it is stopped, nor takes a write from before as its own', () => {
    const { address, writes } = setUp()
    address.report('a')
    address.report('b')
    address.stop()
    vi.advanceTimersByTime(FOCUS_ADDRESS_WRITE_DELAY)
    expect(writes).toEqual(['a'])
    expect(address.addressed('a')).toBe(true)
  })
})
