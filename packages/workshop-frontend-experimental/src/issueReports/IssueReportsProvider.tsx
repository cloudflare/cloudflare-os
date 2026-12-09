import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import { ReportIssueDialog } from '@/blocks/ReportIssueDialog'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useUiFeatureFlag } from '@/rpc/FeatureFlagsContext'
import { useServerConfig } from '@/rpc/serverConfig'
import { fileIssueReport } from './fileIssueReport'
import { IssueReportsContext, type IssueReportCount } from './IssueReportsContext'
import { aboutText, reportAppVersion, reportOffers, type ReportIssueContext } from './reportContext'

// How often the count is read while the page is in sight: the server does not push it.
const COUNT_EVERY_MS = 60_000

/**
 * Holds the app's one Report issue dialog, above every menu and page: a menu's content goes as the
 * menu closes, so what offers Report issue only asks for it (`useReportIssue`). Each request
 * starts from an empty draft. The report is filed over the connection open when it is sent.
 *
 * It also reads how many of the user's reports hold a reply they have not seen
 * (`useIssueReportCount`): on each connection, every minute while the page is in sight, when the
 * window is come back to, and when asked, as after filing a report or opening one. Only the latest
 * read's answer is shown, and a failed read leaves the last count.
 *
 * Whether any of it shows is its `useIssueReportsShown`: while it does not, the count is none and
 * never read.
 */
export const IssueReportsProvider = ({ children }: { children: ReactNode }) => {
  const { api, reconnecting } = useApi()
  const config = useServerConfig()
  const issueFlag = useUiFeatureFlag('issue-reports')
  const issuesShown = config?.issueReports === true && issueFlag.enabled
  const connection = useConnectionNotice()
  const navigate = useNavigate()
  const onIssues = useRouterState({ select: (s) => s.location.pathname === '/issues' })
  const router = useRouter()
  // `request` numbers the requests, so that each starts from an empty draft.
  const [shown, setShown] = useState<{ context: ReportIssueContext; request: number; open: boolean }>()
  const [counted, setCounted] = useState<{ api: object; count: number; reads: number }>()
  const reads = useRef(0)
  const [refresh] = useState(() => ({ current: () => {} }))

  useEffect(() => {
    if (reconnecting || !issuesShown) return
    let current = true
    const read = () => {
      const mine = ++reads.current
      api.getUnseenIssueReportCount().then((count) => {
        if (current && mine === reads.current) setCounted((last) => ({ api, count, reads: (last?.reads ?? 0) + 1 }))
      }, () => {})
    }
    refresh.current = read
    read()
    const timer = setInterval(() => { if (document.visibilityState === 'visible') read() }, COUNT_EVERY_MS)
    window.addEventListener('focus', read)
    return () => {
      current = false
      clearInterval(timer)
      window.removeEventListener('focus', read)
    }
  }, [api, reconnecting, refresh, issuesShown])

  const [count] = useState(() => ({ refresh: () => refresh.current() }))
  const shownCount: IssueReportCount = {
    count: issuesShown && counted?.api === api ? counted.count : 0, reads: counted?.reads ?? 0, refresh: count.refresh,
  }

  const report = (context: ReportIssueContext) =>
    setShown((current) => ({ context, request: (current?.request ?? 0) + 1, open: true }))

  return (
    <IssueReportsContext value={{ report, count: shownCount, shown: issuesShown }}>
      {children}
      {shown && (
        <ReportIssueDialog
          key={shown.request}
          open={shown.open}
          onOpenChange={(open) => setShown((current) => current && { ...current, open })}
          offers={reportOffers(shown.context, config?.adminContentGrants === true)}
          about={aboutText(shown.context)}
          onSubmit={async (draft) => {
            if (connection?.blocked()) return undefined
            const { failures } = await fileIssueReport(api, shown.context, draft, reportAppVersion(config?.backendVersion))
            count.refresh()
            return { failures }
          }}
          // On Issues itself the dialog has nowhere to send the reporter.
          onOpenMyIssues={onIssues ? undefined : () => void navigate({ to: '/issues' })}
          myIssuesHref={router.buildLocation({ to: '/issues' }).href}
        />
      )}
    </IssueReportsContext>
  )
}
