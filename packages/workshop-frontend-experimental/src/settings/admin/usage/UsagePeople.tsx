import { useEffect, useState, type ReactNode } from 'react'
import { ArrowDown01Icon, ArrowLeft01Icon, ArrowRight01Icon, ArrowUp01Icon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { ADMIN_LIST_MAX_LIMIT } from '@gadgets/workshop-shared/api'
import { Button, formatActivity, ListToolbar, SettingsCard, useNarrowScreen } from '@gadgets/ui'
import { formatCount, formatMoney, isInactive, modelName, serverSorts, sortPeople, UNKNOWN, type PeopleSort } from './usageFigures'
import { useUsageRead } from './useUsageRead'

/** How many people a page of the list has. */
export const USAGE_PEOPLE_PAGE_SIZE = 25

// How long typing rests before what is typed is searched for.
const SEARCH_REST_MS = 250

// What each order is called, the same in a column's heading and in the menu.
const SORT_NAMES: Record<PeopleSort, string> = {
  name: 'Name',
  lastActive: 'Last active',
  activeDays: 'Active days',
  workspaces: 'Workspaces',
  turns: 'Turns',
  spend: 'Spend',
}

// A column's heading, which orders the list by it where it can.
const Heading = ({ sort, by, onSort, className, children }: { sort: PeopleSort; by?: PeopleSort; onSort: (sort: PeopleSort) => void; className?: string; children: ReactNode }) => (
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

export type UsagePeopleProps = {
  days: number
  reloads: number
  /** How many were active in the window, as the overview counts them. */
  active: number
}

/**
 * Everyone on the deployment, with their use of it in the last `days` days, a page at a time:
 * when each was last active, on how many days, in how many workspaces, how many agent turns they
 * started, what those cost and on which model most. Up to a server read's worth, everyone is read
 * at once and ordered and paged here, the inactive last, and by workspaces and turns too; past
 * that the server orders and pages, by what it can. Ordered from a column's heading, or the menu
 * on a narrow screen. On a narrow list the columns that do not fit are left out.
 */
export const UsagePeople = ({ days, reloads, active }: UsagePeopleProps) => {
  const [typed, setTyped] = useState('')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<PeopleSort>('spend')
  const narrow = useNarrowScreen()
  // The page turned to, forgotten once what is listed changes, during that render.
  const under = JSON.stringify([query, sort, days])
  const [turned, setTurned] = useState({ under, offset: 0 })
  if (turned.under !== under) setTurned({ under, offset: 0 })
  const offset = turned.under === under ? turned.offset : 0
  // Where the server's read that holds the page starts, and the order it is asked for.
  const readFrom = Math.floor(offset / ADMIN_LIST_MAX_LIMIT) * ADMIN_LIST_MAX_LIMIT
  const asked = serverSorts(sort) ? sort : 'spend'

  useEffect(() => {
    const rest = setTimeout(() => setQuery(typed.trim()), SEARCH_REST_MS)
    return () => clearTimeout(rest)
  }, [typed])

  const { value: read, busy, failed, reload } = useUsageRead(JSON.stringify([query, asked, days, readFrom, reloads]), async (admin) => ({
    from: readFrom,
    page: await admin.getUsagePeople({ days, sort: asked, query: query || undefined, offset: readFrom, limit: ADMIN_LIST_MAX_LIMIT }),
  }))
  // Everyone listed was read at once, so the order and the pages are this list's own.
  const whole = read !== undefined && read.from === 0 && read.page.next === undefined
  const sortable = (by: PeopleSort) => (whole || serverSorts(by) ? by : undefined)
  const listed = read === undefined ? [] : whole ? sortPeople(read.page.people, sort) : read.page.people
  const start = offset - (read?.from ?? 0)
  const people = listed.slice(start, start + USAGE_PEOPLE_PAGE_SIZE)
  const total = read?.page.total ?? 0
  const hasNext = offset + USAGE_PEOPLE_PAGE_SIZE < total
  const now = new Date()
  const orders = (Object.keys(SORT_NAMES) as PeopleSort[]).filter((each) => sortable(each)).map((id) => ({ id, label: SORT_NAMES[id] }))

  return (
    <section aria-label="People" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 px-5">
        <p aria-live="polite" className="text-sm text-kumo-subtle tabular-nums">
          {read && (query
            ? `${formatCount(total)} matching “${query}”`
            : `${formatCount(total)} ${total === 1 ? 'account' : 'accounts'} · ${formatCount(active)} active`)}
        </p>
        {/* The headings order the list where they show; the menu is for where they do not. */}
        <ListToolbar
          noun="people"
          search={{ value: typed, onChange: setTyped }}
          order={narrow ? { value: sort, options: orders, onChange: (id) => setSort(id as PeopleSort) } : undefined}
        />
      </div>
      {read === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading people…</p>}
      {failed !== undefined && (
        <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
          Couldn’t load people: {failed}
          <Button variant="ghost" onClick={reload}>Try again</Button>
        </p>
      )}
      {read !== undefined && (
        <>
          <div aria-busy={busy || undefined} className={cn('@container transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
            <SettingsCard>
              {people.length === 0
                ? <p className="py-4 text-kumo-subtle">{query ? `No one matches “${query}”.` : offset > 0 ? 'No more people.' : 'No one has an account yet.'}</p>
                : (
                    <table className="w-full table-fixed border-collapse text-left">
                      <thead className="border-b border-kumo-line">
                        <tr>
                          <Heading sort={sort} by="name" onSort={setSort} className="w-auto">{SORT_NAMES.name}</Heading>
                          <Heading sort={sort} by="lastActive" onSort={setSort} className={cn(WIDE, 'w-24')}>{SORT_NAMES.lastActive}</Heading>
                          <Heading sort={sort} by="activeDays" onSort={setSort} className={cn(WIDE, 'w-22 text-right')}>{SORT_NAMES.activeDays}</Heading>
                          <Heading sort={sort} by={sortable('workspaces')} onSort={setSort} className={cn(WIDE, 'w-24 text-right')}>{SORT_NAMES.workspaces}</Heading>
                          <Heading sort={sort} by={sortable('turns')} onSort={setSort} className={cn(WIDE, 'w-16 text-right')}>{SORT_NAMES.turns}</Heading>
                          <Heading sort={sort} by="spend" onSort={setSort} className="w-22 text-right">{SORT_NAMES.spend}</Heading>
                          <Heading sort={sort} onSort={setSort} className={cn(WIDE, 'w-38 ps-4')}>Top model</Heading>
                        </tr>
                      </thead>
                      <tbody>
                        {people.map((person) => {
                          const lastActive = person.lastActive === undefined ? UNKNOWN : formatActivity(new Date(person.lastActive), now)
                          // Nothing in the window: a dash, not a zero that reads as a figure.
                          const idle = isInactive(person)
                          const count = (value: number) => (idle ? UNKNOWN : formatCount(value))
                          return (
                            <tr key={person.id} className="border-t border-kumo-line first:border-t-0">
                              <td className="py-3 pe-3">
                                <span title={person.id === person.name ? undefined : person.id} className="block truncate text-kumo-default">{person.name}</span>
                                {/* What the columns left out say, where they are. */}
                                <span className="block truncate text-sm text-kumo-subtle @xl:hidden">
                                  {idle ? `${lastActive} · not active in this time` : `${lastActive} · ${formatCount(person.activeDays)} ${person.activeDays === 1 ? 'day' : 'days'} active`}
                                </span>
                              </td>
                              <td className={cn(WIDE, 'truncate py-3 text-kumo-subtle')}>{lastActive}</td>
                              <td className={cn(WIDE, 'py-3 text-right tabular-nums', idle && 'text-kumo-subtle')}>{count(person.activeDays)}</td>
                              <td className={cn(WIDE, 'py-3 text-right tabular-nums', idle && 'text-kumo-subtle')}>{count(person.workspaces)}</td>
                              <td className={cn(WIDE, 'py-3 text-right tabular-nums', idle && 'text-kumo-subtle')}>{count(person.turns)}</td>
                              <td className={cn('py-3 text-right tabular-nums', idle ? 'text-kumo-subtle' : 'text-kumo-default')}>{idle ? UNKNOWN : formatMoney(person.spend)}</td>
                              <td title={person.topModel} className={cn(WIDE, 'truncate py-3 ps-4 text-kumo-subtle')}>{person.topModel && !idle ? modelName(person.topModel) : UNKNOWN}</td>
                            </tr>
                          )
                        })}
                      </tbody>
                    </table>
                  )}
            </SettingsCard>
          </div>
          {(offset > 0 || hasNext) && (
            <nav aria-label="People pages" className="flex items-center justify-between gap-3 px-5">
              <Button icon={ArrowLeft01Icon} disabled={offset === 0 || busy} onClick={() => setTurned({ under, offset: Math.max(0, offset - USAGE_PEOPLE_PAGE_SIZE) })}>Previous</Button>
              <span aria-live="polite" className="text-sm whitespace-nowrap text-kumo-subtle tabular-nums">
                {formatCount(offset + 1)}–{formatCount(offset + people.length)} of {formatCount(total)}
              </span>
              <Button disabled={!hasNext || busy} onClick={() => setTurned({ under, offset: offset + USAGE_PEOPLE_PAGE_SIZE })}>
                Next
                <ArrowRight01Icon aria-hidden="true" />
              </Button>
            </nav>
          )}
        </>
      )}
    </section>
  )
}
