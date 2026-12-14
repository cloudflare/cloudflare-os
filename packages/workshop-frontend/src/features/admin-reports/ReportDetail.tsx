import { useEffect, useEffectEvent, useId, useRef, useState, type ReactNode } from 'react'
import { Link } from '@tanstack/react-router'
import { Button, Loader, Select } from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import {
  getFeedbackReportErrorCode,
  FEEDBACK_REPORT_ERROR_CODES,
  FEEDBACK_REPORT_PRIORITIES,
  FEEDBACK_REPORT_STATUSES,
  type AdminApi,
  type AdminFeedbackReport,
  type FeedbackReportEntry,
  type FeedbackReportPriority,
  type FeedbackReportStatus,
  type NamedUser,
} from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'
import { formatFullTimestamp } from '../../utils/formatTimestamp'
import { feedbackFailure } from '../feedback-reports/feedbackFailure'
import {
  ADMIN_FEEDBACK_STATUS_NAMES,
  NO_PRIORITY,
  PRIORITY_CHOICE_NAMES,
  reporterReads,
} from '../feedback-reports/feedbackLabels'
import { FeedbackThread } from '../feedback-reports/FeedbackThread'
import { ReportAssignee } from './ReportAssignee'
import { ReportComposer } from './ReportComposer'
import { GRANT_SCOPE_NAMES, grantStanding } from './reportGrant'
import { ReportLinks } from './ReportLinks'

type Opened = AdminFeedbackReport & { entries: FeedbackReportEntry[] }
type PriorityChoice = FeedbackReportPriority | typeof NO_PRIORITY

const CARD = 'rounded-xl border border-kumo-line bg-kumo-elevated px-5 py-4'
const CARD_HEADING = 'text-sm font-semibold text-kumo-strong'

const Detail = ({ term, children }: { term: string; children: ReactNode }) => (
  <div className="grid gap-x-4 gap-y-0.5 sm:grid-cols-[7rem_minmax(0,1fr)]">
    <dt className="text-xs text-kumo-subtle">{term}</dt>
    <dd className="min-w-0 break-words text-sm text-kumo-default">{children}</dd>
  </div>
)

const Mono = ({ children }: { children: ReactNode }) => (
  <span className="break-all font-mono text-xs">{children}</span>
)

/**
 * One feedback report as the admins work it: its whole thread, admins-only entries included, where
 * an admin writes a note or a reply; its status, which says what the reporter reads where that
 * is not what the admins read; its priority, which only admins set and read; who holds it, which
 * the admin reading it can change; its links; its images, read through the admin API; the grant
 * given with it; where its reporter was; and the way into the admin page of the workspace it
 * names. The report is read again after each change, so what is shown is what the server holds.
 * Whoever renders it keys it by the report.
 *
 * The thread and the composer are rendered whoever holds the report, so a change of assignee
 * leaves what is being written as it is.
 */
