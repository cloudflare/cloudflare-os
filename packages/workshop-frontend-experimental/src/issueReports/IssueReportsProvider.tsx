import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import { IssuesPanel, type IssuesPanelIssues } from '@/blocks/IssuesPanel'
import { ReportIssueDialog, type ReportIssueDialogProps } from '@/blocks/ReportIssueDialog'
import { Dialog } from '@gadgets/ui'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useUiFeatureFlag } from '@/rpc/FeatureFlagsContext'
import { useServerConfig } from '@/rpc/serverConfig'
import { fileIssueReport } from './fileIssueReport'
import { IssueReportsContext, type IssueReportCount } from './IssueReportsContext'
import { openIssuesAbout } from './openIssuesAbout'
import { aboutText, reportAppVersion, reportOffers, type ReportIssueContext } from './reportContext'

// How often the count is read while the page is in sight: the server does not push it.
const COUNT_EVERY_MS = 60_000

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The Issues panel, numbered so that an answer read for one is never shown in another. */
type Panel = {
  context: ReportIssueContext
  request: number
  open: boolean
  /** What `openIssues` was given to call before the panel goes to the Issues page. */
  onLeave?: () => void
  /** Counts the presses of Try again, each of which reads the list again. */
  attempt: number
  /** Absent outside a workspace, where nothing is read. A failure's Try again is made as the
   * panel is drawn. */
  issues?: Exclude<IssuesPanelIssues, { state: 'failed' }> | { state: 'failed'; problem: string }
  /** Set by Report, which goes on to the Report issue dialog as the panel's next page. */
  reporting?: boolean
}

/**
 * Holds the app's one Report issue dialog, above every menu and page: a menu's content goes as the
 * menu closes, so what offers Report issue only asks for it (`useReportIssue`). Each request
 * starts from an empty draft. The report is filed over the connection open when it is sent.
 *
 * It holds the Issues panel the same way (`useOpenIssues`), which the user's own menu opens where
 * it is. Opened in a workspace, it reads the newest page of the user's reports over each
 * connection it is open on (none while one is being replaced) and lists those about the workspace
 * that are not closed (`openIssuesAbout`); outside one it reads nothing.
 * Its Report goes on to the dialog, filed from the same place, as the panel's next page: one
 * surface that glides from the one to the other and gives focus back once, as it closes.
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
  const [panel, setPanel] = useState<Panel>()
  const panels = useRef(0)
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

  // The open panel's list, read over the connection open now: nothing while it reconnects, when
  // the panel says it is loading, and once more over the new connection, so that a read the lost
  // one failed is tried again there.
  // A panel issue reports were hidden under is gone for good: it opens again only from the menu,
  // where it is then.
  if (!issuesShown && panel) setPanel(undefined)
  const readRequest = issuesShown && panel?.open && !reconnecting ? panel.request : undefined
  const readAttempt = panel?.attempt
  const readWorkspace = panel?.context.workspace?.id
  useEffect(() => {
    if (readRequest === undefined || readWorkspace === undefined) return
    let current = true
    const show = (issues: Panel['issues']) => {
      if (current) setPanel((last) => (last?.request === readRequest ? { ...last, issues } : last))
    }
    api.listIssueReports().then(
      (page) => show({ state: 'listed', reports: openIssuesAbout(page.reports, readWorkspace) }),
      (error: unknown) => show({ state: 'failed', problem: `Couldn’t load your issue reports: ${messageOf(error)}` }),
    )
    return () => { current = false }
  }, [api, readRequest, readAttempt, readWorkspace])

  const openIssues = (context: ReportIssueContext, onLeave?: () => void) => {
    if (!issuesShown) return
    const request = ++panels.current
    setPanel({ context, request, open: true, onLeave, attempt: 0, ...(context.workspace && { issues: { state: 'loading' } }) })
  }

  const closePanel = () => setPanel((current) => current && { ...current, open: false })

  // The dialog filing a report from `context`, where `onOpenChange` puts it away and `onLeave` is
  // called before it goes to the Issues page.
  const reportDialog = (context: ReportIssueContext, request: number, open: boolean, onOpenChange: (open: boolean) => void, onLeave?: () => void) => {
    const props: ReportIssueDialogProps = {
      open,
      onOpenChange,
      offers: reportOffers(context, config?.adminContentGrants === true),
      about: aboutText(context),
      onSubmit: async (draft) => {
        if (connection?.blocked()) return undefined
        const { failures } = await fileIssueReport(api, context, draft, reportAppVersion(config?.backendVersion))
        count.refresh()
        return { failures }
      },
      // On Issues itself the dialog has nowhere to send the reporter.
      onOpenMyIssues: onIssues ? undefined : () => {
        onLeave?.()
        // From the panel, Issues' list takes focus, as it does from the panel's own See all.
        void navigate({ to: '/issues', ...(onLeave && { state: { fromIssuesPanel: true } }) })
      },
      myIssuesHref: router.buildLocation({ to: '/issues' }).href,
    }
    return <ReportIssueDialog key={`report-${request}`} {...props} />
  }

  return (
    <IssueReportsContext value={{ report, openIssues, count: shownCount, shown: issuesShown }}>
      {children}
      {issuesShown && panel && (
        <Dialog
          key={`issues-panel-${panel.request}`}
          open={panel.open}
          onOpenChange={(open) => { if (!open) closePanel() }}
          onOpenChangeComplete={(open) => {
            if (!open) setPanel((current) => (current?.request === panel.request ? undefined : current))
          }}
          page={panel.reporting ? { key: 'report', depth: 1 } : { key: 'issues', depth: 0 }}
        >
          {panel.reporting ? reportDialog(panel.context, panel.request, panel.open, (open) => { if (!open) closePanel() }, panel.onLeave) : (
            <IssuesPanel
              open={panel.open}
              onOpenChange={(open) => { if (!open) closePanel() }}
              about={panel.context.workspace && (panel.context.workspace.title || 'this workspace')}
              onReport={() => setPanel((current) => current && { ...current, reporting: true })}
              issues={panel.issues?.state === 'failed' ? {
                ...panel.issues,
                onRetry: () => setPanel((current) => current && { ...current, attempt: current.attempt + 1, issues: { state: 'loading' } }),
              } : panel.issues}
              issueHref={(id) => router.buildLocation({ to: '/issues', search: { report: id } }).href}
              onOpenIssue={(id) => {
                closePanel()
                panel.onLeave?.()
                void navigate({ to: '/issues', search: { report: id }, state: { fromIssuesPanel: true } })
              }}
              allHref={router.buildLocation({ to: '/issues' }).href}
              onOpenAll={() => {
                closePanel()
                panel.onLeave?.()
                void navigate({ to: '/issues', state: { fromIssuesPanel: true } })
              }}
            />
          )}
        </Dialog>
      )}
      {shown && reportDialog(shown.context, shown.request, shown.open, (open) => setShown((current) => current && { ...current, open }))}
    </IssueReportsContext>
  )
}
