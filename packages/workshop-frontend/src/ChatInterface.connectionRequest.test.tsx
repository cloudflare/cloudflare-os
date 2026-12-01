// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AiChatMessage, AiChatMetadata, Overseer, ServerConfig } from '@gadgets/workshop-shared/api'

// Covers an agent's request for the admin connection as the chat shows it: only the workspace's
// owner, as a deployment admin, is offered to set it up; anyone else is told so and may deny it.

vi.stubGlobal('ResizeObserver', class {
  observe() {}
  disconnect() {}
})
// jsdom lays nothing out; the message list scrolls itself to the bottom on every render.
Element.prototype.scrollTo = () => {}

vi.mock('@cloudflare/kumo', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('@cloudflare/kumo')
  const Pass = ({ children }: { children?: React.ReactNode }) => children ?? null
  const Null = () => null
  const parts = new Proxy(Pass, {
    get: (_target, property) => property === 'Root' ? Null : Pass,
  })
  const Dialog = new Proxy(Pass, {
    get: (_target, property) => property === 'Root'
      ? ({ open, children }: { open?: boolean, children?: React.ReactNode }) => open ? children : null
      : property === 'Close' ? Null : Pass,
  })
  const toasts = { add: vi.fn<(options: unknown) => void>() }
  return {
    ...actual,
    Dialog,
    DropdownMenu: parts,
    Popover: parts,
    Tooltip: Pass,
    useKumoToastManager: () => toasts,
  }
})

const auth = vi.hoisted(() => ({ isAdmin: false }))

vi.mock('./AuthContext', () => {
  const subscription = () => Object.assign(Promise.resolve({ [Symbol.dispose]() {} }), {
    [Symbol.dispose]() {},
  })
  const context = {
    authenticatedApi: {
      listGatekeeperVendors: async () => [],
      listModels: async () => [],
      subscribeConnectedAccounts: (subscriber: { ready(): void }) => {
        subscriber.ready()
        return subscription()
      },
    },
    currentUser: null,
  }
  return {
    useAuthenticatedApi: () => ({ ...context, isAdmin: auth.isAdmin }),
    useOptionalAuthenticatedApi: () => null,
  }
})

import { makeOverseer, makeTestRoot } from './action-test-harness'
import ChatInterface from './ChatInterface'
import { ServerConfigContext } from './ServerConfigContext'

const testRoot = makeTestRoot()

afterEach(() => {
  testRoot.cleanup()
  auth.isAdmin = false
  vi.restoreAllMocks()
})

const CHAT_ID = 1

const chatMetadata: AiChatMetadata = {
  id: CHAT_ID,
  title: 'Audit',
  started: new Date(1700000000000),
  lastActive: new Date(1700000000000),
}

const request = (vendorId: string, vendorName: string): AiChatMessage => ({
  chatId: CHAT_ID,
  sequence: 0,
  timestamp: new Date(1700000000000),
  author: { type: 'agent', id: 'model', name: 'Model' },
  type: 'connectionRequest',
  requestId: `${CHAT_ID}:request`,
  vendorId,
  vendorName,
  reason: 'To read the admin audit log',
  state: 'pending',
  bindingName: 'ADMIN',
})

async function renderRequest(message: AiChatMessage, ownsWorkspace: boolean,
                             overseer: object = {}, serverConfig: Partial<ServerConfig> | null = null) {
  const server = makeOverseer()
  Object.assign(server.overseer as object, {
    getChatMessage: async () => null,
    getChatHistory: async () => ({ messages: [message] }),
    listChats: async () => [chatMetadata],
    listModels: async () => [],
    onRpcBroken: () => {},
    subscribeToChat: () => ({ [Symbol.dispose]: () => {} }),
    viewChat: () => ({ [Symbol.dispose]: () => {} }),
    ...overseer,
  })
  await testRoot.render(
    <ServerConfigContext.Provider value={serverConfig as ServerConfig | null}>
    <ChatInterface
      workspaceId="workspace"
      overseer={server.overseer as RpcStub<Overseer>}
      ownsWorkspace={ownsWorkspace}
      selectedChatId={CHAT_ID}
      onNavigateToChat={() => {}}
      pendingConsoleLogCount={0}
      consoleLogPreview=""
      consoleLogSeverity="info"
      onConsumeConsoleLogs={() => ''}
      onDiscardConsoleLogs={() => {}}
      onOpenGadget={() => {}} onOpenFocus={() => {}}
      outputOfWorkpiece={() => undefined}
    />
    </ServerConfigContext.Provider>,
  )
  await server.resolveSubscription()
  await server.resolvePendingQuery({ entries: [] })
}

