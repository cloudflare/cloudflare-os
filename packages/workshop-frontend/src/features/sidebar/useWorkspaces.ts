import { RpcTarget, type RpcStub } from 'capnweb'
import type {
  AuthenticatedApi,
  WorkspaceMetadataWithTimestamps,
  WorkspacesSubscriber,
} from '@gadgets/workshop-shared/api'
import { useAccountSubscription, type ApplyUpdate, type OpenSubscription } from './useAccountSubscription'

/** The user's workspaces by id, as `subscribeToWorkspaces()` lists them. */
export type WorkspacesById = ReadonlyMap<string, WorkspaceMetadataWithTimestamps>

class Subscriber extends RpcTarget implements WorkspacesSubscriber {
  constructor(
    private readonly apply: ApplyUpdate<WorkspacesById>,
    private readonly released: () => void,
  ) {
    super()
  }
  async snapshot(workspaces: WorkspaceMetadataWithTimestamps[]) {
    this.apply(() => new Map(workspaces.map((workspace) => [workspace.id, workspace])))
  }
  async updated(workspaceId: string, workspace: WorkspaceMetadataWithTimestamps | null) {
    this.apply((previous) => {
      if (!previous) return previous
      const next = new Map(previous)
      if (workspace) next.set(workspaceId, workspace)
      else next.delete(workspaceId)
      return next
    })
  }
  [Symbol.dispose]() {
    this.released()
  }
}

const open: OpenSubscription<WorkspacesById> = (api, apply, released) =>
  api.subscribeToWorkspaces(new Subscriber(apply, released))

/** The user's workspaces, live: title, owner, role, pin, last active. Undefined until listed. */
export const useWorkspaces = (api: RpcStub<AuthenticatedApi>) =>
  useAccountSubscription(api, open, 'Workspaces subscription failed:')
