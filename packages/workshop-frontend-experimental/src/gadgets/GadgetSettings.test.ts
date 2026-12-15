import { describe, expect, it, vi } from 'vitest'
import { createGatekeeperError, createOpenWorkspaceError, GATEKEEPER_ERROR_CODES, OPEN_WORKSPACE_ERROR_CODES, type AgentSpawnerInfo, type GatekeeperCreationSpec, type WorkpiecesSubscriber } from '@gadgets/workshop-shared/api'
import { agentEnvProblem, bindingNameProblem, boundConnections, buildAgentEnvRows, describeBinding, freeBindingName, GadgetSettings, groupBindings, InvalidBindingName, type GadgetSummary, type SettingsGadget, type SettingsOverseer } from './GadgetSettings'

const summary = (title: string, id = 7): GadgetSummary => ({ id, type: 'gadget', title })

const SPAWNERS: AgentSpawnerInfo[] = [{
  id: 4,
  config: { displayName: 'Triage', modelId: 'sonnet' },
  modelName: 'Claude Sonnet',
  bindings: [{ gadgetId: 7, name: 'TRIAGE' }],
  env: [{ name: 'GITHUB', target: 3, targetTitle: 'cloudflare/gadgets' }],
}]
const MODEL: GatekeeperCreationSpec = { type: 'aiModel', modelId: 'haiku', provider: 'anthropic', modelName: 'Claude Haiku' }
const SERVICE_SPEC: GatekeeperCreationSpec = {
  type: 'gatekeeper',
  vendorId: 'github',
  resourceUrl: 'https://github.com/cloudflare/gadgets',
  resourceTypeId: 'repository',
  typeUrlPattern: 'https://github.com/:owner/:repo',
}

const fakeWorkspace = ({ subscribe }: { subscribe?: () => Promise<Disposable> } = {}) => {
  let subscriber: WorkpiecesSubscriber | undefined
  const broken: Array<(error: unknown) => void> = []
  const gadget = {
    setTitle: vi.fn<SettingsGadget['setTitle']>(async () => {}),
    remove: vi.fn<SettingsGadget['remove']>(async () => {}),
    listBindings: vi.fn<SettingsGadget['listBindings']>(async () => [
      { name: 'GITHUB', target: 3, resourceTitle: 'cloudflare/gadgets', vendorId: 'github', kind: 'gatekeeper' },
      { name: 'TRIAGE', target: 4, resourceTitle: 'Triage', kind: 'agentSpawner' },
      { name: 'LLM', target: 5, resourceTitle: 'Claude Haiku', kind: 'aiModel' },
    ]),
    bindWithSuggestedName: vi.fn<SettingsGadget['bindWithSuggestedName']>(async () => 'CALENDAR'),
    rebind: vi.fn<SettingsGadget['rebind']>(async () => {}),
    rebindToGatekeeper: vi.fn<SettingsGadget['rebindToGatekeeper']>(async () => {}),
    unbind: vi.fn<SettingsGadget['unbind']>(async () => {}),
    renameBinding: vi.fn<SettingsGadget['renameBinding']>(async () => {}),
    [Symbol.dispose]: vi.fn<() => void>(),
  }
  const gatekeepers: Array<{ id: number; dispose: () => void }> = []
  const minted: Array<{ modelId: string; remove: () => Promise<void>; dispose: () => void }> = []
  const overseer: SettingsOverseer = {
    getGadget: vi.fn<SettingsOverseer['getGadget']>(() => gadget),
    getGatekeeperById: vi.fn<SettingsOverseer['getGatekeeperById']>((id) => {
      const dispose = vi.fn<() => void>()
      gatekeepers.push({ id, dispose })
      return {
        getCreationSpec: async () => (id === 3 ? SERVICE_SPEC : MODEL),
        getCreatedAccountId: async () => (id === 3 ? 9 : null),
        [Symbol.dispose]: dispose,
      }
    }),
    listAgentSpawners: vi.fn<SettingsOverseer['listAgentSpawners']>(async () => SPAWNERS),
    updateAgentSpawner: vi.fn<SettingsOverseer['updateAgentSpawner']>(async () => {}),
    listHooks: vi.fn<SettingsOverseer['listHooks']>(async () => []),
    newAiModelGatekeeper: vi.fn<SettingsOverseer['newAiModelGatekeeper']>((modelId) => {
      const remove = vi.fn<() => Promise<void>>(async () => {})
      const dispose = vi.fn<() => void>()
      minted.push({ modelId, remove, dispose })
      return { getId: async () => 40 + minted.length, remove, [Symbol.dispose]: dispose }
    }),
    subscribeToWorkpieces: vi.fn<SettingsOverseer['subscribeToWorkpieces']>(subscribe ?? (async (given) => {
      subscriber = given
      return { [Symbol.dispose]: () => {} }
    })),
    onRpcBroken: (callback) => void broken.push(callback),
    [Symbol.dispose]: vi.fn<() => void>(),
  }
  return { overseer, gadget, gatekeepers, minted, server: () => subscriber!, breaks: () => broken.forEach((callback) => callback(new Error('reset'))) }
}

