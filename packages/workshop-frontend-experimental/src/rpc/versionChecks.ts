import { VERSION_PATH } from '@gadgets/workshop-shared/api'

const FETCH_TIMEOUT_MS = 5_000

/**
 * What a new request reaches (`VERSION_PATH`), on the page's own origin as the connection is: the
 * version of the backend, and the build id of the app a fresh load gets. Each is undefined where
 * there is none, it is not said, or it could not be asked. Never rejects.
 */
export const fetchVersions = async (): Promise<{ backend?: string; assets?: string }> => {
  try {
    const response = await fetch(VERSION_PATH, { cache: 'no-store', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!response.ok) return {}
    const { version, assets } = await response.json() as { version?: unknown; assets?: unknown }
    return {
      backend: typeof version === 'string' ? version : undefined,
      assets: typeof assets === 'string' ? assets : undefined,
    }
  } catch {
    return {}
  }
}

/**
 * The `src` of a page's entry script, its first module script: Vite names it by a hash of its
 * content, so a new build has a new one.
 */
export const entryScriptOf = (page: Document): string | undefined =>
  page.querySelector('script[type="module"][src]')?.getAttribute('src') ?? undefined

/**
 * What this page runs and what a fresh load gets, by one measure: the build id where
 * `VERSION_PATH` says it (as the router does), otherwise the entry script of the page `/` serves
 * (as where the backend serves the pages itself, picking this app by the `cfos-ui` cookie). Either
 * is undefined where it cannot be told. Never rejects.
 */
export const fetchAppBuilds = async (): Promise<{ own?: string; latest?: string }> => {
  const { assets } = await fetchVersions()
  if (assets !== undefined) return { own: import.meta.env.ASSETS_BUILD_ID, latest: assets }
  try {
    // As a page load asks: the backend sends the new UI's page only to a request accepting HTML.
    const response = await fetch('/', {
      cache: 'no-store', headers: { Accept: 'text/html' }, signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
    if (!response.ok) return {}
    const page = new DOMParser().parseFromString(await response.text(), 'text/html')
    return { own: entryScriptOf(document), latest: entryScriptOf(page) }
  } catch {
    return {}
  }
}