export const ReportDetail = ({ admin, reportId, me, onRead }: {
  admin: RpcStub<AdminApi>
  reportId: string
  /** The admin reading the report, once known. */
  me: NamedUser | undefined
  /** Told what the server holds of the report, each time it is read. */
  onRead: (report: AdminFeedbackReport) => void
}) => {
  const [open, setOpen] = useState<{ report: Opened } | { problem: string }>()
  // The status being set, which the select shows until the report is read again. The select is
  // not disabled meanwhile: its list gives focus back to it as it closes, which a disabled control
  // cannot take.
  const [pendingStatus, setPendingStatus] = useState<FeedbackReportStatus | null>(null)
  const [statusProblem, setStatusProblem] = useState<string | null>(null)
  // The priority being set, shown and left enabled as the status being set is.
  const [pendingPriority, setPendingPriority] = useState<PriorityChoice | null>(null)
  const [priorityProblem, setPriorityProblem] = useState<string | null>(null)
  // Why the report could not be read again after a change that went through.
  const [staleProblem, setStaleProblem] = useState<string | null>(null)
  const grantHeading = useId()
  const contextHeading = useId()
  // Counts the reads begun, so that only the latest one's answer is shown.
  const reads = useRef(0)
  const statusField = useRef<HTMLDivElement>(null)

  // Resolves whether this read was the latest one when it answered: a read a later one overtook
  // shows nothing, and neither its answer nor its failure says anything of the report.
  const read = async (): Promise<boolean> => {
    const mine = ++reads.current
    let report: Awaited<ReturnType<typeof admin.getFeedbackReport>>
    try {
      report = await admin.getFeedbackReport(reportId)
    } catch (error) {
      if (mine !== reads.current) return false
      throw error
    }
    if (mine !== reads.current) return false
    setOpen({ report })
    const { entries: _entries, ...listed } = report
    onRead(listed)
    return true
  }

  // Reads the report after a change the server took, and answers whether it could. A failure is
  // said beside the report rather than as the change's own, which would invite making the change
  // a second time.
  const readAfterChange = async () => {
    try {
      const current = await read()
      if (current) setStaleProblem(null)
      return current
    } catch (err) {
      setStaleProblem(feedbackFailure(err, 'Couldn’t read the report again.'))
      return false
    }
  }

  // The button that asks for the read goes with its notice once the report is read, which would
  // leave focus on nothing: the status, the first of the report's controls, takes it instead.
  const readAgain = async (button: HTMLElement) => {
    if (!await readAfterChange()) return
    const focused = document.activeElement
    if (focused === button || focused === document.body) {
      statusField.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus()
    }
  }

  const firstRead = useEffectEvent(read)
  useEffect(() => {
    let current = true
    firstRead().catch((err: unknown) => {
      if (current) setOpen({ problem: feedbackFailure(err, 'Couldn’t load the report.') })
    })
    return () => {
      current = false
      // An answer still on its way belongs to a session, or a report, the page has left.
      reads.current++
    }
  }, [admin, reportId])

  // Reads the report again after its first read failed, as that read does.
  // Try again goes as the report is read again: focus then goes to the report's status, or to Try
  // again if it failed once more, unless it was taken elsewhere meanwhile.
  const retried = useRef(false)
  const tryAgain = useRef<HTMLButtonElement>(null)
  const retry = () => {
    retried.current = true
    setOpen(undefined)
    read().catch((err: unknown) => setOpen({ problem: feedbackFailure(err, 'Couldn’t load the report.') }))
  }
  useEffect(() => {
    if (!retried.current || open === undefined) return
    retried.current = false
    if (document.activeElement !== null && document.activeElement !== document.body) return
    if ('problem' in open) tryAgain.current?.focus()
    else statusField.current?.querySelector<HTMLElement>('[role="combobox"]')?.focus()
  }, [open])

  if (open === undefined) return <Loader aria-label="Loading the report" />
  if ('problem' in open) {
    return (
      <div className="space-y-2 text-sm text-kumo-danger">
        <p role="alert">{open.problem}</p>
        <Button ref={tryAgain} size="sm" variant="secondary" onClick={retry}>Try again</Button>
      </div>
    )
  }

  const { report } = open
  const { workspaceId, chatId, gadgetId, appVersion } = report.context

  const changeStatus = async (status: FeedbackReportStatus) => {
    if (status === report.status || pendingStatus !== null) return
    setPendingStatus(status)
    setStatusProblem(null)
    try {
      await admin.setFeedbackReportStatus(report.id, status)
    } catch (err) {
      setStatusProblem(feedbackFailure(err, 'Couldn’t set the status.'))
      setPendingStatus(null)
      return
    }
    await readAfterChange()
    setPendingStatus(null)
  }

  const changePriority = async (priority: PriorityChoice) => {
    if (priority === (report.priority ?? NO_PRIORITY) || pendingPriority !== null) return
    setPendingPriority(priority)
    setPriorityProblem(null)
    try {
      await admin.setFeedbackReportPriority(report.id, priority === NO_PRIORITY ? null : priority)
    } catch (err) {
      setPriorityProblem(feedbackFailure(err, 'Couldn’t set the priority.'))
      setPendingPriority(null)
      return
    }
    await readAfterChange()
    setPendingPriority(null)
  }

  // A claim or a release refused because another admin holds the report is answered by reading
  // the report again, so that the holder shown, and the one a take-over is next asked about, is
  // the one the server has.
  const changeAssignee = async (change: () => Promise<void>) => {
    try {
      await change()
    } catch (err) {
      if (getFeedbackReportErrorCode(err) === FEEDBACK_REPORT_ERROR_CODES.assigned) {
        await read().catch((failure: unknown) => logRpcFailure('Failed to read the report again:', failure))
      }
      throw err
    }
    await readAfterChange()
  }

  const shownStatus = pendingStatus ?? report.status
  const reporterStatus = reporterReads(shownStatus)

  return (
    <div className="space-y-6">
      {staleProblem !== null && (
        <div role="alert" className="space-y-2 text-sm text-kumo-danger">
          <p>Your change was saved, but what is shown here is from before it. {staleProblem}</p>
          <Button size="sm" variant="secondary" onClick={(event) => void readAgain(event.currentTarget)}>
            Read the report again
          </Button>
        </div>
      )}
      <div className="space-y-4">
        <div className="space-y-2">
          <div ref={statusField} className="max-w-md" aria-busy={pendingStatus !== null}>
            <Select<FeedbackReportStatus>
              label="Status"
              className="w-56 max-w-full"
              value={shownStatus}
              onValueChange={(status) => { if (status !== null) void changeStatus(status) }}
              renderValue={(status) => ADMIN_FEEDBACK_STATUS_NAMES[status]}
              description={
                'The reporter sees each change they can tell apart, with your name.'
                + (reporterStatus === undefined ? '' : ` The reporter reads this as “${reporterStatus}”.`)
              }
            >
              {FEEDBACK_REPORT_STATUSES.map((status) => {
                const forReporter = reporterReads(status)
                return (
                  <Select.Option key={status} value={status}>
                    {ADMIN_FEEDBACK_STATUS_NAMES[status]}
                    {forReporter !== undefined && (
                      <span className="text-kumo-subtle"> (the reporter reads “{forReporter}”)</span>
                    )}
                  </Select.Option>
                )
              })}
            </Select>
          </div>
          {statusProblem !== null && <p role="alert" className="text-sm text-kumo-danger">{statusProblem}</p>}
        </div>
        <div className="space-y-2">
          <div className="max-w-md" aria-busy={pendingPriority !== null}>
            <Select<PriorityChoice>
              label="Priority"
              className="w-56 max-w-full"
              value={pendingPriority ?? report.priority ?? NO_PRIORITY}
              onValueChange={(priority) => { if (priority !== null) void changePriority(priority) }}
              renderValue={(priority) => PRIORITY_CHOICE_NAMES[priority]}
              description="Only admins see it."
            >
              <Select.Option value={NO_PRIORITY}>{PRIORITY_CHOICE_NAMES[NO_PRIORITY]}</Select.Option>
              {FEEDBACK_REPORT_PRIORITIES.map((priority) => (
                <Select.Option key={priority} value={priority}>{PRIORITY_CHOICE_NAMES[priority]}</Select.Option>
              ))}
            </Select>
          </div>
          {priorityProblem !== null && <p role="alert" className="text-sm text-kumo-danger">{priorityProblem}</p>}
        </div>
        {/* Rendered whoever holds the report, as the thread and the composer below are: a change
            of holder remounts none of them. */}
        <ReportAssignee
          assignee={report.assignee}
          me={me}
          onClaim={(takeOverFrom) => changeAssignee(async () => {
            await (takeOverFrom === undefined
              ? admin.claimFeedbackReport(report.id) : admin.claimFeedbackReport(report.id, { takeOverFrom }))
          })}
          onRelease={() => changeAssignee(async () => { await admin.releaseFeedbackReport(report.id) })}
        />
      </div>

      <FeedbackThread
        forAdmins
        report={report}
        entries={report.entries}
        readImage={(imageId) => admin.readFeedbackReportImage(report.id, imageId)}
      >
        <ReportComposer
          entries={report.entries}
          onAdd={async (text, visibility) => {
            await admin.addFeedbackReportEntry(report.id, text, visibility)
            await readAfterChange()
          }}
        />
      </FeedbackThread>

      <div className="grid items-start gap-4 md:grid-cols-2">
        <section aria-labelledby={grantHeading} className={`${CARD} space-y-2`}>
          <h3 id={grantHeading} className={CARD_HEADING}>Access given with this report</h3>
          {report.grant === undefined ? (
            <p className="text-sm text-kumo-subtle">The reporter gave no access to content with this report.</p>
          ) : (
            <>
              <p className="text-sm text-kumo-default">
                {GRANT_SCOPE_NAMES[report.grant.scope]}, {grantStanding(report.grant, Date.now())}
                {report.grant.endedAt === undefined && (
                  <span className="text-kumo-subtle">
                    {' '}(until{' '}
                    <time dateTime={report.grant.expiresAt.toISOString()}>
                      {formatFullTimestamp(report.grant.expiresAt)}
                    </time>)
                  </span>
                )}
              </p>
              <p className="text-xs text-kumo-subtle">
                As the workspace last reported. The workspace decides when you ask for content.
              </p>
            </>
          )}
        </section>

        <section aria-labelledby={contextHeading} className={`${CARD} space-y-3`}>
          <h3 id={contextHeading} className={CARD_HEADING}>Where the reporter was</h3>
          <dl className="space-y-2">
            <Detail term="Reporter">
              {report.reporter.name}
              <span className="block"><Mono>{report.reporter.id}</Mono></span>
            </Detail>
            <Detail term="Workspace">
              {workspaceId === undefined ? 'None: filed outside a workspace' : <Mono>{workspaceId}</Mono>}
            </Detail>
            {chatId !== undefined && <Detail term="Chat"><Mono>{chatId}</Mono></Detail>}
            {gadgetId !== undefined && <Detail term="Gadget"><Mono>{gadgetId}</Mono></Detail>}
            {appVersion !== undefined && <Detail term="App version"><Mono>{appVersion}</Mono></Detail>}
          </dl>
          {workspaceId !== undefined && (
            <Link
              to="/admin"
              search={{ tab: 'audit', workspace: workspaceId }}
              className="inline-block text-sm text-kumo-brand hover:underline"
            >
              See the workspace in the Audit log
            </Link>
          )}
        </section>

        <div className={`${CARD} md:col-span-2`}>
          <ReportLinks
            links={report.links}
            stale={staleProblem !== null}
            onSave={async (links) => {
              await admin.setFeedbackReportLinks(report.id, links)
              await readAfterChange()
            }}
          />
        </div>
      </div>
    </div>
  )
}
