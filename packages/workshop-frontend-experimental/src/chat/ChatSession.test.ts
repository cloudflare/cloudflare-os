import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { FileChange } from '@gadgets/workshop-shared/code-change'
import type {
  ActionHistoryPage,
  ActionLogEntry,
  AiChatAuthorInfo,
  AiChatHistoryPage,
  AiChatMessage,
  AiChatMetadata,
  AiChatStreamEvent,
  AiToolCall,
  Overseer,
} from '@gadgets/workshop-shared/api'
import { ChatSession, type ChatOverseer, type ChatSnapshot } from './ChatSession'
import { ActionUpdates, ChatSubscriber } from './ChatSubscriber'

const deferred = <T,>() => {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const userAuthor: AiChatAuthorInfo = { type: 'user', id: 'u', name: 'User' }
const agentAuthor: AiChatAuthorInfo = { type: 'agent', id: 'a', name: 'Agent' }

const chat = (id: number, title: string, lastActive: number, activeAgent?: AiChatAuthorInfo): AiChatMetadata => ({
  id,
  title,
  started: new Date(0),
  lastActive: new Date(lastActive),
  mode: 'review',
  activeAgent,
})

const message = (sequence: number, text: string, author = userAuthor, chatId = 0): AiChatMessage => ({
  chatId,
  sequence,
  timestamp: new Date(0),
  author,
  type: 'message',
  message: text,
})
const userMessage = (sequence: number, text: string, chatId = 0) => message(sequence, text, userAuthor, chatId)
const agentMessage = (sequence: number, text: string, chatId = 0) => message(sequence, text, agentAuthor, chatId)

const actionMessage = (sequence: number, actionLog: ActionLogEntry): AiChatMessage =>
  ({ chatId: 0, sequence, timestamp: new Date(0), author: agentAuthor, type: 'action', actionId: actionLog.id, actionLog })

const page = (...messages: AiChatMessage[]): AiChatHistoryPage => ({ messages })
/** The page compaction bounds at `to`: the one message at the cut, and the summary of what is before it. */
const compactedAt = (to: number, summary: string): AiChatHistoryPage => ({ messages: [userMessage(to, 'recent')], compacted: { to, summary } })

/** A workspace's Overseer, plus what a test needs to act as the server: the subscriber it was given. */
const fakeOverseer = (chats: Promise<AiChatMetadata[]>, histories: Record<number, AiChatHistoryPage> = {}) => {
  let subscriber: ChatSubscriber | undefined
  let actionUpdates: ActionUpdates | undefined
  const dispose = vi.fn<() => void>()
  const leaseDispose = vi.fn<() => void>()
  const actionsLeaseDispose = vi.fn<() => void>()
  // Only its disposer matters to the session.
  const lease = { [Symbol.dispose]: leaseDispose } as unknown as RpcStub<{}>
  const actionsLease = { [Symbol.dispose]: actionsLeaseDispose } as unknown as RpcStub<{}>
  const viewDispose = vi.fn<() => void>()

  // The workspace's chats, which the one asked for is read from.
  const listChats = vi.fn<() => Promise<AiChatMetadata[]>>(() => chats)
  const getChatMetadata = vi.fn<Overseer['getChatMetadata']>((chatId) => listChats().then((listed) => listed.find(({ id }) => id === chatId)))
  const listActions = vi.fn<Overseer['listActions']>(async () => ({ entries: [] }))
  const getChatHistory = vi.fn<Overseer['getChatHistory']>(
    async (chatId) => histories[chatId] ?? page(),
  )
  const subscribeToChat = vi.fn<ChatOverseer['subscribeToChat']>((given) => {
    // The server must receive one RpcTarget object, not a bag of callbacks.
    if (!(given instanceof ChatSubscriber)) throw new Error('subscribeToChat was not given a ChatSubscriber')
    subscriber = given
    return Promise.resolve(lease)
  })
  const subscribeToActions = vi.fn<ChatOverseer['subscribeToActions']>((given) => {
    if (!(given instanceof ActionUpdates)) throw new Error('subscribeToActions was not given an ActionUpdates')
    actionUpdates = given
    return Promise.resolve(actionsLease)
  })
  const sendChatMessage = vi.fn<Overseer['sendChatMessage']>(async () => {})
  const uploadBlob = vi.fn<Overseer['uploadBlob']>(async (content) => `oid-${content instanceof Uint8Array ? content.length : content.byteLength}`)
  const asked = {
    retryAgent: vi.fn<Overseer['retryAgent']>(async () => {}),
    stopAgent: vi.fn<Overseer['stopAgent']>(async () => {}),
    renderActionCard: vi.fn<Overseer['renderActionCard']>(async () => null),
    approveAction: vi.fn<Overseer['approveAction']>(async () => {}),
    rejectAction: vi.fn<Overseer['rejectAction']>(async () => {}),
    denyConnectionRequest: vi.fn<Overseer['denyConnectionRequest']>(async () => {}),
    approveWebFetchRequest: vi.fn<Overseer['approveWebFetchRequest']>(async () => {}),
    setAutoApprovedActionKind: vi.fn<Overseer['setAutoApprovedActionKind']>(async () => {}),
    denyWebFetchRequest: vi.fn<Overseer['denyWebFetchRequest']>(async () => {}),
    enableHook: vi.fn<Overseer['enableHook']>(async () => {}),
    disableHook: vi.fn<Overseer['disableHook']>(async () => {}),
    setChatTitle: vi.fn<Overseer['setChatTitle']>(async () => {}),
    mergeChanges: vi.fn<Overseer['mergeChanges']>(async () => ({ outcome: 'merged' })),
    setChatMode: vi.fn<Overseer['setChatMode']>(async () => {}),
    listSlashCommands: vi.fn<Overseer['listSlashCommands']>(async () => []),
    updateChatFromMainline: vi.fn<Overseer['updateChatFromMainline']>(async () => ({ conflictPaths: [] })),
    revertChanges: vi.fn<Overseer['revertChanges']>(async () => {}),
    submitCodeChange: vi.fn<Overseer['submitCodeChange']>(async (_chatId, { generation, revision }) => ({ generation, revision: revision + 1 })),
    readBlob: vi.fn<Overseer['readBlob']>(async (oid) => new Blob([oid]).stream()),
    getChatAttachmentContent: vi.fn<Overseer['getChatAttachmentContent']>(async (_chatId, id) => new TextEncoder().encode(id)),
    markChatRead: vi.fn<Overseer['markChatRead']>(async () => {}),
    markChatUnread: vi.fn<Overseer['markChatUnread']>(async () => true),
    viewChat: vi.fn<Overseer['viewChat']>(async () => ({ [Symbol.dispose]: viewDispose }) as unknown as RpcStub<{}>),
    nameChatActivity: vi.fn<Overseer['nameChatActivity']>(async () => ({})),
  }

  const broken = new Set<(error: unknown) => void>()
  const overseer: ChatOverseer = {
    getChatMetadata,
    listActions,
    getChatHistory,
    subscribeToChat,
    subscribeToActions,
    sendChatMessage,
    uploadBlob,
    ...asked,
    onRpcBroken: (callback) => void broken.add(callback),
    [Symbol.dispose]: dispose,
  }
  return {
    overseer,
    listChats,
    getChatMetadata,
    listActions,
    getChatHistory,
    subscribeToChat,
    subscribeToActions,
    sendChatMessage,
    uploadBlob,
    ...asked,
    dispose,
    leaseDispose,
    actionsLeaseDispose,
    viewDispose,
    /** What the server calls with chat activity. */
    server: () => subscriber!,
    /** What the server calls when an action's record changes. */
    actions: () => actionUpdates!,
    /** The workspace can no longer be reached through this overseer, as when it restarted. */
    breaks: (error: unknown = new Error('Durable Object reset')) => broken.forEach((callback) => callback(error)),
  }
}

const settled = (session: ChatSession) =>
  vi.waitFor(() => expect(session.getSnapshot().status).not.toBe('loading'))

const ready = (session: ChatSession) => {
  const snapshot: ChatSnapshot = session.getSnapshot()
  if (snapshot.status !== 'ready') throw new Error(`expected a ready session, got ${snapshot.status}`)
  return snapshot
}

const started = async (
  fake: ReturnType<typeof fakeOverseer>,
  chatId = 0,
  options?: ConstructorParameters<typeof ChatSession>[2],
) => {
  const session = new ChatSession(() => fake.overseer, chatId, options)
  session.start()
  await settled(session)
  // The chat list can land just after the history.
  await flush()
  return session
}

const flush = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve()
}

/** A chat whose agent is running, and a way to stream to it as the server does. */
const working = async (history: AiChatMessage[] = []) => {
  const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]), { 0: page(...history) })
  const session = await started(fake)
  return { session, stream: (...events: AiChatStreamEvent[]) => events.forEach((event) => fake.server().stream(0, event)), server: fake.server() }
}
const withCalls = (sequence: number, toolCalls: AiToolCall[], reasoning?: string): AiChatMessage =>
  ({ chatId: 0, sequence, timestamp: new Date(0), author: agentAuthor, type: 'message', message: '', toolCalls, reasoning })

/** The user's messages in the conversation, with whether the agent has read each. */
const steers = (session: ChatSession) =>
  ready(session).items.flatMap((item) => (item.kind === 'user' ? [{ text: item.text, from: item.from, unread: item.unread, key: item.key }] : []))

/** A chat with one prompt, and a way to say which messages are waiting for its running agent. */
const steering = async () => {
  const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'go')) })
  const session = await started(fake, 0, { viewerId: 'u' })
  const queue = (...queuedSteers: NonNullable<AiChatMetadata['queuedSteers']>) =>
    fake.server().metadata({ ...chat(0, 'Chat', 2, agentAuthor), queuedSteers: queuedSteers.length ? queuedSteers : undefined })
  return { fake, session, queue }
}

/** An action's record, pending unless `change` says otherwise. */
const log = (change: Partial<ActionLogEntry & { type: 'action' }> = {}): ActionLogEntry => ({
  id: 7,
  type: 'action',
  from: 'agent',
  resourceTitle: 'Jira',
  createdAt: new Date(0),
  state: 'pending',
  // The agent waits on it, so it asks under the conversation, by itself.
  description: { title: 'Create issue', description: '', implementsRevert: false, autoApprovable: false, awaitDecision: true },
  ...change,
})

/** A chat that ends with an action awaiting a decision (or with `actionLog`). */
const withAction = async (actionLog = log()) => {
  const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'file it'), actionMessage(1, actionLog)) })
  return { fake, session: await started(fake) }
}

/** The app's connection, down, saying each time something could not be done for it. */
const down = () => {
  const connection: { down: boolean; blocked: () => boolean } = { down: true, blocked: vi.fn<() => boolean>(() => connection.down) }
  return connection
}

/** A chat with changes waiting to gadget 1. */
const proposing = (activeAgent?: AiChatAuthorInfo): AiChatMetadata => ({ ...chat(0, 'Chat', 1, activeAgent), proposedChangeWorkpieces: [1] })
// A chat whose metadata says `codeBase`, and its code, held.
const coded = (codeBase: AiChatMetadata['codeBase']) => ({ ...chat(0, 'Chat', 1), codeBase })
const codeOf = (session: ChatSession) => session.holdCode().code

const changes = (sequence: number, extra: Partial<Extract<AiChatMessage, { type: 'changes' }>> = {}): AiChatMessage =>
  ({ chatId: 0, sequence, timestamp: new Date(0), author: agentAuthor, type: 'changes', ...extra })
const binding = { addedBindings: [{ gadgetId: 1, name: 'JIRA', target: 9 }] }

/**
 * A chat whose agent is working on gadget 1, and a way to end its turn. `earlier` are the pages
 * before `history`, newest first.
 */
const workingOn = async (history: AiChatMessage[], codeBase?: AiChatMetadata['codeBase'], earlier: AiChatHistoryPage[] = []) => {
  const fake = fakeOverseer(Promise.resolve([{ ...proposing(agentAuthor), codeBase }]))
  const pages = [{ messages: history, nextBeforeSequence: earlier.length > 0 ? history[0].sequence : undefined }, ...earlier]
  fake.getChatHistory.mockImplementation(async (_chatId, before) =>
    pages.find(({ messages }) => before === undefined || messages.every(({ sequence }) => sequence < before)) ?? page())
  const session = await started(fake)
  const endTurn = async () => {
    fake.listChats.mockResolvedValue([{ ...proposing(), codeBase }])
    fake.server().metadata({ ...proposing(), codeBase })
    await flush()
  }
  return { fake, session, endTurn }
}

