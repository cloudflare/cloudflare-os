import {
  type AdminIssueReport,
  type IssueReportPriority,
  type IssueReportStatus,
} from '@gadgets/workshop-shared/api'

/**
 * What the list of issue reports is narrowed to, each passed to AdminApi.listIssueReports() as it
 * is, and kept for the visit to the part, as the settings' address names only the part. Ported
 * from main's Reports tab, which kept them in its address. `assignee` or `unassigned` is set,
 * never both: together they match no report.
 */
export type ReportFilter = {
  /** Only reports with this status. */
  status?: IssueReportStatus
  /** Only reports of this priority. */
  priority?: IssueReportPriority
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
export const isFiltered = ({ status, priority, reporter, workspace, assignee, unassigned }: ReportFilter) =>
  [status, priority, reporter, workspace, assignee, unassigned].some((value) => value !== undefined)

/**
 * Whether `report` is among the reports `filter` keeps, by what a write to a report changes: its
 * status and who holds it. Its priority, its reporter and its workspace stay as they were filed,
 * so a report that was listed under those filters is listed under them still.
 */
export const matchesChangingFilters = (
  report: Pick<AdminIssueReport, 'status' | 'assignee'>, { status, assignee, unassigned }: ReportFilter,
) =>
  (status === undefined || report.status === status)
  && (assignee === undefined || report.assignee?.id === assignee)
  && (unassigned !== true || report.assignee === undefined)
