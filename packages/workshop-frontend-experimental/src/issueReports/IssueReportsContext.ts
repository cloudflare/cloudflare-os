import { createContext, useContext } from 'react'
import type { ReportIssueContext } from './reportContext'

/** Opens the app's one Report issue dialog, filed from `context`. */
export type ReportIssue = (context: ReportIssueContext) => void

export const ReportIssueContextValue = createContext<ReportIssue>(() => {})

/** Opens the Report issue dialog. Outside an `IssueReportsProvider` it does nothing. */
export const useReportIssue = (): ReportIssue => useContext(ReportIssueContextValue)
