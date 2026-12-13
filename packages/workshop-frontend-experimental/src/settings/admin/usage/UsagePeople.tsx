import { useState } from 'react'
import { ColumnPicker } from '@/components/ColumnPicker'
import { readPeopleColumns, writePeopleColumns, type ColumnChoices } from '@/prefs/insightsColumns'
import { cn } from '@cloudflare/kumo/utils'
import { ADMIN_USAGE_TIERS, type AdminUsagePeopleSort, type AdminUsagePerson, type AdminUsageTier } from '@gadgets/workshop-shared/api'
import { Button, ListToolbar, SettingsCard, useNarrowScreen } from '@gadgets/ui'
import { formatCount, formatDayWithYear, formatLastDay, formatMoney, isInactive, modelName, shownColumns, SOURCE_NAMES, UNKNOWN, utcDay, type UsageNarrow, type UsageSpendOn } from './usageFigures'
import { Briefs, orderFrom, Pager, PINNED, ReadFailed, ScrollTable, SortHeading, tableWidth, useFirstPageOn, useSearch, WIDE, type Order } from './UsageList'
import { UsageFilterMenu } from './UsageFilterMenu'
import { Dash } from './UsageHint'
import { TIER_NAMES } from './UsageOverview'
import { useShowUsage, type UsageItem } from './usageShow'
import { useUsageRead } from './useUsageRead'

/** How many people a page of the list has. */
export const USAGE_PEOPLE_PAGE_SIZE = 25

type Column = {
  id: 'lastActive' | 'tier' | 'activeDays' | 'peopleReached' | 'blueprintCopies' | 'workspaces' | 'turns' | 'gadgetsBuilt' | 'gadgetsUsed' | 'spend' | 'topModel'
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
  /** The exact value, on pointing at the cell. */
  title?: (person: AdminUsagePerson) => string | undefined
  /** Why it does not apply to someone, where it does not: their cell is a dash that says so. */
  why?: (person: AdminUsagePerson) => string | undefined
}

const lastActiveOf = ({ lastActive }: AdminUsagePerson, now: Date) => (lastActive === undefined ? 'Never' : formatLastDay(lastActive, utcDay(now)))
const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// Every column but the name, which always shows, in the order they are in.
const COLUMNS: Column[] = [
  { id: 'lastActive', label: 'Last active', hint: 'The last day they were active, in UTC', shown: true, width: 'w-24', sort: 'lastActive', value: lastActiveOf, title: (p) => p.lastActive && `${formatDayWithYear(p.lastActive)} (UTC)` },
  { id: 'tier', label: 'How often', hint: 'How often they are active, over their last 28 days', shown: true, width: 'w-28', value: (p) => TIER_NAMES[p.tier], brief: (p) => TIER_NAMES[p.tier] },
  { id: 'activeDays', label: 'Active days', shown: true, width: 'w-24', figure: true, sort: 'activeDays', value: (p) => formatCount(p.activeDays), brief: (p) => `${plural(p.activeDays, 'day', 'days')} active` },
  { id: 'spend', label: 'Spend', shown: true, width: 'w-24', figure: true, sort: 'spend', value: (p) => formatMoney(p.spend), brief: (p) => `${formatMoney(p.spend)} spent` },
  { id: 'peopleReached', label: 'Others reached', hint: 'Other people who opened a gadget they own', shown: true, width: 'w-34', figure: true, sort: 'peopleReached', value: (p) => formatCount(p.peopleReached), brief: (p) => `reached ${plural(p.peopleReached, 'person', 'people')}` },
  { id: 'blueprintCopies', label: 'Copies of their blueprints', hint: 'Gadgets made from blueprints they published; built-in blueprints have no author, so their copies are no one’s', shown: true, width: 'w-52', figure: true, sort: 'blueprintCopies', value: (p) => formatCount(p.blueprintCopies), brief: (p) => plural(p.blueprintCopies, 'blueprint copy', 'blueprint copies') },
  { id: 'workspaces', label: 'Workspaces', shown: false, width: 'w-24', figure: true, sort: 'workspaces', value: (p) => formatCount(p.workspaces), brief: (p) => plural(p.workspaces, 'workspace', 'workspaces') },
  { id: 'turns', label: 'Turns', hint: 'Agent turns they started', shown: false, width: 'w-16', figure: true, sort: 'turns', value: (p) => formatCount(p.turns), brief: (p) => plural(p.turns, 'turn', 'turns') },
  { id: 'gadgetsBuilt', label: 'Gadgets built', hint: 'Gadgets they made', shown: true, width: 'w-28', figure: true, sort: 'gadgetsBuilt', value: (p) => formatCount(p.gadgetsBuilt), brief: (p) => `${formatCount(p.gadgetsBuilt)} built` },
  { id: 'gadgetsUsed', label: 'Gadgets used', hint: 'Different gadgets they opened', shown: false, width: 'w-28', figure: true, sort: 'gadgetsUsed', value: (p) => formatCount(p.gadgetsUsed), brief: (p) => `${formatCount(p.gadgetsUsed)} used` },
  { id: 'topModel', label: 'Top model', hint: 'The model most of their spend went to', shown: false, width: 'w-38', value: (p) => (p.topModel ? modelName(p.topModel) : UNKNOWN), brief: (p) => (p.topModel ? modelName(p.topModel) : ''), why: (p) => (p.topModel ? undefined : 'No model spend in this time') },
]

