import { useEffect, useState } from 'react'
import { FEEDBACK_REPORT_ERROR_CODES, getFeedbackReportErrorCode, type AdminFeedbackReport } from '@gadgets/workshop-shared/api'
import { messageOf } from '../../useAttempt'
import type { AdminCapability } from '../AdminContext'
import type { InspectTarget } from './inspectTarget'

/** Whether a feedback report is a way into `target`: its reporter's account, or the workspace it names. */
export const reportIsAbout = (report: AdminFeedbackReport, target: InspectTarget) =>
  'user' in target ? report.reporter.id === target.user : report.context.workspaceId === target.workspace

/**
 * The feedback report an account or a workspace was opened from, by the id its address keeps
 * (`reportId`): the one in hand (`known`) where the way from it was taken in this tab, and else
 * read from the server, as in another tab or after a reload, where only the address is left.
 * `settled` once there is no more to wait for. A report the deployment says is not there, as
 * one deleted since, is none. One that could not be read for another reason is none either, so
 * that what it was opened from can still be looked into, but says why (`failure`) with the way
 * to read it again (`retry`): it may hold the only grant to read under. `retry` reads it again
 * though it is in hand too, for the grant it shows as it is now: one for all the reporter's
 * workspaces is renewed without the workspace hearing of it. A read again that fails so leaves
 * the report as it was last read, beside why: what is being read under it is not put away for a
 * failure that may pass, and the server checks the grant on each read. One the deployment has
 * said is gone stays none through such a failure, in hand or not. While `paused`, which is
 * between connections, nothing is read: what was read stays, and the next connection's
 * capability reads it again.
 */
export const useOpenedFromReport = (
  admin: AdminCapability, reportId: string | undefined, known: AdminFeedbackReport | undefined, paused = false,
): { report?: AdminFeedbackReport; settled: boolean; failure?: string; retry: () => void } => {
  const held = known?.id === reportId ? known : undefined
  const [read, setRead] = useState<{ id: string; report?: AdminFeedbackReport; failure?: string }>()
  const [attempts, setAttempts] = useState(0)
  const retry = () => setAttempts((count) => count + 1)

  useEffect(() => {
    // The one in hand does until it is asked for again.
    if (reportId === undefined || (held && attempts === 0) || paused) return
    let current = true
    admin.getFeedbackReport(reportId).then(
      (report) => {
        if (current) setRead({ id: reportId, report })
      },
      (error: unknown) => {
        if (!current) return
        const code = getFeedbackReportErrorCode(error)
        const gone = code === FEEDBACK_REPORT_ERROR_CODES.notFound || code === FEEDBACK_REPORT_ERROR_CODES.off
        // A failure that may pass leaves the report as it last stood: as the server last said
        // of it, none included, and as the one in hand only until the server has said anything.
        setRead((last) => ({ id: reportId, ...(!gone && { failure: messageOf(error), report: last?.id === reportId ? last.report : held }) }))
      },
    )
    return () => {
      current = false
    }
  }, [admin, reportId, held, paused, attempts])

  if (reportId === undefined) return { settled: true, retry }
  // What was read since stands over the one in hand, which is what it was when it was last shown.
  if (read?.id === reportId) return { report: read.report, settled: true, failure: read.failure, retry }
  return held ? { report: held, settled: true, retry } : { settled: false, retry }
}
