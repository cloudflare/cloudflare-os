import { createContext, useContext, useEffect, useState, type ReactNode } from 'react'
import type { AdminContentRequest, AdminSettingsView, DeploymentUpdateStatus } from '@gadgets/workshop-shared/api'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'
import { useAdmin } from './AdminContext'
import type { AdminNavState } from './adminSections'
import { probeRouterTag } from './updates/probeRouterTag'

/** How many reports the count of those nobody holds is taken from: one page of the listing. */
const UNASSIGNED_PAGE = 50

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
  /** The open feedback reports no admin has taken: how many, whether there are more than were counted, and when the oldest was filed. */
  unassigned?: { count: number; more: boolean; oldest?: Date }
  /** The requests to read a workspace's content that wait for a decision. */
  pending?: AdminContentRequest[]
}

type Held = {
  summary: AdminSummary
  /** Reads it all again, after a change made here: a report taken, a request decided, a check for updates. */
  refresh: () => void
}

const AdminSummaryContext = createContext<Held>({ summary: {}, refresh: () => {} })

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

  useEffect(() => {
    if (!admin) return
    let current = true
    const keep = (part: AdminSummary) => {
      if (current) setSummary((held) => ({ ...held, ...part }))
    }
    admin.getSettings().then((settings) => keep({ settings }), () => {})
    probeRouterTag().then(() => admin.getUpdateStatus()).then((update) => keep({ update }), () => {})
    admin.listContentAccessRequests({ pending: true }).then((requests) => keep({ pending: requests.filter(({ state }) => state === 'pending') }), () => {})
    if (reportsShown) {
      admin.listFeedbackReports({ unassigned: true, limit: UNASSIGNED_PAGE }).then(({ reports, nextCursor }) => {
        // Newest first, so the last still open is the one that has waited longest.
        const open = reports.filter(({ status }) => status !== 'closed')
        keep({ unassigned: { count: open.length, more: nextCursor !== undefined, oldest: open.at(-1)?.filedAt } })
      }, () => {})
    }
    return () => {
      current = false
    }
  }, [admin, reads, reportsShown])

  const [refresh] = useState(() => () => setReads((count) => count + 1))
  return <AdminSummaryContext value={{ summary, refresh }}>{children}</AdminSummaryContext>
}

/** A summary of its own for what is beneath, such as the gallery's, in place of what the server says. */
export const AdminSummaryPreview = ({ summary, children }: { summary: AdminSummary; children: ReactNode }) =>
  <AdminSummaryContext value={{ summary, refresh: () => {} }}>{children}</AdminSummaryContext>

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
