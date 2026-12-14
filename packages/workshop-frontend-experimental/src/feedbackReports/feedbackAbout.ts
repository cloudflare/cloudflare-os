import type { OwnFeedbackReport } from '@gadgets/workshop-shared/api'

/**
 * The reports in `reports` filed about the workspace `workspaceId`, closed ones included, in the
 * order given, which is the server's: newest first. What the Report feedback dialog shows as
 * pills, so that a report already filed about a workspace is seen before another is.
 */
export const feedbackAbout = (reports: OwnFeedbackReport[], workspaceId: string): OwnFeedbackReport[] =>
  reports.filter((report) => report.context.workspaceId === workspaceId)
