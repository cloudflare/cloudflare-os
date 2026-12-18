import { RpcTarget } from 'capnweb'
import {
  GATEKEEPER_ERROR_CODES,
  getGatekeeperErrorCode,
  getOpenWorkspaceErrorCode,
  modelKind,
  OPEN_WORKSPACE_ERROR_CODES,
  RESERVED_BINDING_NAMES,
  type AgentSpawnerConfig,
  type AgentSpawnerEnvEntry,
  type AgentSpawnerInfo,
  type BoundHookInfo,
  type GadgetBindingInfo,
  type GadgetClient,
  type GadgetSummary,
  type GatekeeperCreationSpec,
  type ModelKind,
  type WorkpieceSummary,
  type WorkpiecesSubscriber,
  validateBindingName,
} from '@gadgets/workshop-shared/api'
import type { BoundConnection, ConnectionService } from '@/connections/agentAccess'
import type { AgentEnvRow } from '@/blocks/EditAgentDialog'

export type { GadgetSummary }

/**
 * One of what a gadget is bound to, with what it is: a service's resource, an agent the gadget
 * can start, or a model its code can call, each by the name its code knows it by (`env.NAME`).
 */
export type GadgetBinding = Omit<GadgetBindingInfo, 'kind'> & {
  kind: 'service' | 'agent' | 'model'
  /** True when the target is an auto-provisioned ambient singleton (not user-configurable). */
  ambient?: true
  /** The model an agent thinks with, or the model itself, by name; absent where it has none. */
  model?: string
  /** Which of the user's models a model is (`listModels()`), to name it as they know it and to change it. */
  modelId?: string
  /** Whether an AI model binding is a language or decision model (from its creation spec). */
  modelKind?: ModelKind
  /** Current configuration of an agent spawner, for editing it in place. */
  agentConfig?: { displayName: string; modelId: string | null; env: AgentSpawnerEnvEntry[] }
}

/** What editing a service connection binding needs to pre-populate the service's configurator. */
export type ServiceBindingEditInfo = {
  binding: GadgetBinding
  vendorId: string
  resourceTypeId?: string
  typeUrlPattern: string
  resourceUrl: string
  /** The creating user's connected account ID when the viewer is the creator. */
  accountId?: number
  /** Number of bound hooks waking this gadget through the current target. */
  hookCount: number
}

/** One of the lists a gadget's settings show, as far as it has got. */
export type Listed<T> = { status: 'loading' } | { status: 'ready'; items: T[] } | { status: 'failed'; message: string }

export type GadgetSettingsSnapshot =
  | { status: 'loading' }
  /** The viewer has no access to its workspace. */
  | { status: 'denied' }
  /** There is no such gadget, or it was deleted. */
  | { status: 'gone' }
  | { status: 'failed'; message: string }
  | {
      status: 'ready'
      gadget: GadgetSummary
      /** What it is bound to. */
      bindings: Listed<GadgetBinding>
    }

/** The part of a gadget the settings use, and the lease that must be disposed. */
export type SettingsGadget = Pick<GadgetClient, 'setTitle' | 'remove' | 'listBindings' | 'bindWithSuggestedName' | 'unbind' | 'renameBinding' | 'rebind' | 'rebindToGatekeeper'> & Disposable

/** The part of a connection the settings use, to inspect its creation spec and creator account. */
export type SettingsGatekeeper = {
  getCreationSpec(): Promise<GatekeeperCreationSpec>
  getCreatedAccountId(): Promise<number | null>
} & Disposable

/** The part of a workspace's Overseer the settings use, and the lease that must be disposed. */
export type SettingsOverseer = {
  getGadget(id: number): SettingsGadget
  getGatekeeperById(id: number): SettingsGatekeeper
  /** Its agent spawners, for the model and env of each of the gadget's agents. */
  listAgentSpawners(): Promise<AgentSpawnerInfo[]>
  /** Updates an existing agent spawner in place without changing its workpiece ID. */
  updateAgentSpawner(id: number, config: AgentSpawnerConfig): Promise<void>
  /** Lists bound hooks in the workspace, to warn when editing a connection that has hooks. */
  listHooks(): Promise<BoundHookInfo[]>
  /** A connection to one of the user's models, made in the workspace and bound to nothing yet. */
  newAiModelGatekeeper(modelId: string): { getId(): Promise<number>; remove(): Promise<void> } & Disposable
  subscribeToWorkpieces(subscriber: WorkpiecesSubscriber & RpcTarget): Promise<Disposable>
  /** Calls `callback` once the workspace can no longer be reached through this, such as when it restarted. */
  onRpcBroken(callback: (error: unknown) => void): void
} & Disposable

