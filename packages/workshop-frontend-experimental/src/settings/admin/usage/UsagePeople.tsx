import { useEffect, useState, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowLeft01Icon, ArrowRight01Icon, ArrowUp01Icon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import type { AdminUsagePeopleSort } from '@gadgets/workshop-shared/api'
import { Button, formatActivity, ListToolbar, SettingsCard, SettingsGroup } from '@gadgets/ui'
import { formatCount, formatMoney, modelName, UNKNOWN } from './usageFigures'
import { useUsageRead } from './useUsageRead'

/** How many people a page of the list has. */
export const USAGE_PEOPLE_PAGE_SIZE = 25

// How long typing rests before what is typed is searched for.
const SEARCH_REST_MS = 250

const SORTS: { id: AdminUsagePeopleSort; label: string }[] = [
  { id: 'spend', label: 'Most spend' },
  { id: 'activeDays', label: 'Most active days' },
  { id: 'lastActive', label: 'Last active' },
  { id: 'name', label: 'Name' },
]

// A column's heading, which orders the list by it where it can.
const Heading = ({ children, sort, by, onSort, className }: { children: ReactNode; sort: AdminUsagePeopleSort; by?: AdminUsagePeopleSort; onSort: (sort: AdminUsagePeopleSort) => void; className?: string }) => (
  <th
    scope="col"
    aria-sort={by && by === sort ? (by === 'name' ? 'ascending' : 'descending') : undefined}
    className={cn('py-3 text-sm font-normal whitespace-nowrap text-kumo-subtle', className)}
  >
    {by
      ? (
          <button type="button" onClick={() => onSort(by)} className={cn('inline-flex cursor-pointer items-center gap-1 hover:text-kumo-default', by === sort && 'text-kumo-default')}>
            {children}
            {by === sort && (by === 'name' ? <ArrowUp01Icon aria-hidden="true" weight="bold" className="size-3" /> : <ArrowDown01Icon aria-hidden="true" weight="bold" className="size-3" />)}
          </button>
        )
      : children}
  </th>
)

// Shown in a column only where the list is wide enough for it.
const WIDE = 'hidden @xl:table-cell'

/**
 * The people who used the deployment in the last `days` days, a page at a time, ordered and
 * searched by the server: when each was last active, on how many days, in how many workspaces,
 * how many agent turns they started, what those cost and on which model most. Ordered from the
 * menu or a column's heading. On a narrow list the columns that do not fit are left out, the day
 * last active said under the name.
 */
export const UsagePeople = ({ days, reloads }: { days: number; reloads: number }) => {
  const [typed, setTyped] = useState('')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<AdminUsagePeopleSort>('spend')
  // The page turned to, forgotten once what is listed changes, during that render.
  const under = JSON.stringify([query, sort, days])
  const [turned, setTurned] = useState({ under, offset: 0 })
  if (turned.under !== under) setTurned({ under, offset: 0 })
  const offset = turned.under === under ? turned.offset : 0

  useEffect(() => {
    const rest = setTimeout(() => setQuery(typed.trim()), SEARCH_REST_MS)
    return () => clearTimeout(rest)
  }, [typed])

  const { value: page, busy, failed, reload } = useUsageRead(JSON.stringify([under, offset, reloads]), (admin) =>
    admin.getUsagePeople({ days, sort, query: query || undefined, offset, limit: USAGE_PEOPLE_PAGE_SIZE }))
  const now = new Date()

  return (
    <SettingsGroup
      title="People"
      description={page ? `${formatCount(page.total)} ${page.total === 1 ? 'person' : 'people'}${query ? ` matching “${query}”` : ` active in the last ${days} days`}` : undefined}
      plain
    >
      <div className="px-5">
        <ListToolbar noun="people" search={{ value: typed, onChange: setTyped }} order={{ value: sort, options: SORTS, onChange: (id) => setSort(id as AdminUsagePeopleSort) }} />
      </div>
      {page === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading people…</p>}
      {failed !== undefined && (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
          Couldn’t load people: {failed}
          <Button variant="ghost" onClick={reload}>Try again</Button>
        </p>
      )}
      {page !== undefined && (
        <>
          <div aria-busy={busy || undefined} className={cn('@container transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
            <SettingsCard>
              {page.people.length === 0
                ? <p className="py-4 text-kumo-subtle">{query ? `No one matches “${query}”.` : offset > 0 ? 'No more people.' : `No one was active in the last ${days} days.`}</p>
                : (
                    <table className="w-full table-fixed border-collapse text-left">
                      <thead className="border-b border-kumo-line">
                        <tr>
                          <Heading sort={sort} by="name" onSort={setSort} className="w-auto">Name</Heading>
                          <Heading sort={sort} by="lastActive" onSort={setSort} className={cn(WIDE, 'w-24')}>Last active</Heading>
                          <Heading sort={sort} by="activeDays" onSort={setSort} className={cn(WIDE, 'w-16 text-right')}>Days</Heading>
                          <Heading sort={sort} onSort={setSort} className={cn(WIDE, 'w-24 text-right')}>Workspaces</Heading>
                          <Heading sort={sort} onSort={setSort} className={cn(WIDE, 'w-16 text-right')}>Turns</Heading>
                          <Heading sort={sort} by="spend" onSort={setSort} className="w-22 text-right">Spend</Heading>
                          <Heading sort={sort} onSort={setSort} className={cn(WIDE, 'w-34 ps-5')}>Top model</Heading>
                        </tr>
                      </thead>
                      <tbody>
                        {page.people.map((person) => {
                          const lastActive = person.lastActive === undefined ? UNKNOWN : formatActivity(new Date(person.lastActive), now)
                          return (
                            <tr key={person.id} className="border-t border-kumo-line first:border-t-0">
                              <td className="py-3 pe-3">
                                <span title={person.id === person.name ? undefined : person.id} className="block truncate text-kumo-default">{person.name}</span>
                                {/* What the columns left out say, where they are. */}
                                <span className="block truncate text-sm text-kumo-subtle @xl:hidden">
                                  {lastActive} · {formatCount(person.activeDays)} {person.activeDays === 1 ? 'day' : 'days'} active
                                </span>
                              </td>
                              <td className={cn(WIDE, 'truncate py-3 text-kumo-subtle')}>{lastActive}</td>
                              <td className={cn(WIDE, 'py-3 text-right tabular-nums')}>{formatCount(person.activeDays)}</td>
                              <td className={cn(WIDE, 'py-3 text-right tabular-nums')}>{formatCount(person.workspaces)}</td>
                              <td className={cn(WIDE, 'py-3 text-right tabular-nums')}>{formatCount(person.turns)}</td>
                              <td className="py-3 text-right text-kumo-default tabular-nums">{formatMoney(person.spend)}</td>
                              <td title={person.topModel} className={cn(WIDE, 'truncate py-3 ps-5 text-kumo-subtle')}>{person.topModel ? modelName(person.topModel) : UNKNOWN}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  )}
            </SettingsCard>
          </div>
          {(offset > 0 || page.next !== undefined) && (
            <nav aria-label="People pages" className="flex items-center justify-between gap-3 px-5">
              <Button icon={ArrowLeft01Icon} disabled={offset === 0 || busy} onClick={() => setTurned({ under, offset: Math.max(0, offset - USAGE_PEOPLE_PAGE_SIZE) })}>Previous</Button>
              <span aria-live="polite" className="text-sm whitespace-nowrap text-kumo-subtle tabular-nums">
                {formatCount(offset + 1)}–{formatCount(offset + page.people.length)} of {formatCount(page.total)}
              </span>
              <Button disabled={page.next === undefined || busy} onClick={() => page.next !== undefined && setTurned({ under, offset: page.next })}>
                Next
                <ArrowRight01Icon aria-hidden="true" />
              </Button>
            </nav>
          )}
        </>
      )}
    </SettingsGroup>
  )
}
