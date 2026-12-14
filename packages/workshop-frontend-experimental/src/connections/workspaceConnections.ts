import { ADMIN_CONNECTION_ID, type AgentSpawnerInfo, type GatekeeperVendorInfo, type ObserverBindingNeed } from '@gadgets/workshop-shared/api'

/**
 * One of the connections a workspace has, whatever it is bound to: a service's resource, the
 * deployment's admin connection, or an agent.
 */
export type WorkspaceConnection = {
  /** Its id in the workspace, which is what a gadget is bound to and what an agent is given. */
  id: number
  /** What it reaches, as the workspace calls it: a repository, a mailbox, an agent's name. */
  title: string
  kind: 'service' | 'admin' | 'agent'
  /** The service it goes through. Absent for the admin connection and for an agent. */
  vendorId?: string
  /** Where what it reaches is at its service, where the workspace knows (`ObserverBindingNeed.resourceUrl`). */
  url?: string
  /** That service as it is drawn, where the deployment still offers it: its name and logo. */
  service?: { name: string; logoUrl?: string; color?: string }
  /** The model an agent thinks with, by name; absent where it runs none. */
  model?: string
}

/** The part of a workspace's Overseer its connections are read from. */
export type ConnectionsOverseer = {
  listObserverRequirements(grant: 'workspace'): Promise<ObserverBindingNeed[]>
  listAgentSpawners(): Promise<AgentSpawnerInfo[]>
}

/**
 * A workspace's connections, from what whoever joins it has to confirm an account for
 * (`listObserverRequirements('workspace')`: every service's resource it has, and the admin
 * connection, in the order they were made) and its agents (`listAgentSpawners()`), each service's
 * drawn as the deployment names it (`vendors`). Left out are those the deployment provides to
 * every chat (`ambient`), which nothing has to be given, and a model, which nothing lists: one is
 * made anew for whatever is given it.
 */
export const workspaceConnectionsOf = (
  needs: readonly ObserverBindingNeed[],
  spawners: readonly AgentSpawnerInfo[],
  vendors: readonly GatekeeperVendorInfo[] = [],
): WorkspaceConnection[] => {
  const services = new Map(vendors.map(({ id, description }) => [id, { name: description.displayName || id, logoUrl: description.logo?.url, color: description.color }]))
  return [
    ...needs.filter(({ ambient }) => !ambient).map(({ gatekeeperId, vendorId, resourceTitle, resourceUrl }): WorkspaceConnection => {
      if (vendorId === ADMIN_CONNECTION_ID) return { id: gatekeeperId, title: resourceTitle || 'Deployment admin', kind: 'admin' }
      const service = services.get(vendorId)
      return { id: gatekeeperId, title: resourceTitle, kind: 'service', vendorId, ...(resourceUrl ? { url: resourceUrl } : {}), ...(service ? { service } : {}) }
    }),
    ...spawners.map(({ id, config, modelName }): WorkspaceConnection => ({ id, title: config.displayName, kind: 'agent', ...(modelName ? { model: modelName } : {}) })),
  ]
}

/**
 * Reads a workspace's connections (`workspaceConnectionsOf`), rejecting where either half cannot
 * be read. The deployment's services (`listVendors`) only say how each is drawn: where they cannot
 * be read the connections are listed without.
 */
export const readWorkspaceConnections = async (
  overseer: ConnectionsOverseer,
  listVendors: () => Promise<GatekeeperVendorInfo[]> = async () => [],
): Promise<WorkspaceConnection[]> => {
  const [needs, spawners, vendors] = await Promise.all([
    overseer.listObserverRequirements('workspace'),
    overseer.listAgentSpawners(),
    Promise.resolve().then(listVendors).catch(() => []),
  ])
  return workspaceConnectionsOf(needs, spawners, vendors)
}
