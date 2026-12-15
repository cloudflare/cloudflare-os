import { RESERVED_BINDING_NAMES } from '@gadgets/workshop-shared/api'
import type { AgentAccessChoice, AgentSetup } from '@/blocks/SetUpAgentDialog'
import { bindingNameProblem, freeBindingName } from '@/gadgets/GadgetSettings'
import type { WorkspaceConnection } from './workspaceConnections'

/** A service as a row draws it: its name, and its logo where it has one. */
export type ConnectionService = { name: string; logoUrl?: string; color?: string }

/** One of what a gadget is bound to, as much of it as adding to it uses. */
export type BoundConnection = {
  /** The connection's id in the workspace. */
  id: number
  /** The name the gadget's code knows it by. */
  name: string
  /** What it reaches, as the workspace calls it. */
  title: string
  kind: 'service' | 'agent' | 'model'
  service?: ConnectionService
}

/** The gadget a connection is added to, or an agent is made for, from its settings. */
export type ConnectionGadget = {
  id: number
  title?: string
  /** What it is bound to already; undefined until that is read. */
  bound?: readonly BoundConnection[]
  /** It still waits in a chat, whose it is until its changes are kept: no agent can be given it. */
  pending?: boolean
}

// The name the gadget an agent is made for is given by, as its own code has itself.
const GADGET_NAME = 'GADGET'

const WORDS: Record<WorkspaceConnection['kind'] | BoundConnection['kind'], string | undefined> = {
  service: undefined,
  admin: 'This deployment’s admin settings, and writes it can ask for',
  agent: 'Agent',
  model: 'AI model',
}

// A service's is drawn with its logo; anything else by what it is.
const drawnAs = (kind: WorkspaceConnection['kind'] | BoundConnection['kind'], service: ConnectionService | undefined) =>
  kind === 'service' ? (service ? { service } : {}) : { kind }

// The name one of the workspace's connections starts with, which no gadget has given it one: its
// service's, or what it is, as the code's names are written.
const startingName = ({ kind, vendorId }: WorkspaceConnection) => {
  const name = kind === 'admin' ? 'ADMIN' : kind === 'agent' ? 'AGENT' : (vendorId ?? '').replace(/[^A-Za-z0-9_]/g, '_').toUpperCase()
  return bindingNameProblem(name, []) ? 'CONNECTION' : name
}

/**
 * What a new agent can be given. Made for a gadget, as the old app's was: the gadget itself and
 * each thing it is bound to, by the names its own code has them, all given unless switched off,
 * so that its agents can do what it can. Then the rest of what the workspace has (`connections`),
 * left out unless switched on. Each once, by its id. What the gadget is bound to keeps the name
 * its code has, unless that is reserved (`RESERVED_BINDING_NAMES`); everything else starts under
 * a name that is free of those and of each other.
 */
export const agentAccessChoices = ({ gadget, connections = [] }: { gadget?: ConnectionGadget; connections?: readonly WorkspaceConnection[] }): AgentAccessChoice[] => {
  const choices: AgentAccessChoice[] = []
  const bound = gadget?.bound ?? []
  const taken = [...RESERVED_BINDING_NAMES, ...bound.map(({ name }) => name)]
  const add = (choice: Omit<AgentAccessChoice, 'name'>, name: string, keepsName = false) => {
    if (choices.some(({ id }) => id === choice.id)) return
    const free = keepsName ? name : freeBindingName(name, taken)
    if (!keepsName) taken.push(free)
    choices.push({ ...choice, name: free })
  }
  if (gadget && !gadget.pending) add({ id: gadget.id, title: gadget.title || 'This gadget', detail: 'This gadget', kind: 'app', given: true }, GADGET_NAME)
  for (const { id, name, title, kind, service } of bound) {
    add({ id, title, detail: service?.name ?? WORDS[kind], ...drawnAs(kind, service), given: true }, name, !RESERVED_BINDING_NAMES.includes(name))
  }
  for (const connection of connections) {
    const { id, title, kind, service, model } = connection
    add({ id, title, detail: kind === 'agent' && model ? `Agent · thinks with ${model}` : service?.name ?? WORDS[kind], ...drawnAs(kind, service) }, startingName(connection))
  }
  return choices
}

/**
 * Why an agent's runs could not know something by `name`, or nothing where they could: it is
 * reserved (`RESERVED_BINDING_NAMES`), it is not a name code can reach it by, or another thing it
 * is given has it (`taken`).
 */
export const accessNameProblem = (name: string, taken: readonly string[]) =>
  RESERVED_BINDING_NAMES.includes(name) ? `The name ${name} is reserved. Choose another name.` : bindingNameProblem(name, taken)

/** What an agent is made with (`AgentSpawnerConfig.env`): each thing it was given, by the name its runs know it by. */
export const agentEnv = (access: AgentSetup['access']): Record<string, number> => Object.fromEntries(access.map(({ id, name }) => [name, id]))
