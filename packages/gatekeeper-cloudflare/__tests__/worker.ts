// Test worker for the workerd suite. Re-exports the production entrypoints so miniflare can bind the
// Durable Objects, and adds a hook Durable Object for the code that depends on `ctx.props`.
//
// `TestHooks` has to be a Durable Object rather than a WorkerEntrypoint: a `DurableObjectClass` from
// `ctx.exports.X({props})` is only reachable through `ctx.facets`, which is the same way the overseer
// instantiates a gatekeeper in production.

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type {
  ActionDescription,
  ApprovalQueue,
  ConnectHandoff,
  GatekeeperUser,
  GatekeeperUserVerifier,
  GitCache,
  GitObjectType,
  GitOid,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { CloudflareObservabilitySession } from "../src/types.js";
import type { CloudflareWorkerScriptSession } from "../src/worker-script-types.js";
import {
  CloudflareObservabilityGatekeeper,
  CloudflareVerifier,
  CloudflareWorkerScriptGatekeeper,
  type CloudflareWorkerScriptGatekeeperProps,
  GatekeeperUserImpl,
  GatekeeperVendor,
  UserAccount as ProdUserAccount,
} from "../src/cloudflare.js";
import {
  ALL_CLOUDFLARE_RESOURCES,
  WORKER_ADMIN_GRANT,
  WORKER_SCRIPT_RESOURCE,
  accountObservabilityUrl,
  workerAccountUrl,
  workerObservabilityUrl,
  workerScriptUrl,
} from "../src/resources.js";
import {
  type MockWorkerConfig,
  type MockWorkersRouterOptions,
  cfAuthError,
  cfErr,
  cfNotFound,
  cfOk,
  createMockWorkersRouter,
  readMockVersionUpload,
} from "./helpers/mock-cf-workers-api.js";

export { default } from "../src/cloudflare.js";
export {
  CloudflareObservabilityGatekeeper,
  CloudflareVerifier,
  CloudflareWorkerScriptGatekeeper,
  GatekeeperUserImpl,
  GatekeeperVendor,
} from "../src/cloudflare.js";
export type {
  CloudflareVerifierApi,
  CloudflareWorkerScriptGatekeeperProps,
} from "../src/cloudflare.js";

/** Test subclass adding read-only key inspection for workerd secret-lease assertions. */
export class UserAccount extends ProdUserAccount {
  listStagedSecretKeyLeasesForTest(scope?: string): string[] {
    const prefix = scope ? `stagedSecretKey:${scope}:` : "stagedSecretKey:";
    return [...this.ctx.storage.kv.list<unknown>({ prefix })].map(([key]) => key);
  }

  backdateStagedSecretKeysForTest(scope: string, staleTimestampMs: number, handle?: string): number {
    const prefix = handle ? `stagedSecretKey:${scope}:${handle}` : `stagedSecretKey:${scope}:`;
    let count = 0;
    for (const [key, raw] of Array.from(this.ctx.storage.kv.list<unknown>({ prefix }))) {
      if (handle && key !== prefix) continue;
      if (!raw || typeof raw !== "object") continue;
      this.ctx.storage.kv.put(key, {
        ...(raw as Record<string, unknown>),
        expiresAt: staleTimestampMs,
      });
      count++;
    }
    return count;
  }

  async getAlarmForTest(): Promise<number | null> {
    return this.ctx.storage.getAlarm();
  }

  hasOAuthConnectionForTest(): boolean {
    return this.ctx.storage.kv.get("identity") !== undefined;
  }
}

/**
 * Undecorated subclass so vitest-pool-workers registers the WorkerEntrypoint in `ctx.exports`
 * under the capnweb-validate Vite plugin (matching gatekeeper-gitlab/gatekeeper-microsoft).
 */
export class TestVendor extends GatekeeperVendor {}
export const pendingUserWaitUntils: Promise<unknown>[] = [];

export async function flushUserWaitUntils(): Promise<void> {
  while (pendingUserWaitUntils.length > 0) {
    const batch = pendingUserWaitUntils.splice(0, pendingUserWaitUntils.length);
    await Promise.allSettled(batch);
  }
}

export class TestUser extends GatekeeperUserImpl {
  constructor(
    ctx: ConstructorParameters<typeof GatekeeperUserImpl>[0],
    env: ConstructorParameters<typeof GatekeeperUserImpl>[1],
  ) {
    super(ctx, env);
    const origWaitUntil = ctx.waitUntil.bind(ctx);
    ctx.waitUntil = (promise: Promise<unknown>) => {
      pendingUserWaitUntils.push(promise);
      return origWaitUntil(promise);
    };
  }
}

export class TestCloudflareVerifier extends CloudflareVerifier {}

/** Test subclass adding read-only KV inspection and stale-record backdating for workerd tests. */
export class TestInspectableWorkerScriptGatekeeper extends CloudflareWorkerScriptGatekeeper {
  listPendingSecretKeys(): string[] {
    return [...this.ctx.storage.kv.list<unknown>({ prefix: "PendingSecret:" })].map(([k]) => k);
  }

  readRawPendingSecret(handle: string): unknown {
    return this.ctx.storage.kv.get(`PendingSecret:${handle}`);
  }

  listFileAllocKeys(): string[] {
    return [...this.ctx.storage.kv.list<unknown>({ prefix: "WorkerFileAlloc:" })]
      .map(([k]) => k)
      .filter((k) => !k.endsWith("totalBytes"));
  }

  /** Simulates a crash after journal staging (before submitAction completed) so stale-expiry sweep can be tested. */
  markActionStagedForRestartTest(actionId: number): void {
    const key = `WorkerScriptActions:action:${actionId}`;
    const raw = this.ctx.storage.kv.get<Record<string, unknown>>(key);
    if (raw) {
      this.ctx.storage.kv.put(key, { ...raw, state: "staged" });
    }
  }

  /** Test-only helper to inspect a raw journal record in DO KV (verifies no plaintext secret is persisted). */
  readRawJournalRecord(actionId: number): unknown {
    return this.ctx.storage.kv.get(`WorkerScriptActions:action:${actionId}`);
  }

  /** Simulates an in-flight approved action whose journal record has been transitioned to "claimed". */
  markActionClaimedForTest(actionId: number): void {
    const key = `WorkerScriptActions:action:${actionId}`;
    const raw = this.ctx.storage.kv.get<Record<string, unknown>>(key);
    if (raw) {
      this.ctx.storage.kv.put(key, { ...raw, state: "claimed" });
    }
  }

  async backdateStagedRecords(staleTimestampMs: number): Promise<void> {
    for (const [key, raw] of Array.from(
      this.ctx.storage.kv.list<Record<string, unknown>>({ prefix: "WorkerScriptActions:action:" }),
    )) {
      if (!raw || raw.state !== "staged" || !raw.action) continue;
      const action = raw.action as { payload?: Record<string, unknown> };
      this.ctx.storage.kv.put(key, {
        ...raw,
        action: { ...action, payload: { ...action.payload, stagedAt: staleTimestampMs } },
      });
    }
    for (const [key, raw] of Array.from(
      this.ctx.storage.kv.list<unknown>({ prefix: "PendingSecret:" }),
    )) {
      if (!raw || typeof raw !== "object") continue;
      this.ctx.storage.kv.put(key, {
        ...(raw as Record<string, unknown>),
        createdAt: staleTimestampMs,
      });
    }
    for (const [key, raw] of Array.from(
      this.ctx.storage.kv.list<unknown>({ prefix: "WorkerFileAlloc:" }),
    )) {
      if (key.endsWith("totalBytes") || !raw || typeof raw !== "object") continue;
      this.ctx.storage.kv.put(key, {
        ...(raw as Record<string, unknown>),
        createdAt: staleTimestampMs,
      });
    }
    const props = this.ctx.props;
    const scope = this.ctx.storage.kv.get<string>("PendingSecretScope");
    if (!("creation" in props) && typeof scope === "string" && scope.length > 0) {
      const account = this.ctx.exports.UserAccount.get(
        this.ctx.exports.UserAccount.idFromString(props.userObjectId),
      ) as unknown as Fetcher<UserAccount>;
      await account.backdateStagedSecretKeysForTest(scope, staleTimestampMs);
    }
  }
}

type GatekeeperProps = {
  userObjectId: string;
  accountId: string;
  workerName?: string;
};

export type TestExports = {
  CloudflareObservabilityGatekeeper(options: {
    props: GatekeeperProps;
  }): DurableObjectClass<CloudflareObservabilityGatekeeper>;
  CloudflareWorkerScriptGatekeeper(options: {
    props: CloudflareWorkerScriptGatekeeperProps;
  }): DurableObjectClass<CloudflareWorkerScriptGatekeeper>;
  TestInspectableWorkerScriptGatekeeper(options: {
    props: CloudflareWorkerScriptGatekeeperProps;
  }): DurableObjectClass<TestInspectableWorkerScriptGatekeeper>;
  TestVendor: Fetcher<TestVendor>;
  TestUser(options: { props: { userObjectId: string } }): Fetcher<TestUser>;
  TestCloudflareVerifier(options: {
    props: { userObjectId: string };
  }): Fetcher<TestCloudflareVerifier>;
  TestConnectCallback(options: { props: { label: string } }): Fetcher<TestConnectCallback>;
};

/** Stands in for the git cache the overseer passes to `applyAction()`. */
class TestGitCache extends RpcTarget implements GitCache {
  async get(_id: GitOid): Promise<{ type: GitObjectType; content: Uint8Array } | null> {
    throw new Error("not implemented");
  }
  async has(_id: GitOid): Promise<boolean> {
    throw new Error("not implemented");
  }
  async stat(_id: GitOid): Promise<{ type: GitObjectType; size: number } | null> {
    throw new Error("not implemented");
  }
  async put(_type: GitObjectType, _content: Uint8Array): Promise<GitOid> {
    throw new Error("not implemented");
  }
  async advertiseCommit(_commitId: GitOid): Promise<void> {
    throw new Error("not implemented");
  }
  async buildPack(): Promise<ReadableStream<Uint8Array>> {
    throw new Error("not implemented");
  }
  async consumePack(_pack: ReadableStream<Uint8Array>): Promise<GitOid[]> {
    throw new Error("not implemented");
  }
  async isAncestor(_ancestor: GitOid, _descendant: GitOid): Promise<boolean> {
    throw new Error("not implemented");
  }
}

/** Minimal approval queue stub for testing observability session reads on existing bindings. */
class TestApprovalQueue extends RpcTarget {
  async authorizeObservation(_description: ObservationDescription): Promise<void> {}
  async submitAction(_action: number, _description: ActionDescription): Promise<void> {}
  async bindHook(): Promise<void> {}
}

/** Recording approval queue for Workers Deploy end-to-end workerd tests. */
class RecordingApprovalQueue extends RpcTarget {
  readonly observations: ObservationDescription[] = [];
  readonly actions: Array<{ id: number; description: ActionDescription }> = [];
  constructor(private readonly failObservationsWith?: string) {
    super();
  }
  async authorizeObservation(description: ObservationDescription): Promise<void> {
    if (this.failObservationsWith) throw new Error(this.failObservationsWith);
    this.observations.push(description);
  }
  async submitAction(action: number, description: ActionDescription): Promise<void> {
    this.actions.push({ id: action, description });
  }
  async bindHook(): Promise<void> {}
}

type ObservabilitySessionHandle = CloudflareObservabilitySession & Disposable;
type WorkerSessionHandle = CloudflareWorkerScriptSession & Disposable;

/** Stands in for another user's Cloudflare account during an observer access check. */
class TestVerifier extends RpcTarget {
  readonly asked: string[] = [];

  constructor(private readonly outcome: boolean | string) {
    super();
  }

  async hasObservabilityAccess(): Promise<boolean> {
    if (typeof this.outcome === "string") throw new Error(this.outcome);
    return this.outcome;
  }

  async checkTelemetryAccess(accountIds: string[]): Promise<boolean[]> {
    this.asked.push(...accountIds);
    if (typeof this.outcome === "string") throw new Error(this.outcome);
    return accountIds.map(() => this.outcome === true);
  }
}

/** The labels of the `TestConnectCallback`s notified of credential expiry, in arrival order. */
export const expiryNotices: string[] = [];
/** The labels of the `TestConnectCallback`s notified of credential restoration. */
export const restoredNotices: string[] = [];
/** The labels of the `TestConnectCallback`s notified of description-only refresh. */
export const descriptionRefreshNotices: string[] = [];
/** Recorded connect failures from `TestConnectCallback`. */
export const connectFailures: Array<{ label: string; reason: string }> = [];
/** Recorded connect/reconnect completions from `TestConnectCallback`. */
export const connectCompletions: Array<{
  label: string;
  kind: "complete" | "reconnect";
  stageId?: string;
}> = [];
/** Optional per-label hooks for injecting async races or failures in `TestConnectCallback`. */
export const callbackHooks = new Map<
  string,
  {
    onCredentialsExpired?: (stageId?: string) => Promise<void>;
    onCredentialsRestored?: () => Promise<void>;
    onRefreshDescription?: () => Promise<void>;
    onReconnectComplete?: (stageId: string) => Promise<void>;
  }
>();

/** Stands in for the Workshop's connect callback, which an account stores to report expiry. */
export class TestConnectCallback extends WorkerEntrypoint<Env, { label: string }> {
  async credentialsExpired(stageId?: string): Promise<void> {
    expiryNotices.push(this.ctx.props.label);
    await callbackHooks.get(this.ctx.props.label)?.onCredentialsExpired?.(stageId);
  }

  async credentialsRestored(): Promise<void> {
    restoredNotices.push(this.ctx.props.label);
    await callbackHooks.get(this.ctx.props.label)?.onCredentialsRestored?.();
  }

  async refreshDescription(): Promise<void> {
    descriptionRefreshNotices.push(this.ctx.props.label);
    await callbackHooks.get(this.ctx.props.label)?.onRefreshDescription?.();
  }

  async connectFailed(reason: string): Promise<void> {
    connectFailures.push({ label: this.ctx.props.label, reason });
  }

  async complete(_user: Fetcher<GatekeeperUser>, _expiresAt?: Date): Promise<ConnectHandoff> {
    connectCompletions.push({ label: this.ctx.props.label, kind: "complete" });
    return { targetOrigin: "https://workshop.test", ticket: `ticket-${this.ctx.props.label}` };
  }

  async reconnectComplete(stageId: string, _expiresAt?: Date): Promise<ConnectHandoff> {
    connectCompletions.push({ label: this.ctx.props.label, kind: "reconnect", stageId });
    await callbackHooks.get(this.ctx.props.label)?.onReconnectComplete?.(stageId);
    return { targetOrigin: "https://workshop.test", ticket: `reconnect-${stageId}` };
  }
}

async function withMockFetch<T>(
  handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  fn: () => Promise<T>,
): Promise<T> {
  const orig = globalThis.fetch;
  globalThis.fetch = handler as typeof fetch;
  try {
    return await fn();
  } finally {
    globalThis.fetch = orig;
  }
}

async function withMockWorkers<T>(
  options: MockWorkersRouterOptions,
  fn: () => Promise<T>,
): Promise<T> {
  return withMockFetch(createMockWorkersRouter(options), fn);
}

async function openWorkerSession<T>(
  gk: { startSession(queue: ApprovalQueue): Promise<unknown> },
  queue: RecordingApprovalQueue,
  fn: (session: CloudflareWorkerScriptSession) => Promise<T>,
): Promise<T> {
  const session = (await gk.startSession(
    new RpcStub(queue) as unknown as ApprovalQueue,
  )) as unknown as WorkerSessionHandle;
  try {
    return await fn(session);
  } finally {
    session[Symbol.dispose]();
  }
}

const V1_UUID = "00000001-0001-4000-8000-000000000001";
const V2_UUID = "00000002-0002-4000-8000-000000000002";

const mockWorkerBindings = (secretText: string) => [
  { name: "KV_STORE", type: "kv_namespace", namespace_id: "kv-1" },
  { name: "STRIPE_API_KEY", type: "secret_text", text: secretText },
];

function baseMockWorker(scriptName: string, extra?: Partial<MockWorkerConfig>): MockWorkerConfig {
  const runtime = { compatibility_date: "2026-01-15", compatibility_flags: ["nodejs_compat"], usage_model: "standard" };
  return {
    scriptName,
    workerId: "worker-uuid-1234",
    workerExtra: { previews_base_config: { env: { SECRET_ENV: { type: "secret_text", text: "sk_live_preview_env_secret" } } } },
    subdomain: { enabled: true, previews_enabled: false, preview_url_suffix: `-${scriptName}.example.workers.dev` },
    settings: { ...runtime, observability: { enabled: true, logs: { enabled: false } }, limits: { cpu_ms: 50 }, placement: { mode: "smart" }, bindings: mockWorkerBindings("sk_live_settings_secret") },
    secrets: [
      { name: "STRIPE_API_KEY", type: "secret_text", text: "sk_live_upstream_list_secret_must_strip" },
      { name: "SIGNING_KEY", type: "secret_key", key_jwk: { kty: "oct", k: "upstream_jwk_secret_must_strip" } },
    ],
    versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
    versionDetails: {
      [V1_UUID]: {
        id: V1_UUID,
        number: 1,
        main_module: "index.js",
        ...runtime,
        handlers: ["fetch"],
        bindings: mockWorkerBindings("sk_live_modern_version_secret"),
        resources: { script: { handlers: ["fetch"] }, script_runtime: runtime, bindings: mockWorkerBindings("sk_live_legacy_version_secret") },
        modules: [
          { name: "index.js", content_type: "application/javascript+module", content_base64: btoa('export default { fetch() { return new Response("live"); } };') },
          { name: "helper.wasm", content_type: "application/wasm", content_base64: btoa("\0asm") },
        ],
      },
    },
    deployments: [{ id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
    ...extra,
  };
}


export class TestHooks extends DurableObject<Cloudflare.Env> {
  #gatekeeper(facetName: string, props: GatekeeperProps) {
    const exports = this.ctx.exports as unknown as TestExports;
    return this.ctx.facets.get<CloudflareObservabilityGatekeeper>(facetName, () => ({
      class: exports.CloudflareObservabilityGatekeeper({ props }),
    }));
  }

  #workerGatekeeper(facetName: string, props: CloudflareWorkerScriptGatekeeperProps) {
    const exports = this.ctx.exports as unknown as TestExports;
    return this.ctx.facets.get<TestInspectableWorkerScriptGatekeeper>(facetName, () => ({
      class: exports.TestInspectableWorkerScriptGatekeeper({ props }),
    }));
  }

  async addObserver(
    facetName: string,
    props: GatekeeperProps,
    outcome: boolean | string,
  ): Promise<string | null> {
    const verifier = new RpcStub(
      new TestVerifier(outcome),
    ) as unknown as Fetcher<GatekeeperUserVerifier>;
    try {
      await this.#gatekeeper(facetName, props).addObserver("observer-1", verifier);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async verifyObserverAccess(
    facetName: string,
    props: GatekeeperProps,
    outcomes: Record<string, boolean | string>,
    subresources: string[],
  ): Promise<{ result: string[] | string; asked: Record<string, string[]> }> {
    const verifiers = Object.entries(outcomes).map(([id, outcome]) => ({
      id,
      target: new TestVerifier(outcome),
    }));
    const observers = verifiers.map(({ id, target }) => ({
      id,
      verifier: new RpcStub(target) as unknown as Fetcher<GatekeeperUserVerifier>,
    }));
    let result: string[] | string;
    try {
      ({ allowedObserverIds: result } = await this.#gatekeeper(
        facetName,
        props,
      ).verifyObserverAccess(observers, subresources));
    } catch (error) {
      result = error instanceof Error ? error.message : String(error);
    }
    return {
      result,
      asked: Object.fromEntries(verifiers.map(({ id, target }) => [id, target.asked])),
    };
  }

  async checkConnectedObserver(
    facetName: string,
    props: GatekeeperProps,
    observerUserObjectId: string,
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[]; admitted: boolean }> {
    const exports = this.ctx.exports as unknown as TestExports;
    const verifier = exports.TestCloudflareVerifier({
      props: { userObjectId: observerUserObjectId },
    });
    const binding = this.#gatekeeper(facetName, props);
    const { allowedObserverIds } = await binding.verifyObserverAccess(
      [{ id: "observer", verifier }],
      subresources,
    );
    let admitted = true;
    try {
      await binding.addObserver("observer", verifier);
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !error.message.includes("does not have access to the bound Workers telemetry")
      )
        throw error;
      admitted = false;
    }
    return { allowedObserverIds, admitted };
  }

  async checkConnectedObserverError(
    facetName: string,
    props: GatekeeperProps,
    observerUserObjectId: string,
    subresources: string[],
  ): Promise<string | null> {
    try {
      await this.checkConnectedObserver(facetName, props, observerUserObjectId, subresources);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async ensureResources(userObjectId: string, patterns: string[]): Promise<{ url?: string }> {
    const exports = this.ctx.exports as unknown as TestExports;
    return exports.TestUser({ props: { userObjectId } }).ensureResources(patterns);
  }

  async ensureResourcesError(userObjectId: string, patterns: string[]): Promise<string | null> {
    const exports = this.ctx.exports as unknown as TestExports;
    try {
      await exports.TestUser({ props: { userObjectId } }).ensureResources(patterns);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async reconnectUser(userObjectId: string): Promise<{ url: string }> {
    const exports = this.ctx.exports as unknown as TestExports;
    return exports.TestUser({ props: { userObjectId } }).reconnect();
  }

  async connectAccountError(
    label: string,
    options?: {
      scopes?: "auth" | "full";
      resourceUrlPatterns?: string[];
      resourceTypeIds?: string[];
    },
  ): Promise<string | null> {
    const exports = this.ctx.exports as unknown as TestExports;
    const callback = exports.TestConnectCallback({ props: { label } });
    try {
      await exports.TestVendor.connectAccount(callback, options);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async describeResource(
    facetName: string,
    props: GatekeeperProps,
  ): Promise<{ url: string; title: string; suggestedBindingName: string }> {
    const { url, title, suggestedBindingName } = await this.#gatekeeper(
      facetName,
      props,
    ).describe();
    return { url, title, suggestedBindingName };
  }

  async applyActionMessage(facetName: string, props: GatekeeperProps): Promise<string> {
    try {
      await this.#gatekeeper(facetName, props).applyAction(1, new RpcStub(new TestGitCache()));
      return "did not throw";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async listEventsError(facetName: string, props: GatekeeperProps): Promise<string | null> {
    const queue = new RpcStub(new TestApprovalQueue()) as unknown as ApprovalQueue;
    const session = (await this.#gatekeeper(facetName, props).startSession(
      queue,
    )) as unknown as ObservabilitySessionHandle;
    try {
      await session.listEvents({ limit: 5 });
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    } finally {
      session[Symbol.dispose]();
    }
  }

  // ---- PR 1399 Production Platform & Workers Deploy Scenarios ----

  async inspectAllProductionGatekeepers(
    userObjectId: string,
    ids: { accountId: string; scriptName: string; workerName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const urls = [
      accountObservabilityUrl(ids.accountId),
      workerObservabilityUrl(ids.accountId, ids.workerName),
      workerScriptUrl(ids.accountId, ids.scriptName),
    ];
    return withMockWorkers(
      {
        workers: [baseMockWorker(ids.scriptName)],
        fallback: (ctx) =>
          ctx.pathname.endsWith("/workers/scripts")
            ? cfOk([{ id: ids.scriptName }])
            : cfErr(503, "Upstream 503", 10000),
      },
      async () => {
        const entries = [];
        for (let i = 0; i < ALL_CLOUDFLARE_RESOURCES.length; i++) {
          const resource = ALL_CLOUDFLARE_RESOURCES[i]!;
          const resolved = await user.getGatekeeperClassFor(urls[i]!);
          const facet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
            `inspect-prod-${userObjectId}-${i}`,
            () => ({
              class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
            }),
          );
          (resolved as unknown as Disposable)[Symbol.dispose]?.();
          const desc = await facet.describe();
          const types = await facet.getTypeScriptTypes();
          const autoApprovable = await facet.getAutoApprovableActions();
          const verifier = exports.TestCloudflareVerifier({ props: { userObjectId } });
          const pinnedWorkerId = baseMockWorker(ids.scriptName).workerId!;
          const subresources =
            resource.id === WORKER_SCRIPT_RESOURCE.id
              ? [`account/${ids.accountId}/worker/${pinnedWorkerId}`]
              : [`account/${ids.accountId}`];
          let observerAllowed: string[] = [];
          let observerError: string | null = null;
          try {
            ({ allowedObserverIds: observerAllowed } = await facet.verifyObserverAccess(
              [{ id: "obs-1", verifier }],
              subresources,
            ));
          } catch (err) {
            observerError = err instanceof Error ? err.message : String(err);
          }
          entries.push({
            resourceId: resource.id,
            describedUrl: desc.url,
            title: desc.title,
            suggestedBindingName: desc.suggestedBindingName,
            typesLength: types.length,
            autoApprovable,
            observerAllowed,
            observerError,
          });
        }
        return { entries };
      },
    );
  }

  async inspectAllConfigurators(userObjectId: string, accountId: string) {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    return withMockWorkers(
      {
        workers: [baseMockWorker("billing-worker")],
        fallback: (ctx) => {
          if (ctx.pathname === "/client/v4/accounts") {
            return cfOk([{ id: accountId, name: "Acme Corp" }]);
          }
          if (ctx.pathname === `/client/v4/accounts/${accountId}/workers/scripts`) {
            return cfOk([{ id: "billing-worker" }]);
          }
          return cfNotFound();
        },
      },
      async () => {
        const frames = [];
        for (const resource of ALL_CLOUDFLARE_RESOURCES) {
          const frame = await user.startResourceConfigurator(resource.urlPattern);
          const ui = frame.ui as unknown as {
            listAccounts(q?: string): Promise<Array<{ id?: string; value?: string }>>;
          };
          const accounts = await ui.listAccounts("");
          frames.push({
            resourceId: resource.id,
            htmlLength: frame.iframeHtml.length,
            accountsCount: accounts.length,
          });
          (frame as unknown as Disposable)[Symbol.dispose]?.();
        }
        return { frames };
      },
    );
  }

  async runOAuthScopeElevationScenario(userObjectId: string) {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const grantedBefore = await user.ensureResources([ALL_CLOUDFLARE_RESOURCES[0]!.urlPattern]);
    const elevate = await user.ensureResources([WORKER_SCRIPT_RESOURCE.urlPattern]);
    let requestedScopes: string[] = [];
    if (elevate.url) {
      const nonce = new URL(elevate.url).pathname.split("/").at(-1)!;
      const account = this.ctx.exports.UserAccount.get(
        this.ctx.exports.UserAccount.idFromString(userObjectId),
      ) as unknown as Fetcher<UserAccount>;
      const flow = await account.beginOAuthFlow(nonce);
      requestedScopes = flow?.scopes ?? [];
    }
    const grantedAfter = await user.ensureResources([ALL_CLOUDFLARE_RESOURCES[0]!.urlPattern]);
    return {
      obsAlreadyGranted: grantedBefore.url === undefined,
      hasElevateUrl: elevate.url !== undefined,
      requestedScopes,
      partialScopePreserved: grantedAfter.url === undefined,
    };
  }

  async runWorkersDeployScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = baseMockWorker(ids.scriptName).workerId!;
    const props: CloudflareWorkerScriptGatekeeperProps = {
      userObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
    };
    const gk = this.#workerGatekeeper("workers-deploy-e2e", props);
    const queue = new RecordingApprovalQueue();
    const gitCache = new RpcStub(new TestGitCache());

    let uploadedMetadata: Record<string, unknown> | undefined;
    let uploadedModuleText: string | undefined;
    const deployBodies: unknown[] = [];
    let secretPutCount = 0;
    let secretPutValue: string | undefined;
    let secretDeleted = false;
    let scriptDeleted = false;

    const worker = baseMockWorker(ids.scriptName, {
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        uploadedMetadata = parsed.metadata;
        uploadedModuleText = parsed.moduleTexts.get("index.js");
        worker.versions = [
          { id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
          ...(worker.versions ?? []),
        ];
        return cfOk({ id: V2_UUID, number: 2 });
      },
      onPostDeployments: async (ctx) => {
        deployBodies.push(await ctx.json());
        return cfOk({ id: "33333333-3333-4333-8333-333333333333" });
      },
      onPutSecret: async (ctx) => {
        secretPutCount++;
        const body = (await ctx.json()) as { text?: string };
        secretPutValue = body.text;
        return cfOk({ name: "NEW_SECRET", type: "secret_text" });
      },
      onDeleteSecret: async () => {
        secretDeleted = true;
        return cfOk(null);
      },
      onDeleteScript: async () => {
        scriptDeleted = true;
        return cfOk(null);
      },
    });

    const account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(userObjectId),
    ) as unknown as Fetcher<UserAccount>;

    return withMockWorkers({ workers: [worker] }, async () => {
      return openWorkerSession(gk, queue, async (session) => {
        // 1. All 6 read methods + subresource observation checks
        const content = await session.getScriptContent();
        const settings = await session.getSettings();
        const subdomain = await session.getSubdomain();
        const versions = await session.listVersions();
        const versionDetail = await session.getVersion(V1_UUID);
        const deployments = await session.listDeployments();
        const secrets = await session.listSecrets();

        // 2. Code-only uploadVersion: auto-approvable when previewsEnabled is false
        await session.uploadVersion({
          mainModule: "index.js",
          modules: [
            {
              filename: "index.js",
              content: 'export default { fetch() { return new Response("v2"); } };',
            },
          ],
          message: "v2 code",
        });
        const codeAction = queue.actions.at(-1)!;
        await gk.applyAction(codeAction.id, gitCache);

        // 3. Config-change uploadVersion: escalates to manual approval
        await session.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          compatibilityDate: "2026-02-01",
          keepBindings: false,
        });
        const cfgAction = queue.actions.at(-1)!;
        await gk.rejectAction(cfgAction.id);
        const filesAfterReject = await gk.listFileAllocKeys();

        // 4. Deploy canary 80/20 + rollback 100%
        await session.deployVersion({
          versions: [
            { versionId: V1_UUID, percentage: 80 },
            { versionId: V2_UUID, percentage: 20 },
          ],
          message: "20% canary",
        });
        const deployAction = queue.actions.at(-1)!;
        await gk.applyAction(deployAction.id, gitCache);

        await session.rollbackDeployment({ versionId: V1_UUID, message: "revert canary" });
        const rollbackAction = queue.actions.at(-1)!;
        await gk.applyAction(rollbackAction.id, gitCache);

        // 5. putSecret: encrypted while pending (no plaintext in description or KV), key erased on apply/reject
        // Advance worker deployments to latest version V2 so Cloudflare 100% latest-version rule passes
        worker.deployments = [
          { id: "dep-latest", versions: [{ version_id: V2_UUID, percentage: 100 }] },
        ];
        const secretValue = "sk_live_never_leak_999";
        await session.putSecret({ name: "NEW_SECRET", text: secretValue });
        const secretAction = queue.actions.at(-1)!;
        const secretLeakedInDesc = JSON.stringify(secretAction.description).includes(secretValue);
        const secretKeyLeasesAfterSubmit = await account.listStagedSecretKeyLeasesForTest();
        const pendingKeysBeforeApply = await gk.listPendingSecretKeys();
        const pendingSecretHandle = pendingKeysBeforeApply[0]?.replace(/^PendingSecret:/, "") ?? "";
        const rawPendingSecret = await gk.readRawPendingSecret(pendingSecretHandle);
        const rawPendingSecretJson = JSON.stringify(rawPendingSecret ?? null);
        const secretLeakedInKv = rawPendingSecretJson.includes(secretValue);
        const rawPendingSecretIsEncrypted =
          typeof rawPendingSecret === "object" &&
          rawPendingSecret !== null &&
          (rawPendingSecret as Record<string, unknown>)["v"] === 1 &&
          typeof (rawPendingSecret as Record<string, unknown>)["ivBase64"] === "string" &&
          typeof (rawPendingSecret as Record<string, unknown>)["ciphertextBase64"] === "string" &&
          !("value" in rawPendingSecret);
        // #1452.8: staged journal record stores only opaque handle + byte length, never plaintext
        const rawSecretJournalJson = JSON.stringify((await gk.readRawJournalRecord(secretAction.id)) ?? null);
        const secretJournalHasHandle = rawSecretJournalJson.includes(pendingSecretHandle);
        const secretJournalHasLength = rawSecretJournalJson.includes(`"secretLength":${secretValue.length}`);
        const secretJournalLeakedPlaintext = rawSecretJournalJson.includes(secretValue);
        await gk.applyAction(secretAction.id, gitCache);
        const pendingKeysAfterApply = await gk.listPendingSecretKeys();
        const secretKeyLeasesAfterApply = await account.listStagedSecretKeyLeasesForTest();

        // Rejecting a pending putSecret also erases ciphertext and key lease
        await session.putSecret({ name: "REJECTED_SECRET", text: "sk_live_rejected_999" });
        const rejectedSecretAction = queue.actions.at(-1)!;
        await gk.rejectAction(rejectedSecretAction.id);
        const pendingKeysAfterReject = await gk.listPendingSecretKeys();
        const secretKeyLeasesAfterReject = await account.listStagedSecretKeyLeasesForTest();

        // 6. deleteSecret + deleteScript (manual approval)
        await session.deleteSecret("STRIPE_API_KEY");
        const delSecAction = queue.actions.at(-1)!;
        await gk.applyAction(delSecAction.id, gitCache);

        await session.deleteScript();
        const delScriptAction = queue.actions.at(-1)!;
        await gk.applyAction(delScriptAction.id, gitCache);

        const obsSubresources = Array.from(
          new Set(queue.observations.flatMap((o) => o.subresources ?? [])),
        ).toSorted();

        return {
          contentFormat: content.format,
          contentModules: content.modules.length,
          binaryOmitted:
            content.modules.find((m) => m.filename === "helper.wasm")?.content === undefined,
          settingsCompatDate: settings.compatibilityDate,
          settingsBindingsCount: settings.bindings.length,
          subdomainEnabled: subdomain.enabled,
          subdomainPreviewsEnabled: subdomain.previewsEnabled,
          versionsCount: versions.length,
          versionBindingsCount: versionDetail.bindings.length,
          deploymentsCount: deployments.length,
          secretsCount: secrets.length,
          secrets,
          obsSubresources,
          codeUploadTag: codeAction.description.actionKind?.tag,
          codeUploadAutoApprovable: codeAction.description.autoApprovable,
          uploadedKeepBindings: Array.isArray(uploadedMetadata?.["keep_bindings"])
            ? (uploadedMetadata["keep_bindings"] as string[])
            : [],
          uploadedLimitsJson: JSON.stringify(uploadedMetadata?.["limits"] ?? null),
          uploadedModuleText,
          cfgUploadTag: cfgAction.description.actionKind?.tag,
          cfgUploadAutoApprovable: cfgAction.description.autoApprovable,
          filesAfterRejectCount: filesAfterReject.length,
          deployAutoApprovable: deployAction.description.autoApprovable,
          rollbackAutoApprovable: rollbackAction.description.autoApprovable,
          deployBodiesCount: deployBodies.length,
          secretAutoApprovable: secretAction.description.autoApprovable,
          secretAwaitDecision: secretAction.description.awaitDecision,
          secretLeakedInDesc,
          secretLeakedInKv,
          rawPendingSecretIsEncrypted,
          secretJournalHasHandle,
          secretJournalHasLength,
          secretJournalLeakedPlaintext,
          secretKeyLeasesAfterSubmitCount: secretKeyLeasesAfterSubmit.length,
          secretKeyLeasesAfterApplyCount: secretKeyLeasesAfterApply.length,
          pendingKeysBeforeApplyCount: pendingKeysBeforeApply.length,
          pendingKeysAfterApplyCount: pendingKeysAfterApply.length,
          pendingKeysAfterRejectCount: pendingKeysAfterReject.length,
          secretKeyLeasesAfterRejectCount: secretKeyLeasesAfterReject.length,
          secretPutCount,
          secretPutMatchedValue: secretPutValue === secretValue,

          delSecAutoApprovable: delSecAction.description.autoApprovable,
          delSecAwaitDecision: delSecAction.description.awaitDecision,
          secretDeleted,
          delScriptAutoApprovable: delScriptAction.description.autoApprovable,
          scriptDeleted,
        };
      });
    });
  }

  async runGuardDriftAndExpiryScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const props: CloudflareWorkerScriptGatekeeperProps = {
      userObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
    };
    const gk = this.#workerGatekeeper("workers-guard-drift", props);
    const queue = new RecordingApprovalQueue();
    const gitCache = new RpcStub(new TestGitCache());
    const worker = baseMockWorker(ids.scriptName, { workerId: "worker-uuid-guard" });

    return withMockWorkers({ workers: [worker] }, async () => {
      return openWorkerSession(gk, queue, async (session) => {
        // 1. Single-pending-mutation guard: reject second mutation while first is pending
        await session.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const firstId = queue.actions.at(-1)!.id;
        let secondPendingError: string | null = null;
        try {
          await session.deleteScript();
        } catch (err) {
          secondPendingError = err instanceof Error ? err.message : String(err);
        }

        // 2. Live drift detection: latestVersionId changes before applyAction -> fails closed
        worker.versions = [{ id: V2_UUID, number: 2 }, ...(worker.versions ?? [])];
        let driftError: string | null = null;
        try {
          await gk.applyAction(firstId, gitCache);
        } catch (err) {
          driftError = err instanceof Error ? err.message : String(err);
        }
        const filesAfterDriftFail = await gk.listFileAllocKeys();

        // 3. Stale submission expiry cleanup: backdated staged upload & secret blobs get pruned
        await session.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { stale: true };" }],
        });
        const staleId = queue.actions.at(-1)!.id;
        const filesBeforeBackdate = await gk.listFileAllocKeys();
        await gk.markActionStagedForRestartTest(staleId);
        await gk.backdateStagedRecords(Date.now() - 48 * 60 * 60 * 1000);
        // Trigger orphan reconciliation via describe()
        await gk.describe();
        const filesAfterExpiry = await gk.listFileAllocKeys();

        // 4. Fail-closed preview gate when previewsEnabled is true
        worker.subdomain = { enabled: true, previews_enabled: true };
        await session.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const previewAction = queue.actions.at(-1)!;
        await gk.rejectAction(previewAction.id);

        // 5. Concurrent overlapping mutations serialize and reject the second caller
        const actionsBeforeRace = queue.actions.length;
        const [raceUpload, raceDelete] = await Promise.allSettled([
          session.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default { race: 1 };" }],
          }),
          session.deleteScript(),
        ]);
        const raceSucceededCount = [raceUpload, raceDelete].filter(
          (r) => r.status === "fulfilled",
        ).length;
        const raceErrors = [raceUpload, raceDelete]
          .filter((r): r is PromiseRejectedResult => r.status === "rejected")
          .map((r) => (r.reason instanceof Error ? r.reason.message : String(r.reason)));
        const actionsAddedByRace = queue.actions.length - actionsBeforeRace;
        const raceWinner = queue.actions.at(-1);
        if (raceWinner && actionsAddedByRace > 0) {
          await gk.rejectAction(raceWinner.id);
        }

        return {
          secondPendingError,
          driftError,
          filesAfterDriftFailCount: filesAfterDriftFail.length,
          filesBeforeBackdateCount: filesBeforeBackdate.length,
          filesAfterExpiryCount: filesAfterExpiry.length,
          previewUploadAutoApprovable: previewAction.description.autoApprovable,
          previewUploadDelivery: previewAction.description.actionKind?.tag,
          raceSucceededCount,
          raceErrors,
          actionsAddedByRace,
        };
      });
    });
  }

  async runGetScriptContentAndObserverScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = baseMockWorker(ids.scriptName).workerId!;
    const props: CloudflareWorkerScriptGatekeeperProps = {
      userObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
    };
    const gk = this.#workerGatekeeper("workers-script-content", props);
    const runCase = async <T>(
      worker: MockWorkerConfig,
      fn: (s: CloudflareWorkerScriptSession) => Promise<T>,
      queue = new RecordingApprovalQueue(),
    ) => ({ value: await withMockWorkers({ workers: [worker] }, () => openWorkerSession(gk, queue, fn)), subresources: queue.observations.map((o) => o.subresources) });
    const runError = async (worker: MockWorkerConfig, fn: (s: CloudflareWorkerScriptSession) => Promise<unknown>, denyMsg?: string) => {
      try {
        await runCase(worker, fn, new RecordingApprovalQueue(denyMsg));
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const base = baseMockWorker(ids.scriptName);
    const emptyWorker = (onGetScriptContent: MockWorkerConfig["onGetScriptContent"]): MockWorkerConfig => ({
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
      versions: [],
      onGetScriptContent,
    });

    // 1. Read settings, version detail, subdomain, versions, deployments, and verify sensitive binding values are omitted
    const { value: inspection, subresources: inspectionSubresources } = await runCase(base, async (s) => ({
      settings: await s.getSettings(),
      subdomain: await s.getSubdomain(),
      versions: await s.listVersions({ page: 1, perPage: 10 }),
      versionDetail: await s.getVersion(V1_UUID),
      deployments: await s.listDeployments(),
      content: await s.getScriptContent(),
    }));
    // 2-3b. Single-file legacy JS fallback, 404 empty script, and 204 empty script
    const { value: singleFile, subresources: singleFileSubresources } = await runCase(
      emptyWorker(() => new Response('addEventListener("fetch", () => {});', { status: 200, headers: { "content-type": "application/javascript" } })),
      (s) => s.getScriptContent(),
    );
    const { value: empty, subresources: empty404Subresources } = await runCase(emptyWorker(() => cfNotFound()), (s) => s.getScriptContent());
    const { value: empty204, subresources: empty204Subresources } = await runCase(emptyWorker(() => new Response(null, { status: 204 })), (s) => s.getScriptContent());

    // 4. Historical version content read via modern endpoint sends ?include=modules
    let historicalIncludeParam: string | null = null;
    const { value: historicalContent, subresources: historicalSubresources } = await runCase(
      {
        ...base,
        versionDetails: {
          [V1_UUID]: (ctx, _vid, isModern) => {
            if (!isModern) return { id: V1_UUID, number: 1, resources: {} };
            historicalIncludeParam = ctx.url.searchParams.get("include");
            return {
              id: V1_UUID,
              number: 1,
              main_module: "index.js",
              ...(historicalIncludeParam === "modules"
                ? { modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default { fetch: () => new Response('v1') };") }] }
                : {}),
            };
          },
        },
      },
      (s) => s.getScriptContent({ versionId: V1_UUID }),
    );

    // 5-6b. Legacy-only getVersion, modern-only getVersion, routing 404 (7003), and preserved compatibility_flags
    const { value: legacyOnlyVersion, subresources: legacyOnlyVersionSubresources } = await runCase(
      {
        ...base,
        versionDetails: {
          [V1_UUID]: (_ctx, _vid, isModern) =>
            isModern
              ? cfErr(403, "Not authorized for modern version", 10023)
              : { number: 1, resources: { script: { handlers: ["fetch"] }, bindings: [{ name: "KV_STORE", type: "kv_namespace" }] } },
        },
      },
      (s) => s.getVersion(V1_UUID),
    );
    const { value: modernOnlyVersion, subresources: modernOnlyVersionSubresources } = await runCase(
      { ...base, onGetVersion: (_ctx, _vid, isModern) => (!isModern ? cfNotFound() : undefined) },
      (s) => s.getVersion(V1_UUID),
    );
    const routing404Error = await runError(
      { ...base, onGetVersion: (_ctx, _vid, isModern) => (!isModern ? cfErr(404, "Could not route to script", 7003) : undefined) },
      (s) => s.getVersion(V1_UUID),
    );
    const { value: mergedCompatFlags } = await runCase(
      {
        ...base,
        versionDetails: {
          [V1_UUID]: (_ctx, _vid, isModern) =>
            isModern ? { id: V1_UUID, number: 1, compatibility_flags: ["nodejs_compat"] } : { id: V1_UUID, number: 1, resources: { bindings: [] } },
        },
      },
      async (s) => (await s.getVersion(V1_UUID)).compatibilityFlags,
    );

    // 7-9. Denied observer, @validateRpc() argument check, and pinned identity mismatch fail-closed
    const deniedError = await runError(base, (s) => s.getScriptContent(), "Observer access denied");
    const invalidRpcError = await runError(base, (s) =>
      (s as unknown as { listVersions(input: unknown): Promise<unknown> }).listVersions({ page: "not-a-number" }),
    );
    const identityMismatchError = await runError(
      { ...base, onGetWorker: () => cfOk({ id: "other-secret-worker-id", name: "other-secret-worker-name" }) },
      (s) => s.getSettings(),
    );
    const { value: assetsOnlyLatest } = await runCase(
      { ...base, versionDetails: { latest: { id: V1_UUID, number: 1, modules: [] } }, onGetScriptContent: () => new Response("legacy-should-not-be-read", { status: 200, headers: { "content-type": "application/javascript" } }) },
      (s) => s.getScriptContent(),
    );
    const versionMismatchError = await runError(
      { ...base, versionDetails: { [V1_UUID]: { id: "00000002-0002-4000-8000-000000000002", number: 2, modules: [] } } },
      (s) => s.getScriptContent({ versionId: V1_UUID }),
    );
    const modern500NoFallbackError = await runError(
      { ...base, versionDetails: { [V1_UUID]: (_ctx, _vid, isModern) => (isModern ? cfErr(500, "Modern upstream error", 10000) : { id: V1_UUID, number: 1, modules: [{ name: "a.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }] }) } },
      (s) => s.getScriptContent({ versionId: V1_UUID }),
    );
    const malformedModuleError = await runError(
      { ...base, versionDetails: { [V1_UUID]: { id: V1_UUID, number: 1, main_module: "index.js", modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }, { name: "bad.js", content_type: "text/plain", content_base64: 123 }] } } },
      (s) => s.getScriptContent({ versionId: V1_UUID }),
    );

    // Large upload preview cap & return shape
    const largeUploadQueue = new RecordingApprovalQueue();
    const { value: largeUpload } = await runCase(
      base,
      async (s) => {
        const result = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};\n" + "a".repeat(20_000) }],
        });
        const action = largeUploadQueue.actions.at(-1)!;
        await gk.rejectAction(action.id);
        return {
          returnKeys: Object.keys(result).toSorted(),
          descSize: JSON.stringify(action.description).length,
        };
      },
      largeUploadQueue,
    );

    return {
      settingsScriptName: inspection.settings.scriptName,
      settingsCompatDate: inspection.settings.compatibilityDate,
      settingsObservabilityEnabled: inspection.settings.observabilityEnabled,
      settingsLogsEnabled: inspection.settings.logsEnabled,
      assetsOnlyLatestFormat: assetsOnlyLatest.format,
      assetsOnlyLatestModules: assetsOnlyLatest.modules.length,
      versionMismatchError,
      modern500NoFallbackError,
      malformedModuleError,
      settingsBindings: inspection.settings.bindings.map((b) => ({ name: b.name, type: b.type })),
      settingsJson: JSON.stringify(inspection.settings),
      versionDetailBindings: (inspection.versionDetail.bindings ?? []).map((b) => ({
        name: b.name,
        type: b.type,
      })),
      versionDetailJson: JSON.stringify(inspection.versionDetail),
      subdomainEnabled: inspection.subdomain.enabled,
      subdomainPreviewsEnabled: inspection.subdomain.previewsEnabled,
      subdomainPreviewUrlSuffix: inspection.subdomain.previewUrlSuffix,
      versionsCount: inspection.versions.length,
      deploymentsCount: inspection.deployments.length,
      contentFormat: inspection.content.format,
      contentModules: inspection.content.modules.length,
      binaryOmitted: inspection.content.modules.some((m) => m.isBinary && m.content === undefined),
      inspectionSubresources,
      singleFileSubresources,
      empty404Subresources,
      empty204Format: empty204.format,
      empty204TotalBytes: empty204.totalBytes,
      empty204Subresources,
      historicalIncludeParam,
      historicalContentText: historicalContent.modules[0]?.content ?? "",
      historicalSubresources,
      legacyOnlyVersionId: legacyOnlyVersion.id,
      legacyOnlyVersionBindings: legacyOnlyVersion.bindings,
      legacyOnlyVersionSubresources,
      modernOnlyVersionBindings: modernOnlyVersion.bindings,
      modernOnlyVersionJson: JSON.stringify(modernOnlyVersion),
      modernOnlyVersionSubresources,

      singleFileFormat: singleFile.format,
      singleFileContent: singleFile.modules[0]?.content,
      emptyFormat: empty.format,
      emptyTotalBytes: empty.totalBytes,
      routing404Error,
      mergedCompatFlags,
      deniedError,
      invalidRpcError,
      identityMismatchError,
      largeUploadReturnKeys: largeUpload.returnKeys,
      largeUploadDescSize: largeUpload.descSize,
    };
  }

  async verifyWorkerObserverAccessScenario(
    ownerObjectId: string,
    observerFullId: string,
    observerMetadataOnlyId: string,
    observerVersionDeniedId: string,
    observerTransient503Id: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const pinnedWorkerId = baseMockWorker(ids.scriptName).workerId!;
    const gk = this.#workerGatekeeper("workers-observer-verify", {
      userObjectId: ownerObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
    });

    const metaSub = `account/${ids.accountId}/worker/${pinnedWorkerId}`;
    const contentSub = `account/${ids.accountId}/worker-content/${pinnedWorkerId}`;
    const legacyContentSub = `account/${ids.accountId}/worker-legacy-content/${pinnedWorkerId}`;
    const versionSub = `account/${ids.accountId}/worker/${pinnedWorkerId}/version/${V1_UUID}`;
    const versionContentSub = `account/${ids.accountId}/worker-content/${pinnedWorkerId}/version/${V1_UUID}`;
    const legacyVersionSub = `account/${ids.accountId}/worker/${pinnedWorkerId}/legacy-version/${V1_UUID}`;

    const mkVerifier = (userObjectId: string) => exports.TestCloudflareVerifier({ props: { userObjectId } });
    const probe = async (id: string, userObjectId: string, subresources: string[]) =>
      (await gk.verifyObserverAccess([{ id, verifier: mkVerifier(userObjectId) }], subresources)).allowedObserverIds;

    const fullResult = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          onGetScriptContent: () => new Response('addEventListener("fetch", () => {});', { status: 200, headers: { "content-type": "application/javascript" } }),
        }],
      },
      async () => ({
        meta: await probe("obs-full", observerFullId, [metaSub]),
        content: await probe("obs-full", observerFullId, [contentSub, legacyContentSub]),
        version: await probe("obs-full", observerFullId, [versionSub, versionContentSub, legacyVersionSub]),
      }),
    );

    const metaOnlyResult = await withMockWorkers(
      { workers: [{ ...baseMockWorker(ids.scriptName), onGetVersion: (_ctx, vid, isModern) => (isModern && vid === "latest" ? cfErr(403, "Forbidden source read", 10023) : undefined) }] },
      async () => ({
        meta: await probe("obs-meta", observerMetadataOnlyId, [metaSub]),
        content: await probe("obs-meta", observerMetadataOnlyId, [contentSub]),
      }),
    );

    const versionDeniedResult = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          onGetVersion: (_ctx, vid, isModern) => (isModern && vid === V1_UUID ? cfErr(403, "Forbidden version detail", 10023) : undefined),
          onGetScriptContent: () => cfErr(403, "Forbidden legacy raw script", 10023),
        }],
      },
      async () => ({
        meta: await probe("obs-vdeny", observerVersionDeniedId, [metaSub]),
        version: await probe("obs-vdeny", observerVersionDeniedId, [versionSub]),
        versionContent: await probe("obs-vdeny", observerVersionDeniedId, [versionContentSub]),
        legacyContent: await probe("obs-vdeny", observerVersionDeniedId, [legacyContentSub]),
      }),
    );

    let transientError: string | null = null;
    await withMockWorkers({ workers: [], fallback: () => cfErr(503, "Upstream unavailable", 10000) }, async () => {
      try {
        await probe("obs-503", observerTransient503Id, [contentSub]);
      } catch (err) {
        transientError = err instanceof Error ? err.message : String(err);
      }
    });

    return { fullResult, metaOnlyResult, versionDeniedResult, transientError };
  }

  async inspectWorkerScriptSearchPaginationScenario(userObjectId: string, accountId: string) {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const pagesSeen: number[] = [];
    const seenPerPages: number[] = [];
    return withMockWorkers(
      {
        workers: [],
        fallback: (ctx) => {
          if (ctx.pathname === `/client/v4/accounts/${accountId}/workers/workers`) {
            const page = Number(ctx.url.searchParams.get("page") ?? "1");
            const perPage = Number(ctx.url.searchParams.get("per_page") ?? "25");
            pagesSeen.push(page);
            seenPerPages.push(perPage);
            if (page === 1 && perPage >= 25) {
              // Exceeds 1 MiB JSON cap so listWorkerScripts must shrink per_page and retry page 1.
              return new Response(JSON.stringify({ success: true, errors: [], messages: [], result: [{ pad: "x".repeat(1_100_000) }] }), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (page === 1) {
              // Short first page (only 2 items, fewer than per_page) with total_pages: 2
              return Response.json({
                success: true,
                errors: [],
                messages: [],
                result: [
                  { id: "w-1", name: "alpha-worker", updated_on: "2026-01-01T00:00:00Z" },
                  { id: "w-2", name: "beta-worker", updated_on: "2026-01-02T00:00:00Z" },
                ],
                result_info: { page: 1, per_page: perPage, count: 2, total_pages: 2, total_count: 3 },
              });
            }
            if (page === 2) {
              return Response.json({
                success: true,
                errors: [],
                messages: [],
                result: [{ id: "w-3", name: "target-billing-worker", updated_on: "2026-01-03T00:00:00Z" }],
                result_info: { page: 2, per_page: perPage, count: 1, total_pages: 2, total_count: 3 },
              });
            }
            return cfOk([]);
          }
          return cfNotFound();
        },
      },
      async () => {
        const frame = await user.startResourceConfigurator(WORKER_SCRIPT_RESOURCE.urlPattern);
        try {
          const ui = frame.ui as unknown as {
            listWorkerScripts(accountId: string, query: string): Promise<Array<{ value: string; title: string }>>;
          };
          const matches = await ui.listWorkerScripts(accountId, "target-billing");
          return { matches, pagesSeen, seenPerPages };
        } finally {
          (frame as unknown as Disposable)[Symbol.dispose]?.();
        }
      },
    );
  }

  async verifyMintNarrowedScopeRefusalScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    return withMockFetch(
      async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          // Token refresh succeeds, but returns narrowed scopes (metadata-only, no workers-scripts:edit)
          return Response.json({
            access_token: "narrowed-token",
            refresh_token: "narrowed-refresh",
            expires_in: 3600,
            scope: "offline_access workers-scripts:metadata_read",
          });
        }
        // First lookup returns 401 so refresh triggers
        const auth =
          input instanceof Request ? input.headers.get("authorization") : undefined;
        if (auth === "Bearer narrowed-token") {
          return cfOk({ id: "worker-uuid-1234", name: ids.scriptName });
        }
        return cfAuthError();
      },
      async () => {
        try {
          await user.getGatekeeperClassFor(workerScriptUrl(ids.accountId, ids.scriptName));
          return { threw: false, error: null };
        } catch (err) {
          return { threw: true, error: err instanceof Error ? err.message : String(err) };
        }
      },
    );
  }

  async testVerifierRefreshFailure(userObjectId: string, accountIds: string[]) {
    const exports = this.ctx.exports as unknown as TestExports;
    const verifier = exports.TestCloudflareVerifier({ props: { userObjectId } });
    return withMockFetch(
      async (input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) return cfErr(500, "OAuth refresh failed", 10000);
        return cfAuthError();
      },
      async () => {
        try {
          await verifier.checkTelemetryAccess(accountIds);
          return { threw: false, error: null };
        } catch (err) {
          return { threw: true, error: err instanceof Error ? err.message : String(err) };
        }
      },
    );
  }

  async runWorkerCreationScenario(
    adminUserObjectId: string,
    otherAdminUserObjectId: string,
    editorOnlyUserObjectId: string,
    ids: { accountId: string; otherAccountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const vendor = exports.TestVendor;
    const editorUser = exports.TestUser({ props: { userObjectId: editorOnlyUserObjectId } });

    // 1. Invalid name & unsupported type fail closed
    let invalidNameError: string | null = null;
    try {
      await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, "INVALID_NAME");
    } catch (err) {
      invalidNameError = err instanceof Error ? err.message : String(err);
    }

    // 2. Create pending Worker gatekeeper via GatekeeperVendor.createResource
    const createResult = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, ids.scriptName);
    const createAutoApprovable = createResult.action.autoApprovable;
    const pendingFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      "pending-worker-create",
      () => ({
        class: createResult.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (createResult as unknown as Disposable)[Symbol.dispose]?.();
    const pendingDesc = await pendingFacet.describe();

    // 3. Pending Worker fails closed on reads and applyAction before creation
    const queue = new RecordingApprovalQueue();
    let pendingReadError: string | null = null;
    await openWorkerSession(pendingFacet, queue, async (s) => {
      try {
        await s.getSettings();
      } catch (err) {
        pendingReadError = err instanceof Error ? err.message : String(err);
      }
      // Queueing uploadVersion on a pending Worker succeeds and injects default compat date
      await s.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default {};" }],
      });
    });
    const queuedOnPending = queue.actions.at(-1)!;
    let pendingApplyError: string | null = null;
    try {
      await pendingFacet.applyAction(queuedOnPending.id, new RpcStub(new TestGitCache()));
    } catch (err) {
      pendingApplyError = err instanceof Error ? err.message : String(err);
    }

    // 4. Editor-only approver rejected by applyCreation
    const editorVerifier = exports.TestCloudflareVerifier({
      props: { userObjectId: editorOnlyUserObjectId },
    });
    const adminVerifier = exports.TestCloudflareVerifier({
      props: { userObjectId: adminUserObjectId },
    });
    const otherAdminVerifier = exports.TestCloudflareVerifier({
      props: { userObjectId: otherAdminUserObjectId },
    });
    const accountUrl = workerAccountUrl(ids.accountId);
    const otherAccountUrl = workerAccountUrl(ids.otherAccountId);

    let editorOnlyError: string | null = null;
    try {
      await pendingFacet.applyCreation(
        editorVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
        accountUrl,
      );
    } catch (err) {
      editorOnlyError = err instanceof Error ? err.message : String(err);
    }

    // 5. Successful applyCreation + idempotent replay + cross-approver/cross-account rejections
    let createdBody: unknown;
    let uploadedOnNewWorker = false;
    const creationRes = await withMockWorkers(
      {
        workers: [
          {
            scriptName: ids.scriptName,
            workerId: "new-worker-id-1",
            subdomain: { enabled: false, previews_enabled: false },
            versions: [],
            onPostVersions: async (ctx) => {
              if (!ctx.pathname.includes("/workers/workers/new-worker-id-1/versions")) {
                return cfNotFound();
              }
              uploadedOnNewWorker = true;
              return cfOk({ id: V1_UUID, number: 1 });
            },
          },
        ],
        fallback: async (ctx) => {
          if (
            ctx.req.method === "POST" &&
            ctx.pathname === `/client/v4/accounts/${ids.accountId}/workers/workers`
          ) {
            createdBody = await ctx.json();
            return cfOk({ id: "new-worker-id-1", name: ids.scriptName });
          }
          return cfNotFound();
        },
      },
      async () => {
        const applied = await pendingFacet.applyCreation(
          adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          accountUrl,
        );
        const replay = await pendingFacet.applyCreation(
          adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          accountUrl,
        );
        const replayUrl = replay.resourceUrl;
        (replay as unknown as Disposable)[Symbol.dispose]?.();
        let diffApproverError: string | null = null;
        try {
          await pendingFacet.applyCreation(
            otherAdminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
            accountUrl,
          );
        } catch (err) {
          diffApproverError = err instanceof Error ? err.message : String(err);
        }
        let diffAccountError: string | null = null;
        try {
          await pendingFacet.applyCreation(
            adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
            otherAccountUrl,
          );
        } catch (err) {
          diffAccountError = err instanceof Error ? err.message : String(err);
        }
        const boundResourceUrl = applied.resourceUrl;
        this.ctx.facets.abort("pending-worker-create", new Error("replace with bound class"));
        const boundFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
          "pending-worker-create",
          () => ({
            class: applied.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
          }),
        );
        (applied as unknown as Disposable)[Symbol.dispose]?.();
        const boundDesc = await boundFacet.describe();
        // Pre-creation queued uploadVersion applies cleanly once bound via modern JSON endpoint
        await boundFacet.applyAction(queuedOnPending.id, new RpcStub(new TestGitCache()));
        return {
          resourceUrl: boundResourceUrl,
          replayUrl,
          diffApproverError,
          diffAccountError,
          boundDescUrl: boundDesc.url,
        };
      },
    );

    const adminEnsured = await editorUser.ensureResources([WORKER_ADMIN_GRANT]);

    return {
      invalidNameError,
      createAutoApprovable,
      pendingUrl: pendingDesc.url,
      pendingReadError,
      pendingApplyError,
      queuedOnPendingMentionsDefaultCompat: JSON.stringify(queuedOnPending.description).includes(
        "2024-09-23",
      ),
      editorOnlyError,
      editorAdminGrantUrl: adminEnsured.url !== undefined,
      createdBodyJson: JSON.stringify(createdBody ?? null),
      uploadedOnNewWorker,
      ...creationRes,
    };
  }

  async runRound2RegressionScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const props: CloudflareWorkerScriptGatekeeperProps = {
      userObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: baseMockWorker(ids.scriptName).workerId!,
    };
    const gk = this.#workerGatekeeper("workers-r2", props);
    // Thread 1: union /settings bindings (kv_namespace) + pinned modern version bindings (r2_bucket)
    let uploadedMeta: Record<string, unknown> | undefined;
    const unionWorker = baseMockWorker(ids.scriptName, {
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [{ name: "KV", type: "kv_namespace", namespace_id: "kv-1" }],
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          bindings: [{ name: "BUCKET", type: "r2_bucket", bucket_name: "b-1" }],
          modules: [
            {
              name: "index.js",
              content_type: "application/javascript+module",
              content_base64: btoa("export default {};"),
            },
          ],
        },
      },
      onPostVersions: async (ctx) => {
        uploadedMeta = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const unionRes = await withMockWorkers(
      { workers: [unionWorker] },
      async () => {
        const queue = new RecordingApprovalQueue();
        return openWorkerSession(gk, queue, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
          const action = queue.actions.at(-1)!;
          await gk.applyAction(action.id, new RpcStub(new TestGitCache()));
          return {
            keepBindings: Array.isArray(uploadedMeta?.["keep_bindings"])
              ? (uploadedMeta["keep_bindings"] as string[])
              : [],
            autoApproved: action.description.autoApprovable,
          };
        });
      },
    );
    // Thread 1 (fail-closed): neither /settings nor modern version reports bindings -> manual approval
    const noBindingsWorker = baseMockWorker(ids.scriptName, {
      settings: { compatibility_date: "2026-01-15" },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          modules: [
            {
              name: "index.js",
              content_type: "application/javascript+module",
              content_base64: btoa("export default {};"),
            },
          ],
        },
      },
    });
    const failClosedAuto = await withMockWorkers({ workers: [noBindingsWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return openWorkerSession(gk, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const action = queue.actions.at(-1)!;
        await gk.rejectAction(action.id);
        return action.description.autoApprovable;
      });
    });
    // Thread 5: uploadVersionAwaitDecision (previews_enabled=true) allows chained deployVersion with provisional ID
    const chainedDeployOk = await withMockWorkers(
      {
        workers: [
          baseMockWorker(ids.scriptName, { subdomain: { enabled: true, previews_enabled: true } }),
        ],
      },
      async () => {
        const queue = new RecordingApprovalQueue();
        return openWorkerSession(gk, queue, async (s) => {
          const up = await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
          const upAction = queue.actions.at(-1)!;
          const dep = await s.deployVersion({
            versions: [{ versionId: up.versionId, percentage: 100 }],
          });
          const depAction = queue.actions.at(-1)!;
          await gk.rejectAction(depAction.id);
          await gk.rejectAction(upAction.id);
          return {
            uploadTag: upAction.description.actionKind?.tag,
            matchesProvisional: dep.versions[0]?.versionId === up.versionId,
          };
        });
      },
    );
    // Threads 2 & 6: durable SQLite lease persists across renewal past short TTL and serializes concurrent callers
    const lockEvents: string[] = [];
    const { withWorkerMutationLock } = await import("../src/gatekeepers/shared.ts");
    const first = withWorkerMutationLock(
      this.ctx.exports,
      ids.accountId,
      "lease-test-worker",
      async () => {
        lockEvents.push("first-start");
        await new Promise((r) => setTimeout(r, 180));
        lockEvents.push("first-end");
      },
      100,
    );
    await new Promise((r) => setTimeout(r, 30));
    const second = withWorkerMutationLock(
      this.ctx.exports,
      ids.accountId,
      "lease-test-worker",
      async () => {
        lockEvents.push("second-start");
        lockEvents.push("second-end");
      },
      100,
    );
    await Promise.all([first, second]);
    return {
      keepBindings: unionRes.keepBindings,
      unionAutoApproved: unionRes.autoApproved,
      failClosedAuto,
      chainedDeployOk,
      lockEvents,
    };
  }

  /** PR #1451 Round-3 regression coverage across all 8 review threads. */
  async runRound3RegressionScenario(
    adminUserObjectId: string,
    editorUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = baseMockWorker(ids.scriptName).workerId!;
    const gkA = this.#workerGatekeeper("workers-r3-a", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
    });
    const gkB = this.#workerGatekeeper("workers-r3-b", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
    });
    const gkEditor = this.#workerGatekeeper("workers-r3-editor", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
    });
    const gitCache = new RpcStub(new TestGitCache());

    // #1451.1: pinned modern version reports limits omitted from /settings -> carried forward + auto-approved
    let carriedLimits: { cpu_ms?: number } | null = null;
    const limitsWorker = baseMockWorker(ids.scriptName, {
      settings: {
        compatibility_date: "2026-01-15",
        compatibility_flags: ["nodejs_compat"],
        usage_model: "standard",
        bindings: [{ name: "KV", type: "kv_namespace", namespace_id: "kv-1" }],
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat"],
          usage_model: "standard",
          limits: { cpu_ms: 50 },
          bindings: [{ name: "KV", type: "kv_namespace", namespace_id: "kv-1" }],
          modules: [
            {
              name: "index.js",
              content_type: "application/javascript+module",
              content_base64: btoa("export default {};"),
            },
          ],
        },
      },
      onPostVersions: async (ctx) => {
        const meta = (await readMockVersionUpload(ctx)).metadata;
        carriedLimits = (meta["limits"] as { cpu_ms?: number } | undefined) ?? null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const limitsRes = await withMockWorkers({ workers: [limitsWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return openWorkerSession(gkA, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const action = queue.actions.at(-1)!;
        await gkA.applyAction(action.id, gitCache);
        return {
          autoApproved: action.description.autoApprovable,
          limits: carriedLimits,
          handleA: up.versionId,
        };
      });
    });

    // #1451.2 + #1451.4 + #1451.7 + #1451.8:
    // - preview-enabled upload keeps live preview status out of approval cards / action history
    // - pending upload handle is readable via listVersions(), getVersion(), getScriptContent()
    // - deployVersion/rollbackDeployment keep caller handle in reply + card without disclosing V2_UUID
    // - upload handle from gkA is refused on gkB (distinct opaque UUID handles per upload)
    let deployedVersions: Array<{ version_id: string; percentage: number }> = [];
    const flowWorker = baseMockWorker(ids.scriptName, {
      subdomain: { enabled: true, previews_enabled: true },
      versions: [
        { id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      onPostVersions: () => cfOk({ id: V2_UUID, number: 3 }),
      onPostDeployments: async (ctx) => {
        const body = await ctx.json();
        deployedVersions =
          (body["versions"] as Array<{ version_id: string; percentage: number }> | undefined) ?? [];
        return cfOk({ id: "33333333-3333-4333-8333-333333333333" });
      },
    });
    const flowRes = await withMockWorkers({ workers: [flowWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return openWorkerSession(gkA, queue, async (s) => {
        const pendingUp = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'pending-r3';" }],
          message: "r3 pending",
          compatibilityDate: "2026-02-01",
        });
        const upAction = queue.actions.at(-1)!;
        const listed = await s.listVersions();
        const detail = await s.getVersion(pendingUp.versionId);
        const content = await s.getScriptContent({ versionId: pendingUp.versionId });
        const historyJson = JSON.stringify(upAction.description);
        await gkA.rejectAction(upAction.id);

        // #1451.7: resolved handleA stays opaque in deployVersion & rollbackDeployment replies + cards
        const dep = await s.deployVersion({
          versions: [{ versionId: limitsRes.handleA, percentage: 100 }],
        });
        const depAction = queue.actions.at(-1)!;
        const depCardJson = JSON.stringify(depAction.description);
        await gkA.applyAction(depAction.id, gitCache);

        const rb = await s.rollbackDeployment({ versionId: limitsRes.handleA });
        const rbAction = queue.actions.at(-1)!;
        const rbCardJson = JSON.stringify(rbAction.description);
        await gkA.rejectAction(rbAction.id);

        // #1451.8: gkB mints a distinct handle and rejects gkA's handle
        const queueB = new RecordingApprovalQueue();
        const crossRes = await openWorkerSession(gkB, queueB, async (sB) => {
          const upB = await sB.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'b';" }],
          });
          const upBAction = queueB.actions.at(-1)!;
          await gkB.applyAction(upBAction.id, gitCache);
          let crossErr: string | null = null;
          try {
            await sB.deployVersion({
              versions: [{ versionId: limitsRes.handleA, percentage: 100 }],
            });
          } catch (err) {
            crossErr = err instanceof Error ? err.message : String(err);
          }
          return { handleB: upB.versionId, crossErr };
        });

        return {
          historyHasPreviewLeak:
          /Approval reason|publishes runnable code|because Worker preview URLs are enabled|subdomain state unknown/i.test(
            historyJson,
          ),
          listedPendingFirst: listed[0]?.id === pendingUp.versionId,
          detailId: detail.id,
          detailCompatDate: detail.compatibilityDate,
          contentText: content.modules[0]?.content,
          depReturnedHandle: dep.versions[0]?.versionId === limitsRes.handleA,
          depCardHasUuid: depCardJson.includes(V2_UUID),
          depCardHasHandle: depCardJson.includes(limitsRes.handleA),
          deployedVersions,
          rbReturnedHandle: rb.versionId === limitsRes.handleA,
          rbCardHasUuid: rbCardJson.includes(V2_UUID),
          rbCardHasHandle: rbCardJson.includes(limitsRes.handleA),
          handlesDistinct: limitsRes.handleA !== crossRes.handleB,
          crossErr: crossRes.crossErr,
        };
      });
    });

    // #1451.5: legacy first version missing `id` is unknown (NOT versionless) -> escalates to manual approval
    const missingIdWorker = baseMockWorker(ids.scriptName, {
      onGetVersions: (_ctx, isModern) =>
        isModern
          ? cfOk([])
          : cfOk({ items: [{ number: 1, created_on: "2026-01-15T00:00:00Z" }] }),
    });
    const missingIdAuto = await withMockWorkers({ workers: [missingIdWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return openWorkerSession(gkA, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const action = queue.actions.at(-1)!;
        await gkA.rejectAction(action.id);
        return action.description.autoApprovable;
      });
    });

    // #1451.6: omitted /secrets result on Editor connection requires Workers Admin for keepBindings:false
    const missingSecretsWorker = baseMockWorker(ids.scriptName, {
      onGetSecrets: () => cfOk(undefined),
    });
    const missingSecretsErr = await withMockWorkers(
      { workers: [missingSecretsWorker] },
      async () => {
        const queue = new RecordingApprovalQueue();
        return openWorkerSession(gkEditor, queue, async (s) => {
          try {
            await s.uploadVersion({
              mainModule: "index.js",
              modules: [{ filename: "index.js", content: "export default {};" }],
              keepBindings: false,
            });
            return null;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        });
      },
    );

    // #1452.5: 100% active deployment whose latest version ID cannot be determined fails closed on putSecret
    const unknownLatestWorker = baseMockWorker(ids.scriptName, {
      deployments: [{ id: "dep-latest", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      onGetVersions: (_ctx, isModern) =>
        isModern
          ? cfOk([])
          : cfOk({ items: [{ number: 1, created_on: "2026-01-15T00:00:00Z" }] }),
    });
    const unknownLatestSecretErr = await withMockWorkers(
      { workers: [unknownLatestWorker] },
      async () => {
        const queue = new RecordingApprovalQueue();
        return openWorkerSession(gkA, queue, async (s) => {
          try {
            await s.putSecret({ name: "BLOCKED_SECRET", text: "sk_live_blocked" });
            return null;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        });
      },
    );

    // #1452.1: a "claimed" (in-flight applying) action holds the single-mutation slot and is not retired on expiry
    const claimedWorker = baseMockWorker(ids.scriptName, {
      deployments: [{ id: "dep-latest", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
    });
    const claimedSlotErr = await withMockWorkers({ workers: [claimedWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return openWorkerSession(gkA, queue, async (s) => {
        await s.putSecret({ name: "CLAIMED_SECRET", text: "sk_live_claimed_in_flight" });
        const secretAct = queue.actions.at(-1)!;
        await gkA.markActionClaimedForTest(secretAct.id);
        await gkA.backdateStagedRecords(Date.now() - 10_000);
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });
    });

    return {
      limitsAutoApproved: limitsRes.autoApproved,
      carriedLimits: limitsRes.limits,
      ...flowRes,
      missingIdAuto,
      missingSecretsErr,
      unknownLatestSecretErr,
      claimedSlotErr,
    };
  }

  /**
   * Stage a pending `putSecret` and backdate ONLY its stored lease/record timestamps
   * (leaving the DO alarm armed in the future) so the workerd test can fire `runDurableObjectAlarm`.
   */
  async stagePendingSecretForLeaseExpiryTest(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const props: CloudflareWorkerScriptGatekeeperProps = {
      userObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: "worker-uuid-1234",
    };
    const gk = this.#workerGatekeeper("workers-secret-lease-expiry", props);
    const queue = new RecordingApprovalQueue();
    const worker = baseMockWorker(ids.scriptName, {
      workerId: "worker-uuid-1234",
      deployments: [{ id: "dep-latest", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
    });
    return withMockWorkers({ workers: [worker] }, () =>
      openWorkerSession(gk, queue, async (session) => {
        await session.putSecret({ name: "EXPIRED_PENDING_SECRET", text: "sk_live_expires_while_pending" });
        const pendingKeysBeforeExpiry = await gk.listPendingSecretKeys();
        await gk.backdateStagedRecords(Date.now() - 10_000);
        return { pendingKeysBeforeExpiryCount: pendingKeysBeforeExpiry.length };
      }),
    );
  }

  /** Verify a follow-up `putSecret` retires the expired pending secret and stages cleanly. */
  async verifyFollowUpSecretAfterLeaseExpiryTest(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const props: CloudflareWorkerScriptGatekeeperProps = {
      userObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: "worker-uuid-1234",
    };
    const gk = this.#workerGatekeeper("workers-secret-lease-expiry", props);
    const queue = new RecordingApprovalQueue();
    const worker = baseMockWorker(ids.scriptName, {
      workerId: "worker-uuid-1234",
      deployments: [{ id: "dep-latest", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
    });
    return withMockWorkers({ workers: [worker] }, () =>
      openWorkerSession(gk, queue, async (session) => {
        await session.putSecret({ name: "FRESH_SECRET_AFTER_EXPIRY", text: "sk_live_fresh_after_expiry" });
        const freshAction = queue.actions.at(-1)!;
        const pendingKeysAfterFreshStage = await gk.listPendingSecretKeys();
        await gk.rejectAction(freshAction.id);
        const pendingKeysAfterFinalReject = await gk.listPendingSecretKeys();
        return {
          freshActionKind: freshAction.description.actionKind?.tag,
          pendingKeysAfterFreshStageCount: pendingKeysAfterFreshStage.length,
          pendingKeysAfterFinalRejectCount: pendingKeysAfterFinalReject.length,
        };
      }),
    );
  }
}