describe('ChatSession', () => {
  describe('loading', () => {
    it('shows the chat it was opened on: its title and messages', async () => {
      const fake = fakeOverseer(
        Promise.resolve([chat(0, 'Old chat', 100), chat(1, 'Opened chat', 50), chat(2, 'Newest chat', 300)]),
        { 1: page(userMessage(0, 'hello', 1)) },
      )
      const session = await started(fake, 1)

      expect(fake.getChatHistory).toHaveBeenCalledExactlyOnceWith(1, undefined, 50)
      expect(ready(session)).toMatchObject({ title: 'Opened chat', items: [{ kind: 'user', text: 'hello' }] })
    })

    it('reports a chat that is not in the workspace', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Other chat', 1)]))
      const session = await started(fake, 3)

      expect(session.getSnapshot()).toEqual({ status: 'failed', message: 'This chat doesn’t exist, or was deleted.' })
    })

    it('shows its actions waiting from before the loaded messages, read from every page of the workspace’s pending ones', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(5, 'go')) })
      fake.listActions.mockImplementation(async ({ beforeId } = {}) => beforeId === undefined
        ? { entries: [log({ id: 9, chatId: 0 }), log({ id: 8, chatId: 4 })], nextBeforeId: 8 }
        : { entries: [log({ id: 3, chatId: 0 })] })
      const session = await started(fake)

      expect(fake.listActions).toHaveBeenLastCalledWith({ filter: 'pending', beforeId: 8 })
      expect(ready(session).pinned.map(({ key }) => key)).toEqual(['waiting:action:3', 'waiting:action:9'])
    })

    it('keeps the decisions and new pending actions that arrive while the pending ones are still being read', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(5, 'go')) })
      const older = deferred<ActionHistoryPage>()
      fake.listActions.mockImplementation(({ beforeId } = {}) => beforeId === undefined
        ? Promise.resolve({ entries: [log({ id: 9, chatId: 0 })], nextBeforeId: 9 })
        : older.promise)
      const session = await started(fake)
      await vi.waitFor(() => expect(fake.listActions).toHaveBeenCalledTimes(2))

      fake.actions().entry(log({ id: 9, chatId: 0, state: 'rejected', resolvedBy: userAuthor }))
      fake.actions().entry(log({ id: 12, chatId: 0 }))
      older.resolve({ entries: [log({ id: 3, chatId: 0 })] })
      await flush()

      expect(ready(session).pinned.map(({ key }) => key)).toEqual(['waiting:action:3', 'waiting:action:12'])
    })

    it('fetches the history back to a request it waits on from before the loaded messages', async () => {
      const request: AiChatMessage = {
        chatId: 0, sequence: 2, timestamp: new Date(0), author: agentAuthor, type: 'connectionRequest',
        requestId: 'r', vendorId: 'jira', vendorName: 'Jira', reason: 'To file it', state: 'pending',
      }
      const fake = fakeOverseer(Promise.resolve([{ ...chat(0, 'Chat', 1), awaitingDecision: true }]))
      fake.getChatHistory.mockImplementation(async (_chatId, before) => before === undefined
        ? { messages: [agentMessage(5, 'Waiting')], nextBeforeSequence: 5 }
        : { messages: [userMessage(1, 'file it'), request], nextBeforeSequence: 1 })
      const session = await started(fake)

      await vi.waitFor(() => expect(ready(session).pinned.map(({ kind }) => kind)).toContain('connection'))
      expect(fake.getChatHistory).toHaveBeenCalledTimes(2)
      expect(fake.getChatHistory).toHaveBeenLastCalledWith(0, 5, 200)
    })

    it('shows the messages before the chat list arrives, then the title and agent state', async () => {
      const chats = deferred<AiChatMetadata[]>()
      const fake = fakeOverseer(chats.promise, { 0: page(userMessage(0, 'hello')) })
      const session = new ChatSession(() => fake.overseer, 0)
      session.start()
      await settled(session)

      expect(ready(session)).toMatchObject({ title: undefined, activity: undefined, items: [{ text: 'hello' }] })

      chats.resolve([chat(0, 'Chat', 1, agentAuthor)])
      await flush()
      expect(ready(session)).toMatchObject({ title: 'Chat', activity: 'Floating ideas' })
    })

    it('keeps a live metadata update over the listed metadata that arrives after it', async () => {
      const chats = deferred<AiChatMetadata[]>()
      const fake = fakeOverseer(chats.promise)
      const session = new ChatSession(() => fake.overseer, 0)
      session.start()
      await settled(session)

      fake.server().metadata(chat(0, 'Renamed', 2, agentAuthor))
      chats.resolve([chat(0, 'Old title', 1)])
      await flush()

      expect(ready(session)).toMatchObject({ title: 'Renamed', activity: 'Floating ideas' })
    })

    it('reports what the chat has used as its metadata says, the same object while it has not changed', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hello')) })
      const session = new ChatSession(() => fake.overseer, 0)
      session.start()
      await settled(session)
      expect(ready(session).usage).toEqual({})

      fake.server().metadata({ ...chat(0, 'Chat', 1), totalTokens: 83_312, contextBudget: { tokens: 168_000, model: 'claude' }, totalCost: 0.04 })
      await flush()
      const usage = ready(session).usage
      expect(usage).toMatchObject({ context: { tokens: 83_312, budget: 168_000, model: 'claude' }, cost: 0.04 })

      fake.server().metadata({ ...chat(0, 'Renamed', 1), totalTokens: 83_312, contextBudget: { tokens: 168_000, model: 'claude' }, totalCost: 0.04 })
      await flush()
      expect(ready(session).usage).toBe(usage)
    })

    it('reports why loading failed', async () => {
      const fake = fakeOverseer(Promise.resolve([]))
      fake.getChatMetadata.mockReturnValue(Promise.reject(new Error("You don't have access to this workspace.")))
      const session = await started(fake)

      expect(session.getSnapshot()).toEqual({ status: 'failed', message: "You don't have access to this workspace." })
    })

    it('reports a subscription that cannot be made', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      fake.subscribeToChat.mockReturnValueOnce(Promise.reject(new Error('subscription refused')))
      const session = await started(fake)

      expect(session.getSnapshot()).toEqual({ status: 'failed', message: 'subscription refused' })
    })

    it('reports an actions subscription that cannot be made', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      fake.subscribeToActions.mockReturnValueOnce(Promise.reject(new Error('actions refused')))
      const session = await started(fake)

      expect(session.getSnapshot()).toEqual({ status: 'failed', message: 'actions refused' })
    })

    it('subscribes before it reads anything, so nothing in between is missed', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      await started(fake)

      expect(fake.subscribeToChat.mock.invocationCallOrder[0]).toBeLessThan(fake.getChatMetadata.mock.invocationCallOrder[0])
      expect(fake.subscribeToActions.mock.invocationCallOrder[0]).toBeLessThan(fake.getChatMetadata.mock.invocationCallOrder[0])
      expect(fake.subscribeToChat.mock.invocationCallOrder[0]).toBeLessThan(
        fake.getChatHistory.mock.invocationCallOrder[0],
      )
    })

    it('is thinking when an agent turn was already running', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]))
      const session = await started(fake)

      expect(ready(session).activity).toBe('Floating ideas')
    })

    it('notifies subscribers when the snapshot changes, and not after they unsubscribe', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = new ChatSession(() => fake.overseer, 0)
      const listener = vi.fn<() => void>()
      const unsubscribe = session.subscribe(listener)
      session.start()
      await settled(session)
      expect(listener).toHaveBeenCalled()

      unsubscribe()
      listener.mockClear()
      session.start()
      await settled(session)
      expect(listener).not.toHaveBeenCalled()
    })
  })

  describe('older history', () => {
    it('uses bounded pages and the server cursor, preserving live updates during a fetch', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), {
        0: { messages: [userMessage(50, 'recent')], nextBeforeSequence: 50 },
      })
      const session = await started(fake)
      const older = deferred<AiChatHistoryPage>()
      fake.getChatHistory.mockReturnValueOnce(older.promise)
      const loading = session.loadEarlier()
      await session.loadEarlier()
      expect(fake.getChatHistory).toHaveBeenCalledTimes(2)
      expect(fake.getChatHistory).toHaveBeenLastCalledWith(0, 50, 50)
      expect(ready(session).loadingEarlier).toBe(true)

      fake.server().message(userMessage(12, 'updated while reading'))
      fake.server().message(userMessage(51, 'new live message'))
      expect(ready(session).items.map(({ id }) => id)).toEqual([50, 51])
      older.resolve(page(userMessage(0, 'oldest'), userMessage(12, 'stale snapshot')))
      await loading
      expect(ready(session)).toMatchObject({ hasEarlier: false, loadingEarlier: false, items: [
        { id: 0, text: 'oldest' },
        { id: 12, text: 'updated while reading' },
        { id: 50, text: 'recent' },
        { id: 51, text: 'new live message' },
      ] })
      await session.loadEarlier()
      expect(fake.getChatHistory).toHaveBeenCalledTimes(2)
    })

    it('retains the cursor through a failed read and allows retry without losing streaming text', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), {
        0: { messages: [userMessage(10, 'recent')], nextBeforeSequence: 10 },
      })
      const session = await started(fake)
      fake.server().stream(0, { type: 'textDelta', delta: 'reply in progress' })
      fake.getChatHistory.mockRejectedValueOnce(new Error('temporarily unavailable'))
      await session.loadEarlier()
      expect(ready(session)).toMatchObject({ hasEarlier: true, loadingEarlier: false, historyError: 'temporarily unavailable' })
      fake.getChatHistory.mockResolvedValueOnce(page(userMessage(0, 'oldest')))
      await session.loadEarlier()
      expect(fake.getChatHistory).toHaveBeenLastCalledWith(0, 10, 50)
      expect(ready(session)).toMatchObject({ hasEarlier: false, historyError: undefined, work: [{ type: 'writing', text: 'reply in progress' }] })
    })

    it('pages through history that contains no renderable items', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), {
        0: { messages: [agentMessage(20, '')], nextBeforeSequence: 20 },
      })
      const session = await started(fake)
      expect(ready(session)).toMatchObject({ items: [], hasEarlier: true })
      fake.getChatHistory.mockResolvedValueOnce({ messages: [agentMessage(10, '')], nextBeforeSequence: 10 })
      await session.loadEarlier()
      fake.getChatHistory.mockResolvedValueOnce(page(userMessage(0, 'visible')))
      await session.loadEarlier()
      expect(fake.getChatHistory).toHaveBeenLastCalledWith(0, 10, 50)
      expect(ready(session)).toMatchObject({ hasEarlier: false, items: [{ text: 'visible' }] })
    })

    it('discards an older page that completes after the session restarts', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), {
        0: { messages: [userMessage(50, 'recent')], nextBeforeSequence: 50 },
      })
      const session = await started(fake)
      const older = deferred<AiChatHistoryPage>()
      fake.getChatHistory.mockReturnValueOnce(older.promise)
      const loading = session.loadEarlier()
      session.stop()
      session.start()
      await settled(session)
      older.resolve(page(userMessage(0, 'stale page')))
      await loading
      expect(ready(session)).toMatchObject({ hasEarlier: true, loadingEarlier: false, items: [{ id: 50 }] })
    })
  })

  describe('live activity', () => {
    it('appends new messages after the history, and stores a replayed sequence once', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'first')) })
      const session = await started(fake)

      fake.server().message(userMessage(0, 'first'))
      fake.server().message(agentMessage(1, 'second'))

      expect(ready(session).items).toMatchObject([
        { kind: 'user', text: 'first' },
        { kind: 'assistant', text: 'second' },
      ])
    })

    it('puts messages in sequence order even when they arrive out of order', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)

      fake.server().message(agentMessage(2, 'third'))
      fake.server().message(userMessage(1, 'second'))

      expect(ready(session).items.map(({ id }) => id)).toEqual([1, 2])
    })

    it('thinks until text starts, is writing while it streams, and the finished message replaces it', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)

      fake.server().metadata(chat(0, 'Chat', 2, agentAuthor))
      expect(ready(session)).toMatchObject({ activity: 'Floating ideas', work: [] })

      fake.server().stream(0, { type: 'textDelta', delta: 'Hel' })
      fake.server().stream(0, { type: 'textDelta', delta: 'lo' })
      expect(ready(session)).toMatchObject({ activity: 'Typing', work: [{ type: 'writing', text: 'Hello' }] })

      fake.server().message(agentMessage(1, 'Hello there'))
      expect(ready(session)).toMatchObject({ work: [], items: [{ kind: 'assistant', text: 'Hello there' }] })
    })

    it('keeps the items array unchanged while text streams in', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hi')) })
      const session = await started(fake)
      const before = ready(session).items

      fake.server().stream(0, { type: 'textDelta', delta: 'a' })
      fake.server().stream(0, { type: 'textDelta', delta: 'b' })

      expect(ready(session).items).toBe(before)
    })

    it('keeps streaming text when an older agent card changes', async () => {
      const action: AiChatMessage = { chatId: 0, sequence: 0, timestamp: new Date(0), author: agentAuthor, type: 'action', actionId: 1 }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(action, userMessage(1, 'continue')) })
      const session = await started(fake)
      fake.server().stream(0, { type: 'textDelta', delta: 'still writing' })
      fake.server().message(action)
      expect(ready(session).work).toEqual([{ type: 'writing', key: 'live:writing', text: 'still writing' }])
    })

    it('names the views in a reply being drafted, the one still being written as drawn', async () => {
      const action: AiChatMessage = { chatId: 0, sequence: 0, timestamp: new Date(0), author: agentAuthor, type: 'action', actionId: 1 }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(action, userMessage(1, 'continue')) })
      const session = await started(fake)
      fake.server().stream(0, { type: 'textDelta', delta: 'A chart:\n\n<inline-html>\n<title>Weeks</title>\n<svg' })
      expect(ready(session).work).toMatchObject([{
        type: 'writing',
        parts: [{ type: 'text', text: 'A chart:\n\n' }, { type: 'view', title: 'Weeks', drawing: true }],
      }])
    })

    it('discards what streamed of a reply on a reset', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)

      fake.server().stream(0, { type: 'textDelta', delta: 'partial' })
      fake.server().stream(0, { type: 'reasoningDelta', delta: 'thinking about it' })
      expect(ready(session).work).toMatchObject([{ type: 'thinking', text: 'thinking about it' }, { type: 'writing', text: 'partial' }])

      fake.server().stream(0, { type: 'streamReset' })
      expect(ready(session).work).toEqual([])
    })

    it('when the agent stops, drops text that never became a message', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]))
      const session = await started(fake, 0)

      fake.server().stream(0, { type: 'textDelta', delta: 'cut off' })
      fake.server().metadata(chat(0, 'Chat', 2))

      expect(ready(session)).toMatchObject({ work: [], activity: undefined })
    })

    it('takes a title change from the chat’s metadata', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'New Chat', 1)]))
      const session = await started(fake, 0)

      fake.server().metadata(chat(0, 'Jira dashboard', 2))

      expect(ready(session).title).toBe('Jira dashboard')
    })

    it('ignores activity in the workspace’s other chats', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Other', 200), chat(1, 'Shown', 100)]))
      const session = await started(fake, 1)

      fake.server().message(agentMessage(5, 'elsewhere', 0))
      fake.server().stream(0, { type: 'textDelta', delta: 'elsewhere' })
      fake.server().metadata(chat(0, 'Renamed old chat', 300, agentAuthor))

      expect(ready(session)).toMatchObject({ title: 'Shown', items: [], work: [], activity: undefined })
    })

    it('holds what arrives while still loading, and applies it over the history', async () => {
      const history = deferred<AiChatHistoryPage>()
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Other', 200), chat(1, 'Shown', 100)]))
      fake.getChatHistory.mockReturnValueOnce(history.promise)
      const session = new ChatSession(() => fake.overseer, 1)
      session.start()

      fake.server().message(agentMessage(7, 'for the other chat', 0))
      fake.server().message(agentMessage(1, 'for the shown chat', 1))
      history.resolve(page(userMessage(0, 'history', 1)))
      await settled(session)

      expect(ready(session).items).toMatchObject([
        { kind: 'user', text: 'history' },
        { kind: 'assistant', text: 'for the shown chat' },
      ])
    })

    it('discards streaming when the server instance changes, but not on a plain reconnect', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)

      fake.server().streamGeneration(1)
      fake.server().stream(0, { type: 'textDelta', delta: 'kept' })
      fake.server().streamGeneration(1)
      expect(ready(session).work).toMatchObject([{ type: 'writing', text: 'kept' }])

      fake.server().streamGeneration(2)
      expect(ready(session).work).toEqual([])

      fake.server().stream(0, { type: 'textDelta', delta: 'x' })
      expect(ready(session).work).toMatchObject([{ type: 'writing', text: 'x' }])
    })

    it('ignores activity after stop', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)
      const before = session.getSnapshot()

      session.stop()
      fake.server().message(userMessage(0, 'too late'))

      expect(session.getSnapshot()).toBe(before)
    })
  })

  describe('read state', () => {
    it('marks the chat read through its latest message once, and again only when another arrives', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'go'), agentMessage(1, 'done')) })
      const session = await started(fake)
      session.markRead()
      session.markRead()
      expect(fake.markChatRead.mock.calls).toEqual([[0, 1]])
      fake.server().message(agentMessage(2, 'more'))
      session.markRead()
      expect(fake.markChatRead.mock.calls).toEqual([[0, 1], [0, 2]])
    })

    it('marks it read again once it is come back to, as it may have been marked unread meanwhile', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(agentMessage(1, 'done')) })
      const session = await started(fake)
      const leave = session.view()
      session.markRead()
      leave()
      session.markRead()
      session.view()
      session.markRead()
      expect(fake.markChatRead.mock.calls).toEqual([[0, 1], [0, 1]])
    })

    it('says it again with the next try when the account refused it', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(agentMessage(1, 'done')) })
      fake.markChatRead.mockRejectedValueOnce(new Error('unavailable'))
      const session = await started(fake)
      session.markRead()
      await flush()
      session.markRead()
      expect(fake.markChatRead).toHaveBeenCalledTimes(2)
    })

    it('says nothing over a connection that is down', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(agentMessage(1, 'done')) })
      const session = await started(fake, 0, { connection: down() })
      session.markRead()
      expect(fake.markChatRead).not.toHaveBeenCalled()
    })

    it('marks the chat unread from a message on, and says why when the account refused it', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'go'), agentMessage(1, 'done')) })
      const session = await started(fake)
      await session.markUnreadFrom(1)
      expect(fake.markChatUnread.mock.calls).toEqual([[0, 1]])
      fake.markChatUnread.mockRejectedValueOnce(new Error('Not available in use-only sessions.'))
      await expect(session.markUnreadFrom(0)).rejects.toThrow('Not available in use-only sessions.')
    })
  })

  describe('shown', () => {
    it('holds one lease while anyone shows it, once it has loaded, and lets go of it after the last', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = new ChatSession(() => fake.overseer, 0)
      const first = session.view()
      const second = session.view()
      expect(fake.viewChat).not.toHaveBeenCalled()
      session.start()
      await settled(session)
      expect(fake.viewChat).toHaveBeenCalledExactlyOnceWith(0)

      first()
      first()
      await flush()
      expect(fake.viewDispose).not.toHaveBeenCalled()
      second()
      await flush()
      expect(fake.viewDispose).toHaveBeenCalledOnce()
    })

    it('holds it again over a new connection to the workspace, letting go of the old one', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)
      session.view()
      session.reconnect()
      await flush()
      expect(fake.viewDispose).toHaveBeenCalledOnce()
      await vi.waitFor(() => expect(fake.viewChat).toHaveBeenCalledTimes(2))
    })

    it('lets go of it when the session stops', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)
      session.view()
      session.stop()
      await flush()
      expect(fake.viewDispose).toHaveBeenCalledOnce()
    })
  })

  describe('a step as it streams', () => {
    const file = { workpieceId: 1, filename: 'worker.ts' }
    const read: AiToolCall = { toolCallId: 'read', toolName: 'readFile', input: { filename: 'chart.tsx' } }

    it('shows reasoning as it is written', async () => {
      const { session, stream } = await working()
      expect(ready(session)).toMatchObject({ activity: 'Floating ideas', work: [] })

      stream({ type: 'reasoningDelta', delta: 'The window is ' }, { type: 'reasoningDelta', delta: 'a constant.' })

      expect(ready(session)).toMatchObject({ activity: 'Floating ideas', work: [{ type: 'thinking', text: 'The window is a constant.' }] })
    })

    it('gives what was thought as the same step while the reply after it is written, and a new one when more is thought', async () => {
      const { session, stream } = await working()
      stream({ type: 'reasoningDelta', delta: 'The window is a constant.' })
      const thinking = ready(session).work[0]
      expect(thinking).toMatchObject({ type: 'thinking', running: true })

      stream({ type: 'textDelta', delta: 'It is ' })
      const thought = ready(session).work[0]
      expect(thought).toMatchObject({ type: 'thinking', running: false })
      stream({ type: 'textDelta', delta: 'thirty days.' })
      expect(ready(session).work).toMatchObject([{ type: 'thinking' }, { type: 'writing', text: 'It is thirty days.' }])
      expect(ready(session).work[0]).toBe(thought)

      stream({ type: 'reasoningDelta', delta: ' Or is it?' })
      expect(ready(session).work[0]).not.toBe(thought)
    })

    it('says what a call is doing while it is written: what it is, its file, its content so far, and when its input is complete', async () => {
      const { session, stream } = await working()

      stream({ type: 'toolCallStarted', toolCallId: 'w', toolName: 'writeFile' })
      expect(ready(session)).toMatchObject({ activity: 'Making changes', work: [{ label: 'Writing file…', running: true }] })

      stream({ type: 'toolCallTarget', toolCallId: 'w', file })
      stream({ type: 'editPreviewStart', toolCallId: 'w', file }, { type: 'editPreviewDelta', toolCallId: 'w', delta: 'export ' }, { type: 'editPreviewDelta', toolCallId: 'w', delta: 'default {}' })
      expect(ready(session)).toMatchObject({
        activity: 'Making changes',
        work: [{ key: 'w', label: 'Writing worker.ts…', sections: [{ label: 'Content', text: 'export default {}' }] }],
      })

      stream({ type: 'toolCallFinished', toolCallId: 'w' })
      expect(ready(session).work).toMatchObject([{ running: false }])
    })

    it('streams the code a call runs, then its output', async () => {
      const { session, stream } = await working()

      stream(
        { type: 'toolCallStarted', toolCallId: 'x', toolName: 'executeCode' },
        { type: 'toolCodeDelta', toolCallId: 'x', delta: 'run(' },
        { type: 'toolCodeDelta', toolCallId: 'x', delta: ')' },
        { type: 'toolOutputDelta', toolCallId: 'x', delta: '42' },
      )

      expect(ready(session).work).toMatchObject([{
        label: 'Running code…',
        running: true,
        sections: [{ label: 'Code', text: 'run()' }, { label: 'Output', text: '42' }],
      }])
    })

    it('updates a streaming executeCode label once its leading // comment line finishes', async () => {
      const { session, stream } = await working()

      stream(
        { type: 'toolCallStarted', toolCallId: 'x', toolName: 'executeCode' },
        { type: 'toolCodeDelta', toolCallId: 'x', delta: '// Fetch open PR' },
      )
      expect(ready(session)).toMatchObject({
        activity: 'Running code',
        work: [{ label: 'Running code…', running: true }],
      })

      stream({ type: 'toolCodeDelta', toolCallId: 'x', delta: 's\nexport default async function() {}' })
      expect(ready(session)).toMatchObject({
        activity: 'Fetch open PRs',
        work: [{ label: 'Fetch open PRs…', running: true }],
      })
    })

    it('adds what is being written to the steps already taken', async () => {
      const { session, stream } = await working([userMessage(0, 'go'), withCalls(1, [read])])
      const before = ready(session)
      expect(before.work).toMatchObject([{ key: 'read', label: 'Read chart.tsx' }])

      stream({ type: 'textDelta', delta: 'Now the worker.' }, { type: 'toolCallStarted', toolCallId: 'e', toolName: 'editFile' }, { type: 'toolCallTarget', toolCallId: 'e', file })

      const after = ready(session)
      expect(after).toMatchObject({ activity: 'Making changes', work: [{ key: 'read' }, { type: 'writing', text: 'Now the worker.' }, { key: 'e', running: true }] })
      expect(after.work[0]).toBe(before.work[0])
      expect(after.items).toBe(before.items)
    })

    it('keeps the thinking that led straight to a call with that call', async () => {
      const { session, stream } = await working()

      stream({ type: 'reasoningDelta', delta: 'Check the worker.' }, { type: 'toolCallStarted', toolCallId: 'r', toolName: 'readFile' })

      expect(ready(session).work).toMatchObject([{ type: 'call', reasoning: 'Check the worker.' }])
      expect(ready(session).work).toHaveLength(1)
    })

    it('replaces everything that streamed of a step with its durable message', async () => {
      const { session, stream, server } = await working([userMessage(0, 'go')])
      stream({ type: 'reasoningDelta', delta: 'Check it.' }, { type: 'toolCallStarted', toolCallId: 'read', toolName: 'readFile' }, { type: 'toolCallFinished', toolCallId: 'read' })
      const [live] = ready(session).work

      server.message(withCalls(1, [read], 'Check it.'))

      const snapshot = ready(session)
      expect(snapshot.activity).toBe('Floating ideas')
      expect(snapshot.work).toEqual([expect.objectContaining({ key: live.key, label: 'Read chart.tsx', reasoning: 'Check it.' })])
      expect(snapshot.work[0]).not.toHaveProperty('running')
    })

    it('says the conversation is being compacted until that ends', async () => {
      const { session, stream } = await working()

      stream({ type: 'compacting' })
      expect(ready(session).activity).toBe('Tidying up')

      stream({ type: 'compacted' })
      expect(ready(session).activity).toBe('Floating ideas')
    })

    it('discards all of a step that will be tried again: its text, reasoning and calls', async () => {
      const { session, stream } = await working([userMessage(0, 'go'), withCalls(1, [read])])
      stream(
        { type: 'reasoningDelta', delta: 'Hmm.' },
        { type: 'textDelta', delta: 'Partial' },
        { type: 'toolCallStarted', toolCallId: 'x', toolName: 'executeCode' },
        { type: 'toolCodeDelta', toolCallId: 'x', delta: 'run()' },
      )
      // What was done, then the step being written in its order: thought, reply, call.
      expect(ready(session).work.map(({ type }) => type)).toEqual(['call', 'thinking', 'writing', 'call'])

      stream({ type: 'streamReset' })

      expect(ready(session).activity).toBe('Floating ideas')
      expect(ready(session).work).toEqual([expect.objectContaining({ key: 'read', label: 'Read chart.tsx' })])
    })

    it('drops what was streaming when the agent stops, and when the server restarts', async () => {
      const { session, stream, server } = await working()
      const streamStep = () => stream({ type: 'reasoningDelta', delta: 'Hmm.' }, { type: 'toolCallStarted', toolCallId: 'x', toolName: 'executeCode' }, { type: 'compacting' })

      server.streamGeneration(1)
      streamStep()
      server.streamGeneration(2)
      expect(ready(session)).toMatchObject({ work: [], activity: 'Floating ideas' })

      streamStep()
      server.metadata(chat(0, 'Chat', 2))
      expect(ready(session)).toMatchObject({ work: [], activity: undefined })
    })

    it('keeps the turn’s steps only while it is worked on', async () => {
      const { session, server } = await working([userMessage(0, 'go'), withCalls(1, [read])])
      expect(ready(session).work).toHaveLength(1)

      server.message(agentMessage(2, 'Done'))
      server.metadata(chat(0, 'Chat', 2))

      expect(ready(session)).toMatchObject({ work: [], activity: undefined, items: [{ kind: 'user' }, { kind: 'assistant', text: 'Done' }] })
    })

    it('remembers what a streamed creation was making, for the card it becomes', async () => {
      const { session, stream, server } = await working([userMessage(0, 'write it up')])
      stream(
        { type: 'toolCallStarted', toolCallId: 'make', toolName: 'createGadget' },
        { type: 'toolCallOutputFormat', toolCallId: 'make', output: { id: 'document', noun: 'Document', plural: 'Documents', icon: 'fileText' } },
      )
      expect(ready(session)).toMatchObject({ activity: 'Creating your document', work: [{ label: 'Creating Document…' }] })

      server.message(withCalls(1, [{ toolCallId: 'make', toolName: 'createGadget', input: { title: 'Review', bindingName: 'REVIEW' }, output: { gadgetId: 4 } }]))

      expect(ready(session)).toMatchObject({
        work: [],
        pinned: [{ kind: 'output', title: 'Review', workpieceId: 4, draft: true, format: { noun: 'Document', icon: 'fileText' } }],
      })
    })
  })

  describe('the open turn', () => {
    it('keeps what the turn produced apart from its rows, and moves it into them when the next turn starts', async () => {
      const hook: AiChatMessage = {
        chatId: 0,
        sequence: 1,
        timestamp: new Date(0),
        author: agentAuthor,
        type: 'action',
        actionId: 3,
        actionLog: { id: 3, type: 'bindHook', from: 'agent', resourceTitle: 'Jira', createdAt: new Date(0), state: 'approved', description: { title: 'New issue', description: '' }, hookId: 1, enabled: true },
      }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'watch it'), hook, agentMessage(2, 'Watching.')) })
      const session = await started(fake)
      expect(ready(session).items.map(({ kind }) => kind)).toEqual(['user', 'assistant'])
      expect(ready(session).pinned).toMatchObject([{ kind: 'hook', title: 'New issue' }])

      fake.server().message(userMessage(3, 'thanks'))

      expect(ready(session).items.map(({ kind }) => kind)).toEqual(['user', 'assistant', 'hook', 'user'])
      expect(ready(session).pinned).toEqual([])
    })

    describe('messages sent to the running agent', () => {
      const grace = { type: 'user', id: 'g', name: 'Grace' } as const

      it('end the conversation unread, naming only other senders', async () => {
        const { session, queue } = await steering()

        queue({ text: 'Shorter', author: userAuthor }, { text: 'And in French', author: grace })

        expect(steers(session).slice(1)).toMatchObject([
          { text: 'Shorter', from: undefined, unread: true },
          { text: 'And in French', from: 'Grace', unread: true },
        ])
      })

      it('stay the same row once read: first as read, then as the message that arrives', async () => {
        const { fake, session, queue } = await steering()
        queue({ text: 'Shorter', author: userAuthor }, { text: 'And in French', author: grace })
        const [, shorter, french] = steers(session)

        // The agent read the first: it has left the queue, and its message has not arrived yet.
        queue({ text: 'And in French', author: grace })
        expect(steers(session).slice(1)).toEqual([{ ...shorter, unread: undefined }, french])

        fake.server().message({ ...userMessage(1, 'Shorter'), steered: true } as AiChatMessage)
        expect(steers(session).slice(1)).toEqual([{ ...shorter, unread: undefined }, french])
        expect(ready(session).items[1]).toMatchObject({ id: 1, key: shorter.key })
      })

      it('are not shown twice when the message arrives before the queue says it was read', async () => {
        const { fake, session, queue } = await steering()
        queue({ text: 'Shorter', author: userAuthor })

        fake.server().message({ ...userMessage(1, 'Shorter'), steered: true } as AiChatMessage)

        expect(steers(session).map(({ text, unread }) => [text, unread])).toEqual([['go', undefined], ['Shorter', undefined]])
      })

      it('are gone when the agent stops without reading them', async () => {
        const { fake, session, queue } = await steering()
        queue({ text: 'Shorter', author: userAuthor })

        fake.server().metadata(chat(0, 'Chat', 3))

        expect(steers(session).map(({ text }) => text)).toEqual(['go'])
      })

      it('are what stopping would drop, until the agent reads them', async () => {
        const { session, queue } = await steering()
        queue({ text: 'Shorter', author: userAuthor }, { text: 'And in French', author: grace })
        expect(ready(session).waiting).toEqual(['Shorter', 'And in French'])

        queue({ text: 'And in French', author: grace })
        expect(ready(session).waiting).toEqual(['And in French'])
      })

      it('say what their sender was looking at, while they wait and once the agent has read them', async () => {
        const { session, queue } = await steering()
        const spot = { anchor: 'cell/B7', label: 'Q3 › cell B7' }
        const focused = () => ready(session).items.flatMap((item) => (item.kind === 'user' && item.focus ? [item.focus] : []))

        queue({ text: 'Why is this so low?', author: userAuthor, focus: { gadgetId: 7, gadgetTitle: 'Budget', spot } })
        expect(focused()).toEqual([{ gadgetId: 7, title: 'Budget', spot }])
        // The same row for as long as it says the same, though the workspace says it anew each time.
        const row = ready(session).items.at(-1)
        queue({ text: 'Why is this so low?', author: userAuthor, focus: { gadgetId: 7, gadgetTitle: 'Budget', spot: { ...spot } } })
        expect(ready(session).items.at(-1)).toBe(row)

        queue()
        expect(focused()).toEqual([{ gadgetId: 7, title: 'Budget', spot }])
      })
    })

    it('stops the running agent, and passes on a refusal', async () => {
      const { fake, session } = await steering()

      await session.stopAgent()
      expect(fake.stopAgent).toHaveBeenCalledExactlyOnceWith(0)

      fake.stopAgent.mockRejectedValueOnce(new Error('Gone'))
      await expect(session.stopAgent()).rejects.toThrow('Gone')
    })

    it('offers to retry the last error only once the agent has stopped', async () => {
      const failed: AiChatMessage = { chatId: 0, sequence: 1, timestamp: new Date(0), author: agentAuthor, type: 'error', message: 'Overloaded' }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]), { 0: page(userMessage(0, 'go'), failed) })
      const session = await started(fake)
      expect(ready(session).items.at(-1)).toMatchObject({ kind: 'error', recovery: undefined })

      fake.server().metadata(chat(0, 'Chat', 2))
      expect(ready(session).items.at(-1)).toMatchObject({ kind: 'error', recovery: 'retry' })
    })

    it('marks where the context was cut when the chat says so', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'old'), agentMessage(1, 'old answer'), userMessage(2, 'new')) })
      const session = await started(fake)

      fake.server().metadata({ ...chat(0, 'Chat', 2), compactedTo: 2 })

      expect(ready(session).items.map(({ kind }) => kind)).toEqual(['user', 'assistant', 'divider', 'user'])
    })
  })

  describe('what a row asks for', () => {
    it('approves through the workspace, and shows the decision when the action’s record says so', async () => {
      const { fake, session } = await withAction()
      expect(ready(session).pinned).toMatchObject([{ kind: 'action', actionId: 7, state: 'pending' }])

      await session.approveAction(7)
      expect(fake.approveAction).toHaveBeenCalledExactlyOnceWith(7)
      // Nothing is assumed: the card changes only when the workspace reports the record.
      expect(ready(session).pinned).toMatchObject([{ state: 'pending' }])

      // Where it waited, as nothing has been said since.
      fake.actions().entry(log({ state: 'approved', resolvedBy: userAuthor }))
      expect(ready(session).pinned).toMatchObject([{ kind: 'action', state: 'approved', resolution: 'Approved by User' }])
    })

    it('denies through the workspace', async () => {
      const { fake, session } = await withAction()

      await session.rejectAction(7)
      fake.actions().entry(log({ state: 'rejected', resolvedBy: userAuthor }))

      expect(fake.rejectAction).toHaveBeenCalledExactlyOnceWith(7)
      expect(ready(session).pinned.at(-1)).toMatchObject({ kind: 'action', state: 'denied' })
    })

    it('stops asking when a rule approves the action instead', async () => {
      const { fake, session } = await withAction()

      fake.actions().entry(log({ state: 'approved', resolvedBy: userAuthor, autoApproved: true }))

      expect(ready(session).pinned).toEqual([])
      expect(ready(session).items.at(-1)).toMatchObject({ kind: 'action', state: 'approved', resolution: 'Auto-approved' })
    })

    it('ignores a record no loaded message shows', async () => {
      const { fake, session } = await withAction()
      const before = session.getSnapshot()

      fake.actions().entry(log({ id: 99, state: 'approved' }))

      expect(session.getSnapshot()).toBe(before)
    })

    it('switches a hook on and off, following the record for its state', async () => {
      const hook: ActionLogEntry = { id: 7, type: 'bindHook', from: 'agent', resourceTitle: 'Jira', createdAt: new Date(0), state: 'approved', description: { title: 'New issue', description: '' }, hookId: 3, enabled: true }
      const { fake, session } = await withAction(hook)

      await session.setHookEnabled(3, false)
      expect(fake.disableHook).toHaveBeenCalledExactlyOnceWith(3)
      fake.actions().entry({ ...hook, enabled: false })
      expect(ready(session).pinned).toMatchObject([{ kind: 'hook', enabled: false }])

      await session.setHookEnabled(3, true)
      expect(fake.enableHook).toHaveBeenCalledExactlyOnceWith(3)
    })

    it('retries the chat it shows, and denies a connection request', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(2, 'Other', 1), chat(4, 'Chat', 1)]))
      const session = await started(fake, 4)

      await session.retry('model-1')
      await session.denyConnection('request-1')

      expect(fake.retryAgent).toHaveBeenCalledExactlyOnceWith(4, 'model-1')
      expect(fake.denyConnectionRequest).toHaveBeenCalledExactlyOnceWith('request-1')
    })

    it('approves each page fetch asked, in order, and denies one', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(4, 'Chat', 1)]))
      const session = await started(fake, 4)

      await session.approveWebFetches(['fetch-1', 'fetch-2'])
      await session.denyWebFetch('fetch-3')

      expect(fake.approveWebFetchRequest.mock.calls).toEqual([['fetch-1'], ['fetch-2']])
      expect(fake.denyWebFetchRequest).toHaveBeenCalledExactlyOnceWith('fetch-3')
    })

    it('approves a kind of action from now on', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(4, 'Chat', 1)]))
      const session = await started(fake, 4)
      const actionKind = { tag: 'jira.label', label: 'Label an issue' }

      await session.alwaysApprove({ gatekeeperId: 7, actionKind })

      expect(fake.setAutoApprovedActionKind).toHaveBeenCalledExactlyOnceWith(7, actionKind)
    })

    it('shows a new title at once, and puts the old one back when it is refused', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(4, 'Chat', 1)]))
      const session = await started(fake, 4)

      await session.rename('Q3 review')
      expect(fake.setChatTitle).toHaveBeenCalledExactlyOnceWith(4, 'Q3 review')
      expect(ready(session).title).toBe('Q3 review')

      fake.setChatTitle.mockRejectedValueOnce(new Error('No'))
      const refused = session.rename('Something else')
      expect(ready(session).title).toBe('Something else')
      await expect(refused).rejects.toThrow('No')
      expect(ready(session).title).toBe('Q3 review')
    })

    it('reports what could not be done, until the next thing is asked', async () => {
      const { fake, session } = await withAction()
      fake.approveAction.mockRejectedValueOnce(new Error('Action is not pending: 7'))

      await session.approveAction(7)
      expect(ready(session).actionError).toBe('Action is not pending: 7')

      await session.rejectAction(7)
      expect(ready(session).actionError).toBeUndefined()
    })
  })

  describe('asking to keep changes', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    it('asks a moment after the turn ends, saying what the changes do', async () => {
      const { session, endTurn } = await workingOn([changes(1, binding)])
      vi.useFakeTimers()
      await endTurn()
      expect(ready(session).keep).toBeUndefined()

      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toEqual({
        changes: { created: [], edited: [], bindings: [{ gadgetId: 1, name: 'JIRA', target: 9 }], updates: [], mainline: false, conflicts: [], files: {} },
        actions: 0,
        sending: false,
        epoch: undefined,
      })
    })

    it('does not ask about actions before every one that waits is listed, as one from further back shows only then', async () => {
      const acting: AiChatMetadata = { ...chat(0, 'Chat', 1), pendingActions: 2 }
      const fake = fakeOverseer(Promise.resolve([acting]))
      const listed = deferred<Awaited<ReturnType<Overseer['listActions']>>>()
      fake.listActions.mockReturnValueOnce(listed.promise)
      const session = await started(fake)
      vi.useFakeTimers()
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toBeUndefined()

      listed.resolve({ entries: [] })
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toMatchObject({ actions: 2 })
    })

    it('asks about the actions waiting in a chat that changes no code, saying how many', async () => {
      const acting = (activeAgent?: AiChatAuthorInfo): AiChatMetadata => ({ ...chat(0, 'Chat', 1, activeAgent), pendingActions: 2 })
      const fake = fakeOverseer(Promise.resolve([acting(agentAuthor)]))
      const session = await started(fake)
      vi.useFakeTimers()
      fake.server().metadata(acting())
      await flush()
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toMatchObject({ actions: 2, changes: { edited: [], bindings: [] } })

      // One approved on its own card: what Keep applies is asked about again.
      fake.server().metadata({ ...acting(), pendingActions: 1 })
      await flush()
      await vi.advanceTimersByTimeAsync(0)
      expect(ready(session).keep?.actions).toBe(1)
    })

    it('reads back nothing to ask about actions alone', async () => {
      const fake = fakeOverseer(Promise.resolve([{ ...chat(0, 'Chat', 1), pendingActions: 1 }]), { 0: { messages: [userMessage(40, 'go')], nextBeforeSequence: 40 } })
      const session = await started(fake)
      await vi.waitFor(() => expect(ready(session).keep?.actions).toBe(1))
      expect(fake.getChatHistory).toHaveBeenCalledOnce()
    })

    it('does not ask while the agent waits on a decision, which nothing can be kept before', async () => {
      const { fake, session, endTurn } = await workingOn([changes(1, binding)])
      vi.useFakeTimers()
      await endTurn()
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toBeDefined()

      fake.server().metadata({ ...proposing(), pendingActions: 1, awaitingDecision: true })
      await flush()
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toBeUndefined()

      // Made, and the agent stopped there: what is left is asked about again.
      fake.server().metadata({ ...proposing(), pendingActions: 1 })
      await flush()
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep?.actions).toBe(1)
    })

    it('asks about the agent’s code too, keeping nothing itself', async () => {
      const { fake, session, endTurn } = await workingOn([userMessage(0, 'fix it'), changes(1, { change: { 1: [] } })])
      vi.useFakeTimers()
      await endTurn()
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep?.changes.edited).toEqual([1])
      expect(fake.mergeChanges).not.toHaveBeenCalled()
    })

    it('asks about what was left waiting when the chat is opened', async () => {
      const fake = fakeOverseer(Promise.resolve([proposing()]), { 0: page(changes(1, { change: { 1: [] } })) })
      const session = await started(fake)
      await vi.waitFor(() => expect(ready(session).keep?.changes.edited).toEqual([1]))
      expect(fake.mergeChanges).not.toHaveBeenCalled()
    })

    it('reads back to the last keep to say what they do', async () => {
      // The binding is on a page before the one shown, which starts at the keep that opened the epoch, at 2.
      const { fake, session, endTurn } = await workingOn(
        [changes(5)],
        { pins: [], generation: 1, revision: 0, epoch: 2 },
        [{ messages: [changes(3, binding)], nextBeforeSequence: 2 }],
      )
      await endTurn()
      await vi.waitFor(() => expect(ready(session).keep?.changes.bindings).toHaveLength(1), { timeout: 3000 })
      expect(fake.getChatHistory).toHaveBeenCalledTimes(2)
    })

    it('says edits beside the chat are on their way, until they are in it', async () => {
      const fake = fakeOverseer(Promise.resolve([{ ...proposing(), codeBase: { pins: [], generation: 1, revision: 0 } }]), { 0: page(changes(1, { change: { 1: [] } })) })
      let answer: (() => void) | undefined
      fake.submitCodeChange.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ generation: 1, revision: 1 }) }))
      const session = await started(fake)
      await vi.waitFor(() => expect(ready(session).keep).toMatchObject({ sending: false }))
      const code = codeOf(session)
      await vi.waitFor(() => expect(code.getSnapshot().status).toBe('ready'))
      code.edit(1, [['a.js', { set: 'b' }]], 'head')
      expect(ready(session).keep?.sending).toBe(true)
      await vi.waitFor(() => expect(fake.submitCodeChange).toHaveBeenCalledOnce())
      answer?.()
      const { clientId, seq } = fake.submitCodeChange.mock.calls[0][1]
      fake.server().changeApplied(0, 1, 1, agentAuthor, { 1: [['a.js', { set: 'b' }]] }, { clientId, seq })
      await vi.waitFor(() => expect(ready(session).keep?.sending).toBe(false))
    })

    it('never asks about changes kept meanwhile', async () => {
      const { fake, session, endTurn } = await workingOn([changes(1, binding)])
      vi.useFakeTimers()
      await endTurn()
      fake.server().metadata(chat(0, 'Chat', 1))
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toBeUndefined()
    })

    it('stops asking once the agent works again', async () => {
      const { fake, session, endTurn } = await workingOn([changes(1, binding)])
      vi.useFakeTimers()
      await endTurn()
      await vi.advanceTimersByTimeAsync(1500)
      fake.server().metadata(proposing(agentAuthor))
      expect(ready(session).keep).toBeUndefined()
    })

    it('keeps them, bringing in what was kept elsewhere first when that has moved on', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      fake.mergeChanges.mockResolvedValueOnce({ outcome: 'stale' })
      await session.keepChanges()
      expect(fake.updateChatFromMainline).toHaveBeenCalledExactlyOnceWith(0)
      expect(fake.mergeChanges).toHaveBeenCalledTimes(2)
      expect(ready(session).actionError).toBeUndefined()
    })

    it('keeps no action past the last one shown waiting, however often it tries', async () => {
      const queued = (id: number) => log({ id, description: { title: 'Create issue', description: '', implementsRevert: false, autoApprovable: false } })
      const { fake, session } = await workingOn([changes(1, binding), actionMessage(2, queued(4)), actionMessage(3, queued(9)), actionMessage(4, log({ id: 12, state: 'approved' }))])
      fake.mergeChanges.mockResolvedValueOnce({ outcome: 'stale' })
      await session.keepChanges()
      expect(fake.mergeChanges.mock.calls).toEqual([[0, { through: 9 }], [0, { through: 9 }]])
    })

    it('keeps no action where none is shown waiting', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      await session.keepChanges()
      expect(fake.mergeChanges).toHaveBeenCalledExactlyOnceWith(0, { through: -1 })
    })

    it('leaves them waiting when what was kept elsewhere conflicts with them', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      fake.mergeChanges.mockResolvedValueOnce({ outcome: 'stale' })
      fake.updateChatFromMainline.mockResolvedValueOnce({ conflictPaths: ['client.js'] })
      await session.keepChanges()
      expect(fake.mergeChanges).toHaveBeenCalledOnce()
      expect(ready(session).actionError).toMatch(/conflict/)
    })

    it('says so when an action could not be carried out, without trying again', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      fake.mergeChanges.mockResolvedValueOnce({ outcome: 'failed' })
      await session.keepChanges()
      expect(fake.updateChatFromMainline).not.toHaveBeenCalled()
      expect(fake.mergeChanges).toHaveBeenCalledOnce()
      expect(ready(session).actionError).toMatch(/could not be carried out/)
    })

    it('keeps them, then keeps what the chat changes from now on by itself', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      await session.keepAlways()
      expect(fake.mergeChanges).toHaveBeenCalledBefore(fake.setChatMode)
      expect(fake.setChatMode).toHaveBeenCalledExactlyOnceWith(0, 'auto')
    })

    it('leaves a mode chosen while they were being kept as it was chosen', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      let kept = () => {}
      fake.mergeChanges.mockReturnValueOnce(new Promise((resolve) => { kept = () => resolve({ outcome: 'merged' }) }))
      const keeping = session.keepAlways()
      await session.setMode('fork')
      kept()
      await keeping
      expect(fake.setChatMode).toHaveBeenCalledExactlyOnceWith(0, 'fork')
    })

    it('stays in Review where they could not be kept', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      fake.mergeChanges.mockResolvedValueOnce({ outcome: 'failed' })
      await session.keepAlways()
      expect(fake.setChatMode).not.toHaveBeenCalled()
      expect(ready(session).actionError).toMatch(/could not be carried out/)
    })

    it('holds the question as it is while its answer lands piece by piece, then puts it away', async () => {
      const { fake, session, endTurn } = await workingOn([changes(1, binding)])
      vi.useFakeTimers()
      await endTurn()
      fake.server().metadata({ ...proposing(), pendingActions: 1 })
      await flush()
      await vi.advanceTimersByTimeAsync(1500)
      const asked = ready(session).keep
      expect(asked?.actions).toBe(1)

      let merged: (() => void) | undefined
      fake.mergeChanges.mockImplementationOnce(() => new Promise((resolve) => { merged = () => resolve({ outcome: 'merged' }) }))
      const keeping = session.keepChanges()
      await flush()
      // The action is carried out first: the code is still to be kept, which is not asked about afresh.
      fake.server().metadata(proposing())
      await flush()
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toBe(asked)

      fake.server().metadata(chat(0, 'Chat', 1))
      merged?.()
      await keeping
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toBeUndefined()
    })

    it('asks again about what is left once an answer that could not all be carried out is done', async () => {
      const { fake, session, endTurn } = await workingOn([changes(1, binding)])
      vi.useFakeTimers()
      await endTurn()
      fake.server().metadata({ ...proposing(), pendingActions: 1 })
      await flush()
      await vi.advanceTimersByTimeAsync(1500)

      fake.mergeChanges.mockImplementationOnce(async () => {
        fake.server().metadata(proposing())
        return { outcome: 'failed' }
      })
      await session.keepChanges()
      await vi.advanceTimersByTimeAsync(1500)
      expect(ready(session).keep).toMatchObject({ actions: 0 })
      expect(ready(session).actionError).toMatch(/could not be carried out/)
    })

    it('denies the actions alone, and keeps what is left', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      await session.denyActions([4, 5])
      expect(fake.rejectAction.mock.calls).toEqual([[4], [5]])
      expect(fake.rejectAction).toHaveBeenCalledBefore(fake.mergeChanges)
      expect(fake.revertChanges).not.toHaveBeenCalled()
    })

    it('denies some of the actions, the latest first, and keeps nothing', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      await session.rejectActions([4, 7, 5])
      expect(fake.rejectAction.mock.calls).toEqual([[7], [5], [4]])
      expect(fake.mergeChanges).not.toHaveBeenCalled()
    })

    it('discards all of them', async () => {
      const { fake, session } = await workingOn([changes(1, binding)])
      await session.discardChanges()
      expect(fake.revertChanges).toHaveBeenCalledExactlyOnceWith(0, 0)
    })
  })

  describe('how its changes are kept', () => {
    it('shows the mode asked for at once, and the chat’s once it answers', async () => {
      const { fake, session } = await workingOn([])
      let answer: (() => void) | undefined
      fake.setChatMode.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve() }))
      expect(ready(session).mode).toBe('review')
      const asked = session.setMode('auto')
      expect(ready(session).mode).toBe('auto')
      fake.server().metadata({ ...proposing(), mode: 'auto' })
      answer?.()
      await asked
      expect(ready(session).mode).toBe('auto')
    })

    it('stays as asked once the chat answers, though its metadata has yet to say so', async () => {
      const { session } = await workingOn([])
      await session.setMode('auto')
      expect(ready(session).mode).toBe('auto')
    })

    it('shows the last of several asked for, whichever is answered first', async () => {
      const { fake, session } = await workingOn([])
      const answers: (() => void)[] = []
      fake.setChatMode.mockImplementation(() => new Promise((resolve) => { answers.push(() => resolve()) }))
      const asked = [session.setMode('auto'), session.setMode('review'), session.setMode('auto')]
      answers[0]()
      await asked[0]
      answers[1]()
      await asked[1]
      expect(ready(session).mode).toBe('auto')
      answers[2]()
      await asked[2]
      expect(ready(session).mode).toBe('auto')
    })

    it('asks nothing, and shows nothing, of a chat that has yet to load', async () => {
      const fake = fakeOverseer(deferred<AiChatMetadata[]>().promise)
      fake.getChatHistory.mockReturnValueOnce(deferred<AiChatHistoryPage>().promise)
      const session = new ChatSession(() => fake.overseer, 0)
      session.start()
      await session.setMode('auto')
      expect(session.getSnapshot()).toEqual({ status: 'loading' })
      expect(fake.setChatMode).not.toHaveBeenCalled()
      session.stop()
    })

    it('puts it back, with why, where the workspace refuses it', async () => {
      const { fake, session } = await workingOn([])
      fake.setChatMode.mockRejectedValueOnce(new Error('every change must be reviewed'))
      await session.setMode('auto')
      expect(ready(session).mode).toBe('review')
      expect(ready(session).actionError).toMatch(/reviewed/)
    })
  })

  describe('its code', () => {
    const edit: [string, FileChange][] = [['a.js', { set: 'b' }]]

    it('reads back to where the changes were last kept, and has them with the rows since', async () => {
      const codeBase = { pins: [{ gadgetId: 1, baseCommit: 'c', mergedCommit: 'c' }], generation: 2, revision: 2, epoch: 3 }
      const fake = fakeOverseer(Promise.resolve([coded(codeBase)]))
      const pages = [
        page(changes(6, { change: { 1: [['a.js', { set: 'a' }]] }, watermark: { changesGeneration: 2, throughRevision: 1 } })),
        { messages: [userMessage(3, 'go'), userMessage(4, 'on')], nextBeforeSequence: 3 },
      ]
      fake.getChatHistory.mockImplementation(async (_chatId, before) => (before === undefined ? { ...pages[0], nextBeforeSequence: 6 } : pages[1]))
      const session = await started(fake)
      // A row the stream took before anything showed the code.
      fake.server().changeApplied(0, 2, 2, agentAuthor, { 1: [['a.js', { set: 'row' }]] })
      const code = codeOf(session)

      await vi.waitFor(() => expect(code.getSnapshot().status).toBe('ready'))
      expect(fake.getChatHistory).toHaveBeenCalledWith(0, 6, expect.any(Number))
      const snapshot = code.getSnapshot()
      expect(snapshot.status === 'ready' && snapshot.gadgets.get(1)).toMatchObject({ base: 'c', files: new Map([['a.js', { set: 'row' }]]) })
    })

    it('reads back however far the changes were last kept, as many messages a page as it may', async () => {
      const codeBase = { pins: [{ gadgetId: 1, baseCommit: 'c', mergedCommit: 'c' }], generation: 1, revision: 0, epoch: 1 }
      const fake = fakeOverseer(Promise.resolve([coded(codeBase)]))
      // Thirty pages back, each one message, the first of them the change.
      fake.getChatHistory.mockImplementation(async (_chatId, before = 31) => (before === 2
        ? page(changes(1, { change: { 1: [['a.js', { set: 'a' }]] } }))
        : { messages: [userMessage(before - 1, 'go')], nextBeforeSequence: before - 1 }))
      const session = await started(fake)
      const code = codeOf(session)

      await vi.waitFor(() => expect(code.getSnapshot().status).toBe('ready'))
      expect(fake.getChatHistory).toHaveBeenCalledWith(0, 2, 200)
      const snapshot = code.getSnapshot()
      expect(snapshot.status === 'ready' && snapshot.gadgets.get(1)).toMatchObject({ files: new Map([['a.js', { set: 'a' }]]) })
    })

    it('reads back again a while after a page could not be had', async () => {
      const codeBase = { pins: [{ gadgetId: 1, baseCommit: 'c', mergedCommit: 'c' }], generation: 1, revision: 0, epoch: 1 }
      const fake = fakeOverseer(Promise.resolve([coded(codeBase)]))
      let failed = false
      fake.getChatHistory.mockImplementation(async (_chatId, before) => {
        if (before === undefined) return { messages: [userMessage(5, 'go')], nextBeforeSequence: 5 }
        if (!failed) {
          failed = true
          throw new Error('Peer closed WebSocket')
        }
        return page(changes(1, { change: { 1: [['a.js', { set: 'a' }]] } }))
      })
      const session = await started(fake)
      const code = codeOf(session)

      await vi.waitFor(() => expect(code.getSnapshot().status).toBe('ready'), { timeout: 4000 })
      expect(fake.getChatHistory).toHaveBeenCalledTimes(3)
    })

    it('sends edits through the workspace', async () => {
      const fake = fakeOverseer(Promise.resolve([coded({ pins: [], generation: 1, revision: 0 })]))
      const session = await started(fake)
      const code = codeOf(session)
      await vi.waitFor(() => expect(code.getSnapshot().status).toBe('ready'))
      code.edit(1, edit, 'head')
      await vi.waitFor(() => expect(fake.submitCodeChange).toHaveBeenCalledOnce())
      expect(fake.submitCodeChange.mock.calls[0]).toMatchObject([0, { generation: 1, revision: 0, pins: [{ gadgetId: 1, baseCommit: 'head' }] }])
    })

    it('says the agent works, so nothing is edited', async () => {
      const fake = fakeOverseer(Promise.resolve([{ ...coded(undefined), activeAgent: agentAuthor }]))
      const session = await started(fake)
      const code = codeOf(session)
      await vi.waitFor(() => expect(code.getSnapshot()).toMatchObject({ status: 'ready', agentActive: true }))
      expect(code.edit(1, edit, 'head')).toBe(false)
    })
  })

  describe('send', () => {
    it('sends into the chat that is shown', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(2, 'Other', 1), chat(4, 'Chat', 1)]))
      const session = await started(fake, 4)

      expect(await session.send('hello', 'model-1')).toBe(true)

      expect(fake.sendChatMessage).toHaveBeenCalledExactlyOnceWith(4, 'hello', 'model-1', undefined)
      expect(fake.uploadBlob).not.toHaveBeenCalled()
      expect(ready(session).sendError).toBeUndefined()
    })

    it('uploads the files, and sends them with the message', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)
      const files = [
        new File([Uint8Array.of(1, 2, 3)], 'chart.png', { type: 'image/png' }),
        new File(['notes'], 'notes.txt', { type: 'text/plain' }),
        new File([Uint8Array.of(0)], '', { type: '' }),
      ]

      await session.send('see these', 'model-1', files)

      const uploaded = fake.uploadBlob.mock.calls.map(([content]) => content as { stream: ReadableStream<Uint8Array>; byteLength: number })
      expect(await Promise.all(uploaded.map(async ({ stream }) => [...new Uint8Array(await new Response(stream).arrayBuffer())]))).toEqual([[1, 2, 3], [...new TextEncoder().encode('notes')], [0]])
      expect(fake.sendChatMessage).toHaveBeenCalledExactlyOnceWith(0, 'see these', 'model-1', {
        attachments: [
          { oid: 'oid-3', mimeType: 'image/png', name: 'chart.png' },
          { oid: 'oid-5', mimeType: 'text/plain', name: 'notes.txt' },
          { oid: 'oid-1', mimeType: 'application/octet-stream', name: undefined },
        ],
      })
    })

    it('sends a file that was uploaded as the draft was written as it is, and uploads the rest', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)
      const uploaded = { oid: 'oid-before', mimeType: 'image/png', name: 'chart.png' }

      await session.send('see these', 'model-1', [uploaded, new File(['notes'], 'notes.txt', { type: 'text/plain' })])

      expect(fake.uploadBlob).toHaveBeenCalledOnce()
      expect(fake.sendChatMessage).toHaveBeenCalledExactlyOnceWith(0, 'see these', 'model-1', {
        attachments: [uploaded, { oid: 'oid-5', mimeType: 'text/plain', name: 'notes.txt' }],
      })
    })

    it('does not send the message when a file cannot be uploaded', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      fake.uploadBlob.mockRejectedValueOnce(new Error('Blob too large'))
      const session = await started(fake)

      // The draft is kept for a message that did not go.
      expect(await session.send('see this', 'model-1', [new File(['x'], 'x.txt')])).toBe(false)

      expect(fake.sendChatMessage).not.toHaveBeenCalled()
      expect(ready(session).sendError).toBe('Blob too large')
    })

    it('refuses files that are more than a message can carry, without uploading them', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)

      const huge = Object.defineProperty(new File(['x'], 'huge.bin'), 'size', { value: 100 * 1024 * 1024 + 1 })
      expect(await session.send('', 'model-1', [huge])).toBe(false)
      expect(ready(session).sendError).toBe('huge.bin is larger than 100 MB, the most a file can be.')

      await session.send('', 'model-1', Array.from({ length: 6 }, (_, index) => new File(['x'], `${index}.txt`)))
      expect(ready(session).sendError).toBe('A message can carry up to 5 files.')

      expect(fake.uploadBlob).not.toHaveBeenCalled()
      expect(fake.sendChatMessage).not.toHaveBeenCalled()
    })

    it('sends a skill with what it is given, and holds one back while the agent works', async () => {
      const request = { id: { gatekeeperId: 7, commandId: 'c1/brief/SKILL.md' }, args: 'for Tuesday', commandPosition: 0 }
      const idle = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      expect(await (await started(idle)).send(request, 'model-1')).toBe(true)
      expect(idle.sendChatMessage).toHaveBeenCalledExactlyOnceWith(0, request, 'model-1', undefined)

      const working = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]))
      const session = await started(working)
      expect(await session.send(request, 'model-1')).toBe(false)
      expect(working.sendChatMessage).not.toHaveBeenCalled()
      expect(ready(session).sendError).toBe('Skills can be used once the agent has finished.')
    })

    it('gives the chat the connections that go with a message, and holds them back while the agent works', async () => {
      const capsules = [{ position: 6, length: 3, gatekeeperId: 4, description: { url: 'https://docs.google.com/d/1', title: 'Q3', snippet: '', suggestedBindingName: 'Q3', tsType: 'Doc' } }]
      const idle = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      expect(await (await started(idle)).send('about [0]', 'model-1', [], capsules)).toBe(true)
      expect(idle.sendChatMessage).toHaveBeenCalledExactlyOnceWith(0, 'about [0]', 'model-1', { capsules })

      const working = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]))
      const session = await started(working)
      expect(await session.send('about [0]', 'model-1', [], capsules)).toBe(false)
      expect(ready(session).sendError).toBe('Connections can be added once the agent has finished.')
    })

    it('says what its sender was looking at, also in words that steer a working agent, and never with a skill', async () => {
      const focus = { gadgetId: 7, spot: { anchor: 'cell/B7', label: 'Q3 › cell B7', context: 'Net revenue: 1,204,331' } }
      const idle = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      expect(await (await started(idle)).send('why is this so low?', 'model-1', [], undefined, undefined, focus)).toBe(true)
      expect(idle.sendChatMessage).toHaveBeenCalledExactlyOnceWith(0, 'why is this so low?', 'model-1', { focus })

      const busy = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]))
      expect(await (await started(busy)).send('and this one?', 'model-1', [], undefined, undefined, { gadgetId: 7 })).toBe(true)
      expect(busy.sendChatMessage).toHaveBeenCalledExactlyOnceWith(0, 'and this one?', 'model-1', { focus: { gadgetId: 7 } })

      // The workspace refuses a skill that carries one.
      const request = { id: { gatekeeperId: 7, commandId: 'c1/brief/SKILL.md' }, args: 'for Tuesday', commandPosition: 0 }
      const skilled = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      expect(await (await started(skilled)).send(request, 'model-1', [], undefined, undefined, focus)).toBe(true)
      expect(skilled.sendChatMessage).toHaveBeenCalledExactlyOnceWith(0, request, 'model-1', undefined)
    })

    it('holds files back while the agent works, which only plain text can steer', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]))
      const session = await started(fake)

      expect(await session.send('and this', 'model-1', [new File(['x'], 'x.txt')])).toBe(false)

      expect(fake.uploadBlob).not.toHaveBeenCalled()
      expect(fake.sendChatMessage).not.toHaveBeenCalled()
      expect(ready(session).sendError).toBe('Files can be sent once the agent has finished.')
    })

    it('reports a failed send, and clears the report on the next send', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      fake.sendChatMessage.mockRejectedValueOnce(new Error('The agent is still running.'))
      const session = await started(fake)

      expect(await session.send('one', 'model-1')).toBe(false)
      expect(ready(session).sendError).toBe('The agent is still running.')

      expect(await session.send('two', 'model-1')).toBe(true)
      expect(ready(session).sendError).toBeUndefined()
    })

    it('puts the report of a failed send away when it is dismissed', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      fake.sendChatMessage.mockRejectedValueOnce(new Error('The agent is still running.'))
      const session = await started(fake)

      await session.send('one', 'model-1')
      session.dismissSendError()

      expect(ready(session).sendError).toBeUndefined()
    })

    it('does nothing before the conversation has loaded', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      fake.getChatHistory.mockReturnValueOnce(deferred<AiChatHistoryPage>().promise)
      const session = new ChatSession(() => fake.overseer, 0)
      session.start()

      expect(await session.send('too early', 'model-1')).toBe(false)

      expect(fake.sendChatMessage).not.toHaveBeenCalled()
    })
  })

  describe('stop', () => {
    it('releases the workspace and the subscription, and drops a load that finishes afterwards', async () => {
      const chats = deferred<AiChatMetadata[]>()
      const history = deferred<AiChatHistoryPage>()
      const fake = fakeOverseer(chats.promise)
      fake.getChatHistory.mockReturnValueOnce(history.promise)
      const session = new ChatSession(() => fake.overseer, 0)
      session.start()
      session.stop()
      await flush()
      expect(fake.dispose).toHaveBeenCalledOnce()
      expect(fake.leaseDispose).toHaveBeenCalledOnce()
      expect(fake.actionsLeaseDispose).toHaveBeenCalledOnce()

      history.resolve(page(userMessage(0, 'late')))
      chats.resolve([chat(0, 'Late chat', 1)])
      await flush()
      expect(session.getSnapshot()).toEqual({ status: 'loading' })
    })

    it('does not dispose twice, and is harmless before start', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = new ChatSession(() => fake.overseer, 0)
      session.stop()
      expect(fake.dispose).not.toHaveBeenCalled()

      session.start()
      session.stop()
      session.stop()
      await flush()
      expect(fake.dispose).toHaveBeenCalledOnce()
      expect(fake.leaseDispose).toHaveBeenCalledOnce()
      expect(fake.actionsLeaseDispose).toHaveBeenCalledOnce()
    })

    it('opens nothing for a session that was never started', () => {
      const open = vi.fn<() => ChatOverseer>()
      const session = new ChatSession(open, 0)
      expect(open).not.toHaveBeenCalled()
      expect(session.getSnapshot()).toEqual({ status: 'loading' })
    })
  })

  describe('restart (React runs an effect, its cleanup, then the effect again in development)', () => {
    it('ignores the first run when it finishes after the second has started', async () => {
      const first = deferred<AiChatMetadata[]>()
      const second = deferred<AiChatMetadata[]>()
      const one = fakeOverseer(first.promise, { 0: page(userMessage(0, 'from the first run')) })
      const two = fakeOverseer(second.promise, { 0: page(userMessage(0, 'from the second run')) })
      const overseers = [one.overseer, two.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0)

      session.start()
      session.stop()
      session.start()
      second.resolve([chat(0, 'Second', 1)])
      await settled(session)
      first.resolve([chat(0, 'First', 2)])
      await flush()

      expect(one.dispose).toHaveBeenCalledOnce()
      expect(two.dispose).not.toHaveBeenCalled()
      expect(ready(session)).toMatchObject({ title: 'Second', items: [{ text: 'from the second run' }] })
    })

    it('does not let the first run’s subscriber feed the second run', async () => {
      const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const two = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const overseers = [one.overseer, two.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0)

      session.start()
      session.stop()
      session.start()
      await settled(session)

      one.server().message(userMessage(0, 'from the stale subscription'))

      expect(ready(session).items).toEqual([])
    })
  })

  describe('reconnect', () => {
    it('keeps what is shown until the conversation has been read again, then shows that', async () => {
      const history = deferred<AiChatHistoryPage>()
      const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hi'), agentMessage(1, 'hello')) })
      const two = fakeOverseer(Promise.resolve([chat(0, 'Renamed', 2)]))
      two.getChatHistory.mockReturnValueOnce(history.promise)
      const overseers = [one.overseer, two.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0)
      session.start()
      await settled(session)
      const shown = session.getSnapshot()

      session.reconnect()
      await flush()
      expect(one.dispose).toHaveBeenCalledOnce()
      expect(one.leaseDispose).toHaveBeenCalledOnce()
      expect(session.getSnapshot()).toBe(shown)
      // Live updates from the new connection wait for its history.
      two.server().message(agentMessage(3, 'live'))
      expect(session.getSnapshot()).toBe(shown)

      history.resolve(page(userMessage(0, 'hi'), agentMessage(1, 'hello'), userMessage(2, 'while away')))
      await vi.waitFor(() => expect(ready(session).items.map((item) => item.kind === 'user' || item.kind === 'assistant' ? item.text : item.kind)).toEqual(['hi', 'hello', 'while away', 'live']))
      await flush()
      expect(ready(session).title).toBe('Renamed')
    })

    it('keeps the earlier pages that had been fetched, so a reader further up keeps their place', async () => {
      const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      one.getChatHistory
        .mockResolvedValueOnce({ messages: [userMessage(2, 'two'), agentMessage(3, 'three')], nextBeforeSequence: 2 })
        .mockResolvedValueOnce({ messages: [userMessage(0, 'zero'), agentMessage(1, 'one')] })
      const two = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      two.getChatHistory.mockResolvedValueOnce({ messages: [agentMessage(3, 'three'), userMessage(4, 'four')], nextBeforeSequence: 3 })
      const overseers = [one.overseer, two.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0)
      session.start()
      await settled(session)
      await session.loadEarlier()
      expect(ready(session).hasEarlier).toBe(false)

      session.reconnect()
      await vi.waitFor(() => expect(ready(session).items).toHaveLength(5))
      expect(ready(session).hasEarlier).toBe(false)
    })

    // The chat's messages `from` to `to` (exclusive), as a page whose earlier ones start at `from`.
    const span = (from: number, to: number): AiChatHistoryPage => ({
      messages: Array.from({ length: to - from }, (_, index) => userMessage(from + index, `${from + index}`)),
      nextBeforeSequence: from > 0 ? from : undefined,
    })
    const texts = (session: ChatSession) => ready(session).items.map((item) => (item.kind === 'user' ? Number(item.text) : item.kind))

    it('reads the messages between what was shown and the latest page before keeping the earlier ones', async () => {
      const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      one.getChatHistory.mockResolvedValueOnce(span(50, 100))
      const two = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      two.getChatHistory.mockImplementation(async (_chatId, before) => (before === undefined ? span(150, 200) : before === 150 ? span(100, 150) : span(0, 50)))
      const overseers = [one.overseer, two.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0)
      session.start()
      await settled(session)

      session.reconnect()
      await vi.waitFor(() => expect(texts(session)).toEqual(Array.from({ length: 150 }, (_, index) => 50 + index)))
      expect(two.getChatHistory).toHaveBeenLastCalledWith(0, 150, 200)
      expect(ready(session).hasEarlier).toBe(true)

      await session.loadEarlier()
      expect(two.getChatHistory).toHaveBeenLastCalledWith(0, 50, 50)
      expect(texts(session)).toEqual(Array.from({ length: 200 }, (_, index) => index))
      expect(ready(session).hasEarlier).toBe(false)
    })

    it('lets what was shown go when the messages between it and the latest page cannot be read', async () => {
      const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      one.getChatHistory.mockResolvedValueOnce(span(50, 100))
      const two = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      two.getChatHistory.mockResolvedValueOnce(span(150, 200)).mockRejectedValueOnce(new Error('temporarily unavailable'))
      const overseers = [one.overseer, two.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0)
      session.start()
      await settled(session)

      session.reconnect()
      await vi.waitFor(() => expect(texts(session)).toEqual(Array.from({ length: 50 }, (_, index) => 150 + index)))
      expect(ready(session).hasEarlier).toBe(true)

      two.getChatHistory.mockResolvedValueOnce(span(100, 150))
      await session.loadEarlier()
      expect(two.getChatHistory).toHaveBeenLastCalledWith(0, 150, 50)
      expect(texts(session)).toEqual(Array.from({ length: 100 }, (_, index) => 100 + index))
    })

    it('says a message cannot be sent while it is under way', async () => {
      const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const two = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      two.getChatHistory.mockReturnValueOnce(deferred<AiChatHistoryPage>().promise)
      const overseers = [one.overseer, two.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0)
      session.start()
      await settled(session)

      session.reconnect()
      expect(await session.send('hello', 'model-1')).toBe(false)
      expect(ready(session).sendError).toBe('The conversation is reconnecting. Try again in a moment.')
      expect(two.sendChatMessage).not.toHaveBeenCalled()
    })

    it('does nothing for a session that is not started', () => {
      const open = vi.fn<() => ChatOverseer>()
      new ChatSession(open, 0).reconnect()
      expect(open).not.toHaveBeenCalled()
    })
  })

  describe('when the workspace breaks', () => {
    it('connects again, keeping what is shown until the new history is in, and is live again', async () => {
      const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hi')) })
      const two = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const history = deferred<AiChatHistoryPage>()
      two.getChatHistory.mockReturnValueOnce(history.promise)
      const overseers = [one.overseer, two.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0)
      session.start()
      await settled(session)
      const shown = session.getSnapshot()

      one.breaks()
      expect(two.subscribeToChat).toHaveBeenCalledOnce()
      expect(session.getSnapshot()).toBe(shown)
      // What the old subscription says no longer counts.
      one.server().message(agentMessage(1, 'stale'))
      expect(session.getSnapshot()).toBe(shown)

      history.resolve(page(userMessage(0, 'hi'), agentMessage(1, 'hello')))
      await vi.waitFor(() => expect(ready(session).items).toHaveLength(2))
      two.server().message(userMessage(2, 'live again'))
      expect(ready(session).items).toHaveLength(3)
    })

    it('keeps trying, with growing waits, while the workspace cannot be reached', async () => {
      vi.useFakeTimers()
      try {
        const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hi')) })
        const unreachable = fakeOverseer(new Promise<AiChatMetadata[]>(() => {}))
        unreachable.getChatHistory.mockRejectedValue(new Error('Durable Object reset'))
        const open = vi.fn<() => ChatOverseer>().mockReturnValueOnce(one.overseer).mockReturnValue(unreachable.overseer)
        const session = new ChatSession(open, 0)
        session.start()
        await vi.waitFor(() => expect(session.getSnapshot().status).toBe('ready'))
        const shown = session.getSnapshot()

        one.breaks()
        await vi.advanceTimersByTimeAsync(0)
        expect(open).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(999)
        expect(open).toHaveBeenCalledTimes(2)
        await vi.advanceTimersByTimeAsync(1)
        expect(open).toHaveBeenCalledTimes(3)
        await vi.advanceTimersByTimeAsync(2000)
        expect(open).toHaveBeenCalledTimes(4)
        expect(session.getSnapshot()).toBe(shown)

        // A new connection to the backend tries at once.
        session.reconnect()
        expect(open).toHaveBeenCalledTimes(5)
        session.stop()
        await vi.advanceTimersByTimeAsync(20_000)
        expect(open).toHaveBeenCalledTimes(5)
      } finally {
        vi.useRealTimers()
      }
    })

    it('says why, for a conversation that was never shown', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      fake.getChatHistory.mockReturnValueOnce(deferred<AiChatHistoryPage>().promise)
      const open = vi.fn<() => ChatOverseer>(() => fake.overseer)
      const session = new ChatSession(open, 0)
      session.start()

      fake.breaks(new Error('You don’t have access to this workspace.'))

      expect(session.getSnapshot()).toEqual({ status: 'failed', message: 'You don’t have access to this workspace.' })
      expect(open).toHaveBeenCalledOnce()
    })
  })

  describe('while the app’s connection is down', () => {

    it('sends nothing and asks nothing, saying so through the connection, and keeps no error of its own', async () => {
      const connection = down()
      connection.down = false
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'file it'), actionMessage(1, log())) })
      const session = await started(fake, 0, { connection })
      connection.down = true

      expect(await session.send('hello', 'model-1')).toBe(false)
      await session.approveAction(7)
      await session.retry('model-1')
      expect(connection.blocked).toHaveBeenCalledTimes(3)
      expect(fake.sendChatMessage).not.toHaveBeenCalled()
      expect(fake.approveAction).not.toHaveBeenCalled()
      expect(fake.retryAgent).not.toHaveBeenCalled()
      expect(ready(session)).toMatchObject({ sendError: undefined, actionError: undefined })
    })

    it('keeps what is shown when the workspace is lost with it, and waits for the connection to be back', async () => {
      vi.useFakeTimers()
      try {
        const connection = down()
        connection.down = false
        const one = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hi')) })
        const two = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hi'), agentMessage(1, 'hello')) })
        const open = vi.fn<() => ChatOverseer>().mockReturnValueOnce(one.overseer).mockReturnValue(two.overseer)
        const session = new ChatSession(open, 0, { connection })
        session.start()
        await vi.waitFor(() => expect(session.getSnapshot().status).toBe('ready'))
        const shown = session.getSnapshot()

        connection.down = true
        one.breaks()
        await vi.advanceTimersByTimeAsync(20_000)
        // Not tried again over the lost connection: the new one will say when.
        expect(open).toHaveBeenCalledOnce()
        expect(session.getSnapshot()).toBe(shown)

        connection.down = false
        session.reconnect()
        await vi.waitFor(() => expect(ready(session).items).toHaveLength(2))
      } finally {
        vi.useRealTimers()
      }
    })

    it('stays loading, rather than failing, for a chat opened meanwhile, and loads once the connection is back', async () => {
      const connection = down()
      const lost = fakeOverseer(new Promise<AiChatMetadata[]>(() => {}))
      lost.getChatHistory.mockRejectedValue(new Error('Attempted to use RPC stub after it has been disposed.'))
      const back = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hi')) })
      const overseers = [lost.overseer, back.overseer]
      const session = new ChatSession(() => overseers.shift()!, 0, { connection })
      session.start()
      await flush()
      expect(session.getSnapshot()).toEqual({ status: 'loading' })

      connection.down = false
      session.reconnect()
      await vi.waitFor(() => expect(ready(session).items).toHaveLength(1))
    })
  })

  describe('deleted', () => {
    it('says so once the workspace says the chat was deleted, and nothing after', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(0, 'hi')) })
      const session = await started(fake)

      // Another of the workspace's chats going changes nothing here.
      fake.server().deleted(1)
      expect(session.getSnapshot().status).toBe('ready')

      fake.server().deleted(0)
      expect(session.getSnapshot()).toEqual({ status: 'deleted' })
      fake.server().message(agentMessage(1, 'too late'))
      fake.server().metadata(chat(0, 'Renamed', 2))
      expect(session.getSnapshot()).toEqual({ status: 'deleted' })
    })

    it('is not connected to again once it is gone', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]))
      const session = await started(fake)
      fake.server().deleted(0)

      fake.breaks()
      session.reconnect()
      await flush()

      expect(fake.subscribeToChat).toHaveBeenCalledOnce()
      expect(session.getSnapshot()).toEqual({ status: 'deleted' })
    })

    it('says whether its notifications wait for the viewer to take part, from its metadata', async () => {
      const fake = fakeOverseer(Promise.resolve([{ ...chat(0, 'Chat', 1), notificationsRequireParticipation: true }]))
      const session = await started(fake)

      expect(ready(session).notificationsRequireParticipation).toBe(true)
    })
  })

  describe('files in the conversation', () => {
    const MB = 1024 * 1024
    const sent = (sequence: number, ...sizes: number[]): AiChatMessage => ({
      ...userMessage(sequence, 'files'),
      attachments: sizes.map((size, index) => ({ id: `a${sequence}-${index}`, oid: `o${sequence}-${index}`, mimeType: 'application/pdf', name: `${index}.pdf`, size })),
    } as AiChatMessage)
    // The workspace, giving each blob as large as its message says.
    const sizedBlobs = (fake: ReturnType<typeof fakeOverseer>, ...messages: AiChatMessage[]) => {
      const sizes = new Map(messages.flatMap((m) => (m.type === 'message' ? m.attachments ?? [] : []).map(({ oid, size }) => [oid!, size])))
      fake.readBlob.mockImplementation(async (oid) => new Blob([new Uint8Array(sizes.get(oid) ?? 0)]).stream())
    }

    it('reads a file once for its tile, and not one too large to draw a glimpse of', async () => {
      const history = sent(0, 3, 16 * MB + 1)
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(history) })
      sizedBlobs(fake, history)
      const session = await started(fake)

      expect(await session.attachmentContent('a0-0')).toHaveLength(3)
      expect(await session.attachmentContent('a0-0')).toHaveLength(3)
      await expect(session.attachmentContent('a0-1')).rejects.toThrow('too large')

      expect(fake.readBlob.mock.calls.map(([oid]) => oid)).toEqual(['o0-0'])
    })

    it('keeps no more of the files read for tiles than its budget, letting go of the oldest', async () => {
      const history = sent(0, 15 * MB, 15 * MB, 15 * MB, 15 * MB, 15 * MB)
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(history) })
      sizedBlobs(fake, history)
      const session = await started(fake)

      for (let index = 0; index < 5; index++) await session.attachmentContent(`a0-${index}`)
      // Four of them are within it; the first had to go, and is read again.
      await session.attachmentContent('a0-4')
      await session.attachmentContent('a0-0')

      expect(fake.readBlob.mock.calls.map(([oid]) => oid)).toEqual(['o0-0', 'o0-1', 'o0-2', 'o0-3', 'o0-4', 'o0-0'])
    })

    it('reads a reply’s files only as it pinned them', async () => {
      const reply: AiChatMessage = { ...agentMessage(0, 'See ![it](worktree://out/a.png)'), embeds: { 'worktree://out/a.png': 'blob-a', 'worktree://out/gone.png': null } } as AiChatMessage
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(reply, agentMessage(1, 'no files')) })
      fake.readBlob.mockImplementation(async () => new Blob([Uint8Array.of(0x89, 0x50, 0x4e, 0x47)]).stream())
      const session = await started(fake)

      expect(session.messageFiles(1)).toBeUndefined()
      const files = session.messageFiles(0)!
      // The same for the same message, so that what it drew keeps what it read.
      expect(session.messageFiles(0)).toBe(files)
      expect(files.has('worktree://out/a.png')).toBe(true)
      expect(files.has('worktree://out/gone.png')).toBe(false)
      expect(files.has('worktree://out/other.csv')).toBe(false)
      expect(files.has('toString')).toBe(false)

      const signal = new AbortController().signal
      // What it is shown as is what its bytes say.
      expect(await files.loadImage('worktree://out/a.png', signal)).toEqual({ content: Uint8Array.of(0x89, 0x50, 0x4e, 0x47), type: 'image/png' })
      await expect(files.loadImage('worktree://out/gone.png', signal)).rejects.toThrow('isn’t available')
      await expect(files.loadImage('worktree://out/other.png', signal)).rejects.toThrow('isn’t available')
      expect(fake.readBlob.mock.calls.map(([oid]) => oid)).toEqual(['blob-a'])
    })
  })

  describe('a compaction’s summary', () => {
    it('is read once, with the one message at the cut, as the page compaction bounds there carries it', async () => {
      const fake = fakeOverseer(Promise.resolve([{ ...chat(0, 'Chat', 1), compactedTo: 6 }]), { 0: page(userMessage(6, 'recent')) })
      const session = await started(fake)
      fake.getChatHistory.mockResolvedValueOnce(compactedAt(6, '## Goal\n\nShip the dashboard.'))

      expect(await session.compactionSummary(6)).toBe('## Goal\n\nShip the dashboard.')
      // Before the message after the cut, and with no limit, which is what has the workspace say the summary.
      expect(fake.getChatHistory).toHaveBeenLastCalledWith(0, 7)
      expect(await session.compactionSummary(6)).toBe('## Goal\n\nShip the dashboard.')
      expect(fake.getChatHistory).toHaveBeenCalledTimes(2)
    })

    it('says why it could not be read, and is read again when asked again', async () => {
      const fake = fakeOverseer(Promise.resolve([{ ...chat(0, 'Chat', 1), compactedTo: 6 }]), { 0: page(userMessage(6, 'recent')) })
      const session = await started(fake)

      fake.getChatHistory.mockRejectedValueOnce(new Error('temporarily unavailable'))
      await expect(session.compactionSummary(6)).rejects.toThrow('temporarily unavailable')
      // The page of another compaction, as when that one is no longer the chat's.
      fake.getChatHistory.mockResolvedValueOnce(compactedAt(2, 'An older summary.'))
      await expect(session.compactionSummary(6)).rejects.toThrow('no longer kept')
      fake.getChatHistory.mockResolvedValueOnce(compactedAt(6, 'The summary.'))
      expect(await session.compactionSummary(6)).toBe('The summary.')
    })

    it('is not asked for over a connection that is down', async () => {
      const connection = down()
      connection.down = false
      const fake = fakeOverseer(Promise.resolve([{ ...chat(0, 'Chat', 1), compactedTo: 6 }]), { 0: page(userMessage(6, 'recent')) })
      const session = await started(fake, 0, { connection })
      connection.down = true

      await expect(session.compactionSummary(6)).rejects.toThrow('can’t be reached')
      expect(fake.getChatHistory).toHaveBeenCalledOnce()
    })
  })

  describe('lazy quick-model activity titles', () => {
    afterEach(() => {
      vi.useRealTimers()
    })

    const workMessage = (sequence: number): AiChatMessage => ({
      chatId: 0,
      sequence,
      timestamp: new Date(0),
      author: agentAuthor,
      type: 'message',
      message: '',
      toolCalls: [
        { toolCallId: `c${sequence}a`, toolName: 'readFile', input: { filename: 'src/a.ts' } },
        { toolCallId: `c${sequence}b`, toolName: 'readFile', input: { filename: 'src/b.ts' } },
      ],
    })

    it('hydrates activityTitles from history pages without calling nameChatActivity', async () => {
      vi.useFakeTimers()
      const historyPage: AiChatHistoryPage = {
        messages: [userMessage(0, 'Check'), workMessage(1), agentMessage(2, 'Done.')],
        activityTitles: { 'p:1:1': 'Inspected source modules' },
      }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: historyPage })
      const session = await started(fake)
      const snap = session.getSnapshot()
      expect(snap.status).toBe('ready')
      if (snap.status !== 'ready') return
      const reply = snap.items.find((item) => item.kind === 'assistant')
      expect(reply?.traceTitle).toBe('Inspected source modules')
      session.markActivityVisible({ kind: 'phase', firstSequence: 1, lastSequence: 1 })
      await vi.advanceTimersByTimeAsync(100)
      expect(fake.nameChatActivity).not.toHaveBeenCalled()
    })

    it('defers open rollups while active, batches once idle, and updates the reply', async () => {
      vi.useFakeTimers()
      const fake = fakeOverseer(
        Promise.resolve([chat(0, 'Chat', 2, agentAuthor)]),
        { 0: page(userMessage(0, 'Check'), workMessage(1), agentMessage(2, 'Done.')) },
      )
      fake.nameChatActivity.mockResolvedValue({ 'r:1:2': 'Checked webhook handlers' })
      const session = await started(fake)

      // An open rollup spanning up to the latest sequence waits until the turn goes idle.
      session.markActivityVisible({ kind: 'rollup', firstSequence: 1, lastSequence: 2 })
      await vi.advanceTimersByTimeAsync(100)
      expect(fake.nameChatActivity).not.toHaveBeenCalled()

      // Turn finishes -> idle metadata flushes the pending rollup span.
      fake.server().metadata(chat(0, 'Chat', 2))
      await vi.advanceTimersByTimeAsync(100)
      expect(fake.nameChatActivity).toHaveBeenCalledTimes(1)
      expect(fake.nameChatActivity).toHaveBeenCalledWith(0, [{ kind: 'rollup', firstSequence: 1, lastSequence: 2 }])
    })

    it('drains queued visible spans beyond the 16-span batch cap once idle', async () => {
      vi.useFakeTimers()
      const messages: AiChatMessage[] = []
      for (let i = 0; i < 18; i++) {
        messages.push(userMessage(i * 3, `Ask ${i}`), workMessage(i * 3 + 1), agentMessage(i * 3 + 2, `Reply ${i}`))
      }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]), { 0: page(...messages) })
      fake.nameChatActivity.mockImplementation(async (_chatId, spans) => {
        const out: Record<string, string> = {}
        for (const s of spans) out[`p:${s.firstSequence}:${s.lastSequence}`] = `Named ${s.firstSequence}`
        return out
      })
      const session = await started(fake)
      for (let i = 0; i < 18; i++) {
        session.markActivityVisible({ kind: 'phase', firstSequence: i * 3 + 1, lastSequence: i * 3 + 1 })
      }
      fake.server().metadata(chat(0, 'Chat', 2))
      await vi.advanceTimersByTimeAsync(120)
      expect(fake.nameChatActivity).toHaveBeenCalledTimes(2)
      expect(fake.nameChatActivity.mock.calls[0][1]).toHaveLength(16)
      expect(fake.nameChatActivity.mock.calls[1][1]).toHaveLength(2)
    })

    it('keeps titles for retained earlier history across reconnect refresh', async () => {
      const initialTail: AiChatHistoryPage = {
        messages: [userMessage(10, 'Later'), workMessage(11), agentMessage(12, 'Later done.')],
        nextBeforeSequence: 10,
        activityTitles: { 'p:11:11': 'Later work' },
      }
      const earlierPage: AiChatHistoryPage = {
        messages: [userMessage(0, 'Earlier'), workMessage(1), agentMessage(2, 'Earlier done.')],
        activityTitles: { 'p:1:1': 'Earlier work' },
      }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: initialTail })
      fake.getChatHistory
        .mockResolvedValueOnce(initialTail)
        .mockResolvedValueOnce(earlierPage)
        .mockResolvedValueOnce(initialTail)
      const session = await started(fake)
      await session.loadEarlier()

      const beforeSnap = session.getSnapshot()
      expect(beforeSnap.status).toBe('ready')
      if (beforeSnap.status !== 'ready') return
      expect(beforeSnap.items.filter((i) => i.kind === 'assistant').map((i) => i.traceTitle)).toEqual(['Earlier work', 'Later work'])

      // Reconnect refreshes only the tail while keeping earlier cached messages and their titles.
      session.reconnect()
      await vi.waitFor(() => {
        expect(fake.getChatHistory).toHaveBeenCalledTimes(3)
        const afterSnap = session.getSnapshot()
        expect(afterSnap.status).toBe('ready')
        if (afterSnap.status !== 'ready') return
        expect(afterSnap.items.filter((i) => i.kind === 'assistant').map((i) => i.traceTitle)).toEqual(['Earlier work', 'Later work'])
      })
    })

    it('publishes loaded history immediately even when metadata and pending actions are still pending', async () => {
      const neverChats = new Promise<AiChatMetadata[]>(() => {})
      const historyPage: AiChatHistoryPage = {
        messages: [userMessage(0, 'Check build'), workMessage(1), agentMessage(2, 'Build is green.')],
        activityTitles: { 'p:1:1': 'Checked build files' },
      }
      const fake = fakeOverseer(neverChats, { 0: historyPage })
      fake.listActions.mockReturnValue(new Promise(() => {}))
      const session = await started(fake)
      const snap = session.getSnapshot()
      expect(snap.status).toBe('ready')
      if (snap.status !== 'ready') return
      const reply = snap.items.find((item) => item.kind === 'assistant')
      expect(reply?.text).toBe('Build is green.')
      expect(reply?.traceTitle).toBe('Checked build files')
    })

    it('does not loop on a rejecting 16-span batch and still drains remaining queued spans', async () => {
      vi.useFakeTimers()
      const messages: AiChatMessage[] = []
      for (let i = 0; i < 18; i++) {
        messages.push(userMessage(i * 3, `Ask ${i}`), workMessage(i * 3 + 1), agentMessage(i * 3 + 2, `Reply ${i}`))
      }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1, agentAuthor)]), { 0: page(...messages) })
      fake.nameChatActivity
        .mockRejectedValueOnce(new Error('backend does not support nameChatActivity'))
        .mockImplementationOnce(async (_chatId, spans) => {
          const out: Record<string, string> = {}
          for (const s of spans) out[`p:${s.firstSequence}:${s.lastSequence}`] = `Named ${s.firstSequence}`
          return out
        })
      const session = await started(fake)
      for (let i = 0; i < 18; i++) {
        session.markActivityVisible({ kind: 'phase', firstSequence: i * 3 + 1, lastSequence: i * 3 + 1 })
      }
      fake.server().metadata(chat(0, 'Chat', 2))
      await vi.advanceTimersByTimeAsync(250)
      expect(fake.nameChatActivity).toHaveBeenCalledTimes(2)
      expect(fake.nameChatActivity.mock.calls[0][1]).toHaveLength(16)
      expect(fake.nameChatActivity.mock.calls[1][1]).toHaveLength(2)
    })

    it('keeps viewer-only titles on a single-page chat across reconnect without re-requesting', async () => {
      vi.useFakeTimers()
      const historyPage: AiChatHistoryPage = {
        messages: [userMessage(0, 'Check build'), workMessage(1), agentMessage(2, 'Build is green.')],
      }
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: historyPage })
      fake.nameChatActivity.mockResolvedValue({ 'p:1:1': 'Viewer-only title' })
      const session = await started(fake)
      session.markActivityVisible({ kind: 'phase', firstSequence: 1, lastSequence: 1 })
      await vi.advanceTimersByTimeAsync(100)
      expect(fake.nameChatActivity).toHaveBeenCalledTimes(1)

      // Single-page reconnect returns the same messages without persisted activityTitles.
      session.reconnect()
      await vi.advanceTimersByTimeAsync(100)
      const afterSnap = session.getSnapshot()
      expect(afterSnap.status).toBe('ready')
      if (afterSnap.status !== 'ready') return
      const reply = afterSnap.items.find((item) => item.kind === 'assistant')
      expect(reply?.traceTitle).toBe('Viewer-only title')
      // Re-marking the already-titled span visible does not re-request naming.
      session.markActivityVisible({ kind: 'phase', firstSequence: 1, lastSequence: 1 })
      await vi.advanceTimersByTimeAsync(100)
      expect(fake.nameChatActivity).toHaveBeenCalledTimes(1)
    })

    it('names closed earlier phases and active live work mid-turn while agent is running', async () => {
      vi.useFakeTimers()
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Building 2048', 3, agentAuthor)]), {
        0: page(userMessage(0, 'Build 2048'), workMessage(1), agentMessage(2, 'Scaffolded phase 1.'), workMessage(3)),
      })
      fake.nameChatActivity.mockImplementation(async (_chatId, spans) => {
        const out: Record<string, string> = {}
        for (const s of spans) {
          if (s.kind === 'phase') out['p:1:1'] = 'Scaffolded 2048 board'
          if (s.kind === 'live') out['l:3:3'] = 'Building 2048 tile logic'
        }
        return out
      })
      const session = await started(fake)
      // Mark already-closed phase 1 visible while turn is still active.
      session.markActivityVisible({ kind: 'phase', firstSequence: 1, lastSequence: 1 })
      await vi.advanceTimersByTimeAsync(450)

      const snap = session.getSnapshot()
      expect(snap.status).toBe('ready')
      if (snap.status !== 'ready') return
      expect(snap.activity).toBe('Building 2048 tile logic')
      expect(snap.items.find((item) => item.kind === 'assistant')?.traceTitle).toBe('Scaffolded 2048 board')

      // When the turn settles, the ephemeral live title clears cleanly.
      fake.server().metadata(chat(0, 'Building 2048', 3))
      await vi.advanceTimersByTimeAsync(100)
      const idleSnap = session.getSnapshot()
      expect(idleSnap.status).toBe('ready')
      if (idleSnap.status !== 'ready') return
      expect(idleSnap.activity).toBeUndefined()
    })
  })

  describe('an action’s rendered approval card', () => {
    it('reuses the open overseer, caches settled results, trims blank HTML to null, and retries after a failure', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(1, 'hi')) })
      const session = await started(fake)

      fake.renderActionCard.mockRejectedValueOnce(new Error('temporary disconnect'))
      await expect(session.renderActionCard(42)).rejects.toThrow('temporary disconnect')

      fake.renderActionCard.mockResolvedValueOnce('  <div>Card</div>  ')
      expect(await session.renderActionCard(42)).toBe('<div>Card</div>')
      expect(await session.renderActionCard(42)).toBe('<div>Card</div>')
      expect(fake.renderActionCard).toHaveBeenCalledTimes(2)

      fake.renderActionCard.mockResolvedValueOnce('   ')
      expect(await session.renderActionCard(43)).toBeNull()
    })

    it('refuses when the connection is down without caching the failure', async () => {
      const connection = down()
      connection.down = false
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(1, 'hi')) })
      const session = await started(fake, 0, { connection })
      connection.down = true

      await expect(session.renderActionCard(7)).rejects.toThrow('can’t be reached')
      expect(fake.renderActionCard).not.toHaveBeenCalled()

      connection.down = false
      fake.renderActionCard.mockResolvedValueOnce('<div>Ready</div>')
      expect(await session.renderActionCard(7)).toBe('<div>Ready</div>')
    })

    it('clears cached cards and advances actionCardEpoch on reconnect so callers retry', async () => {
      const fake = fakeOverseer(Promise.resolve([chat(0, 'Chat', 1)]), { 0: page(userMessage(1, 'hi')) })
      const session = await started(fake)
      const before = session.getSnapshot()
      const epochBefore = before.status === 'ready' ? before.actionCardEpoch : undefined

      fake.renderActionCard.mockResolvedValueOnce(null)
      expect(await session.renderActionCard(9)).toBeNull()
      expect(fake.renderActionCard).toHaveBeenCalledTimes(1)

      session.reconnect()
      await vi.waitUntil(() => {
        const snap = session.getSnapshot()
        return snap.status === 'ready' && snap.actionCardEpoch !== epochBefore
      })

      fake.renderActionCard.mockResolvedValueOnce('<div>Recovered</div>')
      expect(await session.renderActionCard(9)).toBe('<div>Recovered</div>')
      expect(fake.renderActionCard).toHaveBeenCalledTimes(2)
    })
  })
})
