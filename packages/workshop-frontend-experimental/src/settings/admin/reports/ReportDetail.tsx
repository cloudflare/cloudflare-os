import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from 'react'
import {
  getIssueReportErrorCode,
  ISSUE_REPORT_ERROR_CODES,
  ISSUE_REPORT_STATUSES,
  type AdminIssueReport,
  type IssueReportEntry,
  type IssueReportStatus,
  type NamedUser,
} from '@gadgets/workshop-shared/api'
import { ADMIN_ISSUE_STATUS_NAMES, ISSUE_PRIORITY_NAMES, reporterReads } from '@/blocks/issueLabels'
import { IssueThread } from '@/blocks/IssueThread'
import { ReportAssignee } from '@/blocks/ReportAssignee'
import { ReportComposer } from '@/blocks/ReportComposer'
import { ReportLinks } from '@/blocks/ReportLinks'
import { Banner, Button, LinkButton, Select, SettingRow, SettingsGroup } from '@gadgets/ui'
import { useConnectionNotice } from '@/rpc/ConnectionNoticeContext'
import { messageOf } from '../../useAttempt'
import type { AdminCapability } from '../AdminContext'
import { GRANT_SCOPE_NAMES, grantStanding } from './reportGrant'

type Opened = AdminIssueReport & { entries: IssueReportEntry[] }

const Mono = ({ children }: { children: ReactNode }) => <span className="font-mono text-sm break-all">{children}</span>

/**
 * One issue report as the admins work it: its whole thread, admins-only entries included, where
 * an admin writes a note or a reply; its status, saying what the reporter reads where that is not
 * what the admins read; who holds it; its links; its images, read through the admin capability;
 * the grant given with it; where its reporter was, with the way to the workspace's records in the
 * Audit part (`onShowWorkspaceAudit`). It is read again after each change, so what is shown is what
 * the server holds, and `onRead` is told each time. Whoever renders it keys it by the report.
 */
export const ReportDetail = ({ admin, reportId, me, onRead, onShowWorkspaceAudit, workspaceAuditHref }: {
  admin: AdminCapability
  reportId: string
  /** The admin reading it, once known. */
  me: NamedUser | undefined
  onRead: (report: AdminIssueReport) => void
  onShowWorkspaceAudit?: (workspaceId: string) => void
  /** That part's address, so that it opens in another tab and a draft here stays. */
  workspaceAuditHref?: (workspaceId: string) => string
}) => {
  const connection = useConnectionNotice()
  const [open, setOpen] = useState<{ report: Opened } | { problem: string }>()
  // The status being set, which the select shows until the report is read again.
  const [pendingStatus, setPendingStatus] = useState<IssueReportStatus>()
  const [statusProblem, setStatusProblem] = useState<string>()
  // Why the report could not be read again after a change that went through.
  const [staleProblem, setStaleProblem] = useState<string>()
  // Counts the reads begun, so that only the latest one's answer is shown.
  const reads = useRef(0)
  const detailTop = useRef<HTMLDivElement>(null)

  // Resolves whether this read was the latest one when it answered: a read a later one overtook
  // shows nothing, and neither its answer nor its failure says anything of the report.
  const read = async (): Promise<boolean> => {
    const mine = ++reads.current
    let report: Awaited<ReturnType<typeof admin.getIssueReport>>
    try {
      report = await admin.getIssueReport(reportId)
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

  const changeStatus = async (status: IssueReportStatus) => {
    if (status === report.status || pendingStatus !== undefined || connection?.blocked()) return
    setPendingStatus(status)
    setStatusProblem(undefined)
    try {
      await admin.setIssueReportStatus(report.id, status)
      await readAfterChange()
    } catch (error) {
      setStatusProblem(`Couldn’t set the status: ${messageOf(error)}`)
    } finally {
      setPendingStatus(undefined)
    }
  }
  // A claim refused because another admin holds the report reads it again, so that the holder
  // shown, and the one a take-over is next asked about, is the one the server has.
  const changeAssignee = async (change: () => Promise<unknown>) => {
    if (connection?.blocked()) return
    try {
      await change()
    } catch (error) {
      if (getIssueReportErrorCode(error) === ISSUE_REPORT_ERROR_CODES.assigned) await read().catch(() => {})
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
        <SettingRow title="Status" description={`${ISSUE_PRIORITY_NAMES[report.priority]} priority. The reporter sees each change they can tell apart, with your name.${reporterStatus === undefined ? '' : ` They read this as “${reporterStatus}”.`}`}>
          <Select aria-label="Status" value={shownStatus} onValueChange={(status) => void changeStatus(status)}
            options={ISSUE_REPORT_STATUSES.map((status) => {
              const forReporter = reporterReads(status)
              return { id: status, label: forReporter === undefined ? ADMIN_ISSUE_STATUS_NAMES[status] : `${ADMIN_ISSUE_STATUS_NAMES[status]} (the reporter reads “${forReporter}”)` }
            })} />
        </SettingRow>
        <SettingRow title="Assignee" description="The admin who has taken the report.">
          <ReportAssignee assignee={report.assignee} me={me}
            onClaim={(takeOverFrom) => changeAssignee(() => (takeOverFrom === undefined ? admin.claimIssueReport(report.id) : admin.claimIssueReport(report.id, { takeOverFrom })))}
            onRelease={() => changeAssignee(() => admin.releaseIssueReport(report.id))} />
        </SettingRow>
      </SettingsGroup>
      {statusProblem && <p role="alert" className="-mt-8 px-5 text-sm text-kumo-danger">{statusProblem}</p>}
      <SettingsGroup title="Thread" plain>
        <IssueThread forAdmins report={report} entries={report.entries} readImage={(imageId) => admin.readIssueReportImage(report.id, imageId)}>
          <ReportComposer entries={report.entries} onAdd={(text, visibility) => written(() => admin.addIssueReportEntry(report.id, text, visibility))()} />
        </IssueThread>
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
          <SettingRow title="Reporter" description={<Mono>{report.reporter.id}</Mono>}><span className="text-base">{report.reporter.name}</span></SettingRow>
          <SettingRow title="Workspace" description={workspaceId === undefined ? 'None: filed outside a workspace' : <Mono>{workspaceId}</Mono>}>
            {workspaceId !== undefined && onShowWorkspaceAudit && (
              <LinkButton href={workspaceAuditHref?.(workspaceId)} onClick={() => onShowWorkspaceAudit(workspaceId)} className="inline-flex h-(--control-size) items-center rounded-full px-(--control-pad) font-medium text-kumo-default ring-1 ring-kumo-line hover:bg-kumo-tint">
                See in the Audit log
              </LinkButton>
            )}
          </SettingRow>
          {chatId !== undefined && <SettingRow title="Chat" description={<Mono>{chatId}</Mono>} />}
          {gadgetId !== undefined && <SettingRow title="Gadget" description={<Mono>{gadgetId}</Mono>} />}
          {appVersion !== undefined && <SettingRow title="App version" description={<Mono>{appVersion}</Mono>} />}
        </>
      </SettingsGroup>
      <SettingsGroup title="Links">
        <ReportLinks links={report.links} stale={staleProblem !== undefined} onSave={(links) => written(() => admin.setIssueReportLinks(report.id, links))()} />
      </SettingsGroup>
    </div>
  )
}
