import { useCallback, useEffect, useRef, useState } from 'react'
import { MAX_OUTPUT_THUMBNAIL_TARGETS, type OutputSummary, type OutputThumbnail, type OutputThumbnailTarget } from '@gadgets/workshop-shared/api'
import { scrollRoot } from '@/blocks/file-preview/scrollRoot'
import { useApi } from '@/rpc/ApiContext'
import { outputKey } from './libraryList'
import {
  clearOutputThumbnailCache,
  deleteCachedOutputThumbnail,
  getCachedOutputThumbnail,
  outputThumbnailCacheKey,
  putCachedOutputThumbnail,
} from './outputThumbnailCache'

const MAX_CONCURRENT_FETCHES = 4
const MIN_RETRY_MS = 2_000
const MAX_RETRY_MS = 60_000
const SHARED_REVALIDATE_MS = 30_000
const MAX_SHARED_POLLS = 12
const MAX_FETCH_RETRIES = 3
const FETCH_RETRY_BASE_MS = 3_000
const VIEWPORT_MARGIN = '200px'

const readDocumentDarkMode = (): boolean => {
  if (typeof document === 'undefined') return false
  const explicit = document.documentElement.getAttribute('data-mode')
  if (explicit === 'dark') return true
  if (explicit === 'light') return false
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-color-scheme: dark)').matches === true
}

/** One shared dark-mode subscription for the whole Library page (never one MutationObserver per card). */
const useDocumentDarkMode = (): boolean => {
  const [dark, setDark] = useState(readDocumentDarkMode)
  useEffect(() => {
    const sync = () => setDark(readDocumentDarkMode())
    const observer = new MutationObserver(sync)
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-mode'] })
    const media = window.matchMedia?.('(prefers-color-scheme: dark)')
    media?.addEventListener('change', sync)
    sync()
    return () => {
      observer.disconnect()
      media?.removeEventListener('change', sync)
    }
  }, [])
  return dark
}

export type LibraryThumbnails = {
  /** Cached WebP bytes ready for `useObjectUrl`, or `undefined` while loading / unavailable. */
  bytesOf: (output: OutputSummary) => Uint8Array | undefined
  /** Ref callback attached to each rendered card so one shared IntersectionObserver tracks visibility. */
  observeCard: (output: OutputSummary) => (element: HTMLElement | null) => void
}

/**
 * Demand-driven visual thumbnail loader for Library cards (`LibraryPane`).
 *
 * - Inactive when `enabled` is false (List mode does zero RPCs and zero captures).
 * - Uses one shared IntersectionObserver (200px margin around the nearest scroller) and one shared
 *   theme observer across the entire page.
 * - Owned cards with a fresh `OutputSummary.thumbnail` fetch bytes directly (0 Overseer wakes).
 * - Missing/stale owned cards and all visible shared cards batch into `resolveOutputThumbnails()`
 *   and poll per server-provided `retryAfterMs` while pending and visible.
 * - Caps concurrent `getOutputThumbnail()` RPCs and clears memory state on user change or reconnect.
 */
