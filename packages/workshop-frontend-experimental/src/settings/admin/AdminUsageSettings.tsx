import { useState, type ReactNode } from 'react'
import type { AdminUsageOverview } from '@gadgets/workshop-shared/api'
import { DashboardSquare01Icon, RefreshCwIcon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { Button, EmptyState, formatActivity, Select, Tabs, useNarrowScreen } from '@gadgets/ui'
import { useNow } from '@/hooks/useNow'
import { UsageBlueprints } from './usage/UsageBlueprints'
import {
  comparesWithBefore, DEFAULT_USAGE_WINDOW, firstRecordedDay, formatClock, formatDayWithYear, formatUtcMoment, trackingStartIn, updatedNote, USAGE_WINDOWS, usageNarrowIn, usageNarrowOf, usageShownFor,
  type UsageDrill, type UsageNarrow, type UsageShown, type UsageView, type UsageWindow,
} from './usage/usageFigures'
import { UsageGatekeepers } from './usage/UsageGatekeepers'
import { UsageGadgets } from './usage/UsageGadgets'
import { UsageWorkspaces } from './usage/UsageWorkspaces'
import { ReadFailed } from './usage/UsageList'
import { UsageOverview } from './usage/UsageOverview'
import { UsageDialogs } from './usage/UsageDialogs'
import { UsagePeople } from './usage/UsagePeople'
import { useUsageRead } from './usage/useUsageRead'

export type AdminUsageSettingsProps = {
  /** The view and the window shown, which the address holds. */
  shown: UsageShown
  /** Another view or window was chosen. */
  onShownChange: (shown: UsageShown) => void
}

const VIEWS: { value: UsageView; label: string }[] = [
  { value: 'overview', label: 'Overview' },
  { value: 'people', label: 'People' },
  { value: 'gadgets', label: 'Gadgets' },
  { value: 'workspaces', label: 'Workspaces' },
  { value: 'gatekeepers', label: 'Gatekeepers' },
  { value: 'blueprints', label: 'Blueprints' },
]

const WINDOW_OPTIONS = USAGE_WINDOWS.map((days) => ({ id: String(days), label: `Last ${days} days` }))

// A block where figures will be, about as tall as they come, so that little moves when they do.
const Held = ({ className }: { className: string }) => (
  <div aria-hidden="true" className={cn('rounded-xl bg-kumo-contrast/4 motion-safe:animate-pulse', className)} />
)

// The overview's shape while it is first read: three tiles, then a chart.
const Loading = () => (
  <div role="status" aria-label="Loading insights" className="appears-late flex flex-col gap-12">
    <div className="@container">
      <div className="grid gap-3 @2xl:grid-cols-3">
        <Held className="h-64" />
        <Held className="h-64" />
        <Held className="h-64" />
      </div>
    </div>
    <Held className="h-56" />
  </div>
)

/**
 * Insights into how the deployment is used, over a window of the last 7, 30 or 90 days that every
 * view follows: an overview of people, spend and reach, the people who used it, its gadgets, its
 * workspaces, the gatekeepers they called, and the blueprints gadgets were made from and what they
 * saved. The overview is read whichever view shows, as it says when the figures were read and
 * whether usage has been recorded at all; until it has, that is all there is to say. The views and the
 * controls stay put while it is read, and a refresh that fails keeps what was shown. What is
 * shown is its caller's to keep, which is the address.
 */
export const AdminUsageSettings = ({ shown, onShownChange }: AdminUsageSettingsProps) => {
  const view = shown.view ?? 'overview'
  const days: UsageWindow = shown.days ?? DEFAULT_USAGE_WINDOW
  // Each Refresh, which every view reads again on.
  const [reloads, setReloads] = useState(0)
  // Where a figure on the overview led, and how many times one has, so that the view it led to
  // starts afresh in the order it asked for, each time. What it narrowed the view to is the
  // address's, as is every narrowing and page after.
  const [led, setLed] = useState<{ to: UsageDrill; times: number }>()
  const drill = (to: UsageDrill) => {
    setLed((before) => ({ to, times: (before?.times ?? 0) + 1 }))
    onShownChange(usageShownFor(to.view, days, usageNarrowOf(to)))
  }
  const narrow = usageNarrowIn(shown)
  const narrowTo = (next: UsageNarrow) => onShownChange(usageShownFor(view, days, next))
  const { value: overview, busy, failed, reload } = useUsageRead(JSON.stringify([days, reloads]), (admin) => admin.getUsageOverview({ days }))
  const now = useNow()
  const smallScreen = useNarrowScreen()

  if (overview !== undefined && overview.trackingSince === undefined) {
    return (
      <EmptyState
        icon={DashboardSquare01Icon}
        title="Nothing recorded yet"
        description="People, spend and blueprints show here once the Workshop is used."
        size="section"
        tinted
      />
    )
  }

  // Every view waits on the overview, as each says what it compares with from it.
  const panel = (each: (read: AdminUsageOverview) => ReactNode) =>
    overview !== undefined ? each(overview) : failed !== undefined ? <ReadFailed what="insights" onRetry={reload} /> : <Loading />

  return (
    <UsageDialogs days={days} compare={overview !== undefined && comparesWithBefore(overview.from, overview.days, overview.trackingSince)}>
      <Tabs
        value={view}
        onValueChange={(next) => {
          setLed(undefined)
          onShownChange(usageShownFor(next, days))
        }}
        tabs={VIEWS}
        aria-label="Insights"
        align="start"
        scrolls
        // In from the edge as far as a group's title is. On a narrow screen, where they scroll, they
        // fade at whichever end more of them wait past (`tabs-fade`), and the chosen one is scrolled to.
        className="tabs-fade gap-6 [&>:first-child]:px-5"
      >
        <div className="flex flex-col gap-2 px-5">
          <div className="flex items-center gap-3">
            <Select
              aria-label="Window"
              value={String(days)}
              options={WINDOW_OPTIONS}
              // The same list, narrowed the same, from its first page.
              onValueChange={(next) => onShownChange(usageShownFor(view, Number(next) as UsageWindow, { ...narrow, page: undefined }))}
            />
            {/* Its icon alone on a narrow screen. */}
            <Button icon={RefreshCwIcon} aria-label={smallScreen ? 'Refresh' : undefined} disabled={busy} onClick={() => setReloads((count) => count + 1)} className="ms-auto">
              {smallScreen ? undefined : 'Refresh'}
            </Button>
          </div>
          {overview && <Note overview={overview} now={now} failed={failed !== undefined} />}
        </div>
        <Tabs.Panel value="overview" className="flex flex-col gap-12">
          {panel((read) => (
            <div aria-busy={busy || undefined} className={cn('flex flex-col gap-12 transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
              <UsageOverview overview={read} onDrill={drill} />
            </div>
          ))}
        </Tabs.Panel>
        <Tabs.Panel value="people" className="flex flex-col gap-12">
          {panel((read) => (
            <UsagePeople key={led?.times} days={days} reloads={reloads} active={read.people.active.value} sort={led?.to.view === 'people' ? led.to.sort : undefined} narrow={narrow} onNarrow={narrowTo} />
          ))}
        </Tabs.Panel>
        <Tabs.Panel value="gadgets" className="flex flex-col gap-12">
          {panel((read) => (
            <UsageGadgets key={led?.times} days={days} from={read.from} reloads={reloads} totals={read.gadgets} sort={led?.to.view === 'gadgets' ? led.to.sort : undefined} narrow={narrow} onNarrow={narrowTo} />
          ))}
        </Tabs.Panel>
        <Tabs.Panel value="workspaces" className="flex flex-col gap-12">
          {panel((read) => (
            <UsageWorkspaces
              key={led?.times}
              days={days}
              reloads={reloads}
              compare={comparesWithBefore(read.from, read.days, read.trackingSince)}
              sort={led?.to.view === 'workspaces' ? led.to.sort : undefined}
              narrow={narrow}
              onNarrow={narrowTo}
            />
          ))}
        </Tabs.Panel>
        <Tabs.Panel value="gatekeepers" className="flex flex-col gap-12">
          {panel((read) => (
            <UsageGatekeepers
              days={read.days}
              reloads={reloads}
              byDay={read.byDay}
              actionsTaken={read.connections.actionsTaken}
              firstKnown={firstRecordedDay(read.byDay.map(({ day }) => day), read.trackingSince)}
              compare={comparesWithBefore(read.from, read.days, read.trackingSince)}
            />
          ))}
        </Tabs.Panel>
        <Tabs.Panel value="blueprints" className="flex flex-col gap-12">
          {panel((read) => (
            <UsageBlueprints
              days={read.days}
              reloads={reloads}
              from={read.from}
              compare={comparesWithBefore(read.from, read.days, read.trackingSince)}
              totals={read.blueprints}
            />
          ))}
        </Tabs.Panel>
      </Tabs>
    </UsageDialogs>
  )
}

// Under the controls: when the figures were read, which a failed refresh says it still shows; how
// far the recorded data reaches, apart from that; that days are UTC days; what every change is
// against, or that there is nothing to compare with; and where recording began within the window,
// before which there is nothing to compare with.
const Note = ({ overview, now, failed }: { overview: AdminUsageOverview; now: number; failed: boolean }) => {
  const since = trackingStartIn(overview.from, overview.trackingSince)
  const parts = [
    failed ? `Couldn’t refresh · showing ${formatClock(overview.updatedAt)}` : updatedNote(formatActivity(new Date(overview.updatedAt), new Date(now))),
    // In UTC, as every day here is a UTC day, which is not every reader's: so the day the charts
    // end on, which may be tomorrow where they are, is said too.
    overview.dataThrough !== undefined && `Data through ${formatUtcMoment(overview.dataThrough)}`,
    'Days in UTC',
    comparesWithBefore(overview.from, overview.days, overview.trackingSince) && `Changes against the previous ${overview.days} days`,
    since && `Recorded since ${formatDayWithYear(since)}`,
    !comparesWithBefore(overview.from, overview.days, overview.trackingSince) && 'No earlier period to compare',
    // Where recording began before the window, but not long enough before it for a whole earlier one.
    !since && overview.trackingSince && !comparesWithBefore(overview.from, overview.days, overview.trackingSince) && `Recorded since ${formatDayWithYear(overview.trackingSince)}`,
  ].filter((part): part is string => Boolean(part))
  return (
    <p aria-live="polite" className="flex flex-wrap gap-x-1.5 text-sm text-kumo-subtle">
      {parts.map((part, index) => (
        // Each part whole on its line, so that none breaks in the middle on a narrow screen.
        <span key={part} className="whitespace-nowrap">
          {index > 0 && <span aria-hidden="true">· </span>}
          {part}
        </span>
      ))}
    </p>
  )
}
