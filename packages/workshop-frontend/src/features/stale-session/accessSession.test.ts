// @ts-expect-error node builtin without @types/node
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { VERSION_PATH } from '@gadgets/workshop-shared/api'
import { getBackendHost } from '../../connectHandoff'
import { ACCESS_SIGNED_IN_PATH, accessSessionExpired, announceAccessSignIn, onAccessSignIn, openAccessSignIn } from './accessSession'

afterEach(() => {
  vi.unstubAllGlobals()
})

const answering = (answer: () => Promise<Partial<Response>>) => {
  const fetch = vi.fn<(input: string, init: RequestInit) => Promise<Partial<Response>>>(answer)
  vi.stubGlobal('fetch', fetch)
  vi.stubGlobal('window', { location: { protocol: 'https:' } })
  return fetch
}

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

const windowOpening = (...opened: Array<object | null>) => {
  const open = vi.fn<(url: string, target: string, features: string) => object | null>()
  for (const one of opened) open.mockReturnValueOnce(one)
  vi.stubGlobal('window', { open, location: { origin: 'https://app.example' } })
  return open
}
const popup = () => ({ opener: {} as object | null, close: vi.fn<() => void>(), location: { replace: vi.fn<(url: string) => void>() } })

describe('openAccessSignIn', () => {
  it('sends a window of its own, with no hold on this one, to the page signing in ends on', () => {
    const opened = popup()
    const open = windowOpening(opened)
    expect(openAccessSignIn()).toBe(true)
    expect(open).toHaveBeenCalledWith('', '_blank', expect.stringContaining('popup'))
    expect(opened.opener).toBeNull()
    expect(opened.location.replace).toHaveBeenCalledWith(`https://app.example${ACCESS_SIGNED_IN_PATH}`)
  })

  it('closes the one opened before, rather than leave it behind', () => {
    const [first, second] = [popup(), popup()]
    windowOpening(first, second)
    openAccessSignIn()
    openAccessSignIn()
    expect(first.close).toHaveBeenCalledOnce()
    expect(second.close).not.toHaveBeenCalled()
  })

  it('says so when the browser blocked it', () => {
    windowOpening(null)
    expect(openAccessSignIn()).toBe(false)
  })
})

describe('ACCESS_SIGNED_IN_PATH', () => {
  it('is where the page is routed', () => {
    const route = readFileSync(new URL('../../routes/signed-in.tsx', import.meta.url), 'utf8')
    expect(route).toContain(`createFileRoute('${ACCESS_SIGNED_IN_PATH}')`)
  })
})

describe('announceAccessSignIn', () => {
  it('is heard by whoever listens, until they stop', async () => {
    const heard = vi.fn<() => void>()
    const stop = onAccessSignIn(heard)
    announceAccessSignIn()
    await vi.waitFor(() => expect(heard).toHaveBeenCalledOnce())

    stop()
    announceAccessSignIn()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(heard).toHaveBeenCalledOnce()
  })
})
