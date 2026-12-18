import { RpcTarget, type RpcStub } from 'capnweb'
import type {
  AuthenticatedApi,
  WorkspaceSummary,
  WorkspaceSummarySubscriber,
} from '@gadgets/workshop-shared/api'
import { useAccountSubscription, type ApplyUpdate, type OpenSubscription } from './useAccountSubscription'

/** Each workspace's summary (actions waiting, by gadget). A workspace absent here is unknown. */
export type SummariesByWorkspace = ReadonlyMap<string, WorkspaceSummary>

class Subscriber extends RpcTarget implements WorkspaceSummarySubscriber {
  constructor(
    private readonly apply: ApplyUpdate<SummariesByWorkspace>,
    private readonly released: () => void,
  ) {
    super()
  }
  async snapshot(summaries: WorkspaceSummary[]) {
    this.apply(() => new Map(summaries.map((summary) => [summary.workspaceId, summary])))
  }
  async updated(workspaceId: string, summary: WorkspaceSummary | null) {
    this.apply((previous) => {
      if (!previous) return previous
      const next = new Map(previous)
      if (summary) next.set(workspaceId, summary)
      else next.delete(workspaceId)
      return next
    })
  }
  [Symbol.dispose]() {
    this.released()
  }
}

const open: OpenSubscription<SummariesByWorkspace> = (api, apply, released) =>
  api.subscribeToWorkspaceSummaries(new Subscriber(apply, released))

/** The actions waiting on the user in each workspace they build in, by gadget, live. */
export const useWorkspaceSummaries = (api: RpcStub<AuthenticatedApi>) =>
  useAccountSubscription(api, open, 'Workspace summaries subscription failed:')
