import type { OwnIssueReport } from '@gadgets/workshop-shared/api'

/**
 * The reports in `reports` filed about the workspace `workspaceId` that are not closed, in the
 * order given: what the Issues panel (`IssuesPanel`) lists, so that a report already filed about
 * a workspace is seen before another is.
 */
export const openIssuesAbout = (reports: OwnIssueReport[], workspaceId: string): OwnIssueReport[] =>
  reports.filter((report) => report.context.workspaceId === workspaceId && report.status !== 'closed')
