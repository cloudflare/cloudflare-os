import { useState } from 'react'
import {
  createAdminAccessError,
  createAdminGrantError,
  ADMIN_ACCESS_ERROR_CODES,
  ADMIN_GRANT_ERROR_CODES,
  type ActionLogEntry,
  type AdminApi,
  type AdminFeedbackReport,
  type AdminGatekeeperInfo,
  type AdminResourceVendor,
  type AdminUserRecord,
  type AdminUserView,
  type AdminWorkspaceRecord,
  type AdminWorkspaceView,
  type AiChatAuthorInfo,
  type AiChatMetadata,
} from '@gadgets/workshop-shared/api'
import { Button } from '@gadgets/ui'
import { AdminCapabilityProvider } from '@/settings/admin/AdminContext'
import { AdminDirectory, type DirectoryList } from '@/settings/admin/AdminDirectory'
import { AdminSummaryPreview } from '@/settings/admin/AdminSummary'
import { reasonKey, type InspectTarget } from '@/settings/admin/directory/inspectTarget'
import { never, PREVIEW_ADMIN_SETTINGS, previewAdmin, previewDelay } from './adminPreview'
import { Section } from './Section'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR
const ago = (time: number) => new Date(Date.now() - time)
const ahead = (time: number) => new Date(Date.now() + time)

// The admin who looks, who is a super admin too.
const ME = 'ada@example.com'

const PEOPLE: AdminUserRecord[] = [
  { id: 'ada@example.com', name: 'Ada Okafor', isAdmin: true, created: ago(400 * DAY), lastLogin: ago(2 * HOUR) },
  { id: 'bao@example.com', name: 'Bao Tran', isAdmin: false, created: ago(210 * DAY), lastLogin: ago(26 * HOUR) },
  { id: 'carmen@example.com', name: 'Carmen Diaz', isAdmin: false, created: ago(90 * DAY), lastLogin: ago(3 * DAY) },
  // From before the deployment recorded when an account was created.
  { id: 'deepak@example.com', name: 'Deepak Rao', isAdmin: false, lastLogin: ago(12 * DAY) },
  { id: 'elif@example.com', name: 'Elif Yilmaz', isAdmin: false, created: ago(30 * DAY), lastLogin: ago(5 * HOUR) },
  { id: 'farah@example.com', name: 'Farah Haddad', isAdmin: true, created: ago(380 * DAY), lastLogin: ago(40 * DAY) },
  // A password account, named by its username, with no session since the directory began.
  { id: 'gus', name: 'gus', isAdmin: false, created: ago(8 * DAY) },
  { id: 'hana@example.com', name: 'Hana Sato', isAdmin: false, created: ago(2 * DAY), lastLogin: ago(20 * MINUTE) },
]

const person = (id: string) => PEOPLE.find((listed) => listed.id === id)!
const profile = (id: string): AiChatAuthorInfo => ({ type: 'user', id, name: person(id).name })
const MODEL: AiChatAuthorInfo = { type: 'agent', id: 'model', name: 'Model' }

// A workspace's id, as the deployment makes them: 64 hex digits, here from an odd number.
const workspaceId = (seed: number) => Array.from({ length: 64 }, (_, at) => ((seed + at * seed * 7) % 16).toString(16)).join('')
const owner = (id: string) => ({ id, name: person(id).name })

const WORKSPACES: AdminWorkspaceRecord[] = [
  { id: workspaceId(3), title: 'Q3 planning', owner: owner('ada@example.com'), created: ago(120 * DAY), lastActive: ago(3 * HOUR) },
  { id: workspaceId(5), title: 'Customer interviews', owner: owner('bao@example.com'), created: ago(60 * DAY), lastActive: ago(2 * DAY) },
  { id: workspaceId(7), title: 'Inbox helper', owner: owner('carmen@example.com'), created: ago(45 * DAY), lastActive: ago(30 * MINUTE) },
  { id: workspaceId(9), title: '', owner: owner('deepak@example.com'), lastActive: ago(15 * DAY) },
  { id: workspaceId(11), title: 'Release notes', owner: owner('ada@example.com'), created: ago(300 * DAY) },
  { id: workspaceId(13), title: 'Onboarding emails', owner: owner('elif@example.com'), created: ago(20 * DAY), lastActive: ago(6 * HOUR) },
]

// The one whose owner lets admins read its content, and the one that has read restricted data.
const [GRANTED, RESTRICTED] = WORKSPACES