export type GadgetSettingsOptions = {
  /** The app's connection, which may be `down`: what fails meanwhile is not said, as `restart()` follows. */
  connection?: { readonly down: boolean }
}

// A connection asked to be bound, and what whoever asked is told of it.
type PendingBind = { target: number; resolve: () => void; reject: (error: unknown) => void }

const LOADING: GadgetSettingsSnapshot = { status: 'loading' }
// After the workspace was lost, how long until it is opened again.
const RETRY_DELAY = 1000
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const failed = (error: unknown) => ({ status: 'failed', message: messageOf(error) }) as const

/**
 * What a binding is, by what it reaches (`GadgetBindingInfo.kind`): an agent, with the model its
 * spawner thinks with (`spawners`, from `listAgentSpawners()`); a model, with which one (`spec`,
 * how its connection was made); or else a service's resource, or one whose kind is not recorded,
 * which its title says.
 */
export const describeBinding = (
  { kind, ...binding }: GadgetBindingInfo,
  { spawners = [], spec }: { spawners?: readonly AgentSpawnerInfo[]; spec?: GatekeeperCreationSpec } = {},
): GadgetBinding => {
  switch (kind) {
    case 'agentSpawner': {
      const spawner = spawners.find(({ id }) => id === binding.target)
      return {
        ...binding,
        kind: 'agent',
        ...(spawner?.modelName ? { model: spawner.modelName } : {}),
        ...(spawner ? { agentConfig: { displayName: spawner.config.displayName, modelId: spawner.config.modelId, env: spawner.env ?? [] } } : {}),
      }
    }
    case 'aiModel':
      return {
        ...binding,
        kind: 'model',
        ...(spec?.type === 'aiModel'
          ? { model: spec.modelName, modelId: spec.modelId, modelKind: modelKind(spec.provider, spec.modelName) }
          : {}),
      }
    case 'ambient':
      return { ...binding, kind: 'service', ambient: true }
    default:
      return { ...binding, kind: 'service' }
  }
}

/** Why a name was refused before it was asked for: what is said is the whole of it, for the user as it is. */
export class InvalidBindingName extends Error {}

/**
 * Why a binding cannot be renamed to `name`, or nothing where it can: it is blank, it is not a
 * name code can reach it by (`validateBindingName()`, which the server holds it to as well, said
 * here without naming the name again), the server keeps it for its own use
 * (`RESERVED_BINDING_NAMES`), or the gadget has another by it (`taken`).
 */
export const bindingNameProblem = (name: string, taken: readonly string[]): string | undefined => {
  if (name === '') return 'It needs a name.'
  try {
    validateBindingName(name)
  } catch (error) {
    const why = messageOf(error).replace(/^Invalid binding name "[^"]*": /, '')
    return why.charAt(0).toUpperCase() + why.slice(1)
  }
  if (RESERVED_BINDING_NAMES.includes(name)) return `The name ${name} is reserved. Choose another name.`
  if (taken.includes(name)) return `It already has env.${name}. Choose another name.`
  return undefined
}

/**
 * The name a model is given in a gadget's code unless another is typed: the one the backend
 * suggests for its kind (`describe().suggestedBindingName`), so that code written for one reads
 * the same in every gadget.
 */
export const MODEL_BINDING_NAMES: Record<ModelKind, string> = { language: 'LLM', decision: 'DECISION_MODEL' }

