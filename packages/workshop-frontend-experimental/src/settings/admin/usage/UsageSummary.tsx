import type { ReactNode } from 'react'
import type { AdminUsageCount } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { SettingsCard } from '@gadgets/ui'
import { changeOf, describeChange, formatChange, formatCount } from './usageFigures'

/** How a count moved, in a few characters, with the same in words for whatever reads it out. */
export const ChangeNote = ({ count, days, className }: { count: AdminUsageCount; days: number; className?: string }) => {
  const change = changeOf(count)
  return (
    <span className={cn('tabular-nums', className)}>
      <span aria-hidden="true">{formatChange(change)}</span>
      <span className="sr-only">{describeChange(change, days)}</span>
    </span>
  )
}

/**
 * How a count moved, before the count itself where that follows it: from a small base only the
 * count before and the arrow ("4 →"), so that the count is not said twice.
 */
export const ChangeBefore = ({ count, days, className }: { count: AdminUsageCount; days: number; className?: string }) => {
  const change = changeOf(count)
  if (change.kind !== 'counts') return <ChangeNote count={count} days={days} className={className} />
  return (
    <span className={cn('tabular-nums', className)}>
      <span aria-hidden="true">{formatCount(change.previous)} →</span>
      <span className="sr-only">{describeChange(change, days)}</span>
    </span>
  )
}

/** How a headline figure moved, with what it is against: a share of the window before, or its count then. */
export const ChangeLine = ({ count, days }: { count: AdminUsageCount; days: number }) => (
  <>
    <ChangeNote count={count} days={days} />{' '}
    <span aria-hidden="true">{changeOf(count).kind === 'counts' ? 'from' : 'vs'} previous {days} days</span>
  </>
)

export type FigureProps = {
  label: ReactNode
  /** The figure, large. */
  value: string
  /** What it counts, after it, quieter. */
  unit?: string
  /** How it moved from the window before, under it, where that means something. */
  change?: AdminUsageCount
  days: number
  /** What is said under it otherwise, or as well. */
  children?: ReactNode
}

/** One of a summary's figures: what it is, then it, large, then how it moved. */
export const Figure = ({ label, value, unit, change, days, children }: FigureProps) => (
  <div className="flex min-w-0 flex-col py-4">
    <dt className="text-sm text-kumo-subtle">{label}</dt>
    <dd className="mt-1 text-kumo-subtle">
      <span className="text-2xl font-medium text-kumo-default tabular-nums">{value}</span>
      {unit && <> {unit}</>}
    </dd>
    {change && (
      <dd className="mt-0.5 text-sm text-kumo-subtle">
        <ChangeLine count={change} days={days} />
      </dd>
    )}
    {children && <dd className="mt-0.5 text-sm text-kumo-subtle">{children}</dd>}
  </div>
)

/**
 * A view's figures at a glance, on one surface: side by side where it is wide enough (four in two
 * rows where it is not quite), a line between each where they stack, and anything that explains
 * them under them.
 */
export const Summary = ({ label, footer, columns = 3, children }: { label: string; footer?: ReactNode; columns?: 3 | 4; children: ReactNode }) => (
  <SettingsCard>
    <div className="@container">
      <dl
        aria-label={label}
        className={cn('grid divide-y divide-kumo-line @xl:gap-6 @xl:divide-y-0', columns === 4 ? '@xl:grid-cols-2 @2xl:grid-cols-4' : '@xl:grid-cols-3')}
      >
        {children}
      </dl>
    </div>
    {footer && <div className="border-t border-kumo-line py-4">{footer}</div>}
  </SettingsCard>
)
