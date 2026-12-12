import { useState } from 'react'
import { DashboardSquare01Icon, RefreshCwIcon } from '@/components/icons'
import { cn } from '@cloudflare/kumo/utils'
import { Button, EmptyState, formatActivity, Select, Tabs, useNarrowScreen } from '@gadgets/ui'
import { useNow } from '@/hooks/useNow'
import { UsageBlueprints } from './usage/UsageBlueprints'
import {
  comparesWithBefore, DEFAULT_USAGE_WINDOW, firstRecordedDay, formatDayWithYear, trackingStartIn, updatedNote, USAGE_WINDOWS, usageShownFor, type UsageShown,
  type UsageView, type UsageWindow,
} from './usage/usageFigures'
import { UsageConnections } from './usage/UsageConnections'
import { UsageOverview } from './usage/UsageOverview'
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
  { value: 'connections', label: 'Connections' },
  { value: 'blueprints', label: 'Blueprints' },
]

const WINDOW_OPTIONS = USAGE_WINDOWS.map((days) => ({ id: String(days), label: `Last ${days} days` }))

/**
 * Insights into how the deployment is used, over a window of the last 7, 30 or 90 days that every
 * view follows: an overview of people, spend and gadgets, the people who used it, the services
 * its connections called, and the blueprints gadgets were made from and what they saved. The overview is read whichever view shows, as it says when
 * the figures were read and whether usage has been recorded at all; until it has, that is all
 * there is to say. What is shown is its caller's to keep, which is the address.
 */
export const AdminUsageSettings = ({ shown, onShownChange }: AdminUsageSettingsProps) => {
  const view = shown.view ?? 'overview'
  const days: UsageWindow = shown.days ?? DEFAULT_USAGE_WINDOW
  // Each Refresh, which every view reads again on.
  const [reloads, setReloads] = useState(0)
  const { value: overview, busy, failed, reload } = useUsageRead(JSON.stringify([days, reloads]), (admin) => admin.getUsageOverview({ days }))
  const now = useNow()
  const narrow = useNarrowScreen()

  if (overview === undefined && failed === undefined) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading insights…</p>
  if (overview === undefined) {
    return (
      <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-subtle">
        Couldn’t load insights: {failed}
        <Button variant="ghost" onClick={reload}>Try again</Button>
      </p>
    )
  }
  if (overview.trackingSince === undefined) {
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

  const compare = comparesWithBefore(overview.from, overview.days, overview.trackingSince)
  const since = trackingStartIn(overview.from, overview.trackingSince)
  const note = [updatedNote(formatActivity(new Date(overview.updatedAt), new Date(now))), since && `Recorded since ${formatDayWithYear(since)}`].filter(Boolean).join(' · ')

  return (
    <Tabs
      value={view}
      onValueChange={(next) => onShownChange(usageShownFor(next, days))}
      tabs={VIEWS}
      aria-label="Insights"
      align="start"
      scrolls
      // In from the edge as far as a group's title is.
      className="gap-6 [&>:first-child]:px-5"
    >
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-5">
        <Select
          aria-label="Window"
          value={String(days)}
          options={WINDOW_OPTIONS}
          onValueChange={(next) => onShownChange(usageShownFor(view, Number(next) as UsageWindow))}
        />
        <span aria-live="polite" className="min-w-0 text-sm text-kumo-subtle">
          {failed ? `Couldn’t update: ${failed}` : note}
        </span>
        {/* Its icon alone on a narrow screen, so that the line stays one. */}
        <Button icon={RefreshCwIcon} aria-label={narrow ? 'Refresh' : undefined} disabled={busy} onClick={() => setReloads((count) => count + 1)} className="ms-auto">
          {narrow ? undefined : 'Refresh'}
        </Button>
      </div>
      <Tabs.Panel value="overview" className="flex flex-col gap-12">
        <div aria-busy={busy || undefined} className={cn('flex flex-col gap-12 transition-opacity motion-reduce:transition-none', busy && 'opacity-60')}>
          <UsageOverview overview={overview} />
        </div>
      </Tabs.Panel>
      <Tabs.Panel value="people" className="flex flex-col gap-12">
        <UsagePeople days={days} reloads={reloads} active={overview.people.active.value} />
      </Tabs.Panel>
      <Tabs.Panel value="connections" className="flex flex-col gap-12">
        <UsageConnections
          days={overview.days}
          reloads={reloads}
          byDay={overview.byDay}
          firstKnown={firstRecordedDay(overview.byDay.map(({ day }) => day), overview.trackingSince)}
          compare={compare}
        />
      </Tabs.Panel>
      <Tabs.Panel value="blueprints" className="flex flex-col gap-12">
        <UsageBlueprints days={overview.days} reloads={reloads} from={overview.from} compare={compare} totals={overview.blueprints} />
      </Tabs.Panel>
    </Tabs>
  )
}