/** `name`, or the first of `NAME_2`, `NAME_3`… the gadget has nothing by (`taken`). */
export const freeBindingName = (name: string, taken: readonly string[]) => {
  if (!taken.includes(name)) return name
  let count = 2
  while (taken.includes(`${name}_${count}`)) count++
  return `${name}_${count}`
}

/** A gadget's bindings as its settings list them: the services it reaches, then the agents it starts. */
export const groupBindings = (bindings: readonly GadgetBinding[]) => ({
  connections: bindings.filter(({ kind }) => kind !== 'agent'),
  agents: bindings.filter(({ kind }) => kind === 'agent'),
})

/**
 * What it is bound to as adding to it uses it (`AddConnection`'s `gadget`): each by the id of the
 * connection it reaches, the name its code has it by, and its service as it is drawn (`services`,
 * by id). Less what still waits in a chat, which is that chat's until its changes are kept.
 */
export const boundConnections = (bindings: readonly GadgetBinding[], services: ReadonlyMap<string, ConnectionService>): BoundConnection[] =>
  bindings.filter(({ chatId }) => chatId === undefined).map(({ name, target, resourceTitle, kind, vendorId }) => {
    const service = vendorId === undefined ? undefined : services.get(vendorId)
    return { id: target, name, title: resourceTitle || name, kind, ...(service ? { service } : {}) }
  })

/**
 * Merges a spawner's current env entries with the gadget itself and the gadget's own bindings
 * (excluding the spawner itself) so the edit dialog shows current grants enabled and other
 * gadget connections ready to toggle on.
 */
export const buildAgentEnvRows = (
  gadget: { id: number; title: string } | undefined,
  bindings: readonly GadgetBinding[],
  spawnerTarget: number,
  currentEnv: readonly AgentSpawnerEnvEntry[],
): AgentEnvRow[] => {
  const rows: AgentEnvRow[] = currentEnv.map((entry) => ({
    target: entry.target,
    targetTitle: entry.targetTitle,
    name: entry.name,
    enabled: true,
    ...(entry.chatId !== undefined ? { pending: true } : {}),
  }))
  const present = new Set(rows.map((row) => row.target))
  if (gadget && !present.has(gadget.id)) {
    rows.push({ target: gadget.id, targetTitle: `${gadget.title} (this gadget)`, name: 'GADGET', enabled: false })
    present.add(gadget.id)
  }
  for (const binding of bindings) {
    if (binding.target === spawnerTarget || binding.chatId !== undefined || present.has(binding.target)) continue
    rows.push({ target: binding.target, targetTitle: binding.resourceTitle || binding.name, name: binding.name, enabled: false })
    present.add(binding.target)
  }
  return rows
}

/**
 * Validates enabled env rows in `EditAgentDialog`: valid JS identifiers, no duplicates, and none
 * reserved (`RESERVED_BINDING_NAMES`). The server lets an entry the agent has already (`saved`)
 * keep a name that was reserved since, so one left as it was passes.
 */
export const agentEnvProblem = (rows: readonly AgentEnvRow[], saved: readonly AgentSpawnerEnvEntry[]): string | undefined => {
  const seen = new Set<string>()
  for (const row of rows) {
    if (!row.enabled) continue
    const trimmed = row.name.trim()
    if (!row.pending) {
      if (trimmed === '') return 'Every enabled binding needs a name.'
      const held = saved.some((entry) => entry.chatId === undefined && entry.name === trimmed && entry.target === row.target)
      if (RESERVED_BINDING_NAMES.includes(trimmed) && !held) return `The binding name ${trimmed} is reserved.`
      try {
        validateBindingName(trimmed)
      } catch (error) {
        const why = messageOf(error).replace(/^Invalid binding name "[^"]*": /, '')
        return why.charAt(0).toUpperCase() + why.slice(1)
      }
    }
    if (seen.has(trimmed)) return `Two bindings are both named "${trimmed}".`
    seen.add(trimmed)
  }
  return undefined
}

/** What the server calls as the workspace's workpieces change: here, the one gadget (`null` once it is gone, or with `ready` once all were listed). */
export class SummaryListener extends RpcTarget implements WorkpiecesSubscriber {
  constructor(private readonly id: number, private readonly changed: (summary: GadgetSummary | null, ready?: true) => void) {
    super()
  }

