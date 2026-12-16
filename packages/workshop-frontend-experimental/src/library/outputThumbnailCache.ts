/**
 * Bounded, account-scoped in-memory LRU cache for output thumbnail WebP bytes.
 *
 * Kept strictly in memory (never in Browser Cache API or localStorage) so private workspace
 * screenshots do not persist on shared computers across sign-out or Access re-authentication.
 * Object URLs are created and revoked per mounted card via `hooks/useObjectUrl.ts`, so LRU
 * eviction never invalidates an active `<img>`.
 */

const MAX_CACHED_THUMBNAILS = 100

const cache = new Map<string, Uint8Array>()

/** Stable cache key scoped to the signed-in user, output, logical digest, and color scheme. */
export const outputThumbnailCacheKey = (
  userId: string,
  workspaceId: string,
  workpieceId: number,
  digest: string,
  dark: boolean,
): string => `${userId}:${workspaceId}:${workpieceId}:${digest}:${dark ? 'd' : 'l'}`

/** Reads cached WebP bytes and refreshes recency; returns `undefined` on miss. */
export const getCachedOutputThumbnail = (key: string): Uint8Array | undefined => {
  const bytes = cache.get(key)
  if (!bytes) return undefined
  cache.delete(key)
  cache.set(key, bytes)
  return bytes
}

/** Inserts WebP bytes into the LRU, evicting the oldest entry past `MAX_CACHED_THUMBNAILS`. */
export const putCachedOutputThumbnail = (key: string, bytes: Uint8Array): void => {
  if (cache.has(key)) cache.delete(key)
  cache.set(key, bytes)
  if (cache.size > MAX_CACHED_THUMBNAILS) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

/** Drops cached entries for one output (used when shared cards leave view so re-entry rechecks auth). */
export const deleteCachedOutputThumbnail = (
  userId: string,
  workspaceId: string,
  workpieceId: number,
): void => {
  const prefix = `${userId}:${workspaceId}:${workpieceId}:`
  for (const key of cache.keys()) {
    if (key.startsWith(prefix)) cache.delete(key)
  }
}

/** Drops every cached thumbnail (called on sign-out, account switch, or RPC reconnect). */
export const clearOutputThumbnailCache = (): void => {
  cache.clear()
}
