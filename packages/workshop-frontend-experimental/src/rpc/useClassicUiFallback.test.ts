import { afterEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_UI_FEATURE_FLAGS, NEXT_UI_VARIANT, UI_VARIANT_COOKIE } from '@gadgets/workshop-shared/feature-flags'
import { classicUiFallbackNeeded, switchToClassicUi } from './useClassicUiFallback'

const OFF = { ...DEFAULT_UI_FEATURE_FLAGS, 'workshop-frontend-experimental': false }
const ON = { ...DEFAULT_UI_FEATURE_FLAGS, 'workshop-frontend-experimental': true }
const COOKIES = `a=b; ${UI_VARIANT_COOKIE}=${NEXT_UI_VARIANT}; c=d`

describe('classicUiFallbackNeeded', () => {
  it('falls back once the flag is read as off and the cookie is set', () => {
    expect(classicUiFallbackNeeded({ flags: OFF, read: true }, COOKIES)).toBe(true)
  })

  it('stays while the flag is on', () => {
    expect(classicUiFallbackNeeded({ flags: ON, read: true }, COOKIES)).toBe(false)
  })

  it('stays when the flags could not be read, whatever their defaults', () => {
    expect(classicUiFallbackNeeded({ flags: OFF, read: false }, COOKIES)).toBe(false)
  })

  it('stays without the cookie, as on a preview', () => {
    expect(classicUiFallbackNeeded({ flags: OFF, read: true }, 'a=b')).toBe(false)
    expect(classicUiFallbackNeeded({ flags: OFF, read: true }, '')).toBe(false)
  })
})

describe('switchToClassicUi', () => {
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  const switchFrom = (pathname: string, search: string, hash: string) => {
    const replace = vi.fn<(url: string) => void>()
    const reload = vi.fn<() => void>()
    vi.stubGlobal('document', { cookie: '' })
    vi.stubGlobal('window', { location: { pathname, search, hash, replace, reload } })
    switchToClassicUi()
    return { url: replace.mock.calls[0]?.[0], reloaded: reload.mock.calls.length > 0 }
  }

  it('carries a share link’s key to the classic page, which redeems it from there', () => {
    expect(switchFrom('/workspace/ws1', '?open=0', '#share=k3y')).toEqual({ url: '/workspace/ws1?w=0#share=k3y', reloaded: false })
  })

  it('leaves any other fragment behind', () => {
    expect(switchFrom('/workspace/ws1', '?open=0', '#section')).toEqual({ url: '/workspace/ws1?w=0', reloaded: false })
  })

  it('loads the page again where the classic address is this one, which replacing only moves to its fragment', () => {
    expect(switchFrom('/workspace/ws1', '', '#share=k3y')).toEqual({ url: '/workspace/ws1#share=k3y', reloaded: true })
  })
})
