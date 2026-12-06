import {
  getIssueReportErrorCode,
  ISSUE_REPORT_ERROR_CODES,
  type AuthenticatedApi,
  type OwnIssueReport,
  type Overseer,
} from '@gadgets/workshop-shared/api'
import type { ReportDraft } from '@/blocks/ReportIssueDialog'
import { issueReportContext, type ReportIssueContext } from './reportContext'

/** What filing a report calls on: the API, and the workspace it opens to give that workspace's grant. */
export type FilingApi = Pick<AuthenticatedApi, 'submitIssueReport' | 'addIssueReportImage' | 'grantAccountAdminAccess'> & {
  openWorkspace(workspaceId: string): Pick<Overseer, 'grantAdminAccess'> & Disposable
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

// What a grant is called where its failure is said.
const GRANT_NAMES = {
  workspace: 'Access to this workspace’s content',
  account: 'Access to the content of all your workspaces',
}

/**
 * Files `draft` from `context`, then its images one at a time, each streamed with its length, then
 * the grant it gives, on the workspace's promise so that the call travels with the one that opens
 * it. Rejects only when the report itself is not filed. Nothing after that is tried twice, and
 * nothing stops what comes after it: what failed is said in `failures`, a line each.
 *
 * The chat or the gadget the context names can be gone by the time it is sent (deleted since, or
 * named by a link), which the server refuses as `contextNotFound`: the report is then filed for
 * the workspace alone, as the draft has nothing that takes either out.
 */
export const fileIssueReport = async (api: FilingApi, context: ReportIssueContext, draft: ReportDraft, appVersion: string | undefined): Promise<{ report: OwnIssueReport; failures: string[] }> => {
  const file = (where: ReportIssueContext) => api.submitIssueReport({ text: draft.text, priority: draft.priority, context: issueReportContext(where, appVersion) })
  const report = await file(context).catch((error: unknown) => {
    const named = context.chatId !== undefined || context.gadgetId !== undefined
    if (!named || getIssueReportErrorCode(error) !== ISSUE_REPORT_ERROR_CODES.contextNotFound) throw error
    return file({ workspace: context.workspace })
  })
  const failures: string[] = []
  for (const image of draft.images) {
    try {
      await api.addIssueReportImage(report.id, image.blob.stream(), image.blob.size)
    } catch (error) {
      failures.push(`${image.name}: ${messageOf(error)}`)
    }
  }
  if (draft.access !== 'metadata') {
    try {
      if (draft.access === 'account') {
        await api.grantAccountAdminAccess({ reportId: report.id })
      } else if (context.workspace !== undefined) {
        const workspace = api.openWorkspace(context.workspace.id)
        try {
          await workspace.grantAdminAccess({ reportId: report.id })
        } finally {
          workspace[Symbol.dispose]()
        }
      }
    } catch (error) {
      failures.push(`${GRANT_NAMES[draft.access]}: ${messageOf(error)}`)
    }
  }
  return { report, failures }
}
