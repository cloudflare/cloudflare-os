import { useState } from 'react'
import { ColumnPicker } from '@/components/ColumnPicker'
import { readWorkspacesColumns, writeWorkspacesColumns, type ColumnChoices } from '@/prefs/insightsColumns'
import { cn } from '@cloudflare/kumo/utils'
import type { AdminUsageWorkspace, AdminUsageWorkspaceFilter, AdminUsageWorkspaceSort } from '@gadgets/workshop-shared/api'
import { Button, ListToolbar, SettingsCard, useNarrowScreen } from '@gadgets/ui'
import { formatCount, formatDayWithYear, formatLastDay, formatMoney, shownColumns, UNKNOWN, utcDay, type UsageNarrow } from './usageFigures'
import { Dash } from './UsageHint'
import { UsageFilterMenu } from './UsageFilterMenu'
import { useShowUsage, workspaceItem } from './usageShow'
import { ChangeNote } from './UsageSummary'
import { Briefs, orderFrom, Pager, PINNED, ReadFailed, RowName, ScrollTable, SortHeading, tableWidth, useFirstPageOn, useSearch, WIDE, type Order } from './UsageList'
import { useUsageRead } from './useUsageRead'
import { SHARING_DETAILS, SHARING_NAMES, WORKSPACE_HINTS } from './usageWords'

/** How many workspaces a page of the list has. */
export const USAGE_WORKSPACES_PAGE_SIZE = 25

type Column = {
  id: 'owner' | 'members' | 'spend' | 'gadgets' | 'turns' | 'lastActive' | 'created' | 'sharing'
  /** Its heading, which is also its name in the column menu and the sort menu. */
  label: string
  hint?: string
  shown: boolean
  /** Its width; none for one said under the title rather than in a column of its own. */
  width?: string
  figure?: boolean
  sort?: AdminUsageWorkspaceSort
  value: (workspace: AdminUsageWorkspace, today: string) => string
  /** The same, briefly, for the line under the title where the column does not fit. */
  brief?: (workspace: AdminUsageWorkspace, today: string) => string
  /** The exact value, on pointing at the cell. */
  title?: (workspace: AdminUsageWorkspace) => string | undefined
  /** Why it does not apply to a workspace, where it does not: its cell is a dash that says so. */
  why?: (workspace: AdminUsageWorkspace) => string | undefined
}

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// Every column but the title, which always shows, in the order they are in. The owner is said under the title.
const COLUMNS: Column[] = [
  { id: 'owner', label: 'Owner', shown: true, value: (w) => w.owner?.name ?? '' },
  { id: 'members', label: 'Members', hint: WORKSPACE_HINTS.members, shown: true, width: 'w-24', figure: true, sort: 'members', value: (w) => formatCount(w.members), brief: (w) => plural(w.members, 'member', 'members') },
  { id: 'spend', label: 'Spend', hint: WORKSPACE_HINTS.spend, shown: true, width: 'w-40', figure: true, sort: 'spend', value: (w) => formatMoney(w.spend.value), brief: (w) => `${formatMoney(w.spend.value)} spent` },
  { id: 'gadgets', label: 'Gadgets', hint: WORKSPACE_HINTS.gadgets, shown: true, width: 'w-32', figure: true, sort: 'gadgets', value: (w) => formatCount(w.gadgets), brief: (w) => `${plural(w.gadgets, 'gadget', 'gadgets')}${w.gadgetsNew > 0 ? ` (${formatCount(w.gadgetsNew)} new)` : ''}` },
  { id: 'turns', label: 'Turns', hint: WORKSPACE_HINTS.turns, shown: true, width: 'w-20', figure: true, sort: 'turns', value: (w) => formatCount(w.turns), brief: (w) => plural(w.turns, 'turn', 'turns') },
  { id: 'lastActive', label: 'Last active', shown: true, width: 'w-30', sort: 'lastActive', value: (w, today) => (w.lastActive ? formatLastDay(w.lastActive, today) : 'Never'), brief: (w, today) => (w.lastActive ? `active ${formatLastDay(w.lastActive, today)}` : 'never active'), title: (w) => w.lastActive && formatDayWithYear(w.lastActive) },
  { id: 'created', label: 'Created', shown: false, width: 'w-24', sort: 'created', value: (w, today) => (w.created ? formatLastDay(w.created, today) : UNKNOWN), brief: (w, today) => (w.created ? `created ${formatLastDay(w.created, today)}` : ''), title: (w) => w.created && formatDayWithYear(w.created), why: (w) => (w.created ? undefined : 'Created before usage was recorded') },
  { id: 'sharing', label: 'Sharing', hint: WORKSPACE_HINTS.sharing, shown: true, width: 'w-22', value: (w) => SHARING_NAMES[w.sharing], brief: (w) => SHARING_NAMES[w.sharing], title: (w) => SHARING_DETAILS[w.sharing] },
]

