import { describe, expect, it } from 'vitest'
import type {
  AiChatMetadata,
  OutputSummary,
  UnreadThread,
  WorkspaceMetadataWithTimestamps,
} from '@gadgets/workshop-shared/api'
import { buildSidebarModel, isProject, rememberRuns, type SidebarInputs } from './sidebarModel'
import { recentChatKey } from './useRecentChats'

const ME = 'me@example.com'
const ANA = { type: 'user', id: 'ana@example.com', name: 'Ana' } as const
const at = (minute: number) => new Date(Date.UTC(2026, 11, 17, 12, minute))

const workspace = (id: string, over: Partial<WorkspaceMetadataWithTimestamps> = {}): WorkspaceMetadataWithTimestamps =>
  ({ id, title: `Workspace ${id}`, created: at(0), lastActive: at(0), ...over })

const head = (workspaceId: string, chatId: number, over: Partial<UnreadThread> = {}): UnreadThread => ({
  workspaceId, chatId, unreadMessageCount: 0, readThroughSequence: 0,
  chatTitle: `Chat ${workspaceId}/${chatId}`, latestSequence: 1, latestActivityAt: at(chatId), ...over,
})

const output = (workspaceId: string, workpieceId: number, title: string): OutputSummary =>
  ({ workspaceId, workpieceId, title, workspaceTitle: '', created: at(0), lastActive: at(0) })

const meta = (id: number, over: Partial<AiChatMetadata> = {}): AiChatMetadata =>
  ({ id, title: `Chat ${id}`, mode: 'auto', started: at(0), lastActive: at(id), ...over })

const inputs = ({ workspaces, heads = [], outputs = [], ...rest }: {
  workspaces: WorkspaceMetadataWithTimestamps[]
  heads?: UnreadThread[]
  outputs?: OutputSummary[]
} & Partial<Omit<SidebarInputs, 'workspaces' | 'outputs'>>): SidebarInputs => ({
  workspaces: new Map(workspaces.map((w) => [w.id, w])),
  recent: {
    chats: new Map(heads.map((h) => [recentChatKey(h.workspaceId, h.chatId), h])),
    unreadByWorkspace: new Map(),
  },
  outputs: new Map([...new Set(outputs.map((o) => o.workspaceId))]
    .map((id) => [id, outputs.filter((o) => o.workspaceId === id)])),
  summaries: new Map(),
  openProject: undefined,
  openReadStates: undefined,
  knownRuns: new Map(),
  currentUserId: ME,
  ...rest,
})

describe('isProject', () => {
  const own = { owner: undefined, pinned: undefined }
  it.each([
    ['a lone chat', own, false, 1, false],
    ['a workspace with no chat', own, false, 0, false],
    ['a kept gadget', own, true, 1, true],
    ['a workspace shared with the user', { owner: ANA }, false, 0, true],
    ['a pinned workspace', { pinned: true }, false, 1, true],
    ['more than one chat', own, false, 2, true],
  ])('%s', (_, ws, hasKeptGadget, chatCount, expected) => {
    expect(isProject({ workspace: ws, hasKeptGadget, chatCount })).toBe(expected)
  })
})

describe('rememberRuns', () => {
  it('adds new runs and returns the same map when nothing is new', () => {
    const project = { workspaceId: 'a', chats: [meta(1), meta(2, { spawnerId: 7 }), meta(3, { spawnerName: 'Old' })] }
    const known = rememberRuns(new Map([['a', new Set([2])]]), project)
    expect([...known.get('a')!]).toEqual([2, 3])
    expect(rememberRuns(known, project)).toBe(known)
  })
})

