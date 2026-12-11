import { isAdminWorkspaceAccess, type AdminSettingsView } from '@gadgets/workshop-shared/api'

/** The deployment settings the admin Audit tab shows and changes: the access level and retention,
 * and whether the signed-in admin is a super admin, who alone approves a content access request.
 * `superAdmin` is absent from a backend older than super admins, which lets any admin but the
 * requester approve. */
export type AuditSettings = Pick<AdminSettingsView, 'adminWorkspaceAccess' | 'adminAuditRetentionDays'> &
  Partial<Pick<AdminSettingsView, 'superAdmin'>>

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

/**
 * The audit settings a settings view carries, or null when it lacks them or holds them malformed.
 * A backend older than the admin audit log sends neither, and has none of the methods the Audit
 * tab calls either, so null means the deployment has no Audit tab yet. A `superAdmin` that is not a
 * boolean is left out, as an older backend leaves it.
 */
export const auditSettingsOf = (view: Partial<AuditSettings>): AuditSettings | null => {
  const access: unknown = view.adminWorkspaceAccess
  const retention: unknown = view.adminAuditRetentionDays
  if (!isRecord(access) || !isRecord(retention)) return null
  if (![access.effective, access.chosen, access.max].every(isAdminWorkspaceAccess)) return null
  if (![retention.effective, retention.chosen, retention.min].every((days) => typeof days === 'number')) {
    return null
  }
  return {
    adminWorkspaceAccess: view.adminWorkspaceAccess!,
    adminAuditRetentionDays: view.adminAuditRetentionDays!,
    ...(typeof view.superAdmin === 'boolean' && { superAdmin: view.superAdmin }),
  }
}
