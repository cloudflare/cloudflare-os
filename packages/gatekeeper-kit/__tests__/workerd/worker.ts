// Fixture for the suites that need real Durable Object storage rather than the cloning Node fake.

import { DurableObject, RpcTarget, WorkerEntrypoint, restore, type RpcStub } from "cloudflare:workers";
import type {
  ApplyActionsResult, ApprovalQueue, BranchView, Gatekeeper, GitCache,
} from "@gadgets/workshop-shared/gatekeeper";
import { HookRegistry } from "../../src/hook-registry";
import { ObserverTracker } from "../../src/observers";
import { GatekeeperTestHost } from "../../src/testing";
export { ConformanceAccount, ConformanceResource, ConformanceVerifier } from "./conformance/gatekeeper";
export { BranchGatekeeper } from "./branch-gatekeeper";

type VerifierProps = { allowed: readonly string[]; dropVerdicts?: number };

/**
 * A verifier reached the way the overseer's is: a `WorkerEntrypoint` behind a service binding, which
 * is what makes it a *persistent* stub. An ad-hoc `RpcTarget` has no durable address and Durable
 * Object storage refuses it outright, flag or no flag.
 */
export class FixtureVerifier extends WorkerEntrypoint<unknown, VerifierProps> {
  async hasSets(collectionIds: readonly string[]): Promise<boolean[]> {
    const verdicts = collectionIds.map(collectionId => this.ctx.props.allowed.includes(collectionId));
    return verdicts.slice(0, verdicts.length - (this.ctx.props.dropVerdicts ?? 0));
  }
}

type Verifier = { hasSets(collectionIds: readonly string[]): Promise<boolean[]> };

/** Drives a tracker whose storage is a real DO's, so a persisted stub is a persisted stub. */
export class TrackerHost extends DurableObject {
  readonly #tracker = this.#newTracker();

  /** Built the way a gatekeeper that rebuilds one per accessor gets it: fresh from
   *  `this.ctx.storage.kv`, whose durable markers every tracker over it reads. */
  #newTracker(): ObserverTracker<Verifier> {
    return new ObserverTracker<Verifier>({
      kv: this.ctx.storage.kv,
      hasCollectionAccess: (verifier, collectionIds) => verifier.hasSets(collectionIds),
    });
  }

  async admit(id: string, props: VerifierProps): Promise<void> {
    await this.#tracker.addObserver(id, this.ctx.exports.FixtureVerifier({ props }));
  }

  /** Holds a withheld read open and reports what admitting through a *second* tracker did. */
  async admitDuringWithheldRead(id: string, props: VerifierProps): Promise<string> {
    const check = this.#tracker.prepareWithheld();
    try {
      await this.#newTracker().addObserver(id, this.ctx.exports.FixtureVerifier({ props }));
      return "admitted";
    } catch (error) {
      return String(error);
    } finally {
      check.discard?.();
    }
  }

  observerIds(): string[] {
    return this.#tracker.observerIds();
  }

  /** Reveals `collectionIds`, commits, and reports who the read had to be hidden from. */
  async reveal(collectionIds: string[]): Promise<string[]> {
    const check = await this.#tracker.prepareObservation(collectionIds);
    const excluded = [...(check.excludeObservers ?? [])];
    check.commit();
    return excluded;
  }

  /** Proves the stub survived the write: re-read from storage and call it. */
  async askStored(id: string, collectionIds: string[]): Promise<boolean[] | undefined> {
    return await this.ctx.storage.kv.get<Verifier>(`observer:${id}`)?.hasSets(collectionIds);
  }
}

/** The hook a firing calls, which tells its `HookHost` what it received. */
class FixtureHook extends RpcTarget {
  readonly #host: DurableObjectStub<HookHost>;

  constructor(host: DurableObjectStub<HookHost>) {
    super();
    this.#host = host;
  }

  async receive(message: string): Promise<void> {
    await this.#host.received(message);
  }
}

