import { afterEach, expect, it, vi } from 'vitest'
import { VERSION_PATH } from '@gadgets/workshop-shared/api'
import { fetchAppBuilds } from './versionChecks'

const page = (entry: string) => `<!doctype html><html><head><script type="module" src="${entry}"></script></head></html>`

afterEach(() => {
  vi.unstubAllGlobals()
})

// The backend serving the pages itself names no build on VERSION_PATH, and sends this UI's page
// only to a request accepting HTML (`serveWorkshopPage`); anything else gets the old UI's.
it('compares against the page a fresh load of this UI gets, not the old UI’s', async () => {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === VERSION_PATH) return Response.json({ version: 'v1' })
    const html = new Headers(init?.headers).get('Accept')?.includes('text/html')
    return new Response(page(html ? '/next-assets/index-new.js' : '/assets/index-old.js'))
  }))

  expect((await fetchAppBuilds()).latest).toBe('/next-assets/index-new.js')
})
