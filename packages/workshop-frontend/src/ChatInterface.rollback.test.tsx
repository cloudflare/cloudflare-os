// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { afterEach, expect, it, vi } from 'vitest'
import type * as Kumo from '@cloudflare/kumo'
import type { RpcStub } from 'capnweb'
import type {
  AiChatHistoryPage, AiChatMessage, AiChatMessageBody, AiChatMetadata, AiChatSubscriber, Overseer,
} from '@gadgets/workshop-shared/api'
import type { CodeChange } from '@gadgets/workshop-shared/code-change'

// A rollback removes messages from a chat on the server, which the chat's metadata reports as a
// new `historyRevision`. The client must stop showing them, and stop building the code view from
// them, whether it hears of it while connected or after a reconnect, whose catch-up replays only
// what was added.

vi.stubGlobal('ResizeObserver', class {
  observe() {}
  disconnect() {}
})
// jsdom lays nothing out; the message list scrolls itself to the bottom on every render.
Element.prototype.scrollTo = () => {}
Object.defineProperty(HTMLElement.prototype, 'scrollHeight', { configurable: true, get: () => 1000 })

vi.mock('@cloudflare/kumo', async (importOriginal) => {
  const actual = await importOriginal<typeof Kumo>()
  const Pass = ({ children }: { children?: React.ReactNode }) => children ?? null
  const Null = () => null
  const parts = new Proxy(Pass, {
    get: (_target, property) => property === 'Root' ? Null : Pass,
  })
  const toasts = { add: vi.fn<(options: unknown) => void>() }
  return {
    ...actual,
    Dialog: parts,
    DropdownMenu: parts,
    Popover: parts,
    Tooltip: Pass,
    useKumoToastManager: () => toasts,
  }
})

vi.mock('./AuthContext', () => {
  const context = {
    authenticatedApi: { listGatekeeperVendors: async () => [] },
    currentUser: null,
  }
  return {
    useAuthenticatedApi: () => context,
    useOptionalAuthenticatedApi: () => null,
  }
})

import { makeOverseer, makeTestRoot } from './action-test-harness'
import ChatInterface, { type ChatCodeChanges } from './ChatInterface'

const testRoot = makeTestRoot()

afterEach(() => {
  testRoot.cleanup()
  vi.restoreAllMocks()
})

const CHAT_ID = 1
const USER = { type: 'user', id: 'dev', name: 'Dev' } as const
const REMOVED: CodeChange = { 4: [['removed.txt', { set: 'removed' }]] }

const message = (sequence: number, body: AiChatMessageBody): AiChatMessage => ({
  chatId: CHAT_ID,
  sequence,
  timestamp: new Date(1700000000000 + sequence),
  author: USER,
  ...body,
})

// The chat before any rollback, or after its first. A rollback bumps the generation too.
const metadata = (rolledBack: boolean): AiChatMetadata => ({
  id: CHAT_ID,
  title: 'Chat',
  started: new Date(1700000000000),
  lastActive: new Date(1700000000000 + (rolledBack ? 10 : 0)),
  codeBase: { pins: [], generation: rolledBack ? 1 : 0, revision: 0 },
  ...(rolledBack ? { historyRevision: 1 } : {}),
})

const BEFORE: AiChatHistoryPage = {
  messages: [
    message(0, { type: 'message', message: 'Kept prompt' }),
    message(1, { type: 'message', message: 'Removed reply' }),
    message(2, { type: 'changes', change: REMOVED }),
  ],
}
const AFTER: AiChatHistoryPage = { messages: BEFORE.messages.slice(0, 1) }

type OnChatChangesChange = (changes: ChatCodeChanges | undefined) => void

// Renders the chat over a fresh overseer, as a reconnect does when one is already rendered.
async function openChat(
  history: () => AiChatHistoryPage, chat: AiChatMetadata, onChatChangesChange: OnChatChangesChange,
) {
  const server = makeOverseer()
  let subscriber: AiChatSubscriber | undefined
  Object.assign(server.overseer as object, {
    getChatMessage: async () => null,
    getChatHistory: async () => history(),
    listChats: async () => [chat],
    listModels: async () => [],
    onRpcBroken: () => {},
    subscribeToChat: (next: AiChatSubscriber) => {
      subscriber = next
      return { [Symbol.dispose]: () => {} }
    },
    viewChat: () => ({ [Symbol.dispose]: () => {} }),
  })
  await testRoot.render(
    <ChatInterface
      workspaceId="workspace"
      overseer={server.overseer as RpcStub<Overseer>}
      selectedChatId={CHAT_ID}
      onNavigateToChat={() => {}}
      onChatChangesChange={onChatChangesChange}
      pendingConsoleLogCount={0}
      consoleLogPreview=""
      consoleLogSeverity="info"
      onConsumeConsoleLogs={() => ''}
      onDiscardConsoleLogs={() => {}}
      onOpenGadget={() => {}}
      onOpenFocus={() => {}}
      outputOfWorkpiece={() => undefined}
    />,
  )
  await server.resolveSubscription()
  await server.resolvePendingQuery({ entries: [] })
  return {
    async deliver(next: AiChatMetadata) {
      await act(async () => { subscriber!.metadata(next) })
    },
  }
}

const filesOf = (changes: ChatCodeChanges | undefined) =>
  Object.values(changes?.epochChange ?? {}).flat().map(([path]) => path).toSorted()

it.each(['while connected', 'while disconnected'] as const)(
    'drops the messages a rollback removed %s, and what the code view built from them',
    async when => {
  const views: (ChatCodeChanges | undefined)[] = []
  const onChatChangesChange: OnChatChangesChange = changes => { views.push(changes) }
  let history = BEFORE
  const connection = await openChat(() => history, metadata(false), onChatChangesChange)
  expect(document.body.textContent).toContain('Removed reply')
  expect(filesOf(views.at(-1))).toEqual(['removed.txt'])

  history = AFTER
  if (when === 'while connected') {
    await connection.deliver(metadata(true))
  } else {
    await openChat(() => history, metadata(true), onChatChangesChange)
  }
  await act(async () => {})
  expect(document.body.textContent).toContain('Kept prompt')
  expect(document.body.textContent).not.toContain('Removed reply')
  expect(filesOf(views.at(-1))).toEqual([])
})
