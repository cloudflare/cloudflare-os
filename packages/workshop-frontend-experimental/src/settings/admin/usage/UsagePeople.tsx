import { useEffect, useState, type ReactNode } from 'react'
import { ColumnPicker } from '@/components/ColumnPicker'
import { ArrowDown01Icon, ArrowLeft01Icon, ArrowRight01Icon, ArrowUp01Icon } from '@/components/icons'
import { readPeopleColumns, writePeopleColumns, type ColumnChoices } from '@/prefs/insightsColumns'
import { cn } from '@cloudflare/kumo/utils'
import type { AdminUsagePeopleSort, AdminUsagePerson } from '@gadgets/workshop-shared/api'
import { Button, formatActivity, ListToolbar, SettingsCard, Tooltip, useNarrowScreen } from '@gadgets/ui'
import { formatCount, formatMoney, isInactive, modelName, shownColumns, UNKNOWN } from './usageFigures'
import { HINTED, UsageHint } from './UsageHint'
import { useUsageRead } from './useUsageRead'

/** How many people a page of the list has. */
export const USAGE_PEOPLE_PAGE_SIZE = 25

// How long typing rests before what is typed is searched for.
const SEARCH_REST_MS = 250

type Column = {
  id: 'lastActive' | 'activeDays' | 'workspaces' | 'turns' | 'gadgetsBuilt' | 'gadgetsUsed' | 'spend' | 'topModel'
  /** Its heading, which is also its name in the column menu and the sort menu. */
  label: string
  /** More about it, on pointing at its heading. */
  hint?: string
  /** Shown until the viewer chooses otherwise. */
  shown: boolean
  /** Its width on a wide list. */
  width: string
  /** A figure, so at the end of its cell. */
  figure?: boolean
  /** Ordered by, where it can be. */
  sort?: AdminUsagePeopleSort
  /** What its cell says of someone active in the window. */
  value: (person: AdminUsagePerson, now: Date) => string
  /** The same, briefly, for the line under the name where the column does not fit. */
  brief?: (person: AdminUsagePerson, now: Date) => string
}

const lastActiveOf = ({ lastActive }: AdminUsagePerson, now: Date) => (lastActive === undefined ? UNKNOWN : formatActivity(new Date(lastActive), now))
const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// Every column but the name, which always shows, in the order they are in.
const COLUMNS: Column[] = [
  { id: 'lastActive', label: 'Last active', shown: true, width: 'w-24', sort: 'lastActive', value: lastActiveOf },
  { id: 'activeDays', label: 'Active days', shown: true, width: 'w-22', figure: true, sort: 'activeDays', value: (p) => formatCount(p.activeDays), brief: (p) => plural(p.activeDays, 'day', 'days') + ' active' },
  { id: 'workspaces', label: 'Workspaces', shown: false, width: 'w-24', figure: true, sort: 'workspaces', value: (p) => formatCount(p.workspaces), brief: (p) => plural(p.workspaces, 'workspace', 'workspaces') },
  { id: 'turns', label: 'Turns', hint: 'Agent turns they started', shown: false, width: 'w-16', figure: true, sort: 'turns', value: (p) => formatCount(p.turns), brief: (p) => plural(p.turns, 'turn', 'turns') },
  { id: 'gadgetsBuilt', label: 'Gadgets built', hint: 'Gadgets they made', shown: true, width: 'w-28', figure: true, sort: 'gadgetsBuilt', value: (p) => formatCount(p.gadgetsBuilt), brief: (p) => `${formatCount(p.gadgetsBuilt)} built` },
  { id: 'gadgetsUsed', label: 'Gadgets used', hint: 'Different gadgets they opened', shown: true, width: 'w-28', figure: true, sort: 'gadgetsUsed', value: (p) => formatCount(p.gadgetsUsed), brief: (p) => `${formatCount(p.gadgetsUsed)} used` },
  { id: 'spend', label: 'Spend', shown: true, width: 'w-22', figure: true, sort: 'spend', value: (p) => formatMoney(p.spend) },
  { id: 'topModel', label: 'Top model', hint: 'The model most of their spend went to', shown: false, width: 'w-38', value: (p) => (p.topModel ? modelName(p.topModel) : UNKNOWN), brief: (p) => (p.topModel ? modelName(p.topModel) : '') },
]

// A column's heading, which orders the list by it where it can, and says more of it on pointing where it has more to say.
const Heading = ({ sort, by, onSort, hint, className, children }: { sort: AdminUsagePeopleSort; by?: AdminUsagePeopleSort; onSort: (sort: AdminUsagePeopleSort) => void; hint?: string; className?: string; children: ReactNode }) => {
  const button = (to: AdminUsagePeopleSort) => (
    <button type="button" onClick={() => onSort(to)} className={cn('cursor-pointer hover:text-kumo-default', to === sort && 'text-kumo-default', hint && HINTED)}>
      {children}
    </button>
  )
  return (
    <th
      scope="col"
      aria-sort={by && by === sort ? (by === 'name' ? 'ascending' : 'descending') : undefined}
      className={cn('py-3 text-sm font-normal whitespace-nowrap text-kumo-subtle', className)}
    >
      {by
        ? (
            <span className="inline-flex items-center gap-1">
              {hint ? <Tooltip content={hint} delay={200}>{button(by)}</Tooltip> : button(by)}
              {by === sort && (by === 'name' ? <ArrowUp01Icon aria-hidden="true" weight="bold" className="size-3 text-kumo-default" /> : <ArrowDown01Icon aria-hidden="true" weight="bold" className="size-3 text-kumo-default" />)}
            </span>
          )
        : hint ? <UsageHint hint={hint}>{children}</UsageHint> : children}
    </th>
  )
}