class FixtureApprovalQueue extends RpcTarget {}

/** Starts a firing as the Workshop's `HookInitiator` does, behind a persistent stub. */
export class FixtureHookInitiator extends WorkerEntrypoint<unknown, { host: string }> {
  async startHook() {
    const host = this.ctx.exports.HookHost.getByName(this.ctx.props.host);
    return { callback: new FixtureHook(host), approvalQueue: new FixtureApprovalQueue() };
  }
}

/** A binding's delivery stub, which admits every message. */
export class FixtureHookDelivery extends WorkerEntrypoint {
  async deliver(callback: RpcStub<FixtureHook>, _approvalQueue: unknown, message: string): Promise<void> {
    await callback.receive(message);
  }
}

/** A driver's registry over a real DO's storage, which hands back a fresh stub on every read. */
export class HookHost extends DurableObject {
  readonly #hooks = new HookRegistry<FixtureHook, string, unknown>(this.ctx.storage.kv, () => {});
  readonly #received: string[] = [];

  /** Enables `key` in a transaction, with a registration storage refuses unless `storable`. */
  enable(key: string, storable = true): void {
    this.ctx.storage.transactionSync(() => this.#hooks.set(key, storable ? "registration" : () => {}, {
      delivery: this.ctx.exports.FixtureHookDelivery({}),
      initiator: this.ctx.exports.FixtureHookInitiator({ props: { host: this.ctx.id.name! } }),
    } as never));
  }

  holdsStubs(key: string): boolean {
    return this.ctx.storage.kv.get(`caps:${key}`) !== undefined;
  }

  /** Queues and runs `message`, and reports everything the hook has received. */
  async deliver(key: string, message: string): Promise<string[]> {
    this.#hooks.enqueue(key, message, message, Date.now());
    await this.#hooks.run(Date.now());
    return this.#received;
  }

  received(message: string): void {
    this.#received.push(message);
  }
}

type ScriptedApply = { kind: "result"; result: ApplyActionsResult } | { kind: "throw"; message: string };
type ScriptedReject =
  | { kind: "result"; result: void | { restart?: boolean; rejected?: number[] } }
  | { kind: "throw"; message: string };

type FacetCall = [op: "stage" | "apply", branch: BranchView, actions: number[]];

class ScriptedCursor extends RpcTarget {
  readonly #onDispose: () => void;

  constructor(onDispose: () => void) {
    super();
    this.#onDispose = onDispose;
  }

  nextPage(): { items: string[] } {
    return { items: ["a", "b"] };
  }

  [Symbol.dispose](): void {
    this.#onDispose();
  }
}

class ScriptedSession extends RpcTarget {
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #facet: ScriptedGatekeeperFacet;

