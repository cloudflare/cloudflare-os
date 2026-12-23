import {
  ADMIN_GRANT_METHODS,
  ADMIN_SETTING_METHODS,
  ADMIN_USER_METHODS,
  ADMIN_WORKSPACE_METHODS,
  ADMIN_WRITE_ACTIONS,
  type AdminAccessExposure,
  type AdminAuditKind,
  type AdminAuditRecord,
} from '@gadgets/workshop-shared/api'

/** A method an audit record can name, which the Audit tab can filter by. */
export type AuditMethod = AdminAuditRecord['method']

/** The methods that file a request, which may still be pending: one to read a workspace's content,
 * or one to transfer it. */
const REQUEST_METHODS: readonly AuditMethod[] = ['requestContentAccess', 'requestOwnershipTransfer']

/** Whether `record` files a request, which may still be pending. */
export const filesRequest = (record: AdminAuditRecord): record is Extract<AdminAuditRecord, { kind: 'grant' }> =>
  record.kind === 'grant' && REQUEST_METHODS.includes(record.method)

/** The kinds of record, as the filter lists them. */
export const AUDIT_KINDS: readonly AdminAuditKind[] = ['workspace', 'user', 'write', 'grant', 'setting']

/**
 * The user `record` targets, as the owner filter matches them: the owner of the workspace a call was
 * made into or a write was made to, or the user whose account a call was made into. Undefined for a
 * workspace whose owner is not known and for a setting change, which reaches every user.
 */
export const targetUserOf = (record: AdminAuditRecord): string | undefined => {
  if (record.kind === 'setting') return undefined
  return (record.kind === 'user' ? record.userId : record.workspaceOwner) || undefined
}

/** What an admin's call can have exposed, as the filter lists them. */
export const AUDIT_EXPOSURES: readonly AdminAccessExposure[] = ['content', 'metadata']

/**
 * The Audit tab's filters, kept in the admin page's URL as search parameters of these names, so a
 * filtered view can be linked. Each is passed to AdminApi.listAdminAudit() as is.
 */
export type AuditFilter = {
  /** Only this admin's records, by canonical user id. */
  admin?: string
  /** Only records of calls to this method, or of writes of this action. */
  method?: AuditMethod
  /** Only records of this kind. */
  kind?: AdminAuditKind
  /** Only records of access to, or a write to, this workspace, by id. */
  workspace?: string
  /** Only records about this user's data: access to, or a write to, the workspaces they own, and
   * access to their account, by canonical user id. */
  owner?: string
  /** Only records of calls whose answer exposed this: content, which only a call into a workspace
   * can, or metadata alone, as every call into a user's account does. */
  exposed?: AdminAccessExposure
  /** Only the requests to read a workspace's content that are still pending, which an admin can
   * approve or deny. */
  pending?: true
}

/**
 * The methods the Audit tab offers as filters, grouped as its Action filter lists them. A workspace's
 * view and a user account's share method names (describe, say), and a filter by one lists both
 * views' calls to it, so their methods are one group that names each once.
 */
export const AUDIT_METHOD_GROUPS: { label: string; methods: readonly AuditMethod[] }[] = [
  { label: 'Inspection calls', methods: [...new Set([...ADMIN_WORKSPACE_METHODS, ...ADMIN_USER_METHODS])] },
  { label: 'Workspace writes', methods: ADMIN_WRITE_ACTIONS },
  { label: 'Grants and transfers', methods: ADMIN_GRANT_METHODS },
  { label: 'Settings changes', methods: ADMIN_SETTING_METHODS },
]

const isAuditMethod = (value: unknown): value is AuditMethod =>
  AUDIT_METHOD_GROUPS.some(({ methods }) => (methods as readonly unknown[]).includes(value))

const isAuditKind = (value: unknown): value is AdminAuditKind =>
  (AUDIT_KINDS as readonly unknown[]).includes(value)

const isAuditExposure = (value: unknown): value is AdminAccessExposure =>
  (AUDIT_EXPOSURES as readonly unknown[]).includes(value)

const text = (value: unknown) => typeof value === 'string' && value !== '' ? value : undefined

/** The audit filters `search` holds, leaving out any that is malformed. */
export const auditFilterOf = (search: Record<string, unknown>): AuditFilter => {
  const filter: AuditFilter = {}
  const admin = text(search.admin)
  if (admin !== undefined) filter.admin = admin
  if (isAuditMethod(search.method)) filter.method = search.method
  if (isAuditKind(search.kind)) filter.kind = search.kind
  const workspace = text(search.workspace)
  if (workspace !== undefined) filter.workspace = workspace
  const owner = text(search.owner)
  if (owner !== undefined) filter.owner = owner
  if (isAuditExposure(search.exposed)) filter.exposed = search.exposed
  if (search.pending === true) filter.pending = true
  return filter
}

/**
 * `filter` with Pending requests only set. A pending request's records are its
 * `requestContentAccess` grant records, which expose nothing: an Exposed choice, or a Kind or an
 * Action they do not have, would leave the queue empty, so those go, and the other filters stay.
 */
export const withPendingRequests = (filter: AuditFilter): AuditFilter => {
  const { kind, method, exposed, ...kept } = filter
  return {
    ...kept,
    ...(kind === 'grant' && { kind }),
    ...(method !== undefined && REQUEST_METHODS.includes(method) && { method }),
    pending: true,
  }
}

/**
 * `filter` without Pending requests only when another of its filters rules out every request
 * record: an Exposed choice, or a Kind or an Action a request's record does not have. The queue
 * would otherwise look empty while requests wait.
 */
export const withoutUnmatchedPending = (filter: AuditFilter): AuditFilter =>
  filter.pending && (filter.exposed !== undefined ||
      (filter.kind !== undefined && filter.kind !== 'grant') ||
      (filter.method !== undefined && !REQUEST_METHODS.includes(filter.method)))
    ? { ...filter, pending: undefined }
    : filter

/** Whether any filter is set. */
export const isFiltered = (filter: AuditFilter) => Object.values(filter).some((value) => value !== undefined)
