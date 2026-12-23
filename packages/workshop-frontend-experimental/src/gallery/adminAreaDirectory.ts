import {
  ADMIN_GRANT_ERROR_CODES,
  createAdminGrantError,
  type ActionLogEntry,
  type AdminAccessGrant,
  type AdminApi,
  type AdminContentRequest,
  type AdminGatekeeperInfo,
  type AdminObserver,
  type AdminUserRecord,
  type AdminWorkspaceRecord,
  type AiChatMessage,
  type AiChatMetadata,
  type CollaboratorInfo,
} from '@gadgets/workshop-shared/api'
import { previewAdmin, previewDelay } from './adminPreview'

// The people and workspaces of the fake deployment the whole admin area is drawn over. They are
// the ones its reports and its audit log name (`AdminReportsPreview`, `AdminAuditPreview`), so
// that a report's workspace is the one a click on it opens.

const HOUR = 3_600_000
const ago = (hours: number) => new Date(Date.now() - hours * HOUR)
const ahead = (hours: number) => new Date(Date.now() + hours * HOUR)

const person = (id: string, name: string) => ({ type: 'user' as const, id, name })

const ADA = person('ada', 'Ada Lovelace')
const GRACE = person('grace', 'Grace Hopper')
const RITA = person('rita@example.test', 'Rita Reporter')
const LINUS = person('linus@example.test', 'Linus Park')
const MARGARET = person('margaret@example.test', 'Margaret Chen')
const KATHERINE = person('katherine@example.test', 'Katherine Osei')
const TOMAS = person('tomas@example.test', 'Tomás Rivera')
const PRIYA = person('priya@example.test', 'Priya Nair')

const USERS: AdminUserRecord[] = [
  { ...ADA, isAdmin: true, created: ago(24 * 320), lastLogin: ago(1) },
  { ...GRACE, isAdmin: true, created: ago(24 * 320), lastLogin: ago(3) },
  { ...KATHERINE, isAdmin: false, created: ago(24 * 130), lastLogin: ago(20) },
  { ...LINUS, isAdmin: false, created: ago(24 * 280), lastLogin: ago(50) },
  { ...MARGARET, isAdmin: false, created: ago(24 * 260), lastLogin: ago(24 * 6) },
  { ...PRIYA, isAdmin: false, created: ago(24 * 66), lastLogin: ago(24 * 3) },
  { ...RITA, isAdmin: false, created: ago(24 * 180), lastLogin: ago(2) },
  { ...TOMAS, isAdmin: false, created: ago(24 * 110), lastLogin: ago(24 * 78) },
]

type FakeWorkspace = AdminWorkspaceRecord & {
  collaborators: CollaboratorInfo[]
  grant?: AdminAccessGrant
  chats: AiChatMetadata[]
  connections: AdminGatekeeperInfo[]
  actions: ActionLogEntry[]
  restricted?: true
  /** How each collaborator stands with its connections, where the workspace keeps a record. */
  observers?: AdminObserver[]
}

const build = (profile: ReturnType<typeof person>): CollaboratorInfo => ({ profile, access: { role: 'build' }, addedBy: [] })
const use = (profile: ReturnType<typeof person>): CollaboratorInfo => ({ profile, access: { role: 'use', gadgetIds: [2] }, addedBy: [] })

// Only what the admin area reads of a chat, a connection and an action.
const chat = (id: number, title: string, hoursAgo: number, marks: Partial<AiChatMetadata> = {}) =>
  ({ id, title, started: ago(hoursAgo + 40), lastActive: ago(hoursAgo), mode: 'review', ...marks }) as AiChatMetadata
const connection = (id: number, vendorId: string, resourceTitle: string, createdBy: ReturnType<typeof person>, bindings: number) => ({
  id, vendorId, resourceTitle, createdBy,
  creationSpec: { type: 'gatekeeper', vendorId, resourceUrl: `https://${vendorId}.example.com/${id}`, typeUrlPattern: 'https://*' },
  bindings: Array.from({ length: bindings }, (_, index) => ({ gadgetId: index + 2, name: `SOURCE_${index + 1}` })),
  hooks: [],
}) as unknown as AdminGatekeeperInfo
const action = (id: number, hoursAgo: number, resourceTitle: string, type: ActionLogEntry['type'], from: ActionLogEntry['from'], state: string) =>
  ({ id, type, from, resourceTitle, createdAt: ago(hoursAgo), state, chatId: 4, description: { title: '', description: '' } }) as unknown as ActionLogEntry

