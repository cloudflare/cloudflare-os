import type { AdminUsageConnection, AdminUsageConnectionSource, AdminUsageCount, AdminUsageDay } from '@gadgets/workshop-shared/api'
import { ADMIN_USAGE_CONNECTION_SOURCES } from '@gadgets/workshop-shared/api'
import { cn } from '@cloudflare/kumo/utils'
import { SettingsCard, SettingsGroup } from '@gadgets/ui'
import { DailyChart } from '@/components/DailyChart'
import { TONE_BG } from '@/components/chartTones'
import { SegmentBar } from '@/components/SegmentBar'
import { ServiceLogo } from '@/components/ServiceLogo'
import {
  CALL_SOURCE_DETAILS, callsBySource, formatCompactCount, formatCount, formatDay, formatLongDay, formatShare, nameOfId, sentenceCase, SOURCE_NAMES, USAGE_SO_FAR,
} from './usageFigures'
import { Dash, UsageHint } from './UsageHint'
import { SOURCE_TONES } from './usagePalette'
import { ChangeNote, Figure, Summary } from './UsageSummary'
import { ReadFailed } from './UsageList'
import { useShowUsage } from './usageShow'
import { useServices } from './useServices'
import { useUsageRead } from './useUsageRead'

// What each source is, a swatch of its colour before it, for every bar in the part.
const Legend = ({ shares }: { shares?: Map<AdminUsageConnectionSource, string> }) => (
  <ul aria-label="Sources" className="flex flex-wrap gap-x-4 gap-y-1 text-sm text-kumo-subtle">
    {ADMIN_USAGE_CONNECTION_SOURCES.map((source) => (
      <li key={source} className="flex items-center gap-1.5">
        <span aria-hidden="true" className={cn('size-2 rounded-full', TONE_BG[SOURCE_TONES[source]])} />
        <UsageHint hint={CALL_SOURCE_DETAILS[source]}>{SOURCE_NAMES[source]}</UsageHint>
        {shares && <span className="text-kumo-default tabular-nums">{shares.get(source)}</span>}
      </li>
    ))}
  </ul>
)

// The calls by source, in words, for whatever reads the bar out.
const sourcesSaid = (bySource: AdminUsageConnection['bySource'], total: number) =>
  bySource.filter(({ calls }) => calls > 0).map(({ source, calls }) => `${SOURCE_NAMES[source]} ${formatShare(calls, total)}`).join(', ')

export type UsageGatekeepersProps = {
  days: number
  reloads: number
  /** The window's days, for calls by day. */
  byDay: AdminUsageDay[]
  /** Of the window's calls, those that did something in a service, beside the window before. */
  actionsTaken: AdminUsageCount
  /** The index of the first day recorded, for the chart to shade those before. */
  firstKnown: number
  /** The window before was recorded all through, so that changes from it mean something. */
  compare: boolean
}

/**
 * The gatekeepers the deployment relies on, over the last `days` days: every call a workspace
 * made through one, a read or an action, and the actions alone, at a glance, by day, and where
 * they came from, under the one key to the sources' colours; then each service, most called
 * first, with its calls by source on bars to one scale, the people and workspaces they were for,
 * its reads and actions, and the resource types and actions called most.
 */
