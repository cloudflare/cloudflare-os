import {
  isAgentRun,
  type AiChatAuthorInfo,
  type AiChatMetadata,
  type ChatReadState,
  type OutputSummary,
  type UnreadThread,
  type WorkpieceId,
  type WorkspaceMetadataWithTimestamps,
} from '@gadgets/workshop-shared/api'
import type { WorkspacesById } from './useWorkspaces'
import type { OutputsByWorkspace } from './useOutputs'
import type { SummariesByWorkspace } from './useWorkspaceSummaries'
import type { RecentChats } from './useRecentChats'

// What the sidebar shows, derived from the account's subscriptions with no workspace opened, plus
// the runs of the one project that is open. Everything here is pure, so the rules are testable.

/** The one status mark a row carries, in priority order: working, then waiting, then unread. */
export type ChatStatus = 'working' | 'waiting' | 'unread'

/** One chat row: a chat people have, or a background agent's run. */
export type SidebarChat = {
  workspaceId: string
  chatId: number
  title: string
  lastActivity: Date
  /** The one mark to draw; working outranks waiting, so read `waiting` for attention counts. */
  status: ChatStatus | undefined
  /** Waits on someone (an approval, proposed changes, or another decision), whatever `status` shows. */
  waiting: boolean
  /** Unread messages, 0 for a chat whose notifications are off (as the badge totals count). */
  unread: number
  /** Who wrote the latest message, when it was another person rather than the user or an agent. */
  otherAuthor: Pick<AiChatAuthorInfo, 'id' | 'name'> | undefined
}

/** One kept gadget of a project. */
export type SidebarGadget = {
  workspaceId: string
  gadgetId: WorkpieceId
  title: string
  output: OutputSummary['output']
  /** Actions waiting on the user that this gadget (its code, hooks or runs) asked for. */
  waitingActions: number
}

/** A background agent (agent spawner) with the runs it started, newest first. */
export type SidebarBackgroundAgent = {
  /** Stable across renames: the spawner's id where runs record it, else its name. */
  key: string
  spawnerId: WorkpieceId | undefined
  name: string
  runs: SidebarChat[]
  /** Some run waits on someone or its last turn failed. */
  attention: boolean
}

/** A project's Runs group. Known only for the open project. */
export type SidebarRuns = {
  agents: SidebarBackgroundAgent[]
  count: number
  attention: boolean
}

/** What a collapsed project carries: the sum of what is inside it. */
export type SidebarAttention = {
  /** Waiting actions of its gadgets, plus chats and runs waiting on someone. */
  waiting: number
  /** Unread messages in its chats and runs, muted chats excluded. */
  unread: number
  working: boolean
}

export type SidebarProject = {
  workspace: WorkspaceMetadataWithTimestamps
  /** The workspace's title, or its latest chat's while it is still untitled. */
  title: string
  lastActivity: Date
  gadgets: SidebarGadget[]
  /** Its chats, newest first, runs excluded. */
  chats: SidebarChat[]
  runs: SidebarRuns | undefined
  attention: SidebarAttention
}

/** A workspace that is not a project, shown as its chat. */
export type SidebarLooseChat = {
  workspace: WorkspaceMetadataWithTimestamps
  /** Its chat, or undefined when the feed lists none (the row then stands for the workspace). */
  chat: SidebarChat | undefined
  title: string
  lastActivity: Date
}

export type SidebarModel = {
  /** Pinned projects, by last activity. */
  pinned: SidebarProject[]
  /** The other projects, own and shared mixed, by last activity. */
  projects: SidebarProject[]
  /** Workspaces that are not projects, as their chats, by last activity. */
  chats: SidebarLooseChat[]
}

/** The chats of the workspace that is open, as its page lists them: chats and runs. */
export type OpenProject = {
  workspaceId: string
  chats: readonly AiChatMetadata[]
  /**
   * Its background agents (`listAgentSpawners()`), once listed: those with no run yet are shown
   * too, which the chats alone can't tell.
   */
  agents?: readonly { id: WorkpieceId; name: string }[]
}

