import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import {
  getFeedbackReportErrorCode,
  FEEDBACK_REPORT_ERROR_CODES,
  MAX_ADMIN_AUDIT_ARG_LENGTH,
  FEEDBACK_REPORT_PRIORITIES,
  FEEDBACK_REPORT_STATUSES,
  type AdminFeedbackReport,
  type FeedbackReportEntry,
  type FeedbackReportPriority,
  type FeedbackReportStatus,
  type NamedUser,
} from '@gadgets/workshop-shared/api'
import { ADMIN_FEEDBACK_STATUS_NAMES, FEEDBACK_PRIORITY_NAMES, reporterReads } from '@/blocks/feedbackLabels'
import { FeedbackThread } from '@/blocks/FeedbackThread'
import { ReportAssignee } from '@/blocks/ReportAssignee'
import { ReportComposer } from '@/blocks/ReportComposer'
import { ReportLinks } from '@/blocks/ReportLinks'
import { Banner, Button, LinkButton, Select, SettingRow, SettingsGroup } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../../useAttempt'
import type { AdminCapability } from '../AdminContext'
import type { InspectTarget } from '../directory/inspectTarget'
import type { ReportDrafts } from './reportDrafts'
import { GRANT_SCOPE_NAMES, grantStanding } from './reportGrant'

type Opened = AdminFeedbackReport & { entries: FeedbackReportEntry[] }

// A link drawn as a button, as the ways out of a report to another part are.
const WAY_OUT = 'inline-flex h-(--control-size) items-center rounded-full px-(--control-pad) font-medium text-kumo-default ring-1 ring-kumo-line hover:bg-kumo-tint'

// The priority select's choice for a report no admin gave one.
const NO_PRIORITY = 'none'

const Mono = ({ children }: { children: ReactNode }) => <span className="font-mono text-sm break-all">{children}</span>

// Whether a reporter's id is not the whole of it: a report keeps one too long for it as its
// start, a mark and a digest of the whole (`NamedUser`), which is the id of no account.
const cutShort = (id: string) => id.length === MAX_ADMIN_AUDIT_ARG_LENGTH && /…#[0-9a-f]{20}$/.test(id)

/**
 * One feedback report as the admins work it: its whole thread, admins-only entries included, where
 * an admin writes a note or a reply; its status, saying what the reporter reads where that is not
 * what the admins read; its priority, which only admins set and see; who holds it; its links; its images, read through the admin capability;
 * the grant given with it; where its reporter was, with the ways to their account and to the
 * workspace among the people and workspaces (`onInspect`), and to the workspace's records in the
 * Audit log (`onShowWorkspaceAudit`). A reporter whose id the report could not keep whole is
 * looked for among the people instead (`onFindAccount`), as that id opens no account. It is read again after each change, so what is shown is what
 * the server holds, and `onRead` is told each time. Whoever renders it keys it by the report.
 */
