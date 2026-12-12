import { useEffect, useState, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowLeft01Icon, ArrowRight01Icon, ArrowUp01Icon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import type { AdminUsageSortDirection } from '@gadgets/workshop-shared/api'
import { Button, Tooltip } from '@gadgets/ui'
import { formatCount } from './usageFigures'
import { HINTED, UsageHint } from './UsageHint'

/** What a list is ordered by, and which way. */
export type Order<Sort extends string> = { by: Sort; direction: AdminUsageSortDirection }

/**
 * The order a heading gives a list: its own the other way round where the list is already in it,
 * otherwise its own in the direction it starts in, most first unless it is `ascending` (names).
 */
export const orderFrom = <Sort extends string>(current: Order<Sort>, by: Sort, ascending?: Sort): Order<Sort> =>
  current.by === by
    ? { by, direction: current.direction === 'desc' ? 'asc' : 'desc' }
    : { by, direction: by === ascending ? 'asc' : 'desc' }

// How long typing rests before what is typed is searched for.
const SEARCH_REST_MS = 250

/** What is typed in a list's search, and what is searched for, once typing rests. */
export const useSearch = () => {
  const [typed, setTyped] = useState('')
  const [query, setQuery] = useState('')
  useEffect(() => {
    const rest = setTimeout(() => setQuery(typed.trim()), SEARCH_REST_MS)
    return () => clearTimeout(rest)
  }, [typed])
  return { typed, setTyped, query }
}

/**
 * The page of a list turned to, by where it starts; back to the first once what is listed
 * (`under`, written as a string) changes, during that render.
 */
export const usePageTurned = (under: string) => {
  const [turned, setTurned] = useState({ under, offset: 0 })
  if (turned.under !== under) setTurned({ under, offset: 0 })
  return [turned.under === under ? turned.offset : 0, (offset: number) => setTurned({ under, offset })] as const
}

type SortHeadingProps<Sort extends string> = {
  order: Order<Sort>
  /** What the column orders by, where it can. */
  by?: Sort
  onSort: (by: Sort) => void
  /** More about the column, on pointing at its heading. */
  hint?: string
  className?: string
  children: ReactNode
}

/**
 * A column's heading, which orders the list by it where it can, and the other way round where the
 * list is in its order, and says more of it on pointing where it has more to say.
 */
export const SortHeading = <Sort extends string>({ order, by, onSort, hint, className, children }: SortHeadingProps<Sort>) => {
  const current = by !== undefined && order.by === by
  const Arrow = order.direction === 'asc' ? ArrowUp01Icon : ArrowDown01Icon
  const button = (to: Sort) => (
    <button type="button" onClick={() => onSort(to)} className={cn('cursor-pointer hover:text-kumo-default', current && 'text-kumo-default', hint && HINTED)}>
      {children}
    </button>
  )
  return (
    <th
      scope="col"
      aria-sort={current ? (order.direction === 'asc' ? 'ascending' : 'descending') : undefined}
      className={cn('py-3 text-sm font-normal whitespace-nowrap text-kumo-subtle', className)}
    >
      {by !== undefined
        ? (
            <span className="inline-flex items-center gap-1">
              {hint ? <Tooltip content={hint} delay={200}>{button(by)}</Tooltip> : button(by)}
              {current && <Arrow aria-hidden="true" weight="bold" className="size-3 text-kumo-default" />}
            </span>
          )
        : hint ? <UsageHint hint={hint}>{children}</UsageHint> : children}
    </th>
  )
}

type PagerProps = {
  label: string
  offset: number
  /** How many the page shows. */
  count: number
  total: number
  /** Where the next page starts, if there is one. */
  next?: number
  pageSize: number
  busy: boolean
  onTurn: (offset: number) => void
}

/** Under a list of more than a page: back, where it is, and on. */
export const Pager = ({ label, offset, count, total, next, pageSize, busy, onTurn }: PagerProps) =>
  offset > 0 || next !== undefined
    ? (
        <nav aria-label={label} className="flex items-center justify-between gap-3 px-5">
          <Button icon={ArrowLeft01Icon} disabled={offset === 0 || busy} onClick={() => onTurn(Math.max(0, offset - pageSize))}>Previous</Button>
          <span aria-live="polite" className="text-sm whitespace-nowrap text-kumo-subtle tabular-nums">
            {formatCount(offset + 1)}–{formatCount(offset + count)} of {formatCount(total)}
          </span>
          <Button disabled={next === undefined || busy} onClick={() => next !== undefined && onTurn(next)}>
            Next
            <ArrowRight01Icon aria-hidden="true" />
          </Button>
        </nav>
      )
    : null

/** Where a list could not be read: plainly, with a way to try again. */
export const ReadFailed = ({ what, onRetry }: { what: string; onRetry: () => void }) => (
  <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
    Couldn’t load {what}.
    <Button variant="ghost" onClick={onRetry}>Try again</Button>
  </p>
)

/** Shown in a column only where the list is wide enough for it. */
export const WIDE = 'hidden @xl:table-cell'

/**
 * What a narrow list's columns left out, under a row's name, where they are hidden: each whole on
 * its line, so that none breaks mid-figure, with the dot between two ending the line it is on.
 */
export const Briefs = ({ briefs }: { briefs: string[] }) =>
  briefs.length > 0
    ? (
        <span className="flex flex-wrap gap-x-1 text-sm text-kumo-subtle @xl:hidden">
          {briefs.map((brief, index) => (
            <span key={index} className="whitespace-nowrap">
              {brief}
              {index < briefs.length - 1 && <span aria-hidden="true"> ·</span>}
            </span>
          ))}
        </span>
      )
    : null