describe('describeBinding', () => {
  const binding = { name: 'X', target: 4, resourceTitle: 'X' }
  it('says an agent and its model, a model, and a service apart, by what each reaches', () => {
    expect(describeBinding({ ...binding, kind: 'agentSpawner' }, { spawners: SPAWNERS })).toEqual({
      ...binding,
      kind: 'agent',
      model: 'Claude Sonnet',
      agentConfig: { displayName: 'Triage', modelId: 'sonnet', env: [{ name: 'GITHUB', target: 3, targetTitle: 'cloudflare/gadgets' }] },
    })
    expect(describeBinding({ ...binding, kind: 'aiModel' }, { spec: MODEL })).toEqual({ ...binding, kind: 'model', model: 'Claude Haiku', modelId: 'haiku', modelKind: 'language' })
    expect(describeBinding({ ...binding, kind: 'aiModel' }, { spec: { type: 'aiModel', modelId: 'clef', provider: 'cloudflare', modelName: '@cf/cloudflare/clef' } })).toEqual({ ...binding, kind: 'model', model: '@cf/cloudflare/clef', modelId: 'clef', modelKind: 'decision' })
    expect(describeBinding({ ...binding, vendorId: 'google', kind: 'gatekeeper' })).toEqual({ ...binding, vendorId: 'google', kind: 'service' })
    expect(describeBinding({ ...binding, kind: 'ambient' })).toEqual({ ...binding, kind: 'service', ambient: true })
    // One whose kind is not recorded says what its title says.
    expect(describeBinding(binding)).toEqual({ ...binding, kind: 'service' })
  })

  it('names no model for an agent that runs none, or whose spawner is not listed', () => {
    const none: AgentSpawnerInfo = { id: 4, config: { displayName: 'Inbox', modelId: null }, bindings: [] }
    expect(describeBinding({ ...binding, kind: 'agentSpawner' }, { spawners: [none] })).toEqual({
      ...binding,
      kind: 'agent',
      agentConfig: { displayName: 'Inbox', modelId: null, env: [] },
    })
    expect(describeBinding({ ...binding, kind: 'agentSpawner' })).toEqual({ ...binding, kind: 'agent' })
  })
})

describe('groupBindings', () => {
  it('lists the agents apart from what it reaches, a model among the latter', () => {
    const service = describeBinding({ name: 'A', target: 1, resourceTitle: 'A', vendorId: 'github' })
    const agent = describeBinding({ name: 'B', target: 4, resourceTitle: 'B', kind: 'agentSpawner' }, { spawners: SPAWNERS })
    const model = describeBinding({ name: 'C', target: 3, resourceTitle: 'C', kind: 'aiModel' }, { spec: MODEL })
    expect(groupBindings([agent, service, model])).toEqual({ connections: [service, model], agents: [agent] })
  })
})

