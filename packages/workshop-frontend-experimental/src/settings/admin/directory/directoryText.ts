import {
  getAdminAccessErrorCode,
  ADMIN_ACCESS_ERROR_CODES,
  type ActionLogEntry,
  type AdminAccessErrorCode,
  type AdminAccessGrant,
  type AdminGatekeeperInfo,
  type AdminResourceVendor,
  type AdminUserDescription,
  type AdminUserRecord,
  type AdminUserWorkspace,
  type AdminWorkspaceDescription,
  type AdminWorkspaceDiagnostics,
  type AdminWorkspaceRecord,
  type AiChatMetadata,
  type CollaboratorAccess,
} from '@gadgets/workshop-shared/api'
import type { InspectTarget } from './inspectTarget'

// What the people and workspaces part says of an account or a workspace, in words. Plain, so that
// its rules can be tested without drawing them.

const DAY = 24 * 60 * 60 * 1000
const MEGABYTE = 1e6

const NUMBER = new Intl.NumberFormat('en')
const SIZE = new Intl.NumberFormat('en', { maximumFractionDigits: 1 })

const startOfDay = (time: number) => {
  const date = new Date(time)
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime()
}

/**
 * When something was, to the day, as the middle of a sentence says it: "today", "yesterday",
 * "3 days ago", and from a week on its date ("Aug 2", with the year when it isn't this one). The
 * directory keeps a sign-in and a workspace's activity to within an hour, so no time is said.
 */
export const dayOf = (then: Date, now: number): string => {
  // Whole calendar days, and today for a time slightly ahead of this device's clock.
  const days = Math.max(0, Math.round((startOfDay(now) - startOfDay(then.getTime())) / DAY))
  if (days === 0) return 'today'
  if (days === 1) return 'yesterday'
  if (days < 7) return `${days} days ago`
  return then.toLocaleDateString('en', {
    month: 'short',
    day: 'numeric',
    ...(then.getFullYear() === new Date(now).getFullYear() ? {} : { year: 'numeric' }),
  })
}

/** How many of something, with what it counts: "1 gadget", "3 gadgets". */
export const countOf = (count: number, one: string, many = `${one}s`) => `${NUMBER.format(count)} ${count === 1 ? one : many}`

/** A size in megabytes, to one decimal place: "12.4 MB". */
export const megabytes = (bytes: number) => `${SIZE.format(bytes / MEGABYTE)} MB`

/**
 * What an account or a workspace is called where its reason is asked for: the name it was listed
 * or linked by, else a user's id. A workspace known only by its id is not called by it, as the
 * id says nothing to whoever reads it.
 */
export const targetLabel = (target: InspectTarget, name: string | undefined) => {
  if ('user' in target) return name || target.user
  return name === undefined ? 'this workspace' : name || 'an untitled workspace'
}

/**
 * The line over an account or a workspace that is open: why it was opened, and that all of it is
 * recorded. The reason is ended as a sentence where it does not end one itself.
 */
export const openedFor = (reason: string) =>
  `Opened for: ${reason}${/[.!?…]$/.test(reason) ? '' : '.'} Everything you open here is recorded in the audit log.`

/**
 * What a person's row says under their name: their id, where that is not what they are named by,
 * and when they last signed in and joined, where the directory knows.
 */
export const personFacts = ({ id, name, lastLogin, created }: AdminUserRecord, now: number): string[] => [
  ...(name && name !== id ? [id] : []),
  ...(lastLogin ? [`Last signed in ${dayOf(lastLogin, now)}`] : []),
  ...(created ? [`Joined ${dayOf(created, now)}`] : []),
]

/** What a workspace's row says under its title: whose it is, and when it was last active and created, where the directory knows. */
export const workspaceFacts = ({ owner, lastActive, created }: AdminWorkspaceRecord, now: number): string[] => [
  `Owned by ${owner.name || owner.id}`,
  ...(lastActive ? [`Last active ${dayOf(lastActive, now)}`] : []),
  ...(created ? [`Created ${dayOf(created, now)}`] : []),
]

/**
 * What a workspace an account lists says under its title. One shared with the user says whose it
 * is and what they may do in it, and its times are the user's own: when they first and last
 * opened it. One they own that has had no activity is provisional, which their own list leaves out.
 */
export const accountWorkspaceFacts = ({ owner, role, created, lastActive }: AdminUserWorkspace, now: number): string[] =>
  owner
    ? [
        `Owned by ${owner.name || owner.id}`,
        role === 'use' ? 'Can use gadgets' : 'Can edit',
        `First opened ${dayOf(created, now)}`,
        ...(lastActive ? [`Last opened ${dayOf(lastActive, now)}`] : []),
      ]
    : [`Created ${dayOf(created, now)}`, lastActive ? `Last active ${dayOf(lastActive, now)}` : 'No activity yet']