// One who got in, and one a connection refused when they last tried.
const verified = (profile: ReturnType<typeof person>, gatekeeperId: number, vendorId: string): AdminObserver =>
  ({ profile, accountChoices: [{ gatekeeperId, accountId: 3, vendorId }] })
const refusedBy = (profile: ReturnType<typeof person>, gatekeeperId: number, vendorId: string, hoursAgo: number, gadgetId?: number): AdminObserver =>
  ({ profile, accountChoices: [], lastRefusal: { at: ago(hoursAgo), ...(gadgetId !== undefined && { gadgetId }), connections: [{ gatekeeperId, vendorId, cause: 'requirements_denied' }] } })

// What was said in a chat, as a grant lets an admin read it.
const CLAUDE = { type: 'agent' as const, id: 'claude', name: 'Claude' }
const said = (sequence: number, hoursAgo: number, author: ReturnType<typeof person> | typeof CLAUDE, message: string, more: object = {}) =>
  ({ chatId: 4, sequence, timestamp: ago(hoursAgo), author, type: 'message', message, ...more }) as AiChatMessage
const CHART_CHAT: AiChatMessage[] = [
  said(1, 30, RITA, 'Connect the Q3 numbers sheet and redraw the quarterly chart.'),
  said(2, 30, CLAUDE, 'The sheet is connected. The chart reads A1:F20, but the data now starts in row 4, so every series is empty.', { toolCalls: [{}, {}] }),
  { chatId: 4, sequence: 3, timestamp: ago(30), author: CLAUDE, type: 'changes' } as AiChatMessage,
  said(4, 29, RITA, 'It worked last week. Can you make it follow the data wherever it starts?'),
  said(5, 2, CLAUDE, 'I’m changing the gadget to find the header row instead of assuming it is the first.', { reasoning: '…' }),
]

const ownerGrant = (id: string, by: ReturnType<typeof person>, hoursLeft: number): AdminAccessGrant => ({
  id, level: 'content', source: 'owner', scope: 'workspace', grantedBy: { id: by.id, name: by.name }, reportId: 'r-1',
  grantedAt: ago(72 - hoursLeft), expiresAt: ahead(hoursLeft),
})

const WORKSPACES: FakeWorkspace[] = [
  {
    id: 'ws-quarterly', title: 'Quarterly numbers', owner: RITA, created: ago(24 * 48), lastActive: ago(2),
    collaborators: [build(LINUS), use(MARGARET)],
    observers: [verified(LINUS, 11, 'google')],
    grant: ownerGrant('grant-1', RITA, 40),
    chats: [chat(4, 'Chart from the Q3 sheet', 2, { activeAgent: person('claude', 'Claude') }), chat(3, 'Weekly summary', 24 * 6), chat(1, 'Set up', 24 * 47)],
    connections: [connection(11, 'google', 'Q3 numbers', RITA, 2)],
    actions: [
      action(31, 2, 'Q3 numbers', 'observation', 'agent', 'approved'),
      action(30, 26, 'Q3 numbers', 'observation', 'gadget', 'approved'),
      action(29, 24 * 6, 'Q3 numbers', 'action', 'agent', 'approved'),
    ],
  },
  {
    id: 'ws-roadmap', title: 'Roadmap', owner: MARGARET, created: ago(24 * 250), lastActive: ago(24 * 6),
    collaborators: [build(KATHERINE), build(PRIYA)],
    chats: [chat(9, 'Export to slides', 24 * 6, { lastTurnFailed: true }), chat(2, 'H1 planning', 24 * 30)],
    connections: [connection(5, 'google', 'Roadmap deck', MARGARET, 1), connection(6, 'github', 'acme/roadmap', KATHERINE, 1)],
    actions: [action(88, 24 * 6, 'Roadmap deck', 'action', 'agent', 'pending')],
  },
  {
    id: 'ws-rca', title: 'Customer RCA generator', owner: KATHERINE, created: ago(24 * 90), lastActive: ago(20), restricted: true,
    collaborators: [build(TOMAS), use(PRIYA)],
    // Tomás, who can edit it, and Priya, who was given one gadget of it to use.
    observers: [refusedBy(TOMAS, 4, 'google', 21), refusedBy(PRIYA, 4, 'google', 20, 2)],
    chats: [chat(12, 'RCA for the November outage', 20, { awaitingDecision: true }), chat(7, 'Template tweaks', 24 * 19)],
    connections: [connection(3, 'wiki', 'Runbooks', KATHERINE, 1), connection(4, 'google', 'RCA drafts', KATHERINE, 1)],
    actions: [action(140, 20, 'Runbooks', 'observation', 'agent', 'approved'), action(139, 22, 'RCA drafts', 'action', 'agent', 'approved')],
  },
  {
    id: 'ws-notes', title: 'Meeting notes', owner: LINUS, created: ago(24 * 270), lastActive: ago(50),
    collaborators: [build(MARGARET)],
    chats: [chat(5, 'Monday sync', 50)],
    connections: [],
    actions: [],
  },
  {
    id: 'ws-backlog', title: 'Backlog automation', owner: PRIYA, created: ago(24 * 60), lastActive: ago(24 * 3),
    collaborators: [],
    chats: [chat(6, 'Triage rules', 24 * 3)],
    connections: [connection(2, 'github', 'acme/backlog', PRIYA, 3)],
    actions: [action(52, 24 * 3, 'acme/backlog', 'bindHook', 'user', 'approved')],
  },
  {
    id: 'ws-hiring', title: 'Hiring tracker', owner: LINUS, created: ago(24 * 200), lastActive: ago(24 * 9),
    collaborators: [use(GRACE)],
    chats: [chat(8, 'Pipeline view', 24 * 9)],
    connections: [connection(1, 'google', 'Candidates', LINUS, 1)],
    actions: [],
  },
]

