import { useContext, useEffect, useState } from 'react'
import type { AdminUsageConnection, AdminUsageConnectionSource, AdminUsageDay, GatekeeperVendorInfo } from '@gadgets/workshop-shared/api'
import { ADMIN_USAGE_CONNECTION_SOURCES } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { Button, SettingsCard, SettingsGroup } from '@gadgets/ui'
import { DailyChart } from '@/components/DailyChart'
import { SEGMENT_SWATCH, SegmentBar, type SegmentTone } from '@/components/SegmentBar'
import { ServiceLogo } from '@/components/ServiceLogo'
import { ApiContext } from '@/rpc/ApiContext'
import {
  callsBySource, formatCompactCount, formatCount, formatDay, formatLongDay, formatShare, nameOfId, SOURCE_DETAILS, SOURCE_NAMES,
} from './usageFigures'
import { UsageHint } from './UsageHint'
import { ChangeNote, Figure, Summary } from './UsageSummary'
import { useUsageRead } from './useUsageRead'

// Each source's colour, the same in every bar and legend; gadgets as they are in the activity chart.
const SOURCE_TONES: Record<AdminUsageConnectionSource, SegmentTone> = { chat: 'info', agent: 'teal', automation: 'orange', gadget: 'purple' }

/**
 * The services the deployment offers, as listed to the viewer, for their names, logos and resource
 * types; none where there is no signed-in API, or it could not be read, and the ids stand in.
 */
const useServices = () => {
  const session = useContext(ApiContext)
  const api = session?.api
  const [services, setServices] = useState<GatekeeperVendorInfo[]>([])
  useEffect(() => {
    if (!api || session.reconnecting) return
    let cancelled = false
    api.listGatekeeperVendors().then((list) => {
      if (!cancelled) setServices(list)
    }, () => {})
    return () => {
      cancelled = true
    }
  }, [api, session?.reconnecting])
  return services
}

// What each source is, a swatch of its colour before it, for every bar in the part.
const Legend = ({ shares }: { shares?: Map<AdminUsageConnectionSource, string> }) => (
  <ul aria-label="Sources" className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-kumo-subtle">
    {ADMIN_USAGE_CONNECTION_SOURCES.map((source) => (
      <li key={source} className="flex items-center gap-1.5">
        <span aria-hidden="true" className={cn('size-2 rounded-full', SEGMENT_SWATCH[SOURCE_TONES[source]])} />
        <UsageHint hint={SOURCE_DETAILS[source]}>{SOURCE_NAMES[source]}</UsageHint>
        {shares && <span className="text-kumo-default tabular-nums">{shares.get(source)}</span>}
      </li>
    ))}
  </ul>
)

// The calls by source, in words, for whatever reads the bar out.
const sourcesSaid = (bySource: AdminUsageConnection['bySource'], total: number) =>
  bySource.filter(({ calls }) => calls > 0).map(({ source, calls }) => `${SOURCE_NAMES[source]} ${formatShare(calls, total)}`).join(', ')

export type UsageConnectionsProps = {
  days: number
  reloads: number
  /** The window's days, for calls by day. */
  byDay: AdminUsageDay[]
  /** The index of the first day recorded, for the chart to shade those before. */
  firstKnown: number
  /** The window before was recorded all through, so that changes from it mean something. */
  compare: boolean
}

/**
 * The services the deployment relies on, over the last `days` days: every call a workspace made
 * for a connection, a read or an action, at a glance, by day, and where they came from; then each
 * service, most called first, with its calls by source on bars to one scale, the people and
 * workspaces they were for, and the resource types and actions called most.
 */
