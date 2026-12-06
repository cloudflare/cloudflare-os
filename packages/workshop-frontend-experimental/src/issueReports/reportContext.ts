import type { IssueReportContext, WorkpieceId } from '@gadgets/workshop-shared/api'
import { entryScriptOf } from '@/rpc/versionChecks'

/**
 * Where the user was when they chose Report issue, as what offered it knows it. Ids only: what
 * filing does to a workspace opens its own session.
 */
export type ReportIssueContext = {
  /**
   * The workspace it was offered in. Absent outside one. `owned` decides only what the dialog
   * offers: the server decides who may give a grant. `title` is what the dialog shows the report
   * is about; neither is sent.
   */
  workspace?: { id: string; owned: boolean; title?: string }
  /** The chat that is open. */
  chatId?: number
  /** The gadget that is open. */
  gadgetId?: WorkpieceId
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** Where the user was when they opened Issues from their own menu: what a report filed from
     * that page is about. */
    reportFrom?: ReportIssueContext
  }
}

/** What a report is filed about, as the dialog names it: the workspace, then what was open in it. */
export const aboutText = ({ workspace, chatId, gadgetId }: ReportIssueContext): string | undefined =>
  workspace && [
    workspace.title || 'A workspace',
    chatId !== undefined && 'its open chat',
    gadgetId !== undefined && 'its gadget',
  ].filter(Boolean).join(', ')

/**
 * Where the reporter was, as a report is filed with it: the ids the context holds and the version
 * of the app. A key with nothing to send is absent, and `owned` stays on the client.
 */
export const issueReportContext = (context: ReportIssueContext, appVersion: string | undefined): IssueReportContext => ({
  ...(context.workspace !== undefined && { workspaceId: context.workspace.id }),
  ...(context.chatId !== undefined && { chatId: context.chatId }),
  ...(context.gadgetId !== undefined && { gadgetId: context.gadgetId }),
  ...(appVersion !== undefined && { appVersion }),
})

/**
 * The version a report is filed with: this page's build, by its entry script, then the backend it
 * is connected to. The two differ in a tab that outlived a deployment, and a fault in the page is
 * the build's. Either is left out where it is not known.
 */
export const reportAppVersion = (backendVersion: string | undefined, page: Document = document): string | undefined => {
  const parts = [entryScriptOf(page), backendVersion].filter((part) => part !== undefined)
  return parts.length > 0 ? parts.join(' @ ') : undefined
}

/**
 * The grants the dialog offers in `context`, where the deployment lets content be read
 * (`ServerConfig.adminContentGrants`): this workspace's for its owner, and all of the user's
 * workspaces outside a workspace or in one they own. A collaborator is offered neither, as a
 * grant for their own workspaces would not cover the one they report from.
 */
export const reportOffers = (context: ReportIssueContext, contentGrants: boolean) => ({
  workspace: contentGrants && context.workspace?.owned === true,
  account: contentGrants && (context.workspace === undefined || context.workspace.owned),
})
