import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { VERSION_PATH } from '@gadgets/workshop-shared/api'
import { getBackendHost } from '../../connectHandoff'
import { accessSessionExpired, SIGN_IN_AGAIN_AFTER_MS, signInAgain } from './accessSession'

const reload = vi.fn<() => void>()

const answering = (answer: () => Promise<Partial<Response>>) => {
  const fetch = vi.fn<(input: string, init: RequestInit) => Promise<Partial<Response>>>(answer)
  vi.stubGlobal('fetch', fetch)
  return fetch
}

beforeEach(() => {
  reload.mockReset()
  vi.stubGlobal('window', { location: { protocol: 'https:', reload } })
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('accessSessionExpired', () => {
  it('asks as Access documents for a page’s own requests, following no redirect', async () => {
    const fetch = answering(async () => ({ status: 200, type: 'basic' }))
    await accessSessionExpired()
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(`https://${getBackendHost()}${VERSION_PATH}`)
    expect(new Headers(init.headers).get('X-Requested-With')).toBe('XMLHttpRequest')
    expect(init.redirect).toBe('manual')
  })

  it('is said by the 401 Access answers, or by a redirect it sends all the same', async () => {
    answering(async () => ({ status: 401, type: 'basic' }))
    expect(await accessSessionExpired()).toBe(true)
    answering(async () => ({ status: 0, type: 'opaqueredirect' }))
    expect(await accessSessionExpired()).toBe(true)
  })

  it('is not said by a server that answers, fails, or cannot be reached', async () => {
    answering(async () => ({ status: 200, type: 'basic' }))
    expect(await accessSessionExpired()).toBe(false)
    answering(async () => ({ status: 502, type: 'basic' }))
    expect(await accessSessionExpired()).toBe(false)
    answering(async () => {
      throw new TypeError('Failed to fetch')
    })
    expect(await accessSessionExpired()).toBe(false)
  })
})

describe('signInAgain', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    vi.stubGlobal('sessionStorage', {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
    })
  })

  it('reloads the page', () => {
    expect(signInAgain(1000)).toBe(true)
    expect(reload).toHaveBeenCalledOnce()
  })

  it('does not go again straight after, so a page still turned away cannot loop', () => {
    signInAgain(1000)
    expect(signInAgain(1000 + SIGN_IN_AGAIN_AFTER_MS - 1)).toBe(false)
    expect(reload).toHaveBeenCalledOnce()
    // The next day's.
    expect(signInAgain(1000 + SIGN_IN_AGAIN_AFTER_MS)).toBe(true)
    expect(reload).toHaveBeenCalledTimes(2)
  })

  it('stays where going cannot be recorded', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('no storage')
      },
    })
    expect(signInAgain(1000)).toBe(false)
    expect(reload).not.toHaveBeenCalled()
  })
})
