import type { GadgetBindingInfo, WorkpieceId } from '@gadgets/workshop-shared/api'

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
