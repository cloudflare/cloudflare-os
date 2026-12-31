import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { observerAccessVerifier } from "@gadgets/gatekeeper-kit/observers";
import type {
  ActionKind,
  ApplyActionsResult,
  ApprovalQueue,
  BranchView,
  Gatekeeper,
  GatekeeperUserVerifier,
  ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { UiModule } from "@gadgets/workshop-shared/gadget-ui";
import type { CloudflareVerifierApi } from "../cloudflare";
import { listAccounts } from "../cloudflare-api";
import ISOLATE_MODULES from "../generated/isolate.txt";
import type { CloudflareWorkersSession, ScriptOutput } from "../workers-types";
import TYPES_CODE from "../workers-types.txt";
import { connect } from "./connection";
import { createWorkersGate, type WorkersGate } from "./gate";
import type { ChangePreview, ChangePreviewReads } from "./preview";
import PREVIEW_CLIENT from "./preview/client.txt";
import { parseSubresource, resourceUrl, type PinnedBinding } from "./resources";
import { runScript } from "./run-script";

type Env = Cloudflare.Env;
let isolateModules: Record<string, string> | undefined;

type Props = { userObjectId: string; binding: PinnedBinding };

@validateRpc()
export class CloudflareWorkersGatekeeper
  extends DurableObject<Env, Props>
  implements Gatekeeper<CloudflareWorkersSession>
{
  readonly #gate: WorkersGate = createWorkersGate({
    storage: this.ctx.storage,
    binding: this.ctx.props.binding,
    connect: () => this.#account().getConnection(),
    fetchAs: (generation, request) => this.#account().fetchAs(generation, request),
    isConnected: async () => this.#account().hasRefreshToken(),
    isSignIn: async (generation) => this.#account().isSignIn(generation),
    inTurn: (run) => this.#account().inTurn(run),
  });

  #account() {
    const accounts = this.ctx.exports.UserAccount;
    return accounts.get(accounts.idFromString(this.ctx.props.userObjectId));
  }

  async describe(): Promise<ResourceDescription> {
    const { binding } = this.ctx.props;
    const accounts = await listAccounts((await connect(this.#account())).token);
    const account = accounts.find(({ accountId }) => accountId === binding.accountId)
      ?.accountName ?? binding.accountId;
    return {
      url: resourceUrl(binding),
      title: binding.worker ? `Worker ${binding.worker} (${account})` : `Workers in ${account}`,
      snippet: "Code, logs, versions and deployments",
      suggestedBindingName: "CLOUDFLARE_WORKERS",
      tsType: "CloudflareWorkersSession",
    };
  }

  /**
   * Draws one waiting upload, opened from its card. `describe()` leaves `hasGadgetUi` unset, since
   * that would offer this as a view of the whole connection, which it has none of.
   */
  async getGadgetUi(): Promise<UiModule[]> {
    return [{ path: "client.js", code: PREVIEW_CLIENT }];
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return this.#gate.autoApprovableKinds();
  }

  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>,
    branch?: BranchView,
  ): Promise<CloudflareWorkersSession> {
    // The Workshop disposes its stub when this call returns, so the session keeps its own.
    const queue = approvalQueue.dup();
    try {
      // Only an agent in a chat can ask for changes. A gadget opened in a chat can be on the
      // chat's branch too, but only an agent's session has an execution ID.
      const canAsk =
        branch !== undefined && branch.branch !== null && (await queue.getExecutionId()) !== undefined;
      const run = async (script: string) => {
        // Closed with the script, after which nothing it left running can read or queue.
        using session = await this.#gate.open(queue.dup(), { branch, canAsk });
        return await runScript({
          script,
          accountId: this.ctx.props.binding.accountId,
          loader: this.env.LOADER,
          isolateModules: (isolateModules ??= JSON.parse(ISOLATE_MODULES) as Record<string, string>),
          gate: session.fetch,
        });
      };
      return new WorkersSessionImpl(queue, run, (anchor) => this.#gate.preview(queue.dup(), branch, anchor));
    } catch (error) {
      queue[Symbol.dispose]();
      throw error;
    }
  }

  async applyActions(branch: BranchView, actions: number[]): Promise<ApplyActionsResult> {
    return this.#gate.applyActions(branch, actions);
  }

  async stageActions(branch: BranchView, actions: number[]): Promise<void> {
    await this.#gate.stageActions(branch, actions);
  }

  async rejectAction(action: number): Promise<void | { restart?: boolean }> {
    return this.#gate.rejectAction(action);
  }

  async revertAction(_action: number): Promise<void> {
    throw new Error("Roll back again to undo a deployment.");
  }

  readonly #verify = observerAccessVerifier<Fetcher<CloudflareVerifierApi>>({
    hasCollectionAccess: (verifier, subresources) => verifier.canReadWorkers([...subresources]),
  });

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    const { binding } = this.ctx.props;
    const reported = (id: string) => {
      const { accountId, workerId, logs } = parseSubresource(id);
      if (accountId !== binding.accountId) return false;
      return logs || binding.worker === undefined || workerId === binding.workerId;
    };
    if (!subresources.every(reported)) {
      throw new Error("This connection never reported that resource.");
    }
    return this.#verify(observers, subresources);
  }

  /** Empty: every read this gatekeeper ever made named its own subresource. */
  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  async removeObserver(_id: string): Promise<void> {}
}

@validateRpc()
class WorkersSessionImpl extends RpcTarget implements CloudflareWorkersSession, ChangePreviewReads {
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #run: (script: string) => Promise<ScriptOutput>;
  readonly #preview: (anchor: string) => Promise<ChangePreview>;

  constructor(
    queue: RpcStub<ApprovalQueue>,
    run: (script: string) => Promise<ScriptOutput>,
    preview: (anchor: string) => Promise<ChangePreview>,
  ) {
    super();
    this.#queue = queue;
    this.#run = run;
    this.#preview = preview;
  }

  async run(script: string): Promise<ScriptOutput> {
    return this.#run(script);
  }

  async previewChange(anchor: string): Promise<ChangePreview> {
    return this.#preview(anchor);
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }
}