// The feedback report the restricted workspace is opened from, which its reason starts from.
const RESTRICTED_REPORT: AdminFeedbackReport = {
  id: 'r-notes', text: 'The interview notes are missing', status: 'new', filedAt: new Date(Date.now() - 3_600_000), updatedAt: new Date(Date.now() - 3_600_000),
  reporter: RESTRICTED.owner, context: { workspaceId: RESTRICTED.id }, images: [], links: [],
}

const VENDORS: AdminResourceVendor[] = [
  { vendorId: 'google', displayName: 'Google', autoProvisions: false, enabled: true, resources: [] },
  { vendorId: 'github', displayName: 'GitHub', autoProvisions: false, enabled: true, resources: [] },
  { vendorId: 'context', displayName: 'Context Library', autoProvisions: true, ambientMode: 'optional' },
]

const chat = (id: number, title: string, minutes: number, more: Partial<AiChatMetadata> = {}): AiChatMetadata => ({
  id, title, started: ago((minutes + 600) * MINUTE), lastActive: ago(minutes * MINUTE), mode: 'review', ...more,
})

const CHATS: AiChatMetadata[] = [
  chat(5, 'Budget review', 2, { activeAgent: MODEL }),
  chat(4, 'Share the plan with finance', 40, { awaitingDecision: true, pendingActions: 1 }),
  chat(3, 'Weekly digest', 300, { spawnerId: 12, spawnerName: 'Digest', lastTurnFailed: true }),
  chat(2, 'Roadmap draft', 26 * 60),
  chat(1, '', 9 * 24 * 60),
]

const connectionsOf = (by: AiChatAuthorInfo): AdminGatekeeperInfo[] => [
  {
    id: 10, resourceTitle: 'Q3 numbers', vendorId: 'google', createdBy: by,
    creationSpec: { type: 'gatekeeper', vendorId: 'google', typeUrlPattern: 'https://docs.google.com/spreadsheets/*' },
    bindings: [{ gadgetId: 1, name: 'SHEET' }, { gadgetId: 2, name: 'NUMBERS' }], hooks: [],
  },
  {
    id: 11, resourceTitle: 'acme/roadmap', vendorId: 'github', createdBy: profile('bao@example.com'),
    creationSpec: { type: 'gatekeeper', vendorId: 'github', typeUrlPattern: 'https://github.com/*' },
    bindings: [{ gadgetId: 1, name: 'REPO' }],
    hooks: [{ id: 1, gatekeeperId: 11, gadgetId: 1, vendorId: 'github', description: { title: 'New pull requests', description: '' }, enabled: true }],
  },
  { id: 12, createdBy: by, creationSpec: { type: 'agentSpawner', config: { displayName: 'Digest', modelId: 'sonnet' } }, bindings: [{ gadgetId: 3, name: 'DIGEST' }], hooks: [] },
  { id: 13, createdBy: by, creationSpec: { type: 'aiModel', modelId: 'sonnet', provider: 'anthropic', modelName: 'claude-sonnet-4-6' }, bindings: [], hooks: [] },
  { id: 14, vendorId: 'context', creationSpec: { type: 'ambient', vendorId: 'context', accountId: 1 }, bindings: [], hooks: [] },
]

// As the Metadata level gives them: titles, states, resources and times, and nothing an entry did or read.
const entry = (id: number, minutes: number, resourceTitle: string, from: ActionLogEntry['from'], chatId?: number) => ({
  id, gatekeeperId: 10, from, chatId, resourceTitle, createdAt: ago(minutes * MINUTE),
})
const done = (title: string) => ({ title, description: '', implementsRevert: false, autoApprovable: true })

