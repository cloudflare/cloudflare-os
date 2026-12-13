import { useState } from 'react'
import { ColumnPicker } from '@/components/ColumnPicker'
import { ServiceStack } from '@/components/ServiceStack'
import { readGadgetsColumns, writeGadgetsColumns, type ColumnChoices } from '@/prefs/insightsColumns'
import { cn } from '@cloudflare/kumo/utils'
import { ADMIN_USAGE_SHARING, type AdminUsageGadget, type AdminUsageGadgetFilter, type AdminUsageGadgetSort, type AdminUsageOverview, type AdminUsageSharing } from '@gadgets/workshop-shared/api'
import { Button, ListToolbar, SettingsCard, useNarrowScreen } from '@gadgets/ui'
import { formatCount, formatDayWithYear, formatLastDay, formatMoney, noCallsSaid, shownColumns, UNKNOWN, utcDay, type UsageNarrow } from './usageFigures'
import { GADGET_PEOPLE_HINTS, madeBy, SHARING_DETAILS, SHARING_NAMES, workspaceLine } from './usageWords'
import { Dash } from './UsageHint'
import { UsageFilterMenu } from './UsageFilterMenu'
import { gadgetItem, useShowUsage } from './usageShow'
import { Briefs, orderFrom, Pager, PINNED, ReadFailed, RowName, ScrollTable, SortHeading, tableWidth, useFirstPageOn, useSearch, WIDE, type Order } from './UsageList'
import { useServices, vendorFace } from './useServices'
import { useUsageRead } from './useUsageRead'

/** How many gadgets a page of the list has. */
export const USAGE_GADGETS_PAGE_SIZE = 25

type Column = {
  id: 'owner' | 'sharing' | 'created' | 'lastUsed' | 'usersBesidesOwner' | 'users' | 'opens' | 'runs' | 'workspaceSpend' | 'services'
  /** Its heading, which is also its name in the column menu and the sort menu. */
  label: string
  hint?: string
  shown: boolean
  /** Its width; none for one said under the title rather than in a column of its own. */
  width?: string
  figure?: boolean
  sort?: AdminUsageGadgetSort
  /** What its cell says; for the services, their logos instead. */
  value: (gadget: AdminUsageGadget, today: string) => string
  /** The same, briefly, for the line under the title where the column does not fit. */
  brief?: (gadget: AdminUsageGadget, today: string) => string
  /** The exact value, on pointing at the cell. */
  title?: (gadget: AdminUsageGadget) => string | undefined
  /** Why it does not apply to a gadget, where it does not: its cell is a dash that says so. */
  why?: (gadget: AdminUsageGadget) => string | undefined
}

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// What the gatekeepers column counts, before the day its calls were first recorded is known.
const GATEKEEPERS_HINT = 'Gatekeepers its own code, UI or hooks called in this time; not those its people’s chats called'

// Every column but the title, which always shows, in the order they are in. The owner is said under the title.
const COLUMNS: Column[] = [
  { id: 'owner', label: 'Owner', shown: true, value: (g) => g.owner?.name ?? '' },
  { id: 'sharing', label: 'Sharing', hint: 'Who can reach it: its owner alone, collaborators, or anyone with its link', shown: true, width: 'w-22', value: (g) => SHARING_NAMES[g.sharing], brief: (g) => SHARING_NAMES[g.sharing], title: (g) => SHARING_DETAILS[g.sharing] },
  { id: 'created', label: 'Made', shown: false, width: 'w-22', sort: 'created', value: (g, today) => (g.created ? formatLastDay(g.created, today) : UNKNOWN), brief: (g, today) => (g.created ? `made ${formatLastDay(g.created, today)}` : ''), title: (g) => g.created && formatDayWithYear(g.created), why: (g) => (g.created ? undefined : 'Made before usage was recorded') },
  { id: 'lastUsed', label: 'Last used', shown: true, width: 'w-24', sort: 'lastUsed', value: (g, today) => (g.lastUsed ? formatLastDay(g.lastUsed, today) : 'Never'), brief: (g, today) => (g.lastUsed ? `used ${formatLastDay(g.lastUsed, today)}` : 'never used'), title: (g) => g.lastUsed && formatDayWithYear(g.lastUsed) },
  { id: 'usersBesidesOwner', label: 'Others using', hint: GADGET_PEOPLE_HINTS.usersBesidesOwner, shown: true, width: 'w-28', figure: true, sort: 'usersBesidesOwner', value: (g) => formatCount(g.usersBesidesOwner) },
  { id: 'users', label: 'Everyone using', hint: GADGET_PEOPLE_HINTS.users, shown: false, width: 'w-32', figure: true, sort: 'users', value: (g) => formatCount(g.users), brief: (g) => plural(g.users, 'person', 'people') },
  { id: 'opens', label: 'Opens', hint: 'Counted once per person a day', shown: true, width: 'w-20', figure: true, sort: 'opens', value: (g) => formatCount(g.opens), brief: (g) => plural(g.opens, 'open', 'opens') },
  { id: 'runs', label: 'Runs', hint: 'Times a schedule, event or callback woke it', shown: true, width: 'w-18', figure: true, sort: 'runs', value: (g) => formatCount(g.runs), brief: (g) => plural(g.runs, 'run', 'runs') },
  { id: 'workspaceSpend', label: 'Workspace spend', hint: 'Spend in its workspace, shared by every gadget there', shown: false, width: 'w-36', figure: true, sort: 'spend', value: (g) => formatMoney(g.workspaceSpend), brief: (g) => `${formatMoney(g.workspaceSpend)} in its workspace` },
  { id: 'services', label: 'Gatekeepers', hint: GATEKEEPERS_HINT, shown: true, width: 'w-34', value: () => '' },
]

