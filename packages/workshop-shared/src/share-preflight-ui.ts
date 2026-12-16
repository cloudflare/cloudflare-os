import type { PreflightShareResult } from './api.js'

/** Advisory pre-share status for one protected resource row in the Share dialog. */
export type PreflightResourceStatus = 'private' | 'denied' | 'unknown'

/** One warning row rendered inside `ShareWarning`. */
export type PreflightWarningItem<T> = T & {
  status: PreflightResourceStatus
  /** Best-effort HTTPS link to share the resource at the provider when `status === 'denied'`. */
  shareUrl?: string
}

/** One deduplicated protected resource passed into `summarizeSharePreflight()`. */
export type PreflightEntry<T> = {
  item: T
  isPrivate: boolean
  /** Auto-provisioned ambient connection (e.g. Scheduled Tasks); never warns on `unknown`. */
  ambient?: boolean
  gatekeeperIds: readonly number[]
}

/** Aggregated pre-share preflight result for a set of protected resources. */
export type PreflightSummary<T> = {
  /** Warning rows ordered: `private`, then `denied`, then `unknown`. */
  warnings: PreflightWarningItem<T>[]
  /** True when a live preflight report ran and every in-scope connection returned `allowed`. */
  allAllowed: boolean
  /** True when at least one warning can be re-verified after sharing at the provider. */
  canRecheck: boolean
  /** Total distinct non-ambient protected resources in scope. */
  checkedCount: number
}

const STATUS_ORDER: Record<PreflightResourceStatus, number> = {
  private: 0,
  denied: 1,
  unknown: 2,
}

/**
 * Combines deduplicated protected resources with an optional `Overseer.preflightShare()` report
 * into warning rows ordered `private` -> `denied` -> `unknown`.
 */
export function summarizeSharePreflight<T>(
  entries: readonly PreflightEntry<T>[],
  report?: PreflightShareResult,
): PreflightSummary<T> {
  const byGatekeeper = new Map(report?.connections.map((conn) => [conn.gatekeeperId, conn]) ?? [])
  const warnings: PreflightWarningItem<T>[] = []
  let evaluatedAny = false
  let checkedCount = 0

  for (const entry of entries) {
    if (!entry.ambient) checkedCount++
    if (entry.isPrivate) {
      warnings.push({ ...entry.item, status: 'private' })
      continue
    }
    if (!report) continue

    let denied = false
    let unknown = false
    let shareUrl: string | undefined

    for (const gkId of entry.gatekeeperIds) {
      const conn = byGatekeeper.get(gkId)
      if (!conn) continue
      if (!entry.ambient) evaluatedAny = true
      for (const { result } of conn.recipients) {
        if (result.status === 'denied') {
          denied = true
          shareUrl ??= result.resources?.[0]?.url
        } else if (result.status === 'unknown') {
          unknown = true
        }
      }
    }

    if (denied) {
      warnings.push({ ...entry.item, status: 'denied', ...(shareUrl ? { shareUrl } : {}) })
    } else if (unknown && !entry.ambient) {
      warnings.push({ ...entry.item, status: 'unknown' })
    }
  }

  warnings.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status])

  return {
    warnings,
    allAllowed: report !== undefined && evaluatedAny && warnings.length === 0,
    canRecheck: warnings.some((w) => w.status !== 'private'),
    checkedCount,
  }
}

/** Groups warning rows into "Can’t open" (private + denied) and "Couldn’t verify" (unknown). */
export function groupShareWarnings<T>(resources: readonly PreflightWarningItem<T>[]) {
  const denied = resources.filter((item) => item.status !== 'unknown')
  const unverified = resources.filter((item) => item.status === 'unknown')
  return [
    { key: 'denied' as const, label: unverified.length > 0 ? 'Can’t open' : undefined, items: denied },
    { key: 'unverified' as const, label: 'Couldn’t verify', items: unverified },
  ].filter((group) => group.items.length > 0)
}

/** Row subtitle copy shared by Classic and Experimental `ShareWarning`. */
export function shareWarningSubtitle(status: PreflightResourceStatus, opened: boolean): string {
  if (status === 'private') return 'Private to your account'
  if (status === 'denied') return opened ? 'Doesn’t have access · Opened in new tab' : 'Doesn’t have access'
  return 'Couldn’t verify access'
}
