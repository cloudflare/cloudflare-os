/**
 * How a model allowance is shown, wherever it is shown: the admin's view of an account and the
 * account's own view of itself report the same figures, so they share the presentation.
 */
import type { UserModelEntitlementUsage } from '@gadgets/workshop-shared/api'

/** Dollars as a person reads them, to the cent. */
export function money(value: number): string {
  return `$${value.toFixed(2)}`
}

/** Whole numbers with thousands separators: token counts get large quickly. */
export function count(value: number): string {
  return value.toLocaleString()
}

/**
 * One limit and what is left of it. A bar as well as a number, because the question being asked
 * here is "is this about to stop working", which a proportion answers and two figures make you
 * compute. Amber from four fifths, red once there is nothing left.
 */
export function UsageMeter({ label, used, limit, format, footnote }: {
  label: string
  used: number
  limit: number | null
  format: (value: number) => string
  footnote?: string
}) {
  const proportion = limit === null || limit === 0 ? null : Math.min(1, used / limit)
  const spent = limit !== null && used >= limit
  const close = proportion !== null && proportion >= 0.8 && !spent
  return (
    <div className="space-y-1">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-sm">
        <span className="font-medium">{label}</span>
        <span className={spent ? 'text-kumo-danger font-medium'
          : close ? 'text-kumo-warning font-medium' : 'text-kumo-subtle'}>
          {format(used)}{limit === null ? ' — no limit' : ` of ${format(limit)}`}
          {spent ? ' — exhausted' : close ? ' — nearly used up' : ''}
        </span>
      </div>
      {proportion !== null && (
        <div
          className="h-1.5 rounded-full bg-kumo-tint overflow-hidden"
          role="meter"
          aria-label={label}
          aria-valuenow={Math.round(proportion * 100)}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuetext={`${format(used)} of ${format(limit!)}`}
        >
          <div
            className={`h-full rounded-full ${spent ? 'bg-kumo-danger'
              : close ? 'bg-kumo-warning' : 'bg-kumo-brand'}`}
            style={{ width: `${proportion * 100}%` }}
          />
        </div>
      )}
      {footnote && <p className="text-sm text-kumo-subtle">{footnote}</p>}
    </div>
  )
}

/** The token counts behind the spend, which explain it where the dollar figure alone does not. */
export function TokenTotals({ usage }: { usage: UserModelEntitlementUsage }) {
  const rows = [
    ['Requests', count(usage.requests)],
    ['Tokens in', count(usage.inputTokens)],
    ['Tokens out', count(usage.outputTokens)],
    ['Of those in, served from cache', count(usage.cacheReadTokens)],
  ] as const
  return (
    <dl className="grid grid-cols-2 gap-x-6 gap-y-1 text-sm">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-kumo-subtle">{label}</dt>
          <dd className="text-right tabular-nums">{value}</dd>
        </div>
      ))}
    </dl>
  )
}

/** Masked unless an admin asks: enough to recognise an account, not enough to read over a shoulder. */
export function maskIdentity(value: string): string {
  const at = value.indexOf('@')
  if (at > 0) {
    const [local, domain] = [value.slice(0, at), value.slice(at + 1)]
    const dot = domain.lastIndexOf('.')
    const tld = dot > 0 ? domain.slice(dot) : ''
    return `${local.slice(0, 1)}${'•'.repeat(Math.max(2, local.length - 1))}`
      + `@${domain.slice(0, 1)}${'•'.repeat(Math.max(2, (dot > 0 ? dot : domain.length) - 1))}${tld}`
  }
  return `${value.slice(0, 1)}${'•'.repeat(Math.max(2, value.length - 1))}`
}
