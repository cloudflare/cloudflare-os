import { createContext, useContext } from 'react'
import type { ReportFeedbackContext } from './reportContext'

/** Opens the app's one Report feedback dialog, filed from `context`. */
export type ReportFeedback = (context: ReportFeedbackContext) => void

/**
 * How many of the user's feedback reports hold an admin's reply they have not seen, and the way to
 * have it read again. `reads` differs for every read that answered, whether or not the count did,
 * for what shows more than the count (Feedback) to read that again too.
 */
export type FeedbackReportCount = { count: number; reads: number; refresh: () => void }

type FeedbackReportsValue = { report: ReportFeedback; count: FeedbackReportCount }

export const FeedbackReportsContext = createContext<FeedbackReportsValue>({
  report: () => {},
  count: { count: 0, reads: 0, refresh: () => {} },
})

/** Opens the Report feedback dialog. Outside a `FeedbackReportsProvider` it does nothing. */
export const useReportFeedback = (): ReportFeedback => useContext(FeedbackReportsContext).report

/** The count of reports with an unseen reply. Outside a `FeedbackReportsProvider` it is none. */
export const useFeedbackReportCount = (): FeedbackReportCount => useContext(FeedbackReportsContext).count