const DEFAULT_ORDER: Order<AdminUsagePeopleSort> = { by: 'peopleReached', direction: 'desc' }

/** Whom the list is narrowed to: everyone, the engaged, a tier, or those who dropped off. */
type PeopleFilter = 'all' | 'engaged' | AdminUsageTier | 'droppedOff'

const FILTERS: { id: PeopleFilter; label: string }[] = [
  { id: 'all', label: 'Everyone' },
  { id: 'engaged', label: 'Engaged' },
  ...ADMIN_USAGE_TIERS.map((tier) => ({ id: tier, label: TIER_NAMES[tier] })),
  { id: 'droppedOff', label: 'Dropped off' },
]

// What a narrowed list is said to be of, over it.
const FILTER_NOUNS: Record<Exclude<PeopleFilter, 'all'>, string> = {
  engaged: 'active most days or weekly',
  new: 'new',
  frequent: 'active most days',
  weekly: 'active weekly',
  occasional: 'active now and then',
  inactive: 'not active',
  droppedOff: 'who dropped off',
}

export type UsagePeopleProps = {
  days: number
  reloads: number
  /** How many were active in the window, as the overview counts them. */
  active: number
  /** What it is ordered by at first, where a figure on the overview led here. */
  sort?: AdminUsagePeopleSort
  /** What it is narrowed to and the page it is turned to, which the address keeps. */
  narrow: UsageNarrow
  /** Narrows it, or turns its page, as a step that going back undoes. */
  onNarrow: (narrow: UsageNarrow) => void
}

/**
 * Everyone on the deployment, with their use of it in the last `days` days, a page at a time,
 * ordered and searched by the server, which lists those active in the window first, those whose
 * gadgets reached most people first until another order is chosen from a heading (the same again
 * turns it round) or the menu on a narrow screen: whichever of when each was last active, on how
 * many days, how many other people their gadgets reached, how many copies were made of their
 * blueprints, in how many workspaces, how many agent turns they started, how many gadgets they
 * made and opened, what they cost and on which model most the viewer chose to show (kept on this
 * device). On a narrow list only the figure ordered by (or the spend) has a column, and the rest
 * chosen are said under the name. Choosing someone shows what they did.
 */
