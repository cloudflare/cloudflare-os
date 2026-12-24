import { afterEach, describe, expect, it, vi } from 'vitest'
import { passFocus, takeFocus } from './focusHandoff'

describe('focus hand-off', () => {
  afterEach(() => vi.useRealTimers())

  it('is taken once, by the control it was handed to', () => {
    passFocus('library')
    expect(takeFocus('library-button')).toBe(false)
    expect(takeFocus('library')).toBe(true)
    expect(takeFocus('library')).toBe(false)
  })

  it('is not taken once it has lapsed', () => {
    vi.useFakeTimers()
    passFocus('library')
    vi.advanceTimersByTime(1500)
    expect(takeFocus('library')).toBe(false)
  })
})
