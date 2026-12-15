import { describe, expect, it } from 'vitest'
import { ADMIN_CONNECTION_ID, type AgentSpawnerInfo, type GatekeeperVendorInfo, type ObserverBindingNeed } from '@gadgets/workshop-shared/api'
import { readWorkspaceConnections, workspaceConnectionsOf } from './workspaceConnections'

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
