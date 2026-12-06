import type { AdminAccessGrant, AuthenticatedApi, FeedbackReportGrant, Overseer } from '@gadgets/workshop-shared/api'

/** What a grant shown with a report is changed by: the account's methods, and the workspace a workspace's grant is in. */
export type GrantApi = Pick<AuthenticatedApi, 'grantAccountAdminAccess' | 'revokeAccountAdminAccess'> & {
  openWorkspace(workspaceId: string): Pick<Overseer, 'getAdminGrant' | 'grantAdminAccess' | 'revokeAdminAccess'> & Disposable
}

/** What can be done to a grant from where it is shown: renew or end a live one, give an ended one again. */
export type GrantChange = 'renew' | 'end' | 'give'

const isLive = (grant: AdminAccessGrant, now = Date.now()) => grant.revokedAt === undefined && grant.expiresAt.getTime() > now

/**
 * Makes `change` to `grant`, a copy a report or the account shows. The account-wide grant is one
 * record in the account, renewed, ended or given again there. A workspace's grant is one record in
 * the workspace, which every report it was given with shows, so ending it from one ends it on all
 * of them. The copy can show a grant the workspace has since replaced, so Renew and End read the
 * workspace's grant first and change nothing unless it is the one shown; Renew of one that has
 * ended sends its end again, which is how a copy that missed it is put right. Give again links
 * `report`, the report the grant was shown with, to the grant then given. Each call on a
 * workspace travels with the one that opens it, which is let go of after.
 */
export const changeGrant = async (api: GrantApi, grant: FeedbackReportGrant, change: GrantChange, report?: { id: string; workspaceId?: string }): Promise<void> => {
  if (grant.scope === 'account') {
    if (change === 'end') await api.revokeAccountAdminAccess()
    else await api.grantAccountAdminAccess(change === 'give' ? { reportId: report?.id } : undefined)
    return
  }
  if (report?.workspaceId === undefined) return
  const workspace = api.openWorkspace(report.workspaceId)
  try {
    if (change === 'give') {
      await workspace.grantAdminAccess({ reportId: report.id })
      return
    }
    const current = await workspace.getAdminGrant()
    if (current?.id !== grant.id) return
    // Renewed with the report, so that a grant that ended after it was read is given again linked to it.
    if (change === 'renew' && isLive(current)) await workspace.grantAdminAccess({ reportId: report.id })
    else await workspace.revokeAdminAccess()
  } finally {
    workspace[Symbol.dispose]()
  }
}
