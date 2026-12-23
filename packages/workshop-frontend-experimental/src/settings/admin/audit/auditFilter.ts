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

/** A method an audit record can name, which the log can be narrowed to. */
export type AuditMethod = AdminAuditRecord['method']

/** The methods that file a request, which may still be pending: one to read a workspace's content,
 * or one to transfer it. */
const REQUEST_METHODS: readonly AuditMethod[] = ['requestContentAccess', 'requestOwnershipTransfer']

/** Whether `record` files a request, which may still be pending. */
export const filesRequest = (record: AdminAuditRecord): record is Extract<AdminAuditRecord, { kind: 'grant' }> =>
  record.kind === 'grant' && REQUEST_METHODS.includes(record.method)

/** The kinds of record, in the order the filter lists them. */
export const AUDIT_KINDS: readonly AdminAuditKind[] = ['workspace', 'user', 'write', 'grant', 'setting']

/** What an admin's call can have exposed, in the order the filter lists them. */
export const AUDIT_EXPOSURES: readonly AdminAccessExposure[] = ['content', 'metadata']

/**
 * What the audit log is narrowed to, each passed to `AdminApi.listAdminAudit()` as it is. Kept in
 * the settings' address beside the part (`?section=admin-audit&kind=grant`), under the names
 * main's Audit tab has them by in its own, so that a narrowed log can be linked, lasts a reload,
 * and a link to main's arrives narrowed the same way (`auditFilterOf`).
 */
export type AuditFilter = {
  /** Only this admin's records, by canonical user id. */
  admin?: string
  /** Only records of calls to this method. */
  method?: AuditMethod
  /** Only records of this kind. */
  kind?: AdminAuditKind
  /** Only records of calls into this workspace, by id. */
  workspace?: string
  /**
   * Only records of calls that reached this user's data: the workspaces they own and their
   * account, by canonical user id.
   */
  owner?: string
  /**
   * Only records of calls whose answer exposed this: content, which only a call into a workspace
   * can, or metadata alone, as every call into a user's account does.
   */
  exposed?: AdminAccessExposure
  /** Only the requests to read a workspace's content that are still pending, which an admin can approve or deny. */
  pending?: true
}

/**
 * The user `record` reached: the owner of the workspace a call was made into, or the user whose
 * account it was made into. Nobody for a workspace whose owner is not known, and for a setting
 * change, which reaches everyone.
 */
export const targetUserOf = (record: AdminAuditRecord): string | undefined => {
  if (record.kind === 'setting') return undefined
  return (record.kind === 'user' ? record.userId : record.workspaceOwner) || undefined
}

/**
 * The methods the log can be narrowed to, in groups, each in alphabetical order. A workspace's view
 * and a user account's share method names (describe, say), and narrowing to one lists both views'
 * calls to it, so their methods are one group that names each once.
 */
export const AUDIT_METHOD_GROUPS: { label: string; methods: readonly AuditMethod[] }[] = [
  { label: 'Inspection calls', methods: [...new Set([...ADMIN_WORKSPACE_METHODS, ...ADMIN_USER_METHODS])].toSorted() },
  { label: 'Workspace writes', methods: ADMIN_WRITE_ACTIONS.toSorted() },
  { label: 'Grants and transfers', methods: ADMIN_GRANT_METHODS.toSorted() },
  { label: 'Settings changes', methods: ADMIN_SETTING_METHODS.toSorted() },
]

const isAuditMethod = (value: unknown): value is AuditMethod =>
  AUDIT_METHOD_GROUPS.some(({ methods }) => (methods as readonly unknown[]).includes(value))

const isAuditKind = (value: unknown): value is AdminAuditKind => (AUDIT_KINDS as readonly unknown[]).includes(value)

const isAuditExposure = (value: unknown): value is AdminAccessExposure => (AUDIT_EXPOSURES as readonly unknown[]).includes(value)

// A name or an id as an address has it. The router reads one that looks like a number or a
// boolean as that, which is still the name it was written as.
const text = (value: unknown) =>
  typeof value === 'number' || typeof value === 'boolean' ? String(value) : typeof value === 'string' && value !== '' ? value : undefined

/**
 * The filters an address's search names, leaving out any that is malformed, so that an address
 * someone wrote or kept narrows the log by what it can and nothing else.
 */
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

/** Whether anything is narrowed. */
export const isFiltered = (filter: AuditFilter) => Object.values(filter).some((value) => value !== undefined)

/** Says which filter it is, so that the pages turned under one are forgotten once it changes. */
export const filterKey = ({ admin, method, kind, workspace, owner, exposed, pending }: AuditFilter) =>
  JSON.stringify([admin, method, kind, workspace, owner, exposed, pending].map((value) => value ?? null))

/**
 * `filter` with Pending requests only set. A pending request's records are its
 * `requestContentAccess` grant records, which expose nothing: an Exposed choice, or a kind or an
 * action they do not have, would leave the queue empty, so those go, and the other filters stay.
 */
export const withPendingRequests = (filter: AuditFilter): AuditFilter => {
  const { kind, method, exposed: _exposed, ...kept } = filter
  return {
    ...kept,
    ...(kind === 'grant' && { kind }),
    ...(method !== undefined && REQUEST_METHODS.includes(method) && { method }),
    pending: true,
  }
}

/**
 * `filter` without Pending requests only when another of its filters rules out every request's
 * record: an Exposed choice, or a kind or an action a request's record does not have. The queue
 * would otherwise look empty while requests wait.
 */
export const withoutUnmatchedPending = (filter: AuditFilter): AuditFilter =>
  filter.pending && (filter.exposed !== undefined ||
      (filter.kind !== undefined && filter.kind !== 'grant') ||
      (filter.method !== undefined && !REQUEST_METHODS.includes(filter.method)))
    ? { ...filter, pending: undefined }
    : filter

/**
 * `filter` showing only content reads. Content is exposed only by a call into a workspace, so a
 * kind other than that goes, and so does the action, as most actions, a workspace's own included,
 * never return content, as does Pending requests only, whose records expose nothing. The other
 * filters stay.
 */
export const withContentReads = (filter: AuditFilter): AuditFilter => {
  const { kind, method: _method, pending: _pending, ...kept } = filter
  return { ...kept, ...(kind === 'workspace' && { kind }), exposed: 'content' }
}