export const useLibraryThumbnails = ({
  outputs,
  enabled,
}: {
  outputs: readonly OutputSummary[]
  enabled: boolean
}): LibraryThumbnails => {
  const { api, user, reconnecting } = useApi()
  const dark = useDocumentDarkMode()

  // Incrementing version triggers a re-render when bytes land in the memory LRU or shared metadata updates.
  const [, setVersion] = useState(0)
  const bump = useCallback(() => setVersion(v => v + 1), [])

  // Account & connection scope: clear stale memory bytes and in-flight completions on switch/reconnect.
  const sessionScopeRef = useRef(0)
  const sharedMetaRef = useRef(new Map<string, OutputThumbnail>())
  // Tracks the last signature already resolved per visible card so re-renders with new OutputSummary
  // array identities do not re-trigger resolves, while scrolling away/back or new staleness does.
  const resolvedSignatureRef = useRef(new Map<string, string>())
  // Global monotonic epoch counter so removing and re-adding an output can never reuse an old epoch.
  const nextVisibilityEpochRef = useRef(1)
  const visibilityEpochRef = useRef(new Map<string, number>())
  const nextResolveSeqRef = useRef(1)
  const latestResolveSeqRef = useRef(new Map<string, number>())
  const sharedPollCountsRef = useRef(new Map<string, number>())
  const pendingTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const fetchRetryCountsRef = useRef(new Map<string, number>())
  const fetchRetryTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>())
  const inFlightKeysRef = useRef(new Set<string>())
  const fetchQueueRef = useRef<Array<{
    outputKey: string
    cacheKey: string
    inFlightKey: string
    workspaceId: string
    workpieceId: number
    digest: string
    wantDark: boolean
    scope: number
    /** Present on shared cards so late completions from a prior visibility period are discarded. */
    visibilityEpoch?: number
  }>>([])
  const activeFetchesRef = useRef(0)
  const outputsByKeyRef = useRef(new Map<string, OutputSummary>())
  const visibleKeysRef = useRef(new Set<string>())
  const elementsByKeyRef = useRef(new Map<string, HTMLElement>())
  const keysByElementRef = useRef(new WeakMap<Element, string>())
  const observersByRootRef = useRef(new Map<Element | null, IntersectionObserver>())
  const refCallbacksRef = useRef(new Map<string, (el: HTMLElement | null) => void>())
  const resolveBatchQueuedRef = useRef(false)
  const pendingResolveKeysRef = useRef(new Set<string>())
  const enabledRef = useRef(enabled)
  enabledRef.current = enabled
  const darkRef = useRef(dark)
  darkRef.current = dark
  const userIdRef = useRef(user.id)
  userIdRef.current = user.id
  const apiRef = useRef(api)
  apiRef.current = api
  const reconnectingRef = useRef(reconnecting)
  reconnectingRef.current = reconnecting

  // Keep current outputs indexed and prune state for removed outputs. Because
  // `nextVisibilityEpochRef` is globally monotonic (starting at 1), deleting a removed key
  // guarantees neither the absent state (0) nor any later re-entry can ever match an earlier epoch.
  const prevByKey = outputsByKeyRef.current
  const nextByKey = new Map<string, OutputSummary>()
  for (const output of outputs) nextByKey.set(outputKey(output), output)
  outputsByKeyRef.current = nextByKey
  for (const key of Array.from(visibilityEpochRef.current.keys())) {
    if (!nextByKey.has(key)) {
      const removed = prevByKey.get(key)
      if (removed?.owner && user?.id) {
        deleteCachedOutputThumbnail(user.id, removed.workspaceId, removed.workpieceId)
      }
      visibleKeysRef.current.delete(key)
      sharedMetaRef.current.delete(key)
      resolvedSignatureRef.current.delete(key)
      visibilityEpochRef.current.delete(key)
      latestResolveSeqRef.current.delete(key)
      sharedPollCountsRef.current.delete(key)
      refCallbacksRef.current.delete(key)
      const timer = pendingTimersRef.current.get(key)
      if (timer) {
        clearTimeout(timer)
        pendingTimersRef.current.delete(key)
      }
    }
  }

  // Clear session-scoped state on account switch, connection replacement, reconnect, or List mode.
  const prevUserIdRef = useRef(user.id)
  const prevApiRef = useRef(api)
  useEffect(() => {
    const accountChanged = prevUserIdRef.current !== user.id
    const apiChanged = prevApiRef.current !== api
    if (!accountChanged && !apiChanged && !reconnecting && enabled) return
    prevUserIdRef.current = user.id
    prevApiRef.current = api
    sessionScopeRef.current += 1
    if (accountChanged || apiChanged || reconnecting) {
      clearOutputThumbnailCache()
    }
    // Drop shared metadata AND shared cached bytes when leaving Cards mode so re-entering always
    // runs the server's last-handoff authorization check in getOutputThumbnail() before showing pixels.
    if (sharedMetaRef.current.size > 0) {
      for (const sharedKey of sharedMetaRef.current.keys()) {
        const out = outputsByKeyRef.current.get(sharedKey)
        if (out && user?.id) deleteCachedOutputThumbnail(user.id, out.workspaceId, out.workpieceId)
      }
      sharedMetaRef.current.clear()
      bump()
    }
    resolvedSignatureRef.current.clear()
    sharedPollCountsRef.current.clear()
    fetchRetryCountsRef.current.clear()
    inFlightKeysRef.current.clear()
    fetchQueueRef.current = []
    pendingResolveKeysRef.current.clear()
    for (const timer of pendingTimersRef.current.values()) clearTimeout(timer)
    pendingTimersRef.current.clear()
    for (const timer of fetchRetryTimersRef.current.values()) clearTimeout(timer)
    fetchRetryTimersRef.current.clear()
    bump()
  }, [api, user.id, reconnecting, enabled, bump])

  // Clean up observers and timers on unmount.
  useEffect(() => {
    return () => {
      sessionScopeRef.current += 1
      for (const timer of pendingTimersRef.current.values()) clearTimeout(timer)
      pendingTimersRef.current.clear()
      for (const timer of fetchRetryTimersRef.current.values()) clearTimeout(timer)
      fetchRetryTimersRef.current.clear()
      for (const observer of observersByRootRef.current.values()) observer.disconnect()
      observersByRootRef.current.clear()
    }
  }, [])

  const metaFor = useCallback((output: OutputSummary): OutputThumbnail | undefined => {
    if (output.owner) return sharedMetaRef.current.get(outputKey(output))
    return output.thumbnail
  }, [])

  const drainFetchQueue = useCallback(() => {
    while (activeFetchesRef.current < MAX_CONCURRENT_FETCHES && fetchQueueRef.current.length > 0) {
      const next = fetchQueueRef.current.shift()!
      const staleEpoch = next.visibilityEpoch !== undefined &&
        (visibilityEpochRef.current.get(next.outputKey) ?? 0) !== next.visibilityEpoch
      if (
        !enabledRef.current ||
        next.scope !== sessionScopeRef.current ||
        reconnectingRef.current ||
        !visibleKeysRef.current.has(next.outputKey) ||
        staleEpoch
      ) {
        inFlightKeysRef.current.delete(next.inFlightKey)
        continue
      }
      if (getCachedOutputThumbnail(next.cacheKey)) {
        inFlightKeysRef.current.delete(next.inFlightKey)
        continue
      }
      activeFetchesRef.current += 1
      const rpcPromise = apiRef.current.getOutputThumbnail(
        next.workspaceId,
        next.workpieceId,
        next.digest,
        next.wantDark,
      )
      let retryAfterSettle = false
      // Keep the dedupe key held until the underlying RPC actually settles so timed-out calls
      // cannot pile up duplicate backend reads; if a scheduled retry fired while still in flight,
      // resume it immediately once the outstanding call finishes.
      void rpcPromise.finally(() => {
        inFlightKeysRef.current.delete(next.inFlightKey)
        if (!retryAfterSettle) return
        retryAfterSettle = false
        if (
          next.scope !== sessionScopeRef.current ||
          !enabledRef.current ||
          reconnectingRef.current ||
          !visibleKeysRef.current.has(next.outputKey) ||
          (next.visibilityEpoch !== undefined &&
            (visibilityEpochRef.current.get(next.outputKey) ?? 0) !== next.visibilityEpoch)
        ) return
        const currentOutput = outputsByKeyRef.current.get(next.outputKey)
        if (!currentOutput) return
        const currentMeta = metaFor(currentOutput)
        if (!currentMeta || currentMeta.digest !== next.digest) return
        if (getCachedOutputThumbnail(next.cacheKey) || inFlightKeysRef.current.has(next.inFlightKey)) return
        inFlightKeysRef.current.add(next.inFlightKey)
        fetchQueueRef.current.push(next)
        drainFetchQueue()
      }).catch(() => {})
      void (async () => {
        let fetchTimer: ReturnType<typeof setTimeout> | undefined
        try {
          const bytes = await Promise.race([
            rpcPromise,
            new Promise<never>((_, reject) => {
              fetchTimer = setTimeout(() => reject(new Error('Thumbnail byte fetch timed out')), 10_000)
            }),
          ])
          if (next.scope !== sessionScopeRef.current) return
          if (
            next.visibilityEpoch !== undefined &&
            (visibilityEpochRef.current.get(next.outputKey) ?? 0) !== next.visibilityEpoch
          ) {
            return
          }
          if (bytes && bytes.byteLength > 0) {
            fetchRetryCountsRef.current.delete(next.cacheKey)
            putCachedOutputThumbnail(next.cacheKey, bytes)
            bump()
          }
        } catch {
          // Retry transient byte-read failures for visible cards with bounded exponential backoff.
          const stillSameEpoch = next.visibilityEpoch === undefined ||
            (visibilityEpochRef.current.get(next.outputKey) ?? 0) === next.visibilityEpoch
          if (
            next.scope === sessionScopeRef.current &&
            enabledRef.current &&
            !reconnectingRef.current &&
            visibleKeysRef.current.has(next.outputKey) &&
            stillSameEpoch
          ) {
            const attempt = (fetchRetryCountsRef.current.get(next.cacheKey) ?? 0) + 1
            if (attempt <= MAX_FETCH_RETRIES) {
              fetchRetryCountsRef.current.set(next.cacheKey, attempt)
              clearTimeout(fetchRetryTimersRef.current.get(next.cacheKey))
              const delay = FETCH_RETRY_BASE_MS * (2 ** (attempt - 1))
              const timer = setTimeout(() => {
                fetchRetryTimersRef.current.delete(next.cacheKey)
                if (
                  next.scope !== sessionScopeRef.current ||
                  !enabledRef.current ||
                  reconnectingRef.current ||
                  !visibleKeysRef.current.has(next.outputKey) ||
                  (next.visibilityEpoch !== undefined &&
                    (visibilityEpochRef.current.get(next.outputKey) ?? 0) !== next.visibilityEpoch)
                ) return
                const currentOutput = outputsByKeyRef.current.get(next.outputKey)
                if (!currentOutput) return
                const currentMeta = metaFor(currentOutput)
                if (!currentMeta || currentMeta.digest !== next.digest) return
                if (getCachedOutputThumbnail(next.cacheKey)) return
                if (inFlightKeysRef.current.has(next.inFlightKey)) {
                  retryAfterSettle = true
                  return
                }
                inFlightKeysRef.current.add(next.inFlightKey)
                fetchQueueRef.current.push(next)
                drainFetchQueue()
              }, delay)
              fetchRetryTimersRef.current.set(next.cacheKey, timer)
            }
          }
        } finally {
          clearTimeout(fetchTimer)
          activeFetchesRef.current -= 1
          drainFetchQueue()
        }
      })()
    }
  }, [bump])

  const enqueueFetch = useCallback((output: OutputSummary, meta: OutputThumbnail) => {
    if (!enabledRef.current || reconnectingRef.current) return
    const key = outputKey(output)
    const wantDark = darkRef.current && Boolean(meta.hasDark)
    const cacheKey = outputThumbnailCacheKey(
      userIdRef.current,
      output.workspaceId,
      output.workpieceId,
      meta.digest,
      wantDark,
    )
    const visibilityEpoch = output.owner ? (visibilityEpochRef.current.get(key) ?? 0) : undefined
    const inFlightKey = visibilityEpoch !== undefined ? `${cacheKey}:e${visibilityEpoch}` : cacheKey
    if (getCachedOutputThumbnail(cacheKey) || inFlightKeysRef.current.has(inFlightKey)) return
    inFlightKeysRef.current.add(inFlightKey)
    fetchQueueRef.current.push({
      outputKey: key,
      cacheKey,
      inFlightKey,
      workspaceId: output.workspaceId,
      workpieceId: output.workpieceId,
      digest: meta.digest,
      wantDark,
      scope: sessionScopeRef.current,
      visibilityEpoch,
    })
    drainFetchQueue()
  }, [drainFetchQueue])

  const flushResolveBatch = useCallback(() => {
    resolveBatchQueuedRef.current = false
    if (!enabledRef.current || reconnectingRef.current) {
      pendingResolveKeysRef.current.clear()
      return
    }
    const keys = Array.from(pendingResolveKeysRef.current)
    pendingResolveKeysRef.current.clear()
    if (keys.length === 0) return

    const scope = sessionScopeRef.current
    for (let i = 0; i < keys.length; i += MAX_OUTPUT_THUMBNAIL_TARGETS) {
      const sliceKeys = keys.slice(i, i + MAX_OUTPUT_THUMBNAIL_TARGETS)
      const targets: OutputThumbnailTarget[] = []
      const targetEpochs = new Map<string, number>()
      const targetSeqs = new Map<string, number>()
      for (const key of sliceKeys) {
        const output = outputsByKeyRef.current.get(key)
        if (!output) continue
        targets.push({ workspaceId: output.workspaceId, workpieceId: output.workpieceId })
        targetEpochs.set(key, visibilityEpochRef.current.get(key) ?? 0)
        const seq = nextResolveSeqRef.current++
        latestResolveSeqRef.current.set(key, seq)
        targetSeqs.set(key, seq)
      }
      if (targets.length === 0) continue

      void (async () => {
        try {
          const statuses = await apiRef.current.resolveOutputThumbnails(targets)
          if (scope !== sessionScopeRef.current || !enabledRef.current) return
          let sharedChanged = false
          for (const status of statuses) {
            const key = outputKey(status)
            const output = outputsByKeyRef.current.get(key)
            if (!output) continue
            // Discard completions from a prior visibility epoch or superseded overlapping resolve.
            if (
              (visibilityEpochRef.current.get(key) ?? 0) !== targetEpochs.get(key) ||
              latestResolveSeqRef.current.get(key) !== targetSeqs.get(key)
            ) continue

            if (output.owner) {
              const prev = sharedMetaRef.current.get(key)
              if (status.thumbnail) {
                if (prev?.digest !== status.thumbnail.digest || prev?.hasDark !== status.thumbnail.hasDark) {
                  sharedMetaRef.current.set(key, status.thumbnail)
                  sharedChanged = true
                }
                if (visibleKeysRef.current.has(key)) enqueueFetch(output, status.thumbnail)
              } else if (prev) {
                sharedMetaRef.current.delete(key)
                sharedChanged = true
              }
            } else if (
              status.thumbnail &&
              output.thumbnail?.digest === status.thumbnail.digest &&
              visibleKeysRef.current.has(key)
            ) {
              // For owned outputs, wait until the digest reaches the account OutputsFeed so
              // UserDurableObject authorization matches instead of racing ahead and returning null.
              enqueueFetch(output, status.thumbnail)
            }

            const existingTimer = pendingTimersRef.current.get(key)
            if (existingTimer) {
              clearTimeout(existingTimer)
              pendingTimersRef.current.delete(key)
            }
            const scheduleResolve = (delayMs: number) => {
              const expectedEpoch = targetEpochs.get(key) ?? 0
              const timer = setTimeout(() => {
                pendingTimersRef.current.delete(key)
                if (
                  scope !== sessionScopeRef.current ||
                  !enabledRef.current ||
                  !visibleKeysRef.current.has(key) ||
                  (visibilityEpochRef.current.get(key) ?? 0) !== expectedEpoch
                ) return
                if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
                  scheduleResolve(SHARED_REVALIDATE_MS)
                  return
                }
                pendingResolveKeysRef.current.add(key)
                if (!resolveBatchQueuedRef.current) {
                  resolveBatchQueuedRef.current = true
                  queueMicrotask(flushResolveBatch)
                }
              }, delayMs)
              pendingTimersRef.current.set(key, timer)
            }
            if (status.pending && visibleKeysRef.current.has(key)) {
              const polls = (sharedPollCountsRef.current.get(key) ?? 0) + 1
              if (polls <= MAX_SHARED_POLLS) {
                sharedPollCountsRef.current.set(key, polls)
                const delay = Math.min(MAX_RETRY_MS, Math.max(MIN_RETRY_MS, status.retryAfterMs ?? 4_000))
                scheduleResolve(delay)
              } else if (output.owner) {
                // After fast polls expire (e.g. long open editor), keep slow 30s revalidation so
                // the shared card recovers as soon as the editor closes and a fresh capture lands.
                scheduleResolve(SHARED_REVALIDATE_MS)
              }
            } else if (output.owner && visibleKeysRef.current.has(key)) {
              // Periodically revalidate visible shared previews (both active and transiently empty
              // responses) so live edits, redactions, or recovery refresh or clear the card.
              sharedPollCountsRef.current.delete(key)
              scheduleResolve(SHARED_REVALIDATE_MS)
            }
          }
          if (sharedChanged) bump()
        } catch {
          if (scope !== sessionScopeRef.current) return
          let clearedShared = false
          for (const key of sliceKeys) {
            if (
              (visibilityEpochRef.current.get(key) ?? 0) !== targetEpochs.get(key) ||
              latestResolveSeqRef.current.get(key) !== targetSeqs.get(key)
            ) continue
            resolvedSignatureRef.current.delete(key)
            const output = outputsByKeyRef.current.get(key)
            if (!output) continue
            if (output.owner && sharedMetaRef.current.delete(key)) clearedShared = true
            if (!visibleKeysRef.current.has(key)) continue
            const polls = (sharedPollCountsRef.current.get(key) ?? 0) + 1
            if (!output.owner && polls > MAX_SHARED_POLLS) continue
            sharedPollCountsRef.current.set(key, polls)
            clearTimeout(pendingTimersRef.current.get(key))
            const expectedEpoch = targetEpochs.get(key) ?? 0
            const retryDelay = output.owner ? SHARED_REVALIDATE_MS : Math.min(MAX_RETRY_MS, 4_000 * (2 ** Math.min(polls - 1, 3)))
            const timer = setTimeout(() => {
              pendingTimersRef.current.delete(key)
              if (
                scope !== sessionScopeRef.current ||
                !enabledRef.current ||
                !visibleKeysRef.current.has(key) ||
                (visibilityEpochRef.current.get(key) ?? 0) !== expectedEpoch
              ) return
              pendingResolveKeysRef.current.add(key)
              if (!resolveBatchQueuedRef.current) {
                resolveBatchQueuedRef.current = true
                queueMicrotask(flushResolveBatch)
              }
            }, retryDelay)
            pendingTimersRef.current.set(key, timer)
          }
          if (clearedShared) bump()
        }
      })()
    }
  }, [bump, enqueueFetch])

  const processVisibleKey = useCallback((key: string) => {
    if (!enabledRef.current || reconnectingRef.current) return
    const output = outputsByKeyRef.current.get(key)
    if (!output) return

    const meta = metaFor(output)
    if (meta) enqueueFetch(output, meta)

    const epoch = visibilityEpochRef.current.get(key) ?? 0
    const signature = output.owner
      ? `shared:${epoch}`
      : `owned:${output.thumbnail?.digest ?? 'none'}:${output.thumbnailStale ? 'stale' : 'fresh'}`
    const needsResolve = output.owner
      ? resolvedSignatureRef.current.get(key) !== signature
      : (!output.thumbnail || Boolean(output.thumbnailStale)) && resolvedSignatureRef.current.get(key) !== signature

    if (needsResolve) {
      resolvedSignatureRef.current.set(key, signature)
      pendingResolveKeysRef.current.add(key)
      if (!resolveBatchQueuedRef.current) {
        resolveBatchQueuedRef.current = true
        queueMicrotask(flushResolveBatch)
      }
    }
  }, [enqueueFetch, flushResolveBatch, metaFor])

  // Re-evaluate visible cards whenever outputs update, dark mode flips, or mode toggles to cards.
  useEffect(() => {
    if (!enabled || reconnecting) return
    for (const key of visibleKeysRef.current) {
      processVisibleKey(key)
    }
  }, [outputs, dark, enabled, reconnecting, processVisibleKey])

  // Clear shared preview authorization & cached bytes when the browser tab becomes hidden, and
  // immediately reauthorize visible cards when the tab returns so owner redactions never flash.
  useEffect(() => {
    if (typeof document === 'undefined') return
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        let changed = false
        for (const key of Array.from(sharedMetaRef.current.keys())) {
          const out = outputsByKeyRef.current.get(key)
          if (out?.owner && userIdRef.current) {
            deleteCachedOutputThumbnail(userIdRef.current, out.workspaceId, out.workpieceId)
          }
          sharedMetaRef.current.delete(key)
          changed = true
        }
        for (const key of visibleKeysRef.current) {
          const out = outputsByKeyRef.current.get(key)
          if (!out?.owner) continue
          visibilityEpochRef.current.set(key, nextVisibilityEpochRef.current++)
          resolvedSignatureRef.current.delete(key)
          sharedPollCountsRef.current.delete(key)
          clearTimeout(pendingTimersRef.current.get(key))
          pendingTimersRef.current.delete(key)
        }
        if (changed) bump()
      } else if (enabledRef.current && !reconnectingRef.current) {
        for (const key of visibleKeysRef.current) {
          processVisibleKey(key)
        }
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [bump, processVisibleKey])

  const leaveVisibility = useCallback((key: string) => {
    visibleKeysRef.current.delete(key)
    visibilityEpochRef.current.set(key, nextVisibilityEpochRef.current++)
    resolvedSignatureRef.current.delete(key)
    sharedPollCountsRef.current.delete(key)
    // Require a fresh last-handoff getOutputThumbnail() check when a shared card re-enters view
    // so cached pre-redaction bytes can never be reused from a stale batched resolve response.
    const out = outputsByKeyRef.current.get(key)
    if (out?.owner && user?.id) {
      deleteCachedOutputThumbnail(user.id, out.workspaceId, out.workpieceId)
    }
    if (sharedMetaRef.current.delete(key)) {
      bump()
    }
    const timer = pendingTimersRef.current.get(key)
    if (timer) {
      clearTimeout(timer)
      pendingTimersRef.current.delete(key)
    }
  }, [bump, user?.id])

  const observerForRoot = useCallback((root: Element | null): IntersectionObserver => {
    const existing = observersByRootRef.current.get(root)
    if (existing) return existing
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = keysByElementRef.current.get(entry.target)
          if (!key || elementsByKeyRef.current.get(key) !== entry.target) continue
          if (entry.isIntersecting) {
            if (!visibleKeysRef.current.has(key)) {
              visibleKeysRef.current.add(key)
              visibilityEpochRef.current.set(key, nextVisibilityEpochRef.current++)
            }
            processVisibleKey(key)
          } else {
            leaveVisibility(key)
          }
        }
      },
      { root, rootMargin: VIEWPORT_MARGIN },
    )
    observersByRootRef.current.set(root, observer)
    return observer
  }, [leaveVisibility, processVisibleKey])

  const observeCard = useCallback((output: OutputSummary) => {
    const key = outputKey(output)
    const cached = refCallbacksRef.current.get(key)
    if (cached) return cached
    const refCallback = (element: HTMLElement | null) => {
      const prev = elementsByKeyRef.current.get(key)
      if (prev === element) return
      if (prev) {
        for (const observer of observersByRootRef.current.values()) observer.unobserve(prev)
        elementsByKeyRef.current.delete(key)
        leaveVisibility(key)
      }
      // Keep the cached ref callback stable across keyed remounts (sort/tab changes); only prune
      // `refCallbacksRef` when the output actually leaves the feed.
      if (!element) return
      elementsByKeyRef.current.set(key, element)
      keysByElementRef.current.set(element, key)
      if (typeof IntersectionObserver === 'undefined') {
        visibleKeysRef.current.add(key)
        processVisibleKey(key)
        return
      }
      const root = scrollRoot(element)
      observerForRoot(root).observe(element)
    }
    refCallbacksRef.current.set(key, refCallback)
    return refCallback
  }, [leaveVisibility, observerForRoot, processVisibleKey])

  const bytesOf = useCallback((output: OutputSummary): Uint8Array | undefined => {
    if (!enabled) return undefined
    const meta = metaFor(output)
    if (!meta) return undefined
    const wantDark = dark && Boolean(meta.hasDark)
    const cacheKey = outputThumbnailCacheKey(
      user.id,
      output.workspaceId,
      output.workpieceId,
      meta.digest,
      wantDark,
    )
    return getCachedOutputThumbnail(cacheKey)
  }, [dark, enabled, metaFor, user.id])

  return { bytesOf, observeCard }
}
