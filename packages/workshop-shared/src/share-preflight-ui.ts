import type { ObserverBindingNeed, PreflightShareResult } from './api.js'

/** Advisory pre-share status for one protected resource row in the Share dialog. */
export type PreflightResourceStatus = 'private' | 'denied' | 'unknown'

/** One warning row rendered inside `ShareWarning`. */
export type PreflightWarningItem<T> = T & {
  status: PreflightResourceStatus
  /** Best-effort HTTPS link to share the resource at the provider when `status === 'denied'`. */
  shareUrl?: string
}

/** Aggregated pre-share preflight result for a set of protected resources. */
export type PreflightSummary<T> = {
  /** Warning rows ordered: `private`, then `denied`, then `unknown`. */
  warnings: PreflightWarningItem<T>[]
  /** True when a live preflight report ran and every in-scope connection returned `allowed`. */
  allAllowed: boolean
  /** True when at least one warning can be re-verified after sharing at the provider. */
  canRecheck: boolean
  /** Total distinct protected resources in scope. */
  checkedCount: number
}

const STATUS_ORDER: Record<PreflightResourceStatus, number> = {
  private: 0,
  denied: 1,
  unknown: 2,
}

/**
 * Combines observer requirements with an optional `Overseer.preflightShare()` report into
 * deduplicated warning rows ordered `private` -> `denied` -> `unknown`.
 */
export function summarizeSharePreflight<T>({
  requirements,
  report,
  keyOf,
  isPrivate,
  buildItem,
}: {
  requirements: readonly ObserverBindingNeed[]
  report?: PreflightShareResult
  keyOf: (need: ObserverBindingNeed) => string
  isPrivate: (need: ObserverBindingNeed) => boolean
  buildItem: (need: ObserverBindingNeed) => T
}): PreflightSummary<T> {
  const byGatekeeper = new Map(report?.connections.map((conn) => [conn.gatekeeperId, conn]) ?? [])

  const grouped = new Map<string, {
    item: T
    isPrivate: boolean
    gatekeeperIds: number[]
  }>()

  for (const need of requirements) {
    const key = keyOf(need)
    const existing = grouped.get(key)
    if (existing) {
      if (isPrivate(need)) existing.isPrivate = true
      if (!existing.gatekeeperIds.includes(need.gatekeeperId)) {
        existing.gatekeeperIds.push(need.gatekeeperId)
      }
    } else {
      grouped.set(key, {
        item: buildItem(need),
        isPrivate: isPrivate(need),
        gatekeeperIds: [need.gatekeeperId],
      })
    }
  }

  const warnings: PreflightWarningItem<T>[] = []
  let evaluatedAny = false

  for (const entry of grouped.values()) {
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
      evaluatedAny = true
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
    } else if (unknown) {
      warnings.push({ ...entry.item, status: 'unknown' })
    }
  }

  warnings.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status])

  return {
    warnings,
    allAllowed: report !== undefined && evaluatedAny && warnings.length === 0,
    canRecheck: warnings.some((w) => w.status !== 'private'),
    checkedCount: grouped.size,
  }
}
