import { createContext, useContext } from 'react'
import type { ReportFeedbackContext } from './reportContext'

/** Opens the app's one Report feedback dialog, filed from `context`. */
export type ReportFeedback = (context: ReportFeedbackContext) => void

export const ReportFeedbackContextValue = createContext<ReportFeedback>(() => {})

/** Opens the Report feedback dialog. Outside a `FeedbackReportsProvider` it does nothing. */
export const useReportFeedback = (): ReportFeedback => useContext(ReportFeedbackContextValue)
