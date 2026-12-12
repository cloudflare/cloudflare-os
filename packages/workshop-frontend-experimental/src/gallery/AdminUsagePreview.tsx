import { useState } from 'react'
import { Button } from '@gadgets/ui'
import { DailyChart } from '@/components/DailyChart'
import { MiniBars } from '@/components/MiniBars'
import { AdminCapabilityProvider } from '@/settings/admin/AdminContext'
import { AdminUsageSettings } from '@/settings/admin/AdminUsageSettings'
import type { UsageShown } from '@/settings/admin/usage/usageFigures'
import { never, previewAdmin, previewDelay } from './adminPreview'
import { Section } from './Section'
import { fakeUsageBlueprints, fakeUsageOverview, fakeUsagePeople, type UsageFake } from './usagePreviewData'

const STATES = {
  busy: 'Busy',
  recent: 'Recorded since last week',
  quiet: 'Nothing in the window',
  none: 'Nothing recorded yet',
  loading: 'Loading',
  failed: 'Couldn’t load',
  peopleFailed: 'People couldn’t load',
} as const
type State = keyof typeof STATES

// A fake deployment for one state, which answers as the server would.
const fakeFor = (state: State) => {
  const fake: UsageFake = state === 'loading' || state === 'failed' || state === 'peopleFailed' ? 'busy' : state
  return previewAdmin({
    getUsageOverview: async (query) => {
      if (state === 'loading') return never()
      await previewDelay()
      if (state === 'failed') throw new Error('The deployment didn’t answer.')
      return fakeUsageOverview(fake, query)
    },
    getUsagePeople: async (query) => {
      await previewDelay()
      if (state === 'peopleFailed') throw new Error('The deployment didn’t answer.')
      return fakeUsagePeople(fake, query)
    },
    getUsageBlueprints: async (query) => {
      await previewDelay()
      return fakeUsageBlueprints(fake, query)
    },
  })
}

const WEEK = ['Dec 6', 'Dec 7', 'Dec 8', 'Dec 9', 'Dec 10', 'Dec 11', 'Dec 12']
const WEEK_NAMES = ['Sun, Dec 6', 'Mon, Dec 7', 'Tue, Dec 8', 'Wed, Dec 9', 'Thu, Dec 10', 'Fri, Dec 11', 'Sat, Dec 12']
const money = (value: number) => `$${value.toFixed(2)}`

/** The deployment's Usage part, over a fake deployment, in each of its states, and the charts it is drawn with. */
export const AdminUsagePreview = () => {
  const [state, setState] = useState<State>('busy')
  // The address's, in the app.
  const [shown, setShown] = useState<UsageShown>({})
  return (
    <>
      <Section title="AdminUsageSettings (an admin’s Usage part: a window of 7, 30 or 90 days that every view follows, Refresh, and when the figures were read; Overview with people, spend and blueprint value against the window before, active people and builders by day, spend by day, by model and by purpose; People ordered from the menu or a heading, searched and paged, 25 to a page; Blueprints most made first with what each saved and a line of each day; recorded only since partway into the window; nothing in the window; nothing recorded at all; while it loads; when it couldn’t be read; and when only People couldn’t)">
        <div className="flex w-full flex-col gap-3">
          <div className="flex flex-wrap gap-1.5">
            {Object.entries(STATES).map(([key, label]) => (
              <Button key={key} variant={key === state ? 'primary' : 'secondary'} onClick={() => setState(key as State)}>{label}</Button>
            ))}
          </div>
          <div className="flex w-full max-w-3xl flex-col gap-12 rounded-3xl bg-kumo-base py-6 ring-1 ring-kumo-line">
            {/* A deployment of its own for each state, as the part reads it once. */}
            <AdminCapabilityProvider key={state} admin={fakeFor(state)}>
              <AdminUsageSettings shown={shown} onShownChange={setShown} />
            </AdminCapabilityProvider>
          </div>
        </div>
      </Section>
      <Section title="DailyChart (values a day, as lines with a legend or as bars, on light gridlines; pointed at, or moved along by the arrow keys once focused, a day's values show beside it; with nothing in it the axis keeps its shape)">
        <div className="grid w-full max-w-3xl gap-3 md:grid-cols-2">
          <div className="rounded-3xl bg-kumo-tint px-5 py-4">
            <DailyChart
              aria-label="Active people and builders by day"
              kind="line"
              days={WEEK}
              dayNames={WEEK_NAMES}
              series={[{ label: 'Active', values: [8, 31, 28, 35, 33, 29, 10], tone: 'neutral' }, { label: 'Builders', values: [3, 14, 16, 19, 15, 12, 4], tone: 'info' }]}
              formatValue={String}
              integer
              partialLast
            />
          </div>
          <div className="rounded-3xl bg-kumo-tint px-5 py-4">
            <DailyChart aria-label="Spend by day" kind="bar" days={WEEK} dayNames={WEEK_NAMES} series={[{ label: 'Spend', values: [4.2, 38.1, 41.7, 52.03, 47.9, 36.2, 6.4], tone: 'teal' }]} formatValue={money} partialLast />
          </div>
          <div className="rounded-3xl bg-kumo-tint px-5 py-4">
            <DailyChart aria-label="Spend by day, none" kind="bar" days={WEEK} dayNames={WEEK_NAMES} series={[{ label: 'Spend', values: [0, 0, 0, 0, 0, 0, 0], tone: 'teal' }]} formatValue={money} partialLast />
          </div>
        </div>
      </Section>
      <Section title="MiniBars (copies made over a window, on one scale across rows: rising, falling, none, and one bucket; the last is today, so far)">
        <div className="flex items-center gap-6 rounded-3xl bg-kumo-tint px-5 pt-12 pb-4">
          {[[0, 1, 0, 2, 1, 3, 2, 4, 3, 5], [5, 4, 4, 3, 2, 2, 1, 1, 0, 0], [0, 0, 0, 0, 0, 0, 0], [2]].map((values, row) => (
            <MiniBars key={row} aria-label={`Row ${row + 1}`} values={values} max={5} labels={values.map((_, index) => `Week ${index + 1}`)} formatValue={(value) => `${value} made`} partialLast />
          ))}
        </div>
      </Section>
    </>
  )
}
