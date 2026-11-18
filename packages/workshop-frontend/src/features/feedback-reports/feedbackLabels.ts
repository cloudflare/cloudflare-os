import type { FeedbackReportPriority, FeedbackReportStatus } from '@gadgets/workshop-shared/api'

/** What each priority of a feedback report is called. */
export const FEEDBACK_PRIORITY_NAMES: Record<FeedbackReportPriority, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
}

/** What each status of a feedback report is called, as its reporter reads it. */
export const FEEDBACK_STATUS_NAMES: Record<FeedbackReportStatus, string> = {
  new: 'New',
  investigating: 'Investigating',
  answered: 'Answered',
  waitingOnReporter: 'Waiting on you',
  withAdmin: 'With the admins',
  closed: 'Closed',
}

/** What each status of a feedback report is called, as the admins read it. */
export const ADMIN_FEEDBACK_STATUS_NAMES: Record<FeedbackReportStatus, string> = {
  ...FEEDBACK_STATUS_NAMES,
  waitingOnReporter: 'Waiting on the reporter',
}