describe('buildSidebarModel', () => {
  it('splits projects from chats and orders each by last activity', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [
        workspace('lone', { lastActive: at(1) }),
        workspace('empty', { lastActive: at(2) }),
        workspace('two', { lastActive: at(1) }),
        workspace('kept', { lastActive: at(30) }),
        workspace('shared', { owner: ANA, lastActive: at(0) }),
        workspace('pinned', { pinned: true }),
      ],
      heads: [head('lone', 10), head('two', 3), head('two', 4), head('shared', 40)],
      outputs: [output('kept', 1, 'App')],
    }))
    expect(model.pinned.map((p) => p.workspace.id)).toEqual(['pinned'])
    expect(model.projects.map((p) => p.workspace.id)).toEqual(['shared', 'kept', 'two'])
    expect(model.chats.map((c) => [c.workspace.id, c.chat?.chatId, c.title])).toEqual([
      ['lone', 10, 'Chat lone/10'],
      ['empty', undefined, 'Workspace empty'],
    ])
    expect(model.projects[2].chats.map((c) => c.chatId)).toEqual([4, 3])
  })

  it('shows an untitled project under its latest chat', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [workspace('a', { title: 'Untitled Workspace', pinned: true })],
      heads: [head('a', 1, { chatTitle: 'Older' }), head('a', 2, { chatTitle: 'Fix totals' })],
    }))
    expect(model.pinned[0].title).toBe('Fix totals')
  })

  it('derives row status, unread and the other author', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [workspace('a', { pinned: true })],
      heads: [
        head('a', 1, { working: true, waiting: { kind: 'approval' }, unreadMessageCount: 2 }),
        head('a', 2, { waiting: { kind: 'action' }, unreadMessageCount: 2 }),
        head('a', 3, { unreadMessageCount: 2, latestAuthor: ANA }),
        head('a', 4, { unreadMessageCount: 5, notificationsEnabled: false,
          latestAuthor: { type: 'user', id: ME, name: 'Me' } }),
      ],
    }))
    expect(model.pinned[0].chats.map((c) => [c.chatId, c.status, c.unread, c.otherAuthor?.name]))
      .toEqual([
        [4, undefined, 0, undefined],
        [3, 'unread', 2, 'Ana'],
        [2, 'waiting', 2, undefined],
        [1, 'working', 2, undefined],
      ])
  })

  it('lists gadgets with waiting actions and sums a project\'s attention', () => {
    const base = inputs({
      workspaces: [workspace('a')],
      heads: [head('a', 1, { waiting: { kind: 'approval' } }), head('a', 2, { working: true, unreadMessageCount: 3 })],
      outputs: [output('a', 5, 'Importer'), output('a', 4, 'Budget app')],
      summaries: new Map([['a', { workspaceId: 'a', waiting: [{ gadgetId: 4, actions: 2 }] }]]),
    })
    const [project] = buildSidebarModel({
      ...base,
      recent: { ...base.recent!, unreadByWorkspace: new Map([['a', { workspaceId: 'a', unreadChatCount: 2, unreadMessageCount: 7 }]]) },
    }).projects
    expect(project.gadgets.map((g) => [g.gadgetId, g.title, g.waitingActions]))
      .toEqual([[4, 'Budget app', 2], [5, 'Importer', 0]])
    // The workspace's unread total counts chats the feed does not list, so it beats the rows' sum.
    expect(project.attention).toEqual({ waiting: 3, unread: 7, working: true })
    expect(project.runs).toBeUndefined()
  })

  it('keeps known runs out of a project\'s chats and of the chat count', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [workspace('a')],
      heads: [head('a', 1), head('a', 2)],
      knownRuns: new Map([['a', new Set([2])]]),
    }))
    expect(model.projects).toEqual([])
    expect(model.chats[0].chat?.chatId).toBe(1)

    // A known run's head still counts toward a closed project's attention, not among its chats.
    const [project] = buildSidebarModel(inputs({
      workspaces: [workspace('a', { pinned: true })],
      heads: [head('a', 1), head('a', 2, { working: true, waiting: { kind: 'approval' } })],
      knownRuns: new Map([['a', new Set([2])]]),
    })).pinned
    expect(project.chats.map((c) => c.chatId)).toEqual([1])
    expect(project.attention).toMatchObject({ waiting: 1, working: true })
  })

  it('lists every chat of the open project and groups its runs by background agent', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [workspace('a', { pinned: true }), workspace('b', { pinned: true })],
      heads: [head('a', 1, { latestAuthor: ANA, latestActivityAt: at(50) }), head('a', 3, { waiting: { kind: 'approval' } })],
      openProject: {
        workspaceId: 'a',
        chats: [
          meta(1, { activeAgent: { type: 'agent', id: 'm', name: 'Model' } }),
          meta(2, { title: '' }),
          meta(3, { spawnerId: 9, spawnerName: 'Triage' }),
          meta(4, { spawnerId: 9, spawnerName: 'Triage v2' }),
          meta(5, { spawnerName: 'Triage v2' }),
          meta(6, { spawnerName: 'Digest', lastTurnFailed: true }),
          meta(7, { spawnerName: 'Gone' }),
        ],
      },
      openReadStates: [{ workspaceId: 'a', chatId: 2, unreadMessageCount: 4, readThroughSequence: 0 }],
    }))
    const project = model.pinned.find((p) => p.workspace.id === 'a')!
    expect(project.chats.map((c) => [c.chatId, c.status, c.unread, c.otherAuthor?.name, c.lastActivity]))
      .toEqual([[1, 'working', 0, 'Ana', at(50)], [2, 'unread', 4, undefined, at(2)]])
    expect(project.runs?.count).toBe(5)
    expect(project.runs?.attention).toBe(true)
    // A run without a spawner id joins the agent whose newest run has its name.
    expect(project.runs?.agents.map((a) => [a.key, a.name, a.runs.map((r) => r.chatId), a.attention]))
      .toEqual([
        ['name:Gone', 'Gone', [7], false],
        ['name:Digest', 'Digest', [6], true],
        ['spawner:9', 'Triage v2', [5, 4, 3], true],
      ])
    expect(project.attention).toEqual({ waiting: 1, unread: 4, working: true })
    expect(model.pinned.find((p) => p.workspace.id === 'b')!.runs).toBeUndefined()
  })

  it('counts waiting under a working spinner, reads it from metadata, and orders by run activity', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [workspace('a', { owner: ANA }), workspace('b', { owner: ANA, lastActive: at(20) })],
      openProject: {
        workspaceId: 'a',
        chats: [
          meta(1, { activeAgent: { type: 'agent', id: 'm', name: 'Model' }, awaitingDecision: true }),
          meta(2, { proposedChangeWorkpieces: [4] }),
          meta(30, { spawnerId: 9, spawnerName: 'Triage', pendingActions: 1 }),
        ],
      },
    }))
    const [a, b] = model.projects
    expect([a.workspace.id, b.workspace.id]).toEqual(['a', 'b'])
    expect(a.chats.map((c) => [c.chatId, c.status, c.waiting])).toEqual([[2, 'waiting', true], [1, 'working', true]])
    expect(a.runs?.attention).toBe(true)
    expect(a.attention.waiting).toBe(3)
  })

  it('makes the open workspace a project by its own chat list, which the feed may lack', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [workspace('a')],
      heads: [head('a', 1)],
      openProject: { workspaceId: 'a', chats: [meta(1), meta(2, { spawnerId: 9, spawnerName: 'Triage' })] },
    }))
    expect(model.chats).toEqual([])
    expect(model.projects[0].chats.map((c) => c.chatId)).toEqual([1])
    expect(model.projects[0].runs?.count).toBe(1)
  })

  it('lists the open project\'s background agents that have not run yet', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [workspace('a', { pinned: true })],
      openProject: {
        workspaceId: 'a',
        chats: [meta(1), meta(2, { spawnerId: 9, spawnerName: 'Triage' })],
        agents: [{ id: 9, name: 'Triage' }, { id: 12, name: 'Nightly' }],
      },
    }))
    expect(model.pinned[0].runs?.agents.map((agent) => [agent.name, agent.runs.length]))
      .toEqual([['Triage', 1], ['Nightly', 0]])
    expect(model.pinned[0].runs?.count).toBe(1)
  })

  it('ignores the open project\'s chats once the user can only use it', () => {
    const model = buildSidebarModel(inputs({
      workspaces: [workspace('a', { owner: ANA, role: 'use' })],
      openProject: { workspaceId: 'a', chats: [meta(1), meta(2, { spawnerId: 9, spawnerName: 'Triage' })] },
    }))
    expect(model.projects[0].chats).toEqual([])
    expect(model.projects[0].runs).toBeUndefined()
    const lingering = buildSidebarModel(inputs({
      workspaces: [workspace('a', { owner: ANA, role: 'use' })], heads: [head('a', 1)],
    }))
    expect(lingering.projects[0].chats).toEqual([])
  })
})