  entry(summary: WorkpieceSummary) {
    if (summary.id === this.id && summary.type === 'gadget') this.changed(summary)
  }

  removed(id: number) {
    if (id === this.id) this.changed(null)
  }

  ready() {
    this.changed(null, true)
  }
}

/**
 * One gadget's settings, live: what it is (`subscribeToWorkpieces()`, so a new title shows as it is
 * given, wherever) and what it is bound to, with what can be done to each.
 * Observable through `subscribe`/`getSnapshot`. Nothing happens until `start()`; `stop()` lets the
 * workspace go, and `restart()` starts over on a new connection, keeping what is shown meanwhile.
 *
 * Its actions reject with why they did not happen, for whoever asked to say so; what they change
 * comes back through the subscription, or through the list being read again.
 */
export class GadgetSettings {
  #snapshot: GadgetSettingsSnapshot = LOADING
  #listeners = new Set<() => void>()
  #overseer: SettingsOverseer | undefined
  #gadget: SettingsGadget | undefined
  #lease: Promise<Disposable> | undefined
  // Bumped by every start and stop, so what a run asked for can tell it is stale.
  #run = 0
  // Bumped by every #readBindings call so out-of-order responses never overwrite a newer read.
  #bindingsRead = 0
  // Seen in this run: the gadget.
  #seen = false
  // This run's workspace was lost, so what was on its way to it failed for that.
  #lost = false
  // Stopped, with nothing coming back to ask again of.
  #stopped = false
  #retry: ReturnType<typeof setTimeout> | undefined
  // The connections asked to be bound as the workspace restarted, bound once it is back.
  #waiting: PendingBind[] = []

  constructor(
    private readonly open: () => SettingsOverseer,
    private readonly workpieceId: number,
    private readonly options: GadgetSettingsOptions = {},
  ) {}

  subscribe = (listener: () => void) => {
    this.#listeners.add(listener)
    return () => void this.#listeners.delete(listener)
  }

  getSnapshot = () => this.#snapshot

