import { useState } from 'react'
import {
  createFeedbackReportError,
  FEEDBACK_REPORT_ERROR_CODES,
  type AdminFeedbackReport,
  type FeedbackReportEntry,
  type NamedUser,
} from '@gadgets/workshop-shared/api'
import { Button } from '@gadgets/ui'
import { FeedbackReportsContext } from '@/feedbackReports/FeedbackReportsContext'
import { AdminCapabilityProvider } from '@/settings/admin/AdminContext'
import { AdminReportSettings } from '@/settings/admin/AdminReportSettings'
import { never, PREVIEW_ADMIN_SETTINGS, previewAdmin, previewDelay } from './adminPreview'
import { Section } from './Section'

const HOUR = 3_600_000
const at = (hoursAgo: number) => new Date(Date.UTC(2026, 11, 4, 12) - hoursAgo * HOUR)

const ADA: NamedUser = { id: 'ada', name: 'Ada Lovelace' }
const GRACE: NamedUser = { id: 'grace', name: 'Grace Hopper' }

type Opened = AdminFeedbackReport & { entries: FeedbackReportEntry[] }

const REPORTS: Opened[] = [
  {
    id: 'r-1', text: 'The quarterly chart is blank after I connect the sheet.\n\nIt worked last week.', priority: 'high', status: 'withAdmin',
    filedAt: at(30), updatedAt: at(2), reporter: { id: 'rita@example.test', name: 'Rita Reporter' },
    context: { workspaceId: 'ws-quarterly', chatId: 4, gadgetId: 2, appVersion: '/assets/index-abc.js @ 2026.12.1' },
    images: [], links: ['https://tracker.example.com/T-142'],
    grant: { id: 'grant-1', scope: 'workspace', expiresAt: new Date(Date.now() + 40 * HOUR) },
    assignee: { ...GRACE, at: at(20), via: 'api' },
    entries: [
      { id: 'e-1', at: at(20), author: GRACE, visibility: 'admins', via: 'api', text: '', assignment: 'claimed' },
      { id: 'e-2', at: at(19), author: GRACE, visibility: 'public', via: 'api', text: 'Thanks. Which sheet did you connect?' },
      { id: 'e-3', at: at(18), author: { id: 'rita@example.test', name: 'Rita Reporter' }, visibility: 'public', text: 'The one called “Q3 numbers”.' },
      { id: 'e-4', at: at(3), author: GRACE, visibility: 'admins', via: 'cli', text: 'The sheet’s range moved; the gadget reads A1:F20 still.' },
      { id: 'e-5', at: at(2), author: GRACE, visibility: 'admins', via: 'api', text: '', status: 'fixInProgress' },
      { id: 'e-6', at: at(1), author: GRACE, visibility: 'admins', via: 'gatekeeper', agent: { workspaceId: 'a'.repeat(64) }, text: 'The range check fails on merged cells; a fix is drafted.' },
    ],
  },
  {
    id: 'r-2', text: 'Report feedback doesn’t open on my phone', status: 'new',
    filedAt: at(6), updatedAt: at(6), reporter: { id: 'linus@example.test', name: 'Linus' }, context: {},
    images: [], links: [], entries: [],
  },
  {
    id: 'r-3', text: 'Typo on the sign-in page', priority: 'low', status: 'closed',
    filedAt: at(400), updatedAt: at(390), reporter: { id: 'margaret@example.test', name: 'Margaret' }, context: { workspaceId: 'ws-notes' },
    images: [], links: [], assignee: { ...ADA, at: at(395), via: 'api' },
    entries: [{ id: 'e-6', at: at(390), author: ADA, visibility: 'public', via: 'api', text: 'Fixed, thanks!', status: 'closed' }],
  },
]

const listed = ({ entries: _entries, ...report }: Opened): AdminFeedbackReport => report

// `report` with an entry of the admin's added to its thread.
const entry = (report: Opened, fields: Partial<FeedbackReportEntry>): Opened => ({
  ...report, entries: [...report.entries, { id: `e-${report.entries.length + 1}`, at: new Date(), author: ADA, visibility: 'admins', via: 'api', text: '', ...fields }],
})

