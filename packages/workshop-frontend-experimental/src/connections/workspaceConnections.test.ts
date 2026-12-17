import { describe, expect, it, vi } from 'vitest'
import { ADMIN_CONNECTION_ID, type AgentSpawnerInfo, type GatekeeperVendorInfo, type ObserverBindingNeed } from '@gadgets/workshop-shared/api'
import { acquireConnections } from './useWorkspaceConnections'
import { actionServiceOf, readWorkspaceConnections, workspaceConnectionsOf } from './workspaceConnections'

const NEEDS: ObserverBindingNeed[] = [
  { gatekeeperId: 3, vendorId: 'github', resourceTitle: 'cloudflare/gadgets', resourceUrl: 'https://github.com/cloudflare/gadgets' },
  { gatekeeperId: 4, vendorId: 'context', resourceTitle: 'Skills', ambient: true },
  { gatekeeperId: 5, vendorId: ADMIN_CONNECTION_ID, resourceTitle: 'Deployment admin' },
]
const SPAWNERS: AgentSpawnerInfo[] = [
  { id: 6, config: { displayName: 'Triage', modelId: 'sonnet' }, modelName: 'Claude Sonnet', bindings: [{ gadgetId: 7, name: 'TRIAGE' }] },
  { id: 8, config: { displayName: 'Inbox', modelId: null }, bindings: [] },
]
const GITHUB = { id: 'github', description: { displayName: 'GitHub', logo: { url: '/github.svg' }, color: '#000000' }, supportedResources: [] } as unknown as GatekeeperVendorInfo

describe('workspaceConnectionsOf', () => {
  it('lists each service’s resource, the admin connection and each agent, by its id in the workspace', () => {
    expect(workspaceConnectionsOf(NEEDS, SPAWNERS)).toEqual([
      { id: 3, title: 'cloudflare/gadgets', kind: 'service', vendorId: 'github', url: 'https://github.com/cloudflare/gadgets' },
      { id: 5, title: 'Deployment admin', kind: 'admin' },
      { id: 6, title: 'Triage', kind: 'agent', model: 'Claude Sonnet' },
      { id: 8, title: 'Inbox', kind: 'agent' },
    ])
  })

  it('leaves out what the deployment provides to every chat', () => {
    expect(workspaceConnectionsOf(NEEDS, []).map(({ id }) => id)).not.toContain(4)
  })

  it('draws a service’s as the deployment names it, where it still offers it', () => {
    expect(workspaceConnectionsOf(NEEDS, [], [GITHUB])[0]).toEqual({ id: 3, title: 'cloudflare/gadgets', kind: 'service', vendorId: 'github', url: 'https://github.com/cloudflare/gadgets', service: { name: 'GitHub', logoUrl: '/github.svg', color: '#000000' } })
  })

  it('resolves a resource-type icon by resourceTypeId without changing the vendor logo', () => {
    const google = {
      id: 'google',
      description: { displayName: 'Google', logo: { url: '/google.svg' } },
      supportedResources: [
        { id: 'google-doc', urlPattern: 'https://docs.google.com/document/d/:docId/*', title: 'Google Doc', description: '', icon: { url: 'data:image/svg+xml,%3Csvg/%3E' } },
      ],
    } as unknown as GatekeeperVendorInfo
    const needs: ObserverBindingNeed[] = [
      { gatekeeperId: 10, vendorId: 'google', resourceTitle: 'Q1 plan', resourceUrl: 'https://docs.google.com/document/d/abc/edit', resourceTypeId: 'google-doc' },
      { gatekeeperId: 11, vendorId: 'google', resourceTitle: 'Legacy doc', resourceUrl: 'https://docs.google.com/document/d/abc/edit' },
    ]
    const [typed, untyped] = workspaceConnectionsOf(needs, [], [google])
    expect(typed.service?.logoUrl).toBe('/google.svg')
    expect(typed.resourceIconUrl).toBe('data:image/svg+xml,%3Csvg/%3E')
    expect(actionServiceOf(typed)).toEqual({ name: 'Google', logoUrl: 'data:image/svg+xml,%3Csvg/%3E' })
    // Without resourceTypeId, falls back to vendor logo rather than matching the concrete URL as a pattern.
    expect(untyped.resourceIconUrl).toBeUndefined()
    expect(actionServiceOf(untyped)).toEqual({ name: 'Google', logoUrl: '/google.svg' })
  })
})