/** Every chat id known to be a run, by workspace (see `rememberRuns()`). */
export type KnownRuns = ReadonlyMap<string, ReadonlySet<number>>

export type SidebarInputs = {
  workspaces: WorkspacesById
  recent: RecentChats | undefined
  outputs: OutputsByWorkspace | undefined
  summaries: SummariesByWorkspace | undefined
  openProject: OpenProject | undefined
  /** Fresh read states of the open workspace's chats (UnreadStateBridge's scope). */
  openReadStates: readonly ChatReadState[] | undefined
  knownRuns: KnownRuns
  /** The signed-in user's id, to tell their messages from other people's. */
  currentUserId: string | undefined
}

const UNTITLED_WORKSPACE = 'Untitled Workspace'

/**
 * Whether a workspace is shown as a project rather than as its one chat. The API has no notion of
 * a project, so it is derived from what the account's subscriptions say, and nothing is sticky.
 * `chatCount` is how many chats the recent-chats feed lists in it, known runs excluded.
 */
export const isProject = ({ workspace, hasKeptGadget, chatCount }: {
  workspace: Pick<WorkspaceMetadataWithTimestamps, 'owner' | 'pinned'>
  hasKeptGadget: boolean
  chatCount: number
}): boolean =>
  hasKeptGadget || workspace.owner !== undefined || workspace.pinned === true || chatCount > 1

/**
 * Adds the open project's runs to what is known, or returns `known` itself when nothing is new,
 * so a caller can skip persisting. The account's chat feed doesn't say which chats are runs, so
 * the browser remembers those it saw in an opened project, to keep them out of its chats later.
 */
export const rememberRuns = (known: KnownRuns, project: OpenProject): KnownRuns => {
  const previous = known.get(project.workspaceId)
  const runIds = project.chats.filter(isAgentRun).map((chat) => chat.id)
  if (runIds.every((id) => previous?.has(id))) return known
  return new Map(known).set(project.workspaceId, new Set([...previous ?? [], ...runIds]))
}

const isUntitled = (title: string) => title.trim() === '' || title === UNTITLED_WORKSPACE

const newestFirst = <T extends { lastActivity: Date }>(a: T, b: T) =>
  b.lastActivity.getTime() - a.lastActivity.getTime()

const later = (a: Date, b: Date | undefined) => (b && b > a ? b : a)

const statusOf = (working: boolean, waiting: boolean, unread: number): ChatStatus | undefined =>
  working ? 'working' : waiting ? 'waiting' : unread > 0 ? 'unread' : undefined

const unreadOf = (state: ChatReadState | undefined) =>
  state && state.notificationsEnabled !== false ? state.unreadMessageCount : 0

const otherAuthorOf = (head: UnreadThread | undefined, currentUserId: string | undefined) => {
  const author = head?.latestAuthor
  if (!author || author.type !== 'user' || currentUserId === undefined || author.id === currentUserId) {
    return undefined
  }
  return { id: author.id, name: author.name }
}

/** A chat row from the feed alone, for a workspace that is not open. */
const chatFromHead = (head: UnreadThread, fallbackActivity: Date, currentUserId: string | undefined): SidebarChat => {
  const unread = unreadOf(head)
  return {
    workspaceId: head.workspaceId,
    chatId: head.chatId,
    title: head.chatTitle,
    lastActivity: head.latestActivityAt ?? fallbackActivity,
    status: statusOf(head.working === true, head.waiting !== undefined, unread),
    waiting: head.waiting !== undefined,
    unread,
    otherAuthor: otherAuthorOf(head, currentUserId),
  }
}

/**
 * A chat row of the open workspace, whose page lists every chat live: its metadata leads, and
 * the feed's head (when the user has one) adds the latest author and waiting state. Without a
 * head, waiting is read from the metadata as the server derives a head's (`#chatWaiting()`),
 * except for actions awaiting approval, which the metadata doesn't carry.
 */
