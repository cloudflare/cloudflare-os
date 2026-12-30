import { useEffect, useRef, useState } from 'react'
import { ArrowLeft01Icon, Cancel01Icon, RefreshCwIcon } from '@/components/icons'
import {
  FEEDBACK_REPORT_PRIORITIES,
  FEEDBACK_REPORT_STATUSES,
  type AdminFeedbackReport,
  type FeedbackReportPriority,
  type FeedbackReportStatus,
  type NamedUser,
} from '@gadgets/workshop-shared/api'
import { FeedbackReportRow } from '@/blocks/FeedbackReportRow'
import { ADMIN_FEEDBACK_STATUS_NAMES, FEEDBACK_PRIORITY_NAMES } from '@/blocks/feedbackLabels'
import { Button, ListGroup, Select, SettingsGroup, Tag } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../useAttempt'
import type { AdminCapability } from './AdminContext'
import { AdminSettingsStatus } from './AdminSettingsStatus'
import { ReportDetail } from './reports/ReportDetail'
import type { ReportDrafts } from './reports/reportDrafts'
import { useLoadMoreFocus } from '@/hooks/useLoadMoreFocus'
import { isFiltered, matchesChangingFilters, type ReportFilter } from './reports/reportFilter'
import { grantStanding } from './reports/reportGrant'
import type { InspectTarget } from './directory/inspectTarget'
import { reportRetentionOf, type ReportRetention } from './reports/reportRetention'
import { useAdminSummary } from './AdminSummary'
import { useAdminSettings } from './useAdminSettings'
import { useFeedbackReportsShown } from '@/feedbackReports/FeedbackReportsContext'

/** How many reports one page of the list holds. */
export const REPORT_PAGE_SIZE = 50

const NUMBER = new Intl.NumberFormat('en')
const ANY = 'any'
// The priority filter's choice for the reports no admin gave one.
const NO_PRIORITY = 'none'
type Assignee = typeof ANY | 'me' | 'nobody' | 'named'
const ASSIGNEE_NAMES: Record<Assignee, string> = { any: 'Anyone', me: 'Me', nobody: 'Nobody', named: 'One admin' }

// What one load of the list's first page gave, for the request it answered, with the further pages after it.
// `load` tells it apart from an earlier load of the same request, whose further pages it must not take.
type Listed = { request: string; load: number } & ({ reports: AdminFeedbackReport[]; nextCursor?: string } | { failed: string })

// A filter that is set from a row, shown as a chip that removes it.
const Chip = ({ label, onRemove }: { label: string; onRemove: () => void }) => (
  <Button icon={<Cancel01Icon weight="bold" />} aria-label={`Remove the filter ${label}`} onClick={onRemove} className="max-w-full">
    <span className="truncate">{label}</span>
  </Button>
)

const RowFilter = ({ label, name, onSelect }: { label: string; name: string; onSelect: () => void }) => (
  <button type="button" aria-label={label} onClick={onSelect} className="relative max-w-48 truncate rounded-full px-1.5 hover:bg-kumo-contrast/5 hover:text-kumo-default focus-visible:text-kumo-default">
    {name}
  </button>
)

type ReportPartsProps = {
  admin: AdminCapability
  retention: ReportRetention
  reportId?: string
  onOpenReport: (reportId: string | undefined) => void
  /** A report's address, so that a row can be opened in another tab. */
  reportHref?: (reportId: string) => string
  onShowWorkspaceAudit?: (workspaceId: string) => void
  /** The Audit part's address narrowed to a workspace, so that it can be opened in another tab. */
  workspaceAuditHref?: (workspaceId: string) => string
  /** What the list is narrowed to as it opens, such as to the reports nobody holds, or as it was left. */
  initialFilter?: ReportFilter
  /** Told what the list is narrowed to as that changes, for whatever outlasts this part to open it so again. */
  onFilterChange?: (filter: ReportFilter) => void
  /** Goes to look into a report's reporter or workspace, for that report. */
  onInspect?: (target: InspectTarget, report: AdminFeedbackReport) => void
  /** Where that is, for that report, so that it can be opened in another tab. */
  inspectHref?: (target: InspectTarget, report: AdminFeedbackReport) => string
  /** Goes to the people, where a reporter whose id a report could not keep whole is looked for, and that address. */
  onFindAccount?: () => void
  findAccountHref?: string
  /** Where a report's unsent reply or note is kept by whatever outlasts this part, for it to be there on the way back. */
  drafts?: ReportDrafts
}

