import type { GadgetBindingInfo, WorkpieceId } from '@gadgets/workshop-shared/api'
import type { ConnectionPreview } from '../connection-preview/connectionPreview'

/** One name a gatekeeper is bound under, in one gadget. */
export type GatekeeperBinding = {
  name: string
  gadgetId: WorkpieceId
  gadgetTitle: string
  /** Still provisional to the chat asked about. */
  pending: boolean
}

/** A gatekeeper of the project as the rail lists it, with every name the visible gadgets bind it under. */
export type RailGatekeeper = {
  id: WorkpieceId
  title: string
  vendorId: string | undefined
  /** As GadgetBindingInfo.kind says; absent when the gatekeeper is gone. */
  kind: GadgetBindingInfo['kind']
  bindings: GatekeeperBinding[]
}

/**
 * The project's gatekeepers, as far as the visible gadgets' bindings tell (the API has no
 * workspace-level list): one entry per distinct target, by title. A binding to a gadget or a
 * worktree (`isWorkpiece`) points at no gatekeeper, and agent spawners are listed as background
 * agents rather than here.
 */
export const gatekeeperUnion = (
  perGadget: readonly { gadgetId: WorkpieceId; gadgetTitle: string; bindings: readonly GadgetBindingInfo[] }[],
  isWorkpiece: (id: WorkpieceId) => boolean,
): RailGatekeeper[] => {
  const byTarget = new Map<WorkpieceId, RailGatekeeper>()
  for (const { gadgetId, gadgetTitle, bindings } of perGadget) {
    for (const binding of bindings) {
      if (binding.kind === 'agentSpawner' || isWorkpiece(binding.target)) continue
      let entry = byTarget.get(binding.target)
      if (!entry) {
        entry = {
          id: binding.target,
          title: binding.resourceTitle,
          vendorId: binding.vendorId,
          kind: binding.kind,
          bindings: [],
        }
        byTarget.set(binding.target, entry)
      }
      entry.bindings.push({ name: binding.name, gadgetId, gadgetTitle, pending: binding.chatId !== undefined })
    }
  }
  return [...byTarget.values()].toSorted((a, b) => a.title.localeCompare(b.title) || a.id - b.id)
}

/** What kind of gatekeeper it is, in a word: its vendor's id for a vendor's resource. */
export const gatekeeperKindLabel = (gatekeeper: Pick<RailGatekeeper, 'kind' | 'vendorId'>): string => {
  switch (gatekeeper.kind) {
    case 'gatekeeper': return gatekeeper.vendorId ?? 'resource'
    case 'aiModel': return 'model'
    case 'ambient': return 'ambient'
    case 'admin': return 'admin'
    case 'agentSpawner': return 'agent'
    case undefined: return 'gone'
  }
}

/**
 * One gatekeeper's place on the card: a gatekeeper the gadgets bind, or one they don't that has a
 * view waiting (`gatekeeper` absent), with the views of it that changes wait on in the chat.
 */
export type GatekeeperGroup = {
  gatekeeperId: WorkpieceId
  gatekeeper?: RailGatekeeper
  /** The view of the whole gatekeeper, when changes to it wait. */
  view?: ConnectionPreview
  /** Views of single items of it that changes wait on, oldest change first. */
  items: ConnectionPreview[]
}

/**
 * The card's groups: each listed gatekeeper carrying its waiting views, then each gatekeeper with
 * views waiting that no visible gadget binds, in the order its changes came.
 */
export const gatekeeperGroups = (
  gatekeepers: readonly RailGatekeeper[], waiting: readonly ConnectionPreview[],
): GatekeeperGroup[] => {
  const groups = new Map<WorkpieceId, GatekeeperGroup>(
    gatekeepers.map(gatekeeper => [gatekeeper.id, { gatekeeperId: gatekeeper.id, gatekeeper, items: [] }]))
  for (const view of waiting) {
    let group = groups.get(view.gatekeeperId)
    if (!group) groups.set(view.gatekeeperId, group = { gatekeeperId: view.gatekeeperId, items: [] })
    if (view.item === undefined) group.view = view
    else group.items.push(view)
  }
  return [...groups.values()]
}