const FILTERS: { id: AdminUsageWorkspaceFilter | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'shared', label: 'Shared only' },
  { id: 'dormant', label: 'Dormant' },
  { id: 'ownerInactive', label: 'Owner inactive' },
]

// What a narrowed list is said to be of, over it.
const FILTER_NOUNS: Record<AdminUsageWorkspaceFilter, string> = {
  shared: 'shared',
  dormant: 'with no turns or spend',
  ownerInactive: 'whose owner wasn’t active',
}

const DEFAULT_ORDER: Order<AdminUsageWorkspaceSort> = { by: 'spend', direction: 'desc' }

export type UsageWorkspacesProps = {
  days: number
  reloads: number
  /** Whether the window before was recorded all through, so that spend says how it moved. */
  compare: boolean
  /** What it is ordered by at first, where a figure on the overview led here. */
  sort?: AdminUsageWorkspaceSort
  /** What it is narrowed to and the page it is turned to, which the address keeps. */
  narrow: UsageNarrow
  /** Narrows it, or turns its page, as a step that going back undoes. */
  onNarrow: (narrow: UsageNarrow) => void
}

/**
 * Every workspace on the deployment with its use in the last `days` days, a page at a time,
 * ordered, searched and narrowed (shared, dormant, or its owner inactive) by the server, the most
 * spent in first: who owns it, how many people it has, what was spent in it and how that moved, its
 * gadgets and how many are new, its chat turns, when it was last active and created, and who can
 * reach it, whichever of those the viewer chose to show (kept on this device). The table scrolls
 * sideways within its card where it is wider, the title kept in view; on a narrow list only the
 * figure ordered by (or else the spend) has a column, and the rest chosen are said under the
 * title. Choosing a workspace shows it whole.
 */