/** A deployment whose reports are the ones above, changed as the admin works them. */
export const reportsPreviewAdmin = (empty = false) => {
  let reports = empty ? [] : REPORTS.map((report) => ({ ...report }))
  const change = (id: string, made: (report: Opened) => Opened) => {
    reports = reports.map((report) => (report.id === id ? made(report) : report))
  }
  return previewAdmin({
    whoami: async () => ADA,
    getSettings: async () => PREVIEW_ADMIN_SETTINGS,
    listFeedbackReports: async (query = {}) => {
      await previewDelay()
      const matching = reports.filter((report) =>
        (!query.status || report.status === query.status) && (!query.priority || report.priority === query.priority)
        && (!query.unprioritized || report.priority === undefined)
        && (!query.reporter || report.reporter.id === query.reporter) && (!query.workspace || report.context.workspaceId === query.workspace)
        && (!query.assignee || report.assignee?.id === query.assignee) && (!query.unassigned || report.assignee === undefined))
      return { reports: matching.map(listed) }
    },
    getFeedbackReport: async (id) => {
      await previewDelay()
      const report = reports.find((candidate) => candidate.id === id)
      if (!report) throw createFeedbackReportError(FEEDBACK_REPORT_ERROR_CODES.notFound)
      return report
    },
    setFeedbackReportStatus: async (id, status) => {
      await previewDelay()
      change(id, (report) => entry({ ...report, status }, { status, visibility: 'public' }))
    },
    addFeedbackReportEntry: async (id, text, visibility) => {
      await previewDelay()
      change(id, (report) => entry(report, { text, visibility }))
      return {} as FeedbackReportEntry
    },
    claimFeedbackReport: async (id, options) => {
      await previewDelay()
      change(id, (report) => entry({ ...report, assignee: { ...ADA, at: new Date(), via: 'api' } }, { assignment: options?.takeOverFrom ? 'takenOver' : 'claimed' }))
    },
    releaseFeedbackReport: async (id) => {
      await previewDelay()
      change(id, ({ assignee: _, ...report }) => entry(report, { assignment: 'released' }))
    },
    setFeedbackReportPriority: async (id, priority) => {
      await previewDelay()
      change(id, ({ priority: _, ...report }) => (priority === null ? report : { ...report, priority }))
    },
    setFeedbackReportLinks: async (id, links) => {
      await previewDelay()
      change(id, (report) => ({ ...report, links }))
    },
    readFeedbackReportImage: () => Promise.reject(new Error('The preview has no images.')),
    setFeedbackReportRetentionDays: async () => previewDelay(),
  })
}

export const FEEDBACK_SHOWN = { report: () => {}, count: { count: 0, reads: 0, refresh: () => {} }, shown: true }

const STATES = { ready: 'Reports', empty: 'None filed', older: 'An older backend', loading: 'Loading' } as const
type State = keyof typeof STATES

/** The deployment's Reports part, over a fake deployment. */
export const AdminReportsPreview = () => {
  const [state, setState] = useState<State>('ready')
  const [report, setReport] = useState<string>()
  const admin = state === 'loading'
    ? previewAdmin({ getSettings: () => never() })
    : state === 'older'
      ? previewAdmin({ getSettings: async () => { const { feedbackReportRetentionDays: _, ...older } = PREVIEW_ADMIN_SETTINGS; return older as typeof PREVIEW_ADMIN_SETTINGS } })
      : reportsPreviewAdmin(state === 'empty')
  return (
    <Section title="AdminReportSettings (an admin’s Reports part: the feedback reports users filed, narrowed by status, priority and who holds them, or from a row by its reporter, workspace or holder; a report open with its whole thread, admins-only notes set apart, its status, the priority an admin gives it, its assignee, a note or a reply, its links, the grant given with it and where its reporter was; how long reports are kept; with none filed; a backend older than the feedback reports; and while it loads)">
      <div className="flex w-full flex-col gap-3">
        <div className="flex flex-wrap gap-1.5">
          {Object.entries(STATES).map(([key, label]) => (
            <Button key={key} variant={key === state ? 'primary' : 'secondary'} onClick={() => { setState(key as State); setReport(undefined) }}>{label}</Button>
          ))}
        </div>
        <div className="flex w-full max-w-3xl flex-col gap-12 rounded-3xl bg-kumo-base py-6 ring-1 ring-kumo-line">
          {/* Feedback reports shown, as a deployment that takes them has them (useFeedbackReportsShown()). */}
          <FeedbackReportsContext value={FEEDBACK_SHOWN}>
            {/* A deployment of its own for each state, as the part reads it once. */}
            <AdminCapabilityProvider key={state} admin={admin}>
              <AdminReportSettings reportId={report} onOpenReport={setReport} onShowWorkspaceAudit={() => {}} />
            </AdminCapabilityProvider>
          </FeedbackReportsContext>
        </div>
      </div>
    </Section>
  )
}
