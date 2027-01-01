// A Durable Object that plays the Workshop: it hosts the gatekeeper as a
// facet, holds the approval queue and calls `applyActions()` when the user approves.
import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { RecordingQueue } from "@gadgets/gatekeeper-kit/testing";
import type {
  ActionDescription,
  ApplyActionsResult,
  ApprovalQueue,
  ConnectHandoff,
  Gatekeeper,
  GatekeeperUser,
  GitCache,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { CloudflareWorkerConfiguratorRpc } from "../src/configurator/cloudflare-configurator-types";
import type { ScriptOutput, CloudflareWorkersSession } from "../src/workers-types";
import type { ChangePreview, ChangePreviewReads } from "../src/workers/compare";
import type { UiModule } from "@gadgets/workshop-shared/gadget-ui";


/** The message of the error a call fails with. Thrown across RPC, Vitest would report it twice. */
const messageOf = (call: Promise<unknown>) =>
  call.then(
    () => "no error",
    (error: unknown) => String(error),
  );

export type Ran = ScriptOutput & {
  observations: ObservationDescription[];
  submitted: RecordingQueue["submitted"];
};

type Env = Cloudflare.Env & { WORKSHOP: DurableObjectNamespace<Workshop> };

export class ConnectCallback extends WorkerEntrypoint<Env, { name: string }> {
  async complete(user: Fetcher<GatekeeperUser>): Promise<ConnectHandoff> {
    await this.env.WORKSHOP.getByName(this.ctx.props.name).setUser(user);
    return { targetOrigin: "http://localhost:3000", ticket: "a".repeat(64) };
  }

  async credentialsExpired(): Promise<void> {
    await this.env.WORKSHOP.getByName(this.ctx.props.name).noteExpired();
  }

  async reconnectComplete(stageId: string): Promise<ConnectHandoff> {
    await this.env.WORKSHOP.getByName(this.ctx.props.name).setStage(stageId);
    return { targetOrigin: "http://localhost:3000", ticket: "b".repeat(64) };
  }
}

class Watch extends RpcTarget {
  readonly #release: () => void;

  constructor(release: () => void) {
    super();
    this.#release = release;
  }

  [Symbol.dispose](): void {
    this.#release();
  }
}

class Queue extends RecordingQueue {
  /** Whether every copy of this queue that was handed out has been given back. */
  released = false;

  [Symbol.dispose](): void {
    this.released = true;
  }

  /** A turn ends only when a test stops it. */
  async requireLive(): Promise<void> {
    if (this.#stopped) throw new Error("The user stopped this turn.");
  }

  #stopped = false;
  readonly #watchers = new Set<RpcStub<RpcTarget>>();

  /** As the Workshop does: lets go of `watcher` once the turn ends. */
  async watchSession(watcher: RpcStub<RpcTarget>): Promise<RpcStub<RpcTarget>> {
    const held = watcher.dup();
    this.#watchers.add(held);
    this.#watched += 1;
    return new RpcStub(new Watch(() => this.#release(held)));
  }

  #release(watcher: RpcStub<RpcTarget>): void {
    if (this.#watchers.delete(watcher)) watcher[Symbol.dispose]();
  }

  #watched = 0;

  get watched(): { ever: number; now: number } {
    return { ever: this.#watched, now: this.#watchers.size };
  }

  /** The user presses Stop. */
  stop(): void {
    this.#stopped = true;
    for (const watcher of this.#watchers) this.#release(watcher);
  }

  /** The Workshop gives an ID to the sessions of an agent's code, and to no others. */
  executionId: string | undefined = "execution";
  beforeAnswer?: (description: ActionDescription) => Promise<void>;

  override async submitAction(id: number, description: ActionDescription): Promise<void> {
    await super.submitAction(id, description);
    await this.beforeAnswer?.(description);
  }

  async getExecutionId(): Promise<string | undefined> {
    return this.executionId;
  }
}

export class Workshop extends DurableObject<Env> {
  async noteExpired(): Promise<void> {
    this.ctx.storage.kv.put("expired", (await this.expiredCount()) + 1);
  }

  async expiredCount(): Promise<number> {
    return this.ctx.storage.kv.get<number>("expired") ?? 0;
  }

  async setUser(user: Fetcher<GatekeeperUser>): Promise<void> {
    this.ctx.storage.kv.put("user", user);
  }

  async connectUrl(name: string): Promise<string> {
    const exports = this.ctx.exports as unknown as {
      ConnectCallback(options: { props: { name: string } }): Fetcher<ConnectCallback>;
    };
    const callback = exports.ConnectCallback({ props: { name } });
    return (await this.ctx.exports.GatekeeperVendor.connectAccount(callback as never)).url;
  }

  #user(): Fetcher<GatekeeperUser> {
    return this.ctx.storage.kv.get<Fetcher<GatekeeperUser>>("user")!;
  }

  async #gatekeeper(url: string): Promise<Gatekeeper<CloudflareWorkersSession>> {
    // Asked once, when the user picks the resource, and stored, as the Workshop does.
    const key = `class:${url}`;
    let gatekeeperClass = this.ctx.storage.kv.get<DurableObjectClass<Gatekeeper<unknown>>>(key);
    if (!gatekeeperClass) {
      gatekeeperClass = (await this.#user().getGatekeeperClassFor(url)).class;
      this.ctx.storage.kv.put(key, gatekeeperClass);
    }
    return this.ctx.facets.get(url, () => ({
      class: gatekeeperClass,
    })) as unknown as Gatekeeper<CloudflareWorkersSession>;
  }

  /** Connects a resource without running anything yet. */
  async pick(url: string): Promise<void> {
    await this.#gatekeeper(url);
  }

  async setStage(stageId: string): Promise<void> {
    this.ctx.storage.kv.put("stage", stageId);
  }

  async reconnectUrl(): Promise<string> {
    return (await this.#user().reconnect()).url;
  }

  async commitReconnect(): Promise<void> {
    await this.#user().commitReconnect(this.ctx.storage.kv.get<string>("stage")!);
  }

  /** What the picker for `resourceType` offers when someone types `query`. */
  async pickWorkers(resourceType: string, account: string, query: string): Promise<string[]> {
    const { ui } = await this.#user().startResourceConfigurator(resourceType);
    using picker = ui as unknown as RpcStub<CloudflareWorkerConfiguratorRpc & RpcTarget>;
    return (await picker.listWorkers(account, query)).map(({ value }) => value);
  }

  /** Opens a session over `asked`, and closes both once `use` is done. */
  async #inSession<S, T>(url: string, branch: string | null, asked: Queue, use: (session: S) => Promise<T>): Promise<T> {
    const gatekeeper = await this.#gatekeeper(url);
    using queue = new RpcStub(asked) as unknown as RpcStub<ApprovalQueue>;
    using session = (await gatekeeper.startSession(queue, { branch })) as unknown as S & Disposable;
    return await use(session);
  }

  #last: Queue | undefined;

  async run(url: string, script: string, branch: string | null = "chat", from = "agent"): Promise<Ran> {
    const asked = (this.#last = new Queue());
    if (from !== "agent") asked.executionId = undefined;
    const { stdout, stderr, exitCode } = await this.#inSession(url, branch, asked,
      async (session: CloudflareWorkersSession) => session.run(script));
    return { stdout, stderr, exitCode, observations: asked.observations, submitted: asked.submitted };
  }

  /**
   * Runs `first`, which leaves a request waiting for Cloudflare, then lets Cloudflare answer and
   * runs `second` in the same session. Returns the changes submitted, and what `second` printed.
   */
  async runLeavingJob(url: string, first: string, second: string): Promise<Pick<Ran, "submitted" | "stdout">> {
    const asked = new Queue();
    const { stdout } = await this.#inSession(url, "chat", asked, async (session: CloudflareWorkersSession) => {
      await session.run(first);
      await fetch("http://localhost:8911/release");
      return session.run(second);
    });
    return { submitted: asked.submitted, stdout };
  }

  /** The user presses Stop while the last script runs. */
  async stop(): Promise<void> {
    this.#last!.stop();
  }

  /** How many sessions of the last script the gatekeeper has watched, and still does. */
  async watched(): Promise<{ ever: number; now: number }> {
    return this.#last!.watched;
  }

  /** What the Workshop asks a connection before it shows its preview. */
  async previewCode(url: string): Promise<{ hasGadgetUi?: true; files: UiModule[] }> {
    const gatekeeper = await this.#gatekeeper(url);
    const { hasGadgetUi } = await gatekeeper.describe();
    return { hasGadgetUi, files: await gatekeeper.getGadgetUi!() };
  }

  /** Opens the preview of an upload before the Workshop has said that it holds the request. */
  async previewUnconfirmed(url: string, script: string): Promise<ChangePreview | undefined> {
    let shown: ChangePreview | undefined;
    const asked = new Queue();
    asked.beforeAnswer = async ({ location }) => void ({ shown } = await this.preview(url, location!.anchor));
    await this.#inSession(url, "chat", asked, async (session: CloudflareWorkersSession) => session.run(script));
    return shown;
  }

  /** Calls what the preview's code calls. Its session belongs to no chat, like a gadget's. */
  async preview(url: string, anchor: string, denyReads = false) {
    const asked = new Queue();
    asked.refuseObservations = denyReads;
    const shown = await this.#inSession(url, null, asked, async (session: ChangePreviewReads) => session.previewChange(anchor));
    return { shown, observations: asked.observations };
  }

  /**
   * Closes a preview's session while it still reads, lets it finish, and says whether the queue
   * was given back.
   */
  async previewClosedEarly(
    url: string, anchor: string, denyReads = false,
  ): Promise<{ shown: ChangePreview; observations: ObservationDescription[]; released: boolean }> {
    const asked = new Queue();
    asked.refuseObservations = denyReads;
    await fetch("http://localhost:8911/hold?path=/deployments");
    const reading = await this.#inSession(url, null, asked, async (session: ChangePreviewReads) => {
      const shown = session.previewChange(anchor);
      await new Promise((resolve) => setTimeout(resolve, 200));
      return { shown };
    });
    await fetch("http://localhost:8911/release");
    const shown = await reading.shown;
    for (let i = 0; i < 50 && !asked.released; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return { shown, observations: asked.observations, released: asked.released };
  }

  async reject(url: string, action: number): Promise<void> {
    await (await this.#gatekeeper(url)).rejectAction(action);
  }

  async approve(url: string, action: number): Promise<ApplyActionsResult> {
    const gatekeeper = await this.#gatekeeper(url);
    // Every approval carries a git cache, which this gatekeeper never uses.
    using cache = new RpcStub(new (class extends RpcTarget {})()) as unknown as RpcStub<GitCache>;
    return gatekeeper.applyActions!({ branch: "chat" }, [action], cache);
  }

  async mayObserve(url: string, subresource: string, from: string): Promise<boolean> {
    return (await this.whoMayObserve(url, subresource, [from])).includes(from);
  }

  /** Checks several collaborators in one call, as a read does while they have the chat open. */
  async whoMayObserve(url: string, subresources: string | string[], from: string[]): Promise<string[]> {
    const gatekeeper = await this.#gatekeeper(url);
    const observers = await Promise.all(
      from.map(async (id) => ({
        id,
        verifier: await this.env.WORKSHOP.getByName(id).verifier(),
      })),
    );
    return (await gatekeeper.verifyObserverAccess!(observers, [subresources].flat())).allowedObserverIds;
  }

  async runError(url: string, script: string): Promise<string> {
    return messageOf(this.run(url, script));
  }

  async observeError(url: string, subresources: string | string[], ...from: string[]): Promise<string> {
    return messageOf(this.whoMayObserve(url, subresources, from));
  }

  async verifier() {
    return this.#user().getVerifier();
  }

  async revoke(): Promise<void> {
    await this.#user().revoke();
  }
}
