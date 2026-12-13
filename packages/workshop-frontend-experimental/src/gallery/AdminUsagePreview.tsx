import { useState } from 'react'
import { Button } from '@gadgets/ui'
import { DailyChart } from '@/components/DailyChart'
import { MiniBars } from '@/components/MiniBars'
import { SegmentBar } from '@/components/SegmentBar'
import { ApiContext, type ApiSession } from '@/rpc/ApiContext'
import { AdminCapabilityProvider } from '@/settings/admin/AdminContext'
import { AdminUsageSettings } from '@/settings/admin/AdminUsageSettings'
import { formatAxisMoney, formatMoney, type UsageShown } from '@/settings/admin/usage/usageFigures'
import { never, previewAdmin, previewDelay } from './adminPreview'
import { Section } from './Section'
import {
  fakeUsageBlueprint, fakeUsageBlueprints, fakeUsageConnection, fakeUsageConnections, fakeUsageGadget, fakeUsageGadgets, fakeUsageOverview, fakeUsagePeople, fakeUsagePerson, fakeUsageWorkspace, fakeUsageWorkspaces, type UsageFake,
} from './usagePreviewData'

const STATES = {
  busy: 'Busy',
  recent: 'Recorded since last week',
  quiet: 'Nothing in the window',
  none: 'Nothing recorded yet',
  loading: 'Loading',
  failed: 'Couldn’t load',
  refreshFailed: 'Couldn’t refresh',
  peopleFailed: 'People couldn’t load',
} as const
type State = keyof typeof STATES

// A fake deployment for one state, which answers as the server would.
const fakeFor = (state: State) => {
  const fake: UsageFake = state === 'busy' || state === 'recent' || state === 'quiet' || state === 'none' ? state : 'busy'
  // When the overview was first read, for a refresh that fails after it (a moment later, as the
  // first read is made twice in development).
  let firstRead: number | undefined
  return previewAdmin({
    getUsageOverview: async (query) => {
      if (state === 'loading') return never()
      await previewDelay()
      firstRead ??= Date.now()
      if (state === 'failed' || (state === 'refreshFailed' && Date.now() - firstRead > 1000)) throw new Error('The deployment didn’t answer.')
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
    getUsageConnections: async (query) => {
      await previewDelay()
      return fakeUsageConnections(fake, query)
    },
    getUsageGadgets: async (query) => {
      await previewDelay()
      return fakeUsageGadgets(fake, query)
    },
    getUsageWorkspaces: async (query) => {
      await previewDelay()
      return fakeUsageWorkspaces(fake, query)
    },
    getUsagePerson: async (id, query) => {
      await previewDelay()
      return fakeUsagePerson(fake, id, query)
    },
    getUsageGadget: async (ref, query) => {
      await previewDelay()
      return fakeUsageGadget(fake, ref, query)
    },
    getUsageWorkspace: async (ref, query) => {
      await previewDelay()
      return fakeUsageWorkspace(fake, ref, query)
    },
    getUsageConnection: async (vendorId, query) => {
      await previewDelay()
      return fakeUsageConnection(fake, vendorId, query)
    },
    getUsageBlueprint: async (ref, query) => {
      await previewDelay()
      return fakeUsageBlueprint(fake, ref, query)
    },
  })
}

const logo = (letter: string) => ({
  url: `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><text x="12" y="18" text-anchor="middle" font-family="sans-serif" font-size="18" font-weight="700" fill="white">${letter}</text></svg>`)}`,
})
const service = (id: string, displayName: string, color: string, types: [string, string][]) => ({
  id,
  description: { displayName, url: `https://${id}.example`, logo: logo(displayName[0]!), color },
  supportedResources: types.map(([type, title]) => ({ id: type, title, description: '', urlPattern: `https://${id}.example/*` })),
})

// Only what the part asks the signed-in API for: the services, for their names, logos and resource types.
const SESSION: ApiSession = {
  api: {
    listGatekeeperVendors: async () => [
      service('github', 'GitHub', '#24292f', [['repository', 'Repository'], ['pull_request', 'Pull request'], ['issue', 'Issue']]),
      service('google', 'Google', '#4285f4', [['sheets', 'Spreadsheet'], ['docs', 'Doc'], ['slides', 'Presentation']]),
      service('slack', 'Slack', '#4a154b', [['channel', 'Channel']]),
      service('jira', 'Jira', '#0052cc', [['project', 'Project']]),
      service('notion', 'Notion', '#191919', [['page', 'Page']]),
    ],
  } as unknown as ApiSession['api'],
  user: { type: 'user', id: 'ada', name: 'Ada Lovelace' },
  userChanged: () => {},
  reconnecting: false,
}

const WEEK = ['Dec 6', 'Dec 7', 'Dec 8', 'Dec 9', 'Dec 10', 'Dec 11', 'Dec 12']
const WEEK_NAMES = ['Sun, Dec 6', 'Mon, Dec 7', 'Tue, Dec 8', 'Wed, Dec 9', 'Thu, Dec 10', 'Fri, Dec 11', 'Sat, Dec 12']

