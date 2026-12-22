import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { FEEDBACK_REPORT_STATUSES, type AdminContentRequest, type AdminSettingsView, type DeploymentUpdateStatus, type FeedbackReportStatus } from '@gadgets/workshop-shared/api'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { useAdmin } from './AdminContext'
import type { AdminNavState } from './adminSections'
import { probeRouterTag } from './updates/probeRouterTag'

/** How many reports of each status the count of those nobody holds is taken from: one page of each. */
const UNASSIGNED_PAGE = 50

// The statuses of a report that still waits for someone: every one but closed. The listing
// narrows to one status at a time, so the reports nobody holds are counted status by status.
// Counted across all of them at once, a page could hold closed reports alone and hide an open one behind it.
const OPEN_STATUSES = FEEDBACK_REPORT_STATUSES.filter((status) => status !== 'closed')

/**
 * What the admin area knows of the deployment before any part is opened: what waits for an
 * admin, and which parts the deployment has anything for. Each is absent until it is read, and
 * stays absent where it could not be, so that nothing is said of what is not known.
 */
export type AdminSummary = {
  /** The deployment's settings, as last read here. */
  settings?: AdminSettingsView
  /** The update status, or null for a deployment the deploy flow did not install. */
  update?: DeploymentUpdateStatus | null
  /**
   * The open feedback reports no admin has taken: how many, whether there are more than were
   * counted, when the oldest was filed, and the status they share where they share one, which
   * their list can then be narrowed to.
   */
  unassigned?: { count: number; more: boolean; oldest?: Date; status?: FeedbackReportStatus }
  /** The requests to read a workspace's content that wait for a decision. */
  pending?: AdminContentRequest[]
}

type Held = {
  summary: AdminSummary
  /** Reads it all again, after a change made here: a report taken, a request decided. */
  refresh: () => void
  /**
   * Takes what a part has just read or changed of the settings or the update status, so that
   * the rest of the admin area does not go on with what was read before it.
   */
  note: (part: Pick<AdminSummary, 'settings' | 'update'>) => void
}

// The same from render to render, as what reads the settings reads them again for another.
const ignore = () => {}

const AdminSummaryContext = createContext<Held>({ summary: {}, refresh: ignore, note: ignore })

/**
 * Reads the summary over the admin capability above it, once that is there, and again on
 * `refresh`. Each read is its own call, so that one the deployment refuses (an older backend, a
 * deployment that takes no reports) leaves the others standing.
 */
export const AdminSummaryProvider = ({ children }: { children: ReactNode }) => {
  const admin = useAdmin()
  const reportsShown = useFeedbackReportsShown()
  const [summary, setSummary] = useState<AdminSummary>({})
  const [reads, setReads] = useState(0)
  // How many times a part has told the summary each of what it tells it, for a read that was
  // asked before the latest telling, and answers after it, to be left out: it is the older.
  const told = useRef({ settings: 0, update: 0 })

  useEffect(() => {
    if (!admin) return
    let current = true
    const keep = (part: AdminSummary) => {
      if (current) setSummary((held) => ({ ...held, ...part }))
    }
    const asked = { ...told.current }
    admin.getSettings().then((settings) => {
      if (told.current.settings === asked.settings) keep({ settings })
    }, () => {})
    probeRouterTag().then(() => admin.getUpdateStatus()).then((update) => {
      if (told.current.update === asked.update) keep({ update })
    }, () => {})
    admin.listContentAccessRequests({ pending: true }).then((requests) => keep({ pending: requests.filter(({ state }) => state === 'pending') }), () => {})
    if (reportsShown) {
      Promise.all(OPEN_STATUSES.map((status) => admin.listFeedbackReports({ unassigned: true, status, limit: UNASSIGNED_PAGE }))).then((pages) => {
        const open = pages.flatMap(({ reports }) => reports)
        keep({
          unassigned: {
            count: open.length,
            more: pages.some(({ nextCursor }) => nextCursor !== undefined),
            oldest: open.reduce<Date | undefined>((oldest, { filedAt }) => (oldest && oldest <= filedAt ? oldest : filedAt), undefined),
            ...(open[0] && open.every(({ status }) => status === open[0]!.status) && { status: open[0].status }),
          },
        })
      }, () => {})
    }
    return () => {
      current = false
    }
  }, [admin, reads, reportsShown])

  const [refresh] = useState(() => () => setReads((count) => count + 1))
  const [note] = useState(() => (part: Pick<AdminSummary, 'settings' | 'update'>) => {
    if ('settings' in part) told.current.settings++
    if ('update' in part) told.current.update++
    setSummary((held) => ({ ...held, ...part }))
  })
  return <AdminSummaryContext value={{ summary, refresh, note }}>{children}</AdminSummaryContext>
}

/** A summary of its own for what is beneath, such as the gallery's, in place of what the server says. */
export const AdminSummaryPreview = ({ summary, children }: { summary: AdminSummary; children: ReactNode }) =>
  <AdminSummaryContext value={{ summary, refresh: ignore, note: ignore }}>{children}</AdminSummaryContext>

/** The admin area's summary and the way to read it again. Empty outside the admin area. */
export const useAdminSummary = (): Held => useContext(AdminSummaryContext)

/** What the ways to the parts say of them, from the summary (`adminNavGroups`). */
export const adminNavState = ({ settings, update, unassigned, pending }: AdminSummary, reports: boolean): AdminNavState => ({
  reports,
  gatewayModels: settings && settings.gatewayModels !== undefined,
  updates: update === undefined ? undefined : update !== null,
  unassignedReports: reports ? unassigned?.count : undefined,
  pendingRequests: pending?.length,
  updateAvailable: update?.updateAvailable,
})