  start() {
    const run = ++this.#run
    this.#seen = false
    this.#lost = false
    this.#stopped = false
    let overseer: SettingsOverseer
    try {
      overseer = this.#overseer = this.open()
    } catch (error) {
      this.#failed(error)
      return
    }
    this.#gadget = overseer.getGadget(this.workpieceId)
    // What waited for the workspace to be back, once: a second refusal is said.
    for (const asked of this.#waiting.splice(0)) this.#bind(asked, true)
    this.#lease = overseer.subscribeToWorkpieces(new SummaryListener(this.workpieceId, (summary, ready) => {
      if (run !== this.#run) return
      if (summary) {
        this.#seen = true
        const current = this.#snapshot
        this.#publish(current.status === 'ready' ? { ...current, gadget: summary } : { status: 'ready', gadget: summary, bindings: { status: 'loading' } })
        this.#readBindings(run)
      } else if (!ready || !this.#seen) {
        this.#publish({ status: 'gone' })
      }
    }))
    this.#lease.catch((error: unknown) => {
      if (run === this.#run) this.#failed(error)
    })
    // Last, as it can be called at once, for a workspace that cannot be reached.
    overseer.onRpcBroken(() => {
      if (run !== this.#run) return
      this.#lost = true
      if (this.options.connection?.down) return
      clearTimeout(this.#retry)
      this.#retry = setTimeout(() => {
        if (run === this.#run) this.restart()
      }, RETRY_DELAY)
    })
  }

  stop() {
    this.#release()
    this.#stopped = true
    for (const { reject } of this.#waiting.splice(0)) reject(new Error('The gadget’s settings were closed before it was added.'))
  }

  /** Starts over, as on a new connection, with what is shown left up until it is read again. */
  restart() {
    this.#release()
    this.start()
  }

  #release() {
    this.#run++
    clearTimeout(this.#retry)
    void this.#lease?.then((lease) => lease[Symbol.dispose](), () => {})
    this.#gadget?.[Symbol.dispose]()
    this.#overseer?.[Symbol.dispose]()
    this.#lease = this.#gadget = this.#overseer = undefined
  }

  rename = (title: string) => this.#with((gadget) => gadget.setTitle(title))

  /** Deletes it, for everyone. */
  remove = () => this.#with((gadget) => gadget.remove())

  /**
   * Gives it one of its workspace's connections, by the connection's id, under the name the
   * connection suggests (`bindWithSuggestedName`), which its code then reaches it by; nothing
   * changes where it has it already. It is there at once, as what is taken away is gone at once.
   *
   * Making a service's connection restarts a workspace that someone it is shared with has open,
   * and until it has, the connection is refused to everyone (`GATEKEEPER_PENDING_RESTART`), or
   * the call is lost with the workspace. Either way it is bound once the workspace is back, as
   * the old app did, and this resolves then.
   */
  bind = (target: number) => new Promise<void>((resolve, reject) => this.#bind({ target, resolve, reject }))

  /** Takes a binding away from it, leaving what it was bound to in the workspace. */
  unbind = async (name: string) => {
    await this.#with((gadget) => gadget.unbind(name))
    this.#readBindings(this.#run)
  }

  /**
   * Gives a binding another name, which its code then knows it by. Refused with an
   * `InvalidBindingName`, asking nothing, where the name cannot be one (`bindingNameProblem`).
   */
  renameBinding = async (name: string, next: string) => {
    const problem = bindingNameProblem(next, this.#listed().map((binding) => binding.name).filter((each) => each !== name))
    if (problem) throw new InvalidBindingName(problem)
    await this.#with((gadget) => gadget.renameBinding(name, next))
    this.#readBindings(this.#run)
  }

  /**
   * Has a model binding reach another of the user's models under the same name, so its code goes
   * on as it was: a connection to the new model, then the binding pointed at it in one step
   * (`rebind`), which keeps its blueprint annotation and is refused if the binding changed since
   * it was read. The old connection stays in the workspace, as one taken away does.
   */
  changeModel = async (name: string, modelId: string, expectedTarget?: number) => {
    const binding = this.#listed().find((each) => each.name === name)
    const expected = expectedTarget ?? binding?.target
    if (expected === undefined) throw new Error(`It no longer has env.${name}.`)
    if (binding?.target === expected && binding.modelId === modelId) return
    if (!this.#overseer) throw new Error('The gadget is still loading.')
    const gatekeeper = this.#overseer.newAiModelGatekeeper(modelId)
    try {
      const target = await gatekeeper.getId()
      await this.#with((gadget) => gadget.rebind(name, expected, target))
    } catch (error) {
      await gatekeeper.remove().catch(() => {})
      throw error
    } finally {
      gatekeeper[Symbol.dispose]()
    }
    this.#readBindings(this.#run)
  }

  /**
   * Reads what editing a service connection binding needs: its creation spec, the creator's
   * account ID (when the viewer created it), and how many bound hooks on this gadget currently
   * use this connection.
   */
  readServiceEditInfo = async (name: string): Promise<ServiceBindingEditInfo> => {
    const overseer = this.#overseer
    if (!overseer) throw new Error('The gadget is still loading.')
    const listed = this.#listed()
    const binding = listed.find((each) => each.name === name)
    if (!binding) throw new Error(`It no longer has env.${name}.`)
    const gatekeeper = overseer.getGatekeeperById(binding.target)
    try {
      const [spec, accountId, hooks] = await Promise.all([
        gatekeeper.getCreationSpec(),
        gatekeeper.getCreatedAccountId().catch(() => null),
        overseer.listHooks().catch(() => [] as BoundHookInfo[]),
      ])
      if (spec.type !== 'gatekeeper' || !spec.resourceUrl) {
        throw new Error('This connection cannot be edited.')
      }
      const hookCount = hooks.filter((hook) => hook.gatekeeperId === binding.target && hook.gadgetId === this.workpieceId).length
      return {
        binding,
        vendorId: spec.vendorId,
        resourceTypeId: spec.resourceTypeId,
        typeUrlPattern: spec.typeUrlPattern,
        resourceUrl: spec.resourceUrl,
        ...(accountId !== null ? { accountId } : {}),
        hookCount,
      }
    } finally {
      gatekeeper[Symbol.dispose]()
    }
  }

  /**
   * Repoints an accepted service binding at a newly configured resource in one server step,
   * preserving its name and blueprint annotation.
   */
  rebindService = async (name: string, expectedTarget: number, accountId: number, resourceUrl: string) => {
    await this.#with((gadget) => gadget.rebindToGatekeeper(name, expectedTarget, accountId, resourceUrl))
    this.#readBindings(this.#run)
  }

  /** Updates an agent spawner in place without changing its workpiece ID. */
  updateAgent = async (spawnerId: number, config: AgentSpawnerConfig) => {
    if (!this.#overseer) throw new Error('The gadget is still loading.')
    await this.#overseer.updateAgentSpawner(spawnerId, config)
    this.#readBindings(this.#run)
  }

  #bind(asked: PendingBind, again = false) {
    const run = this.#run
    this.#with((gadget) => gadget.bindWithSuggestedName(asked.target)).then(
      () => {
        asked.resolve()
        this.#readBindings(this.#run)
      },
      (error: unknown) => {
        const reopened = run !== this.#run
        // Refused until the workspace restarts, or lost with it: asked again of the workspace once it is back.
        const cured = !again && !this.#stopped && (reopened || this.#lost || getGatekeeperErrorCode(error) === GATEKEEPER_ERROR_CODES.pendingRestart)
        if (!cured) asked.reject(error)
        else if (reopened && this.#gadget) this.#bind(asked, true)
        else this.#waiting.push(asked)
      },
    )
  }

  #listed() {
    const current = this.#snapshot
    return current.status === 'ready' && current.bindings.status === 'ready' ? current.bindings.items : []
  }

  #with<T>(call: (gadget: SettingsGadget) => Promise<T>) {
    if (!this.#gadget) return Promise.reject(new Error('The gadget is still loading.'))
    return call(this.#gadget)
  }

  #readBindings(run: number) {
    const gadget = this.#gadget
    const overseer = this.#overseer
    if (!gadget || !overseer) return
    const seq = ++this.#bindingsRead
    gadget.listBindings().then(async (items) => {
      // Read only for an agent's model: an agent is listed without one where they could not be.
      const spawners = items.some(({ kind }) => kind === 'agentSpawner') ? await overseer.listAgentSpawners().catch(() => []) : []
      return Promise.all(items.map(async (binding) => describeBinding(binding, { spawners, spec: binding.kind === 'aiModel' ? await this.#spec(overseer, binding.target) : undefined })))
    }).then(
      (items) => this.#update(run, seq, { status: 'ready', items }),
      (error: unknown) => this.#update(run, seq, failed(error)),
    )
  }

  // Which model a model's connection reaches, which only it can say.
  async #spec(overseer: SettingsOverseer, target: number) {
    // Pipelined: the connection is asked what it is as it is reached.
    const gatekeeper = overseer.getGatekeeperById(target)
    try {
      return await gatekeeper.getCreationSpec()
    } catch {
      // It is still listed, by its title, which is all a row needs.
      return undefined
    } finally {
      gatekeeper[Symbol.dispose]()
    }
  }

  #update(run: number, seq: number, bindings: Listed<GadgetBinding>) {
    const current = this.#snapshot
    if (run !== this.#run || seq !== this.#bindingsRead || current.status !== 'ready') return
    // Over a lost connection, what was read stays up until it is read again.
    if (this.options.connection?.down && bindings.status === 'failed') return
    this.#publish({ ...current, bindings })
  }

  #failed(error: unknown) {
    if (this.options.connection?.down) return
    const code = getOpenWorkspaceErrorCode(error)
    this.#publish(
      code === OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied ? { status: 'denied' }
        : code === OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound ? { status: 'gone' }
          : { status: 'failed', message: messageOf(error) },
    )
  }

  #publish(snapshot: GadgetSettingsSnapshot) {
    this.#snapshot = snapshot
    for (const listener of this.#listeners) listener()
  }
}