export const UsageGatekeepers = ({ days, reloads, byDay, actionsTaken, firstKnown, compare }: UsageGatekeepersProps) => {
  const { value: connections, busy, failed, reload } = useUsageRead(JSON.stringify([days, reloads]), (admin) => admin.getUsageConnections({ days }))
  const services = useServices()
  const show = useShowUsage()

  if (connections === undefined && failed === undefined) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading gatekeepers…</p>
  if (connections === undefined) return <ReadFailed what="gatekeepers" onRetry={reload} />

  const total = connections.reduce((sum, { calls }) => sum + calls.value, 0)
  const before = connections.reduce((sum, { calls }) => sum + calls.previous, 0)
  const sources = callsBySource(connections)
  const shares = new Map(sources.map(({ source, calls }) => [source, formatShare(calls, total)]))
  const used = connections.filter(({ calls }) => calls.value > 0)
  const most = Math.max(0, ...connections.map(({ calls }) => calls.value))
  const serviceOf = (vendorId: string) => services.find(({ id }) => id === vendorId)
  // Under the service's own name, so without it: GitHub's "GitHub Issue" is "Issue".
  const typeName = (vendorId: string, id: string) => {
    const service = serviceOf(vendorId)
    const title = service?.supportedResources.find((type) => type.id === id)?.title
    if (!title) return sentenceCase(nameOfId(id))
    const prefix = `${service!.description.displayName} `
    return sentenceCase(title.startsWith(prefix) && title.length > prefix.length ? title.slice(prefix.length) : title)
  }

  return (
    <div aria-busy={busy || undefined} className={cn('flex flex-col gap-12 transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
      <Summary
        label="Calls to gatekeepers"
        columns={4}
        footer={total > 0 && (
          <div className="flex flex-col gap-3">
            <SegmentBar segments={sources.map(({ source, calls }) => ({ id: source, value: calls, tone: SOURCE_TONES[source] }))} />
            <span className="sr-only">{sourcesSaid(sources, total)}</span>
            <Legend shares={shares} />
          </div>
        )}
      >
        <Figure
          label={<UsageHint hint="Reads and actions a workspace made through a gatekeeper">Calls</UsageHint>}
          value={formatCount(total)}
          change={compare ? { value: total, previous: before } : undefined}
          days={days}
        />
        <Figure
          label={<UsageHint hint="Calls that did something in a service: mail sent, an issue filed, a sheet updated">Actions taken</UsageHint>}
          value={formatCount(actionsTaken.value)}
          change={compare ? actionsTaken : undefined}
          days={days}
        />
        <Figure label="Gatekeepers used" value={formatCount(used.length)} days={days} />
        <Figure
          label={<UsageHint hint="Calls made by hooks, schedules and callbacks, with no one at the keyboard">From automations</UsageHint>}
          value={total > 0 ? formatShare(sources.find(({ source }) => source === 'automation')?.calls ?? 0, total) : <Dash why="No calls in this time" />}
          days={days}
        />
      </Summary>
      {total > 0 && (
        <SettingsGroup title="Calls" plain>
          <SettingsCard>
            <div className="py-4">
              <DailyChart
                aria-label="Calls to gatekeepers by day"
                kind="bar"
                days={byDay.map(({ day }) => formatDay(day))}
                dayNames={byDay.map(({ day }) => formatLongDay(day))}
                series={ADMIN_USAGE_CONNECTION_SOURCES.map((source) => ({
                  label: SOURCE_NAMES[source],
                  values: byDay.map(({ connectionCallsBySource }) => connectionCallsBySource.find((part) => part.source === source)?.calls ?? 0),
                  tone: SOURCE_TONES[source],
                }))}
                formatValue={formatCount}
                formatTick={formatCompactCount}
                integer
                firstKnown={firstKnown}
                partialLast={USAGE_SO_FAR}
              />
            </div>
          </SettingsCard>
        </SettingsGroup>
      )}
      <SettingsGroup title="Gatekeepers" plain>
        <SettingsCard>
          {connections.length === 0
            ? <p className="py-4 text-kumo-subtle">No gatekeepers were used in the last {days} days.</p>
            : (
                <ul aria-label="Gatekeepers, most called first" className="flex flex-col @container">
                  {connections.map((connection) => {
                    const service = serviceOf(connection.vendorId)
                    const name = connection.name ?? service?.description.displayName ?? nameOfId(connection.vendorId)
                    const calls = connection.calls.value
                    const types = connection.topResourceTypes.map(({ name: id, calls: count }) => `${typeName(connection.vendorId, id)} ${formatCompactCount(count)}`)
                    const actions = connection.topActions.map(({ name: action, calls: count }) => `${sentenceCase(action)} ${formatCompactCount(count)}`)
                    const open = () => show({ kind: 'gatekeeper', vendorId: connection.vendorId, name })
                    return (
                      // The whole card shows the gatekeeper to a pointer; its name is the button for the keyboard.
                      <li key={connection.vendorId} onClick={open} className="flex cursor-pointer gap-3 border-t border-kumo-line py-4 first:border-t-0">
                        <ServiceLogo name={name} src={service?.description.logo?.url} color={service?.description.color} small />
                        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
                          <div className="flex items-baseline justify-between gap-4">
                            <button
                              type="button"
                              onClick={(event) => {
                                event.stopPropagation()
                                open()
                              }}
                              className="min-w-0 cursor-pointer truncate rounded-sm text-left font-medium text-kumo-default hover:underline focus-visible:outline-offset-2"
                            >
                              {name}
                            </button>
                            <span className="flex shrink-0 items-baseline gap-2 tabular-nums">
                              {compare && <ChangeNote count={connection.calls} days={days} />}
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
                            {formatCount(connection.reads)} {connection.reads === 1 ? 'read' : 'reads'} · {formatCount(connection.actions)} {connection.actions === 1 ? 'action' : 'actions'} · {formatCount(connection.people)} {connection.people === 1 ? 'person' : 'people'} · {formatCount(connection.workspaces)} {connection.workspaces === 1 ? 'workspace' : 'workspaces'}
                          </p>
                          {(types.length > 0 || actions.length > 0) && (
                            <dl className="grid gap-x-3 gap-y-0.5 text-sm @lg:grid-cols-[auto_1fr]">
                              {types.length > 0 && <><dt className="text-kumo-subtle"><UsageHint hint="Reads and actions together, by what they were of">Most-used resources</UsageHint></dt><dd className="text-kumo-default">{types.join(' · ')}</dd></>}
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
