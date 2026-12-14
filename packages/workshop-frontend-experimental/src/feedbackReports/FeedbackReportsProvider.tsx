import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import type { OwnFeedbackReport } from '@gadgets/workshop-shared/api'
import { ReportFeedbackDialog } from '@/blocks/ReportFeedbackDialog'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useUiFeatureFlag } from '@/rpc/FeatureFlagsContext'
import { useServerConfig } from '@/rpc/serverConfig'
import { fileFeedbackReport } from './fileFeedbackReport'
import { FeedbackReportsContext, type FeedbackReportCount } from './FeedbackReportsContext'
import { feedbackAbout } from './feedbackAbout'
import { aboutText, reportAppVersion, reportOffers, type ReportFeedbackContext } from './reportContext'

// How often the count is read while the page is in sight: the server does not push it.
const COUNT_EVERY_MS = 60_000

/** The dialog that is open, numbered so that an answer read for one is never shown in another. */
type Shown = {
  context: ReportFeedbackContext
  request: number
  open: boolean
  /** What `report` was given to call before the dialog goes to the Feedback page. */
  onLeave?: () => void
  /**
   * The user's reports about the context's workspace, as far as they are read. Absent outside a
   * workspace, where nothing is read. A read that failed keeps the connection it failed over.
   */
  recent?: { state: 'loading' } | { state: 'listed'; reports: OwnFeedbackReport[] } | { state: 'failed'; api: object }
}

/**
 * Holds the app's one Report feedback dialog, above every menu and page: a menu's content goes as the
 * menu closes, so what offers Report feedback only asks for it (`useReportFeedback`), the user's
 * own menu included. Each request starts from an empty draft. The report is filed over the
 * connection open when it is sent.
 *
 * Opened in a workspace, it reads the newest page of the user's reports once, over the connection
 * open then (none while one is being replaced, and again over a new one only where the read
 * failed), and gives the dialog those about the workspace (`feedbackAbout`) as its pills; outside
 * one it reads nothing. The read holds up nothing: a report is filed whether or not it answers.
 *
 * It also reads how many of the user's reports hold a reply they have not seen
 * (`useFeedbackReportCount`): on each connection, every minute while the page is in sight, when the
 * window is come back to, and when asked, as after filing a report or opening one. Only the latest
 * read's answer is shown, and a failed read leaves the last count.
 *
 * Whether any of it shows is its `useFeedbackReportsShown`: while it does not, the count is none and
 * never read.
 */
export const FeedbackReportsProvider = ({ children }: { children: ReactNode }) => {
  const { api, reconnecting } = useApi()
  const config = useServerConfig()
  const feedbackFlag = useUiFeatureFlag('feedback-reports')
  const feedbackShown = config?.feedbackReports === true && feedbackFlag.enabled
  const connection = useConnectionNotice()
  const navigate = useNavigate()
  const onFeedback = useRouterState({ select: (s) => s.location.pathname === '/feedback' })
  const router = useRouter()
  // `request` numbers the requests, so that each starts from an empty draft.
  const [shown, setShown] = useState<Shown>()
  const [counted, setCounted] = useState<{ api: object; count: number; reads: number }>()
  const reads = useRef(0)
  const [refresh] = useState(() => ({ current: () => {} }))

  useEffect(() => {
    if (reconnecting || !feedbackShown) return
    let current = true
    const read = () => {
      const mine = ++reads.current
      api.getUnseenFeedbackReportCount().then((count) => {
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
  }, [api, reconnecting, refresh, feedbackShown])

  const [count] = useState(() => ({ refresh: () => refresh.current() }))
  const shownCount: FeedbackReportCount = {
    count: feedbackShown && counted?.api === api ? counted.count : 0, reads: counted?.reads ?? 0, refresh: count.refresh,
  }

  const report = (context: ReportFeedbackContext, onLeave?: () => void) =>
    setShown((current) => ({ context, request: (current?.request ?? 0) + 1, open: true, onLeave, ...(context.workspace && { recent: { state: 'loading' } }) }))

  // The open dialog's pills, read over the connection open now: nothing while it reconnects, when
  // their row holds its place, and once more over a new connection where the lost one failed it.
  const recent = shown?.recent
  const unread = recent !== undefined && (recent.state === 'loading' || (recent.state === 'failed' && recent.api !== api))
  const readRequest = feedbackShown && shown?.open && !reconnecting && unread ? shown.request : undefined
  const readWorkspace = shown?.context.workspace?.id
  useEffect(() => {
    if (readRequest === undefined || readWorkspace === undefined) return
    let current = true
    const show = (read: Shown['recent']) => {
      if (current) setShown((last) => (last?.request === readRequest ? { ...last, recent: read } : last))
    }
    api.listFeedbackReports().then(
      (page) => show({ state: 'listed', reports: feedbackAbout(page.reports, readWorkspace) }),
      () => show({ state: 'failed', api }),
    )
    return () => { current = false }
  }, [api, readRequest, readWorkspace])

  const access = reportOffers(shown?.context ?? {}, config?.adminContentGrants === true)
  // Before the dialog goes to the Feedback page, what opened it puts itself away.
  const openFeedback = (reportId?: string) => {
    shown?.onLeave?.()
    void navigate({ to: '/feedback', search: reportId === undefined ? {} : { report: reportId } })
  }

  return (
    <FeedbackReportsContext value={{ report, count: shownCount, shown: feedbackShown }}>
      {children}
      {shown && (
        <ReportFeedbackDialog
          key={`report-${shown.request}`}
          open={shown.open}
          onOpenChange={(open) => setShown((current) => current && { ...current, open })}
          access={access}
          about={aboutText(shown.context)}
          onSubmit={async (draft) => {
            if (connection?.blocked()) return undefined
            const { failures } = await fileFeedbackReport(api, shown.context, draft, access, reportAppVersion(config?.backendVersion))
            count.refresh()
            return { failures }
          }}
          // On Feedback itself the dialog has nowhere to send the reporter.
          onOpenFeedback={onFeedback ? undefined : () => openFeedback()}
          feedbackHref={router.buildLocation({ to: '/feedback' }).href}
          unseen={shownCount.count}
          recent={recent?.state === 'listed' ? {
            ...recent,
            hrefOf: (id) => router.buildLocation({ to: '/feedback', search: { report: id } }).href,
            onOpen: openFeedback,
          } : recent && { state: recent.state }}
        />
      )}
    </FeedbackReportsContext>
  )
}
