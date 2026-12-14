// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createGatekeeperError, GATEKEEPER_ERROR_CODES, type ActionLogEntry, type BoundHookInfo, type GadgetClient,
} from '@gadgets/workshop-shared/api'
import type { GatekeeperModalProps } from './GatekeeperModal'

const addToast = vi.hoisted(() => vi.fn<(options: unknown) => void>())
const modal = vi.hoisted(() => ({ props: undefined as GatekeeperModalProps | undefined }))
const creationModal = vi.hoisted(() => ({ gatekeeperId: undefined as number | undefined }))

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

vi.mock('./components/CreationAccountModal', () => ({
  CreationAccountModal: (props: { gatekeeperId: number }) => {
    creationModal.gatekeeperId = props.gatekeeperId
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
function workspace(enabled = false, pending: ActionLogEntry[] = []) {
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
  return {
    server,
    overseer: {
      listHooks, enableHook, disableHook,
      subscribeToActions: async () => ({ [Symbol.dispose]: () => {} }),
      listActions: async () => ({ entries: pending }),
      [Symbol.dispose]: () => {},
    },
  }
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
  await act(() => expect(modal.props!.onCreated!({ [Symbol.dispose]() {} } as never, 9)).resolves.toBeUndefined())

  // A chat switch while the old session goes down must not spend the retry on it.
  await renderConnections(overseer, { gadget: dying, chatId: 2, onConnectionsChange })
  expect(dying.bindWithSuggestedName).toHaveBeenCalledOnce()

  await renderConnections(overseer, { gadget: reconnected, chatId: 2, onConnectionsChange })
  expect(reconnected.bindWithSuggestedName).toHaveBeenCalledWith(9, 1)
  expect(onConnectionsChange).toHaveBeenCalledOnce()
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
  await act(() => expect(modal.props!.onCreated!({ [Symbol.dispose]() {} } as never, 9)).rejects.toBe(failure))

  await renderConnections(overseer, { gadget: reconnected, chatId: 1 })
  expect(reconnected.bindWithSuggestedName).not.toHaveBeenCalled()
})
it('opens a single edit dialog with binding name for every binding kind', async () => {
  const rebindToGatekeeper = vi.fn<GadgetClient['rebindToGatekeeper']>(async () => {})
  const rebind = vi.fn<GadgetClient['rebind']>(async () => {})
  const renameBinding = vi.fn<GadgetClient['renameBinding']>(async () => {})
  const updateAgentSpawner = vi.fn<(id: number, config: unknown) => Promise<void>>(async () => {})
  const newAiModelGatekeeper = vi.fn<(modelId: string) => { getId: () => Promise<number>; remove: () => Promise<void>; [Symbol.dispose]: () => void }>(() => ({
    getId: async () => 99,
    remove: vi.fn<() => Promise<void>>(async () => {}),
    [Symbol.dispose]() {},
  }))
  const getGatekeeperById = vi.fn<(id: number) => unknown>((id: number) => ({
    getCreationSpec: async () => (id === 10
      ? { type: 'gatekeeper', vendorId: 'github', resourceUrl: 'https://github.com/a/b', resourceTypeId: 'repo', typeUrlPattern: 'https://github.com/:owner/:repo' }
      : { type: 'aiModel', modelId: 'm1', provider: 'anthropic', modelName: 'claude-sonnet-4-6' }),
    getCreatedAccountId: async () => (id === 10 ? 4 : null),
    [Symbol.dispose]() {},
  }))
  const overseer = {
    listHooks: async () => [{
      id: 7, gatekeeperId: 10, gadgetId: 3, resourceTitle: 'a/b',
      description: { title: 'Watch a/b', description: '' }, enabled: true,
    } as unknown as BoundHookInfo],
    enableHook: vi.fn<(id: number) => Promise<void>>(),
    disableHook: vi.fn<(id: number) => Promise<void>>(),
    getGatekeeperById,
    newAiModelGatekeeper,
    listAgentSpawners: vi.fn<() => Promise<unknown[]>>(async () => [{
      id: 12,
      config: { displayName: 'Helper', modelId: 'm1' },
      modelName: 'claude-sonnet-4-6',
      bindings: [{ gadgetId: 3, name: 'HELPER' }],
      env: [{ name: 'REPO', target: 10, targetTitle: 'a/b' }],
    }]),
    updateAgentSpawner,
    subscribeToActions: async () => ({ [Symbol.dispose]: () => {} }),
    listActions: async () => ({ entries: [] }),
    [Symbol.dispose]: () => {},
  }
  const gadget = {
    getId: async () => 3,
    getTitle: async () => 'Triage',
    listBindings: async () => [
      { name: 'REPO', target: 10, resourceTitle: 'a/b', vendorId: 'github', kind: 'gatekeeper' },
      { name: 'LLM', target: 11, resourceTitle: 'Claude', kind: 'aiModel' },
      { name: 'HELPER', target: 12, resourceTitle: 'Helper', kind: 'agentSpawner' },
      { name: 'CONTEXT', target: 13, resourceTitle: 'Context Library', kind: 'ambient' },
      { name: 'DRAFT', target: 14, resourceTitle: 'Draft Repo', vendorId: 'github', kind: 'gatekeeper', chatId: 1 },
    ],
    rebindToGatekeeper,
    rebind,
    renameBinding,
  }

  await renderConnections(overseer as never, { gadget })
  const editButtons = Array.from(document.querySelectorAll('button[aria-label="Edit connection"]')) as HTMLButtonElement[]
  // Every binding gets a single Edit button (and no separate inline rename button).
  expect(editButtons).toHaveLength(5)
  expect(document.querySelectorAll('button[aria-label="Edit name used in code"]')).toHaveLength(0)

  // 1. Service connection edit carries hook notice + binding name, delegates unchanged saves to the server, and uses live stubs after reconnect.
  await act(async () => { editButtons[0].click() })
  expect(modal.props?.open).toBe(true)
  expect(modal.props?.editMode).toMatchObject({
    kind: 'gatekeeper', bindingName: 'REPO', vendorId: 'github', resourceUrl: 'https://github.com/a/b', accountId: 4,
  })
  expect(modal.props?.editMode?.notice).toMatch(/1 hook/)
  const serviceEdit = modal.props?.editMode
  if (serviceEdit?.kind !== 'gatekeeper') throw new Error('expected gatekeeper editMode')
  // Saving unchanged values still calls rebindToGatekeeper so the server checks expectedTarget.
  await act(async () => serviceEdit.onSave(4, 'https://github.com/a/b', 'REPO'))
  expect(rebindToGatekeeper).toHaveBeenCalledWith('REPO', 10, 4, 'https://github.com/a/b', undefined)
  expect(renameBinding).not.toHaveBeenCalled()
  rebindToGatekeeper.mockClear()
  // Simulate a reconnect replacing the gadget stub while the modal stays open, plus atomic rename.
  const reconnectedRebind = vi.fn<GadgetClient['rebindToGatekeeper']>(async () => {})
  const reconnectedRename = vi.fn<GadgetClient['renameBinding']>(async () => {})
  await renderConnections(overseer as never, {
    gadget: { ...gadget, rebindToGatekeeper: reconnectedRebind, renameBinding: reconnectedRename },
  })
  await act(async () => serviceEdit.onSave(4, 'https://github.com/a/c', 'MAIN_REPO'))
  expect(rebindToGatekeeper).not.toHaveBeenCalled()
  expect(reconnectedRebind).toHaveBeenCalledWith('REPO', 10, 4, 'https://github.com/a/c', 'MAIN_REPO')
  expect(reconnectedRename).not.toHaveBeenCalled()

  // 2. AI model edit creates replacement model gatekeeper and commits target + rename atomically.
  await act(async () => { editButtons[1].click() })
  expect(modal.props?.editMode).toMatchObject({
    kind: 'aiModel', bindingName: 'LLM', modelId: 'm1', modelName: 'claude-sonnet-4-6', modelKind: 'language',
  })
  const modelEdit = modal.props?.editMode
  if (modelEdit?.kind !== 'aiModel') throw new Error('expected aiModel editMode')
  // Name-only model edit renames without minting a replacement model gatekeeper.
  await act(async () => modelEdit.onSave('m1', 'MODEL_ONLY_RENAME'))
  expect(newAiModelGatekeeper).not.toHaveBeenCalled()
  expect(rebind).not.toHaveBeenCalled()
  expect(reconnectedRename).toHaveBeenCalledWith('LLM', 'MODEL_ONLY_RENAME')
  reconnectedRename.mockClear()
  // Model + name change uses one atomic rebind call.
  await act(async () => modelEdit.onSave('m2', 'CHAT_LLM'))
  expect(newAiModelGatekeeper).toHaveBeenCalledWith('m2')
  expect(rebind).toHaveBeenCalledWith('LLM', 11, 99, 'CHAT_LLM')
  expect(reconnectedRename).not.toHaveBeenCalled()

  // 3. Agent spawner edit pre-populates existing env + candidates, skips updateAgentSpawner on name-only saves, and calls updateAgentSpawner on config changes.
  rebind.mockClear()
  await act(async () => { editButtons[2].click() })
  expect(modal.props?.editMode).toMatchObject({
    kind: 'agentSpawner',
    bindingName: 'HELPER',
    displayName: 'Helper',
    modelId: 'm1',
    envRows: expect.arrayContaining([{ target: 10, targetTitle: 'a/b', name: 'REPO', enabled: true }]),
  })
  const agentEdit = modal.props?.editMode
  if (agentEdit?.kind !== 'agentSpawner') throw new Error('expected agentSpawner editMode')
  // Provisional draft bindings from the current chat must not be offered as live spawner env candidates.
  expect(agentEdit.envRows.map(r => r.target)).not.toContain(14)
  expect(agentEdit.envRows.map(r => r.target)).toEqual(expect.arrayContaining([3, 10, 11, 13]))
  await act(async () => agentEdit.onSave({
    displayName: 'Helper', modelId: 'm1', env: { REPO: 10 },
  }, 'HELPER_RENAMED'))
  expect(updateAgentSpawner).not.toHaveBeenCalled()
  expect(rebind).toHaveBeenCalledWith('HELPER', 12, 12, 'HELPER_RENAMED')
  expect(reconnectedRename).not.toHaveBeenCalled()
  rebind.mockClear()
  await act(async () => agentEdit.onSave({
    displayName: 'Helper v2', modelId: 'm1', env: { REPO: 10 },
  }, 'HELPER_RENAMED'))
  expect(updateAgentSpawner).toHaveBeenCalledWith(12, { displayName: 'Helper v2', modelId: 'm1', env: { REPO: 10 } })
  expect(rebind).not.toHaveBeenCalled()
  expect(reconnectedRename).not.toHaveBeenCalled()

  // 4. Ambient and draft bindings open bindingName-only edit mode and rename via gadget.renameBinding.
  await act(async () => { editButtons[3].click() })
  expect(modal.props?.editMode).toMatchObject({ kind: 'bindingName', bindingName: 'CONTEXT', title: 'Context Library' })
  const ambientEdit = modal.props?.editMode
  if (ambientEdit?.kind !== 'bindingName') throw new Error('expected bindingName editMode')
  await act(async () => ambientEdit.onSave('CTX'))
  expect(reconnectedRename).toHaveBeenCalledWith('CONTEXT', 'CTX')

  await act(async () => { editButtons[4].click() })
  expect(modal.props?.editMode).toMatchObject({ kind: 'bindingName', bindingName: 'DRAFT', title: 'Draft Repo' })
})

it('cancels an in-flight edit lookup when Connect resource opens the Add dialog', async () => {
  let resolveSpec!: (spec: unknown) => void
  const specPromise = new Promise(resolve => { resolveSpec = resolve })
  const overseer = {
    listHooks: async () => [],
    enableHook: vi.fn<(id: number) => Promise<void>>(),
    disableHook: vi.fn<(id: number) => Promise<void>>(),
    getGatekeeperById: () => ({
      getCreationSpec: () => specPromise,
      getCreatedAccountId: async () => 4,
      [Symbol.dispose]() {},
    }),
    subscribeToActions: async () => ({ [Symbol.dispose]: () => {} }),
    listActions: async () => ({ entries: [] }),
    [Symbol.dispose]: () => {},
  }
  const gadget = {
    getId: async () => 3,
    getTitle: async () => 'Triage',
    listBindings: async () => [
      { name: 'REPO', target: 10, resourceTitle: 'a/b', vendorId: 'github', kind: 'gatekeeper' },
    ],
  }

  await renderConnections(overseer as never, { gadget })
  const editButton = document.querySelector<HTMLButtonElement>('button[aria-label="Edit connection"]')!
  const addButton = [...document.querySelectorAll<HTMLButtonElement>('button')]
    .find(b => b.textContent?.trim() === 'Connect resource')!

  // Start edit lookup, then open Add before the lookup settles.
  await act(async () => { editButton.click() })
  await act(async () => { addButton.click() })
  expect(modal.props?.open).toBe(true)
  expect(modal.props?.editMode).toBeUndefined()

  // Resolving the superseded lookup must not switch the open Add dialog into Edit mode.
  await act(async () => {
    resolveSpec({
      type: 'gatekeeper', vendorId: 'github', resourceUrl: 'https://github.com/a/b',
      resourceTypeId: 'repo', typeUrlPattern: 'https://github.com/:owner/:repo',
    })
    await Promise.resolve()
  })
  expect(modal.props?.open).toBe(true)
  expect(modal.props?.editMode).toBeUndefined()
})

it('preserves retryable expectedTarget when an atomic rebind+rename rejects on a name conflict', async () => {
  const rebindToGatekeeper = vi.fn<GadgetClient['rebindToGatekeeper']>()
    .mockRejectedValueOnce(new Error('There is already a binding named "DRAFT_NAME".'))
    .mockResolvedValueOnce(undefined)
  const renameBinding = vi.fn<GadgetClient['renameBinding']>(async () => {})
  const overseer = {
    listHooks: async () => [],
    enableHook: vi.fn<(id: number) => Promise<void>>(),
    disableHook: vi.fn<(id: number) => Promise<void>>(),
    getGatekeeperById: () => ({
      getCreationSpec: async () => ({
        type: 'gatekeeper', vendorId: 'github', resourceUrl: 'https://github.com/a/b',
        resourceTypeId: 'repo', typeUrlPattern: 'https://github.com/:owner/:repo',
      }),
      getCreatedAccountId: async () => 4,
      [Symbol.dispose]() {},
    }),
    subscribeToActions: async () => ({ [Symbol.dispose]: () => {} }),
    listActions: async () => ({ entries: [] }),
    [Symbol.dispose]: () => {},
  }
  const gadget = {
    getId: async () => 3,
    getTitle: async () => 'Triage',
    listBindings: async () => [
      { name: 'REPO', target: 10, resourceTitle: 'a/b', vendorId: 'github', kind: 'gatekeeper' },
    ],
    rebindToGatekeeper,
    renameBinding,
  }

  await renderConnections(overseer as never, { gadget })
  const editButton = document.querySelector<HTMLButtonElement>('button[aria-label="Edit connection"]')!
  await act(async () => { editButton.click() })
  const serviceEdit = modal.props?.editMode
  if (serviceEdit?.kind !== 'gatekeeper') throw new Error('expected gatekeeper editMode')

  await act(async () => {
    await expect(serviceEdit.onSave(4, 'https://github.com/a/c', 'DRAFT_NAME'))
      .rejects.toThrow(/already a binding named "DRAFT_NAME"/)
  })
  // Retrying with a non-conflicting name still passes the original expectedTarget cleanly.
  await act(async () => serviceEdit.onSave(4, 'https://github.com/a/c', 'MAIN_REPO'))

  expect(rebindToGatekeeper).toHaveBeenNthCalledWith(1, 'REPO', 10, 4, 'https://github.com/a/c', 'DRAFT_NAME')
  expect(rebindToGatekeeper).toHaveBeenNthCalledWith(2, 'REPO', 10, 4, 'https://github.com/a/c', 'MAIN_REPO')
  expect(renameBinding).not.toHaveBeenCalled()
})

it('removes the newly created AI model gatekeeper when rebind rejects on a name conflict', async () => {
  const remove = vi.fn<() => Promise<void>>(async () => {})
  const dispose = vi.fn<() => void>()
  const newAiModelGatekeeper = vi.fn<(modelId: string) => { getId: () => Promise<number>; remove: () => Promise<void>; [Symbol.dispose]: () => void }>(() => ({
    getId: async () => 99,
    remove,
    [Symbol.dispose]: dispose,
  }))
  const rebind = vi.fn<GadgetClient['rebind']>()
    .mockRejectedValueOnce(new Error('There is already a binding named "DRAFT_NAME".'))
  const overseer = {
    listHooks: async () => [],
    enableHook: vi.fn<(id: number) => Promise<void>>(),
    disableHook: vi.fn<(id: number) => Promise<void>>(),
    getGatekeeperById: () => ({
      getCreationSpec: async () => ({
        type: 'aiModel', modelId: 'm1', provider: 'anthropic', modelName: 'claude-sonnet-4-6',
      }),
      getCreatedAccountId: async () => null,
      [Symbol.dispose]() {},
    }),
    newAiModelGatekeeper,
    subscribeToActions: async () => ({ [Symbol.dispose]: () => {} }),
    listActions: async () => ({ entries: [] }),
    [Symbol.dispose]: () => {},
  }
  const gadget = {
    getId: async () => 3,
    getTitle: async () => 'Triage',
    listBindings: async () => [
      { name: 'LLM', target: 11, resourceTitle: 'Claude', kind: 'aiModel' },
    ],
    rebind,
    renameBinding: vi.fn<GadgetClient['renameBinding']>(async () => {}),
  }

  await renderConnections(overseer as never, { gadget })
  const editButton = document.querySelector<HTMLButtonElement>('button[aria-label="Edit connection"]')!
  await act(async () => { editButton.click() })
  const modelEdit = modal.props?.editMode
  if (modelEdit?.kind !== 'aiModel') throw new Error('expected aiModel editMode')

  await act(async () => {
    await expect(modelEdit.onSave('m2', 'DRAFT_NAME'))
      .rejects.toThrow(/already a binding named "DRAFT_NAME"/)
  })

  expect(newAiModelGatekeeper).toHaveBeenCalledWith('m2')
  expect(rebind).toHaveBeenCalledWith('LLM', 11, 99, 'DRAFT_NAME')
  expect(remove).toHaveBeenCalledTimes(1)
  expect(dispose).toHaveBeenCalledTimes(1)
})

describe('a connection whose resource is unsaved', () => {
  const by = { type: 'user' as const, id: 'alice', name: 'Alice' }
  const creation = (accepted: boolean) => ({
    type: 'action', id: 12, gatekeeperId: 5, chatId: 1, state: 'pending', creation: true,
    resourceTitle: 'Trip notes', createdAt: new Date(0),
    description: { title: 'Create Trip notes', description: '', implementsRevert: false },
    ...(accepted ? { accepted: { by, at: new Date(0), autoApproved: false } } : {}),
  }) as unknown as ActionLogEntry
  const gadget = {
    getId: async () => 3,
    getTitle: async () => 'Triage',
    listBindings: async () => [{ name: 'NOTES', target: 5, resourceTitle: 'Trip notes' }],
  }

  it('offers saving it to an account once the chat that created it is accepted', async () => {
    const { overseer } = workspace(false, [creation(true)])
    await renderConnections(overseer, { gadget })
    await act(async () => {})

    expect(document.body.textContent).toContain('Unsaved')
    const save = [...document.querySelectorAll('button')]
      .find(button => button.textContent === 'Save to account')
    await act(async () => save!.click())
    expect(creationModal.gatekeeperId).toBe(5)
  })

  it('only says so while the chat that created it is still to be accepted', async () => {
    const { overseer } = workspace(false, [creation(false)])
    await renderConnections(overseer, { gadget })
    await act(async () => {})

    expect(document.body.textContent).toContain('Unsaved')
    expect(document.body.textContent).not.toContain('Save to account')
  })
})

it('unbinds the admin connection from the gadget by name when its binding is deleted, removing no connection', async () => {
  const removed: number[] = []
  const unbind = vi.fn<(name: string) => Promise<void>>(async () => {})
  const { overseer } = workspace()
  Object.assign(overseer, {
    getGatekeeperById: (id: number) => Object.assign(Promise.resolve(), {
      remove: async () => { removed.push(id) },
      [Symbol.dispose]: () => {},
    }),
  })
  const gadget = {
    getId: async () => 'triage',
    getTitle: async () => 'Triage',
    listBindings: async () => [
      { name: 'ADMIN', target: 3, resourceTitle: 'Deployment admin', chatId: 1, kind: 'admin' },
    ],
    unbind,
  }
  await renderConnections(overseer, { gadget, chatId: 1 })
  const click = async (button: Element | undefined) => {
    if (!button) throw new Error('No such button')
    await act(async () => { (button as HTMLElement).click() })
  }

  await click(document.querySelector('button[aria-label="Delete connection"]') ?? undefined)
  expect(document.body.textContent).toContain('The binding ADMIN will be removed from this gadget.')
  await click([...document.querySelectorAll('button')].find(b => b.textContent?.trim() === 'Delete'))
  expect(unbind).toHaveBeenCalledExactlyOnceWith('ADMIN')
  expect(removed).toEqual([])
})

it('offers an agent spawner every binding of the gadget, the admin connection among them', async () => {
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
      .toEqual(['GADGET', 'ADMIN', 'LLM', 'DOCS'])
})