const ACTIONS: ActionLogEntry[] = [
  { ...entry(14, 3, 'Q3 numbers', 'agent', 5), type: 'observation', state: 'approved', description: { title: 'Sheet values', description: '' } },
  { ...entry(13, 40, 'Finance shared drive', 'agent', 4), type: 'action', state: 'pending', description: done('Share “Q3 plan” with finance') },
  { ...entry(12, 90, 'acme/roadmap', 'gadget'), type: 'action', state: 'approved', autoApproved: true, resolvedBy: profile('ada@example.com'), appliedAt: ago(89 * MINUTE), description: done('Comment on a pull request') },
  { ...entry(11, 300, 'Q3 numbers', 'hook'), type: 'observation', state: 'approved', description: { title: 'Sheet values', description: '' } },
  { ...entry(10, 320, 'acme/roadmap', 'agent', 3), type: 'bindHook', state: 'approved', hookId: 1, enabled: true, description: { title: 'New pull requests', description: '' } },
  { ...entry(9, 26 * 60, 'Q3 numbers', 'agent', 2), type: 'action', state: 'rejected', resolvedBy: profile('bao@example.com'), appliedAt: ago(25 * 60 * MINUTE), description: done('Add a row') },
  { ...entry(8, 27 * 60, 'Q3 numbers', 'agent', 2), type: 'action', state: 'approved', resolvedBy: profile('ada@example.com'), appliedAt: ago(26 * 60 * MINUTE), description: done('Rename a sheet') },
  { ...entry(7, 3 * 24 * 60, 'acme/roadmap', 'user', 2), type: 'observation', state: 'approved', description: { title: 'Repository files', description: '' } },
  { ...entry(6, 4 * 24 * 60, 'Q3 numbers', 'agent', 1), type: 'observation', state: 'approved', description: { title: '', description: '' } },
  { ...entry(5, 5 * 24 * 60, 'Q3 numbers', 'agent', 1), type: 'action', state: 'approved', resolvedBy: profile('ada@example.com'), appliedAt: ago(5 * DAY - HOUR), description: done('Add a chart') },
  { ...entry(4, 9 * 24 * 60, 'acme/roadmap', 'agent', 1), type: 'observation', state: 'approved', description: { title: 'Open issues', description: '' } },
]

// A page of the activity is this many entries, so that the preview has an older one to load.
const ACTIONS_PAGE = 6

// One page of a listing narrowed to what the search says, a few at a time so that there is more to load.
const pageOf = <Row,>(rows: Row[], says: (row: Row) => string[], { query, cursor }: { query?: string; cursor?: string } = {}, size: number) => {
  const wanted = query?.trim().toLowerCase()
  const matching = wanted ? rows.filter((row) => says(row).some((text) => text.toLowerCase().includes(wanted))) : rows
  const start = Number(cursor ?? 0)
  return { rows: matching.slice(start, start + size), nextCursor: start + size < matching.length ? String(start + size) : undefined }
}

// The parts of each view the directory reads.
type WorkspaceReads = Pick<AdminWorkspaceView, 'describe' | 'getDiagnostics' | 'listChats' | 'listGatekeepers' | 'listActions' | 'listObservers' | 'getChat'>
type UserReads = Pick<AdminUserView, 'describe' | 'listWorkspaces' | 'listConnectedAccounts' | 'listSessions'>

const workspaceReads = (workspace: AdminWorkspaceRecord, expiresAt: Date): WorkspaceReads => {
  const by = profile(workspace.owner.id)
  return {
    describe: async () => ({
      id: workspace.id,
      title: workspace.title,
      containsRestrictedData: workspace === RESTRICTED,
      ownerInvitesOnly: workspace === RESTRICTED,
      owner: by,
      workpieces: [
        { id: 1, urlId: 'previewgadget000000001', type: 'gadget', title: 'Roadmap' },
        { id: 2, urlId: 'previewgadget000000002', type: 'gadget', title: 'Budget' },
        { id: 3, urlId: 'previewgadget000000003', type: 'gadget', title: 'Weekly digest' },
      ],
      collaborators: [
        { profile: profile('bao@example.com'), addedBy: [{ type: 'user', sharer: by.id, created: ago(30 * DAY), role: 'build' }], access: { role: 'build' } },
        { profile: profile('hana@example.com'), addedBy: [{ type: 'user', sharer: by.id, created: ago(DAY), role: 'use', gadgetId: 1 }], access: { role: 'use', gadgetIds: [1, 2] } },
      ],
      access: 'metadata',
      grants: workspace === GRANTED
        ? [{ id: 'grant-1', level: 'content', source: 'owner', scope: 'workspace', grantedBy: { id: by.id, name: by.name }, grantedAt: ago(10 * HOUR), expiresAt: ahead(62 * HOUR) }]
        : [],
      expiresAt,
    }),
    getDiagnostics: async () => ({
      storageVersion: 3,
      instanceStartedAt: ago(5 * HOUR),
      sessions: { build: 4, use: 1 },
      activeAgentChatIds: [5],
      pendingAgentCalls: 0,
      pendingActions: 1,
      chats: CHATS.length,
      hooks: { total: 1, enabled: 1 },
      observers: 2,
      storageBytes: 12_440_000,
      present: [
        { key: 'a', user: profile('bao@example.com'), role: 'build' },
        { key: 'b', user: profile('bao@example.com'), role: 'build' },
        { key: 'c', user: profile('hana@example.com'), role: 'use' },
      ],
    }),
    listChats: async () => CHATS,
    listGatekeepers: async () => connectionsOf(by),
    listActions: async ({ beforeId } = {}) => {
      const entries = ACTIONS.filter(({ id }) => beforeId === undefined || id < beforeId).slice(0, ACTIONS_PAGE)
      const last = entries.at(-1)
      return { entries, nextBeforeId: last && ACTIONS.some(({ id }) => id < last.id) ? last.id : undefined }
    },
    // Nobody it is shared with has a record of getting in or of being refused.
    listObservers: async () => [],
    // What a grant lets an admin read of a chat: one thing said.
    getChat: async (chatId) => ({
      messages: [{ chatId, sequence: 1, timestamp: new Date(Date.now() - 3_600_000), author: by, type: 'message', message: 'Can you draft the summary from last week’s notes?' }],
    }),
  }
}