export const ReportDetail = ({ admin, reportId, me, onRead, onShowWorkspaceAudit, workspaceAuditHref, onInspect, inspectHref, onFindAccount, findAccountHref, drafts }: {
  admin: AdminCapability
  reportId: string
  /** The admin reading it, once known. */
  me: NamedUser | undefined
  onRead: (report: AdminFeedbackReport) => void
  onShowWorkspaceAudit?: (workspaceId: string) => void
  /** That part's address, so that it opens in another tab and a draft here stays. */
  workspaceAuditHref?: (workspaceId: string) => string
  /** Goes to look into the reporter's account or the workspace the report names, for this report. */
  onInspect?: (target: InspectTarget, report: AdminFeedbackReport) => void
  /** Where that is, for this report, so that it opens in another tab and a draft here stays. */
  inspectHref?: (target: InspectTarget, report: AdminFeedbackReport) => string
  /** Goes to the people, where a reporter whose id the report could not keep whole is looked for. */
  onFindAccount?: () => void
  /** Where that is. */
  findAccountHref?: string
  /**
   * Where what is written in the thread and not sent is kept, so that it is still there after
   * one of the ways out of the report is taken in place, which leaves the part.
   */
  drafts?: ReportDrafts
}) => {
  const connection = useConnectionNotice()
  const [open, setOpen] = useState<{ report: Opened } | { problem: string }>()
  // The status being set, which the select shows until the report is read again.
  const [pendingStatus, setPendingStatus] = useState<FeedbackReportStatus>()
  // The priority being set, null to clear it, shown the same way.
  const [pendingPriority, setPendingPriority] = useState<FeedbackReportPriority | null>()
  // Why the status or the priority could not be set.
  const [settingProblem, setSettingProblem] = useState<string>()
  // Why the report could not be read again after a change that went through.
  const [staleProblem, setStaleProblem] = useState<string>()
  // Counts the reads begun, so that only the latest one's answer is shown.
  const reads = useRef(0)
  const detailTop = useRef<HTMLDivElement>(null)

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
  // A failure to read after a change the server took is said beside the report rather than as the
  // change's own, which would invite making it a second time.
  const readAfterChange = async () => {
    try {
      if (await read()) setStaleProblem(undefined)
    } catch (error) {
      setStaleProblem(messageOf(error))
    }
  }

  // An entry sent before this was shown, as when one of the report's ways out was taken and come
  // back from while it was on its way, is in the thread once the report is read after it is added.
  const onItsWay = drafts?.sendingOf(reportId)
  const readOnceSent = useEffectEvent(() => void readAfterChange())
  useEffect(() => {
    if (!onItsWay) return
    let current = true
    void onItsWay.settled.then(({ sent }) => {
      if (current && sent) readOnceSent()
    })
    return () => {
      current = false
    }
  }, [onItsWay])

  const firstRead = useEffectEvent(read)
  useEffect(() => {
    let current = true
    firstRead().catch((error: unknown) => { if (current) setOpen({ problem: `Couldn’t load the report: ${messageOf(error)}` }) })
    return () => {
      current = false
      // An answer still on its way belongs to a connection, or a report, the part has left.
      reads.current++
    }
  }, [admin, reportId])

  // Reads the report again after its first read failed, as that read does.
  // Try again goes as the report is read again: focus then goes to the report's Status, or to Try
  // again if it failed once more, unless it was taken elsewhere meanwhile.
  const retried = useRef(false)
  const tryAgain = useRef<HTMLButtonElement>(null)
  const retry = () => {
    retried.current = true
    setOpen(undefined)
    read().catch((error: unknown) => setOpen({ problem: `Couldn’t load the report: ${messageOf(error)}` }))
  }
  useEffect(() => {
    if (!retried.current || open === undefined) return
    retried.current = false
    if (document.activeElement !== null && document.activeElement !== document.body) return
    if ('problem' in open) tryAgain.current?.focus()
    else detailTop.current?.querySelector<HTMLElement>('[aria-label="Status"]')?.focus()
  }, [open])

  if (open === undefined) return <p role="status" className="appears-late px-5 text-base text-kumo-subtle">Loading the report…</p>
  if ('problem' in open) {
    return (
      <div className="flex flex-col items-start gap-2 px-5 text-base text-kumo-danger">
        <p role="alert">{open.problem}</p>
        <Button ref={tryAgain} onClick={retry}>Try again</Button>
      </div>
    )
  }

  const { report } = open
  const { workspaceId, chatId, gadgetId, appVersion } = report.context
  const shownStatus = pendingStatus ?? report.status
  const reporterStatus = reporterReads(shownStatus)
  const shownPriority = (pendingPriority === undefined ? report.priority : pendingPriority) ?? NO_PRIORITY

  const changeStatus = async (status: FeedbackReportStatus) => {
    if (status === report.status || pendingStatus !== undefined || connection?.blocked()) return
    setPendingStatus(status)
    setSettingProblem(undefined)
    try {
      await admin.setFeedbackReportStatus(report.id, status)
      await readAfterChange()
    } catch (error) {
      setSettingProblem(`Couldn’t set the status: ${messageOf(error)}`)
    } finally {
      setPendingStatus(undefined)
    }
  }
  const changePriority = async (priority: FeedbackReportPriority | null) => {
    if (priority === (report.priority ?? null) || pendingPriority !== undefined || connection?.blocked()) return
    setPendingPriority(priority)
    setSettingProblem(undefined)
    try {
      await admin.setFeedbackReportPriority(report.id, priority)
      await readAfterChange()
    } catch (error) {
      setSettingProblem(`Couldn’t set the priority: ${messageOf(error)}`)
    } finally {
      setPendingPriority(undefined)
    }
  }
  // A claim refused because another admin holds the report reads it again, so that the holder
  // shown, and the one a take-over is next asked about, is the one the server has.
  const changeAssignee = async (change: () => Promise<unknown>) => {
    if (connection?.blocked()) return
    try {
      await change()
    } catch (error) {
      if (getFeedbackReportErrorCode(error) === FEEDBACK_REPORT_ERROR_CODES.assigned) await read().catch(() => {})
      throw error
    }
    await readAfterChange()
  }
  const written = (call: () => Promise<unknown>) => async () => {
    if (connection?.blocked()) return false
    await call()
    await readAfterChange()
    return true
  }

  // Read again goes with its notice once the report is read, which would leave focus on nothing:
  // the status, the first of the report's controls, takes it instead.
  const readAgain = async () => {
    await readAfterChange()
    if (document.activeElement === null || document.activeElement === document.body) {
      detailTop.current?.querySelector<HTMLElement>('[aria-label="Status"]')?.focus()
    }
  }

  return (
    <div ref={detailTop} className="contents">
      {staleProblem && (
        <Banner title="Your change was saved, but what is shown here is from before it" description={staleProblem}
          action={{ label: 'Read again', onSelect: () => void readAgain() }} />
      )}
      <SettingsGroup title="Report">
        <SettingRow title="Status" description={`The reporter sees each change they can tell apart, with your name.${reporterStatus === undefined ? '' : ` They read this as “${reporterStatus}”.`}`}>
          <Select aria-label="Status" value={shownStatus} onValueChange={(status) => void changeStatus(status)}
            options={FEEDBACK_REPORT_STATUSES.map((status) => {
              const forReporter = reporterReads(status)
              return { id: status, label: forReporter === undefined ? ADMIN_FEEDBACK_STATUS_NAMES[status] : `${ADMIN_FEEDBACK_STATUS_NAMES[status]} (the reporter reads “${forReporter}”)` }
            })} />
        </SettingRow>
        <SettingRow title="Priority" description="Only admins see it, and setting it adds nothing to the thread.">
          <Select aria-label="Priority" value={shownPriority} onValueChange={(priority) => void changePriority(priority === NO_PRIORITY ? null : priority)}
            options={[{ id: NO_PRIORITY, label: 'No priority' }, ...FEEDBACK_REPORT_PRIORITIES.map((id) => ({ id, label: FEEDBACK_PRIORITY_NAMES[id] }))]} />
        </SettingRow>
        <SettingRow title="Assignee" description="The admin who has taken the report.">
          <ReportAssignee assignee={report.assignee} me={me}
            onClaim={(takeOverFrom) => changeAssignee(() => (takeOverFrom === undefined ? admin.claimFeedbackReport(report.id) : admin.claimFeedbackReport(report.id, { takeOverFrom })))}
            onRelease={() => changeAssignee(() => admin.releaseFeedbackReport(report.id))} />
        </SettingRow>
      </SettingsGroup>
      {settingProblem && <p role="alert" className="-mt-8 px-5 text-sm text-kumo-danger">{settingProblem}</p>}
      <SettingsGroup title="Thread" plain>
        <FeedbackThread forAdmins report={report} entries={report.entries} readImage={(imageId) => admin.readFeedbackReportImage(report.id, imageId)}>
          <ReportComposer
            entries={report.entries}
            onAdd={async (text, visibility) => {
              // What is being sent is not a draft to come back to, unless it is not sent after all.
              const settle = drafts?.sending(report.id, { text, visibility })
              try {
                const sent = await written(() => admin.addFeedbackReportEntry(report.id, text, visibility))()
                settle?.({ sent })
                return sent
              } catch (error) {
                settle?.({ sent: false, problem: messageOf(error) })
                throw error
              }
            }}
            // Come back to while an entry is on its way, the composer shows it being sent.
            draft={drafts && {
              initial: drafts.of(report.id) ?? drafts.sendingOf(report.id)?.draft,
              sending: onItsWay && { text: onItsWay.draft.text, settled: onItsWay.settled },
              onChange: (draft) => drafts.keep(report.id, draft),
            }}
          />
        </FeedbackThread>
      </SettingsGroup>
      <SettingsGroup title="Access given with this report">
        <p className="py-4 text-base text-kumo-default">
          {report.grant === undefined
            ? 'The reporter gave no access to content with this report.'
            : `${GRANT_SCOPE_NAMES[report.grant.scope]}, ${grantStanding(report.grant, Date.now())}. As the workspace last said: the workspace decides when you ask for content.`}
        </p>
      </SettingsGroup>
      <SettingsGroup title="Where the reporter was">
        <>
          <SettingRow
            title={report.reporter.name}
            description={(
              <>
                <Mono>{report.reporter.id}</Mono>
                {cutShort(report.reporter.id) && <span className="mt-1 block">Their id is too long for a report to keep whole, so this one opens no account. Find theirs among the people, by name.</span>}
              </>
            )}
          >
            {onInspect && !cutShort(report.reporter.id) && (
              <LinkButton href={inspectHref?.({ user: report.reporter.id }, report)} onClick={() => onInspect({ user: report.reporter.id }, report)} className={WAY_OUT}>
                Open account
              </LinkButton>
            )}
            {onFindAccount && cutShort(report.reporter.id) && <LinkButton href={findAccountHref} onClick={onFindAccount} className={WAY_OUT}>Find account</LinkButton>}
          </SettingRow>
          <SettingRow title="Workspace" description={workspaceId === undefined ? 'None: filed outside a workspace' : <Mono>{workspaceId}</Mono>}>
            {workspaceId !== undefined && onInspect && (
              <LinkButton href={inspectHref?.({ workspace: workspaceId }, report)} onClick={() => onInspect({ workspace: workspaceId }, report)} className={WAY_OUT}>
                Inspect workspace
              </LinkButton>
            )}
            {workspaceId !== undefined && onShowWorkspaceAudit && (
              <LinkButton href={workspaceAuditHref?.(workspaceId)} onClick={() => onShowWorkspaceAudit(workspaceId)} className={WAY_OUT}>
                Audit records
              </LinkButton>
            )}
          </SettingRow>
          {chatId !== undefined && <SettingRow title="Chat" description={<Mono>{chatId}</Mono>} />}
          {gadgetId !== undefined && <SettingRow title="Gadget" description={<Mono>{gadgetId}</Mono>} />}
          {appVersion !== undefined && <SettingRow title="App version" description={<Mono>{appVersion}</Mono>} />}
        </>
      </SettingsGroup>
      <SettingsGroup title="Links">
        <ReportLinks links={report.links} stale={staleProblem !== undefined} onSave={(links) => written(() => admin.setFeedbackReportLinks(report.id, links))()} />
      </SettingsGroup>
    </div>
  )
}