/**
 * The grant that lets admins read a workspace's content at `now`: of those the workspace listed
 * when it was described, the one that lasts longest, and none once each has run out or been
 * ended. An owner's account-wide grant is never among them, as the workspace does not list it.
 * With a `source` it is the longest of those from there alone: the one the admins approved is
 * theirs to end, whether or not one from the workspace's side outlasts it.
 */
export const liveGrant = (grants: readonly AdminAccessGrant[], now: number, source?: AdminAccessGrant['source']): AdminAccessGrant | undefined =>
  grants
    .filter((grant) => grant.level === 'content' && grant.revokedAt === undefined && grant.expiresAt.getTime() > now && (source === undefined || grant.source === source))
    .reduce<AdminAccessGrant | undefined>((longest, grant) => (longest && longest.expiresAt.getTime() >= grant.expiresAt.getTime() ? longest : grant), undefined)

/** Who a grant came from: whoever gave it from the workspace's side, or the super admin who approved it, and the admin it was approved for where that is another. */
export const grantGiver = ({ source, grantedBy, requestedBy }: AdminAccessGrant) => {
  if (source === 'owner') return `Given by ${grantedBy.name}`
  return requestedBy === undefined || requestedBy === grantedBy.id ? `Approved by ${grantedBy.name}` : `Approved by ${grantedBy.name}, asked for by ${requestedBy}`
}

/** A count of a workspace's or an account's, as a figure over what it counts. */
export type Figure = { value: string; label: string }

const figure = (count: number, one: string, many = `${one}s`): Figure => ({ value: NUMBER.format(count), label: count === 1 ? one : many })

/**
 * A workspace's state now, as figures. The people are those its presence roster lists, each
 * once however many windows they have it open in: its `sessions` count what is held, not who
 * holds it. An agent turn is counted while it is recorded, running or paused on a decision.
 * The gadgets are the description's to say, and left out until that is read.
 */
export const workspaceFigures = (diagnostics: AdminWorkspaceDiagnostics, description: Pick<AdminWorkspaceDescription, 'workpieces'> | undefined): Figure[] => [
  figure(diagnostics.chats, 'chat'),
  figure(new Set(diagnostics.present.map(({ user }) => user.id)).size, 'person here now', 'people here now'),
  figure(diagnostics.activeAgentChatIds.length, 'agent turn running or paused', 'agent turns running or paused'),
  figure(diagnostics.pendingAgentCalls, 'call waiting for an agent', 'calls waiting for an agent'),
  figure(diagnostics.pendingActions, 'action waiting', 'actions waiting'),
  ...(description ? [figure(description.workpieces.filter(({ type }) => type === 'gadget').length, 'gadget')] : []),
  { value: megabytes(diagnostics.storageBytes), label: 'stored' },
]

/** How much an account holds, as figures. */
export const accountFigures = ({ ownedWorkspaces, sharedWorkspaces, connectedAccounts, models, sessions, ownBlueprints, libraryBlueprints }: AdminUserDescription['counts']): Figure[] => [
  figure(ownedWorkspaces, 'workspace owned', 'workspaces owned'),
  figure(sharedWorkspaces, 'workspace shared with them', 'workspaces shared with them'),
  figure(connectedAccounts, 'connected account'),
  figure(models, 'model added', 'models added'),
  figure(sessions, 'sign-in session'),
  figure(ownBlueprints, 'blueprint of their own', 'blueprints of their own'),
  figure(libraryBlueprints, 'blueprint in their library', 'blueprints in their library'),
]

/** What a chat's row marks of where it stands. */
export type ChatMark = 'working' | 'waiting' | 'failed'

export const CHAT_MARK_NAMES: Record<ChatMark, string> = {
  working: 'Agent working',
  waiting: 'Waiting for a decision',
  failed: 'Last turn failed',
}

/** Where a chat stands, as its row marks it: its agent at work, a decision only a person can make, a last turn that ended on an error. */
export const chatMarks = ({ activeAgent, awaitingDecision, lastTurnFailed }: AiChatMetadata): ChatMark[] => [
  ...(activeAgent ? ['working' as const] : []),
  ...(awaitingDecision ? ['waiting' as const] : []),
  ...(lastTurnFailed ? ['failed' as const] : []),
]

/** What a collaborator may do, as the share dialog words it. */
export const accessName = (access: CollaboratorAccess) => (access.role === 'build' ? 'Can edit' : `Can use ${countOf(access.gadgetIds.length, 'gadget')}`)

type Vendors = readonly Pick<AdminResourceVendor, 'vendorId' | 'displayName'>[] | undefined