  constructor(queue: RpcStub<ApprovalQueue>, facet: ScriptedGatekeeperFacet) {
    super();
    this.#queue = queue.dup();
    this.#facet = facet;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  async submit(actionId: number, title = `Action ${actionId}`): Promise<void> {
    await this.#queue.submitAction(actionId, {
      title, description: `${title}.`, autoApprovable: true, implementsRevert: false,
    });
  }

  async holds(actionId: number): Promise<boolean> {
    return await this.#queue.holdsAction(actionId);
  }

  async scriptApply(script: ScriptedApply): Promise<void> {
    this.#facet.nextApply = script;
  }

  async scriptReject(script: ScriptedReject): Promise<void> {
    this.#facet.nextReject = script;
  }

  list(): ScriptedCursor {
    this.#facet.openCursors += 1;
    return new ScriptedCursor(() => { this.#facet.openCursors -= 1; });
  }

  listWrapped(): { cursor: ScriptedCursor } {
    return { cursor: this.list() };
  }

  openCursors(): number {
    return this.#facet.openCursors;
  }

  /** The stage and apply calls the facet received since the last take. */
  takeCalls(): FacetCall[] {
    return this.#facet.calls.splice(0);
  }
}

/** What a stub the facet mints with `ctx.restore()` reaches. */
class Echo extends RpcTarget {
  constructor(private readonly tag: string) {
    super();
  }

  echo(): string {
    return `echo:${this.tag}`;
  }
}

/** Minimal gatekeeper facet for exercising GatekeeperTestHost and RecordingQueue transitions. */
export class ScriptedGatekeeperFacet extends DurableObject<unknown, FixtureProps> {
  nextApply: ScriptedApply = { kind: "result", result: { applied: [] } };
  nextReject: ScriptedReject = { kind: "result", result: undefined };
  openCursors = 0;
  calls: FacetCall[] = [];

  async startSession(queue: RpcStub<ApprovalQueue>, _branch?: BranchView): Promise<ScriptedSession> {
    return new ScriptedSession(queue, this);
  }

  async applyActions(
    branch: BranchView, actions: number[], _cache: RpcStub<GitCache>,
  ): Promise<ApplyActionsResult> {
    this.calls.push(["apply", branch, actions]);
    if (this.nextApply.kind === "throw") throw new Error(this.nextApply.message);
    return this.nextApply.result;
  }

  async stageActions(branch: BranchView, actions: number[]): Promise<void> {
    this.calls.push(["stage", branch, actions]);
  }

  async rejectAction(_action: number): Promise<void | { restart?: boolean; rejected?: number[] }> {
    if (this.nextReject.kind === "throw") throw new Error(this.nextReject.message);
    return this.nextReject.result;
  }

  #minted = false;

  /** Mints a stub to this facet through its own `ctx.restore()`, as a hook's delivery stub is. */
  async mintEcho(tag: string): Promise<RpcStub<Echo>> {
    this.#minted = true;
    return await this.ctx.restore({ tag });
  }

  [restore]({ tag }: { tag: string }): Echo {
    // An instance that did not mint the stub is a fresh one: the facet was restored cold.
    return new Echo(`${tag}:${this.#minted ? "warm" : "cold"}:${this.ctx.props.label ?? ""}`);
  }
}

/** The props a test names a scripted facet's binding with. */
type FixtureProps = { label?: string };

/** GatekeeperTestHost subclass backed by ScriptedGatekeeperFacet. */
export class TestHostFixture extends GatekeeperTestHost<FixtureProps> {
  protected gatekeeperClass(props: FixtureProps): DurableObjectClass<Gatekeeper<any>> {
    return this.ctx.exports.ScriptedGatekeeperFacet({ props }) as unknown as DurableObjectClass<Gatekeeper<any>>;
  }

  /**
   * Has the facet named `facetName` mint a stub to itself, keeps it in storage, aborts the facet,
   * and calls the stub read back, which restores the facet cold.
   */
  async echoAfterAbort(facetName: string, tag: string, props: FixtureProps): Promise<string> {
    const facet = await this.gatekeeper(facetName, props) as unknown as Fetcher<ScriptedGatekeeperFacet>;
    using minted = await facet.mintEcho(tag);
    this.ctx.storage.kv.put("echo", minted);
    // Read back the committed token, not the pending write's live stub.
    await this.ctx.storage.sync();
    this.ctx.facets.abort(facetName, new Error("aborted by the test"));
    using restored = this.ctx.storage.kv.get<RpcStub<Echo>>("echo")!;
    return await restored.echo();
  }

  /** Looks up a fresh facet twice at once with different props, then replays it as above. */
  async echoAfterRacingFirstUse(facetName: string): Promise<string> {
    await Promise.all([this.gatekeeper(facetName, { label: "a" }), this.gatekeeper(facetName, { label: "b" })]);
    return await this.echoAfterAbort(facetName, "r", {});
  }
}

/** Nothing but real Durable Object storage, for suites that run inside it with `runInDurableObject`. */
export class StorageHost extends DurableObject {}

export default {
  fetch: () => new Response("fixture", { status: 404 }),
};
