import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowLeft01Icon, ArrowRight01Icon, ArrowUp01Icon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import type { AdminUsageSortDirection } from '@gadgets/workshop-shared/api'
import { Button, Tooltip } from '@gadgets/ui'
import { formatCount, type UsageNarrow } from './usageFigures'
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
 * Back to a list's first page, in place, once what it lists in its own hands (`under`, written as a
 * string: its search and order) changes, as the page turned to no longer means what it did. Its
 * narrowing and page are the address's (`narrow`), which `onNarrow` changes.
 */
export const useFirstPageOn = (under: string, narrow: UsageNarrow, onNarrow: (narrow: UsageNarrow) => void) => {
  const [seen, setSeen] = useState(under)
  useEffect(() => {
    if (seen === under) return
    setSeen(under)
    if (narrow.page !== undefined) onNarrow({ ...narrow, page: undefined })
  }, [under, seen, narrow, onNarrow])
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
      className={cn('py-3 text-sm font-normal whitespace-nowrap text-kumo-subtle', current && 'min-w-max', className)}
    >
      {by !== undefined
        ? (
            <span className="inline-flex items-center gap-1">
              {hint ? <Tooltip content={hint} delay={200}>{button(by)}</Tooltip> : button(by)}
              {current && <Arrow aria-hidden="true" weight="bold" className="size-3 shrink-0 text-kumo-default" />}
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

type RowNameProps = { onOpen?: () => void; title?: string; className?: string; children: ReactNode }

/**
 * A row's or card's name. Where pressing the row opens what it names (`onOpen`), the name is the
 * button that opens it for the keyboard; elsewhere it is plain text.
 */
export const RowName = ({ onOpen, title, className, children }: RowNameProps) =>
  onOpen ? (
    <button
      type="button"
      title={title}
      onClick={(event) => {
        event.stopPropagation()
        onOpen()
      }}
      className={cn('cursor-pointer rounded-sm text-left text-kumo-default hover:underline focus-visible:outline-offset-2', className)}
    >
      {children}
    </button>
  ) : (
    <span title={title} className={cn('text-kumo-default', className)}>{children}</span>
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

/**
 * A list's first column, kept in view as the rest scroll sideways under it, edged with a line once
 * they have (`ScrollTable` marks itself so), so that what is under it reads as passing under. It
 * stops at the card's padding, which it covers too, so that nothing shows in the gap before it.
 */
export const PINNED = cn(
  'sticky start-0 z-[1] bg-kumo-tint before:absolute before:inset-y-0 before:-start-5 before:w-5 before:bg-kumo-tint',
  'after:absolute after:inset-y-0 after:end-0 after:w-px after:bg-kumo-line after:opacity-0 group-data-scrolled/scroll:after:opacity-100',
)

/**
 * The width a table needs for its first column and those shown with it, from their widths' classes
 * (`w-24` is 6rem), so that it scrolls sideways where the card is narrower rather than squeezing.
 */
export const tableWidth = (widths: string[], first = 12) =>
  `${widths.reduce((sum, width) => sum + Number(/^w-(\d+)$/.exec(width)?.[1] ?? 0) / 4, first)}rem`

/**
 * A table that scrolls sideways within its card where it is wider, at least `minWidth` where the
 * card is wide enough for columns at all (on a narrow one its columns are said under the first),
 * with a fade at the edge more of it is past. It is as big and as round as its card, which it is
 * directly in, so that what it clips (the first column's cover over the card's padding) keeps the
 * card's corners.
 */
export const ScrollTable = ({ minWidth, children }: { minWidth: string; children: ReactNode }) => {
  const [edges, setEdges] = useState({ start: false, end: false })
  const measure = (box: HTMLDivElement | null) => {
    if (!box) return
    const over = box.scrollWidth - box.clientWidth
    const next = { start: box.scrollLeft > 1, end: box.scrollLeft < over - 1 }
    setEdges((before) => (before.start === next.start && before.end === next.end ? before : next))
  }
  const fade = edges.end ? 'black calc(100% - 2rem), transparent' : 'black'
  return (
    <div
      ref={(box) => {
        measure(box)
        if (!box) return
        const observer = new ResizeObserver(() => measure(box))
        observer.observe(box)
        return () => observer.disconnect()
      }}
      onScroll={(event) => measure(event.currentTarget)}
      data-scrolled={edges.start || undefined}
      className="group/scroll -mx-5 -my-1 overflow-x-auto rounded-[inherit] px-5 py-1"
      style={{ maskImage: `linear-gradient(to right, ${fade})` }}
    >
      <table className="w-full table-fixed border-collapse text-left @xl:min-w-(--table-min)" style={{ '--table-min': minWidth } as CSSProperties}>
        {children}
      </table>
    </div>
  )
}
