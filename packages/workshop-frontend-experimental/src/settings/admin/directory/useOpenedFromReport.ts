import { useEffect, useState } from 'react'
import type { AdminFeedbackReport } from '@gadgets/workshop-shared/api'
import type { AdminCapability } from '../AdminContext'
import type { InspectTarget } from './inspectTarget'

/** Whether a feedback report is a way into `target`: its reporter's account, or the workspace it names. */
export const reportIsAbout = (report: AdminFeedbackReport, target: InspectTarget) =>
  'user' in target ? report.reporter.id === target.user : report.context.workspaceId === target.workspace

/**
 * The feedback report an account or a workspace was opened from, by the id its address keeps
 * (`reportId`): the one in hand (`known`) where the way from it was taken in this tab, and else
 * read from the server, as in another tab or after a reload, where only the address is left.
 * `settled` once there is no more to wait for. A report that cannot be read, as one deleted
 * since, is none.
 */
export const useOpenedFromReport = (admin: AdminCapability, reportId: string | undefined, known: AdminFeedbackReport | undefined): { report?: AdminFeedbackReport; settled: boolean } => {
  const held = known?.id === reportId ? known : undefined
  const [read, setRead] = useState<{ id: string; report?: AdminFeedbackReport }>()

  useEffect(() => {
    if (reportId === undefined || held) return
    let current = true
    admin.getFeedbackReport(reportId).then(
      (report) => {
        if (current) setRead({ id: reportId, report })
      },
      () => {
        if (current) setRead({ id: reportId })
      },
    )
    return () => {
      current = false
    }
  }, [admin, reportId, held])

  if (reportId === undefined) return { settled: true }
  if (held) return { report: held, settled: true }
  return read?.id === reportId ? { report: read.report, settled: true } : { settled: false }
}
