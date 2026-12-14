// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { StrictMode, act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Toasty, useKumoToastManager } from '@cloudflare/kumo'
import { VERSION_PATH } from '@gadgets/workshop-shared/api'
import { getBackendHost } from '../../connectHandoff'

const testState = vi.hoisted(() => ({ reload: vi.fn<() => void>() }))
vi.mock('./versionChecks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./versionChecks')>()),
  reloadPage: testState.reload,
}))

import { PageUpdateNotice } from './PageUpdateNotice'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  else testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
})

type ToastList = ReturnType<typeof useKumoToastManager>['toasts']

const OWN_BUILD = 'aaaa1111'

// Toasts render in a portal on the body, outside the test's container.
const button = (name: string) => {
  const match = [...document.body.querySelectorAll('button')]
    .find(candidate => candidate.textContent?.trim() === name)
  if (!match) throw new Error(`no ${name} button`)
  return match
}

const serving = (assets: unknown) => () => Promise.resolve(Response.json({ version: 'v1', assets }))

// A session check, as when the tab becomes visible, and the fetch it may start.
const sessionCheck = async () => {
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
}

describe('PageUpdateNotice', () => {
  let container: HTMLDivElement
  let root: Root
  let toasts: ToastList
  let answer: () => Promise<Response>
  const fetch = vi.fn<typeof globalThis.fetch>(async () => answer())

  const ToastProbe = () => {
    toasts = useKumoToastManager().toasts
    return null
  }
  const liveToasts = () => toasts.filter(toast => toast.transitionStatus !== 'ending')

  const render = async ({ mounted = true } = {}) => {
    await act(async () => {
      root.render(
        <StrictMode>
          <Toasty>
            {mounted && <PageUpdateNotice />}
            <ToastProbe />
          </Toasty>
        </StrictMode>,
      )
    })
  }

  beforeEach(() => {
    // jsdom has no animations, so a closed toast would leave the list at once. Holding every exit
    // animation open keeps it there as "ending", as a browser does for the length of the exit.
    Element.prototype.getAnimations = () => [{ finished: new Promise<never>(() => {}) } as unknown as Animation]
    vi.stubEnv('ASSETS_BUILD_ID', OWN_BUILD)
    vi.stubGlobal('fetch', fetch)
    fetch.mockClear()
    testState.reload.mockReset()
    answer = serving('bbbb2222')
    toasts = []
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(() => {
    act(() => root.unmount())
    container.remove()
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it('asks for the build id a fresh, uncached load of the page would serve', async () => {
    await render()
    await sessionCheck()

    expect(fetch).toHaveBeenCalledOnce()
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe(`${window.location.protocol}//${getBackendHost()}${VERSION_PATH}`)
    expect(init).toMatchObject({ cache: 'no-store' })
  })

  it('offers a reload, once, when a fresh load would serve a new frontend', async () => {
    await render()
    await sessionCheck()

    expect(liveToasts()).toHaveLength(1)
    expect(liveToasts()[0]).toMatchObject({
      title: 'Cloudflare OS was updated', description: 'Reload to use the new version.', timeout: 0,
    })

    await sessionCheck()
    expect(liveToasts()).toHaveLength(1)
    expect(toasts).toHaveLength(1)

    await act(async () => { button('Reload').click() })
    expect(testState.reload).toHaveBeenCalledOnce()
  })

  it('offers it again for a newer frontend still, replacing the earlier toast', async () => {
    await render()
    await sessionCheck()
    const first = liveToasts()[0]!.id

    answer = serving('cccc3333')
    await sessionCheck()
    expect(liveToasts()).toHaveLength(1)
    expect(liveToasts()[0]!.id).not.toBe(first)
  })

  it.each([
    ['the same frontend', serving(OWN_BUILD)],
    ['a frontend with no build id', serving(null)],
    ['a backend naming no build, serving a page with no entry script', () => Promise.resolve(Response.json({ version: 'v1' }))],
    ['an error status', () => Promise.resolve(Response.json({ version: 'v1', assets: 'x' }, { status: 503 }))],
    ['a failed request', () => Promise.reject(new TypeError('Failed to fetch'))],
  ])('shows nothing for %s', async (_name, next) => {
    answer = next
    await render()
    await sessionCheck()
    expect(fetch).toHaveBeenCalled()
    expect(toasts).toHaveLength(0)
  })

  describe('where VERSION_PATH names no build, as where the backend serves the pages', () => {
    const pageWith = (entry: string) =>
      `<!doctype html><html><head><script type="module" src="${entry}"></script></head></html>`
    const backendServing = (entry: string) => (url: string) =>
      url === '/' ? new Response(pageWith(entry)) : Response.json({ version: 'v1' })

    beforeEach(() => {
      document.head.innerHTML = '<script type="module" src="/assets/index-aaaa.js"></script>'
    })
    afterEach(() => {
      document.head.innerHTML = ''
    })

    it('offers a reload when a fresh load of / has another entry script', async () => {
      fetch.mockImplementation(async (url) => backendServing('/assets/index-bbbb.js')(String(url)))
      await render()
      await sessionCheck()
      expect(fetch.mock.calls.at(-1)).toMatchObject(['/', { cache: 'no-store' }])
      expect(liveToasts()).toHaveLength(1)
    })

    it('shows nothing when it has the same one', async () => {
      fetch.mockImplementation(async (url) => backendServing('/assets/index-aaaa.js')(String(url)))
      await render()
      await sessionCheck()
      expect(toasts).toHaveLength(0)
    })
  })

  it('does not check a page with no build id of its own, as outside a build', async () => {
    vi.unstubAllEnvs()
    await render()
    await sessionCheck()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('closes its toast when unmounted', async () => {
    await render()
    await sessionCheck()
    await render({ mounted: false })
    expect(liveToasts()).toHaveLength(0)
  })
})
