import { RpcTarget, type RpcStub } from 'capnweb'
import type { AuthenticatedApi, OutputSummary, OutputsSubscriber } from '@gadgets/workshop-shared/api'
import { useAccountSubscription, type ApplyUpdate, type OpenSubscription } from './useAccountSubscription'

/** Each workspace's kept gadgets, as `subscribeToOutputs()` indexes them. */
export type OutputsByWorkspace = ReadonlyMap<string, readonly OutputSummary[]>

class Subscriber extends RpcTarget implements OutputsSubscriber {
  constructor(
    private readonly apply: ApplyUpdate<OutputsByWorkspace>,
    private readonly released: () => void,
  ) {
    super()
  }
  async snapshot(outputs: OutputSummary[]) {
    const byWorkspace = new Map<string, OutputSummary[]>()
    for (const output of outputs) {
      const list = byWorkspace.get(output.workspaceId)
      if (list) list.push(output)
      else byWorkspace.set(output.workspaceId, [output])
    }
    this.apply(() => byWorkspace)
  }
  async updated(workspaceId: string, outputs: OutputSummary[]) {
    this.apply((previous) => {
      if (!previous) return previous
      const next = new Map(previous)
      if (outputs.length > 0) next.set(workspaceId, outputs)
      else next.delete(workspaceId)
      return next
    })
  }
  [Symbol.dispose]() {
    this.released()
  }
}

const open: OpenSubscription<OutputsByWorkspace> = (api, apply, released) =>
  api.subscribeToOutputs(new Subscriber(apply, released))

/** The kept gadgets of every workspace in the user's list, live. Undefined until listed. */
export const useOutputs = (api: RpcStub<AuthenticatedApi>) =>
  useAccountSubscription(api, open, 'Outputs subscription failed:')