const FILTERS: { id: AdminUsageGadgetFilter | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'used', label: 'Opened' },
  { id: 'unused', label: 'Not opened' },
  { id: 'usedByOthers', label: 'Used by others' },
  { id: 'madeInWindow', label: 'Made in this time' },
  { id: 'runsNotOpened', label: 'Ran but never opened' },
  { id: 'ownerInactive', label: 'Owner inactive' },
]

const SHARING_FILTERS: { id: AdminUsageSharing | 'all'; label: string }[] = [
  { id: 'all', label: 'Any' },
  ...ADMIN_USAGE_SHARING.map((sharing) => ({ id: sharing, label: SHARING_NAMES[sharing] })),
]

// How many of the listed gadgets each way of reaching them has, in words.
const SHARING_COUNTS: Record<AdminUsageSharing, string> = { private: 'private', shared: 'shared', link: 'by link' }

// What a narrowed list is said to be of, over it.
const FILTER_NOUNS: Record<AdminUsageGadgetFilter, string> = {
  used: 'opened',
  unused: 'not opened',
  usedByOthers: 'used by others',
  madeInWindow: 'made in this time',
  runsNotOpened: 'that ran but were never opened',
  ownerInactive: 'whose owner wasn’t active',
}

const DEFAULT_ORDER: Order<AdminUsageGadgetSort> = { by: 'usersBesidesOwner', direction: 'desc' }

export type UsageGadgetsProps = {
  days: number
  reloads: number
  /** What it is ordered by and narrowed to at first, where a figure on the overview led here. */
  sort?: AdminUsageGadgetSort
  /** What it is narrowed to and the page it is turned to, which the address keeps. */
  narrow: UsageNarrow
  /** Narrows it, or turns its page, as a step that going back undoes. */
  onNarrow: (narrow: UsageNarrow) => void
  /** The window's first day, YYYY-MM-DD. */
  from: string
  /** The overview's gadget counts, for the line over the list. */
  totals: AdminUsageOverview['gadgets']
}

/**
 * Every gadget on the deployment with its use in the last `days` days, a page at a time, ordered,
 * searched and narrowed (opened, not opened, used by others, made in the window, run but never
 * opened, or its owner inactive; and by sharing) by the server, those used by
 * people besides their owner first: who owns it and in which workspace, who can reach it, when it
 * was made and last used, how many people used it, how often, how often it ran on its own, its
 * workspace's spend, which every gadget there shares, and the gatekeepers it called, whichever of
 * those the viewer chose to show (kept on this device). The table scrolls sideways within its card
 * where it is wider, the title kept in view; on a narrow list only the people besides the owner
 * have a column, and the rest chosen are said under the title. Choosing a gadget shows it whole.
 */
