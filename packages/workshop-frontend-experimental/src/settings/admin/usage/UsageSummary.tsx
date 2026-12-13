import type { ReactNode } from 'react'
import type { AdminUsageCount } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { SettingsCard, Tooltip } from '@gadgets/ui'
import { ArrowDown02Icon, ArrowUp02Icon } from '@/components/icons'
import { changeArrow, changeDetail, changeOf, describeChange, formatChange } from './usageFigures'

/**
 * How a count moved, one way everywhere: an arrow and how far (`changeArrow`), Same, or New as a tag
 * of its own; never broken across lines, with what it was before exactly on pointing at it, and the
 * same in words for whatever reads it out. Quiet and neutral, as more spend is not plainly good.
 * A difference is written as a count, or with `format` (`formatMoney`, for spend).
 */
export const ChangeNote = ({ count, days, format, className }: { count: AdminUsageCount; days: number; format?: (count: number) => string; className?: string }) => {
  const change = changeOf(count)
  const arrow = changeArrow(change, format)
  const Arrow = arrow?.direction === 'up' ? ArrowUp02Icon : ArrowDown02Icon
  return (
    <Tooltip content={changeDetail(count, days, format)} delay={300}>
      <span className={cn('inline-flex items-center gap-0.5 text-sm whitespace-nowrap text-kumo-subtle tabular-nums', className)}>
        <span aria-hidden="true" className="contents">
          {arrow
            ? <><Arrow weight="bold" className="size-3 shrink-0" />{arrow.size}</>
            : change.kind === 'new'
              ? <span className="rounded-md bg-kumo-contrast/6 px-1.5 text-xs">New</span>
              : formatChange(change, format)}
        </span>
        <span className="sr-only">{describeChange(change, days, format)}</span>
      </span>
    </Tooltip>
  )
}

export type FigureProps = {
  label: ReactNode
  /** The figure, large. */
  value: ReactNode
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
      <dd className="mt-0.5">
        <ChangeNote count={change} days={days} />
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
        className={cn('grid divide-y divide-kumo-line @xl:gap-6 @xl:divide-y-0', columns === 4 ? 'grid-cols-2 divide-y-0 gap-x-6 @2xl:grid-cols-4' : '@xl:grid-cols-3')}
      >
        {children}
      </dl>
    </div>
    {footer && <div className="border-t border-kumo-line py-4">{footer}</div>}
  </SettingsCard>
)