/** The deployment's Insights part, over a fake deployment, in each of its states, and the charts it is drawn with. */
export const AdminUsagePreview = () => {
  const [state, setState] = useState<State>('busy')
  // The address's, in the app.
  const [shown, setShown] = useState<UsageShown>({})
  return (
    <ApiContext value={SESSION}>
      <Section title="AdminUsageSettings (an admin’s Insights: a window of 7, 30 or 90 days that every view follows, Refresh, when the figures were read and how far the data reaches; Overview with people, spend and reach against the window before, adoption, activity and spend by source by day, spend by model and by source; People (narrowed by how often they come or to those who dropped off) and Gadgets (by use and sharing) ordered both ways from a heading, searched and paged; a person, gadget, gatekeeper or blueprint opening in the one dialog, which what it leads to opens in turn, with Back; with columns chosen and kept on this device; Gatekeepers with calls and actions by source, calls by day stacked by source, and by gatekeeper; automation runs on the Overview; Blueprints with what they saved, then most made first; recorded only since partway into the window; nothing in the window; nothing recorded at all; while it loads; when it couldn’t be read; when a refresh failed over what was shown (press Refresh); and when only People couldn’t)">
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
      <Section title="DailyChart (values a day, as lines with a legend, as bars, or as bars stacked by series with their total, on light gridlines; pointed at, or moved along by the arrow keys once focused, a day's values show beside it; with nothing in it the axis keeps its shape and says so)">
        <div className="grid w-full max-w-3xl gap-3 md:grid-cols-2">
          <div className="rounded-3xl bg-kumo-tint px-5 py-4">
            <DailyChart
              aria-label="Active people and builders by day"
              kind="line"
              days={WEEK}
              dayNames={WEEK_NAMES}
              series={[{ label: 'Active', values: [8, 31, 28, 35, 33, 29, 10], tone: 'strong' }, { label: 'Builders', values: [3, 14, 16, 19, 15, 12, 4], tone: 'blue' }]}
              formatValue={String}
              integer
              partialLast
            />
          </div>
          <div className="rounded-3xl bg-kumo-tint px-5 py-4">
            <DailyChart aria-label="Spend by day" kind="bar" days={WEEK} dayNames={WEEK_NAMES} series={[{ label: 'Spend', values: [4.2, 38.1, 41.7, 52.03, 47.9, 36.2, 6.4], tone: 'teal' }]} formatValue={formatMoney} formatTick={formatAxisMoney} partialLast />
          </div>
          <div className="rounded-3xl bg-kumo-tint px-5 py-4">
            <DailyChart
              aria-label="Spend by day, by source"
              kind="bar"
              days={WEEK}
              dayNames={WEEK_NAMES}
              series={[
                { label: 'Chats', values: [3.1, 30.2, 33.5, 41.0, 38.3, 28.9, 5.0], tone: 'blue' },
                { label: 'Automations', values: [1.1, 6.4, 6.2, 8.5, 7.6, 6.1, 1.2], tone: 'orange' },
                { label: 'Gadgets', values: [0, 1.5, 2.0, 2.53, 2.0, 1.2, 0.2], tone: 'purple' },
              ]}
              formatValue={formatMoney}
              formatTick={formatAxisMoney}
              partialLast
            />
          </div>
          <div className="rounded-3xl bg-kumo-tint px-5 py-4">
            <DailyChart aria-label="Spend by day, none" kind="bar" days={WEEK} dayNames={WEEK_NAMES} series={[{ label: 'Spend', values: [0, 0, 0, 0, 0, 0, 0], tone: 'teal' }]} formatValue={formatMoney} formatTick={formatAxisMoney} partialLast />
          </div>
        </div>
      </Section>
      <Section title="SegmentBar (a whole split into parts, as wide as its share of the largest: whole, two thirds, one part alone, and nothing)">
        <div className="flex w-full max-w-md flex-col gap-3 rounded-3xl bg-kumo-tint px-5 py-4">
          <SegmentBar segments={[{ id: 'a', value: 5, tone: 'blue' }, { id: 'b', value: 1, tone: 'pink' }, { id: 'c', value: 2, tone: 'orange' }, { id: 'd', value: 3, tone: 'purple' }]} />
          <SegmentBar segments={[{ id: 'a', value: 2, tone: 'blue' }, { id: 'd', value: 1, tone: 'purple' }]} scale={2 / 3} />
          <SegmentBar segments={[{ id: 'c', value: 1, tone: 'orange' }]} scale={0.2} />
          <SegmentBar segments={[]} />
        </div>
      </Section>
      <Section title="MiniBars (copies made over a window, on one scale across rows: rising, falling, none, and one bucket; the last is today, so far)">
        <div className="flex items-center gap-6 rounded-3xl bg-kumo-tint px-5 pt-12 pb-4">
          {[[0, 1, 0, 2, 1, 3, 2, 4, 3, 5], [5, 4, 4, 3, 2, 2, 1, 1, 0, 0], [0, 0, 0, 0, 0, 0, 0], [2]].map((values, row) => (
            <MiniBars key={row} aria-label={`Row ${row + 1}`} values={values} max={5} labels={values.map((_, index) => `Week ${index + 1}`)} formatValue={(value) => `${value} made`} partialLast />
          ))}
        </div>
      </Section>
    </ApiContext>
  )
}
