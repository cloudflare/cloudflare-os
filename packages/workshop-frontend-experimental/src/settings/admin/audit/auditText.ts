import {
  ADMIN_ACCESS_ERROR_CODES,
  UNRESOLVED_GATEKEEPER_TARGET,
  type AdminAccessExposure,
  type AdminAccessRecord,
  type AdminAgentOrigin,
  type AdminAuditKind,
  type AdminAuditRecord,
  type AdminGrantMethod,
  type AdminSettingChange,
  type AdminSettingMethod,
  type AdminUserMethod,
  type AdminVia,
  type AdminViewAccess,
  type AdminWorkspaceAccess,
  type AdminWorkspaceMethod,
  type AdminWriteAction,
  type GatewayModelMode,
} from '@gadgets/workshop-shared/api'
import type { AuditSettings } from './auditSettings'

// What the Audit part says of what the log holds, in main's Audit tab's words. Plain, so that the
// rules for what a change and a value are called can be tested without drawing them.

/** Each level of admin access to a workspace or a user's account. */
export const ACCESS_LEVEL_NAMES: Record<AdminWorkspaceAccess, string> = {
  off: 'Off',
  metadata: 'Metadata',
  content: 'Content',
}

/** Each reason an admin's call into a workspace or a user's account was refused. */
export const REFUSAL_NAMES: Record<NonNullable<AdminAccessRecord['refused']>, string> = {
  [ADMIN_ACCESS_ERROR_CODES.accessOff]: 'Access off',
  [ADMIN_ACCESS_ERROR_CODES.contentOff]: 'Content off',
  [ADMIN_ACCESS_ERROR_CODES.contentNotRequested]: 'Content not requested',
  [ADMIN_ACCESS_ERROR_CODES.grantRequired]: 'No grant',
}

/** Each kind of record. */
export const KIND_NAMES: Record<AdminAuditKind, string> = {
  workspace: 'Workspace access',
  user: 'User access',
  write: 'Workspace write',
  setting: 'Setting change',
  grant: 'Content grant',
}

/** What an admin's call can have exposed, as the filter and a record's tag say it. */
export const EXPOSURE_NAMES: Record<AdminAccessExposure, string> = {
  content: 'Content',
  metadata: 'Metadata',
}

/** What the log is narrowed to by what calls exposed, as the filter and its chip say it. */
export const EXPOSURE_FILTER_NAMES: Record<AdminAccessExposure, string> = {
  content: 'Content reads',
  metadata: 'Metadata only',
}

/**
 * What a record's view was opened for, as its details say it: nothing for metadata, which a view
 * is opened for unless content is asked for, and nothing for a record stored without the field.
 */
export const openedForName = (requested: AdminViewAccess | undefined) =>
  !requested || requested === 'metadata' ? undefined : ACCESS_LEVEL_NAMES[requested]

/** How an admin's calls reached the deployment. */
export const VIA_NAMES: Record<AdminVia, string> = { api: 'API', cli: 'CLI', gatekeeper: 'Admin gatekeeper' }

/** The agent a write came from, through the admin connection: none for one an admin made
 * themselves, and for every other kind of record. */
export const agentOf = (record: AdminAuditRecord): AdminAgentOrigin | undefined =>
  record.kind === 'write' ? record.agent : undefined

// What a record's row says happened (`recordSaid`). Each kind of record has a table of what its
// methods are said as, typed by the API's list of them, so that a method added there does not
// compile until it is worded here.

// The verbs a call is said with, each under its infinitive: as done, and as refused ("was refused
// reading").
const VERBS = {
  open: ['opened', 'opening'],
  read: ['read', 'reading'],
  list: ['listed', 'listing'],
  call: ['called', 'calling'],
} as const

type Verb = keyof typeof VERBS

// A call into a workspace: its verb, then what of the workspace, which the workspace's name
// follows. The API's five content reads, which answer with content alone, are marked.
type WorkspaceCall = readonly [verb: Verb, what: string, answers?: 'content']