/** A service as the deployment names it, or its id where the settings do not list it or are not read yet. */
export const vendorName = (vendors: Vendors, vendorId: string) => vendors?.find((vendor) => vendor.vendorId === vendorId)?.displayName ?? vendorId

/**
 * What a connection is listed as: its resource's title, or, where it has no resource, the model,
 * the agent or the service it is, or that it is the deployment's admin connection.
 */
export const connectionTitle = ({ resourceTitle, creationSpec }: AdminGatekeeperInfo, vendors: Vendors): string => {
  if (resourceTitle) return resourceTitle
  switch (creationSpec.type) {
    case 'aiModel':
      return creationSpec.modelName
    case 'agentSpawner':
      return creationSpec.config.displayName
    case 'ambient':
      return vendorName(vendors, creationSpec.vendorId)
    case 'admin':
      return 'Admin connection'
    default:
      return 'Untitled connection'
  }
}

// What a connection with no service is.
const CONNECTION_KINDS: Record<AdminGatekeeperInfo['creationSpec']['type'], string> = {
  gatekeeper: 'Connection',
  aiModel: 'Model',
  agentSpawner: 'Agent',
  ambient: 'Connection',
  admin: 'This deployment’s Admin API',
}

/**
 * What a connection says under its title: its service, or what it is where it has none, unless
 * the title is that already; who added it, which nobody did where every workspace is given it;
 * and how many gadgets are bound to it and automations it delivers.
 */
export const connectionFacts = (connection: AdminGatekeeperInfo, vendors: Vendors): string[] => {
  const { vendorId, creationSpec, createdBy, bindings, hooks } = connection
  const service = vendorId === undefined ? CONNECTION_KINDS[creationSpec.type] : vendorName(vendors, vendorId)
  return [
    ...(service === connectionTitle(connection, vendors) ? [] : [service]),
    ...(createdBy ? [`Added by ${createdBy.name}`] : creationSpec.type === 'ambient' ? ['Given to every workspace'] : []),
    countOf(bindings.length, 'gadget binding'),
    countOf(hooks.length, 'automation'),
  ]
}

const ENTRY_KIND_NAMES: Record<ActionLogEntry['type'], string> = {
  action: 'Action',
  observation: 'Observation',
  bindHook: 'Automation set up',
}

const ENTRY_FROM_NAMES: Record<ActionLogEntry['from'], string> = {
  agent: 'From an agent',
  gadget: 'From a gadget’s code',
  hook: 'From an automation',
  user: 'From a person',
}

/**
 * What an entry of a workspace's activity says under its title: what it reached, where the title
 * does not say that already, what kind of entry it is, and where it came from, with its chat by
 * its title where the chats have been read and by its number where they have not.
 */
export const activityFacts = (entry: ActionLogEntry, title: string, chatTitle: string | undefined): string[] => [
  ...(entry.resourceTitle && !title.includes(entry.resourceTitle) ? [entry.resourceTitle] : []),
  ENTRY_KIND_NAMES[entry.type],
  entry.chatId === undefined ? ENTRY_FROM_NAMES[entry.from] : `${ENTRY_FROM_NAMES[entry.from]} in ${chatTitle ? `“${chatTitle}”` : `chat ${entry.chatId}`}`,
]

/**
 * Why a view, or a call made on one, failed: in words, whether the deployment refused it
 * (`ADMIN_ACCESS_ERROR_CODES`), which asking the same view again does not get past, and whether
 * it was refused for want of a grant (`needsGrant`), or because the deployment does not let
 * admins look that far (`levelOff`), neither of which opening the view again gets past: the
 * grant, or the level, that the page went by is no longer what it was.
 */
export type ViewFailure = { message: string; refused: boolean; needsGrant: boolean; levelOff: boolean }

// The refusals said in this part's own words, which say what to do here: any other is said in the deployment's.
const REFUSALS: Partial<Record<AdminAccessErrorCode, string>> = {
  [ADMIN_ACCESS_ERROR_CODES.accessOff]: 'Inspection is turned off on this deployment. It is turned on under Admin access.',
  [ADMIN_ACCESS_ERROR_CODES.viewExpired]: 'This view has run out. Open it again to go on.',
}

export const viewFailureOf = (error: unknown): ViewFailure => {
  const code = getAdminAccessErrorCode(error)
  return {
    message: (code && REFUSALS[code]) ?? (error instanceof Error ? error.message : String(error)),
    refused: code !== undefined,
    needsGrant: code === ADMIN_ACCESS_ERROR_CODES.grantRequired,
    levelOff: code === ADMIN_ACCESS_ERROR_CODES.contentOff || code === ADMIN_ACCESS_ERROR_CODES.accessOff,
  }
}
