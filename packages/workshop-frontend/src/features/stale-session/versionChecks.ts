import { VERSION_PATH } from '@gadgets/workshop-shared/api'
import { getBackendHost } from '../../connectHandoff'

const FETCH_TIMEOUT_MS = 5_000

/**
 * What new requests reach (see VERSION_PATH): the version id of the backend, and the build id of
 * the frontend a fresh load serves. Each is undefined where there is none, it is not said, or the
 * request fails. Never rejects.
 */
export const fetchVersions = async (): Promise<{ backend?: string; assets?: string }> => {
  try {
    const response = await fetch(`${window.location.protocol}//${getBackendHost()}${VERSION_PATH}`, {
      cache: 'no-store',
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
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
 * content, so a new frontend build has a new one.
 */
export const entryScriptOf = (page: Document): string | undefined =>
  page.querySelector('script[type="module"][src]')?.getAttribute('src') ?? undefined

/**
 * What this page runs and what a fresh load would serve, by one measure: the build id where
 * VERSION_PATH says it (as the router does), otherwise the entry script of the page `/` serves
 * (as where the backend serves the pages itself). Either is undefined where it cannot be told.
 * Never rejects.
 */
export const fetchFrontendBuilds = async (): Promise<{ own?: string; latest?: string }> => {
  const { assets } = await fetchVersions()
  if (assets !== undefined) return { own: import.meta.env.ASSETS_BUILD_ID, latest: assets }
  try {
    const response = await fetch('/', { cache: 'no-store', signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    if (!response.ok) return {}
    const page = new DOMParser().parseFromString(await response.text(), 'text/html')
    return { own: entryScriptOf(document), latest: entryScriptOf(page) }
  } catch {
    return {}
  }
}

/** Reloads the page, picking up the newest frontend. */
export const reloadPage = () => window.location.reload()
