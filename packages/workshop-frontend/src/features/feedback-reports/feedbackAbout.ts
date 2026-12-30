import type { OwnFeedbackReport } from '@gadgets/workshop-shared/api'

/**
 * The reports in `reports` filed about the workspace `workspaceId`, closed ones included, in the
 * order given: what the Report feedback dialog shows of a workspace, so that a report already
 * filed about it is seen before another is.
 */
export const feedbackAbout = (reports: OwnFeedbackReport[], workspaceId: string): OwnFeedbackReport[] =>
  reports.filter((report) => report.context.workspaceId === workspaceId)
