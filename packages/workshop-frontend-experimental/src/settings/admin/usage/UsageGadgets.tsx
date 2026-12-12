import { useState } from 'react'
import { ColumnPicker } from '@/components/ColumnPicker'
import { ServiceStack } from '@/components/ServiceStack'
import { readGadgetsColumns, writeGadgetsColumns, type ColumnChoices } from '@/prefs/insightsColumns'
import { cn } from '@cloudflare/kumo/utils'
import type { AdminUsageGadget, AdminUsageGadgetSort, AdminUsageOverview } from '@gadgets/workshop-shared/api'
import { ListToolbar, SettingsCard, useNarrowScreen } from '@gadgets/ui'
import { formatCount, formatLastDay, formatMoney, nameOfId, shownColumns, UNKNOWN } from './usageFigures'
import { Briefs, orderFrom, Pager, ReadFailed, SortHeading, usePageTurned, useSearch, WIDE, type Order } from './UsageList'
import { useServices } from './useServices'
import { useUsageRead } from './useUsageRead'

/** How many gadgets a page of the list has. */
export const USAGE_GADGETS_PAGE_SIZE = 25

type Column = {
  id: 'owner' | 'created' | 'lastUsed' | 'usersBesidesOwner' | 'users' | 'opens' | 'runs' | 'workspaceSpend' | 'services'
  /** Its heading, which is also its name in the column menu and the sort menu. */
  label: string
  hint?: string
  shown: boolean
  width: string
  figure?: boolean
  sort?: AdminUsageGadgetSort
  /** What its cell says; for the services, their logos instead. */
  value: (gadget: AdminUsageGadget, today: string) => string
  /** The same, briefly, for the line under the title where the column does not fit. */
  brief?: (gadget: AdminUsageGadget, today: string) => string
}

const plural = (count: number, one: string, many: string) => `${formatCount(count)} ${count === 1 ? one : many}`

// Every column but the title, which always shows, in the order they are in.
const COLUMNS: Column[] = [
  { id: 'owner', label: 'Owner', shown: false, width: 'w-32', value: (g) => g.owner?.name ?? UNKNOWN, brief: () => '' },
  { id: 'created', label: 'Made', shown: false, width: 'w-22', sort: 'created', value: (g, today) => (g.created ? formatLastDay(g.created, today) : UNKNOWN), brief: (g, today) => (g.created ? `made ${formatLastDay(g.created, today)}` : '') },
  { id: 'lastUsed', label: 'Last used', shown: true, width: 'w-24', sort: 'lastUsed', value: (g, today) => (g.lastUsed ? formatLastDay(g.lastUsed, today) : UNKNOWN), brief: (g, today) => (g.lastUsed ? `used ${formatLastDay(g.lastUsed, today)}` : 'never used') },
  { id: 'usersBesidesOwner', label: 'Others using', hint: 'People who opened it besides its owner', shown: true, width: 'w-28', figure: true, sort: 'usersBesidesOwner', value: (g) => formatCount(g.usersBesidesOwner) },
  { id: 'users', label: 'People', hint: 'People who opened it, its owner too', shown: true, width: 'w-20', figure: true, sort: 'users', value: (g) => formatCount(g.users), brief: (g) => plural(g.users, 'person', 'people') },
  { id: 'opens', label: 'Opens', hint: 'Counted once per person a day', shown: true, width: 'w-20', figure: true, sort: 'opens', value: (g) => formatCount(g.opens), brief: (g) => plural(g.opens, 'open', 'opens') },
  { id: 'runs', label: 'Runs', hint: 'Times a schedule, event or callback woke it', shown: false, width: 'w-18', figure: true, value: (g) => formatCount(g.runs), brief: (g) => plural(g.runs, 'run', 'runs') },
  { id: 'workspaceSpend', label: 'Workspace spend', hint: 'Spend in its workspace, shared by every gadget there', shown: false, width: 'w-36', figure: true, sort: 'spend', value: (g) => formatMoney(g.workspaceSpend), brief: (g) => `${formatMoney(g.workspaceSpend)} in its workspace` },
  { id: 'services', label: 'Services', hint: 'Connections it called in this time', shown: true, width: 'w-34', value: () => '' },
]

const DEFAULT_ORDER: Order<AdminUsageGadgetSort> = { by: 'usersBesidesOwner', direction: 'desc' }

export type UsageGadgetsProps = {
  days: number
  reloads: number
  /** The overview's gadget counts, for the line over the list. */
  totals: AdminUsageOverview['gadgets']
}

/**
 * Every gadget on the deployment with its use in the last `days` days, a page at a time, ordered
 * and searched by the server, those used by people besides their owner first: who owns it, when
 * it was made and last used, how many people used it, how often, how often it ran on its own, its
 * workspace's spend, which every gadget there shares, and the services it called, whichever of
 * those the viewer chose to show (kept on this device). On a narrow list only the people besides
 * the owner have a column, and the rest chosen are said under the title.
 */