const userReads = (user: AdminUserRecord, expiresAt: Date): UserReads => {
  const owned = WORKSPACES.filter((workspace) => workspace.owner.id === user.id)
  const shared = WORKSPACES.filter((workspace) => workspace.owner.id !== user.id).slice(0, 2)
  return {
    describe: async () => ({
      profile: profile(user.id),
      created: user.created,
      lastLogin: user.lastLogin,
      isAdmin: user.isAdmin,
      hasPassword: !user.id.includes('@'),
      onboardingCompleted: true,
      counts: { ownedWorkspaces: owned.length, sharedWorkspaces: shared.length, connectedAccounts: 3, models: 1, sessions: 2, ownBlueprints: 1, libraryBlueprints: 4 },
      expiresAt,
    }),
    listWorkspaces: async () => [
      ...owned.map(({ id, title, created, lastActive }) => ({ id, title, created: created ?? ago(500 * DAY), lastActive })),
      ...shared.map(({ id, title, owner: whose }, index) => ({ id, title, owner: profile(whose.id), role: index === 0 ? 'build' as const : 'use' as const, created: ago(20 * DAY), lastActive: ago((index + 1) * DAY) })),
    ],
    listConnectedAccounts: async () => [
      { id: 1, vendorId: 'google', autoProvisioned: false, credentialExpiresAt: ahead(40 * MINUTE), credentialsExpired: false },
      { id: 2, vendorId: 'github', autoProvisioned: false, credentialsExpired: true },
      { id: 3, vendorId: 'context', autoProvisioned: true, credentialsExpired: false },
    ],
    listSessions: async () => ({
      total: 2,
      sessions: [{ created: ago(2 * HOUR) }, { created: ago(9 * DAY), expiresAt: ahead(21 * DAY) }],
    }),
  }
}

/**
 * A view as the directory holds one: what `inspectWorkspace()` or `inspectUser()` gives before
 * it resolves, which is a stub of the view already. Each of its calls takes a moment and is
 * refused where `refusal` gives a reason then, and a view whose open was `broken` says so.
 */
const held = <Reads extends object>(reads: Reads, refusal: () => Error | undefined, broken?: Error) => ({
  ...Object.fromEntries(Object.entries(reads).map(([name, read]) => [name, async (...args: unknown[]) => {
    await previewDelay()
    const refused = broken ?? refusal()
    if (refused) throw refused
    return (read as (...given: unknown[]) => unknown)(...args)
  }])),
  [Symbol.dispose]: () => {},
  onRpcBroken: (callback: (error: unknown) => void) => {
    if (broken) void previewDelay().then(() => callback(broken))
  },
})

const STATES = {
  ready: 'People and workspaces',
  expiring: 'Views that run out',
  off: 'Inspection off',
  failed: 'Couldn’t be listed',
  loading: 'Loading',
} as const
type State = keyof typeof STATES

// How long a view lasts where it runs out while it is looked at.
const SHORT_VIEW = 20_000

/**
 * A deployment whose accounts and workspaces are the ones above: its listings a few at a time,
 * and a view of each that answers what the directory reads of one. A view lasts a quarter of an
 * hour, or twenty seconds where they are to run out; with inspection off every open is refused.
 * A workspace's content is asked for once, after which a request for it is pending.
 */
