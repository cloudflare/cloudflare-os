// A real gatekeeper Worker whose verification outcomes the tests decide.
//
// WHY THIS EXISTS. The overseer tests need a gatekeeper that will refuse to admit an observer on
// command. Every shipping public gatekeeper can do that only at a cost that would dominate the test:
// the OAuth ones need a whole vendor's auth surface mocked before an account exists at all, and the
// Context Library only refuses once an observation has been *recorded*, which takes a gadget read
// session (so a Worker Loader) or a slash-command invocation. It is also a singleton, so it can never
// produce the two simultaneously-failing bindings one of these cases needs.
//
// So the overseer's own logic -- collect every failure, re-prompt once, then name what failed -- is
// tested against this fixture, where an outcome is one HTTP call away. Realism about a *particular*
// vendor is a different question, answered the way a per-vendor suite answers it: run the real
// gatekeeper unmodified and mock the vendor's external surfaces through a NetworkInterceptor handler
// module. This file deliberately does not try to be that.
//
// Note what the fixture does NOT model: a settled denial ("you may not read this") and an operational
// failure ("the credential expired") reach the overseer identically, as a thrown error, and the
// overseer cannot tell them apart -- by design, since it treats every failure as repairable. So there
// is one control knob here, `allow`, and the reason string is what carries the distinction to the
// user. Tests exercise both narratives by choosing reason text.