const chatFromMetadata = (
  workspaceId: string, meta: AiChatMetadata, head: UnreadThread | undefined,
  readState: ChatReadState | undefined, currentUserId: string | undefined,
): SidebarChat => {
  const unread = unreadOf(readState ?? head)
  const waiting = meta.awaitingDecision === true || head?.waiting !== undefined
    || (meta.proposedChangeWorkpieces?.length ?? 0) > 0 || (meta.pendingActions ?? 0) > 0
  return {
    workspaceId,
    chatId: meta.id,
    title: meta.title || head?.chatTitle || '',
    lastActivity: later(meta.lastActive, head?.latestActivityAt),
    status: statusOf(meta.activeAgent !== undefined || head?.working === true, waiting, unread),
    waiting,
    unread,
    otherAuthor: otherAuthorOf(head, currentUserId),
  }
}

const buildRuns = (
  workspaceId: string, runs: readonly AiChatMetadata[], heads: ReadonlyMap<number, UnreadThread>,
  readStates: ReadonlyMap<number, ChatReadState>, currentUserId: string | undefined,
  spawners: OpenProject['agents'] = [],
): SidebarRuns => {
  // Runs from before chats recorded their spawner's id carry only its name; they join the agent
  // whose newest run goes by that name, as the workspace's own agent list does.
  const sorted = runs.toSorted((a, b) => b.lastActive.getTime() - a.lastActive.getTime())
  const keyByName = new Map<string, string>()
  for (const run of sorted) {
    if (run.spawnerId !== undefined && run.spawnerName && !keyByName.has(run.spawnerName)) {
      keyByName.set(run.spawnerName, `spawner:${run.spawnerId}`)
    }
  }
  const agents = new Map<string, SidebarBackgroundAgent>()
  let attentionCount = 0
  for (const run of sorted) {
    const name = run.spawnerName ?? ''
    const key = run.spawnerId !== undefined
      ? `spawner:${run.spawnerId}`
      : keyByName.get(name) ?? `name:${name}`
    let agent = agents.get(key)
    if (!agent) {
      agent = { key, spawnerId: run.spawnerId, name, runs: [], attention: false }
      agents.set(key, agent)
    }
    agent.spawnerId ??= run.spawnerId
    const row = chatFromMetadata(workspaceId, run, heads.get(run.id), readStates.get(run.id), currentUserId)
    agent.runs.push(row)
    if (row.waiting || run.lastTurnFailed) {
      agent.attention = true
      attentionCount++
    }
  }
  for (const spawner of spawners) {
    const key = `spawner:${spawner.id}`
    if (!agents.has(key)) agents.set(key, { key, spawnerId: spawner.id, name: spawner.name, runs: [], attention: false })
  }
  const list = [...agents.values()]
  return { agents: list, count: runs.length, attention: attentionCount > 0 }
}

/**
 * Builds the sidebar from the account's snapshots: which workspaces are projects (see
 * `isProject()`), each project's gadgets, chats and (for the open one) runs, and the chats of the
 * workspaces that are not projects.
 */
