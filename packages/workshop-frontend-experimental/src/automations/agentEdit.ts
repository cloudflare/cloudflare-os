import type { AgentSpawnerInfo } from '@gadgets/workshop-shared/api'
import type { AgentEnvRow } from '@/blocks/EditAgentDialog'
import { agentAccessChoices } from '@/connections/agentAccess'
import type { WorkspaceConnection } from '@/connections/workspaceConnections'
import { buildAgentEnvRows, freeBindingName, type GadgetBinding } from '@/gadgets/GadgetSettings'
import type { AgentGadget } from './agents'

// What every run has by itself (its files), which nothing it is given can be named.
const OWN_NAMES = ['GIT']

/**
 * What an agent's runs can use, as editing it lists it, on its own page and in a gadget's
 * settings alike: what it is given now, on, then what else it could be, off until switched on.
 * Edited `beside` a gadget, that gadget and what it is bound to come first (`buildAgentEnvRows`);
 * then each gadget that starts it, as `GADGET`, and the rest of what its workspace has
 * (`connections`), less the agent itself, as an agent is its workspace's. Each once, by its id,
 * under a name none of the others has.
 */
export const agentEditRows = (
  spawner: Pick<AgentSpawnerInfo, 'id' | 'env'>,
  gadgets: readonly AgentGadget[],
  connections: readonly WorkspaceConnection[],
  beside?: { gadget: { id: number; title: string }; bindings: readonly GadgetBinding[] },
): AgentEnvRow[] => {
  const rows = buildAgentEnvRows(beside?.gadget, beside?.bindings ?? [], spawner.id, spawner.env ?? [])
  const taken = [...OWN_NAMES, ...rows.map(({ name }) => name)]
  const offered = (target: number) => target === spawner.id || rows.some((row) => row.target === target)
  const offer = (target: number, targetTitle: string, name: string) => {
    if (offered(target)) return
    const free = freeBindingName(name, taken)
    taken.push(free)
    rows.push({ target, targetTitle, name: free, enabled: false })
  }
  for (const { id, title } of gadgets) offer(id, title, 'GADGET')
  // Named as a new agent's would be, among those there are to offer.
  for (const { id, title, name } of agentAccessChoices({ connections: connections.filter((connection) => !offered(connection.id)) })) offer(id, title, name)
  return rows
}