export const UsagePeople = ({ days, reloads, active, sort, narrow, onNarrow }: UsagePeopleProps) => {
  const { typed, setTyped, query } = useSearch()
  const [order, setOrder] = useState<Order<AdminUsagePeopleSort>>(sort ? { by: sort, direction: sort === 'name' ? 'asc' : 'desc' } : DEFAULT_ORDER)
  const filter = (narrow.show as PeopleFilter | undefined) ?? 'all'
  const setFilter = (next: PeopleFilter) => onNarrow({ ...narrow, show: next === 'all' ? undefined : next, page: undefined })
  // Spend on one model or source, which those listed are narrowed to and their spend is of.
  const { model, source } = narrow
  const spendOn: UsageSpendOn | undefined = model !== undefined ? { model } : source !== undefined ? { source } : undefined
  const spentOn = spendOn && ('model' in spendOn ? modelName(spendOn.model) : SOURCE_NAMES[spendOn.source])
  const everyone = () => onNarrow({})
  const show = useShowUsage()
  const [choices, setChoices] = useState<ColumnChoices>(readPeopleColumns)
  const showPerson = (person: AdminUsagePerson) => show({ kind: 'person', person } satisfies UsageItem)
  const smallScreen = useNarrowScreen()
  const offset = ((narrow.page ?? 1) - 1) * USAGE_PEOPLE_PAGE_SIZE
  const turn = (next: number) => onNarrow({ ...narrow, page: next > 0 ? next / USAGE_PEOPLE_PAGE_SIZE + 1 : undefined })
  useFirstPageOn(JSON.stringify([query, order]), narrow, onNarrow)
  const under = JSON.stringify([query, order, filter, spendOn, days])

  const { value: page, busy, failed, reload } = useUsageRead(JSON.stringify([under, offset, reloads]), (admin) =>
    admin.getUsagePeople({
      days,
      sort: order.by,
      direction: order.direction,
      query: query || undefined,
      tier: filter === 'all' || filter === 'droppedOff' || filter === 'engaged' ? undefined : filter,
      droppedOff: filter === 'droppedOff' || undefined,
      engaged: filter === 'engaged' || undefined,
      // One or the other, as the server takes no more.
      ...(spendOn && ('model' in spendOn ? { model: spendOn.model } : { source: spendOn.source })),
      offset,
      limit: USAGE_PEOPLE_PAGE_SIZE,
    }))
  const now = new Date()

  const shown = shownColumns(COLUMNS, choices)
  // The column ordered by shows, chosen or not, so that the order can be seen.
  const columns = COLUMNS.filter(({ id, sort: by }) => shown.has(id) || by === order.by)
    // Narrowed to spend on one model or source, the spend shown is that spend.
    .map((column): Column => (column.id === 'spend' && spentOn
      ? { ...column, label: `Spend on ${spentOn}`, width: 'w-48', value: (p) => formatMoney(p.spendOn ?? 0), brief: (p) => `${formatMoney(p.spendOn ?? 0)} on ${spentOn}` }
      : column))
  // On a narrow list the figure ordered by keeps its column, or else the spend; the others are said under the name.
  const kept = columns.find((column) => column.figure && column.sort === order.by)?.id ?? 'spend'
  const said = columns.filter(({ id }) => id !== kept)
  const choose = (next: ColumnChoices) => {
    setChoices(next)
    writePeopleColumns(next)
  }
  const isDefault = COLUMNS.every((column) => shown.has(column.id) === column.shown)
  const orders = [{ id: 'name' as const, label: 'Name' }, ...COLUMNS.filter((column) => column.sort).map((column) => ({ id: column.sort!, label: column.label }))]
  const sortBy = (by: AdminUsagePeopleSort) => setOrder((current) => orderFrom(current, by, 'name'))

  return (
    <section aria-label="People" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 px-5">
        <p aria-live="polite" className="flex flex-wrap items-baseline gap-x-2 text-sm text-kumo-subtle tabular-nums">
          {page && (query || filter !== 'all' || spentOn
            ? page.total > 0 && (
                <span>
                  {[
                    [plural(page.total, 'account', 'accounts'), filter !== 'all' && FILTER_NOUNS[filter], query && `matching “${query}”`].filter(Boolean).join(' '),
                    spentOn && `spend on ${spentOn}`,
                  ].filter(Boolean).join(' · ')}
                </span>
              )
            : <span>{`${plural(page.total, 'account', 'accounts')} · ${formatCount(active)} active`}</span>)}
          {/* The narrowing said where it is set, and taken off there too. */}
          {(filter !== 'all' || spentOn) && page && page.total > 0 && (
            <button type="button" onClick={everyone} className="cursor-pointer rounded-sm text-kumo-default underline decoration-current/40 underline-offset-4">
              Show everyone
            </button>
          )}
        </p>
        {/* The headings order the list where they show; the sort menu is for where they do not. */}
        <ListToolbar
          noun="people"
          search={{ value: typed, onChange: setTyped }}
          order={smallScreen ? { value: order.by, options: orders, onChange: (id) => setOrder({ by: id as AdminUsagePeopleSort, direction: id === 'name' ? 'asc' : 'desc' }) } : undefined}
          action={(
            <div className="flex gap-2">
              <UsageFilterMenu choices={[{ id: 'show', label: 'Show', options: FILTERS, value: filter, default: 'all', onChange: (id) => setFilter(id as PeopleFilter) }]} />
              <ColumnPicker
                columns={COLUMNS.map(({ id, label }) => ({ id, label }))}
                shown={shown}
                onShownChange={(id, on) => choose({ ...choices, [id]: on })}
                onReset={isDefault ? undefined : () => choose({})}
              />
            </div>
          )}
        />
      </div>
      {page === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading people…</p>}
      {failed !== undefined && <ReadFailed what="people" onRetry={reload} />}
      {page !== undefined && (
        <>
          <div aria-busy={busy || undefined} className={cn('@container transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
            <SettingsCard>
              {page.people.length === 0
                ? (
                    <p className="flex flex-wrap items-center gap-3 py-4 text-kumo-subtle">
                      {query ? `No one matches “${query}”.` : filter !== 'all' || spentOn ? 'No one here.' : offset > 0 ? 'No more people.' : 'No one has an account yet.'}
                      {(query || filter !== 'all' || spentOn) && <Button variant="ghost" onClick={() => { setTyped(''); everyone() }}>Show everyone</Button>}
                    </p>
                  )
                : (
                    <ScrollTable minWidth={tableWidth(columns.map(({ width }) => width))}>
                      <thead className="border-b border-kumo-line">
                        <tr>
                          <SortHeading order={order} by="name" onSort={sortBy} className={cn(PINNED, 'w-auto')}>Name</SortHeading>
                          {columns.map((column) => (
                            <SortHeading
                              key={column.id}
                              order={order}
                              by={column.sort}
                              onSort={sortBy}
                              hint={column.hint}
                              className={cn(column.id !== kept && WIDE, column.width, column.figure && 'text-right', column.id === 'topModel' && 'ps-4')}
                            >
                              {column.label}
                            </SortHeading>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {page.people.map((person) => {
                          // Nothing in the window: zeros, quieter, and said so on a narrow list.
                          const idle = isInactive(person)
                          const briefs = idle
                            ? [lastActiveOf(person, now), 'not active in this time']
                            : said.map((column) => (column.brief ?? column.value)(person, now)).filter(Boolean)
                          return (
                            // The whole row shows the person to a pointer; its name is the button for the keyboard.
                            <tr key={person.id} onClick={() => showPerson(person)} className="cursor-pointer border-t border-kumo-line first:border-t-0">
                              <td className={cn(PINNED, 'py-3 pe-3')}>
                                <button
                                  type="button"
                                  title={person.id === person.name ? undefined : person.id}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    showPerson(person)
                                  }}
                                  className="flex max-w-full cursor-pointer items-center gap-2 rounded-sm text-left text-kumo-default hover:underline focus-visible:outline-offset-2"
                                >
                                  <span className="truncate">{person.name}</span>
                                  {/* Quiet, as a tag on a row is elsewhere. */}
                                  {person.isAdmin && <span className="shrink-0 rounded-md bg-kumo-contrast/6 px-1.5 text-xs text-kumo-subtle no-underline">Admin</span>}
                                </button>
                                <Briefs briefs={briefs} />
                              </td>
                              {columns.map((column) => (
                                <td
                                  key={column.id}
                                  title={column.title?.(person)}
                                  className={cn(
                                    column.id !== kept && WIDE,
                                    'truncate py-3 tabular-nums',
                                    column.figure && 'text-right',
                                    column.id === 'topModel' && 'ps-4',
                                    idle || column.id === 'lastActive' || column.id === 'topModel' ? 'text-kumo-subtle' : 'text-kumo-default',
                                  )}
                                >
                                  {column.why?.(person) ? <Dash why={column.why(person)!} /> : column.value(person, now)}
                                </td>
                              ))}
                            </tr>
                          )
                        })}
                      </tbody>
                    </ScrollTable>
                  )}
            </SettingsCard>
          </div>
          <Pager label="People pages" offset={offset} count={page.people.length} total={page.total} next={page.next} pageSize={USAGE_PEOPLE_PAGE_SIZE} busy={busy} onTurn={turn} />
        </>
      )}
    </section>
  )
}