export const UsageGadgets = ({ days, reloads, totals }: UsageGadgetsProps) => {
  const { typed, setTyped, query } = useSearch()
  const [order, setOrder] = useState(DEFAULT_ORDER)
  const [choices, setChoices] = useState<ColumnChoices>(readGadgetsColumns)
  const narrow = useNarrowScreen()
  const services = useServices()
  const under = JSON.stringify([query, order, days])
  const [offset, turn] = usePageTurned(under)

  const { value: page, busy, failed, reload } = useUsageRead(JSON.stringify([under, offset, reloads]), (admin) =>
    admin.getUsageGadgets({ days, sort: order.by, direction: order.direction, query: query || undefined, offset, limit: USAGE_GADGETS_PAGE_SIZE }))
  const today = new Date().toISOString().slice(0, 10)

  const shown = shownColumns(COLUMNS, choices)
  const columns = COLUMNS.filter(({ id }) => shown.has(id))
  const said = columns.filter(({ id }) => id !== 'usersBesidesOwner' && id !== 'services')
  const choose = (next: ColumnChoices) => {
    setChoices(next)
    writeGadgetsColumns(next)
  }
  const isDefault = COLUMNS.every((column) => shown.has(column.id) === column.shown)
  const orders = COLUMNS.filter((column) => column.sort).map((column) => ({ id: column.sort!, label: column.label }))
  const sortBy = (by: AdminUsageGadgetSort) => setOrder((current) => orderFrom(current, by))
  const serviceOf = (vendorId: string) => {
    const service = services.find(({ id }) => id === vendorId)
    return { name: service?.description.displayName ?? nameOfId(vendorId), logoUrl: service?.description.logo?.url, color: service?.description.color }
  }

  return (
    <section aria-label="Gadgets" className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 px-5">
        <p aria-live="polite" className="text-sm text-kumo-subtle tabular-nums">
          {query
            ? page && `${formatCount(page.total)} matching “${query}”`
            : `${plural(totals.total, 'gadget', 'gadgets')} · ${formatCount(totals.used.value)} used in ${days} days · ${formatCount(totals.usedByOthers.value)} used beyond their maker`}
        </p>
        <ListToolbar
          noun="gadgets"
          search={{ value: typed, onChange: setTyped }}
          order={narrow ? { value: order.by, options: orders, onChange: (id) => setOrder({ by: id as AdminUsageGadgetSort, direction: 'desc' }) } : undefined}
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
      {page === undefined && failed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading gadgets…</p>}
      {failed !== undefined && <ReadFailed what="gadgets" onRetry={reload} />}
      {page !== undefined && (
        <>
          <div aria-busy={busy || undefined} className={cn('@container transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
            <SettingsCard>
              {page.gadgets.length === 0
                ? <p className="py-4 text-kumo-subtle">{query ? `No gadget matches “${query}”.` : offset > 0 ? 'No more gadgets.' : 'No gadgets yet.'}</p>
                : (
                    <table className="w-full table-fixed border-collapse text-left">
                      <thead className="border-b border-kumo-line">
                        <tr>
                          <th scope="col" className="w-auto min-w-40 py-3 text-sm font-normal text-kumo-subtle">Gadget</th>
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
                          // Not opened or run in the window: dashes, not zeros that read as figures.
                          const idle = gadget.users === 0 && gadget.runs === 0
                          const byline = [gadget.owner?.name, gadget.workspaceTitle && gadget.workspaceTitle !== gadget.title ? gadget.workspaceTitle : undefined].filter(Boolean)
                          const briefs = said
                            .filter((column) => !(idle && column.figure))
                            .map((column) => (column.brief ?? column.value)(gadget, today))
                            .concat(idle ? ['not used in this time'] : [])
                            .filter(Boolean)
                          return (
                            <tr key={gadget.ref} className="border-t border-kumo-line first:border-t-0">
                              <td className="py-3 pe-3">
                                <span className="block truncate text-kumo-default">{gadget.title || 'Untitled'}</span>
                                {/* Who owns it, and the workspace it is in where that is called something else. */}
                                {byline.length > 0 && <span className="block truncate text-sm text-kumo-subtle">{byline.join(' · ')}</span>}
                                <Briefs briefs={briefs} />
                              </td>
                              {columns.map((column) => (
                                <td
                                  key={column.id}
                                  className={cn(
                                    column.id !== 'usersBesidesOwner' && WIDE,
                                    'truncate py-3 tabular-nums',
                                    column.figure && 'text-right',
                                    column.id === 'services' && 'ps-6',
                                    (idle && column.figure) || column.id === 'lastUsed' || column.id === 'created' || column.id === 'owner' ? 'text-kumo-subtle' : 'text-kumo-default',
                                  )}
                                >
                                  {column.id === 'services'
                                    ? gadget.services.length > 0
                                      ? <ServiceStack label="Called" services={gadget.services.map(serviceOf)} />
                                      : <span className="text-kumo-subtle">{UNKNOWN}</span>
                                    : idle && column.figure && column.id !== 'workspaceSpend' ? UNKNOWN : column.value(gadget, today)}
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
          <Pager label="Gadget pages" offset={offset} count={page.gadgets.length} total={page.total} next={page.next} pageSize={USAGE_GADGETS_PAGE_SIZE} busy={busy} onTurn={turn} />
        </>
      )}
    </section>
  )
}
