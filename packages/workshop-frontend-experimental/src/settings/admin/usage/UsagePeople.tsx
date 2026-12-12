import { useState } from 'react'
import { ColumnPicker } from '@/components/ColumnPicker'
import { readPeopleColumns, writePeopleColumns, type ColumnChoices } from '@/prefs/insightsColumns'
import { cn } from '@cloudflare/kumo/utils'
import type { AdminUsagePeopleSort, AdminUsagePerson } from '@gadgets/workshop-shared/api'
import { formatActivity, ListToolbar, SettingsCard, useNarrowScreen } from '@gadgets/ui'
import { formatCount, formatLastActive, formatMoney, isInactive, modelName, shownColumns, UNKNOWN } from './usageFigures'
import { Briefs, orderFrom, Pager, ReadFailed, SortHeading, usePageTurned, useSearch, WIDE, type Order } from './UsageList'
import { UsagePerson } from './UsagePerson'
import { useUsageRead } from './useUsageRead'

/** How many people a page of the list has. */
export const USAGE_PEOPLE_PAGE_SIZE = 25

type Column = {
  id: 'lastActive' | 'activeDays' | 'peopleReached' | 'blueprintCopies' | 'workspaces' | 'turns' | 'gadgetsBuilt' | 'gadgetsUsed' | 'spend' | 'topModel'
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

const lastActiveOf = ({ lastActive }: AdminUsagePerson, now: Date) => (lastActive === undefined ? UNKNOWN : formatLastActive(lastActive, now, formatActivity))
const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// Every column but the name, which always shows, in the order they are in.
const COLUMNS: Column[] = [
  { id: 'lastActive', label: 'Last active', shown: true, width: 'w-24', sort: 'lastActive', value: lastActiveOf },
  { id: 'activeDays', label: 'Active days', shown: true, width: 'w-24', figure: true, sort: 'activeDays', value: (p) => formatCount(p.activeDays), brief: (p) => `${plural(p.activeDays, 'day', 'days')} active` },
  { id: 'peopleReached', label: 'People reached', hint: 'Other people who opened a gadget they own', shown: true, width: 'w-34', figure: true, sort: 'peopleReached', value: (p) => formatCount(p.peopleReached), brief: (p) => `reached ${plural(p.peopleReached, 'person', 'people')}` },
  { id: 'blueprintCopies', label: 'Blueprint copies', hint: 'Gadgets made from blueprints they published', shown: true, width: 'w-36', figure: true, sort: 'blueprintCopies', value: (p) => formatCount(p.blueprintCopies), brief: (p) => plural(p.blueprintCopies, 'blueprint copy', 'blueprint copies') },
  { id: 'workspaces', label: 'Workspaces', shown: false, width: 'w-24', figure: true, sort: 'workspaces', value: (p) => formatCount(p.workspaces), brief: (p) => plural(p.workspaces, 'workspace', 'workspaces') },
  { id: 'turns', label: 'Turns', hint: 'Agent turns they started', shown: false, width: 'w-16', figure: true, sort: 'turns', value: (p) => formatCount(p.turns), brief: (p) => plural(p.turns, 'turn', 'turns') },
  { id: 'gadgetsBuilt', label: 'Gadgets built', hint: 'Gadgets they made', shown: false, width: 'w-28', figure: true, sort: 'gadgetsBuilt', value: (p) => formatCount(p.gadgetsBuilt), brief: (p) => `${formatCount(p.gadgetsBuilt)} built` },
  { id: 'gadgetsUsed', label: 'Gadgets used', hint: 'Different gadgets they opened', shown: false, width: 'w-28', figure: true, sort: 'gadgetsUsed', value: (p) => formatCount(p.gadgetsUsed), brief: (p) => `${formatCount(p.gadgetsUsed)} used` },
  { id: 'spend', label: 'Spend', shown: true, width: 'w-22', figure: true, sort: 'spend', value: (p) => formatMoney(p.spend) },
  { id: 'topModel', label: 'Top model', hint: 'The model most of their spend went to', shown: false, width: 'w-38', value: (p) => (p.topModel ? modelName(p.topModel) : UNKNOWN), brief: (p) => (p.topModel ? modelName(p.topModel) : '') },
]

const DEFAULT_ORDER: Order<AdminUsagePeopleSort> = { by: 'peopleReached', direction: 'desc' }

export type UsagePeopleProps = {
  days: number
  reloads: number
  /** How many were active in the window, as the overview counts them. */
  active: number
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
export const UsagePeople = ({ days, reloads, active }: UsagePeopleProps) => {
  const { typed, setTyped, query } = useSearch()
  const [order, setOrder] = useState(DEFAULT_ORDER)
  const [choices, setChoices] = useState<ColumnChoices>(readPeopleColumns)
  const [chosen, setChosen] = useState<AdminUsagePerson>()
  const narrow = useNarrowScreen()
  const under = JSON.stringify([query, order, days])
  const [offset, turn] = usePageTurned(under)

  const { value: page, busy, failed, reload } = useUsageRead(JSON.stringify([under, offset, reloads]), (admin) =>
    admin.getUsagePeople({ days, sort: order.by, direction: order.direction, query: query || undefined, offset, limit: USAGE_PEOPLE_PAGE_SIZE }))
  const now = new Date()

  const shown = shownColumns(COLUMNS, choices)
  const columns = COLUMNS.filter(({ id }) => shown.has(id))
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
        <p aria-live="polite" className="text-sm text-kumo-subtle tabular-nums">
          {page && (query
            ? `${formatCount(page.total)} matching “${query}”`
            : `${plural(page.total, 'account', 'accounts')} · ${formatCount(active)} active`)}
        </p>
        {/* The headings order the list where they show; the sort menu is for where they do not. */}
        <ListToolbar
          noun="people"
          search={{ value: typed, onChange: setTyped }}
          order={narrow ? { value: order.by, options: orders, onChange: (id) => setOrder({ by: id as AdminUsagePeopleSort, direction: id === 'name' ? 'asc' : 'desc' }) } : undefined}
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
      {failed !== undefined && <ReadFailed what="people" onRetry={reload} />}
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
                          <SortHeading order={order} by="name" onSort={sortBy} className="w-auto min-w-40">Name</SortHeading>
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
                          // Nothing in the window: a dash, not a zero that reads as a figure.
                          const idle = isInactive(person)
                          const briefs = idle
                            ? [lastActiveOf(person, now), 'not active in this time']
                            : said.map((column) => (column.brief ?? column.value)(person, now)).filter(Boolean)
                          return (
                            // The whole row shows the person to a pointer; its name is the button for the keyboard.
                            <tr key={person.id} onClick={() => setChosen(person)} className="cursor-pointer border-t border-kumo-line first:border-t-0 hover:bg-kumo-contrast/3">
                              <td className="py-3 pe-3">
                                <button
                                  type="button"
                                  title={person.id === person.name ? undefined : person.id}
                                  onClick={(event) => {
                                    event.stopPropagation()
                                    setChosen(person)
                                  }}
                                  className="block max-w-full cursor-pointer truncate text-left text-kumo-default hover:underline"
                                >
                                  {person.name}
                                </button>
                                <Briefs briefs={briefs} />
                              </td>
                              {columns.map((column) => (
                                <td
                                  key={column.id}
                                  className={cn(
                                    column.id !== kept && WIDE,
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
          <Pager label="People pages" offset={offset} count={page.people.length} total={page.total} next={page.next} pageSize={USAGE_PEOPLE_PAGE_SIZE} busy={busy} onTurn={turn} />
        </>
      )}
      <UsagePerson person={chosen} days={days} onClose={() => setChosen(undefined)} />
    </section>
  )
}
