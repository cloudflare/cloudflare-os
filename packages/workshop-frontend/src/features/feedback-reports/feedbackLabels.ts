import {
  feedbackReportStatusForReporter,
  type FeedbackReportAssignment,
  type FeedbackReportEntry,
  type FeedbackReportPriority,
  type FeedbackReportStatus,
} from '@gadgets/workshop-shared/api'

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

/** The badge each status of a feedback report is shown in, as its reporter reads it: "Waiting on
 * you" is the one that asks its reader to do something. */
export const FEEDBACK_STATUS_VARIANTS: Record<FeedbackReportStatus, 'outline' | 'warning' | 'neutral'> = {
  new: 'outline',
  investigating: 'outline',
  answered: 'outline',
  waitingOnReporter: 'warning',
  withAdmin: 'outline',
  fixSuggested: 'outline',
  fixInProgress: 'outline',
  fixProposed: 'outline',
  closed: 'neutral',
}

/** What each status of a feedback report is called, as the admins read it. */
export const ADMIN_FEEDBACK_STATUS_NAMES: Record<FeedbackReportStatus, string> = {
  ...FEEDBACK_STATUS_NAMES,
  waitingOnReporter: 'Waiting on the reporter',
  fixSuggested: 'Fix suggested',
  fixInProgress: 'Fix in progress',
  fixProposed: 'Fix proposed',
}

/**
 * What the reporter reads where the admins read `status`, when the two differ, as the admins'
 * status control says it beside the status: another status ("fixSuggested" and
 * "fixInProgress" read as "With the admins"), or another name for the same one ("fixProposed"
 * reads as "Fix in review", "waitingOnReporter" as "Waiting on you"). Undefined where both
 * read the same words.
 */
export const reporterReads = (status: FeedbackReportStatus): string | undefined => {
  const name = FEEDBACK_STATUS_NAMES[feedbackReportStatusForReporter(status)]
  return name === ADMIN_FEEDBACK_STATUS_NAMES[status] ? undefined : name
}

/** Who made a bare change of assignee, and what it was, as one line of an admins' thread. */
export const ASSIGNMENT_LINES: Record<FeedbackReportAssignment, string> = {
  claimed: 'took this report',
  takenOver: 'took this report over',
  released: 'released this report',
}

/** A report is listed by the first line of what its reporter wrote. */
export const firstLine = (text: string) => text.trim().split('\n', 1)[0]

/** How a thread names an entry's author: "Agent, for" the admin it was written for when it came
 * through the admin connection (`via` "gatekeeper"), else by name. */
export const entryAuthorLabel = (entry: Pick<FeedbackReportEntry, 'author' | 'via'>): string =>
  entry.via === 'gatekeeper' ? `Agent, for ${entry.author.name}` : entry.author.name