const matches = (query: string | undefined, ...texts: string[]) => !query?.trim() || texts.some((text) => text.toLowerCase().includes(query.trim().toLowerCase()))

// A view's handle as the admin area holds one: it is let go of, and told when it breaks.
const held = <Methods extends object>(methods: Methods) => ({ ...methods, onRpcBroken: () => {}, [Symbol.dispose]: () => {} })

// What a workspace's view answers, of what the admin area asks of one.
const workspaceView = (workspace: FakeWorkspace) => held({
  describe: async () => {
    await previewDelay()
    return {
      id: workspace.id, title: workspace.title, totalCost: 4.2, containsRestrictedData: workspace.restricted === true, ownerInvitesOnly: false,
      owner: workspace.owner, collaborators: workspace.collaborators, access: 'metadata' as const,
      workpieces: [{ id: 2, urlId: 'g2', type: 'gadget', title: 'Dashboard' }, { id: 3, urlId: 'g3', type: 'gadget', title: 'Report' }],
      grants: workspace.grant ? [workspace.grant] : [],
      expiresAt: ahead(1),
    }
  },
  getDiagnostics: async () => {
    await previewDelay()
    return {
      storageVersion: 12, instanceStartedAt: ago(30), sessions: { build: 1, use: 0 },
      activeAgentChatIds: workspace.chats.filter(({ activeAgent }) => activeAgent).map(({ id }) => id),
      pendingAgentCalls: 0, pendingActions: workspace.actions.filter(({ state }) => (state as string) === 'pending').length,
      chats: workspace.chats.length, hooks: { total: 1, enabled: 1 }, observers: workspace.collaborators.length, storageBytes: 12_400_000,
      present: workspace.lastActive && Date.now() - workspace.lastActive.getTime() < 6 * HOUR ? [{ key: 'p1', user: workspace.owner, role: 'build' }] : [],
    }
  },
  listChats: async () => {
    await previewDelay()
    return workspace.chats
  },
  listGatekeepers: async () => {
    await previewDelay()
    return workspace.connections
  },
  listActions: async () => {
    await previewDelay()
    return { entries: workspace.actions }
  },
  listObservers: async () => {
    await previewDelay()
    return workspace.observers ?? []
  },
  getChat: async (_chatId: number, beforeSequence?: number) => {
    await previewDelay()
    // Two pages, as a chat whose context was compacted once has, so that the way to the earlier one shows.
    return beforeSequence === undefined
      ? { messages: CHART_CHAT.slice(2), compacted: { to: CHART_CHAT[2].sequence, summary: 'Rita connected the Q3 sheet and asked for a chart of it.' } }
      : { messages: CHART_CHAT.slice(0, 2) }
  },
})

