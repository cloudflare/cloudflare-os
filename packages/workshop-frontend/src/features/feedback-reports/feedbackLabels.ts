import type { FeedbackReportPriority, FeedbackReportStatus } from '@gadgets/workshop-shared/api'

/** What each priority of a feedback report is called. */
export const FEEDBACK_PRIORITY_NAMES: Record<FeedbackReportPriority, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
}

/** Stands for a report no admin gave a priority, where an admin chooses among priorities. */
export const NO_PRIORITY = 'none'

/** What each choice of a feedback report's priority is called, having none included. */
export const PRIORITY_CHOICE_NAMES: Record<FeedbackReportPriority | typeof NO_PRIORITY, string> = {
  [NO_PRIORITY]: 'No priority',
  ...FEEDBACK_PRIORITY_NAMES,
}

/**
 * What each status of a feedback report is called, as its reporter reads it. The server never
 * sends a reporter "fixSuggested" or "fixInProgress": both read as "withAdmin", and are named
 * as it is.
 */
export const FEEDBACK_STATUS_NAMES: Record<FeedbackReportStatus, string> = {
  new: 'New',
  investigating: 'Investigating',
  answered: 'Answered',
  waitingOnReporter: 'Waiting on you',
  withAdmin: 'With the admins',
  fixSuggested: 'With the admins',
  fixInProgress: 'With the admins',
  fixProposed: 'Fix in review',
  closed: 'Closed',
}

/** What each status of a feedback report is called, as the admins read it. */
export const ADMIN_FEEDBACK_STATUS_NAMES: Record<FeedbackReportStatus, string> = {
  ...FEEDBACK_STATUS_NAMES,
  waitingOnReporter: 'Waiting on the reporter',
  fixSuggested: 'Fix suggested',
  fixInProgress: 'Fix in progress',
  fixProposed: 'Fix proposed',
}