const WORKSPACE_CALLS: Record<AdminWorkspaceMethod, WorkspaceCall> = {
  inspectWorkspace: ['open', ''],
  describe: ['read', 'the details of'],
  listChats: ['list', 'the chats of'],
  getChat: ['read', 'a chat in', 'content'],
  getChatState: ['read', 'the state of a chat in'],
  listChatAttachments: ['list', 'the attachments of a chat in'],
  readChatAttachment: ['read', 'an attachment of a chat in', 'content'],
  listActions: ['read', 'the activity of'],
  listFiles: ['list', 'the files of a gadget in'],
  readFile: ['read', 'a file in', 'content'],
  getCommitLog: ['read', 'the history of a commit in'],
  listFilesAtCommit: ['list', 'the files at a commit in'],
  readFileAtCommit: ['read', 'a file at a commit in', 'content'],
  listChangedPaths: ['list', 'the files that differ between two commits in'],
  listPendingChanges: ['list', 'the pending changes of a chat in'],
  readPendingFile: ['read', 'a file of a chat’s pending changes in', 'content'],
  listGatekeepers: ['list', 'the connections of'],
  listObservers: ['list', 'the accounts collaborators chose for the connections of'],
  listObserverRequirements: ['list', 'what sharing asks of a recipient in'],
  listShareLinks: ['list', 'the share links of'],
  listAutoApprovals: ['list', 'the auto-approval rules of'],
  listBlueprints: ['list', 'the blueprints published from'],
  getDiagnostics: ['read', 'the diagnostics of'],
}

// A call into a user's account: its verb, then what of the account, after whose it is.
const USER_CALLS: Record<AdminUserMethod, readonly [verb: Verb, what: string]> = {
  inspectUser: ['open', 'account'],
  describe: ['read', 'account details'],
  listWorkspaces: ['list', 'workspaces'],
  listConnectedAccounts: ['list', 'connected accounts'],
  listModels: ['list', 'models'],
  listSessions: ['list', 'sign-in sessions'],
  listBlueprints: ['list', 'blueprints'],
  getDiagnostics: ['read', 'account diagnostics'],
}

// What a setter is said to have done. One said by the value it set gives each value as a record
// holds it after the change ("true" for a switch turned on), and what to say of a record that
// does not hold one such value.
type SettingSaid = string | { set: Record<string, string>; otherwise: string }

const switched = (what: string): SettingSaid => ({
  set: { true: `turned on ${what}`, false: `turned off ${what}` },
  otherwise: `turned ${what} on or off`,
})

const MODEL_MODES_SAID: Record<GatewayModelMode, string> = {
  enabled: 'enabled a model',
  hidden: 'hid a model',
  disabled: 'disabled a model',
}

const SETTING_CHANGES: Record<AdminSettingMethod, SettingSaid> = {
  setSignupsEnabled: switched('new sign-ups'),
  setUserSearchEnabled: switched('user search'),
  setSnapshotSharingEnabled: switched('view-only gadget sharing'),
  setSiteName: 'changed the site name',
  setSiteLogo: 'changed the site logo',
  setAccentColor: 'changed the accent color',
  setBanner: 'changed the banner',
  setAnnouncement: 'changed the top-bar notice',
  setInstanceInstructions: 'changed the agent instructions',
  setGatekeeperMode: 'changed how a service is offered',
  setResourceEnabled: 'turned one of a service’s resources on or off',
  setRestrictedWebFetchHosts: 'changed the trusted hosts for web fetch in restricted workspaces',
  setRestrictedWebFetchApprovals: switched('approvals for web fetch in restricted workspaces'),
  setBlueprintFeatured: {
    set: { true: 'featured a blueprint', false: 'stopped featuring a blueprint' },
    otherwise: 'changed whether a blueprint is featured',
  },
  promoteFormat: 'added a format',
  removeFormat: 'removed a format',
  updateFormat: 'changed a format',
  setFormatOrder: 'reordered the formats',
  setGatewayModelMode: { set: MODEL_MODES_SAID, otherwise: 'changed how a model is offered' },
  addGatewayModel: 'added a model',
  removeGatewayModel: 'removed a model',
  setGatewayModelSettings: 'changed a model’s settings',
  setGatewayModelOrder: 'reordered a provider’s models',
  setGatewayProviderEnabled: 'turned a model provider on or off',
  setGatewayProviderOrder: 'reordered the model providers',
  setDefaultReasoning: 'changed the default reasoning level',
  setUserModelsEnabled: switched('users’ own models'),
  setModelsDevSuggestions: switched('model suggestions from models.dev'),
  setUpdateChecksEnabled: switched('automatic update checks'),
  setUpdateCheckIntervalMinutes: 'changed how often updates are checked for',
  setUpdateMinimumAgeHours: 'changed the minimum release age for update notices',
  setUpdateNoticeSnoozeHours: 'changed how long a closed update notice stays hidden',
  setAdminWorkspaceAccess: 'set how far admins may look',
  setAdminAuditRetentionDays: 'changed how long audit records are kept',
  setFeedbackReportRetentionDays: 'changed how long feedback reports are kept',
}