// Shown in a column only where the list is wide enough for it.
const WIDE = 'hidden @xl:table-cell'

export type UsagePeopleProps = {
  days: number
  reloads: number
  /** How many were active in the window, as the overview counts them. */
  active: number
}

/**
 * Everyone on the deployment, with their use of it in the last `days` days, a page at a time,
 * ordered and searched by the server, which lists those active in the window first: whichever of
 * when each was last active, on how many days, in how many workspaces, how many agent turns they
 * started, how many gadgets they made and opened, what they cost and on which model most the
 * viewer chose to show (kept on this device). Ordered from a column's heading, or the menu on a
 * narrow screen. On a narrow list only the spend has a column, and the rest chosen are said under
 * the name.
 */
export const UsagePeople = ({ days, reloads, active }: UsagePeopleProps) => {
  const [typed, setTyped] = useState('')
  const [query, setQuery] = useState('')
  const [sort, setSort] = useState<AdminUsagePeopleSort>('spend')
  const [choices, setChoices] = useState<ColumnChoices>(readPeopleColumns)
  const narrow = useNarrowScreen()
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

  const shown = shownColumns(COLUMNS, choices)
  const columns = COLUMNS.filter(({ id }) => shown.has(id))
  // On a narrow list the spend keeps its column; the others are said under the name.
  const said = columns.filter(({ id }) => id !== 'spend')
  const choose = (next: ColumnChoices) => {
    setChoices(next)
    writePeopleColumns(next)
  }
  const isDefault = COLUMNS.every((column) => shown.has(column.id) === column.shown)
  const orders = [{ id: 'name' as const, label: 'Name' }, ...COLUMNS.filter((column) => column.sort).map((column) => ({ id: column.sort!, label: column.label }))]

  return (
    <section aria-label="People" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 px-5">
        <p aria-live="polite" className="text-sm text-kumo-subtle tabular-nums">
          {page && (query
            ? `${formatCount(page.total)} matching “${query}”`
            : `${plural(page.total, 'account', 'accounts')} · ${formatCount(active)} active`)}
        </p>
        {/* The headings order the list where they show; the sort menu is for where they do not. */}
        <ListToolbar
          noun="people"
          search={{ value: typed, onChange: setTyped }}
          order={narrow ? { value: sort, options: orders, onChange: (id) => setSort(id as AdminUsagePeopleSort) } : undefined}
          action={(
            <ColumnPicker
              columns={COLUMNS.map(({ id, label }) => ({ id, label }))}
              shown={shown}
              onShownChange={(id, on) => choose({ ...choices, [id]: on })}
              onReset={isDefault ? undefined : () => choose({})}
            />
          )}
        />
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
                ? <p className="py-4 text-kumo-subtle">{query ? `No one matches “${query}”.` : offset > 0 ? 'No more people.' : 'No one has an account yet.'}</p>
                : (
                    <table className="w-full table-fixed border-collapse text-left">
                      <thead className="border-b border-kumo-line">
                        <tr>
                          <Heading sort={sort} by="name" onSort={setSort} className="w-auto min-w-40">Name</Heading>
                          {columns.map((column) => (
                            <Heading
                              key={column.id}
                              sort={sort}
                              by={column.sort}
                              onSort={setSort}
                              hint={column.hint}
                              className={cn(column.id !== 'spend' && WIDE, column.width, column.figure && 'text-right', column.id === 'topModel' && 'ps-4')}
                            >
                              {column.label}
                            </Heading>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {page.people.map((person) => {
                          // Nothing in the window: a dash, not a zero that reads as a figure.
                          const idle = isInactive(person)
                          const briefs = idle
                            ? [lastActiveOf(person, now), 'not active in this time']
                            : said.map((column) => (column.brief ?? column.value)(person, now)).filter(Boolean)
                          return (
                            <tr key={person.id} className="border-t border-kumo-line first:border-t-0">
                              <td className="py-3 pe-3">
                                <span title={person.id === person.name ? undefined : person.id} className="block truncate text-kumo-default">{person.name}</span>
                                {/* What the columns left out say, where they are. */}
                                {briefs.length > 0 && <span className="block text-sm text-kumo-subtle @xl:hidden">{briefs.join(' · ')}</span>}
                              </td>
                              {columns.map((column) => (
                                <td
                                  key={column.id}
                                  className={cn(
                                    column.id !== 'spend' && WIDE,
                                    'truncate py-3 tabular-nums',
                                    column.figure && 'text-right',
                                    column.id === 'topModel' && 'ps-4',
                                    idle || column.id === 'lastActive' || column.id === 'topModel' ? 'text-kumo-subtle' : 'text-kumo-default',
                                  )}
                                >
                                  {idle && column.id !== 'lastActive' ? UNKNOWN : column.value(person, now)}
                                </td>
                              ))}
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
    </section>
  )
}
