import { useEffect, useRef, useState } from 'react'
import { Link } from '@tanstack/react-router'
import { Badge, Button, Empty, Loader } from '@cloudflare/kumo'
import { ArrowLeft, Lifebuoy, Plus } from '@phosphor-icons/react'
import type { FeedbackReportStatus, OwnFeedbackReport } from '@gadgets/workshop-shared/api'
import { useAuthenticatedApi } from '../../AuthContext'
import { GrantControls } from './GrantControls'
import { FeedbackReplyBox } from './FeedbackReplyBox'
import { FeedbackThread } from './FeedbackThread'
import { FEEDBACK_PRIORITY_NAMES, FEEDBACK_STATUS_NAMES } from './feedbackLabels'
import { useReportFeedback, type ReportFeedbackContext } from './ReportFeedbackHost'
import { useMyFeedback } from './useMyFeedback'

// "Waiting on you" is the one status that asks its reader to do something.
const STATUS_VARIANTS: Record<FeedbackReportStatus, 'outline' | 'warning' | 'neutral'> = {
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

const CARD_CLASS = 'rounded-xl border border-kumo-line bg-kumo-elevated px-5 py-4'

// A report is listed by the first line of what its reporter wrote.
const firstLine = (text: string) => text.trim().split('\n', 1)[0]

const Standing = ({ report }: { report: OwnFeedbackReport }) => (
  <>
    <Badge variant={STATUS_VARIANTS[report.status]}>{FEEDBACK_STATUS_NAMES[report.status]}</Badge>
    <span>{FEEDBACK_PRIORITY_NAMES[report.priority]} priority</span>
  </>
)

/**
 * The Feedback page: the reports the user filed, newest first and a page at a time, the public
 * thread of the one that is open, where they reply, and the grants they gave, each with Renew and
 * End access. `reportId` is the open report: one that is on no loaded page is read by its id and
 * shown all the same. Opening a report marks it seen.
 */
export const MyFeedback = ({ reportId, reportFrom = {} }: {
  /** The report that is open, from the URL. */
  reportId?: string
  /** Where the user was when they opened the page from their account menu, which a report filed
   * from here is about. */
  reportFrom?: ReportFeedbackContext
}) => {
  const { authenticatedApi } = useAuthenticatedApi()
  const reportFeedback = useReportFeedback()
  const reportButton = useRef<HTMLButtonElement>(null)
  const feedback = useMyFeedback(reportId)
  const { list, open, accountGrant } = feedback
  const heading = useRef<HTMLHeadingElement>(null)
  const detail = useRef<HTMLElement>(null)
  const listing = useRef<HTMLElement>(null)
  const rows = useRef<HTMLUListElement>(null)
  // Set by a press that opens or closes a report, for the Effect below.
  const moved = useRef(false)
  // Set by a press of Load more: the button, and how many rows the list held.
  const loadedFrom = useRef<{ button: HTMLElement; count: number } | null>(null)
  // Counts the changes made from the account-wide grant's card.
  const [cardChanges, setCardChanges] = useState(0)

  // Opening a report puts its thread after the whole list in the tab order, and at a phone's width
  // replaces the list with it, so the thread takes focus when a press opens one, and the list
  // when a press goes back to it.
  useEffect(() => {
    if (!moved.current) return
    moved.current = false
    ;(reportId === undefined ? listing : detail).current?.focus()
  }, [reportId])

  // Try again goes with its problem once the read answers, when the list's does: focus then goes to
  // the part it read, or to Try again if the read failed once more, unless it was taken elsewhere.
  // The part pressed, with what it showed then: a report's problem stays shown until it is read.
  const retried = useRef<{ part: 'list' | 'report'; from: unknown }>(undefined)
  const listTryAgain = useRef<HTMLButtonElement>(null)
  const reportTryAgain = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (retried.current === undefined) return
    const { part, from } = retried.current
    const shown = part === 'list' ? list : open
    if (shown === undefined || shown === from) return
    retried.current = undefined
    if (document.activeElement !== null && document.activeElement !== document.body) return
    if ('problem' in shown) (part === 'list' ? listTryAgain : reportTryAgain).current?.focus()
    else (part === 'list' ? listing : detail).current?.focus()
  }, [list, open])

  const reports = list !== undefined && 'reports' in list ? list.reports : []
  const accountGrantLive = accountGrant !== null && accountGrant.revokedAt === undefined
    && accountGrant.expiresAt.getTime() > Date.now()

  // Load more is disabled while its page loads, which takes focus from it, and goes with the last
  // page. Focus moves to the first row the page added, or back to the button when it added none,
  // unless it has gone elsewhere than the button since.
  const loadingMore = feedback.more.loading
  useEffect(() => {
    if (loadingMore || loadedFrom.current === null) return
    const { button, count } = loadedFrom.current
    loadedFrom.current = null
    if (document.activeElement !== document.body && document.activeElement !== button) return
    const added = rows.current?.children[count]?.querySelector('a')
    ;(added ?? (button.isConnected ? button : listing.current))?.focus()
  }, [loadingMore])

  // End access takes the account-wide grant's card away, and with it the button that had focus
  // and the line GrantControls would move it to. The page's heading takes it, unless it has gone
  // elsewhere since. Only a change made from the card moves focus: the same grant ended from a
  // report keeps focus there.
  useEffect(() => {
    if (cardChanges > 0 && !accountGrantLive && document.activeElement === document.body) heading.current?.focus()
  }, [cardChanges])

  return (
    <div className="mx-auto w-full max-w-5xl space-y-6 px-4 pb-10 pt-6 sm:px-10 sm:pt-10">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h1
            ref={heading}
            tabIndex={-1}
            className="text-2xl font-semibold tracking-tight text-kumo-default focus:outline-none"
          >
            Feedback
          </h1>
          <p className="mt-1 text-[13px] leading-[18px] text-kumo-subtle">
            The reports you sent to the admins, and their replies.
          </p>
        </div>
        <Button ref={reportButton} variant="primary" icon={<Plus size={16} />}
          onClick={() => reportFeedback(reportFrom, reportButton.current)}>
          Report feedback
        </Button>
      </header>

      {accountGrantLive && (
        <section aria-labelledby="account-grant-heading" className={`${CARD_CLASS} space-y-2`}>
          <h2 id="account-grant-heading" className="text-sm font-semibold text-kumo-strong">
            Admins can read the content of all your workspaces
          </h2>
          <p className="text-sm text-kumo-subtle">
            You gave this access. It covers every workspace you own, those you make later included,
            and everything an admin reads under it is recorded.
          </p>
          <GrantControls
            grant={{
              id: accountGrant.id,
              scope: 'account',
              expiresAt: accountGrant.expiresAt,
              endedAt: accountGrant.revokedAt,
            }}
            onChanged={async () => {
              await feedback.grantChanged()
              setCardChanges((value) => value + 1)
            }}
          />
        </section>
      )}

      <div className="grid gap-6 md:grid-cols-[20rem_minmax(0,1fr)]">
        <section
          ref={listing}
          tabIndex={-1}
          aria-label="Your feedback reports"
          className={`min-w-0 focus:outline-none ${reportId === undefined ? '' : 'hidden md:block'}`}
        >
          {list === undefined ? (
            <Loader aria-label="Loading your feedback reports" />
          ) : 'problem' in list ? (
            <div role="alert" className="space-y-2 text-sm text-kumo-danger">
              <p>{list.problem}</p>
              <Button ref={listTryAgain} size="sm" variant="secondary" onClick={() => { retried.current = { part: 'list', from: list }; feedback.retry() }}>Try again</Button>
            </div>
          ) : reports.length === 0 ? (
            <Empty
              size="sm"
              icon={<Lifebuoy size={28} />}
              title="You have sent no feedback"
              description="When something goes wrong or could be better, choose Report feedback here or in a workspace’s menu. Your feedback and the admins’ replies are then shown here."
            />
          ) : (
            <>
              <ul ref={rows} className="divide-y divide-kumo-line">
                {reports.map((report) => (
                  <li key={report.id}>
                    <Link
                      to="/feedback"
                      search={{ report: report.id }}
                      onClick={() => {
                        moved.current = report.id !== reportId
                        // A press of the open report's row reads it again.
                        if (report.id === reportId) feedback.openAgain()
                      }}
                      className={[
                        'block rounded-lg px-3 py-3 transition-colors hover:bg-kumo-tint',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-kumo-ring',
                        report.id === reportId ? 'bg-kumo-fill' : '',
                      ].join(' ')}
                    >
                      <span className="flex min-w-0 items-center gap-2">
                        {report.unseen && (
                          <span role="img" aria-label="New reply" className="h-2 w-2 shrink-0 rounded-full bg-kumo-brand" />
                        )}
                        <span className="truncate text-sm font-medium text-kumo-default">{firstLine(report.text)}</span>
                      </span>
                      <span className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-kumo-subtle">
                        <Standing report={report} />
                        <time dateTime={report.filedAt.toISOString()}>
                          {report.filedAt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}
                        </time>
                      </span>
                    </Link>
                  </li>
                ))}
              </ul>
              {feedback.more.problem !== null && (
                <p role="alert" className="mt-3 px-3 text-sm text-kumo-danger">{feedback.more.problem}</p>
              )}
              {list.nextCursor !== undefined && (
                <Button
                  size="sm"
                  variant="secondary"
                  className="mt-3"
                  loading={feedback.more.loading}
                  onClick={(event) => {
                    loadedFrom.current = { button: event.currentTarget, count: reports.length }
                    void feedback.loadMore()
                  }}
                >
                  Load more
                </Button>
              )}
            </>
          )}
        </section>

        {reportId === undefined ? (
          reports.length > 0 && (
            <p className="hidden text-sm text-kumo-subtle md:block">Choose a report to read its thread.</p>
          )
        ) : (
          <section
            ref={detail}
            tabIndex={-1}
            aria-label="Feedback report"
            className="min-w-0 space-y-4 focus:outline-none"
          >
            <Link
              to="/feedback"
              // Exact, so that the link back to the list is not marked as where the reader is.
              activeOptions={{ exact: true }}
              onClick={() => { moved.current = true }}
              className="inline-flex items-center gap-1 text-sm text-kumo-brand hover:underline md:hidden"
            >
              <ArrowLeft size={14} aria-hidden="true" />
              All feedback
            </Link>
            {open === undefined ? (
              <Loader aria-label="Loading the report" />
            ) : 'problem' in open ? (
              <div className="space-y-2 text-sm text-kumo-danger">
                <p role="alert">{open.problem}</p>
                <Button ref={reportTryAgain} size="sm" variant="secondary" onClick={() => { retried.current = { part: 'report', from: open }; feedback.openAgain() }}>Try again</Button>
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-kumo-subtle">
                  <Standing report={open.report} />
                </div>
                <FeedbackThread
                  report={open.report}
                  entries={open.report.entries}
                  readImage={(imageId) => authenticatedApi.readFeedbackReportImage(open.report.id, imageId)}
                >
                  {/* Keyed by the report, so that a reply drafted to one is never sent to another. */}
                  <FeedbackReplyBox
                    key={open.report.id}
                    closed={open.report.status === 'closed'}
                    onReply={feedback.reply}
                  />
                </FeedbackThread>
                {open.report.grant !== undefined && (
                  <section aria-labelledby="report-grant-heading" className={`${CARD_CLASS} space-y-2`}>
                    <h2 id="report-grant-heading" className="text-sm font-semibold text-kumo-strong">
                      Access you gave the admins with this report
                    </h2>
                    <GrantControls
                      grant={open.report.grant}
                      report={{ id: open.report.id, workspaceId: open.report.context.workspaceId }}
                      onChanged={feedback.grantChanged}
                    />
                  </section>
                )}
              </>
            )}
          </section>
        )}
      </div>
    </div>
  )
}