const button = (label: string) =>
  [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === label)
const OWNER_ONLY = 'Only the workspace’s owner can add this, as a deployment admin.'

describe('a request for the admin connection', () => {
  it('offers its owner, as a deployment admin, to set it up', async () => {
    auth.isAdmin = true
    await renderRequest(request('deployment-admin', 'Deployment admin'), true)

    await vi.waitFor(() => expect(document.body.textContent).toContain('Connect Deployment admin'))
    expect(button('Set up')).toBeDefined()
    expect(document.body.textContent).not.toContain(OWNER_ONLY)
  })

  it.each([
    { who: 'a collaborator who is a deployment admin', isAdmin: true, ownsWorkspace: false },
    { who: 'an owner who is no deployment admin', isAdmin: false, ownsWorkspace: true },
  ])('tells $who that only the owner can add it, and lets them deny it',
    async ({ isAdmin, ownsWorkspace }) => {
      auth.isAdmin = isAdmin
      await renderRequest(request('deployment-admin', 'Deployment admin'), ownsWorkspace)

      await vi.waitFor(() => expect(document.body.textContent).toContain(OWNER_ONLY))
      expect(button('Set up')).toBeUndefined()
      expect(button('Deny')).toBeDefined()
    })

  it('offers nothing else to set it up with while the deployment has it turned off', async () => {
    auth.isAdmin = true
    await renderRequest(request('deployment-admin', 'Deployment admin'), true, {},
        { adminConnectionEnabled: false })
    await vi.waitFor(() => expect(button('Set up')).toBeDefined())
    await act(async () => { button('Set up')!.click() })

    await vi.waitFor(() => expect(document.body.textContent)
        .toContain('The admin connection is turned off for this deployment.'))
    expect(document.body.querySelector('input[placeholder^="Search services"]')).toBeNull()
    expect(button('Create connection')).toBeUndefined()
  })

  it('creates the admin connection for the request, which accepts it in the same call', async () => {
    auth.isAdmin = true
    const gatekeeper = { getId: async () => 7, [Symbol.dispose]: () => {} }
    const newAdminGatekeeper = vi.fn<(acceptRequestId?: string) => unknown>(() =>
      Object.assign(Promise.resolve(gatekeeper), {
        getId: () => Promise.resolve(7),
        describe: () => Promise.resolve({ title: 'Deployment admin', url: 'http://deployment-admin.local/' }),
        getCreationSpec: () => Promise.resolve({ type: 'admin' }),
      }))
    const acceptConnectionRequest = vi.fn<() => Promise<void>>(async () => {})
    await renderRequest(request('deployment-admin', 'Deployment admin'), true,
        { newAdminGatekeeper, acceptConnectionRequest })
    await vi.waitFor(() => expect(button('Set up')).toBeDefined())
    await act(async () => { button('Set up')!.click() })
    await vi.waitFor(() => expect(button('Create connection')).toBeDefined())
    await act(async () => { button('Create connection')!.click() })

    await vi.waitFor(() => expect(newAdminGatekeeper).toHaveBeenCalledWith(`${CHAT_ID}:request`))
    expect(acceptConnectionRequest).not.toHaveBeenCalled()
  })

  it('leaves any other request to anyone who can build', async () => {
    await renderRequest(request('agent-spawner', 'Agent spawner'), false)

    await vi.waitFor(() => expect(document.body.textContent).toContain('Connect Agent spawner'))
    expect(button('Set up')).toBeDefined()
    expect(document.body.textContent).not.toContain(OWNER_ONLY)
  })
})
