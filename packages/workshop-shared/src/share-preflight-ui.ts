import type { PreflightShareResult } from './api.js'

/** Advisory pre-share status for one protected resource row in the Share dialog. */
export type PreflightResourceStatus = 'private' | 'denied' | 'unknown'

/** One warning row rendered inside `ShareWarning`. */
export type PreflightWarningItem<T> = T & {
  status: PreflightResourceStatus
  /** Best-effort HTTPS link to share the resource at the provider when `status === 'denied'`. */
  shareUrl?: string
  /**
   * The checked recipients the resource locks out, and those whose access could not be verified,
   * normalized as `PreflightConnectionReport.recipients` names them. Absent for a `private`
   * resource, which locks everyone out.
   */
  recipients?: { denied: string[]; unknown: string[] }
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
  /**
   * How many of `warnings` are known to lock the recipient out (`private` or `denied`). The rest
   * are only unverified, which the UI shows as a quiet note rather than a block.
   */
  blockingCount: number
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

/** Returns a normalized absolute HTTP(S) URL, or undefined. Does not verify the destination host. */
export const safeShareUrl = (url: string | undefined): string | undefined => {
  if (!url) return undefined
  try {
    const parsed = new URL(url)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:' ? parsed.href : undefined
  } catch {
    return undefined
  }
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

    // A recipient is locked out of the resource if any connection reading it denies them, and
    // unverified if none does but one could not tell.
    const deniedFor = new Set<string>()
    const unknownFor = new Set<string>()
    let shareUrl: string | undefined

    for (const gkId of entry.gatekeeperIds) {
      const conn = byGatekeeper.get(gkId)
      if (!conn) continue
      if (!entry.ambient) evaluatedAny = true
      for (const { recipient, result } of conn.recipients) {
        if (result.status === 'denied') {
          deniedFor.add(recipient)
          shareUrl ??= safeShareUrl(result.resources?.[0]?.url)
        } else if (result.status === 'unknown' && !entry.ambient) {
          unknownFor.add(recipient)
        }
      }
    }
    for (const recipient of deniedFor) unknownFor.delete(recipient)
    const recipients = { denied: [...deniedFor], unknown: [...unknownFor] }

    if (deniedFor.size > 0) {
      warnings.push({ ...entry.item, status: 'denied', recipients, ...(shareUrl ? { shareUrl } : {}) })
    } else if (unknownFor.size > 0) {
      warnings.push({ ...entry.item, status: 'unknown', recipients })
    }
  }

  warnings.sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status])

  return {
    warnings,
    blockingCount: warnings.filter((w) => w.status !== 'unknown').length,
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

/**
 * What a failed `Overseer.preflightShare()` says: nothing was verified, so each of `entries`'
 * connections is unknown for every recipient, which never stops a share but is said after it.
 */
export function failedPreflightReport(
  entries: readonly PreflightEntry<unknown>[],
  recipients: readonly string[],
): PreflightShareResult {
  const unknown = recipients.map((recipient) => ({ recipient: recipient.trim().toLowerCase(), result: { status: 'unknown' as const } }))
  return {
    connections: [...new Set(entries.flatMap((entry) => entry.gatekeeperIds))]
      .map((gatekeeperId) => ({ gatekeeperId, recipients: unknown })),
  }
}

/**
 * The heading and line of each group of protected resources a check sorts out, the same in every
 * list of them; `gadget` when they are a gadget's, used live, rather than a workspace's.
 */
export function preflightSectionCopy(gadget: boolean): Record<PreflightResourceStatus, { title: string; description: string }> {
  const live = gadget ? 'use this gadget live' : 'open this workspace'
  return {
    private: {
      title: 'Private',
      description: `These resources prevent other people from ${gadget ? 'using this gadget live' : 'opening this workspace'}.`,
    },
    denied: {
      title: 'Can’t open',
      description: `Not shared with everyone who needs them, so they won’t be able to ${live} until they are.`,
    },
    unknown: {
      title: 'Couldn’t verify',
      description: 'Access to these couldn’t be checked for everyone. They’ll be asked to verify it when they open it.',
    },
  }
}

