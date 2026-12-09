import { useEffect, useRef } from 'react'
import { useNavigate, useRouter, useRouterState } from '@tanstack/react-router'
import type { IssueReportGrant, OwnIssueReport } from '@gadgets/workshop-shared/api'
import { ArrowLeft01Icon, Bug01Icon } from '@/components/icons'
import { IssueGrant, type IssueGrantChange } from '@/blocks/IssueGrant'
import { IssueReplyBox } from '@/blocks/IssueReplyBox'
import { IssueReportRow } from '@/blocks/IssueReportRow'
import { IssueThread } from '@/blocks/IssueThread'
import { ISSUE_PRIORITY_NAMES, ISSUE_STATUS_NAMES } from '@/blocks/issueLabels'
import { Button, EmptyState, HeaderBubble, ListGroup, PageLayout, SettingsGroup, Tag, useNarrowScreen } from '@gadgets/ui'
import { useDocumentTitle } from '@/hooks/useDocumentTitle'
import { useLoadMoreFocus } from '@/hooks/useLoadMoreFocus'
import { useApi } from '@/rpc/ApiContext'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { useServerConfig } from '@/rpc/serverConfig'
import { changeGrant } from './grantChanges'
import { useReportIssue } from './IssueReportsContext'
import { useMyIssues } from './useMyIssues'

const NOTE = 'px-5 text-base text-kumo-subtle'

const Standing = ({ report }: { report: Pick<OwnIssueReport, 'status' | 'priority'> }) => (
  <>
    <Tag>{ISSUE_STATUS_NAMES[report.status]}</Tag>
    <span>{ISSUE_PRIORITY_NAMES[report.priority]} priority</span>
  </>
)

/**
 * Issues: the reports the user filed, newest first and a page at a time, and the one that is
 * open, `reportId` from the address, which is read by its id even when it is on no page loaded:
 * its public thread, where they reply, its images, and the grant given with it, with Renew and End
 * access. While the account-wide grant is live it is shown above them, with the same. Opening a
 * report marks it seen. Where there is room the list and the report are side by side; on a
 * narrow screen one at a time, with the way back to the list.
 */