// What an account's view answers.
const userView = (user: AdminUserRecord) => {
  const owned = WORKSPACES.filter(({ owner }) => owner.id === user.id)
  const shared = WORKSPACES.filter(({ collaborators }) => collaborators.some(({ profile }) => profile.id === user.id))
  return held({
    describe: async () => {
      await previewDelay()
      return {
        profile: person(user.id, user.name), created: user.created, lastLogin: user.lastLogin, isAdmin: user.isAdmin, hasPassword: false, onboardingCompleted: true,
        counts: { ownedWorkspaces: owned.length, sharedWorkspaces: shared.length, connectedAccounts: 2, models: 0, sessions: 2, ownBlueprints: 1, libraryBlueprints: 3 },
        expiresAt: ahead(1),
      }
    },
    listWorkspaces: async () => {
      await previewDelay()
      return [
        ...owned.map(({ id, title, created, lastActive }) => ({ id, title, totalCost: 4.2, created: created!, lastActive })),
        ...shared.map(({ id, title, owner, created, lastActive, collaborators }) => ({
          id, title, totalCost: 0, owner, role: collaborators.find(({ profile }) => profile.id === user.id)!.access.role, created: created!, lastActive,
        })),
      ]
    },
    listConnectedAccounts: async () => {
      await previewDelay()
      return [
        { id: 1, vendorId: 'google', autoProvisioned: false, credentialsExpired: false, credentialExpiresAt: ahead(24 * 20) },
        { id: 2, vendorId: 'context', autoProvisioned: true, credentialsExpired: false },
      ]
    },
    listSessions: async () => {
      await previewDelay()
      return { total: 2, sessions: [{ created: ago(2) }, { created: ago(24 * 12), expiresAt: ahead(24 * 18) }] }
    },
  })
}

/**
 * The fake deployment's people and workspaces, found and looked into as the server's are: the
 * listings narrowed by what is typed, a workspace's view and an account's each answering what the
 * admin area asks of one, and a request to read a workspace's content, which is refused for one
 * that already has a request waiting. `requests` lets the area's other parts see a request made here.
 */
export const areaDirectoryAdmin = (requests: { add: (request: AdminContentRequest) => void; pending: (workspaceId: string) => boolean }) => {
  return previewAdmin({
    listUsers: async ({ query } = {}) => {
      await previewDelay()
      return { users: USERS.filter(({ id, name }) => matches(query, id, name)) }
    },
    listWorkspaces: async ({ query, owner } = {}) => {
      await previewDelay()
      return {
        workspaces: WORKSPACES
          .filter((workspace) => (!owner || workspace.owner.id === owner) && matches(query, workspace.id, workspace.title, workspace.owner.id))
          .map(({ id, title, owner: listedOwner, created, lastActive }) => ({ id, title, owner: listedOwner, created, lastActive })),
      }
    },
    inspectWorkspace: ((workspaceId: string) => {
      const workspace = WORKSPACES.find(({ id }) => id === workspaceId)
      return workspaceView(workspace ?? { ...WORKSPACES[0]!, id: workspaceId, title: '', collaborators: [], chats: [], connections: [], actions: [], grant: undefined })
    }) as unknown as AdminApi['inspectWorkspace'],
    inspectUser: ((userId: string) => userView(USERS.find(({ id }) => id === userId) ?? { id: userId, name: userId, isAdmin: false })) as unknown as AdminApi['inspectUser'],
    requestContentAccess: async (workspaceId, reason) => {
      await previewDelay()
      if (requests.pending(workspaceId)) throw createAdminGrantError(ADMIN_GRANT_ERROR_CODES.requestPending)
      const workspace = WORKSPACES.find(({ id }) => id === workspaceId)
      const request: AdminContentRequest = {
        id: `req-${workspaceId}`, workspaceId, workspaceTitle: workspace?.title ?? '', workspaceOwner: workspace?.owner.id ?? '', reason,
        requestedBy: ADA.id, via: 'api', requestedAt: new Date(), expiresAt: ahead(24), state: 'pending',
      }
      requests.add(request)
      return request
    },
    writeWorkspace: async (workspaceId, action, args) => {
      await previewDelay()
      const workspace = WORKSPACES.find(({ id }) => id === workspaceId)
      // A stopped turn leaves the chat with no agent at work.
      if (workspace && action === 'stopAgent') workspace.chats = workspace.chats.map((listed) => (listed.id === args.chatId ? { ...listed, activeAgent: undefined } : listed))
    },
    endWorkspaceGrant: async (workspaceId) => {
      await previewDelay()
      const workspace = WORKSPACES.find(({ id }) => id === workspaceId)
      if (workspace) workspace.grant = undefined
    },
  })
}