import {
  DurableObject, RpcTarget, WorkerEntrypoint, restore, type RpcStub,
} from "cloudflare:workers";
import { skipRpcValidation, validateRpc } from "capnweb-validate";
import { connectHandoffPageHtml, htmlResponse } from "@gadgets/gatekeeper-kit/connect-pages";
import { HookRegistry, type HookCapabilities, type HookDelivery } from "@gadgets/gatekeeper-kit/hook-registry";
import {
  ActionJournal, defineActions, type ActionRejection, type ActionSession, type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import { runBranchHarness } from "@gadgets/gatekeeper-kit/testing";
import type {
  AccountDescription, ActionDescription, ActionKind, AgentCatalog, ApplyActionsResult, ApprovalQueue,
  BranchView, ConnectHandoff, Gatekeeper, GitCache, GatekeeperConnectCallback, GatekeeperUser, GatekeeperUserVerifier, HookController,
  HookInitiator, HookTargetMetadata, ObservationAuthorizer, ResourceDescription,
  ResourceConfiguratorFrame, SupportedResource, VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";

import type {ReplicableWorktree, WorktreeReplicator} from "@gadgets/workshop-shared/worktree-replica";

// Nothing but classes and the default handler may be exported from a Worker entry module: workerd
// treats every named export as an entrypoint and rejects anything that isn't one.
const VENDOR_HOST = "gadgets-test.example";

const SUPPORTED_RESOURCES: SupportedResource[] = [{
  id: "thing",
  urlPattern: `https://${VENDOR_HOST}/things/*`,
  title: "Test Thing",
  description: "A resource that exists only so tests can bind something.",
  creatable: true,
  // An approver's configuration is whatever a test approves with: nothing here serves the
  // configurator frame, which only the Workshop UI asks for.
  creationConfigurator: true,
  creationConfigurationDescription: "the URL of the test folder to create it in",
  savableFrom: ["text/csv"],
}];

const TYPES_CODE = `
/** A stand-in resource whose reads and writes are deterministic and audited. */
interface TestThing {
  readValue(): Promise<number>;
  writeValue(value: number): Promise<number>;
  writeValues(values: number[]): Promise<number[]>;
  /** Fetches a passed worktree's Git head, as a container's \`git clone\` would, and mounts it. */
  mountWorktree(worktree: unknown): Promise<string>;
  /** Runs a command in the kept worktree that leaves it holding just \`path\`, with \`text\`. */
  runCommand(path: string, text: string): Promise<string>;
  /** Binds a hook the integration test fires through \`/control/fire-hook\`. */
  watch(key: string, callback: ValueHook): Promise<void>;
  /** Binds a hook the integration test delivers through \`/control/queue-hook\`. */
  subscribe(name: string, callback: ValueHook): Promise<void>;
  /**
   * Takes a new Fetcher for the caller's fetch policy, installs it as code the gatekeeper hosts
   * would use, and fetches \`url\` through it.
   */
  fetchUrl(url: string): Promise<FetchResult>;
  /** Fetches \`url\` through the Fetcher installed last, as the hosted code would on its own. */
  fetchInstalled(url: string): Promise<FetchResult>;
}
interface ValueHook {
  onValueRequested(value: number): Promise<void>;
}
/** A response, with its \`Cloudflare-OS-Fetch-Refused\` header if the policy refused the request. */
interface FetchResult {
  status: number;
  body: string;
  refused?: string;
}
`;

// A 1x1 transparent GIF, so nothing here reaches for a network asset.
const AVATAR = {
  url: "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
};

// ---------------------------------------------------------------------------
// Control state.
//
// Keyed by account label, which is the identity the verifier reports and the same string the Workshop
// shows the user -- so a test that read a label off `description.uniqueName` can aim an outcome at it
// without having to learn any internal id.

type VerifyOutcome = { allow: true } | { allow: false; reason: string };

/**
 * One addObserver()/removeObserver() call, mirrored here as it happens: the gatekeeper is a facet
 * under the gadget's Overseer, unreachable from this worker's routes, and a log (not a boolean)
 * also pins the add/remove ordering.
 */
type ObserverEvent = { resourceUrl: string; type: "add" | "remove"; id: string };

type PendingTestAction = { id: number; value: number };
type TestActionState = {
  nextId: number;
  pending: PendingTestAction[];
  value?: number;
  applyCount: number;
};

type ListFailure = { action: number; message: string; retryable: boolean };

/**
 * How a BranchTestGatekeeper applies actions (see its `applyActions` getter): one at a time, as
 * every gatekeeper did before branches, when unset.
 */
type ApplyMode = "branches" | "broken";

type HookState = {
  initiator?: Fetcher<HookInitiator<ValueHook>>;
  target?: HookTargetMetadata;
  disableCount: number;
};

function outcomeKey(label: string, resourceUrl?: string, subresource?: string): string {
  if (subresource !== undefined) return `outcome:${label}:${resourceUrl}#${subresource}`;
  return resourceUrl ? `outcome:${label}:${resourceUrl}` : `outcome:${label}`;
}

function newAccountLabel(): string {
  return `test-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}@${VENDOR_HOST}`;
}

@validateRpc()
export class TestControl extends DurableObject<Cloudflare.Env> {
  setVerifyOutcome(
      label: string, outcome: VerifyOutcome, resourceUrl?: string, subresource?: string): void {
    this.ctx.storage.kv.put(outcomeKey(label, resourceUrl, subresource), outcome);
  }

  getVerifyOutcome(label: string, resourceUrl?: string, subresource?: string): VerifyOutcome {
    // A subresource-specific outcome wins over a resource-specific one, which wins over a
    // label-wide one. Default to admitting: a collaborator's first open has to be able to succeed.
    return (subresource !== undefined
        ? this.ctx.storage.kv.get<VerifyOutcome>(outcomeKey(label, resourceUrl, subresource))
        : undefined)
        ?? this.ctx.storage.kv.get<VerifyOutcome>(outcomeKey(label, resourceUrl))
        ?? this.ctx.storage.kv.get<VerifyOutcome>(outcomeKey(label))
        ?? { allow: true };
  }

  /** Answers TestVerifier.deniedSubresources(): input IDs whose verification outcome denies. */
  deniedSubresources(label: string, subresources: string[]): string[] {
    return subresources.filter(id => {
      const [resourceUrl, subresource] = JSON.parse(id) as [string, string];
      return !this.getVerifyOutcome(label, resourceUrl, subresource).allow;
    });
  }

  /**
   * Makes the binding at `resourceUrl` report its reads' subresources. Read on every observation.
   */
  enableSubresourceReporting(resourceUrl: string): void {
    this.ctx.storage.kv.put(`report-subresources:${resourceUrl}`, true);
  }

  reportsSubresources(resourceUrl: string): boolean {
    return this.ctx.storage.kv.get<boolean>(`report-subresources:${resourceUrl}`) ?? false;
  }

  recordObserverEvent(event: ObserverEvent): void {
    const events = this.ctx.storage.kv.get<ObserverEvent[]>("observer-events") ?? [];
    events.push(event);
    this.ctx.storage.kv.put("observer-events", events);
  }

  /** Filtered here rather than in the test: tests run concurrently against one shared log. */
  getObserverEvents(resourceUrl: string): ObserverEvent[] {
    return (this.ctx.storage.kv.get<ObserverEvent[]>("observer-events") ?? [])
        .filter(e => e.resourceUrl === resourceUrl);
  }

  recordAmbientVerification(label: string): void {
    const key = `ambient-verifications:${label}`;
    this.ctx.storage.kv.put(key, (this.ctx.storage.kv.get<number>(key) ?? 0) + 1);
  }

  getAmbientVerificationCount(label: string): number {
    return this.ctx.storage.kv.get<number>(`ambient-verifications:${label}`) ?? 0;
  }

  setAgentCatalog(label: string, catalog: AgentCatalog): void {
    this.ctx.storage.kv.put(`agent-catalog:${label}`, catalog);
  }

  getAgentCatalog(label: string): AgentCatalog | null {
    return this.ctx.storage.kv.get<AgentCatalog>(`agent-catalog:${label}`) ?? null;
  }

  recordRevocation(label: string): void {
    const key = `revocations:${label}`;
    this.ctx.storage.kv.put(key, (this.ctx.storage.kv.get<number>(key) ?? 0) + 1);
  }

  getRevocationCount(label: string): number {
    return this.ctx.storage.kv.get<number>(`revocations:${label}`) ?? 0;
  }

  getActionState(label: string): TestActionState {
    return this.ctx.storage.kv.get<TestActionState>(`actions:${label}`) ?? {
      nextId: 1,
      pending: [],
      applyCount: 0,
    };
  }

  stageAction(label: string, value: number): number {
    const state = this.getActionState(label);
    const id = state.nextId++;
    state.pending.push({ id, value });
    this.ctx.storage.kv.put(`actions:${label}`, state);
    return id;
  }

  discardAction(label: string, id: number): void {
    const state = this.getActionState(label);
    state.pending = state.pending.filter(action => action.id !== id);
    this.ctx.storage.kv.put(`actions:${label}`, state);
  }

  applyAction(label: string, id: number): void {
    const state = this.getActionState(label);
    const action = state.pending.find(candidate => candidate.id === id);
    if (action === undefined) throw new Error(`Unknown pending test action ${id}`);
    state.pending = state.pending.filter(candidate => candidate.id !== id);
    state.value = action.value;
    state.applyCount++;
    this.ctx.storage.kv.put(`actions:${label}`, state);
  }

  /** A KitTestGatekeeper's apply: what its provider now holds. */
  applyValue(label: string, value: number): void {
    const state = this.getActionState(label);
    state.value = value;
    state.applyCount++;
    this.ctx.storage.kv.put(`actions:${label}`, state);
  }

  /**
   * Runs gatekeeper-kit's branch harness against a fresh KitTestGatekeeper facet hosted here,
   * reached over RPC as the Workshop reaches one, for a thing in account `label`.
   */
  async runKitHarness(label: string): Promise<void> {
    const resourceUrl = `https://${VENDOR_HOST}/things/kit-harness-${crypto.randomUUID()}`;
    const facet = this.ctx.facets.get(resourceUrl, () =>
        ({ class: this.ctx.exports.KitTestGatekeeper({ props: { label, resourceUrl } }) }));
    const gatekeeper = facet as unknown as Gatekeeper<TestSession>;
    await runBranchHarness<RpcStub<TestSessionTarget>>({
      startSession: async (queue, branch) =>
        await gatekeeper.startSession(queue, branch) as unknown as RpcStub<TestSessionTarget>,
      applyActions: (branch, actions, cache) => gatekeeper.applyActions!(branch, actions, cache),
      stageActions: (branch, actions) => gatekeeper.stageActions!(branch, actions),
      offersCreation: true,
      // The thing holds one value, so a marker is its value: a read sees it while it is the last
      // pending write visible, or, with none pending, what was last applied.
      submit: (session, marker) => session.writeValue(markerValue(marker)),
      reads: async (session, marker) => await session.readValue() === markerValue(marker),
    });
  }

  /** Moves a simulated thing's staged actions to the account it was created in. */
  adoptActions(from: string, to: string): void {
    const source = this.getActionState(from);
    const state = this.getActionState(to);
    state.pending.push(...source.pending);
    state.nextId = Math.max(state.nextId, source.nextId);
    this.ctx.storage.kv.put(`actions:${to}`, state);
    this.ctx.storage.kv.delete(`actions:${from}`);
  }

  /** Each applyCreation() into account `label`, by the configuration it was given. */
  recordCreation(label: string, configuration: string | null): void {
    this.ctx.storage.kv.put(`creations:${label}`, [...this.getCreations(label), configuration]);
  }

  getCreations(label: string): (string | null)[] {
    return this.ctx.storage.kv.get<(string | null)[]>(`creations:${label}`) ?? [];
  }

  failNextApply(label: string, reason: string): void {
    this.ctx.storage.kv.put(`fail-next-apply:${label}`, reason);
  }

  /** Returns rather than throws, so consuming the failure commits. */
  takeApplyFailure(label: string): string | null {
    const key = `fail-next-apply:${label}`;
    const reason = this.ctx.storage.kv.get<string>(key);
    if (reason === undefined) return null;
    this.ctx.storage.kv.delete(key);
    return reason;
  }

  recordApplyAttempt(label: string): void {
    this.ctx.storage.kv.put(`apply-attempts:${label}`, this.getApplyAttempts(label) + 1);
  }

  /** Every applyAction() call, including ones that then fail: a double dispatch shows up here. */
  getApplyAttempts(label: string): number {
    return this.ctx.storage.kv.get<number>(`apply-attempts:${label}`) ?? 0;
  }

  recordApplySettled(label: string): void {
    this.ctx.storage.kv.put(`apply-settled:${label}`, this.getApplySettled(label) + 1);
  }

  /**
   * applyAction() calls that have finished, applied or failed. Below getApplyAttempts(), an attempt
   * is still in flight, and its outcome (a one-shot failure included) is not yet decided.
   */
  getApplySettled(label: string): number {
    return this.ctx.storage.kv.get<number>(`apply-settled:${label}`) ?? 0;
  }

  /** Parks the next applyAction() for `label` until releaseApply(), so a test can race another. */
  holdNextApply(label: string): void {
    this.ctx.storage.kv.put(`hold-next-apply:${label}`, true);
    this.ctx.storage.kv.delete(`release-apply:${label}`);
  }

  /** One-shot, like takeApplyFailure(). */
  takeNextApplyHold(label: string): boolean {
    return this.ctx.storage.kv.delete(`hold-next-apply:${label}`);
  }

  releaseApply(label: string): void {
    this.ctx.storage.kv.put(`release-apply:${label}`, true);
  }

  isApplyReleased(label: string): boolean {
    return this.ctx.storage.kv.get<boolean>(`release-apply:${label}`) ?? false;
  }

  /**
   * Parks the next describe() of a connection to `resourceUrl`, which the Workshop calls as it
   * makes the connection, until releaseDescribe(), so a test can race the making of another.
   */
  holdNextDescribe(resourceUrl: string): void {
    this.ctx.storage.kv.put(`hold-next-describe:${resourceUrl}`, true);
    this.ctx.storage.kv.delete(`describe-parked:${resourceUrl}`);
    this.ctx.storage.kv.delete(`release-describe:${resourceUrl}`);
  }

  /** One-shot, like takeNextApplyHold(); taking it marks the describe() parked. */
  takeNextDescribeHold(resourceUrl: string): boolean {
    const held = this.ctx.storage.kv.delete(`hold-next-describe:${resourceUrl}`);
    if (held) this.ctx.storage.kv.put(`describe-parked:${resourceUrl}`, true);
    return held;
  }

  isDescribeParked(resourceUrl: string): boolean {
    return this.ctx.storage.kv.get<boolean>(`describe-parked:${resourceUrl}`) ?? false;
  }

  releaseDescribe(resourceUrl: string): void {
    this.ctx.storage.kv.put(`release-describe:${resourceUrl}`, true);
  }

  isDescribeReleased(resourceUrl: string): boolean {
    return this.ctx.storage.kv.get<boolean>(`release-describe:${resourceUrl}`) ?? false;
  }

  /**
   * One BranchTestGatekeeper.applyActions() call: applies the listed actions `label` holds, in
   * order, until the knobs below stop it, and records the call. `lose` asks the caller to throw
   * once the call has applied them, as if its result were lost.
   */
  applyList(label: string, branch: string | null, actions: number[])
      : { result: ApplyActionsResult; lose: boolean } {
    this.ctx.storage.kv.put(`apply-lists:${label}`, [...this.getApplyLists(label), { branch, actions }]);
    const limit = this.ctx.storage.kv.get<number>(`apply-limit:${label}`);
    const failure = this.ctx.storage.kv.get<ListFailure>(`fail-list:${label}`);
    const state = this.getActionState(label);
    const result: ApplyActionsResult = { applied: [] };
    for (const id of actions) {
      const action = state.pending.find(candidate => candidate.id === id);
      if (action === undefined) continue;
      if (failure?.action === id) {
        this.ctx.storage.kv.delete(`fail-list:${label}`);
        result.failed = { action: id, message: failure.message, retryable: failure.retryable };
        break;
      }
      if (result.applied.length === limit) break;
      state.pending = state.pending.filter(candidate => candidate.id !== id);
      state.value = action.value;
      state.applyCount++;
      result.applied.push(id);
    }
    this.ctx.storage.kv.put(`actions:${label}`, state);
    return { result, lose: this.ctx.storage.kv.delete(`lose-next-list:${label}`) };
  }

  /**
   * One KitTestGatekeeper.stageActions() call for the thing at `resourceUrl`: records it, and
   * says whether to throw before the kit's write (`fail`) or after it (`lose`).
   */
  stageList(resourceUrl: string, branch: string | null, actions: number[])
      : { fail: boolean; lose: boolean } {
    this.ctx.storage.kv.put(`stage-lists:${resourceUrl}`,
        [...this.getStageLists(resourceUrl), { branch, actions }]);
    return {
      fail: this.ctx.storage.kv.delete(`fail-next-stage:${resourceUrl}`),
      lose: this.ctx.storage.kv.delete(`lose-next-stage:${resourceUrl}`),
    };
  }

  /** Each stageActions() call for the thing at `resourceUrl`: the branch and the actions named. */
  getStageLists(resourceUrl: string): { branch: string | null; actions: number[] }[] {
    return this.ctx.storage.kv.get(`stage-lists:${resourceUrl}`) ?? [];
  }

  /** One-shot: the next stageActions() for the thing at `resourceUrl` throws as `how` says. */
  failNextStage(resourceUrl: string, how: "fail" | "lose"): void {
    this.ctx.storage.kv.put(`${how}-next-stage:${resourceUrl}`, true);
  }

  /** Each applyActions() call for `label`: the view's branch and the actions it named. */
  getApplyLists(label: string): { branch: string | null; actions: number[] }[] {
    return this.ctx.storage.kv.get(`apply-lists:${label}`) ?? [];
  }

  /** Sets the most actions each applyActions() call applies, or with null, lifts the limit. */
  setApplyLimit(label: string, limit: number | null): void {
    if (limit === null) this.ctx.storage.kv.delete(`apply-limit:${label}`);
    else this.ctx.storage.kv.put(`apply-limit:${label}`, limit);
  }

  /** One-shot: the next applyActions() that reaches `failure.action` stops there and reports it. */
  failListAt(label: string, failure: ListFailure): void {
    this.ctx.storage.kv.put(`fail-list:${label}`, failure);
  }

  /** One-shot: the next applyActions() throws once it has applied what it would have. */
  loseNextList(label: string): void {
    this.ctx.storage.kv.put(`lose-next-list:${label}`, true);
  }

  /**
   * One-shot: the next rejectAction() in "branches" mode drops `actions` too, and reports them in
   * `rejected`.
   */
  rejectAlso(label: string, actions: number[]): void {
    this.ctx.storage.kv.put(`reject-also:${label}`, actions);
  }

  takeRejectAlso(label: string): number[] {
    const actions = this.ctx.storage.kv.get<number[]>(`reject-also:${label}`) ?? [];
    this.ctx.storage.kv.delete(`reject-also:${label}`);
    for (const id of actions) this.discardAction(label, id);
    return actions;
  }

  enableHook(
      key: string, initiator: Fetcher<HookInitiator<ValueHook>>, target: HookTargetMetadata): void {
    this.ctx.storage.kv.put(`hook:${key}`, { ...this.#hook(key), initiator, target });
  }

  /**
   * Keeps the initiator, like a gatekeeper that ignores disable(), so `/control/fire-hook` probes
   * the Workshop's own startHook() re-check, which live firings rely on.
   */
  recordHookDisable(key: string): void {
    const hook = this.#hook(key);
    this.ctx.storage.kv.put(`hook:${key}`, { ...hook, disableCount: hook.disableCount + 1 });
  }

  getHookState(key: string) {
    const { initiator, target, disableCount } = this.#hook(key);
    return { enabled: initiator !== undefined, target, disableCount };
  }

  /**
   * Delivers `value` as an event about the binding at `resourceUrl`, as a provider's event names
   * its resource: whether it reports `subresources` comes from that binding's current mode, never
   * from the hook's registration. Without `resourceUrl`, the delivery is a legacy observation that
   * depends on nothing.
   */
  async fireHook(key: string, value: number, resourceUrl?: string, subresources?: string[])
      : Promise<{ fired: true } | { error: string }> {
    const { initiator } = this.#hook(key);
    if (!initiator) return { error: "hook was never enabled" };
    try {
      const { callback, approvalQueue } = await initiator.startHook();
      try {
        const description = {
          title: `Hook ${key} requested ${value}`,
          description: "The integration test fired this hook.",
        };
        if (resourceUrl !== undefined && this.reportsSubresources(resourceUrl)) {
          const qualified = (subresources ?? []).map(id => JSON.stringify([resourceUrl, id]));
          await approvalQueue.authorizeObservation({ ...description, subresources: qualified });
        } else {
          await approvalQueue.authorizeObservation(description);
        }
        await callback.onValueRequested(value);
      } finally {
        callback[Symbol.dispose]();
        approvalQueue[Symbol.dispose]();
      }
      return { fired: true };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  /** The hooks `TestSession.subscribe()` binds, kept and delivered as a hook driver keeps its own. */
  readonly #subscribed = new HookRegistry<ValueHook, number, { name: string }>(this.ctx.storage.kv, () => {});

  registerSubscribedHook(key: string, name: string, capabilities: HookCapabilities<ValueHook, number>): void {
    this.#subscribed.set(key, { name }, capabilities);
  }

  unregisterSubscribedHook(key: string): void {
    this.#subscribed.remove(key);
  }

  /**
   * Queues `value` as message `id` for each enabled hook subscribed as `name`, as a driver queues a
   * provider's push, and delivers what is due.
   * @returns How many hooks it was queued for.
   */
  async queueHook(name: string, id: string, value: number): Promise<{ hooks: number }> {
    const keys = this.#subscribed.entries().filter(([, hook]) => hook.name === name).map(([key]) => key);
    for (const key of keys) this.#subscribed.enqueue(key, id, value, Date.now());
    await this.#subscribed.run(Date.now());
    return { hooks: keys.length };
  }

  keepSelfStub(key: string, stub: RpcStub<ConnectionProbe>): void {
    this.ctx.storage.kv.put(`self-stub:${key}`, stub);
  }

  async callSelfStub(key: string): Promise<{ label: string } | { error: string }> {
    try {
      const stub = this.ctx.storage.kv.get<RpcStub<ConnectionProbe>>(`self-stub:${key}`)!;
      return { label: await stub.label() };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }

  #hook(key: string): HookState {
    return this.ctx.storage.kv.get<HookState>(`hook:${key}`) ?? { disableCount: 0 };
  }

  openConnect(label: string, callback: Fetcher<GatekeeperConnectCallback>): void {
    this.ctx.storage.kv.put(`connect:${label}`, callback);
  }

  /**
   * Keeps the callback (its doc allows storing it) so the account can later expire and reconnect,
   * and starts the live credential generation at 1.
   */
  async finishConnect(label: string): Promise<ConnectHandoff | null> {
    const key = `connect:${label}`;
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(key);
    if (callback === undefined) return null;
    this.ctx.storage.kv.delete(key);
    const handoff = await callback.complete(this.ctx.exports.TestAccount({ props: { label } }));
    this.ctx.storage.kv.put(`callback:${label}`, callback);
    this.ctx.storage.kv.put(`credential:${label}`, 1);
    return handoff;
  }

  async expireCredentials(label: string): Promise<void> {
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(`callback:${label}`);
    if (callback === undefined) throw new Error("The test gatekeeper has no credentials to expire.");
    await callback.credentialsExpired();
  }

  /** Auto-provisioned accounts never ran a connect flow, so they have no callback to reconnect. */
  startReconnect(label: string): string {
    if (this.ctx.storage.kv.get(`callback:${label}`) === undefined) {
      throw new Error("The test gatekeeper has no credentials to reconnect.");
    }
    const flow = crypto.randomUUID();
    this.ctx.storage.kv.put(`reconnect:${flow}`, label);
    return flow;
  }

  /** Stages the replacement credentials; only commitReconnect() with this stage makes them live. */
  async finishReconnect(flow: string): Promise<ConnectHandoff | null> {
    const key = `reconnect:${flow}`;
    const label = this.ctx.storage.kv.get<string>(key);
    if (label === undefined) return null;
    this.ctx.storage.kv.delete(key);
    const callback = this.ctx.storage.kv.get<Fetcher<GatekeeperConnectCallback>>(`callback:${label}`)!;
    const stageId = crypto.randomUUID();
    this.ctx.storage.kv.put(`reconnect-stage:${label}`, stageId);
    return callback.reconnectComplete(stageId);
  }

  /** Activates the staged generation and revokes the grant it replaces. */
  commitReconnect(label: string, stageId: string): void {
    const stageKey = `reconnect-stage:${label}`;
    if (this.ctx.storage.kv.get<string>(stageKey) !== stageId) {
      throw new Error("No reconnect is awaiting confirmation.");
    }
    this.ctx.storage.kv.delete(stageKey);
    this.ctx.storage.kv.put(`credential:${label}`, this.getCredential(label)! + 1);
    this.recordRevocation(label);
  }

  getCredential(label: string): number | null {
    return this.ctx.storage.kv.get<number>(`credential:${label}`) ?? null;
  }

  /**
   * Fetches the worktree's head, as `git clone` would, and keeps its replicator for runCommand().
   */
  async mountWorktree(worktree: RpcStub<ReplicableWorktree>): Promise<string> {
    using replicator = await worktree.getReplicator();
    this.ctx.storage.kv.put("mounted-worktree", replicator);
    const head = await replicator.gitHead();
    await fetchPack(replicator, head);
    return `worktree pack received for ${head}`;
  }

  /**
   * Runs a command in the worktree mountWorktree() kept, as a container would, for the execution
   * whose session `queue` belongs to: snapshots it, fetches the snapshot's tree, and submits the
   * tree the command left, which holds only `path`.
   */
  async runCommand(queue: RpcStub<ObservationAuthorizer>, path: string, text: string): Promise<string> {
    using replicator = this.ctx.storage.kv.get<RpcStub<WorktreeReplicator>>("mounted-worktree");
    if (!replicator) throw new Error("No worktree is mounted");
    const snapshot = await replicator.snapshot(queue);
    await fetchPack(replicator, snapshot.tree);
    const blob = {type: 3, payload: new TextEncoder().encode(text)};
    const blobId = await gitObjectId("blob", blob.payload);
    const tree = {type: 2, payload: concat([new TextEncoder().encode(`100644 ${path}\0`), hexBytes(blobId)])};
    const treeId = await gitObjectId("tree", tree.payload);
    const pack = await packBytes([blob, tree]);
    const result = await replicator.submit(queue, snapshot.tree, treeId, new Blob([pack]).stream());
    return result.tree === treeId ? `submitted ${path}` : `merged into ${result.tree}`;
  }
}

// Fetches `oid` from the worktree, checking that a raw Git pack arrives.
async function fetchPack(replicator: RpcStub<WorktreeReplicator>, oid: string): Promise<void> {
  using transfer = await replicator.gitPull([oid], {commitHistory: {kind: "full"}});
  const bytes = new Uint8Array(await new Response(await transfer.stream()).arrayBuffer());
  if (new TextDecoder().decode(bytes.slice(0, 4)) !== "PACK") throw new Error("Not a raw Git pack");
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  parts.reduce((offset, part) => (out.set(part, offset), offset + part.length), 0);
  return out;
}
const hexBytes = (hex: string) => Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16));
async function sha1(bytes: Uint8Array): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-1", bytes));
}
async function gitObjectId(type: string, payload: Uint8Array): Promise<string> {
  const hash = await sha1(concat([new TextEncoder().encode(`${type} ${payload.length}\0`), payload]));
  return [...hash].map(byte => byte.toString(16).padStart(2, "0")).join("");
}
// A Git pack holding `objects` whole (type 2 is a tree, 3 a blob).
async function packBytes(objects: {type: number; payload: Uint8Array}[]): Promise<Uint8Array> {
  const parts = [new Uint8Array([0x50, 0x41, 0x43, 0x4b, 0, 0, 0, 2, 0, 0, 0, objects.length])];
  for (const {type, payload} of objects) {
    const header = [(type << 4) | (payload.length & 15)];
    for (let size = payload.length >> 4; size > 0; size >>= 7) {
      header[header.length - 1] |= 0x80;
      header.push(size & 0x7f);
    }
    parts.push(new Uint8Array(header), new Uint8Array(
      await new Response(new Blob([payload]).stream().pipeThrough(new CompressionStream("deflate"))).arrayBuffer()));
  }
  const body = concat(parts);
  return concat([body, await sha1(body)]);
}

// ctx.exports is typed via the Cloudflare.GlobalProps declaration in env.d.ts, so loopback bindings
// here carry their real prop and return types with no casts.
function control(exports: Cloudflare.Exports): DurableObjectStub<TestControl> {
  return exports.TestControl.getByName("control");
}

// ---------------------------------------------------------------------------
// Vendor

type AccountProps = { label: string };
// `simulated`: minted by GatekeeperVendor.createResource() and not yet created, so nothing may
// apply through it. It belongs to no account, so its `label` keys only its staged actions.
type BindingProps = AccountProps & { resourceUrl: string; ambient?: true; simulated?: true };

@validateRpc()
export class GatekeeperVendor extends WorkerEntrypoint<Cloudflare.Env> {
  async describe(): Promise<VendorDescription> {
    return {
      displayName: "Test Gatekeeper",
      url: `https://${VENDOR_HOST}`,
      logo: AVATAR,
      tagline: "A gatekeeper that exists only for integration tests.",
      // Accounts are minted on request with no auth flow, which is what keeps these tests about the
      // overseer rather than about somebody's OAuth dance.
      autoProvisionsAccount: true,
    };
  }

  /**
   * Reached via provisionAmbientAccount(). Each call mints a distinct account, so two users -- or two
   * concurrent tests -- never share one.
   */
  @skipRpcValidation()
  async createAccount(): Promise<Fetcher<GatekeeperUser>> {
    return this.ctx.exports.TestAccount({ props: { label: newAccountLabel() } });
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  /**
   * Reached via `AuthenticatedApi.connectAccount()`; the returned URL is served by this worker's
   * `GET /connect/<label>`, named for the account the flow mints.
   */
  async connectAccount(callback: Fetcher<GatekeeperConnectCallback>): Promise<{ url: string }> {
    const label = newAccountLabel();
    await control(this.ctx.exports).openConnect(label, callback);
    return { url: `https://${VENDOR_HOST}/connect/${label}` };
  }

  async createResource(_resourceUrlPattern: string, title: string): Promise<{
    class: DurableObjectClass<Gatekeeper<TestSession>>;
    resource: SupportedResource;
    action: ActionDescription;
  }> {
    const resourceUrl = `https://${VENDOR_HOST}/things/${encodeURIComponent(title)}`;
    return {
      class: gatekeeperClassFor(this.ctx.exports, resourceUrl)({
        props: { label: `creation-${crypto.randomUUID()}`, resourceUrl, simulated: true },
      }),
      resource: SUPPORTED_RESOURCES[0],
      action: {
        title: `Create the test thing "${title}"`,
        description: `Create a test thing titled **${title}**.`,
        descriptionIsComplete: true,
        implementsRevert: false,
        autoApprovable: false,
      },
    };
  }
}

// ---------------------------------------------------------------------------
// Account

@validateRpc()
export class TestAccount
    extends WorkerEntrypoint<Cloudflare.Env, AccountProps> implements GatekeeperUser {
  async describe(): Promise<AccountDescription> {
    return {
      displayName: this.ctx.props.label.split("@")[0],
      // What the overseer names in a verification-failure message.
      uniqueName: this.ctx.props.label,
      avatar: AVATAR,
      singleton: { tsType: "TestThing" },
    };
  }

  async getSingletonGatekeeperClass(): Promise<DurableObjectClass<Gatekeeper<TestSession>>> {
    return this.ctx.exports.BranchTestGatekeeper({
      props: { label: this.ctx.props.label, resourceUrl: "test://ambient", ambient: true },
    });
  }

  async getSupportedResources(): Promise<SupportedResource[]> {
    return SUPPORTED_RESOURCES;
  }

  /**
   * Bind a resource. The Workshop calls this when the owner pastes a URL; the returned class becomes
   * a Gatekeeper facet under that gadget's Overseer.
   */
  async getGatekeeperClassFor(url: string): Promise<{
    class: DurableObjectClass<Gatekeeper<TestSession>>;
    resource: SupportedResource;
  }> {
    const parsed = new URL(url);
    if (parsed.host !== VENDOR_HOST || !parsed.pathname.startsWith("/things/")) {
      throw new Error(`Not a test-gatekeeper resource URL: ${url}`);
    }
    return {
      class: gatekeeperClassFor(this.ctx.exports, url)(
          { props: { label: this.ctx.props.label, resourceUrl: url } }),
      resource: SUPPORTED_RESOURCES[0],
    };
  }

  /** The capability the overseer hands to addObserver() to say "this is the user asking". */
  @skipRpcValidation()
  async getVerifier(): Promise<Fetcher<GatekeeperUserVerifier>> {
    return this.ctx.exports.TestVerifier({ props: this.ctx.props });
  }

  async ensureResources(_resourceUrlPatterns: string[]): Promise<{ url?: string }> {
    return {};
  }

  async getAuthenticatedEmail(): Promise<string | null> {
    return null;
  }

  async revoke(): Promise<void> {
    await control(this.ctx.exports).recordRevocation(this.ctx.props.label);
  }

  startResourceConfigurator(_resourceUrlPattern: string): Promise<ResourceConfiguratorFrame> {
    throw new Error("The test gatekeeper has no resource configurator; bind a URL directly.");
  }

  /** Keeps nothing: the URL it returns reports what arrived. */
  async saveFile(_resourceTypeId: string, destination: string, name: string, contentType: string,
      file: ReadableStream<Uint8Array>): Promise<{ url: string }> {
    const saved = new URLSearchParams(
        { destination, name, contentType, content: await new Response(file).text() });
    return { url: `https://${VENDOR_HOST}/things/saved?${saved}` };
  }

  async commitReconnect(stageId: string): Promise<void> {
    await control(this.ctx.exports).commitReconnect(this.ctx.props.label, stageId);
  }

  async reconnect(): Promise<{ url: string }> {
    const flow = await control(this.ctx.exports).startReconnect(this.ctx.props.label);
    return { url: `https://${VENDOR_HOST}/reconnect/${flow}` };
  }
}

/**
 * Reports which account is asking.
 *
 * `GatekeeperUserVerifier` has no methods of its own; the convention (see its declaration) is that a
 * gatekeeper adds a non-standard method and trusts the answer, because the overseer only ever hands a
 * verifier back to the vendor that minted it.
 */
export interface TestVerifierApi extends GatekeeperUserVerifier {
  identify(): Promise<string>;
  /** The given subresource IDs this account may not read. */
  deniedSubresources(subresources: string[]): Promise<string[]>;
}

@validateRpc()
export class TestVerifier
    extends WorkerEntrypoint<Cloudflare.Env, AccountProps> implements TestVerifierApi {
  async identify(): Promise<string> {
    return this.ctx.props.label;
  }

  /**
   * Each ID encodes its resource URL and local subresource: grant unless the test refused this
   * account for that subresource, at that binding, or everywhere (`/control/verify-outcome`).
   */
  async deniedSubresources(subresources: string[]): Promise<string[]> {
    return control(this.ctx.exports).deniedSubresources(this.ctx.props.label, subresources);
  }
}

// ---------------------------------------------------------------------------
// Gatekeeper (one per bound resource, running as a facet under the gadget's Overseer)

/**
 * A live session against a Test Thing, opened via `GatekeeperClient.openSession()`. `readValue()`
 * records an observation (optionally `containsRestrictedData`); `writeValue()` submits a
 * `set-value` action whose `autoApprovable` verdict (false unless the caller opts in) and warnings
 * the caller chooses.
 */
export interface TestSession {
  /**
   * `restricted` marks the observation `containsRestrictedData`; `ownerInvitesOnly` marks it
   * `ownerInvitesOnly`. `excludeObservers` lists observer ids (from `/control/observer-events`)
   * that must not see it. `subresources` are local IDs the read depends on: a binding that reports
   * subresources reports them on the observation, qualified with the resource URL (`[]` if
   * omitted); a legacy binding ignores them.
   */
  readValue(restricted?: boolean, ownerInvitesOnly?: boolean, excludeObservers?: string[],
            subresources?: string[]): Promise<number>;
  /**
   * `incomplete` omits the `descriptionIsComplete` claim, as a summary-only gatekeeper would.
   * `forget` drops the action once `submitAction()` returns, as a gatekeeper that lost the reply
   * would. `location` names the item the write changes, as a gatekeeper of several would.
   */
  writeValue(value: number, opts?: {
    autoApprovable?: boolean; incomplete?: boolean; forget?: boolean; location?: string;
  }): Promise<number>;
  writeValues(values: number[]): Promise<number[]>;
  /** Exercises worktree capability delegation through the real code-mode bridge. */
  mountWorktree(worktree: RpcStub<ReplicableWorktree>): Promise<string>;
  /** Runs a command in the worktree mountWorktree() kept, in a later execution. */
  runCommand(path: string, text: string): Promise<string>;
  watch(key: string, callback: RpcStub<ValueHook>): Promise<void>;
  /** Binds a hook kept in a `HookRegistry`, which `/control/queue-hook` delivers to by `name`. */
  subscribe(name: string, callback: RpcStub<ValueHook>): Promise<void>;
  /** Stores a persistent stub to this connection under `key`, for `/control/call-self-stub`. */
  keepSelfStub(key: string): Promise<void>;
  /** Sets how a BranchTestGatekeeper applies actions, from its next read of `applyActions`. */
  setApplyMode(mode: ApplyMode | null): Promise<void>;
  /** Asks the Workshop, through this session's queue, whether it holds action `id`. */
  holdsAction(id: number): Promise<boolean>;
  /**
   * Audits the call, takes a new Fetcher, installs it in this binding's storage in place of the
   * last one, and fetches `url` through it, standing in for code the gatekeeper hosts.
   */
  fetchUrl(url: string): Promise<FetchResult>;
  /**
   * Fetches `url` through the Fetcher fetchUrl() installed last, taking no new one: the hosted
   * code's own traffic between calls.
   */
  fetchInstalled(url: string): Promise<FetchResult>;
}

/** What a fetch through a `getFetcher()` Fetcher returned. */
export type FetchResult = {
  status: number;
  body: string;
  /** The `Cloudflare-OS-Fetch-Refused` header: why the fetch policy refused the request. */
  refused?: string;
};

const INSTALLED_FETCHER = "installed-fetcher";

async function fetchThrough(fetcher: Fetcher, url: string): Promise<FetchResult> {
  const response = await fetcher.fetch(url);
  const refused = response.headers.get("Cloudflare-OS-Fetch-Refused");
  return { status: response.status, body: await response.text(), ...(refused ? { refused } : {}) };
}

/** The hook a gadget binds through `TestSession.watch()`. */
export interface ValueHook extends RpcTarget {
  onValueRequested(value: number): Promise<void>;
}

@validateRpc()
class TestSessionTarget extends RpcTarget implements TestSession {
  protected readonly approvalQueue: RpcStub<ApprovalQueue>;

  constructor(
      approvalQueue: RpcStub<ApprovalQueue>,
      protected readonly state: DurableObjectStub<TestControl>,
      protected readonly label: string,
      private readonly resourceUrl: string,
      private readonly ctx: DurableObjectState) {
    super();
    this.approvalQueue = approvalQueue.dup();
  }

  async readValue(
      restricted?: boolean, ownerInvitesOnly?: boolean, excludeObservers?: string[],
      subresources?: string[]): Promise<number> {
    const reporting = await this.state.reportsSubresources(this.resourceUrl);
    const description = {
      title: "Read the test value",
      description: "Read the deterministic value exposed by the integration-test gatekeeper.",
      ...(restricted ? { containsRestrictedData: true } : {}),
      ...(ownerInvitesOnly ? { ownerInvitesOnly: true } : {}),
      ...(excludeObservers ? { excludeObservers } : {}),
    };
    if (reporting) {
      // JSON tuples preserve both resource scope and arbitrary local IDs without delimiter
      // collisions.
      const qualified = (subresources ?? []).map(id => JSON.stringify([this.resourceUrl, id]));
      await this.approvalQueue.authorizeObservation({ ...description, subresources: qualified });
    } else {
      await this.approvalQueue.authorizeObservation(description);
    }
    return 42;
  }

  async writeValue(
      value: number, opts?: {
        autoApprovable?: boolean; incomplete?: boolean; forget?: boolean; location?: string;
      }): Promise<number> {
    const id = await this.state.stageAction(this.label, value);
    try {
      await this.approvalQueue.submitAction(id, {
        title: `Set the test value to ${value}`,
        description: `Set the deterministic integration-test value to **${value}**.`,
        // The number is the whole content of the write.
        ...(opts?.incomplete ? {} : { descriptionIsComplete: true }),
        ...(opts?.location ? { location: { anchor: opts.location, label: `Item ${opts.location}` } } : {}),
        implementsRevert: false,
        awaitDecision: true,
        actionKind: SET_VALUE_ACTION_KIND,
        autoApprovable: opts?.autoApprovable === true,
      });
      if (opts?.forget) await this.state.discardAction(this.label, id);
      return id;
    } catch (error) {
      await this.state.discardAction(this.label, id);
      throw error;
    }
  }

  async writeValues(values: number[]): Promise<number[]> {
    return Promise.all(values.map(value => this.writeValue(value)));
  }

  async mountWorktree(worktree: RpcStub<ReplicableWorktree>): Promise<string> {
    return this.state.mountWorktree(worktree);
  }

  async runCommand(path: string, text: string): Promise<string> {
    return this.state.runCommand(this.approvalQueue, path, text);
  }

  async watch(key: string, callback: RpcStub<ValueHook>): Promise<void> {
    await this.approvalQueue.bindHook(
        // @ts-expect-error Workers currently widens the controller's hook type across bindHook RPC.
        this.ctx.exports.TestHookController({ props: { key } }),
        callback,
        { title: `Test hook ${key}`, description: "Delivers values the integration test fires." });
  }

  async subscribe(name: string, callback: RpcStub<ValueHook>): Promise<void> {
    using delivery = await this.ctx.restore<RpcStub<ValueHookDelivery>>({ hook: name });
    await this.approvalQueue.bindHook(
        // @ts-expect-error Workers currently widens the controller's hook type across bindHook RPC.
        this.ctx.exports.TestSubscribedHookController({ props: { key: crypto.randomUUID(), name, delivery } }),
        callback,
        { title: `Test hook ${name}`, description: "Delivers values the integration test queues." });
  }

  async keepSelfStub(key: string): Promise<void> {
    await this.state.keepSelfStub(key, await this.ctx.restore<RpcStub<ConnectionProbe>>({}));
  }

  async setApplyMode(mode: ApplyMode | null): Promise<void> {
    if (mode === null) this.ctx.storage.kv.delete(APPLY_MODE_KEY);
    else this.ctx.storage.kv.put(APPLY_MODE_KEY, mode);
  }

  async holdsAction(id: number): Promise<boolean> {
    return this.approvalQueue.holdsAction(id);
  }

  async fetchUrl(url: string): Promise<FetchResult> {
    await this.approvalQueue.authorizeObservation({
      title: "Ran the test gatekeeper's fetch",
      description: `Fetched \`${url}\` through the caller's fetch policy.`,
    });
    const fetcher = await this.approvalQueue.getFetcher();
    this.ctx.storage.kv.put(INSTALLED_FETCHER, fetcher);
    return fetchThrough(fetcher, url);
  }

  async fetchInstalled(url: string): Promise<FetchResult> {
    const fetcher = this.ctx.storage.kv.get<Fetcher>(INSTALLED_FETCHER);
    if (!fetcher) throw new Error("No Fetcher is installed");
    return fetchThrough(fetcher, url);
  }

  [Symbol.dispose](): void {
    this.approvalQueue[Symbol.dispose]();
  }
}

const SET_VALUE_ACTION_KIND: ActionKind = { tag: "set-value", label: "Set value" };

/** The integer a branch-harness marker names, so the one-value thing can carry it. */
function markerValue(marker: string): number {
  let hash = 0;
  for (const char of marker) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return Math.abs(hash) + 1000;
}

type KitActions = { setValue: { value: number } };

/** What a KitTestGatekeeper's actions do at its provider, which is TestControl. */
type KitProvider = { setValue(value: number): Promise<void> };

const kitActions = defineActions<KitProvider, KitActions>({
  setValue: {
    kind: SET_VALUE_ACTION_KIND,
    autoApprovable: true,
    delivery: "continue-with-simulation",
    describe: ({ value }) => ({
      title: `Set the test value to ${value}`,
      description: `Set the deterministic integration-test value to **${value}**.`,
      descriptionIsComplete: true,
      implementsRevert: false,
    }),
    apply: ({ value }, provider) => provider.setValue(value),
  },
}, { fence: "none" });

/**
 * A KitTestGatekeeper session: writes through its kit session handle, and reads the value its view
 * shows, the last visible pending write over what was applied.
 */
@validateRpc()
class KitTestSessionTarget extends TestSessionTarget {
  /**
   * `actions` submits through `kept`, a queue stub of its own that this session releases: the
   * argument startSession() was given goes when that call returns.
   */
  constructor(
      kept: RpcStub<ApprovalQueue>, state: DurableObjectStub<TestControl>, label: string,
      resourceUrl: string, ctx: DurableObjectState, private readonly actions: ActionSession<KitActions>) {
    super(kept, state, label, resourceUrl, ctx);
    this.kept = kept;
  }

  private readonly kept: RpcStub<ApprovalQueue>;

  override async readValue(): Promise<number> {
    await this.approvalQueue.authorizeObservation({
      title: "Read the test value",
      description: "Read the value of a test thing, with this session's pending writes over it.",
    });
    return this.actions.pending().at(-1)?.action.payload.value
        ?? (await this.state.getActionState(this.label)).value ?? 0;
  }

  override async writeValue(value: number): Promise<number> {
    return this.actions.submit("setValue", { value });
  }

  override [Symbol.dispose](): void {
    super[Symbol.dispose]();
    this.kept[Symbol.dispose]();
  }
}

/**
 * The gatekeeper class a test thing at `url` is bound through, created through, and simulated by
 * before that: one named `branches-...` through the gatekeeper that can adopt branches, one named
 * `kit-...` through the one built on gatekeeper-kit's branch support, and any other through the
 * plain one.
 */
function gatekeeperClassFor(exports: Cloudflare.Exports, url: string) {
  const { pathname } = new URL(url);
  return pathname.startsWith("/things/branches-") ? exports.BranchTestGatekeeper
    : pathname.startsWith("/things/kit-") ? exports.KitTestGatekeeper : exports.TestGatekeeper;
}

/** Where a gatekeeper facet keeps its ApplyMode: its own storage, so the getter reads it in sync. */
const APPLY_MODE_KEY = "apply-mode";

/** Polls rather than parks a promise: the release arrives on another request to TestControl. */
async function waitForApplyRelease(state: DurableObjectStub<TestControl>, label: string) {
  for (const deadline = Date.now() + 30_000; !await state.isApplyReleased(label);) {
    if (Date.now() > deadline) throw new Error("The held test apply was never released.");
    await scheduler.wait(25);
  }
}

/** Like waitForApplyRelease(), for a parked describe(). */
async function waitForDescribeRelease(state: DurableObjectStub<TestControl>, resourceUrl: string) {
  for (const deadline = Date.now() + 30_000; !await state.isDescribeReleased(resourceUrl);) {
    if (Date.now() > deadline) throw new Error("The held test describe() was never released.");
    await scheduler.wait(25);
  }
}

/** What a connection's persistent stub to itself reaches: a narrow target, never the facet. */
interface ConnectionProbe extends RpcTarget {
  label(): Promise<string>;
}

@validateRpc()
class ConnectionProbeTarget extends RpcTarget implements ConnectionProbe {
  constructor(private readonly labelValue: string) {
    super();
  }

  async label(): Promise<string> {
    return this.labelValue;
  }
}

type ValueHookDelivery = HookDelivery<ValueHook, number>;

/** What a subscribed hook's delivery stub restores to: one firing, observed and then called. */
@validateRpc()
class ValueHookDeliveryTarget extends RpcTarget implements ValueHookDelivery {
  constructor(private readonly name: string) {
    super();
  }

  async deliver(callback: RpcStub<ValueHook>, approvalQueue: RpcStub<ApprovalQueue>, value: number)
      : Promise<void> {
    await approvalQueue.authorizeObservation({
      title: `Hook ${this.name} requested ${value}`,
      description: "The integration test queued this hook.",
    });
    await callback.onValueRequested(value);
  }
}

@validateRpc()
export class TestGatekeeper
    extends DurableObject<Cloudflare.Env, BindingProps> implements Gatekeeper<TestSession> {
  async describe(): Promise<ResourceDescription> {
    if (this.ctx.props.ambient) {
      return {
        url: this.ctx.props.resourceUrl,
        title: "Test Ambient",
        snippet: "An automatically-provided test capability.",
        suggestedBindingName: "TEST_AMBIENT",
        tsType: "TestThing",
      };
    }
    const state = control(this.ctx.exports);
    if (await state.takeNextDescribeHold(this.ctx.props.resourceUrl)) {
      await waitForDescribeRelease(state, this.ctx.props.resourceUrl);
    }
    const name = decodeURIComponent(new URL(this.ctx.props.resourceUrl).pathname.split("/").pop()!);
    return {
      url: this.ctx.props.resourceUrl,
      // Distinct per binding, so a message covering two failing bindings names both.
      title: `Test Thing ${name}`,
      snippet: `The test resource ${name}.`,
      suggestedBindingName: "TEST_THING",
      tsType: "TestThing",
      hasGadgetUi: true,
    };
  }

  async getGadgetUi(): Promise<{ path: string; code: string }[]> {
    return [
      { path: "client.js", code: `import { text } from "./ui/text.js";\n` +
        `export default { main() { document.body.textContent = text; } };\n` },
      { path: "ui/text.js", code: `export const text = "test UI";\n` },
      { path: "unused.js", code: `export {};\n` },
    ];
  }

  /** Admits each observer whose verifier reports none of `subresources` denied. */
  async verifyObserverAccess(
      observers: { id: string; verifier: Fetcher<TestVerifierApi> }[],
      subresources: string[]): Promise<{ allowedObserverIds: string[] }> {
    const denials = await Promise.all(
        observers.map(({ verifier }) => verifier.deniedSubresources(subresources)));
    return { allowedObserverIds: observers.filter((_, i) => denials[i].length === 0).map(o => o.id) };
  }

  async getTypeScriptTypes(): Promise<string> {
    return TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [SET_VALUE_ACTION_KIND];
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<TestSession> {
    return new TestSessionTarget(approvalQueue, control(this.ctx.exports), this.ctx.props.label,
        this.ctx.props.resourceUrl, this.ctx);
  }

  [restore]({ hook }: { hook?: string }): ConnectionProbe | ValueHookDelivery {
    return hook === undefined ? new ConnectionProbeTarget(this.ctx.props.label) : new ValueHookDeliveryTarget(hook);
  }

  /** The discovery index a test set for this account: none unless it set one. */
  async getAgentCatalog(): Promise<AgentCatalog | null> {
    return control(this.ctx.exports).getAgentCatalog(this.ctx.props.label);
  }

  /**
   * Admit an observer, or refuse on the test's instruction.
   *
   * Asks the verifier who it speaks for, then consults the control state for that account. Throwing
   * is how a gatekeeper reports "this user may not observe what the gadget has read", and it's the
   * behaviour the overseer's failure handling is built around.
   */
  async addObserver(id: string, user: Fetcher<TestVerifierApi>): Promise<void> {
    const label = await user.identify();
    const { resourceUrl } = this.ctx.props;
    if (this.ctx.props.ambient) {
      await control(this.ctx.exports).recordAmbientVerification(label);
    } else {
      const outcome = await control(this.ctx.exports).getVerifyOutcome(label, resourceUrl);
      if (!outcome.allow) throw new Error(outcome.reason);
    }
    this.ctx.storage.kv.put(`observer:${id}`, label);
    await control(this.ctx.exports).recordObserverEvent({ resourceUrl, type: "add", id });
  }

  async removeObserver(id: string): Promise<void> {
    this.ctx.storage.kv.delete(`observer:${id}`);
    await control(this.ctx.exports).recordObserverEvent(
        { resourceUrl: this.ctx.props.resourceUrl, type: "remove", id });
  }

  async applyAction(action: number): Promise<void> {
    return this.applyOne(action);
  }

  /** applyAction()'s work, for subclasses: calling it through `super` would validate its call. */
  protected async applyOne(action: number): Promise<void> {
    if (this.ctx.props.simulated) throw new Error("This test thing has not been created yet.");
    const state = control(this.ctx.exports);
    const { label } = this.ctx.props;
    const held = await state.takeNextApplyHold(label);
    await state.recordApplyAttempt(label);
    try {
      if (held) await waitForApplyRelease(state, label);
      const failure = await state.takeApplyFailure(label);
      if (failure !== null) throw new Error(failure);
      await state.applyAction(label, action);
    } finally {
      await state.recordApplySettled(label);
    }
  }

  async rejectAction(action: number): Promise<void | { rejected?: number[] }> {
    await control(this.ctx.exports).discardAction(this.ctx.props.label, action);
  }

  async applyCreation(creator: Fetcher<TestVerifierApi>, configuration: string | null): Promise<{
    class: DurableObjectClass<Gatekeeper<TestSession>>;
    resourceUrl: string;
  }> {
    const label = await creator.identify();
    const { resourceUrl } = this.ctx.props;
    await control(this.ctx.exports).adoptActions(this.ctx.props.label, label);
    await control(this.ctx.exports).recordCreation(label, configuration);
    return {
      class: gatekeeperClassFor(this.ctx.exports, resourceUrl)({ props: { label, resourceUrl } }),
      resourceUrl,
    };
  }

  async revertAction(_action: number): Promise<void> {
    throw new Error("Test actions do not support revert.");
  }
}

/**
 * The test gatekeeper, able to adopt branches: how the Workshop finds out, and the lists it then
 * applies (plans/forking-reality.md). `applyActions` is a getter, as no shipping gatekeeper's is, so
 * that one facet can move from applying one action at a time to applying lists, as a gatekeeper
 * does when it is upgraded with actions pending, by its ApplyMode (TestSession.setApplyMode()).
 * The class without the member, which is how Workers RPC refuses the read, is TestGatekeeper.
 */
@validateRpc()
export class BranchTestGatekeeper extends TestGatekeeper {
  get applyActions(): Gatekeeper<TestSession>["applyActions"] {
    const mode = this.ctx.storage.kv.get<ApplyMode>(APPLY_MODE_KEY);
    if (mode === "broken") throw new Error("The test gatekeeper cannot say how it applies actions.");
    return mode === "branches" ? this.#applyList.bind(this) : undefined;
  }

  async #applyList(branch: BranchView, actions: number[]): Promise<ApplyActionsResult> {
    const state = control(this.ctx.exports);
    const { result, lose } = await state.applyList(this.ctx.props.label, branch.branch, actions);
    if (lose) throw new Error("The test gatekeeper lost this apply's result.");
    return result;
  }

  /** Refused once it applies lists: the Workshop must never call it then. */
  override async applyAction(action: number): Promise<void> {
    if (this.ctx.storage.kv.get<ApplyMode>(APPLY_MODE_KEY) === "branches") {
      throw new Error("This test gatekeeper applies actions as lists.");
    }
    return this.applyOne(action);
  }

  override async rejectAction(action: number): Promise<void | { rejected?: number[] }> {
    await super.rejectAction(action);
    if (this.ctx.storage.kv.get<ApplyMode>(APPLY_MODE_KEY) !== "branches") return;
    return { rejected: await control(this.ctx.exports).takeRejectAlso(this.ctx.props.label) };
  }
}

/**
 * The test gatekeeper built on gatekeeper-kit's branch support (plans/forking-reality.md), as a
 * gatekeeper adopting branches is: a session handle per session, applyActions() and
 * rejectAction() delegated to the bound action set. Bound for a thing named `kit-...`.
 */
@validateRpc()
export class KitTestGatekeeper extends TestGatekeeper {
  readonly #actions = kitActions.bind(
      new ActionJournal<TaggedAction<KitActions>>(this.ctx.storage.kv, { namespace: "kit" }),
      { setValue: value => control(this.ctx.exports).applyValue(this.ctx.props.label, value) });

  override async startSession(approvalQueue: RpcStub<ApprovalQueue>, branch?: BranchView)
      : Promise<TestSession> {
    const kept = approvalQueue.dup();
    try {
      return new KitTestSessionTarget(kept, control(this.ctx.exports), this.ctx.props.label,
          this.ctx.props.resourceUrl, this.ctx, await this.#actions.session(kept, branch));
    } catch (error) {
      kept[Symbol.dispose]();
      throw error;
    }
  }

  async applyActions(branch: BranchView, actions: number[], cache: RpcStub<GitCache>)
      : Promise<ApplyActionsResult> {
    return this.#actions.applyList(branch, actions, { gitCache: cache });
  }

  /** Records each call, and fails before or after the kit's write as the test asked. */
  async stageActions(branch: BranchView, actions: number[]): Promise<void> {
    const { fail, lose } = await control(this.ctx.exports)
        .stageList(this.ctx.props.resourceUrl, branch.branch, actions);
    if (fail) throw new Error("The test gatekeeper failed to stage these actions.");
    await this.#actions.stageList(branch, actions);
    if (lose) throw new Error("The test gatekeeper lost this stage's result.");
  }

  /** The Workshop never calls it once applyActions() exists. */
  override async applyAction(): Promise<void> {
    throw new Error("This test gatekeeper applies actions as lists.");
  }

  override async rejectAction(action: number): Promise<ActionRejection> {
    return this.#actions.rejectAction(action);
  }
}

@validateRpc()
export class TestHookController
    extends WorkerEntrypoint<Cloudflare.Env, { key: string }> implements HookController<ValueHook> {
  async enable(initiator: Fetcher<HookInitiator<ValueHook>>, target: HookTargetMetadata)
      : Promise<void> {
    await control(this.ctx.exports).enableHook(this.ctx.props.key, initiator, target);
  }

  async disable(): Promise<void> {
    await control(this.ctx.exports).recordHookDisable(this.ctx.props.key);
  }
}

/** Registers a subscribed hook with TestControl's `HookRegistry`, as a controller does with its driver. */
@validateRpc()
export class TestSubscribedHookController
    extends WorkerEntrypoint<Cloudflare.Env, { key: string; name: string; delivery: RpcStub<ValueHookDelivery> }>
    implements HookController<ValueHook> {
  async enable(initiator: Fetcher<HookInitiator<ValueHook>>, _target: HookTargetMetadata): Promise<void> {
    const { key, name, delivery } = this.ctx.props;
    // @ts-expect-error Worker RPC's mapped types can't relate a stub taking an ApprovalQueue to itself.
    await control(this.ctx.exports).registerSubscribedHook(key, name, { delivery, initiator });
  }

  async disable(): Promise<void> {
    await control(this.ctx.exports).unregisterSubscribedHook(this.ctx.props.key);
  }
}

// ---------------------------------------------------------------------------
// Control surface
//
// Plain HTTP on the worker's own fetch(), dispatched from tests with
// harness.fetchWorker("gatekeeper-test", ...). No env gating: this worker is never deployed.
//
// The bodies are checked rather than trusted. Not for safety -- the only callers are helpers in this
// package -- but for the failure mode: an unchecked misspelled field registers an outcome for the
// account named `undefined`, so the gatekeeper goes on admitting the account the test meant to fail
// and the test dies several steps later with an assertion that says nothing about the real cause.

/** A 400 whose body says which field was wrong, so a mistyped control call fails where it happens. */
function badRequest(problem: string): Response {
  return new Response(`Bad control request: ${problem}`, { status: 400 });
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export default {
  async fetch(req: Request, _env: Cloudflare.Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);

    // The page a finished connect flow ends on, carrying the handoff ticket to the Workshop.
    if (req.method === "GET" && url.pathname.startsWith("/connect/")) {
      const handoff = await control(ctx.exports).finishConnect(url.pathname.slice("/connect/".length));
      return handoff
        ? htmlResponse(connectHandoffPageHtml(handoff))
        : new Response("Not Found", { status: 404 });
    }

    // The page a finished reconnect flow ends on, carrying the restore ticket to the Workshop.
    if (req.method === "GET" && url.pathname.startsWith("/reconnect/")) {
      const handoff = await control(ctx.exports).finishReconnect(
          url.pathname.slice("/reconnect/".length));
      return handoff
        ? htmlResponse(connectHandoffPageHtml(handoff))
        : new Response("Not Found", { status: 404 });
    }

    let body: unknown;
    if (req.method === "POST") {
      try {
        body = await req.json();
      } catch {
        return badRequest("the body is not JSON");
      }
      if (typeof body !== "object" || body === null) {
        return badRequest("the body is not a JSON object");
      }
    }

    // Set what addObserver() should do for one account, either everywhere or (when `resourceUrl`
    // is given) at one binding only. With `subresource` too, it sets whether the account may read
    // that one subresource, as checked by verifyObserverAccess() where it was reported.
    // Body: {"label": "...", "allow": false, "reason": "...", "resourceUrl": "...",
    //        "subresource": "..."}
    if (url.pathname === "/control/verify-outcome" && req.method === "POST") {
      const { label, allow, reason, resourceUrl, subresource } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      if (typeof allow !== "boolean") return badRequest("`allow` must be a boolean");
      if (reason !== undefined && typeof reason !== "string") {
        return badRequest("`reason` must be a string when present");
      }
      if (resourceUrl !== undefined && !isNonEmptyString(resourceUrl)) {
        return badRequest("`resourceUrl` must be a non-empty string when present");
      }
      if (subresource !== undefined && !isNonEmptyString(subresource)) {
        return badRequest("`subresource` must be a non-empty string when present");
      }
      if (subresource !== undefined && resourceUrl === undefined) {
        return badRequest("`subresource` needs `resourceUrl`");
      }

      const outcome: VerifyOutcome = allow
        ? { allow: true }
        : { allow: false, reason: reason ?? "The test gatekeeper refused this account." };
      await control(ctx.exports).setVerifyOutcome(label, outcome, resourceUrl, subresource);
      return new Response(null, { status: 204 });
    }

    // Make the binding at `resourceUrl` report its reads' subresources. Set before connecting for
    // a binding that reports them from creation.
    // Body: {"resourceUrl": "..."}
    if (url.pathname === "/control/report-subresources" && req.method === "POST") {
      const { resourceUrl } = body as Record<string, unknown>;
      if (!isNonEmptyString(resourceUrl)) {
        return badRequest("`resourceUrl` must be a non-empty string");
      }
      await control(ctx.exports).enableSubresourceReporting(resourceUrl);
      return new Response(null, { status: 204 });
    }

    // Read back the addObserver()/removeObserver() calls one binding's gatekeeper has seen, in
    // order.
    // Body: {"resourceUrl": "..."} -> {"events": [{"resourceUrl", "type", "id"}, ...]}
    if (url.pathname === "/control/observer-events" && req.method === "POST") {
      const { resourceUrl } = body as Record<string, unknown>;
      if (!isNonEmptyString(resourceUrl)) {
        return badRequest("`resourceUrl` must be a non-empty string");
      }
      return Response.json({ events: await control(ctx.exports).getObserverEvents(resourceUrl) });
    }

    if (url.pathname === "/control/ambient-verification-count" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      return Response.json({ count: await control(ctx.exports).getAmbientVerificationCount(label) });
    }

    // Set the account's discovery catalog: one entry per skill title.
    // Body: {"label": "...", "skills": ["...", ...]}
    if (url.pathname === "/control/agent-catalog" && req.method === "POST") {
      const { label, skills } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      if (!Array.isArray(skills) || !skills.every(isNonEmptyString)) {
        return badRequest("`skills` must be an array of non-empty strings");
      }
      await control(ctx.exports).setAgentCatalog(label, {
        entries: skills.map(title => ({ id: title, title, description: `The ${title} skill.` })),
      });
      return new Response(null, { status: 204 });
    }

    if (url.pathname === "/control/revocation-count" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      return Response.json({ count: await control(ctx.exports).getRevocationCount(label) });
    }

    // Tell the Workshop, through the account's stored connect callback, that its grant expired.
    // Body: {"label": "..."}
    if (url.pathname === "/control/expire-credentials" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      await control(ctx.exports).expireCredentials(label);
      return new Response(null, { status: 204 });
    }

    // The live credential generation: 1 after connect, +1 per committed reconnect.
    // Body: {"label": "..."} -> {"credential": number | null}
    if (url.pathname === "/control/credential" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      return Response.json({ credential: await control(ctx.exports).getCredential(label) });
    }

    if (url.pathname === "/control/action-state" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      const state = await control(ctx.exports).getActionState(label);
      return Response.json({
        pending: state.pending,
        value: state.value,
        applyCount: state.applyCount,
      });
    }

    // Body: {"label": "..."} -> {"configurations": (string | null)[]}, one per applyCreation().
    if (url.pathname === "/control/creations" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      return Response.json({ configurations: await control(ctx.exports).getCreations(label) });
    }

    // Body: {"label": "..."} -> {"attempts": number, "settled": number}
    // `settled` is read first, so equal counts mean nothing was in flight in between.
    if (url.pathname === "/control/apply-attempts" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      const settled = await control(ctx.exports).getApplySettled(label);
      return Response.json({ attempts: await control(ctx.exports).getApplyAttempts(label), settled });
    }

    // One-shot: the next describe() of a connection to `resourceUrl` waits for
    // /control/release-describe; /control/describe-parked says whether it is waiting yet.
    // Body: {"resourceUrl": "..."}
    if (url.pathname === "/control/hold-next-describe" && req.method === "POST") {
      const { resourceUrl } = body as Record<string, unknown>;
      if (!isNonEmptyString(resourceUrl)) return badRequest("`resourceUrl` must be a non-empty string");
      await control(ctx.exports).holdNextDescribe(resourceUrl);
      return new Response(null, { status: 204 });
    }

    // Body: {"resourceUrl": "..."} -> {"parked": boolean}
    if (url.pathname === "/control/describe-parked" && req.method === "POST") {
      const { resourceUrl } = body as Record<string, unknown>;
      if (!isNonEmptyString(resourceUrl)) return badRequest("`resourceUrl` must be a non-empty string");
      return Response.json({ parked: await control(ctx.exports).isDescribeParked(resourceUrl) });
    }

    // Body: {"resourceUrl": "..."}
    if (url.pathname === "/control/release-describe" && req.method === "POST") {
      const { resourceUrl } = body as Record<string, unknown>;
      if (!isNonEmptyString(resourceUrl)) return badRequest("`resourceUrl` must be a non-empty string");
      await control(ctx.exports).releaseDescribe(resourceUrl);
      return new Response(null, { status: 204 });
    }

    // One-shot: the next applyAction() for `label` waits for /control/release-apply.
    // Body: {"label": "..."}
    if (url.pathname === "/control/hold-next-apply" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      await control(ctx.exports).holdNextApply(label);
      return new Response(null, { status: 204 });
    }

    // Body: {"label": "..."}
    if (url.pathname === "/control/release-apply" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      await control(ctx.exports).releaseApply(label);
      return new Response(null, { status: 204 });
    }

    // One-shot: the next applyAction() for `label` throws `reason` without applying.
    // Body: {"label": "...", "reason": "..."}
    if (url.pathname === "/control/fail-next-apply" && req.method === "POST") {
      const { label, reason } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      if (reason !== undefined && typeof reason !== "string") {
        return badRequest("`reason` must be a string when present");
      }
      await control(ctx.exports).failNextApply(
          label, reason ?? "The test gatekeeper failed to apply this action.");
      return new Response(null, { status: 204 });
    }

    // The BranchTestGatekeeper.applyActions() calls for `label`, and the knobs that stop them.
    // Bodies: {"label"} -> {"lists": [{"branch", "actions"}, ...]}; {"label", "limit": number |
    // null}; {"label", "action", "message", "retryable"}; {"label"}; {"label", "actions": number[]}.
    // Runs gatekeeper-kit's branch harness against a fresh KitTestGatekeeper. Body: {"label"} ->
    // 204, or 500 with what the harness found.
    if (url.pathname === "/control/kit-harness" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      try {
        await control(ctx.exports).runKitHarness(label);
      } catch (error) {
        return new Response(error instanceof Error ? error.message : String(error), { status: 500 });
      }
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/control/apply-lists" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      return Response.json({ lists: await control(ctx.exports).getApplyLists(label) });
    }
    if (url.pathname === "/control/apply-limit" && req.method === "POST") {
      const { label, limit } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      if (limit !== null && typeof limit !== "number") return badRequest("`limit` must be a number or null");
      await control(ctx.exports).setApplyLimit(label, limit);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/control/fail-list" && req.method === "POST") {
      const { label, action, message, retryable } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      if (typeof action !== "number") return badRequest("`action` must be a number");
      if (!isNonEmptyString(message)) return badRequest("`message` must be a non-empty string");
      if (typeof retryable !== "boolean") return badRequest("`retryable` must be a boolean");
      await control(ctx.exports).failListAt(label, { action, message, retryable });
      return new Response(null, { status: 204 });
    }
    // The KitTestGatekeeper.stageActions() calls for the thing at `resourceUrl`, and a one-shot
    // that makes the next one throw before ("fail") or after ("lose") the kit's write. Bodies:
    // {"resourceUrl"} -> {"lists": [{"branch", "actions"}, ...]}; {"resourceUrl", "how"}.
    if (url.pathname === "/control/stage-lists" && req.method === "POST") {
      const { resourceUrl } = body as Record<string, unknown>;
      if (!isNonEmptyString(resourceUrl)) return badRequest("`resourceUrl` must be a non-empty string");
      return Response.json({ lists: await control(ctx.exports).getStageLists(resourceUrl) });
    }
    if (url.pathname === "/control/fail-next-stage" && req.method === "POST") {
      const { resourceUrl, how } = body as Record<string, unknown>;
      if (!isNonEmptyString(resourceUrl)) return badRequest("`resourceUrl` must be a non-empty string");
      if (how !== "fail" && how !== "lose") return badRequest("`how` must be \"fail\" or \"lose\"");
      await control(ctx.exports).failNextStage(resourceUrl, how);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/control/lose-next-list" && req.method === "POST") {
      const { label } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      await control(ctx.exports).loseNextList(label);
      return new Response(null, { status: 204 });
    }
    if (url.pathname === "/control/reject-also" && req.method === "POST") {
      const { label, actions } = body as Record<string, unknown>;
      if (!isNonEmptyString(label)) return badRequest("`label` must be a non-empty string");
      if (!Array.isArray(actions) || !actions.every(action => typeof action === "number")) {
        return badRequest("`actions` must be an array of numbers");
      }
      await control(ctx.exports).rejectAlso(label, actions);
      return new Response(null, { status: 204 });
    }

    // Fire a hook through the initiator its controller's enable() stored, as an event about the
    // binding at `resourceUrl` whose reads depended on `subresources` (see TestControl.fireHook()).
    // Body: {"key": "...", "value": number, "resourceUrl"?: "...", "subresources"?: string[]}
    // -> {"fired": true} | {"error": string}
    if (url.pathname === "/control/fire-hook" && req.method === "POST") {
      const { key, value, resourceUrl, subresources } = body as Record<string, unknown>;
      if (!isNonEmptyString(key)) return badRequest("`key` must be a non-empty string");
      if (typeof value !== "number") return badRequest("`value` must be a number");
      if (resourceUrl !== undefined && !isNonEmptyString(resourceUrl)) {
        return badRequest("`resourceUrl` must be a non-empty string when present");
      }
      if (subresources !== undefined &&
          (!Array.isArray(subresources) || !subresources.every(isNonEmptyString))) {
        return badRequest("`subresources` must be an array of non-empty strings");
      }
      if (subresources !== undefined && resourceUrl === undefined) {
        return badRequest("`subresources` needs `resourceUrl`");
      }
      return Response.json(
          await control(ctx.exports).fireHook(key, value, resourceUrl, subresources));
    }

    // Queue a value for the hooks TestSession.subscribe() bound as `name` and deliver what is due
    // (see TestControl.queueHook()); a repeated `id` is not delivered again.
    // Body: {"name": "...", "id": "...", "value": number} -> {"hooks": number}
    if (url.pathname === "/control/queue-hook" && req.method === "POST") {
      const { name, id, value } = body as Record<string, unknown>;
      if (!isNonEmptyString(name)) return badRequest("`name` must be a non-empty string");
      if (!isNonEmptyString(id)) return badRequest("`id` must be a non-empty string");
      if (typeof value !== "number") return badRequest("`value` must be a number");
      return Response.json(await control(ctx.exports).queueHook(name, id, value));
    }

    // Call the stub a session's keepSelfStub() stored.
    // Body: {"key": "..."} -> {"label": string} | {"error": string}
    if (url.pathname === "/control/call-self-stub" && req.method === "POST") {
      const { key } = body as Record<string, unknown>;
      if (!isNonEmptyString(key)) return badRequest("`key` must be a non-empty string");
      return Response.json(await control(ctx.exports).callSelfStub(key));
    }

    // Body: {"key": "..."} -> {"enabled": boolean, "target"?: HookTargetMetadata, "disableCount"}
    if (url.pathname === "/control/hook-state" && req.method === "POST") {
      const { key } = body as Record<string, unknown>;
      if (!isNonEmptyString(key)) return badRequest("`key` must be a non-empty string");
      return Response.json(await control(ctx.exports).getHookState(key));
    }

    // Make this Worker issue a subrequest, so a test can prove that Worker-originated fetches really
    // do route through the interceptor rather than out to the internet.
    //
    // Reports the status rather than just succeeding or failing, because an intercepted-and-rejected
    // request does not reject here: the harness proxies outbound fetches and turns a proxy-side
    // failure into a synthetic 500.
    // Body: {"url": "..."} -> {"status": number} | {"error": string}
    if (url.pathname === "/control/fetch-probe" && req.method === "POST") {
      const { url: target } = body as Record<string, unknown>;
      if (!isNonEmptyString(target)) return badRequest("`url` must be a non-empty string");
      try {
        return Response.json({ status: (await fetch(target)).status });
      } catch (err) {
        return Response.json({ error: String(err) });
      }
    }

    return new Response("Not Found", { status: 404 });
  },
};