export const UsageGadgets = ({ days, from, reloads, totals, sort, narrow, onNarrow }: UsageGadgetsProps) => {
  const { typed, setTyped, query } = useSearch()
  const [order, setOrder] = useState<Order<AdminUsageGadgetSort>>(sort ? { by: sort, direction: 'desc' } : DEFAULT_ORDER)
  const filter = (narrow.show as AdminUsageGadgetFilter | undefined) ?? 'all'
  const sharing = narrow.sharing ?? 'all'
  const setFilter = (next: AdminUsageGadgetFilter | 'all') => onNarrow({ ...narrow, show: next === 'all' ? undefined : next, page: undefined })
  const setSharing = (next: AdminUsageSharing | 'all') => onNarrow({ ...narrow, sharing: next === 'all' ? undefined : next, page: undefined })
  const [choices, setChoices] = useState<ColumnChoices>(readGadgetsColumns)
  const show = useShowUsage()
  const smallScreen = useNarrowScreen()
  const services = useServices()
  const offset = ((narrow.page ?? 1) - 1) * USAGE_GADGETS_PAGE_SIZE
  const turn = (next: number) => onNarrow({ ...narrow, page: next > 0 ? next / USAGE_GADGETS_PAGE_SIZE + 1 : undefined })
  useFirstPageOn(JSON.stringify([query, order]), narrow, onNarrow)
  const under = JSON.stringify([query, order, filter, sharing, days])

  const { value: page, busy, failed, reload } = useUsageRead(JSON.stringify([under, offset, reloads]), (admin) =>
    admin.getUsageGadgets({ days, sort: order.by, direction: order.direction, query: query || undefined, filter: filter === 'all' ? undefined : filter, sharing: sharing === 'all' ? undefined : sharing, offset, limit: USAGE_GADGETS_PAGE_SIZE }))
  const today = utcDay(Date.now())

  const shown = shownColumns(COLUMNS, choices)
  // The column ordered by shows, chosen or not, so that the order can be seen.
  const columns = COLUMNS.filter(({ id, width, sort: by }) => (shown.has(id) || by === order.by) && width !== undefined)
    // Since when its gatekeepers have been recorded, once the list says.
    .map((column): Column => (column.id === 'services' && page?.gadgetCallsSince ? { ...column, hint: `${GATEKEEPERS_HINT}. Recorded since ${formatDayWithYear(page.gadgetCallsSince)}.` } : column))
  const said = columns.filter(({ id }) => id !== 'usersBesidesOwner' && id !== 'services')
  const choose = (next: ColumnChoices) => {
    setChoices(next)
    writeGadgetsColumns(next)
  }
  const isDefault = COLUMNS.every((column) => shown.has(column.id) === column.shown)
  const orders = COLUMNS.filter((column) => column.sort).map((column) => ({ id: column.sort!, label: column.label }))
  const sortBy = (by: AdminUsageGadgetSort) => setOrder((current) => orderFrom(current, by))
  const narrowed = query !== '' || filter !== 'all' || sharing !== 'all'
  // Before the sharing it is narrowed to, so that each way still says how many it would show.
  const reached = page && ADMIN_USAGE_SHARING.filter((way) => page.bySharing[way] > 0).map((way) => `${formatCount(page.bySharing[way])} ${SHARING_COUNTS[way]}`).join(' · ')

  return (
    <section aria-label="Gadgets" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 px-5">
        <div aria-live="polite" className="flex flex-col gap-0.5 text-sm text-kumo-subtle tabular-nums">
          <p className="flex flex-wrap items-baseline gap-x-2">
            {narrowed
              ? page && page.total > 0 && (
                  <span>
                    {[
                      plural(page.total, 'gadget', 'gadgets'),
                      filter !== 'all' && FILTER_NOUNS[filter],
                      sharing !== 'all' && SHARING_COUNTS[sharing],
                      query && `matching “${query}”`,
                    ].filter(Boolean).join(' · ')}
                  </span>
                )
              : `${plural(totals.total, 'gadget', 'gadgets')} · ${formatCount(totals.used.value)} used in ${days} days · ${formatCount(totals.usedByOthers.value)} used by others`}
            {/* The narrowing said where it is set, and taken off there too. */}
            {(filter !== 'all' || sharing !== 'all') && page && page.total > 0 && (
              <button type="button" onClick={() => onNarrow({})} className="cursor-pointer rounded-sm text-kumo-default underline decoration-current/40 underline-offset-4">
                Show all
              </button>
            )}
          </p>
          {reached && <p>{reached}</p>}
        </div>
        <ListToolbar
          noun="gadgets"
          search={{ value: typed, onChange: setTyped }}
          order={smallScreen ? { value: order.by, options: orders, onChange: (id) => setOrder({ by: id as AdminUsageGadgetSort, direction: 'desc' }) } : undefined}
          action={(
            <div className="flex gap-2">
              <UsageFilterMenu
                choices={[
                  { id: 'show', label: 'Show', options: FILTERS, value: filter, default: 'all', onChange: (id) => setFilter(id as AdminUsageGadgetFilter | 'all') },
                  { id: 'sharing', label: 'Sharing', options: SHARING_FILTERS, value: sharing, default: 'all', onChange: (id) => setSharing(id as AdminUsageSharing | 'all') },
                ]}
              />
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
      {page === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading gadgets…</p>}
      {failed !== undefined && <ReadFailed what="gadgets" onRetry={reload} />}
      {page !== undefined && (
        <>
          <div aria-busy={busy || undefined} className={cn('@container transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
            <SettingsCard>
              {page.gadgets.length === 0
                ? (
                    <p className="flex flex-wrap items-center gap-3 py-4 text-kumo-subtle">
                      {query ? `No gadget matches “${query}”.` : filter !== 'all' ? 'No gadgets here.' : offset > 0 ? 'No more gadgets.' : 'No gadgets yet.'}
                      {narrowed && <Button variant="ghost" onClick={() => { setTyped(''); onNarrow({}) }}>Show all gadgets</Button>}
                    </p>
                  )
                : (
                    <ScrollTable minWidth={tableWidth(columns.map(({ width }) => width!))}>
                      <thead className="border-b border-kumo-line">
                        <tr>
                          <th scope="col" className={cn(PINNED, 'w-auto py-3 text-sm font-normal text-kumo-subtle')}>Gadget</th>
                          {columns.map((column) => (
                            <SortHeading
                              key={column.id}
                              order={order}
                              by={column.sort}
                              onSort={sortBy}
                              hint={column.hint}
                              className={cn(column.id !== 'usersBesidesOwner' && WIDE, column.width, column.figure && 'text-right', column.id === 'services' && 'ps-6')}
                            >
                              {column.label}
                            </SortHeading>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {page.gadgets.map((gadget) => {
                          // Of the gadgets made in the window, who made each is said of every one, and its owner
                          // only where that is someone else.
                          const credited = filter === 'madeInWindow'
                          const ownerSaid = shown.has('owner') && !(credited && gadget.maker?.id === gadget.owner?.id)
                          const byline = [ownerSaid ? gadget.owner?.name : undefined, madeBy(gadget, credited), workspaceLine(gadget)].filter(Boolean)
                          const openWorkspace = show && gadget.workspaceTitle && (() => show({ kind: 'workspace', ref: gadget.workspaceRef, title: gadget.workspaceTitle, owner: gadget.owner }))
                          const briefs = said.map((column) => (column.brief ?? column.value)(gadget, today)).filter(Boolean)
                          const open = show && (() => show(gadgetItem(gadget)))
                          return (
                            // The whole row shows the gadget to a pointer; its title is the button for the keyboard.
                            <tr key={gadget.ref} onClick={open} className={cn('border-t border-kumo-line first:border-t-0', open && 'cursor-pointer')}>
                              <td className={cn(PINNED, 'py-3 pe-3')}>
                                <RowName onOpen={open} className="block max-w-full truncate">{gadget.title || 'Untitled'}</RowName>
                                {byline.length > 0 && (
                                  <span title={byline.join(' · ')} className="block truncate text-sm text-kumo-subtle">
                                    {/* Its workspace shown on choosing it, where a dialog can show it. */}
                                    {openWorkspace
                                      ? (
                                          <>
                                            {[...byline.slice(0, -1), 'in '].join(' · ')}
                                            <button
                                              type="button"
                                              onClick={(event) => {
                                                event.stopPropagation()
                                                openWorkspace()
                                              }}
                                              className="cursor-pointer rounded-sm hover:text-kumo-default hover:underline focus-visible:outline-offset-2"
                                            >
                                              {gadget.workspaceTitle}
                                            </button>
                                          </>
                                        )
                                      : byline.join(' · ')}
                                  </span>
                                )}
                                <Briefs briefs={briefs} />
                              </td>
                              {columns.map((column) => (
                                <td
                                  key={column.id}
                                  title={column.title?.(gadget)}
                                  className={cn(
                                    column.id !== 'usersBesidesOwner' && WIDE,
                                    'truncate py-3 tabular-nums',
                                    column.figure && 'text-right',
                                    column.id === 'services' && 'ps-6',
                                    column.figure ? 'text-kumo-default' : 'text-kumo-subtle',
                                  )}
                                >
                                  {column.id === 'services'
                                    ? gadget.services.length > 0
                                      ? <ServiceStack label="Called" services={gadget.services.map((vendor) => vendorFace(services, vendor))} spaced />
                                      : noCallsSaid(page.gadgetCallsSince, from, today)
                                    : column.why?.(gadget) ? <Dash why={column.why(gadget)!} /> : column.value(gadget, today)}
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
          <Pager label="Gadget pages" offset={offset} count={page.gadgets.length} total={page.total} next={page.next} pageSize={USAGE_GADGETS_PAGE_SIZE} busy={busy} onTurn={turn} />
        </>
      )}
    </section>
  )
}