export const directoryPreviewAdmin = (state: State = 'ready') => {
  const requested = new Set<string>()
  const open = <Reads extends object>(found: boolean, missing: 'workspaceNotFound' | 'userNotFound', reads: (expiresAt: Date) => Reads) => {
    const expiresAt = ahead(state === 'expiring' ? SHORT_VIEW : 15 * MINUTE)
    const broken = state === 'off'
      ? createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.accessOff)
      : found ? undefined : createAdminAccessError(ADMIN_ACCESS_ERROR_CODES[missing])
    return held(reads(expiresAt), () => (Date.now() > expiresAt.getTime() ? createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.viewExpired) : undefined), broken)
  }
  const listing = <Page,>(page: () => Page) =>
    state === 'loading' ? never<Page>() : previewDelay().then(() => {
      if (state === 'failed') throw new Error('The directory couldn’t be reached.')
      return page()
    })

  return previewAdmin({
    listUsers: (options) => listing(() => {
      const { rows, nextCursor } = pageOf(PEOPLE, ({ id, name }) => [id, name], options, 5)
      return { users: rows, nextCursor }
    }),
    listWorkspaces: (options) => listing(() => {
      const { rows, nextCursor } = pageOf(WORKSPACES, ({ id, title, owner: whose }) => [id, title, whose.id], options, 4)
      return { workspaces: rows, nextCursor }
    }),
    inspectWorkspace: (id) => {
      const workspace = WORKSPACES.find((listed) => listed.id === id)
      return open(workspace !== undefined, 'workspaceNotFound', (expiresAt) => workspaceReads(workspace ?? GRANTED, expiresAt)) as unknown as ReturnType<AdminApi['inspectWorkspace']>
    },
    inspectUser: (id) => {
      const user = PEOPLE.find((listed) => listed.id === id)
      return open(user !== undefined, 'userNotFound', (expiresAt) => userReads(user ?? person(ME), expiresAt)) as unknown as ReturnType<AdminApi['inspectUser']>
    },
    requestContentAccess: async (id, reason) => {
      await previewDelay()
      const workspace = WORKSPACES.find((listed) => listed.id === id)
      if (!workspace) throw createAdminAccessError(ADMIN_ACCESS_ERROR_CODES.workspaceNotFound)
      if (requested.has(id)) throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestPending)
      requested.add(id)
      return {
        id: `request-${requested.size}`, workspaceId: id, workspaceTitle: workspace.title, workspaceOwner: workspace.owner.id, reason,
        requestedBy: ME, via: 'api', requestedAt: new Date(), expiresAt: ahead(DAY), state: 'pending',
      }
    },
  })
}

const SUMMARY = {
  settings: { ...PREVIEW_ADMIN_SETTINGS, resourceVendors: VENDORS, adminWorkspaceAccess: { effective: 'content', chosen: 'content', max: 'content' } as const },
}

/** The deployment's people and workspaces part, over a fake deployment, kept by what is opened in it as the address keeps it in the app. */
export const AdminDirectoryPreview = () => {
  const [state, setState] = useState<State>('ready')
  const [list, setList] = useState<DirectoryList>('people')
  const [target, setTarget] = useState<InspectTarget>()
  const [reasons, setReasons] = useState<ReadonlyMap<string, string>>(new Map())
  return (
    <Section title="AdminDirectory (an admin’s people and workspaces part: the deployment’s accounts and its workspaces, a few at a time under a search the server makes; the reason asked before one is opened, once for each; a workspace with its summary, chats, connections, sharing and activity, and the way to ask to read its content, which Q3 planning’s owner already gives; an account with its summary, workspaces, connections and sessions; each tab read only as it is first shown; views that run out after twenty seconds; with inspection turned off; a listing that couldn’t be read; and while it loads)">
      <div className="flex w-full flex-col gap-3">
        <div className="flex flex-wrap gap-1.5">
          {Object.entries(STATES).map(([key, label]) => (
            <Button
              key={key}
              variant={key === state ? 'primary' : 'secondary'}
              onClick={() => {
                setState(key as State)
                setTarget(undefined)
                setReasons(new Map())
              }}
            >
              {label}
            </Button>
          ))}
        </div>
        <div className="flex w-full max-w-3xl flex-col gap-12 rounded-3xl bg-kumo-base py-6 ring-1 ring-kumo-line">
          <AdminSummaryPreview summary={SUMMARY}>
            {/* A deployment of its own for each state, as nothing is asked of one twice. */}
            <AdminCapabilityProvider key={state} admin={directoryPreviewAdmin(state)}>
              <AdminDirectory
                list={list}
                onListChange={setList}
                target={target}
                onOpen={setTarget}
                reasons={reasons}
                onReason={(opened, reason) => setReasons((given) => new Map(given).set(reasonKey(opened, RESTRICTED_REPORT.id), reason))}
                reportId={RESTRICTED_REPORT.id}
                knownReport={RESTRICTED_REPORT}
                onShowWorkspaceAudit={() => {}}
              />
            </AdminCapabilityProvider>
          </AdminSummaryPreview>
        </div>
      </div>
    </Section>
  )
}
