// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createGatekeeperError, GATEKEEPER_ERROR_CODES, type BoundHookInfo, type GadgetClient } from '@gadgets/workshop-shared/api'
import type { GatekeeperModalProps } from './GatekeeperModal'

const addToast = vi.hoisted(() => vi.fn<(options: unknown) => void>())
const modal = vi.hoisted(() => ({ props: undefined as GatekeeperModalProps | undefined }))

vi.mock('@cloudflare/kumo', async (importOriginal) => {
  const actual = await importOriginal() as typeof import('@cloudflare/kumo')
  const toasts = { add: addToast }
  return { ...actual, useKumoToastManager: () => toasts }
})

vi.mock('./AuthContext', () => {
  const context = { authenticatedApi: { listGatekeeperVendors: async () => [] }, currentUser: null }
  return { useAuthenticatedApi: () => context, useOptionalAuthenticatedApi: () => context }
})

vi.mock('./GatekeeperModal', () => ({
  default: (props: GatekeeperModalProps) => {
    modal.props = props
    return null
  },
}))

import { clickHookSwitch, deferred, hookSwitch, makeTestRoot } from './action-test-harness'
import Connections from './Connections'

const view = makeTestRoot()

beforeEach(() => {
  addToast.mockClear()
  // Each failure is logged as well as shown.
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(() => {
  view.cleanup()
  vi.restoreAllMocks()
})

const TITLE = 'Watch acme/widgets on GitHub'
const refusal = "GitHub refused to add a webhook to acme/widgets: only the repository's admins can."

/** A workspace with one hook on the gadget, which `listHooks()` reports as the server has it. */
function workspace(enabled = false) {
  const server = { enabled }
  const listHooks = async () => [{
    id: 7,
    gatekeeperId: 'github',
    gadgetId: 'triage',
    resourceTitle: 'acme/widgets',
    description: { title: TITLE, description: 'Call this hook with each issue event.' },
    enabled: server.enabled,
  } as unknown as BoundHookInfo]
  const enableHook = vi.fn<(id: number) => Promise<void>>(async () => { server.enabled = true })
  const disableHook = vi.fn<(id: number) => Promise<void>>(async () => { server.enabled = false })
  return { server, overseer: { listHooks, enableHook, disableHook, [Symbol.dispose]: () => {} } }
}

async function renderConnections(
  overseer: ReturnType<typeof workspace>['overseer'],
  props: { gadget?: object; chatId?: number; onConnectionsChange?: () => void } = {},
) {
  const gadget = props.gadget ?? { getId: async () => 'triage', getTitle: async () => 'Triage', listBindings: async () => [] }
  const authenticatedApi = { listGatekeeperVendors: async () => [] }
  await view.render(
    <Connections overseer={overseer as never} gadget={gadget as never} chatId={props.chatId}
      authenticatedApi={authenticatedApi as never} onConnectionsChange={props.onConnectionsChange} />,
  )
  await act(async () => {})
}

const isOn = () => hookSwitch(TITLE).getAttribute('aria-checked') === 'true'

// What the modal pulled along with a connection it created.
const CREATED = {
  description: Promise.resolve({ title: 'Docs', url: 'https://example.com/doc', snippet: '', suggestedBindingName: 'DOCS', tsType: 'Docs' }),
  creationSpec: Promise.resolve({ type: 'gatekeeper' as const, vendorId: 'google', typeUrlPattern: 'https://example.com/*' }),
}

it("names a hook's switch after the hook, which says whether it is on", async () => {
  await renderConnections(workspace().overseer)

  expect(hookSwitch(TITLE).getAttribute('role')).toBe('switch')
  expect(isOn()).toBe(false)
})

it('turns a hook on and off', async () => {
  const { overseer } = workspace()
  await renderConnections(overseer)

  await clickHookSwitch(TITLE)
  expect(overseer.enableHook).toHaveBeenCalledExactlyOnceWith(7)
  expect(isOn()).toBe(true)
  await clickHookSwitch(TITLE)
  expect(overseer.disableHook).toHaveBeenCalledExactlyOnceWith(7)
  expect(isOn()).toBe(false)
  expect(addToast).not.toHaveBeenCalled()
})

it.each([
  ['enabled', false, 'enableHook', new Error(refusal), refusal],
  ['enabled', false, 'enableHook', new Error('Peer closed WebSocket: 1006 '), undefined],
  ['disabled', true, 'disableHook', new Error(refusal), refusal],
  ['disabled', true, 'disableHook', new Error('Peer closed WebSocket: 1006 '), undefined],
] as const)(
  'says why a hook could not be %s, though not a dropped connection’s transport message, and turns it back',
  async (done, enabled, method, failure, description) => {
    const { overseer } = workspace(enabled)
    overseer[method].mockRejectedValueOnce(failure)
    await renderConnections(overseer)

    await clickHookSwitch(TITLE)

    expect(addToast).toHaveBeenCalledExactlyOnceWith({
      title: `Failed to ${done === 'enabled' ? 'enable' : 'disable'} hook`, description, variant: 'error',
    })
    expect(isOn()).toBe(enabled)
  })

it('shows a change at once, holds the switch busy while it is in flight, and lets a failed one be retried', async () => {
  const { overseer } = workspace()
  const first = deferred()
  overseer.enableHook.mockReturnValueOnce(first.promise)
  await renderConnections(overseer)

  await clickHookSwitch(TITLE)
  expect(isOn()).toBe(true)
  expect(hookSwitch(TITLE).getAttribute('aria-disabled')).toBe('true')
  expect(hookSwitch(TITLE).getAttribute('aria-busy')).toBe('true')
  // A second click while the first is in flight changes nothing.
  await clickHookSwitch(TITLE)
  expect(overseer.enableHook).toHaveBeenCalledOnce()
  expect(overseer.disableHook).not.toHaveBeenCalled()

  await first.reject(new Error(refusal))
  expect(isOn()).toBe(false)
  expect(hookSwitch(TITLE).hasAttribute('aria-disabled')).toBe(false)
  expect(hookSwitch(TITLE).hasAttribute('aria-busy')).toBe(false)

  await clickHookSwitch(TITLE)
  expect(overseer.enableHook).toHaveBeenCalledTimes(2)
  expect(isOn()).toBe(true)
})

/** A gadget stub whose binds go through `bind`. */
const gadgetStub = (bind: GadgetClient['bindWithSuggestedName']) => ({
  getId: async () => 3,
  getTitle: async () => 'Triage',
  listBindings: async () => [],
  bindWithSuggestedName: vi.fn<GadgetClient['bindWithSuggestedName']>(bind),
})

it.each([
  ['the restart refusal', createGatekeeperError(GATEKEEPER_ERROR_CODES.pendingRestart)],
  // A distant client's bind arrives after the restart closed its session.
  ['a dropped session', new Error('Peer closed WebSocket')],
])('binds a connection whose creation restarted the workspace once the session is replaced, after %s, without creating another', async (_, failure) => {
  const dying = gadgetStub(async () => {
    throw failure
  })
  const reconnected = gadgetStub(async () => 'KIBANA')
  const { overseer } = workspace()
  const onConnectionsChange = vi.fn<() => void>()

  await renderConnections(overseer, { gadget: dying, chatId: 1, onConnectionsChange })
  // Resolving is what closes the modal rather than leaving it to create a second connection.
  await act(() => expect(modal.props!.onCreated({ [Symbol.dispose]() {} } as never, 9, CREATED)).resolves.toBeUndefined())

  // A chat switch while the old session goes down must not spend the retry on it.
  await renderConnections(overseer, { gadget: dying, chatId: 2, onConnectionsChange })
  expect(dying.bindWithSuggestedName).toHaveBeenCalledOnce()

  await renderConnections(overseer, { gadget: reconnected, chatId: 2, onConnectionsChange })
  expect(reconnected.bindWithSuggestedName).toHaveBeenCalledWith(9, 1)
  expect(onConnectionsChange).toHaveBeenCalledOnce()
})

it('binds the admin connection to the gadget itself, not as a draft of the open chat', async () => {
  const gadget = gadgetStub(async () => 'ADMIN')
  const { overseer } = workspace()
  await renderConnections(overseer, { gadget, chatId: 1 })

  const admin = { ...CREATED, creationSpec: Promise.resolve({ type: 'admin' as const }) }
  await act(() => modal.props!.onCreated({ [Symbol.dispose]() {} } as never, 9, admin))
  expect(gadget.bindWithSuggestedName).toHaveBeenLastCalledWith(9, undefined)

  await act(() => modal.props!.onCreated({ [Symbol.dispose]() {} } as never, 10, CREATED))
  expect(gadget.bindWithSuggestedName).toHaveBeenLastCalledWith(10, 1)
})

it("offers the admin connection for no draft gadget, whose discard would leave it undeletable", async () => {
  const { overseer } = workspace()
  await view.render(
    <Connections overseer={overseer as never} gadget={gadgetStub(async () => 'X') as never} chatId={1}
      authenticatedApi={{ listGatekeeperVendors: async () => [] } as never} ownsWorkspace draftGadget />,
  )
  await act(async () => {})
  expect(modal.props?.ownsWorkspace).toBe(false)

  await view.render(
    <Connections overseer={overseer as never} gadget={gadgetStub(async () => 'X') as never} chatId={1}
      authenticatedApi={{ listGatekeeperVendors: async () => [] } as never} ownsWorkspace />,
  )
  await act(async () => {})
  expect(modal.props?.ownsWorkspace).toBe(true)
})

it.each([
  ['a missing chat', new Error('No such chat: 1')],
  // Reset downstream of a healthy session (the vendor's describe()): no reconnect follows.
  ['a flagged downstream reset', Object.assign(new Error('Durable Object reset because its code was updated'), { durableObjectReset: true })],
])('leaves %s with the modal instead of retrying the bind', async (_, failure) => {
  const failing = gadgetStub(async () => {
    throw failure
  })
  const reconnected = gadgetStub(async () => 'KIBANA')
  const { overseer } = workspace()

  await renderConnections(overseer, { gadget: failing, chatId: 1 })
  // Rejecting keeps the modal open with the error.
  await act(() => expect(modal.props!.onCreated({ [Symbol.dispose]() {} } as never, 9, CREATED)).rejects.toBe(failure))

  await renderConnections(overseer, { gadget: reconnected, chatId: 1 })
  expect(reconnected.bindWithSuggestedName).not.toHaveBeenCalled()
})

it('removes the admin connection itself by its id when its binding is deleted, draft or not, and only unbinds any other', async () => {
  const removed: number[] = []
  const unbind = vi.fn<(name: string) => Promise<void>>(async () => {})
  const { overseer } = workspace()
  Object.assign(overseer, {
    getGatekeeperById: (id: number) => Object.assign(Promise.resolve(), {
      remove: async () => { removed.push(id) },
      [Symbol.dispose]: () => {},
    }),
  })
  // The admin binding is a draft of the open chat, which no lookup by name finds, and a name can
  // be bound anew before the deletion is confirmed: the row's target is what is read and removed.
  const gadget = {
    getId: async () => 'triage',
    getTitle: async () => 'Triage',
    listBindings: async () => [
      { name: 'ADMIN', target: 3, resourceTitle: 'Deployment admin', chatId: 1, kind: 'admin' },
      { name: 'LLM', target: 4, resourceTitle: 'Model', kind: 'aiModel' },
    ],
    getBinding: async () => { throw new Error('looked up by name') },
    unbind,
  }
  await renderConnections(overseer, { gadget, chatId: 1 })
  const click = async (button: Element | undefined) => {
    if (!button) throw new Error('No such button')
    await act(async () => { (button as HTMLElement).click() })
  }
  const deleteButtons = () => [...document.querySelectorAll('button[aria-label="Delete connection"]')]
  const confirm = () => [...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Delete')

  await click(deleteButtons()[0])
  expect(document.body.textContent).toContain('The connection will be removed from the whole workspace. ' +
    'Collaborators who are not deployment admins can then open it again, including chats and gadget data ' +
    'that hold what it read.')
  await click(confirm())
  expect(removed).toEqual([3])
  expect(unbind).not.toHaveBeenCalled()

  await click(deleteButtons()[1])
  expect(document.body.textContent).toContain('will be removed from this gadget.')
  await click(confirm())
  expect(unbind).toHaveBeenCalledWith('LLM')
  expect(removed).toEqual([3])
})

it('drops the confirmation when its binding is replaced under the same name, removing nothing', async () => {
  const removed: number[] = []
  const unbind = vi.fn<(name: string) => Promise<void>>(async () => {})
  const { overseer } = workspace()
  Object.assign(overseer, {
    getGatekeeperById: (id: number) => Object.assign(Promise.resolve(), {
      remove: async () => { removed.push(id) },
      [Symbol.dispose]: () => {},
    }),
  })
  const gadgetWith = (target: number, resourceTitle: string) => ({
    getId: async () => 'triage',
    getTitle: async () => 'Triage',
    listBindings: async () => [{ name: 'ADMIN', target, resourceTitle, kind: 'admin' }],
    unbind,
  })
  await renderConnections(overseer, { gadget: gadgetWith(3, 'Deployment admin') })
  const click = async (button: Element | undefined) => {
    if (!button) throw new Error('No such button')
    await act(async () => { (button as HTMLElement).click() })
  }
  await click(document.querySelector('button[aria-label="Delete connection"]') ?? undefined)
  expect(document.body.textContent).toContain('Delete Deployment admin?')

  // A reload brings in another connection under the same name.
  await renderConnections(overseer, { gadget: gadgetWith(8, 'Another admin connection') })
  expect(document.body.textContent).not.toContain('Delete ')
  expect([...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Delete'))
      .toBeUndefined()
  expect(removed).toEqual([])
  expect(unbind).not.toHaveBeenCalled()
})

it('offers an agent spawner every binding of the gadget but the admin connection', async () => {
  const { overseer } = workspace()
  const gadget = {
    getId: async () => 'triage',
    getTitle: async () => 'Triage',
    listBindings: async () => [
      { name: 'ADMIN', target: 3, resourceTitle: 'Deployment admin', kind: 'admin' },
      { name: 'LLM', target: 4, resourceTitle: 'Model', kind: 'aiModel' },
      { name: 'DOCS', target: 5, resourceTitle: 'Docs', vendorId: 'google', kind: 'gatekeeper' },
    ],
  }
  await renderConnections(overseer, { gadget })

  expect(modal.props?.spawnerEnvCandidates?.map(candidate => candidate.name))
      .toEqual(['GADGET', 'LLM', 'DOCS'])
})