describe('readWorkspaceConnections', () => {
  it('asks for what the whole workspace has, and its agents', async () => {
    const asked: unknown[] = []
    const connections = await readWorkspaceConnections({
      listObserverRequirements: async (grant) => {
        asked.push(grant)
        return NEEDS
      },
      listAgentSpawners: async () => SPAWNERS,
    })
    expect(asked).toEqual(['workspace'])
    expect(connections.map(({ id }) => id)).toEqual([3, 5, 6, 8])
  })

  it('rejects where either cannot be read, rather than listing half', async () => {
    await expect(readWorkspaceConnections({
      listObserverRequirements: async () => NEEDS,
      listAgentSpawners: async () => {
        throw new Error('The workspace didn’t answer.')
      },
    })).rejects.toThrow('The workspace didn’t answer.')
  })

  it('lists them without their services’ names where the services cannot be read', async () => {
    const connections = await readWorkspaceConnections(
      { listObserverRequirements: async () => NEEDS, listAgentSpawners: async () => [] },
      async () => {
        throw new Error('offline')
      },
    )
    expect(connections).toEqual([{ id: 3, title: 'cloudflare/gadgets', kind: 'service', vendorId: 'github', url: 'https://github.com/cloudflare/gadgets' }, { id: 5, title: 'Deployment admin', kind: 'admin' }])
  })
})

describe('acquireConnections', () => {
  it('shares an in-flight read across concurrent callers but reads afresh after settling', async () => {
    let calls = 0
    const deferred = Promise.withResolvers<ObserverBindingNeed[]>()
    const api = {
      openWorkspace: vi.fn<() => {
        listObserverRequirements: () => Promise<ObserverBindingNeed[]>
        listAgentSpawners: () => Promise<AgentSpawnerInfo[]>
        [Symbol.dispose]: () => void
      }>(() => {
        const call = ++calls
        return {
          listObserverRequirements: () => (call === 1
            ? deferred.promise
            : Promise.resolve([
              ...NEEDS,
              { gatekeeperId: 9, vendorId: 'github', resourceTitle: 'new/repo', resourceUrl: 'https://github.com/new/repo' },
            ])),
          listAgentSpawners: async () => [],
          [Symbol.dispose]: vi.fn<() => void>(),
        }
      }),
      listGatekeeperVendors: vi.fn<() => Promise<GatekeeperVendorInfo[]>>(async () => [GITHUB]),
    }

    // Two concurrent mounts (e.g. chat library + ChatPane) share one RPC while in flight.
    const first = acquireConnections(api as never, 'ws-1', 0)
    const second = acquireConnections(api as never, 'ws-1', 0)
    expect(api.openWorkspace).toHaveBeenCalledTimes(1)
    expect(first.promise).toBe(second.promise)

    deferred.resolve(NEEDS)
    expect((await first.promise).map(({ id }) => id)).toEqual([3, 5])
    expect((await second.promise).map(({ id }) => id)).toEqual([3, 5])

    // Even while `first` stays mounted at revision 0, a dialog opening later reads afresh and sees
    // the connection added elsewhere.
    const reopened = acquireConnections(api as never, 'ws-1', 0)
    expect(api.openWorkspace).toHaveBeenCalledTimes(2)
    expect((await reopened.promise).map(({ id }) => id)).toEqual([3, 5, 9])

    first.release()
    second.release()
    reopened.release()
  })
})