// A write to a workspace, which the workspace's name follows. Its record is made before anything
// is changed and kept where the write then fails, as a stop of a chat that is not there does, so
// it is said as what was asked for, not as done.
const WRITES: Record<AdminWriteAction, string> = {
  stopAgent: 'asked a chat’s agent to stop in',
  restartWorkspace: 'asked for a restart of',
}

// A step of a request to read a workspace's content, which the workspace's name follows. A
// decision says whose request it is on, and a requester who denies their own withdraws it.
const GRANT_STEPS: Record<AdminGrantMethod, (request: string, own: boolean) => string> = {
  requestContentAccess: () => 'asked to read the content of',
  approveContentAccess: (request) => `approved ${request} to read the content of`,
  denyContentAccess: (request, own) => `${own ? 'withdrew' : 'denied'} ${request} to read the content of`,
  endWorkspaceGrant: () => 'ended a grant to read the content of',
}

// A table's entry for a method, and none for a method the table lacks: the log returns each record
// as it is stored, so one from a newer backend can name a method no table has, and every object
// answers to names such as "constructor".
const entryOf = <Entry>(table: Record<string, Entry>, method: string): Entry | undefined =>
  Object.hasOwn(table, method) ? table[method] : undefined

// The workspace a record is of, by its title. One an agent named that was never resolved (see
// UNRESOLVED_GATEKEEPER_TARGET) is only a workspace.
const workspaceSaid = ({ workspaceId, workspaceTitle }: { workspaceId: string; workspaceTitle: string }) =>
  workspaceId === UNRESOLVED_GATEKEEPER_TARGET ? 'a workspace' : workspaceTitle || 'an untitled workspace'

// A call into a workspace or an account: as refused where it was, as tried where its record says
// it read none of what it asked for, and as done otherwise.
const callSaid = (verb: Verb, what: string, refused: boolean, tried = false) => {
  const [did, doing] = VERBS[verb]
  return refused ? `was refused ${doing} ${what}` : tried ? `tried to ${verb} ${what}` : `${did} ${what}`
}

// What a record says was done, after who did it.
const doneSaid = (record: AdminAuditRecord): string => {
  const { method } = record
  switch (record.kind) {
    case 'workspace': {
      const [verb, what, answers]: WorkspaceCall = entryOf(WORKSPACE_CALLS, method) ?? ['call', `${method} on`]
      const workspace = workspaceSaid(record)
      // A content read that failed, or found nothing, is recorded as having exposed metadata.
      const tried = answers === 'content' && record.exposed === 'metadata'
      return callSaid(verb, what ? `${what} ${workspace}` : workspace, Boolean(record.refused), tried)
    }
    case 'user': {
      const whose = record.userId === UNRESOLVED_GATEKEEPER_TARGET ? 'someone’s' : `${record.userId}’s`
      const call = entryOf(USER_CALLS, method)
      return call
        ? callSaid(call[0], `${whose} ${call[1]}`, Boolean(record.refused))
        : callSaid('call', `${method} on ${whose} account`, Boolean(record.refused))
    }
    case 'write':
      return `${entryOf(WRITES, method) ?? `called ${method} on`} ${workspaceSaid(record)}`
    case 'grant': {
      const own = record.requestedBy === record.admin
      const request = !record.requestedBy ? 'a request' : own ? 'their own request' : `${record.requestedBy}’s request`
      const step = entryOf(GRANT_STEPS, method)
      return `${step ? step(request, own) : `called ${method} on`} ${workspaceSaid(record)}`
    }
    case 'setting': {
      const said = entryOf(SETTING_CHANGES, method)
      if (said === undefined) return `called ${method}`
      if (typeof said === 'string') return said
      const after = record.changes.length === 1 ? record.changes[0]?.after : undefined
      return (after !== undefined && entryOf(said.set, after)) || said.otherwise
    }
    // A kind a newer backend recorded.
    default:
      return `called ${method}`
  }
}

// Whether a call came through the admin connection, made by an agent or a gadget in the workspace
// that holds it and not by its admin: `via` says so of every kind of record, and a write names
// that workspace too.
const fromAgent = (record: AdminAuditRecord) => record.via === 'gatekeeper' || agentOf(record) !== undefined

/**
 * What a record says happened, in a sentence without its full stop: who did it, what they did,
 * and the workspace or the account they did it to. A call through the admin connection is said of
 * an agent of the admin's. A refused call is said as refused, and a content read whose record
 * exposed no content as tried. A setter says the value it set only where its record holds that one
 * value. A method no table has is named, as called.
 */
export const recordSaid = (record: AdminAuditRecord): string =>
  `${fromAgent(record) ? `An agent of ${record.admin}’s` : record.admin} ${doneSaid(record)}`

