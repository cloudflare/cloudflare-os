import type { FeedbackReportContext, WorkpieceId, WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import type { ReportAccessOffers } from '@/blocks/ReportFeedbackDialog'
import { entryScriptOf } from '@/rpc/versionChecks'

/**
 * What the viewer is to a workspace, as far as giving admins its content goes: its owner, someone
 * who can edit it, or anyone else, who cannot give it.
 */
export type ReportWorkspaceAccess = 'owner' | 'edit' | 'view'

/**
 * What the viewer is to `workspace`, from its metadata or its entry in their list: its owner
 * where it names none, an editor where they build in it and it is not one only its owner adds
 * people to (`ownerInvitesOnly`), and otherwise a viewer, as they are of one that is not read yet,
 * so that no grant is promised that would not be tried.
 */
export const reportAccessOf = (workspace: Pick<WorkspaceMetadata, 'owner' | 'role' | 'ownerInvitesOnly'> | undefined): ReportWorkspaceAccess => {
  if (workspace === undefined) return 'view'
  if (workspace.owner === undefined) return 'owner'
  return workspace.role !== 'use' && workspace.ownerInvitesOnly !== true ? 'edit' : 'view'
}

/**
 * Where the user was when they chose Report feedback, as what offered it knows it. Ids only: what
 * filing does to a workspace opens its own session.
 */
export type ReportFeedbackContext = {
  /**
   * The workspace it was offered in. Absent outside one. `access` decides only what the dialog
   * says of its content and which grant is asked for: the server decides who may give one.
   * `title` is what the dialog shows the report is about; neither is sent.
   */
  workspace?: { id: string; access: ReportWorkspaceAccess; title?: string }
  /** The chat that is open. */
  chatId?: number
  /** The gadget that is open. */
  gadgetId?: WorkpieceId
}

declare module '@tanstack/react-router' {
  interface HistoryState {
    /** Where the user was when they opened Feedback from their own menu: what a report filed from
     * that page is about. */
    reportFrom?: ReportFeedbackContext
  }
}

/** What a report is filed about, as the dialog names it: the workspace, then what was open in it. */
export const aboutText = ({ workspace, chatId, gadgetId }: ReportFeedbackContext): string | undefined =>
  workspace && [
    workspace.title || 'A workspace',
    chatId !== undefined && 'its open chat',
    gadgetId !== undefined && 'its gadget',
  ].filter(Boolean).join(', ')

/**
 * Where the reporter was, as a report is filed with it: the ids the context holds and the version
 * of the app. A key with nothing to send is absent, and `access` stays on the client.
 */
export const feedbackReportContext = (context: ReportFeedbackContext, appVersion: string | undefined): FeedbackReportContext => ({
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
 * What a report filed from `context` gives admins of content, where the deployment lets content be
 * read (`ServerConfig.adminContentGrants`), and nothing where it does not. A workspace's content
 * is given by its owner or an editor and is out of reach of anyone else. All of the user's
 * workspaces are offered outside a workspace and to the owner of the one reported from: an
 * editor's own would not cover it.
 */
export const reportOffers = (context: ReportFeedbackContext, contentGrants: boolean): ReportAccessOffers => {
  const access = context.workspace?.access
  if (!contentGrants) return { workspace: 'none', account: false }
  return {
    workspace: access === undefined ? 'none' : access === 'view' ? 'unavailable' : 'given',
    account: access === undefined || access === 'owner',
  }
}
