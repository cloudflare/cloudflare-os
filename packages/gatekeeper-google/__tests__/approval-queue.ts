import { RpcStub, RpcTarget } from "cloudflare:workers";
import type {
  ActionDescription, ApprovalQueue, BranchView, GitCache, HookController, HookDescription,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";

/**
 * The approval queue of a session that never ends, which allows every observation and expects
 * nothing else to be asked of it. A test's own queue overrides what it records or answers.
 */
export class QuietApprovalQueue extends RpcTarget implements ApprovalQueue {
  async authorizeObservation(_description: ObservationDescription): Promise<void> {}

  async getGitCache(): Promise<GitCache> {
    throw new Error("Unexpected git cache access");
  }

  async submitAction(_actionId: number, _description: ActionDescription): Promise<void> {
    throw new Error("Unexpected action submission");
  }

  async bindHook<Hook extends RpcTarget>(
    _controller: Fetcher<HookController<Hook>>, _callback: RpcStub<Hook>,
    _description: HookDescription,
  ): Promise<void> {
    throw new Error("Unexpected hook binding");
  }

  async requireLive(): Promise<void> {}

  async watchSession(): Promise<RpcStub<RpcTarget>> {
    return new RpcStub(new (class extends RpcTarget {})());
  }

  async getExecutionId(): Promise<string | undefined> {
    return undefined;
  }

  async getBranch(): Promise<BranchView> {
    return { branch: null };
  }

  async holdsAction(): Promise<boolean> {
    return false;
  }

  async getFetcher(): Promise<Fetcher> {
    throw new Error("Unexpected fetcher access");
  }
}

/** A quiet queue that records each observation, or refuses it once told to. */
export class ObservationQueue extends QuietApprovalQueue {
  readonly observations: ObservationDescription[] = [];
  refuses = false;

  override async authorizeObservation(description: ObservationDescription): Promise<void> {
    if (this.refuses) throw new Error("Observation refused");
    this.observations.push(description);
  }
}