describe('boundConnections', () => {
  it('is each connection it reaches, by the name its code has it and its service as it is drawn', () => {
    const github = { name: 'GitHub', logoUrl: '/github.svg' }
    expect(boundConnections([
      { name: 'REPO', target: 3, resourceTitle: 'cloudflare/gadgets', vendorId: 'github', kind: 'service' },
      { name: 'CRM', target: 8, resourceTitle: '', vendorId: 'gone', kind: 'service' },
      { name: 'LLM', target: 5, resourceTitle: 'Claude Haiku', kind: 'model', model: 'claude-haiku', modelId: 'haiku' },
      { name: 'TRIAGE', target: 4, resourceTitle: 'Triage', kind: 'agent' },
    ], new Map([['github', github]]))).toEqual([
      { id: 3, name: 'REPO', title: 'cloudflare/gadgets', kind: 'service', service: github },
      // One whose service is no longer offered, and that says nothing of what it reaches, is still listed.
      { id: 8, name: 'CRM', title: 'CRM', kind: 'service' },
      { id: 5, name: 'LLM', title: 'Claude Haiku', kind: 'model' },
      { id: 4, name: 'TRIAGE', title: 'Triage', kind: 'agent' },
    ])
  })

  it('leaves out what still waits in a chat', () => {
    expect(boundConnections([{ name: 'CALENDAR', target: 9, resourceTitle: 'Team calendar', vendorId: 'google', kind: 'service', chatId: 12 }], new Map())).toEqual([])
  })
})

describe('bindingNameProblem', () => {
  it('takes a name code can reach it by that the gadget has no other by', () => {
    expect(bindingNameProblem('CALENDAR', ['GITHUB'])).toBeUndefined()
    expect(bindingNameProblem('team_calendar2', [])).toBeUndefined()
  })

  it('says why it refuses one, without naming the name again', () => {
    expect(bindingNameProblem('', [])).toBe('It needs a name.')
    expect(bindingNameProblem('2FA', [])).toBe('Binding names must be JavaScript identifiers (letters, digits, and \'_\', not starting with a digit).')
    expect(bindingNameProblem('MY-CALENDAR', [])).toMatch(/^Binding names must be JavaScript identifiers/)
    expect(bindingNameProblem('class', [])).toBe('This is a reserved word in JavaScript.')
    expect(bindingNameProblem('constructor', [])).toBe('This name collides with a built-in object property.')
    expect(bindingNameProblem('GITHUB', ['GITHUB'])).toBe('It already has env.GITHUB. Choose another name.')
    // The server refuses these to a new binding and to a rename, whatever the gadget has.
    expect(bindingNameProblem('GIT', [])).toMatch(/reserved/)
    expect(bindingNameProblem('EARLIER_MESSAGES', [])).toMatch(/reserved/)
  })
})

describe('freeBindingName', () => {
  it('takes the name where it is free, else the first numbered one that is', () => {
    expect(freeBindingName('LLM', ['GITHUB'])).toBe('LLM')
    expect(freeBindingName('LLM', ['LLM', 'LLM_2', 'LLM_4'])).toBe('LLM_3')
  })
})

const readyWorkspace = async () => {
  const workspace = fakeWorkspace()
  const settings = new GadgetSettings(() => workspace.overseer, 7)
  settings.start()
  await vi.waitFor(() => expect(workspace.overseer.subscribeToWorkpieces).toHaveBeenCalled())
  workspace.server().entry(summary('Todo'))
  await vi.waitFor(() => {
    const snapshot = settings.getSnapshot()
    expect(snapshot.status === 'ready' && snapshot.bindings.status).toBe('ready')
  })
  return { ...workspace, settings }
}

