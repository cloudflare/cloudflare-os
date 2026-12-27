import type { WorkspaceMetadata } from '@gadgets/workshop-shared/api'

/**
 * What the reporter holds on the workspace a report is about: they own it, they can edit it and
 * may let admins read it, or neither.
 */
export type ReportWorkspaceAccess = 'owner' | 'edit' | 'view'

/**
 * What the user holds on a workspace, from what is known of it. A collaborator who can edit it
 * (any whose role is not "use": a role not recorded is "build") may let admins read it unless
 * only its owner adds people to it. A workspace not read yet counts as 'view'. A listing of
 * workspaces never says that only the owner adds people: the workspace says so when the grant
 * is asked for.
 */
export const reportWorkspaceAccess = (
  workspace: Pick<WorkspaceMetadata, 'owner' | 'role' | 'ownerInvitesOnly'> | null | undefined,
): ReportWorkspaceAccess => {
  if (workspace == null) return 'view'
  if (!workspace.owner) return 'owner'
  return workspace.role !== 'use' && !workspace.ownerInvitesOnly ? 'edit' : 'view'
}
