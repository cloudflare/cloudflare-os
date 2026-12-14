import { RpcTarget, type RpcStub } from 'capnweb'
import type { AuthenticatedApi, GadgetSummary, Overseer, WorkpieceSummary, WorkpiecesSubscriber, WorkspaceMetadata } from '@gadgets/workshop-shared/api'
import type { AsideOutput } from './asideItems'

/**
 * Where an output is opened through: the link it was come to by, where it was (`openGadget`),
 * which opens nothing of its workspace but it, else its whole workspace.
 */
export const overseerFor = (api: RpcStub<AuthenticatedApi>, { workspaceId, urlId }: Pick<AsideOutput, 'workspaceId' | 'urlId'>) =>
  urlId === undefined ? api.openWorkspace(workspaceId) : api.openGadget(workspaceId, urlId)

/**
 * The part of an Overseer a workspace's gadgets are listed through. Not a `Pick` of `Overseer`:
 * the subscribe call takes the subscriber object itself, as a call through a stub does.
 */
export type ListingOverseer = {
  subscribeToWorkpieces(subscriber: Parameters<RpcStub<Overseer>['subscribeToWorkpieces']>[0]): Promise<Disposable>
}

/** Takes the listing in as it arrives, and says once it is all there. A class, for a single stub. */
class ListingReader extends RpcTarget implements WorkpiecesSubscriber {
  found: GadgetSummary | undefined

  constructor(
    private readonly matches: (gadget: GadgetSummary) => boolean,
    private readonly done: () => void,
  ) {
    super()
  }

  entry(summary: WorkpieceSummary) {
    if (summary.type === 'gadget' && this.matches(summary)) this.found = summary
  }

  removed(id: number) {
    if (this.found?.id === id) this.found = undefined
  }

  ready() {
    this.done()
  }
}

/**
 * The gadget of the workspace's listing that `matches`, as the listing first has it, or nothing
 * where it lists none: listened to only until it is all there, or until `signal` aborts, which
 * lets the subscription go at once (or as soon as it arrives) and rejects. Rejects where it can't
 * be listed.
 */
export const findGadget = async (overseer: ListingOverseer, matches: (gadget: GadgetSummary) => boolean, signal?: AbortSignal) => {
  signal?.throwIfAborted()
  // Not `Promise.withResolvers()`, which the app's code leaves alone for the older browsers it runs in.
  let listed!: () => void
  const all = new Promise<void>((resolve) => {
    listed = resolve
  })
  signal?.addEventListener('abort', listed, { once: true })
  const reader = new ListingReader(matches, listed)
  const subscription = await overseer.subscribeToWorkpieces(reader)
  try {
    await all
  } finally {
    subscription[Symbol.dispose]()
    signal?.removeEventListener('abort', listed)
  }
  signal?.throwIfAborted()
  return reader.found
}

/**
 * What a link to one gadget opened (`openGadget`): the owner's whole workspace (`owner`), which
 * nothing verifies, or, for anyone else, a session of that gadget alone, which lists it only where
 * their access includes it. `gadget` is the one it names, where it is listed.
 */
export type GadgetLinkOpening = { owner: boolean; gadget?: GadgetSummary }

/**
 * What the session a gadget's link opened (`openGadget`) has of the gadget its link id (`urlId`)
 * names. `signal` abandons the lookup, as for findGadget.
 */
export const readGadgetLink = async (overseer: ListingOverseer & { getMetadata(): Promise<WorkspaceMetadata> }, urlId: string, signal?: AbortSignal): Promise<GadgetLinkOpening> => {
  const [metadata, gadget] = await Promise.all([overseer.getMetadata(), findGadget(overseer, (summary) => summary.urlId === urlId, signal)])
  // Anyone but the owner is given a session to use it alone, whatever they hold of the workspace.
  return { owner: metadata.role !== 'use', gadget }
}
