import { createContext, useContext } from 'react'
import type { ReportIssueContext } from './reportContext'

/** Opens the app's one Report issue dialog, filed from `context`. */
export type ReportIssue = (context: ReportIssueContext) => void

/**
 * Opens the Issues panel where `context` is: Report issue from there, and the user's open reports
 * about its workspace. `onLeave` is called before it goes to the Issues page, for what opened it to
 * put itself away then, such as a narrow screen's sidebar, which stays while it is open so that
 * focus can go back to the menu.
 */
export type OpenIssues = (context: ReportIssueContext, onLeave?: () => void) => void

/**
 * How many of the user's issue reports hold an admin's reply they have not seen, and the way to
 * have it read again. `reads` differs for every read that answered, whether or not the count did,
 * for what shows more than the count (Issues) to read that again too.
 */
export type IssueReportCount = { count: number; reads: number; refresh: () => void }

type IssueReportsValue = { report: ReportIssue; openIssues: OpenIssues; count: IssueReportCount; shown: boolean }

export const IssueReportsContext = createContext<IssueReportsValue>({
  report: () => {},
  openIssues: () => {},
  count: { count: 0, reads: 0, refresh: () => {} },
  shown: false,
})

/** Opens the Report issue dialog. Outside an `IssueReportsProvider` it does nothing. */
export const useReportIssue = (): ReportIssue => useContext(IssueReportsContext).report

/** Opens the Issues panel. Outside an `IssueReportsProvider` it does nothing. */
export const useOpenIssues = (): OpenIssues => useContext(IssueReportsContext).openIssues

/**
 * Whether the issue report UI shows (Report issue, Issues and the admins' Reports): only while the
 * deployment takes reports (`ServerConfig.issueReports`, so not while the config loads) and the
 * user's `issue-reports` flag is on, which it is by default. Outside an `IssueReportsProvider` it
 * does not.
 */
export const useIssueReportsShown = (): boolean => useContext(IssueReportsContext).shown

/** The count of reports with an unseen reply. Outside an `IssueReportsProvider` it is none. */
export const useIssueReportCount = (): IssueReportCount => useContext(IssueReportsContext).count