const ReportParts = ({
  admin, retention, reportId, onOpenReport, reportHref, initialFilter = {}, onFilterChange, onShowWorkspaceAudit, workspaceAuditHref, onInspect, inspectHref, onFindAccount, findAccountHref, drafts,
}: ReportPartsProps) => {
  const notice = useConnectionNotice()
  const { refresh } = useAdminSummary()
  const [me, setMe] = useState<NamedUser>()
  const [filter, narrow] = useState<ReportFilter>(initialFilter)
  // Each change is told as it is made, as the part is gone, with what it was narrowed to, when a
  // report's way to an account or a workspace is taken.
  const setFilter = (next: ReportFilter | ((current: ReportFilter) => ReportFilter)) => {
    const narrowed = typeof next === 'function' ? next(filter) : next
    narrow(narrowed)
    onFilterChange?.(narrowed)
  }
  const [listed, setListed] = useState<Listed>()
  // Each press of Refresh or Try again, and each read that moves a report across the filters, is one of these.
  const [reloads, setReloads] = useState(0)
  // Where loading a further page stands, for the load of the list it was asked after.
  const [further, setFurther] = useState<{ load: number; loading: boolean; problem?: string }>()
  const loads = useRef(0)
  const listing = useRef<HTMLDivElement>(null)

  // Asked again with each Refresh until it answers: without it, Release and Take over are not offered.
  const knowsMe = me !== undefined
  useEffect(() => {
    if (knowsMe) return
    let current = true
    admin.whoami().then((answer) => { if (current) setMe(answer) }, () => {})
    return () => { current = false }
  }, [admin, reloads, knowsMe])

  const { status, priority, unprioritized, reporter, workspace, assignee, unassigned } = filter
  const request = JSON.stringify([status ?? null, priority ?? null, unprioritized ?? null, reporter ?? null, workspace ?? null, assignee ?? null, unassigned ?? null, reloads])
  useEffect(() => {
    let current = true
    const load = ++loads.current
    admin.listFeedbackReports({ status, priority, unprioritized, reporter, workspace, assignee, unassigned, limit: REPORT_PAGE_SIZE }).then(
      (page) => { if (current) setListed({ request, load, ...page }) },
      (error) => { if (current) setListed({ request, load, failed: messageOf(error) }) },
    )
    return () => { current = false }
  }, [admin, status, priority, unprioritized, reporter, workspace, assignee, unassigned, request])

  // A list stays shown until the load that replaces it answers.
  const list = listed && 'reports' in listed ? listed : undefined
  const busy = listed?.request !== request
  const failed = listed && 'failed' in listed && !busy ? listed.failed : undefined
  const more = !busy && further?.load === listed?.load ? further : undefined
  const loadingMore = more?.loading === true
  const pressedLoadMore = useLoadMoreFocus(listing, '[data-report-id]', loadingMore)

  // Refresh and Try again are disabled or gone while the list loads, which leaves focus on nothing:
  // once it answers, focus goes back to Refresh, from Try again to the list, or to Try again if the
  // load failed, unless it was taken elsewhere meanwhile.
  const reloadedFrom = useRef<'refresh' | 'retry'>(undefined)
  const refreshButton = useRef<HTMLButtonElement>(null)
  const tryAgain = useRef<HTMLButtonElement>(null)
  const reload = (from: 'refresh' | 'retry') => {
    reloadedFrom.current = from
    setReloads((count) => count + 1)
  }
  useEffect(() => {
    const from = reloadedFrom.current
    if (from === undefined || busy) return
    reloadedFrom.current = undefined
    if (document.activeElement !== null && document.activeElement !== document.body) return
    ;(failed !== undefined ? tryAgain.current : from === 'refresh' ? refreshButton.current : listing.current)?.focus()
  }, [busy, failed])

  const loadMore = async () => {
    if (!list || busy || list.nextCursor === undefined || loadingMore || notice?.blocked()) return
    const { load } = list
    setFurther({ load, loading: true })
    try {
      const page = await admin.listFeedbackReports({ status, priority, unprioritized, reporter, workspace, assignee, unassigned, cursor: list.nextCursor, limit: REPORT_PAGE_SIZE })
      setListed((previous) => previous?.load !== load || !('reports' in previous) ? previous : {
        ...previous,
        reports: [...previous.reports, ...page.reports.filter((added) => !previous.reports.some((other) => other.id === added.id))],
        nextCursor: page.nextCursor,
      })
      setFurther({ load, loading: false })
    } catch (error) {
      setFurther({ load, loading: false, problem: `Couldn’t load more feedback reports: ${messageOf(error)}` })
    }
  }

  // The open report as last read: one that a read shows has left the filters, or come under them,
  // loads the list again, so that it is the one the server gives for them; otherwise its row takes it.
  const lastRead = useRef<AdminFeedbackReport>(undefined)
  const noteRead = (report: AdminFeedbackReport) => {
    const before = list?.reports.find((other) => other.id === report.id) ?? (lastRead.current?.id === report.id ? lastRead.current : undefined)
    lastRead.current = report
    setListed((previous) => previous && 'reports' in previous ? { ...previous, reports: previous.reports.map((other) => (other.id === report.id ? report : other)) } : previous)
    if (before && matchesChangingFilters(before, filter) !== matchesChangingFilters(report, filter)) setReloads((count) => count + 1)
    // The ways to the parts say how many nobody holds, which a report taken, released or closed changes.
    if (before && (before.assignee?.id !== report.assignee?.id || before.status !== report.status)) refresh()
  }

  // Back from a report, its row takes focus, or the list where it is not there.
  const closedFrom = useRef<string>(undefined)
  // Into a report, its way back takes focus, as the row that opened it is gone.
  const opened = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (reportId !== undefined) {
      closedFrom.current = reportId
      if (document.activeElement === null || document.activeElement === document.body) {
        opened.current?.querySelector<HTMLElement>('button')?.focus()
      }
      return
    }
    const closed = closedFrom.current
    closedFrom.current = undefined
    if (closed === undefined) return
    // A report that left the filters while it was open is about to leave the list too.
    const read = lastRead.current
    const leaving = read?.id === closed && !matchesChangingFilters(read, filter)
    const row = leaving ? null : listing.current?.querySelector<HTMLElement>(`[data-report-id="${CSS.escape(closed)}"] a, [data-report-id="${CSS.escape(closed)}"] button`)
    ;(row ?? listing.current)?.focus()
  }, [reportId])

  const assigneeChoice: Assignee = unassigned ? 'nobody' : assignee === undefined ? ANY : assignee === me?.id ? 'me' : 'named'
  const reporterName = list?.reports.find((report) => report.reporter.id === reporter)?.reporter.name ?? reporter
  const assigneeName = list?.reports.find((report) => report.assignee?.id === assignee)?.assignee?.name ?? assignee


  if (reportId !== undefined) {
    return (
      <>
        <div ref={opened} className="px-3"><Button variant="ghost" icon={ArrowLeft01Icon} onClick={() => onOpenReport(undefined)}>All reports</Button></div>
        {/* Keyed by the report, so that nothing drafted for one is ever written to another. */}
        <ReportDetail key={reportId} admin={admin} reportId={reportId} me={me} onRead={noteRead} onShowWorkspaceAudit={onShowWorkspaceAudit} workspaceAuditHref={workspaceAuditHref} onInspect={onInspect} inspectHref={inspectHref} onFindAccount={onFindAccount} findAccountHref={findAccountHref} drafts={drafts} />
      </>
    )
  }

  const now = Date.now()
  return (
    <>
      <SettingsGroup
        title="Feedback reports"
        description={`What users reported to the admins, kept for ${NUMBER.format(retention.effective)} days from filing. Reading and answering one is not in the audit log: a report’s thread is its own record of who did what.`}
        action={<Button ref={refreshButton} icon={RefreshCwIcon} disabled={busy} onClick={() => reload('refresh')}>Refresh</Button>}
        plain
      >
        <div role="search" aria-label="Filter feedback reports" className="flex flex-wrap items-center gap-2 px-5">
          <Select aria-label="Status" value={status ?? ANY} onValueChange={(next) => setFilter((current) => ({ ...current, status: next === ANY ? undefined : next as FeedbackReportStatus }))}
            options={[{ id: ANY, label: 'Any status' }, ...FEEDBACK_REPORT_STATUSES.map((id) => ({ id, label: ADMIN_FEEDBACK_STATUS_NAMES[id] }))]} />
          <Select aria-label="Priority" value={unprioritized ? NO_PRIORITY : priority ?? ANY}
            onValueChange={(next) => setFilter((current) => ({ ...current, priority: next === ANY || next === NO_PRIORITY ? undefined : next as FeedbackReportPriority, unprioritized: next === NO_PRIORITY ? true : undefined }))}
            options={[{ id: ANY, label: 'Any priority' }, { id: NO_PRIORITY, label: 'No priority' }, ...FEEDBACK_REPORT_PRIORITIES.map((id) => ({ id, label: FEEDBACK_PRIORITY_NAMES[id] }))]} />
          <Select aria-label="Held by" value={assigneeChoice}
            onValueChange={(next) => setFilter((current) => ({ ...current, assignee: next === 'me' ? me?.id : next === 'named' ? current.assignee : undefined, unassigned: next === 'nobody' ? true : undefined }))}
            // "Me" once the reader is known; one admin a row named is shown and not offered.
            options={(['any', ...(me ? ['me'] as const : []), 'nobody', ...(assigneeChoice === 'named' ? ['named'] as const : [])] as Assignee[]).map((id) => ({ id, label: id === ANY ? 'Held by anyone' : `Held by ${ASSIGNEE_NAMES[id].toLowerCase()}` }))} />
          {reporter !== undefined && <Chip label={`Reporter: ${reporterName}`} onRemove={() => setFilter(({ reporter: _, ...rest }) => rest)} />}
          {workspace !== undefined && <Chip label={`Workspace: ${workspace}`} onRemove={() => setFilter(({ workspace: _, ...rest }) => rest)} />}
          {assigneeChoice === 'named' && <Chip label={`Held by ${assigneeName}`} onRemove={() => setFilter(({ assignee: _, ...rest }) => rest)} />}
          {isFiltered(filter) && <Button variant="ghost" onClick={() => setFilter({})}>Clear filters</Button>}
        </div>
        <div ref={listing} tabIndex={-1} aria-busy={busy} className="flex flex-col gap-3 outline-none">
          {listed === undefined && <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading the feedback reports…</p>}
          {failed !== undefined && (
            <p role="alert" className="flex flex-wrap items-center gap-3 px-5 text-base text-kumo-danger">
              Couldn’t load the feedback reports: {failed}
              <Button ref={tryAgain} variant="ghost" onClick={() => reload('retry')}>Try again</Button>
            </p>
          )}
          {list && failed === undefined && list.reports.length === 0 && (
            <p className="px-5 text-base text-kumo-subtle">{isFiltered(filter) ? 'No feedback report matches these filters.' : 'Nobody has filed a feedback report yet.'}</p>
          )}
          {list && failed === undefined && list.reports.length > 0 && (
            <div className={busy ? 'opacity-60' : undefined}>
              <ListGroup label="Feedback reports">
                {list.reports.map((report) => (
                  <div key={report.id} data-report-id={report.id}>
                    <FeedbackReportRow
                      text={report.text}
                      filedAt={report.filedAt}
                      href={reportHref?.(report.id)}
                      onOpen={() => onOpenReport(report.id)}
                      details={(
                        <>
                          <Tag>{ADMIN_FEEDBACK_STATUS_NAMES[report.status]}</Tag>
                          {report.priority && <span>{FEEDBACK_PRIORITY_NAMES[report.priority]} priority</span>}
                          {report.images.length > 0 && <span>{report.images.length} {report.images.length === 1 ? 'image' : 'images'}</span>}
                          {report.grant && <span>Content, {grantStanding(report.grant, now)}</span>}
                        </>
                      )}
                      actions={(
                        <>
                          <RowFilter label={`Show only ${report.reporter.name}’s reports`} name={report.reporter.name} onSelect={() => setFilter((current) => ({ ...current, reporter: report.reporter.id }))} />
                          {report.context.workspaceId !== undefined && (
                            <RowFilter label={`Show only reports naming workspace ${report.context.workspaceId}`} name={`Workspace ${report.context.workspaceId}`}
                              onSelect={() => setFilter((current) => ({ ...current, workspace: report.context.workspaceId }))} />
                          )}
                          {report.assignee
                            ? <RowFilter label={`Show only reports ${report.assignee.name} holds`} name={`Held by ${report.assignee.id === me?.id ? 'you' : report.assignee.name}`}
                                onSelect={() => setFilter(({ unassigned: _, ...current }) => ({ ...current, assignee: report.assignee!.id }))} />
                            : <span>Unassigned</span>}
                        </>
                      )}
                    />
                  </div>
                ))}
              </ListGroup>
            </div>
          )}
          {more?.problem && <p role="alert" className="px-5 text-sm text-kumo-danger">{more.problem}</p>}
          {list && list.nextCursor !== undefined && failed === undefined && (
            <div className="px-5"><Button disabled={loadingMore || busy} onClick={() => { pressedLoadMore(); void loadMore() }}>{loadingMore ? 'Loading…' : 'Load more'}</Button></div>
          )}
        </div>
      </SettingsGroup>
    </>
  )
}

/**
 * The feedback reports users filed for the deployment's admins: the list, narrowed and a page at a
 * time, and the report open (`reportId`, from the address) with its whole thread. How long
 * reports are kept is set in the Admin access part. A backend without the feedback report store has none of it,
 * nor one that takes no reports or a user whose `feedback-reports` flag is off (useFeedbackReportsShown),
 * which is said in its place.
 */
export const AdminReportSettings = (props: Omit<ReportPartsProps, 'admin' | 'retention'>) => {
  const { admin, state } = useAdminSettings()
  const shown = useFeedbackReportsShown()
  return (
    <AdminSettingsStatus state={state}>
      {(view) => {
        const retention = reportRetentionOf(view)
        if (!retention || !shown) return <p className="px-5 text-base text-kumo-subtle">Feedback reports are turned off on this deployment.</p>
        if (!admin) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading…</p>
        return <ReportParts admin={admin} retention={retention} {...props} />
      }}
    </AdminSettingsStatus>
  )
}