export const UsageConnections = ({ days, reloads, byDay, firstKnown, compare }: UsageConnectionsProps) => {
  const { value: connections, busy, failed, reload } = useUsageRead(JSON.stringify([days, reloads]), (admin) => admin.getUsageConnections({ days }))
  const services = useServices()

  if (connections === undefined && failed === undefined) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading connections…</p>
  if (connections === undefined) {
    return (
      <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
        Couldn’t load connections: {failed}
        <Button variant="ghost" onClick={reload}>Try again</Button>
      </p>
    )
  }

  const total = connections.reduce((sum, { calls }) => sum + calls.value, 0)
  const before = connections.reduce((sum, { calls }) => sum + calls.previous, 0)
  const sources = callsBySource(connections)
  const shares = new Map(sources.map(({ source, calls }) => [source, formatShare(calls, total)]))
  const gadgetCalls = sources.find(({ source }) => source === 'gadget')?.calls ?? 0
  const used = connections.filter(({ calls }) => calls.value > 0)
  const most = Math.max(0, ...connections.map(({ calls }) => calls.value))
  const serviceOf = (vendorId: string) => services.find(({ id }) => id === vendorId)
  // Under the service's own name, so without it: GitHub's "GitHub Issue" is "Issue".
  const typeName = (vendorId: string, id: string) => {
    const service = serviceOf(vendorId)
    const title = service?.supportedResources.find((type) => type.id === id)?.title
    if (!title) return nameOfId(id)
    const prefix = `${service!.description.displayName} `
    return title.startsWith(prefix) && title.length > prefix.length ? title.charAt(prefix.length).toUpperCase() + title.slice(prefix.length + 1) : title
  }

  return (
    <div aria-busy={busy || undefined} className={cn('flex flex-col gap-12 transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
      <Summary
        label="Connection calls"
        footer={total > 0 && (
          <div className="flex flex-col gap-3">
            <SegmentBar segments={sources.map(({ source, calls }) => ({ id: source, value: calls, tone: SOURCE_TONES[source] }))} />
            <span className="sr-only">{sourcesSaid(sources, total)}</span>
            <Legend shares={shares} />
          </div>
        )}
      >
        <Figure
          label={<UsageHint hint="Reads and actions a workspace made for a connection">Calls</UsageHint>}
          value={formatCount(total)}
          change={compare ? { value: total, previous: before } : undefined}
          days={days}
        />
        <Figure label="Services used" value={formatCount(used.length)} days={days} />
        <Figure label={<UsageHint hint="Calls a gadget’s own code made">From gadgets</UsageHint>} value={total > 0 ? formatShare(gadgetCalls, total) : '—'} days={days} />
      </Summary>
      {total > 0 && (
        <SettingsGroup title="Calls" plain>
          <SettingsCard>
            <div className="py-4">
              <DailyChart
                aria-label="Connection calls by day"
                kind="bar"
                days={byDay.map(({ day }) => formatDay(day))}
                dayNames={byDay.map(({ day }) => formatLongDay(day))}
                series={[{ label: 'Calls', values: byDay.map(({ connectionCalls }) => connectionCalls), tone: 'neutral' }]}
                formatValue={formatCount}
                formatTick={formatCompactCount}
                integer
                firstKnown={firstKnown}
                partialLast
              />
            </div>
          </SettingsCard>
        </SettingsGroup>
      )}
      <SettingsGroup title="Services" plain>
        {connections.length > 0 && <div className="px-5"><Legend /></div>}
        <SettingsCard>
          {connections.length === 0
            ? <p className="py-4 text-kumo-subtle">No connections were used in the last {days} days.</p>
            : (
                <ul aria-label="Services, most called first" className="flex flex-col @container">
                  {connections.map((connection) => {
                    const service = serviceOf(connection.vendorId)
                    const name = connection.name ?? service?.description.displayName ?? nameOfId(connection.vendorId)
                    const calls = connection.calls.value
                    const types = connection.topResourceTypes.map(({ name: id, calls: count }) => `${typeName(connection.vendorId, id)} ${formatCompactCount(count)}`)
                    const actions = connection.topActions.map(({ name: action, calls: count }) => `${action} ${formatCompactCount(count)}`)
                    return (
                      <li key={connection.vendorId} className="flex gap-3 border-t border-kumo-line py-4 first:border-t-0">
                        <ServiceLogo name={name} src={service?.description.logo?.url} color={service?.description.color} small />
                        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                          <div className="flex items-baseline justify-between gap-4">
                            <span className="min-w-0 truncate font-medium text-kumo-default">{name}</span>
                            <span className="flex shrink-0 items-baseline gap-2 tabular-nums">
                              {compare && <ChangeNote count={connection.calls} days={days} className="text-sm text-kumo-subtle" />}
                              <span className="text-kumo-default">{formatCount(calls)}</span>
                              <span className="text-sm text-kumo-subtle">{calls === 1 ? 'call' : 'calls'}</span>
                            </span>
                          </div>
                          <SegmentBar
                            segments={connection.bySource.map(({ source, calls: count }) => ({ id: source, value: count, tone: SOURCE_TONES[source] }))}
                            scale={most > 0 ? calls / most : 0}
                            className="h-1.5"
                          />
                          <span className="sr-only">{sourcesSaid(connection.bySource, calls)}</span>
                          <p className="text-sm text-kumo-subtle tabular-nums">
                            {formatCount(connection.people)} {connection.people === 1 ? 'person' : 'people'} · {formatCount(connection.workspaces)} {connection.workspaces === 1 ? 'workspace' : 'workspaces'}
                          </p>
                          {(types.length > 0 || actions.length > 0) && (
                            <dl className="grid gap-x-3 gap-y-0.5 text-sm @lg:grid-cols-[auto_1fr]">
                              {types.length > 0 && <><dt className="text-kumo-subtle">Most used</dt><dd className="text-kumo-default">{types.join(' · ')}</dd></>}
                              {actions.length > 0 && <><dt className="text-kumo-subtle">Top actions</dt><dd className="text-kumo-default">{actions.join(' · ')}</dd></>}
                            </dl>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ul>
              )}
        </SettingsCard>
      </SettingsGroup>
    </div>
  )
}
