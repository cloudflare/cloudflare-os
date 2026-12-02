import { describe, expect, it } from 'vitest'
import { DisclosureStore } from './DisclosureStore'
import { isThinkingShown, thinkingKeys, toggleThinking } from './thinkingShown'

const keys = thinkingKeys('reply')
const shown = (store: DisclosureStore, byDefault: boolean) => isThinkingShown({ has: store.isOpen }, keys, byDefault)

describe('thinkingShown', () => {
  it('starts out as Always show thinking says', () => {
    const store = new DisclosureStore()
    expect(shown(store, false)).toBe(false)
    expect(shown(store, true)).toBe(true)
  })

  it('keeps a trace that was opened open when Always show thinking is turned on', () => {
    const store = new DisclosureStore()
    toggleThinking(store, keys, false)
    expect(shown(store, false)).toBe(true)
    expect(shown(store, true)).toBe(true)
  })

  it('keeps a trace that was put away closed when Always show thinking is turned off and on again', () => {
    const store = new DisclosureStore()
    toggleThinking(store, keys, true)
    expect(shown(store, true)).toBe(false)
    expect(shown(store, false)).toBe(false)
    expect(shown(store, true)).toBe(false)
  })

  it('goes the other way from wherever it is, whatever the setting was when it was last chosen', () => {
    const store = new DisclosureStore()
    toggleThinking(store, keys, false)
    toggleThinking(store, keys, true)
    expect(shown(store, false)).toBe(false)
    expect(shown(store, true)).toBe(false)
    toggleThinking(store, keys, false)
    expect(shown(store, true)).toBe(true)
  })
})
