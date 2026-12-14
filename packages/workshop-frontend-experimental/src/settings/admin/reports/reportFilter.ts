import {
  type AdminFeedbackReport,
  type FeedbackReportPriority,
  type FeedbackReportStatus,
} from '@gadgets/workshop-shared/api'

/**
 * What the list of feedback reports is narrowed to, each passed to AdminApi.listFeedbackReports() as it
 * is, and kept for the visit to the part, as the settings' address names only the part. Ported
 * from main's Reports tab, which kept them in its address. `assignee` or `unassigned` is set,
 * never both, and `priority` or `unprioritized` likewise: together they match no report.
 */
export type ReportFilter = {
  /** Only reports with this status. */
  status?: FeedbackReportStatus
  /** Only reports of this priority. */
  priority?: FeedbackReportPriority
  /** Only reports no admin gave a priority. */
  unprioritized?: true
  /** Only this user's reports, by the id a report shows for its reporter. */
  reporter?: string
  /** Only reports naming this workspace, by id. */
  workspace?: string
  /** Only reports this admin holds, by the id a report shows for its assignee. */
  assignee?: string
  /** Only reports nobody holds. */
  unassigned?: true
}

/** Whether any filter is set. */
export const isFiltered = ({ status, priority, unprioritized, reporter, workspace, assignee, unassigned }: ReportFilter) =>
  [status, priority, unprioritized, reporter, workspace, assignee, unassigned].some((value) => value !== undefined)

/**
 * Whether `report` is among the reports `filter` keeps, by what a write to a report changes: its
 * status, its priority and who holds it. Its reporter and its workspace stay as they were filed,
 * so a report that was listed under those filters is listed under them still.
 */
export const matchesChangingFilters = (
  report: Pick<AdminFeedbackReport, 'status' | 'priority' | 'assignee'>, { status, priority, unprioritized, assignee, unassigned }: ReportFilter,
) =>
  (status === undefined || report.status === status)
  && (priority === undefined || report.priority === priority)
  && (unprioritized !== true || report.priority === undefined)
  && (assignee === undefined || report.assignee?.id === assignee)
  && (unassigned !== true || report.assignee === undefined)

/**
 * The report an address has open in the Reports part (`?report=`), as its search keeps it: an id,
 * which a router may have read as a number. Nothing for anything else.
 */
export const openReportOf = (search: Record<string, unknown>): { report?: string } => {
  const { report } = search
  if (typeof report === 'number') return { report: String(report) }
  return typeof report === 'string' && report !== '' ? { report } : {}
}