export const buildSidebarModel = (inputs: SidebarInputs): SidebarModel => {
  const { workspaces, recent, outputs, summaries, openProject, openReadStates, knownRuns, currentUserId } = inputs

  const headsByWorkspace = new Map<string, Map<number, UnreadThread>>()
  for (const head of recent?.chats.values() ?? []) {
    let heads = headsByWorkspace.get(head.workspaceId)
    if (!heads) headsByWorkspace.set(head.workspaceId, heads = new Map())
    heads.set(head.chatId, head)
  }

  const pinned: SidebarProject[] = []
  const projects: SidebarProject[] = []
  const chats: SidebarLooseChat[] = []

  for (const workspace of workspaces.values()) {
    // A use collaborator has no chats; heads lingering from before a downgrade are not shown.
    const heads = (workspace.role !== 'use' && headsByWorkspace.get(workspace.id)) || new Map<number, UnreadThread>()
    const runIds = knownRuns.get(workspace.id)
    const chatHeads = [...heads.values()].filter((head) => !runIds?.has(head.chatId))
    const kept = outputs?.get(workspace.id) ?? []
    // A builder downgraded to use while on the page keeps its id but loses the chats it reported.
    const open = openProject?.workspaceId === workspace.id && workspace.role !== 'use'
      ? openProject : undefined

    // The open workspace's own list is complete, where the feed may hold only some of its chats;
    // the workspace page has no other list of them.
    const chatCount = open ? open.chats.length : chatHeads.length
    if (!isProject({ workspace, hasKeptGadget: kept.length > 0, chatCount })) {
      const chat = chatHeads[0] && chatFromHead(chatHeads[0], workspace.lastActive, currentUserId)
      chats.push({
        workspace,
        chat,
        title: chat?.title || workspace.title,
        lastActivity: later(workspace.lastActive, chat?.lastActivity),
      })
      continue
    }

    let projectChats: SidebarChat[]
    let runs: SidebarRuns | undefined
    if (open) {
      const readStates = new Map((openReadStates ?? [])
        .filter((state) => state.workspaceId === workspace.id)
        .map((state) => [state.chatId, state]))
      projectChats = open.chats.filter((chat) => !isAgentRun(chat)).map((chat) =>
        chatFromMetadata(workspace.id, chat, heads.get(chat.id), readStates.get(chat.id), currentUserId))
      runs = buildRuns(workspace.id, open.chats.filter(isAgentRun), heads, readStates, currentUserId, open.agents)
    } else {
      projectChats = chatHeads.map((head) => chatFromHead(head, workspace.lastActive, currentUserId))
    }
    projectChats.sort(newestFirst)

    const waitingByGadget = new Map((summaries?.get(workspace.id)?.waiting ?? [])
      .map(({ gadgetId, actions }) => [gadgetId, actions]))
    const gadgets = kept
      .map((output): SidebarGadget => ({
        workspaceId: workspace.id,
        gadgetId: output.workpieceId,
        title: output.title,
        output: output.output,
        waitingActions: waitingByGadget.get(output.workpieceId) ?? 0,
      }))
      .toSorted((a, b) => a.title.localeCompare(b.title))

    // Outside the open project, runs the user has a head for still count toward its attention.
    const runRows = runs?.agents.flatMap((agent) => agent.runs) ?? [...heads.values()]
      .filter((head) => runIds?.has(head.chatId))
      .map((head) => chatFromHead(head, workspace.lastActive, currentUserId))
    const everyChat = [...projectChats, ...runRows]
    const attention: SidebarAttention = {
      waiting: gadgets.reduce((sum, gadget) => sum + gadget.waitingActions, 0)
        + everyChat.filter((chat) => chat.waiting).length,
      unread: workspace.role === 'use' ? 0 : recent?.unreadByWorkspace.get(workspace.id)?.unreadMessageCount
        ?? everyChat.reduce((sum, chat) => sum + chat.unread, 0),
      working: everyChat.some((chat) => chat.status === 'working'),
    }

    const latestChat = projectChats[0]
    // Runs count toward activity though not among the chats: for a shared project, the
    // workspace's own lastActive doesn't follow its activity.
    const runActivity = runRows.map((run) => run.lastActivity)
    const project: SidebarProject = {
      workspace,
      title: isUntitled(workspace.title) && latestChat?.title ? latestChat.title : workspace.title,
      lastActivity: [latestChat?.lastActivity, ...runActivity]
        .reduce<Date>((latest, date) => later(latest, date), workspace.lastActive),
      gadgets,
      chats: projectChats,
      runs,
      attention,
    }
    if (workspace.pinned) pinned.push(project)
    else projects.push(project)
  }

  pinned.sort(newestFirst)
  projects.sort(newestFirst)
  chats.sort(newestFirst)
  return { pinned, projects, chats }
}