export const MyIssuesPane = ({ reportId }: { reportId?: string }) => {
  const { api } = useApi()
  const reportIssue = useReportIssue()
  const issues = useMyIssues(reportId)
  const { list, open, accountGrant } = issues
  const navigate = useNavigate()
  const router = useRouter()
  const narrow = useNarrowScreen()
  const connection = useConnectionNotice()
  const contentGrants = useServerConfig()?.adminContentGrants === true
  const detail = useRef<HTMLElement>(null)
  const listing = useRef<HTMLElement>(null)
  // A row is its link to the report.
  const pressedLoadMore = useLoadMoreFocus(listing, 'a[href*="report="]', issues.more.loading)
  // Set by a press that opens or closes a report, for the Effect below.
  const moved = useRef(false)
  // The history entry the Issues panel made, when it opened this page: each such entry moves focus
  // as a press does, the page already open included (See all from Issues itself).
  const fromPanel = useRouterState({
    select: ({ location }) => (location.state.fromIssuesPanel ? location.state.__TSR_key : undefined),
  })
  useDocumentTitle('Issues')

  // A press that opens a report gives its thread focus, which on a narrow screen takes the list's
  // place, and one that goes back gives the list focus.
  useEffect(() => {
    if (!moved.current) return
    moved.current = false
    ;(reportId === undefined ? listing : detail).current?.focus()
  }, [reportId])
  useEffect(() => {
    if (fromPanel !== undefined) (reportId === undefined ? listing : detail).current?.focus()
  }, [fromPanel, reportId])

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
  const accountLive = accountGrant !== null && accountGrant.revokedAt === undefined && accountGrant.expiresAt.getTime() > Date.now()
  // End access on the account-wide card takes the card away, and with it the button that had
  // focus and the line the grant's controls would move it to: the page's heading takes it, unless
  // it has gone elsewhere since. The same grant ended from a report keeps focus there.
  const heading = useRef<HTMLHeadingElement>(null)
  const changedFromCard = useRef(false)
  useEffect(() => {
    if (accountLive || !changedFromCard.current) return
    changedFromCard.current = false
    if (document.activeElement === null || document.activeElement === document.body) heading.current?.focus()
  }, [accountLive])
  const openReport = (id: string | undefined) => {
    moved.current = id !== reportId
    if (id !== undefined && id === reportId) issues.openAgain()
    void navigate({ to: '/issues', search: id === undefined ? {} : { report: id } })
  }
  const change = (grant: IssueReportGrant, report?: { id: string; workspaceId?: string }) => async (what: IssueGrantChange) => {
    if (connection?.blocked()) return false
    await changeGrant(api, grant, what, report)
    await issues.grantChanged()
    return true
  }

  const listPart = (
    <section ref={listing} tabIndex={-1} aria-label="Your issue reports" className="flex min-w-0 flex-col gap-3 outline-none">
      {list === undefined && <p role="status" className={`appears-late ${NOTE}`}>Loading your issue reports…</p>}
      {list !== undefined && 'problem' in list && (
        <div role="alert" className="flex flex-col items-start gap-2 px-5 text-base text-kumo-danger">
          <p>{list.problem}</p>
          <Button ref={listTryAgain} onClick={() => { retried.current = { part: 'list', from: list }; issues.retry() }}>Try again</Button>
        </div>
      )}
      {list !== undefined && 'reports' in list && reports.length === 0 && (
        <EmptyState icon={Bug01Icon} size="section" title="You’ve reported no issues"
          description="When something goes wrong, choose Report issue here or in a workspace’s menu. Your report and the admins’ replies are then here." />
      )}
      {reports.length > 0 && (
        <ListGroup label="Your issue reports">
          {reports.map((report) => (
            <IssueReportRow key={report.id} text={report.text} details={<Standing report={report} />} filedAt={report.filedAt}
              unseen={report.unseen} current={report.id === reportId}
              href={router.buildLocation({ to: '/issues', search: { report: report.id } }).href}
              onOpen={() => openReport(report.id)} />
          ))}
        </ListGroup>
      )}
      {issues.more.problem !== null && <p role="alert" className="px-5 text-sm text-kumo-danger">{issues.more.problem}</p>}
      {list !== undefined && 'reports' in list && list.nextCursor !== undefined && (
        <div className="px-5"><Button disabled={issues.more.loading} onClick={() => { pressedLoadMore(); void issues.loadMore() }}>{issues.more.loading ? 'Loading…' : 'Load more'}</Button></div>
      )}
    </section>
  )

  const detailPart = reportId !== undefined && (
    <section ref={detail} tabIndex={-1} aria-label="Issue report" className="flex min-w-0 flex-col gap-4 outline-none">
      {narrow && <div className="px-2"><Button variant="ghost" icon={ArrowLeft01Icon} onClick={() => openReport(undefined)}>All issues</Button></div>}
      {open === undefined && <p role="status" className={`appears-late ${NOTE}`}>Loading the report…</p>}
      {open !== undefined && 'problem' in open && (
        <div className="flex flex-col items-start gap-2 px-5 text-base text-kumo-danger">
          <p role="alert">{open.problem}</p>
          <Button ref={reportTryAgain} onClick={() => { retried.current = { part: 'report', from: open }; issues.openAgain() }}>Try again</Button>
        </div>
      )}
      {open !== undefined && 'report' in open && (
        <>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-5 text-sm text-kumo-subtle"><Standing report={open.report} /></div>
          <IssueThread report={open.report} entries={open.report.entries} readImage={(imageId) => api.readIssueReportImage(open.report.id, imageId)}>
            {/* Keyed by the report, so that a reply drafted to one is never sent to another. */}
            <IssueReplyBox key={open.report.id} closed={open.report.status === 'closed'}
              onReply={async (text) => {
                if (connection?.blocked()) return false
                await issues.reply(text)
                return true
              }} />
          </IssueThread>
          {open.report.grant !== undefined && (
            <SettingsGroup title="Access you gave with this report">
              <div className="py-4">
                <IssueGrant grant={open.report.grant} canGive={contentGrants}
                  onChange={change(open.report.grant, { id: open.report.id, workspaceId: open.report.context.workspaceId })} />
              </div>
            </SettingsGroup>
          )}
        </>
      )}
    </section>
  )

  return (
    <PageLayout header={(
      <>
        <HeaderBubble>
          <h1 ref={heading} tabIndex={-1} className="outline-none flex h-(--control-size) items-center gap-2 rounded-full bg-kumo-base pr-(--control-pad) pl-(--control-pad-icon) text-(length:--control-text) font-medium text-kumo-default ring-1 ring-kumo-line [&>svg]:size-[1.125em]">
            <Bug01Icon aria-hidden="true" />
            Issues
          </h1>
        </HeaderBubble>
        <div className="ms-auto flex items-center gap-1.5">
          <HeaderBubble origin="end">
            <Button icon={Bug01Icon} onClick={() => reportIssue({})}>Report issue</Button>
          </HeaderBubble>
        </div>
      </>
    )}>
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-8 pt-2 pb-12">
        {accountLive && (
          <SettingsGroup title="Admins can read the content of all your workspaces" description="You gave this access. It covers every workspace you own, those you make later included, and everything an admin reads under it is recorded.">
            <div className="py-4">
              <IssueGrant grant={{ id: accountGrant.id, scope: 'account', expiresAt: accountGrant.expiresAt, endedAt: accountGrant.revokedAt }}
                onChange={(what) => {
                  changedFromCard.current = true
                  return change({ id: accountGrant.id, scope: 'account', expiresAt: accountGrant.expiresAt })(what)
                }} />
            </div>
          </SettingsGroup>
        )}
        {narrow
          ? (reportId === undefined ? listPart : detailPart)
          : (
              <div className="grid items-start gap-6 md:grid-cols-[20rem_minmax(0,1fr)]">
                {listPart}
                {detailPart || (reports.length > 0 && <p className={NOTE}>Choose a report to read its thread.</p>)}
              </div>
            )}
      </div>
    </PageLayout>
  )
}