export const UsageWorkspaces = ({ days, reloads, compare, sort, narrow, onNarrow }: UsageWorkspacesProps) => {
  const { typed, setTyped, query } = useSearch()
  const [order, setOrder] = useState<Order<AdminUsageWorkspaceSort>>(sort ? { by: sort, direction: sort === 'title' ? 'asc' : 'desc' } : DEFAULT_ORDER)
  const filter = (narrow.show as AdminUsageWorkspaceFilter | undefined) ?? 'all'
  const setFilter = (next: AdminUsageWorkspaceFilter | 'all') => onNarrow({ ...narrow, show: next === 'all' ? undefined : next, page: undefined })
  const [choices, setChoices] = useState<ColumnChoices>(readWorkspacesColumns)
  const show = useShowUsage()
  const smallScreen = useNarrowScreen()
  const offset = ((narrow.page ?? 1) - 1) * USAGE_WORKSPACES_PAGE_SIZE
  const turn = (next: number) => onNarrow({ ...narrow, page: next > 0 ? next / USAGE_WORKSPACES_PAGE_SIZE + 1 : undefined })
  useFirstPageOn(JSON.stringify([query, order]), narrow, onNarrow)
  const under = JSON.stringify([query, order, filter, days])

  const { value: page, busy, failed, reload } = useUsageRead(JSON.stringify([under, offset, reloads]), (admin) =>
    admin.getUsageWorkspaces({ days, sort: order.by, direction: order.direction, query: query || undefined, filter: filter === 'all' ? undefined : filter, offset, limit: USAGE_WORKSPACES_PAGE_SIZE }))
  const today = utcDay(Date.now())

  const shown = shownColumns(COLUMNS, choices)
  // The column ordered by shows, chosen or not, so that the order can be seen.
  const columns = COLUMNS.filter(({ id, width, sort: by }) => (shown.has(id) || by === order.by) && width !== undefined)
  // On a narrow list the figure ordered by keeps its column, or else the spend; the others are said under the title.
  const kept = columns.find((column) => column.figure && column.sort === order.by)?.id ?? 'spend'
  const said = columns.filter(({ id }) => id !== kept)
  // A column of words after one of figures, kept apart from the figures it would otherwise run into.
  const apart = (index: number) => !columns[index]!.figure && columns[index - 1]?.figure === true
  const choose = (next: ColumnChoices) => {
    setChoices(next)
    writeWorkspacesColumns(next)
  }
  const isDefault = COLUMNS.every((column) => shown.has(column.id) === column.shown)
  const orders = [{ id: 'title' as const, label: 'Workspace' }, ...COLUMNS.filter((column) => column.sort).map((column) => ({ id: column.sort!, label: column.label }))]
  const sortBy = (by: AdminUsageWorkspaceSort) => setOrder((current) => orderFrom(current, by, 'title'))
  const narrowed = query !== '' || filter !== 'all'

  return (
    <section aria-label="Workspaces" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 px-5">
        <p aria-live="polite" className="flex flex-wrap items-baseline gap-x-2 text-sm text-kumo-subtle tabular-nums">
          {page && page.total > 0 && (
            <span>
              {[plural(page.total, 'workspace', 'workspaces'), filter !== 'all' && FILTER_NOUNS[filter], query && `matching “${query}”`].filter(Boolean).join(' · ')}
            </span>
          )}
          {/* The narrowing said where it is set, and taken off there too. */}
          {filter !== 'all' && page && page.total > 0 && (
            <button type="button" onClick={() => onNarrow({})} className="cursor-pointer rounded-sm text-kumo-default underline decoration-current/40 underline-offset-4">
              Show all
            </button>
          )}
        </p>
        <ListToolbar
          noun="workspaces"
          search={{ value: typed, onChange: setTyped }}
          order={smallScreen ? { value: order.by, options: orders, onChange: (id) => setOrder({ by: id as AdminUsageWorkspaceSort, direction: id === 'title' ? 'asc' : 'desc' }) } : undefined}
          action={(
            <div className="flex gap-2">
              <UsageFilterMenu choices={[{ id: 'show', label: 'Show', options: FILTERS, value: filter, default: 'all', onChange: (id) => setFilter(id as AdminUsageWorkspaceFilter | 'all') }]} />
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
      {page === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading workspaces…</p>}
      {failed !== undefined && <ReadFailed what="workspaces" onRetry={reload} />}
      {page !== undefined && (
        <>
          <div aria-busy={busy || undefined} className={cn('@container transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
            <SettingsCard>
              {page.workspaces.length === 0
                ? (
                    <p className="flex flex-wrap items-center gap-3 py-4 text-kumo-subtle">
                      {query ? `No workspace matches “${query}”.` : filter !== 'all' ? 'No workspaces here.' : offset > 0 ? 'No more workspaces.' : 'No workspaces yet.'}
                      {narrowed && <Button variant="ghost" onClick={() => { setTyped(''); onNarrow({}) }}>Show all workspaces</Button>}
                    </p>
                  )
                : (
                    <ScrollTable minWidth={tableWidth(columns.map(({ width }) => width!))}>
                      <thead className="border-b border-kumo-line">
                        <tr>
                          <SortHeading order={order} by="title" onSort={sortBy} className={cn(PINNED, 'w-auto')}>Workspace</SortHeading>
                          {columns.map((column, index) => (
                            <SortHeading
                              key={column.id}
                              order={order}
                              by={column.sort}
                              onSort={sortBy}
                              hint={column.hint}
                              className={cn(column.id !== kept && WIDE, column.width, column.figure && 'text-right', apart(index) && 'ps-6')}
                            >
                              {column.label}
                            </SortHeading>
                          ))}
                        </tr>
                      </thead>
                      <tbody>
                        {page.workspaces.map((workspace) => {
                          const byline = shown.has('owner') && workspace.owner ? workspace.owner.name : undefined
                          const briefs = said.map((column) => (column.brief ?? column.value)(workspace, today)).filter(Boolean)
                          const open = show && (() => show(workspaceItem(workspace)))
                          return (
                            // The whole row shows the workspace to a pointer; its title is the button for the keyboard.
                            <tr key={workspace.ref} onClick={open} className={cn('border-t border-kumo-line first:border-t-0', open && 'cursor-pointer')}>
                              <td className={cn(PINNED, 'py-3 pe-3')}>
                                <RowName onOpen={open} title={workspace.title} className="block max-w-full truncate">{workspace.title || 'Untitled'}</RowName>
                                {byline && <span title={byline} className="block truncate text-sm text-kumo-subtle">{byline}</span>}
                                <Briefs briefs={briefs} />
                              </td>
                              {columns.map((column, index) => (
                                <td
                                  key={column.id}
                                  title={column.title?.(workspace)}
                                  className={cn(
                                    column.id !== kept && WIDE,
                                    'truncate py-3 tabular-nums',
                                    column.figure && 'text-right',
                                    apart(index) && 'ps-6',
                                    column.figure ? 'text-kumo-default' : 'text-kumo-subtle',
                                  )}
                                >
                                  {column.why?.(workspace)
                                    ? <Dash why={column.why(workspace)!} />
                                    : column.id === 'spend'
                                      ? (
                                          // How it moved before the figure, as on every row.
                                          <span className="inline-flex items-baseline justify-end gap-2">
                                            {compare && <ChangeNote count={workspace.spend} days={days} format={formatMoney} />}
                                            {column.value(workspace, today)}
                                          </span>
                                        )
                                      : column.id === 'gadgets' && workspace.gadgetsNew > 0
                                        ? (
                                            <span className="inline-flex items-baseline justify-end gap-2">
                                              <span className="text-sm text-kumo-subtle">+{formatCount(workspace.gadgetsNew)} new</span>
                                              {column.value(workspace, today)}
                                            </span>
                                          )
                                        : column.value(workspace, today)}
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
          <Pager label="Workspace pages" offset={offset} count={page.workspaces.length} total={page.total} next={page.next} pageSize={USAGE_WORKSPACES_PAGE_SIZE} busy={busy} onTurn={turn} />
        </>
      )}
    </section>
  )
}