/**
 * How a record's call came, as its row says it under the sentence: nothing for the API, which the
 * admin area itself calls through, and nothing for the admin connection, which the sentence says.
 */
export const viaSaid = (record: AdminAuditRecord): string | undefined =>
  record.via === 'api' || fromAgent(record) ? undefined : VIA_NAMES[record.via]

// The settings kept as lists of entries with ids, whose change with no key is a change of order.
const ORDERED_SETTING_NAMES = new Map([
  ['formats', 'formats'],
  ['addedModels', 'added models'],
])

// The settings that are an order themselves, by what they order.
const ORDER_SETTING_NAMES = new Map([
  ['providerOrder', 'providers'],
  ['modelOrder', 'models'],
])

const NUMBER = new Intl.NumberFormat('en')

/** What a setting change changed: the setting, and the entry of it where it has entries, or the order it is or holds. */
export const changeName = (change: AdminSettingChange) => {
  const order = ORDER_SETTING_NAMES.get(change.setting)
  const setting = order === undefined ? change.setting : `Order of ${order}`
  if (change.key !== undefined) return `${setting} · ${change.key}`
  if (order !== undefined) return setting
  const ordered = ORDERED_SETTING_NAMES.get(change.setting)
  return ordered === undefined ? change.setting : `Order of ${ordered}`
}

/** Where an excerpt of a long value starts, and how long the values it was cut from are. */
export const excerptLabel = ({ offset, beforeLength, afterLength }: NonNullable<AdminSettingChange['excerpt']>) => {
  const length = (characters: number | undefined) => (characters === undefined ? '—' : NUMBER.format(characters))
  return `Excerpt from character ${NUMBER.format(offset + 1)} · ${length(beforeLength)} → ${length(afterLength)} characters`
}

// Past this many characters or lines, a value may not fit the lines it is cut to.
const CLAMP_CHARACTERS = 480
const CLAMP_LINES = 6

/** Whether a value may be longer than the lines it is cut to, and so has the way to show it whole. */
export const mayOverflow = (value: string) => value.length > CLAMP_CHARACTERS || value.split('\n').length > CLAMP_LINES

/**
 * A value recorded as JSON (an object or a list) laid out one field to a line. A setting that is
 * text is recorded as itself and may hold JSON too, so only the compact form a value that is not
 * text is recorded in is laid out: what an admin wrote as JSON, spaced or on several lines, is
 * shown as written, and so are excerpts and values such as "42".
 */
export const layOut = (value: string) => {
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    return value
  }
  if (typeof parsed !== 'object' || parsed === null || JSON.stringify(parsed) !== value) return value
  return JSON.stringify(parsed, null, 2)
}

/** What an admin sees of a workspace or an account at each level, a line to a level. */
export const ACCESS_LEVEL_SHOWS: Record<AdminWorkspaceAccess, string> = {
  off: 'Admins can’t open a workspace or an account at all. It reaches what is already open within about a minute.',
  metadata:
    'How it is set up: titles, who owns and shares it, its chats by name, its connections, its activity and its health. ' +
    'No chat messages, file contents, attachments or commit messages, and nothing of what an action, an observation or a ' +
    'hook says. Of an account, not which account a connection is. Titles and file names stay, and can echo content.',
  content:
    'Also what Metadata withholds of a workspace, and only while a grant is live: one its owner or someone who can edit it ' +
    'gave, or one a super admin approved. Never without one. Each read is recorded with the grant it ran under.',
}

/**
 * What limits the level admins may look at: the deployment's maximum where that allows none or
 * no content, and where it holds the level an admin chose down, how to make that level the
 * admins' own. Nothing while nothing limits it.
 */
export const accessLimits = ({ chosen, effective, max }: AuditSettings['adminWorkspaceAccess']): string[] => {
  const limits: string[] = []
  if (max === 'off') {
    limits.push('This deployment’s ADMIN_WORKSPACE_ACCESS_MAX allows no inspection (a value that is not a level counts as off).')
  } else if (max !== 'content') {
    limits.push('Content cannot be chosen here: only this deployment’s ADMIN_WORKSPACE_ACCESS_MAX can allow it.')
  }
  if (chosen !== effective) {
    limits.push(
      `The level set here is ${ACCESS_LEVEL_NAMES[chosen]}, which that maximum limits to ${ACCESS_LEVEL_NAMES[effective]}. ` +
        `Set ${ACCESS_LEVEL_NAMES[effective]} here, so that a higher maximum does not raise it.`,
    )
  }
  return limits
}