describe('GadgetSettings', () => {
  it('shows the gadget as the workspace says, then what it is bound to, asking only a model’s connection which model it is', async () => {
    const { overseer, gatekeepers, server } = fakeWorkspace()
    const settings = new GadgetSettings(() => overseer, 7)
    settings.start()
    await vi.waitFor(() => expect(overseer.subscribeToWorkpieces).toHaveBeenCalled())
    server().entry(summary('Other', 8))
    expect(settings.getSnapshot().status).toBe('loading')
    server().entry(summary('Todo'))
    server().ready()
    await vi.waitFor(() => {
      const snapshot = settings.getSnapshot()
      if (snapshot.status !== 'ready' || snapshot.bindings.status !== 'ready') throw new Error('not yet')
      expect(snapshot.gadget.title).toBe('Todo')
      expect(snapshot.bindings.items.map(({ name, kind, model }) => [name, kind, model])).toEqual([['GITHUB', 'service', undefined], ['TRIAGE', 'agent', 'Claude Sonnet'], ['LLM', 'model', 'Claude Haiku']])
    })
    expect(gatekeepers.map(({ id }) => id)).toEqual([5])
    expect(gatekeepers[0].dispose).toHaveBeenCalled()
    expect(overseer.listAgentSpawners).toHaveBeenCalledTimes(1)

    // A new title, from anywhere, keeps the list.
    server().entry(summary('Today'))
    const after = settings.getSnapshot()
    expect(after.status === 'ready' && [after.gadget.title, after.bindings.status]).toEqual(['Today', 'ready'])
  })

  it('is gone when the workspace has no such gadget, or it is deleted', async () => {
    const { overseer, server } = fakeWorkspace()
    const settings = new GadgetSettings(() => overseer, 7)
    settings.start()
    await vi.waitFor(() => expect(overseer.subscribeToWorkpieces).toHaveBeenCalled())
    server().ready()
    expect(settings.getSnapshot().status).toBe('gone')

    const second = fakeWorkspace()
    const deleted = new GadgetSettings(() => second.overseer, 7)
    deleted.start()
    await vi.waitFor(() => expect(second.overseer.subscribeToWorkpieces).toHaveBeenCalled())
    second.server().entry(summary('Todo'))
    second.server().ready()
    second.server().removed(7)
    expect(deleted.getSnapshot().status).toBe('gone')
  })

  it('tells a workspace the viewer has no access to from one that could not be opened', async () => {
    const denied = fakeWorkspace({ subscribe: () => Promise.reject(createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied)) })
    const settings = new GadgetSettings(() => denied.overseer, 7)
    settings.start()
    await vi.waitFor(() => expect(settings.getSnapshot().status).toBe('denied'))

    const failing = fakeWorkspace({ subscribe: () => Promise.reject(new Error('Network down')) })
    const other = new GadgetSettings(() => failing.overseer, 7)
    other.start()
    await vi.waitFor(() => expect(other.getSnapshot()).toEqual({ status: 'failed', message: 'Network down' }))
  })

  it('says nothing failed while the app’s connection is down', async () => {
    const failing = fakeWorkspace({ subscribe: () => Promise.reject(new Error('Network down')) })
    const settings = new GadgetSettings(() => failing.overseer, 7, { connection: { down: true } })
    settings.start()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(settings.getSnapshot().status).toBe('loading')
  })

  it('reads what it is bound to again after unbinding', async () => {
    const { overseer, gadget, server } = fakeWorkspace()
    const settings = new GadgetSettings(() => overseer, 7)
    settings.start()
    await vi.waitFor(() => expect(overseer.subscribeToWorkpieces).toHaveBeenCalled())
    server().entry(summary('Todo'))
    await settings.unbind('GITHUB')
    expect(gadget.unbind).toHaveBeenCalledWith('GITHUB')
    expect(gadget.listBindings).toHaveBeenCalledTimes(2)
  })

  it('renames a binding and reads them again, refusing a name it cannot have without asking', async () => {
    const { overseer, gadget, server } = fakeWorkspace()
    const settings = new GadgetSettings(() => overseer, 7)
    settings.start()
    await vi.waitFor(() => expect(overseer.subscribeToWorkpieces).toHaveBeenCalled())
    server().entry(summary('Todo'))
    await vi.waitFor(() => {
      const snapshot = settings.getSnapshot()
      expect(snapshot.status === 'ready' && snapshot.bindings.status).toBe('ready')
    })

    await expect(settings.renameBinding('GITHUB', 'TRIAGE')).rejects.toThrow(InvalidBindingName)
    await expect(settings.renameBinding('GITHUB', 'my repo')).rejects.toThrow(InvalidBindingName)
    await expect(settings.renameBinding('GITHUB', 'EARLIER_MESSAGES')).rejects.toThrow(InvalidBindingName)
    expect(gadget.renameBinding).not.toHaveBeenCalled()

    await settings.renameBinding('GITHUB', 'REPO')
    expect(gadget.renameBinding).toHaveBeenCalledWith('GITHUB', 'REPO')
    expect(gadget.listBindings).toHaveBeenCalledTimes(2)

    // What the server refuses is said as it said it.
    gadget.renameBinding.mockRejectedValueOnce(new Error('Binding name is reserved'))
    const refused = settings.renameBinding('TRIAGE', 'GADGET')
    await expect(refused).rejects.toThrow('Binding name is reserved')
    await expect(refused).rejects.not.toBeInstanceOf(InvalidBindingName)
  })

  it('changes a model under the same name in one step, from the target it read', async () => {
    const { settings, gadget, minted } = await readyWorkspace()
    await settings.changeModel('LLM', 'haiku')
    expect(minted).toEqual([])

    await settings.changeModel('LLM', 'sonnet')
    expect(gadget.rebind).toHaveBeenCalledWith('LLM', 5, 41)

    // When an explicit expectedTarget is captured at dialog open, passing it preserves the CAS
    // check even if another tab already refreshed the binding to a newer target.
    await settings.changeModel('LLM', 'opus', 2)
    expect(gadget.rebind).toHaveBeenCalledWith('LLM', 2, 42)

    // What the server refuses, such as a binding changed meanwhile, is said as it said it,
    // and the newly minted model connection is removed rather than left orphaned.
    gadget.rebind.mockRejectedValueOnce(new Error('The binding LLM has changed since it was read.'))
    await expect(settings.changeModel('LLM', 'opus')).rejects.toThrow('changed since it was read')
    expect(minted[0].remove).not.toHaveBeenCalled()
    expect(minted[1].remove).not.toHaveBeenCalled()
    expect(minted[2].remove).toHaveBeenCalledTimes(1)
    expect(minted[2].dispose).toHaveBeenCalledTimes(1)
    await expect(settings.changeModel('NOPE', 'opus')).rejects.toThrow('It no longer has env.NOPE.')
  })

  it('binds one of the workspace’s connections under the name it suggests, and reads what it is bound to again', async () => {
    const { settings, gadget } = await readyWorkspace()
    await settings.bind(9)
    expect(gadget.bindWithSuggestedName).toHaveBeenCalledWith(9)
    expect(gadget.listBindings).toHaveBeenCalledTimes(2)

    // What the server refuses is said as it said it, and is not asked again.
    gadget.bindWithSuggestedName.mockRejectedValueOnce(new Error('No such gatekeeper id: 12'))
    await expect(settings.bind(12)).rejects.toThrow('No such gatekeeper id: 12')
    expect(gadget.bindWithSuggestedName).toHaveBeenCalledTimes(2)
  })

  it('binds a connection refused until the workspace restarts once the workspace is back', async () => {
    const first = fakeWorkspace()
    const second = fakeWorkspace()
    const open = vi.fn<() => SettingsOverseer>().mockReturnValueOnce(first.overseer).mockReturnValueOnce(second.overseer)
    const settings = new GadgetSettings(open, 7)
    settings.start()
    first.gadget.bindWithSuggestedName.mockRejectedValueOnce(createGatekeeperError(GATEKEEPER_ERROR_CODES.pendingRestart))
    let bound = false
    const binding = settings.bind(9).then(() => { bound = true })
    await vi.waitFor(() => expect(first.gadget.bindWithSuggestedName).toHaveBeenCalledWith(9))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(bound).toBe(false)

    // A new connection opens the workspace again, which is asked then.
    settings.restart()
    await binding
    expect(second.gadget.bindWithSuggestedName).toHaveBeenCalledWith(9)
  })

  it('binds a connection whose asking was lost with the workspace once it is back, and says a second refusal', async () => {
    const first = fakeWorkspace()
    const second = fakeWorkspace()
    const open = vi.fn<() => SettingsOverseer>().mockReturnValueOnce(first.overseer).mockReturnValueOnce(second.overseer)
    const settings = new GadgetSettings(open, 7, { connection: { down: true } })
    settings.start()
    // The workspace says it is lost before what was on its way to it fails, as a dropped connection does.
    const asked = Promise.withResolvers<string>()
    first.gadget.bindWithSuggestedName.mockImplementationOnce(() => asked.promise)
    const binding = settings.bind(9)
    first.breaks()
    asked.reject(new Error('Peer closed WebSocket'))
    second.gadget.bindWithSuggestedName.mockRejectedValueOnce(new Error('This account does not support it.'))
    await new Promise((resolve) => setTimeout(resolve, 0))
    settings.restart()
    await expect(binding).rejects.toThrow('This account does not support it.')
    expect(second.gadget.bindWithSuggestedName).toHaveBeenCalledTimes(1)
  })

  it('asks again at once of a workspace opened again while the asking was on its way', async () => {
    const first = fakeWorkspace()
    const second = fakeWorkspace()
    const open = vi.fn<() => SettingsOverseer>().mockReturnValueOnce(first.overseer).mockReturnValueOnce(second.overseer)
    const settings = new GadgetSettings(open, 7)
    settings.start()
    const asked = Promise.withResolvers<string>()
    first.gadget.bindWithSuggestedName.mockImplementationOnce(() => asked.promise)
    const binding = settings.bind(9)
    settings.restart()
    asked.reject(new Error('Peer closed WebSocket'))
    await binding
    expect(second.gadget.bindWithSuggestedName).toHaveBeenCalledWith(9)
  })

  it('says a connection was not added when its settings are closed while it waits', async () => {
    const { overseer, gadget } = fakeWorkspace()
    const settings = new GadgetSettings(() => overseer, 7)
    settings.start()
    gadget.bindWithSuggestedName.mockRejectedValueOnce(createGatekeeperError(GATEKEEPER_ERROR_CODES.pendingRestart))
    const binding = settings.bind(9)
    await new Promise((resolve) => setTimeout(resolve, 0))
    settings.stop()
    await expect(binding).rejects.toThrow('closed before it was added')
  })

  it('reads edit info and rebinds a service connection atomically, reporting hooks on the old target', async () => {
    const { settings, overseer, gadget } = await readyWorkspace()
    vi.mocked(overseer.listHooks).mockResolvedValueOnce([
      { id: 1, gatekeeperId: 3, gadgetId: 7, resourceTitle: 'cloudflare/gadgets', enabled: true, description: { title: 'Push', description: '' } },
      { id: 2, gatekeeperId: 3, gadgetId: 99, resourceTitle: 'cloudflare/gadgets', enabled: true, description: { title: 'Other gadget', description: '' } },
    ])
    const info = await settings.readServiceEditInfo('GITHUB')
    expect(info).toMatchObject({
      vendorId: 'github',
      resourceTypeId: 'repository',
      typeUrlPattern: 'https://github.com/:owner/:repo',
      resourceUrl: 'https://github.com/cloudflare/gadgets',
      accountId: 9,
      hookCount: 1,
    })

    await settings.rebindService('GITHUB', 3, 9, 'https://github.com/cloudflare/workers-sdk')
    expect(gadget.rebindToGatekeeper).toHaveBeenCalledWith('GITHUB', 3, 9, 'https://github.com/cloudflare/workers-sdk')
    expect(gadget.listBindings).toHaveBeenCalledTimes(2)
  })

  it('updates an agent spawner in place and refreshes bindings', async () => {
    const { settings, overseer, gadget, server } = await readyWorkspace()
    await settings.updateAgent(4, { displayName: 'Triage v2', modelId: 'haiku', env: { GITHUB: 3 } })
    expect(overseer.updateAgentSpawner).toHaveBeenCalledWith(4, { displayName: 'Triage v2', modelId: 'haiku', env: { GITHUB: 3 } })
    expect(gadget.listBindings).toHaveBeenCalledTimes(2)

    // Subsequent workpiece notifications (e.g. from another tab editing a bound agent) refresh bindings too.
    vi.mocked(overseer.listAgentSpawners).mockResolvedValueOnce([
      { id: 4, config: { displayName: 'Triage v3', modelId: 'haiku' }, modelName: 'Claude Haiku', bindings: [], env: [] },
    ])
    server().entry(summary('Todo'))
    await vi.waitFor(() => {
      const snapshot = settings.getSnapshot()
      if (snapshot.status !== 'ready' || snapshot.bindings.status !== 'ready') throw new Error('not ready')
      expect(snapshot.bindings.items.find((b) => b.name === 'TRIAGE')?.agentConfig?.displayName).toBe('Triage v3')
    })
  })

  it('merges current agent env with gadget candidates and validates env names', () => {
    const rows = buildAgentEnvRows(
      { id: 7, title: 'Todo' },
      [
        { name: 'GITHUB', target: 3, resourceTitle: 'cloudflare/gadgets', vendorId: 'github', kind: 'service' },
        { name: 'TRIAGE', target: 4, resourceTitle: 'Triage', kind: 'agent' },
        { name: 'LLM', target: 5, resourceTitle: 'Claude Haiku', kind: 'model' },
      ],
      4,
      [{ name: 'REPO', target: 3, targetTitle: 'cloudflare/gadgets' }],
    )
    expect(rows).toEqual([
      { target: 3, targetTitle: 'cloudflare/gadgets', name: 'REPO', enabled: true },
      { target: 7, targetTitle: 'Todo (this gadget)', name: 'GADGET', enabled: false },
      { target: 5, targetTitle: 'Claude Haiku', name: 'LLM', enabled: false },
    ])
    expect(agentEnvProblem(rows, [])).toBeUndefined()
    expect(agentEnvProblem([
      { target: 3, targetTitle: 'X', name: 'REPO', enabled: true },
      { target: 5, targetTitle: 'Y', name: 'REPO', enabled: true },
    ], [])).toMatch(/both named "REPO"/)
    // The server keeps a reserved name for an entry the agent already has, as it was, and for no
    // other: not one added, pointed elsewhere, or still waiting in a chat.
    for (const name of ['GIT', 'EARLIER_MESSAGES']) {
      const row = { target: 3, targetTitle: 'X', name, enabled: true }
      expect(agentEnvProblem([row], [{ name, target: 3, targetTitle: 'X' }])).toBeUndefined()
      expect(agentEnvProblem([row], [])).toMatch(/reserved/)
      expect(agentEnvProblem([row], [{ name, target: 5, targetTitle: 'Y' }])).toMatch(/reserved/)
      expect(agentEnvProblem([row], [{ name, target: 3, targetTitle: 'X', chatId: 1 }])).toMatch(/reserved/)
    }
  })

  it('renames and deletes through its client, and says so while it is still loading', async () => {
    const { overseer, gadget, server } = fakeWorkspace()
    const settings = new GadgetSettings(() => overseer, 7)
    await expect(settings.rename('Today')).rejects.toThrow('still loading')
    settings.start()
    await vi.waitFor(() => expect(overseer.subscribeToWorkpieces).toHaveBeenCalled())
    server().entry(summary('Todo'))
    await settings.rename('Today')
    await settings.remove()
    expect(gadget.setTitle).toHaveBeenCalledWith('Today')
    expect(gadget.remove).toHaveBeenCalled()
  })

  it('opens the workspace again once it restarted, and lets the old one go', async () => {
    vi.useFakeTimers()
    try {
      const first = fakeWorkspace()
      const second = fakeWorkspace()
      const open = vi.fn<() => SettingsOverseer>().mockReturnValueOnce(first.overseer).mockReturnValueOnce(second.overseer)
      const settings = new GadgetSettings(open, 7)
      settings.start()
      first.breaks()
      await vi.advanceTimersByTimeAsync(1000)
      expect(open).toHaveBeenCalledTimes(2)
      expect(first.overseer[Symbol.dispose]).toHaveBeenCalled()
    } finally {
      vi.useRealTimers()
    }
  })
})
