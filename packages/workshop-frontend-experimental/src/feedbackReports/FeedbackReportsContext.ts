import { createContext, useContext } from 'react'
import type { ReportFeedbackContext } from './reportContext'

/**
 * Opens the app's one Report feedback dialog, filed from `context`. `onLeave` is called before it
 * goes to the Feedback page, for what opened it to put itself away then, such as a narrow screen's
 * sidebar, which stays while it is open so that focus can go back to the menu.
 */
export type ReportFeedback = (context: ReportFeedbackContext, onLeave?: () => void) => void

/**
 * How many of the user's feedback reports hold an admin's reply they have not seen, and the way to
 * have it read again. `reads` differs for every read that answered, whether or not the count did,
 * for what shows more than the count (Feedback) to read that again too.
 */
export type FeedbackReportCount = { count: number; reads: number; refresh: () => void }

type FeedbackReportsValue = { report: ReportFeedback; count: FeedbackReportCount; shown: boolean }

export const FeedbackReportsContext = createContext<FeedbackReportsValue>({
  report: () => {},
  count: { count: 0, reads: 0, refresh: () => {} },
  shown: false,
})

/** Opens the Report feedback dialog. Outside a `FeedbackReportsProvider` it does nothing. */
export const useReportFeedback = (): ReportFeedback => useContext(FeedbackReportsContext).report

/**
 * Whether the feedback report UI shows (Report feedback, Feedback and the admins' Reports): only while the
 * deployment takes reports (`ServerConfig.feedbackReports`, so not while the config loads) and the
 * user's `feedback-reports` flag is on, which it is by default. Outside a `FeedbackReportsProvider` it
 * does not.
 */
export const useFeedbackReportsShown = (): boolean => useContext(FeedbackReportsContext).shown

/** The count of reports with an unseen reply. Outside a `FeedbackReportsProvider` it is none. */
export const useFeedbackReportCount = (): FeedbackReportCount => useContext(FeedbackReportsContext).count
