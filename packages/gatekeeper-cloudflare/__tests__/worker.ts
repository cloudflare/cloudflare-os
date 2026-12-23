// Test worker for the workerd suite. Re-exports the production entrypoints so miniflare can bind the
// Durable Objects, and adds a hook Durable Object for the code that depends on `ctx.props`.
//
// `TestHooks` has to be a Durable Object rather than a WorkerEntrypoint: a `DurableObjectClass` from
// `ctx.exports.X({props})` is only reachable through `ctx.facets`, which is the same way the overseer
// instantiates a gatekeeper in production.

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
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
import type { CloudflareWorkerScriptAdminSession } from "../src/worker-script-types.js";
import {
  CloudflareObservabilityGatekeeper,
  CloudflareVerifier,
  CloudflareWorkerScriptGatekeeper,
  type CloudflareWorkerScriptGatekeeperProps,
  GatekeeperUserImpl,
  GatekeeperVendor,
  UserAccount,
} from "../src/cloudflare.js";
import { readWorkerMutationUnknownOutcome, withWorkerMutationLock } from "../src/gatekeepers/shared.js";
import { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import { MAX_UPLOAD_TOTAL_BYTES, isProvisionalVersionId } from "../src/worker-script-actions.js";
import {
  ALL_CLOUDFLARE_RESOURCES,
  WORKER_ADMIN_GRANT,
  WORKER_EDITOR_GRANT,
  WORKER_SCRIPT_RESOURCE,
  accountObservabilityUrl,
  workerAccountUrl,
  workerLegacyVersionSubresourceId,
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
  UserAccount,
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
  listFileAllocKeys(): string[] {
    return [...this.ctx.storage.kv.list<unknown>({ prefix: "WorkerFileAlloc:" })]
      .map(([k]) => k)
      .filter((k) => !k.endsWith("totalBytes"));
  }
  seedLocalDeleteRecoveryForTest(fenceId: string, ownerKey: string): void {
    this.ctx.storage.kv.put("localDeleteRecovery", { fenceId, ownerKey });
  }
  hasLocalDeleteRecoveryForTest(): boolean {
    return this.ctx.storage.kv.get("localDeleteRecovery") !== undefined;
  }
  /** Simulates a crash after journal staging (before submitAction completed) so stale-expiry sweep can be tested. */
  markActionStagedForRestartTest(actionId: number): void {
    const key = `WorkerScriptActions:action:${actionId}`;
    const raw = this.ctx.storage.kv.get<Record<string, unknown>>(key);
    if (raw) {
      this.ctx.storage.kv.put(key, { ...raw, state: "staged" });
    }
  }
  /** Simulates a crash after lock DO side-effect completed but before journal markApplied persisted. */
  markActionPendingForRestartTest(actionId: number): void {
    const key = `WorkerScriptActions:action:${actionId}`;
    const raw = this.ctx.storage.kv.get<Record<string, unknown>>(key);
    if (raw) {
      this.ctx.storage.kv.put(key, { ...raw, state: "pending" });
    }
  }
  /** Clears stored sourceSubresources on a staged action payload to exercise the getVersion fallback path. */
  clearActionSourceSubresourcesForTest(actionId: number): void {
    const key = `WorkerScriptActions:action:${actionId}`;
    const raw = this.ctx.storage.kv.get<Record<string, unknown>>(key);
    if (!raw) return;
    const action = raw.action as { payload?: Record<string, unknown> };
    const payload = { ...action.payload };
    delete payload["sourceSubresources"];
    this.ctx.storage.kv.put(key, { ...raw, action: { ...action, payload } });
  }
  /** Patches baseline fields on a staged action payload to exercise apply-time verification guards. */
  patchActionBaselineForTest(actionId: number, patch: Record<string, unknown>): void {
    const key = `WorkerScriptActions:action:${actionId}`;
    const raw = this.ctx.storage.kv.get<Record<string, unknown>>(key);
    if (!raw) return;
    const action = raw.action as { payload?: { baseline?: Record<string, unknown> } };
    const baseline = { ...action.payload?.baseline, ...patch };
    this.ctx.storage.kv.put(key, { ...raw, action: { ...action, payload: { ...action.payload, baseline } } });
  }
  /** Simulates the in-flight upload window where versionIds already bound the provider UUID while the upload journal entry is still claimed. */
  simulateBoundInFlightUploadForWindowTest(
    actionId: number,
    provisionalId: string,
    providerVersionId: string,
  ): void {
    const key = `WorkerScriptActions:action:${actionId}`;
    const raw = this.ctx.storage.kv.get<Record<string, unknown>>(key);
    if (raw) {
      this.ctx.storage.kv.put(key, { ...raw, state: "claimed" });
    }
    new ProvisionalIds<string>(this.ctx.storage.kv, {
      namespace: "worker-ver",
      isProvisional: isProvisionalVersionId,
    }).bind(provisionalId, providerVersionId);
  }
  /** Runs `getScriptContent` while intercepting the first staged-file digest inside THIS DO to apply `actionId` mid-read. */
  async readWithMidReadApplyForTest(
    actionId: number,
    gitCache: RpcStub<GitCache>,
    queue: RpcStub<ApprovalQueue>,
    versionId?: string,
  ) {
    const origDigest = crypto.subtle.digest.bind(crypto.subtle);
    let intercepted = false;
    (crypto.subtle as { digest: typeof crypto.subtle.digest }).digest = (async (...args: Parameters<typeof crypto.subtle.digest>) => {
      if (!intercepted) {
        intercepted = true;
        (crypto.subtle as { digest: typeof crypto.subtle.digest }).digest = origDigest;
        await this.applyAction(actionId, gitCache);
      }
      return origDigest(...args);
    }) as typeof crypto.subtle.digest;
    const session = (await this.startSession(queue)) as unknown as WorkerSessionHandle;
    try {
      const content = await session.getScriptContent(versionId !== undefined ? { versionId } : undefined);
      return {
        versionId: content.versionId,
        modules: content.modules.map((m) => ({ filename: m.filename, content: m.content })),
      };
    } finally {
      session[Symbol.dispose]();
      (crypto.subtle as { digest: typeof crypto.subtle.digest }).digest = origDigest;
    }
  }
  /** Runs `deployVersion` while applying `uploadActionId` inside THIS DO during the first GET /versions fetch. */
  async deployWithMidFetchUploadApplyForTest(
    uploadActionId: number,
    gitCache: RpcStub<GitCache>,
    queue: RpcStub<ApprovalQueue>,
    versions: Array<{ versionId: string; percentage: number }>,
  ) {
    const origFetch = globalThis.fetch;
    let intercepted = false;
    globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
      const url = typeof args[0] === "string" ? args[0] : args[0] instanceof URL ? args[0].toString() : args[0].url;
      const method = (args[1]?.method ?? "GET").toUpperCase();
      if (!intercepted && method === "GET" && url.includes("/versions")) {
        intercepted = true;
        globalThis.fetch = origFetch;
        await this.applyAction(uploadActionId, gitCache);
      }
      return origFetch(...args);
    }) as typeof fetch;
    const session = (await this.startSession(queue)) as unknown as WorkerSessionHandle;
    try {
      return await session.deployVersion({ versions });
    } finally {
      session[Symbol.dispose]();
      globalThis.fetch = origFetch;
    }
  }
  /** Corrupts the first stored WorkerFile chunk in KV so integrity verification fails on read. */
  corruptFirstStoredFileChunkForTest(): void {
    for (const [key, raw] of this.ctx.storage.kv.list<Uint8Array>({ prefix: "WorkerFile:" })) {
      if (key.includes(":chunk:") && raw instanceof Uint8Array && raw.byteLength > 0) {
        const flipped = new Uint8Array(raw);
        flipped[0] = (flipped[0]! ^ 0xff) & 0xff;
        this.ctx.storage.kv.put(key, flipped);
        return;
      }
    }
    throw new Error("Expected at least one WorkerFile chunk to corrupt");
  }
  async backdateStagedRecords(staleTimestampMs: number): Promise<void> {
    for (const [key, raw] of Array.from(
      this.ctx.storage.kv.list<Record<string, unknown>>({ prefix: "WorkerScriptActions:action:" }),
    )) {
      if (!raw || raw.state !== "staged") continue;
      const action = raw.action as { payload?: Record<string, unknown> };
      this.ctx.storage.kv.put(key, {
        ...raw,
        action: { ...action, payload: { ...action.payload, stagedAt: staleTimestampMs } },
      });
    }
    for (const [key, raw] of Array.from(
      this.ctx.storage.kv.list<Record<string, unknown>>({ prefix: "PendingSecret:" }),
    )) {
      if (!raw || typeof raw !== "object") continue;
      this.ctx.storage.kv.put(key, { ...raw, createdAt: staleTimestampMs });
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
  constructor(
    private readonly failObservationsWith?: string,
    private readonly onAuthorizeObservation?: (description: ObservationDescription) => Promise<void>,
  ) {
    super();
  }
  async authorizeObservation(description: ObservationDescription): Promise<void> {
    if (this.failObservationsWith) throw new Error(this.failObservationsWith);
    if (this.onAuthorizeObservation) await this.onAuthorizeObservation(description);
    this.observations.push(description);
  }
  async submitAction(action: number, description: ActionDescription): Promise<void> {
    this.actions.push({ id: action, description });
  }
  async bindHook(): Promise<void> {}
}

type ObservabilitySessionHandle = CloudflareObservabilitySession & Disposable;
type WorkerSessionHandle = CloudflareWorkerScriptAdminSession & Disposable;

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
  fn: (session: CloudflareWorkerScriptAdminSession) => Promise<T>,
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
    secrets: [{ name: "STRIPE_API_KEY", type: "secret_text" }],
    versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
    versionDetails: {
      [V1_UUID]: {
        id: V1_UUID,
        number: 1,
        main_module: "index.js",
        ...runtime,
        limits: { cpu_ms: 50 },
        placement: { mode: "smart" },
        handlers: ["fetch"],
        bindings: mockWorkerBindings("sk_live_modern_version_secret"),
        resources: { script: { handlers: ["fetch"] }, script_runtime: runtime, bindings: mockWorkerBindings("sk_live_legacy_version_secret") },
        modules: [
          { name: "index.js", content_type: "application/javascript+module", content_base64: btoa('export default { fetch() { return new Response("live"); } };') },
          { name: "helper.wasm", content_type: "application/wasm", content_base64: btoa("\0asm") },
        ],
      },
    },
    deployments: [{ id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: extra?.versions?.[0]?.id ?? V1_UUID, percentage: 100 }] }],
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
    const resolvedProps: CloudflareWorkerScriptGatekeeperProps =
      "creation" in props || "access" in props ? props : { ...props, access: "admin" };
    return this.ctx.facets.get<TestInspectableWorkerScriptGatekeeper>(facetName, () => ({
      class: exports.TestInspectableWorkerScriptGatekeeper({ props: resolvedProps }),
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
    const account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(userObjectId),
    ) as unknown as Fetcher<UserAccount>;
    const elevate = await user.ensureResources([WORKER_SCRIPT_RESOURCE.urlPattern]);
    let requestedScopes: string[] = [];
    if (elevate.url) {
      const nonce = new URL(elevate.url).pathname.split("/").at(-1)!;
      const flow = await account.beginOAuthFlow(nonce);
      requestedScopes = flow?.scopes ?? [];
    }
    const editorElevate = await user.ensureResources([WORKER_EDITOR_GRANT]);
    let editorRequestedScopes: string[] = [];
    if (editorElevate.url) {
      const editorNonce = new URL(editorElevate.url).pathname.split("/").at(-1)!;
      const editorFlow = await account.beginOAuthFlow(editorNonce);
      editorRequestedScopes = editorFlow?.scopes ?? [];
    }
    const grantedAfter = await user.ensureResources([ALL_CLOUDFLARE_RESOURCES[0]!.urlPattern]);
    return {
      obsAlreadyGranted: grantedBefore.url === undefined,
      hasElevateUrl: elevate.url !== undefined,
      requestedScopes,
      hasEditorElevateUrl: editorElevate.url !== undefined,
      editorRequestedScopes,
      partialScopePreserved: grantedAfter.url === undefined,
    };
  }


  async runWorkerReadAndProjectionScenario(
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
    const gk = this.#workerGatekeeper("workers-read-projection", props);
    const runCase = async <T>(
      worker: MockWorkerConfig,
      fn: (s: CloudflareWorkerScriptAdminSession) => Promise<T>,
      queue = new RecordingApprovalQueue(),
    ) => ({ value: await withMockWorkers({ workers: [worker] }, () => openWorkerSession(gk, queue, fn)), subresources: queue.observations.map((o) => o.subresources) });
    const runError = async (worker: MockWorkerConfig, fn: (s: CloudflareWorkerScriptAdminSession) => Promise<unknown>, denyMsg?: string) => {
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

    // 4. Historical version content read via modern endpoint sends ?include=modules,sourcemaps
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
              ...(historicalIncludeParam === "modules,sourcemaps"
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
    // Pass 8 Finding 2: partial legacy limits merges field-by-field with modern limits
    const { value: mergedRuntimeLimitsJson } = await runCase(
      {
        ...base,
        versionDetails: {
          [V1_UUID]: (_ctx, _vid, isModern) =>
            isModern
              ? { id: V1_UUID, number: 1, limits: { cpu_ms: 50, subrequests: 1000 } }
              : { id: V1_UUID, number: 1, resources: { script_runtime: { limits: { cpu_ms: 100 } }, bindings: [] } },
        },
      },
      async (s) => JSON.stringify((await s.getVersion(V1_UUID)).runtimeSettings?.["limits"] ?? null),
    );
    // Pass 8 Finding 3: omitted workers.dev enabled flag reports null instead of false
    const { value: unknownSubdomain } = await runCase(
      { ...base, workerExtra: { subdomain: {} }, missingSubdomain: true },
      (s) => s.getSubdomain(),
    );

    // 7-9. Denied observer, @validateRpc() argument check, and pinned identity mismatch fail-closed
    const deniedError = await runError(base, (s) => s.getScriptContent(), "Observer access denied");
    const invalidRpcError = await runError(base, (s) =>
      (s as unknown as { listVersions(input: unknown): Promise<unknown> }).listVersions({ page: "not-a-number" }),
    );
    const mismatchWorker = { ...base, onGetWorker: () => cfOk({ id: "other-secret-worker-id", name: "other-secret-worker-name" }) };
    const identityMismatchError = await runError(mismatchWorker, (s) => s.getSettings());
    // Pass 2 Finding 2: historical getScriptContent and getVersion also verify pinned identity before authorizing
    const historicalIdentityMismatchError = await runError(mismatchWorker, (s) => s.getScriptContent({ versionId: V1_UUID }));
    const getVersionIdentityMismatchError = await runError(mismatchWorker, (s) => s.getVersion(V1_UUID));

    // Pass 2 Finding 4: logsEnabled falls back to observability.enabled (NOT logpush)
    const { value: obsShorthandSettings } = await runCase(
      {
        ...base,
        workerExtra: { observability: { enabled: true }, logpush: false },
        settings: { compatibility_date: "2026-01-15", observability: { enabled: true }, bindings: [] },
      },
      (s) => s.getSettings(),
    );
    const { value: obsLogsExplicitOffSettings } = await runCase(
      {
        ...base,
        workerExtra: { observability: { enabled: true, logs: { enabled: false } }, logpush: true },
        settings: { compatibility_date: "2026-01-15", observability: { enabled: true, logs: { enabled: false } }, bindings: [] },
      },
      (s) => s.getSettings(),
    );
    const { value: logpushOnlySettings } = await runCase(
      {
        ...base,
        workerExtra: { logpush: true },
        settings: { compatibility_date: "2026-01-15", bindings: [] },
      },
      (s) => s.getSettings(),
    );
    // Pass 53 Finding 1: resolve logs.enabled / observability.enabled within /settings before falling back to Worker
    const { value: obsMixedDisabledSettings } = await runCase(
      {
        ...base,
        workerExtra: { observability: { enabled: true, logs: { enabled: true } } },
        settings: { compatibility_date: "2026-01-15", observability: { enabled: false }, bindings: [] },
      },
      (s) => s.getSettings(),
    );
    const { value: obsWorkerFallbackSettings } = await runCase(
      {
        ...base,
        workerExtra: { observability: { enabled: true, logs: { enabled: false } } },
        settings: { compatibility_date: "2026-01-15", bindings: [] },
      },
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
    // Finding #8: raw download 404 when versions exist must fail closed instead of returning empty.
    const raw404WithVersionsError = await runError(
      {
        ...base,
        versionDetails: { latest: () => cfNotFound() },
        onGetScriptContent: () => cfNotFound(),
      },
      (s) => s.getScriptContent(),
    );
    // Pass 6 Finding 2: raw download 404 with 404 version list must fail closed; 204 empty with 404 version list must authorize content subresource.
    const raw404VersionsUnavailableError = await runError(
      {
        ...base,
        versionDetails: { latest: () => cfNotFound() },
        onGetScriptContent: () => cfNotFound(),
        onGetVersions: () => cfNotFound(),
      },
      (s) => s.getScriptContent(),
    );
    const { subresources: empty204VersionsUnavailableSubresources } = await runCase(
      {
        ...base,
        versionDetails: { latest: () => cfNotFound() },
        onGetScriptContent: () => new Response(null, { status: 204 }),
        onGetVersions: () => cfNotFound(),
      },
      (s) => s.getScriptContent(),
    );
    // Pass 7 Finding 2: empty 204 raw download with transient 500 on version-list probe still returns empty (fails closed on subresource) instead of throwing 500.
    const { value: empty204Versions500, subresources: empty204Versions500Subresources } = await runCase(
      {
        ...base,
        versionDetails: { latest: () => cfNotFound() },
        onGetScriptContent: () => new Response(null, { status: 204 }),
        onGetVersions: () => cfErr(500, "Versions list upstream error", 10000),
      },
      (s) => s.getScriptContent(),
    );
    // Non-array/omitted `items` in legacy version list (when modern returns 404) fails closed as unavailable instead of proving zero versions.
    const raw404LegacyOmittedItemsError = await runError(
      {
        ...base,
        versions: [],
        versionDetails: { latest: () => cfNotFound() },
        onGetScriptContent: () => cfNotFound(),
        onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : cfOk({})),
      },
      (s) => s.getScriptContent(),
    );
    const { value: empty204LegacyOmittedItems, subresources: empty204LegacyOmittedItemsSubresources } = await runCase(
      {
        ...base,
        versions: [],
        versionDetails: { latest: () => cfNotFound() },
        onGetScriptContent: () => new Response(null, { status: 204 }),
        onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : cfOk({})),
      },
      (s) => s.getScriptContent(),
    );
    // Pass 7 Finding 3: listDeployments forwards bounded pagination + time filters and rejects invalid bounds.
    let deploymentsQuerySeen = "";
    await runCase(
      {
        ...base,
        onGetDeployments: (ctx) => {
          deploymentsQuerySeen = ctx.url.search;
          return cfOk({ deployments: [] });
        },
      },
      (s) =>
        s.listDeployments({
          since: "2026-01-01T00:00:00Z",
          until: "2026-01-31T23:59:59Z",
          page: 2,
          perPage: 25,
        }),
    );
    const deploymentsInvalidRangeError = await runError(base, (s) =>
      s.listDeployments({
        since: "2026-02-01T00:00:00Z",
        until: "2026-01-01T00:00:00Z",
      }),
    );
    const deploymentsInvalidPerPageError = await runError(base, (s) =>
      s.listDeployments({ perPage: 101 }),
    );
    // Pass 6 Finding 3: 403 code 10023 on read-only worker-script client must emit read-only recovery guidance.
    const readOnly10023Error = await runError(
      {
        ...base,
        onGetSettings: () => cfErr(403, "Forbidden", 10023),
      },
      (s) => s.getSettings(),
    );
    // Finding #12: latest version resolved without `modules` must fail closed instead of falling back to legacy raw download.
    const latestOmittedModulesError = await runError(
      {
        ...base,
        versionDetails: { latest: { id: V1_UUID, number: 1 } },
        onGetScriptContent: () =>
          new Response('addEventListener("fetch", () => {});', {
            status: 200,
            headers: { "content-type": "application/javascript" },
          }),
      },
      (s) => s.getScriptContent(),
    );
    // Pass 5 Finding 1: latest version returning modules without a valid version UUID must fail closed instead of authorizing generic worker-content.
    const latestInvalidIdError = await runError(
      {
        ...base,
        versionDetails: {
          latest: {
            id: "latest",
            number: 1,
            main_module: "index.js",
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
          },
        },
      },
      (s) => s.getScriptContent(),
    );
    // Finding #3: getScriptContent uses MAX_VERSION_MODULES_RESPONSE_BYTES (>1 MiB JSON envelope for ~820 KiB decoded module).
    const largeSource = "x".repeat(820 * 1024);
    const { value: largeVersionContent } = await runCase(
      {
        ...base,
        versionDetails: {
          [V1_UUID]: {
            id: V1_UUID,
            number: 1,
            main_module: "large.js",
            modules: [
              {
                name: "large.js",
                content_type: "application/javascript+module",
                content_base64: btoa(largeSource),
              },
            ],
          },
        },
      },
      (s) => s.getScriptContent({ versionId: V1_UUID }),
    );
    // Finding #5 + Pass 3 Finding 1: legacy version content omitting optional `id` succeeds and records worker-content legacy-version subresource.
    const { value: legacyOmittedIdContent, subresources: legacyOmittedIdSubresources } = await runCase(
      {
        ...base,
        versionDetails: {
          [V1_UUID]: (_ctx, _vid, isModern) =>
            isModern
              ? cfNotFound()
              : {
                  number: 1,
                  main_module: "legacy.js",
                  modules: [
                    {
                      name: "legacy.js",
                      content_type: "application/javascript+module",
                      content_base64: btoa("export default 'legacy-no-id';"),
                    },
                  ],
                },
        },
      },
      (s) => s.getScriptContent({ versionId: V1_UUID }),
    );
    const legacyBadIdError = await runError(
      {
        ...base,
        versionDetails: {
          [V1_UUID]: (_ctx, _vid, isModern) =>
            isModern ? cfNotFound() : { id: 12345, number: 1, modules: [] },
        },
      },
      (s) => s.getScriptContent({ versionId: V1_UUID }),
    );
    // Pass 4 Finding 2: missing/blank version IDs are omitted from listVersions and blank versionId is rejected (never falls back to latest)
    const { value: filteredVersions } = await runCase(
      {
        ...base,
        versions: [
          { id: "", number: 0 },
          { id: "not-a-uuid", number: 1 },
          { id: V1_UUID, number: 2 },
        ],
      },
      (s) => s.listVersions({ page: 1, perPage: 10 }),
    );
    const blankVersionIdError = await runError(base, (s) => s.getScriptContent({ versionId: "" }));
    const whitespaceVersionIdError = await runError(base, (s) => s.getScriptContent({ versionId: "   " }));
    // Large upload preview cap & return shape
    const largeUploadQueue = new RecordingApprovalQueue();
    const largeUpload = await withMockWorkers({ workers: [base] }, () =>
      openWorkerSession(gk, largeUploadQueue, async (s) => {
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
      }),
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
      raw404WithVersionsError,
      raw404VersionsUnavailableError,
      empty204VersionsUnavailableSubresources,
      empty204Versions500Format: empty204Versions500.format,
      empty204Versions500Subresources,
      raw404LegacyOmittedItemsError,
      empty204LegacyOmittedItemsFormat: empty204LegacyOmittedItems.format,
      empty204LegacyOmittedItemsSubresources,
      deploymentsQuerySeen,
      deploymentsInvalidRangeError,
      deploymentsInvalidPerPageError,
      readOnly10023Error,
      latestOmittedModulesError,
      latestInvalidIdError,
      largeVersionTotalBytes: largeVersionContent.totalBytes,
      legacyOmittedIdText: legacyOmittedIdContent.modules[0]?.content ?? "",
      legacyOmittedIdSubresources,
      legacyBadIdError,
      filteredVersionIds: filteredVersions.map((v) => v.id),
      blankVersionIdError,
      whitespaceVersionIdError,
      settingsBindings: inspection.settings.bindings!.map((b) => ({ name: b.name, type: b.type })),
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
      mergedRuntimeLimitsJson,
      unknownSubdomainEnabled: unknownSubdomain.enabled,
      unknownSubdomainPreviewsEnabled: unknownSubdomain.previewsEnabled,
      deniedError,
      invalidRpcError,
      identityMismatchError,
      historicalIdentityMismatchError,
      getVersionIdentityMismatchError,
      obsShorthandObsEnabled: obsShorthandSettings.observabilityEnabled,
      obsShorthandLogsEnabled: obsShorthandSettings.logsEnabled,
      obsLogsExplicitOffObsEnabled: obsLogsExplicitOffSettings.observabilityEnabled,
      obsLogsExplicitOffLogsEnabled: obsLogsExplicitOffSettings.logsEnabled,
      logpushOnlyObsEnabled: logpushOnlySettings.observabilityEnabled,
      logpushOnlyLogsEnabled: logpushOnlySettings.logsEnabled,
      obsMixedDisabledObsEnabled: obsMixedDisabledSettings.observabilityEnabled,
      obsMixedDisabledLogsEnabled: obsMixedDisabledSettings.logsEnabled,
      obsWorkerFallbackObsEnabled: obsWorkerFallbackSettings.observabilityEnabled,
      obsWorkerFallbackLogsEnabled: obsWorkerFallbackSettings.logsEnabled,
      largeUploadReturnKeys: largeUpload.returnKeys,
      largeUploadDescSize: largeUpload.descSize,
    };
  }

  async verifyWorkerObserverAccessScenario(
    ownerObjectId: string,
    observerFullId: string,
    observerMetadataOnlyId: string,
    observerVersionDeniedId: string,
    observerModulesDeniedId: string,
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
    const versionSub = `account/${ids.accountId}/worker-version/${pinnedWorkerId}`;
    const legacyVersionSub = `account/${ids.accountId}/worker/${pinnedWorkerId}/legacy-version/${V1_UUID}`;
    const legacyVersionContentSub = `account/${ids.accountId}/worker-content/${pinnedWorkerId}/legacy-version/${V1_UUID}`;

    const mkVerifier = (userObjectId: string) => exports.TestCloudflareVerifier({ props: { userObjectId } });
    const probe = async (id: string, userObjectId: string, subresources: string[]) =>
      (await gk.verifyObserverAccess([{ id, verifier: mkVerifier(userObjectId) }], subresources)).allowedObserverIds;

    // Pinned version probes verify the exact UUID; expired/missing pinned UUIDs return denied without cross-version fallback.
    const V2_UUID = "00000002-0002-4000-8000-000000000002";
    const V3_MISSING_UUID = "00000003-0003-4000-8000-000000000003";
    const pinnedModernVersionSub = `account/${ids.accountId}/worker/${pinnedWorkerId}/version/${V3_MISSING_UUID}`;
    const pinnedModernContentSub = `account/${ids.accountId}/worker-content/${pinnedWorkerId}/version/${V3_MISSING_UUID}`;
      const missingLegacyVersionSub = `account/${ids.accountId}/worker/${pinnedWorkerId}/legacy-version/${V3_MISSING_UUID}`;
      const missingLegacyVersionContentSub = `account/${ids.accountId}/worker-content/${pinnedWorkerId}/legacy-version/${V3_MISSING_UUID}`;
      const missingLegacyVersionExactSub = `account/${ids.accountId}/worker/${pinnedWorkerId}/legacy-version-exact/${V3_MISSING_UUID}`;
      const missingLegacyVersionContentExactSub = `account/${ids.accountId}/worker-content/${pinnedWorkerId}/legacy-version-exact/${V3_MISSING_UUID}`;
    const fullResult = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          versions: [
            { id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
            { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
          ],
          versionDetails: {
            [V1_UUID]: {
              id: V1_UUID,
              number: 1,
              main_module: "index.js",
              modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
            },
            [V2_UUID]: {
              id: V2_UUID,
              number: 2,
              main_module: "index.js",
              modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
            },
          },
          onGetScriptContent: () => new Response('addEventListener("fetch", () => {});', { status: 200, headers: { "content-type": "application/javascript" } }),
        }],
      },
      async () => ({
        meta: await probe("obs-full", observerFullId, [metaSub]),
        content: await probe("obs-full", observerFullId, [contentSub, legacyContentSub]),
        version: await probe("obs-full", observerFullId, [
          versionSub,
          legacyVersionSub,
          legacyVersionContentSub,
        ]),
      }),
    );
    const expiredPinned404 = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          versions: [{ id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" }],
          versionDetails: {
            [V3_MISSING_UUID]: () => cfNotFound(),
            [V2_UUID]: {
              id: V2_UUID,
              number: 2,
              main_module: "index.js",
              modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
            },
          },
          onGetScriptContent: () => new Response('addEventListener("fetch", () => {});', { status: 200, headers: { "content-type": "application/javascript" } }),
        }],
      },
      async () => ({
        modernVersion: await probe("obs-full", observerFullId, [pinnedModernVersionSub]),
        modernContent: await probe("obs-full", observerFullId, [pinnedModernContentSub]),
          legacyVersion: await probe("obs-full", observerFullId, [missingLegacyVersionSub]),
          legacyVersionContent: await probe("obs-full", observerFullId, [missingLegacyVersionContentSub]),
          legacyVersionExact: await probe("obs-full", observerFullId, [missingLegacyVersionExactSub]),
          legacyVersionContentExact: await probe("obs-full", observerFullId, [missingLegacyVersionContentExactSub]),
      }),
    );

    // Pass 10 Finding 1: when listVersions omits optional `id`, probing the requested legacy version UUID directly still admits the observer.
    const directLegacyListNoIdResult = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          onGetVersions: () => cfOk({ items: [{ number: 1 }] }),
        }],
      },
      async () => ({
        legacyVersion: await probe("obs-full", observerFullId, [legacyVersionSub]),
        legacyVersionContent: await probe("obs-full", observerFullId, [legacyVersionContentSub]),
      }),
    );

    // Pass 5 Finding 2: metadata-only grant can observe worker, worker-version, and worker-legacy-version metadata while still denying content subresources.
    const metaOnlyResult = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          onGetVersion: (ctx, _vid, isModern) =>
            isModern && ctx.url.searchParams.get("include") === "modules"
              ? cfErr(403, "Forbidden source read", 10023)
              : undefined,
        }],
      },
      async () => ({
        meta: await probe("obs-meta", observerMetadataOnlyId, [metaSub]),
        version: await probe("obs-meta", observerMetadataOnlyId, [versionSub]),
        legacyVersion: await probe("obs-meta", observerMetadataOnlyId, [legacyVersionSub]),
        content: await probe("obs-meta", observerMetadataOnlyId, [contentSub]),
        legacyVersionContent: await probe("obs-meta", observerMetadataOnlyId, [legacyVersionContentSub]),
      }),
    );

    const versionDeniedResult = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          onGetVersion: (_ctx, vid, isModern) => (isModern && vid === "latest" ? cfErr(403, "Forbidden version detail", 10023) : undefined),
          onGetScriptContent: () => cfErr(403, "Forbidden legacy raw script", 10023),
        }],
      },
      async () => ({
        meta: await probe("obs-vdeny", observerVersionDeniedId, [metaSub]),
        version: await probe("obs-vdeny", observerVersionDeniedId, [versionSub]),
        content: await probe("obs-vdeny", observerVersionDeniedId, [contentSub]),
        legacyContent: await probe("obs-vdeny", observerVersionDeniedId, [legacyContentSub]),
      }),
    );

    // Pass 2 Finding 1 + Pass 3 Finding 1: observer allowed version metadata (no include=modules) but denied modules (403 or omitted modules array)
    const modulesDeniedResult = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          onGetVersion: (ctx, _vid, isModern) => {
            if (isModern && ctx.url.searchParams.get("include") === "modules") {
              return cfErr(403, "Forbidden source modules read", 10023);
            }
            if (!isModern) {
              return cfOk({ id: V1_UUID, number: 1, main_module: "index.js" });
            }
            return undefined;
          },
        }],
      },
      async () => ({
        meta: await probe("obs-mod-deny", observerModulesDeniedId, [metaSub]),
        version: await probe("obs-mod-deny", observerModulesDeniedId, [versionSub, legacyVersionSub]),
        content: await probe("obs-mod-deny", observerModulesDeniedId, [contentSub]),
        legacyVersionContent: await probe("obs-mod-deny", observerModulesDeniedId, [legacyVersionContentSub]),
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

    // Pass 12 Finding 1: indeterminate 404 (unrecognized Cloudflare code) on legacy version must throw rather than fall back to another version.
    let indeterminateLegacy404Error: string | null = null;
    await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          versions: [{ id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" }],
          versionDetails: {
            [V1_UUID]: () => cfErr(404, "Unrecognized not found", 99999),
            [V2_UUID]: { id: V2_UUID, number: 2 },
          },
        }],
      },
      async () => {
        try {
          await probe("obs-503", observerTransient503Id, [legacyVersionSub]);
        } catch (err) {
          indeterminateLegacy404Error = err instanceof Error ? err.message : String(err);
        }
      },
    );

    return {
      fullResult,
      expiredPinned404,
      directLegacyListNoIdResult, metaOnlyResult, versionDeniedResult, modulesDeniedResult, transientError, indeterminateLegacy404Error };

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

  /** Pass 3 Finding 2: exact Worker name beyond 100+ substring matches is surfaced via direct lookup and reserved-slot scan. */
  async inspectWorkerScriptExactMatchSearchScenario(userObjectId: string, accountId: string) {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const totalPages = 6;
    const perPage = 25;
    const makePage = (page: number) => {
      const items: Array<{ id: string; name: string; updated_on: string }> = [];
      for (let i = 0; i < perPage; i++) {
        const idx = (page - 1) * perPage + i + 1;
        items.push({
          id: `w-${idx}`,
          name: idx === 130 ? "api" : `api-${String(idx).padStart(3, "0")}`,
          updated_on: "2026-01-01T00:00:00Z",
        });
      }
      return Response.json({
        success: true,
        errors: [],
        messages: [],
        result: items,
        result_info: { page, per_page: perPage, count: items.length, total_pages: totalPages, total_count: 150 },
      });
    };

    const runSearch = async (allowDirectLookup: boolean, failListWith503 = false) => {
      let directLookupHits = 0;
      const pagesSeen: number[] = [];
      return withMockWorkers(
        {
          workers: [],
          fallback: (ctx) => {
            if (ctx.pathname === `/client/v4/accounts/${accountId}/workers/workers/api`) {
              directLookupHits++;
              return allowDirectLookup
                ? cfOk({ id: "w-130", name: "api", updated_on: "2026-01-01T00:00:00Z" })
                : cfNotFound();
            }
            if (ctx.pathname === `/client/v4/accounts/${accountId}/workers/workers`) {
              const page = Number(ctx.url.searchParams.get("page") ?? "1");
              pagesSeen.push(page);
              if (failListWith503) {
                return Response.json(
                  { success: false, errors: [{ code: 10000, message: "Upstream unavailable" }], messages: [] },
                  { status: 503 },
                );
              }
              return makePage(page);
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
            const matches = await ui.listWorkerScripts(accountId, "api");
            return {
              directLookupHits,
              pagesSeen,
              count: matches.length,
              firstValue: matches[0]?.value,
              containsExact: matches.some((m) => m.value === "api"),
            };
          } finally {
            (frame as unknown as Disposable)[Symbol.dispose]();
          }
        },
      );
    };

    return {
      direct: await runSearch(true),
      fallbackReservedSlot: await runSearch(false),
      directSurvivesList503: await runSearch(true, true),
    };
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
          // Token refresh succeeds, but returns narrowed scopes (metadata-only, no workers-scripts.content_read)
          return Response.json({
            access_token: "narrowed-token",
            refresh_token: "narrowed-refresh",
            expires_in: 3600,
            scope: "offline_access workers-scripts.metadata_read",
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

  /** Finding #7: mid-batch token refresh that narrows scopes must re-evaluate cached earlier subresources in the same batch. */
  async verifyBatchNarrowingFenceScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const verifier = exports.TestCloudflareVerifier({ props: { userObjectId } });
    const pinnedWorkerId = baseMockWorker(ids.scriptName).workerId!;
    const contentSub = `account/${ids.accountId}/worker-content/${pinnedWorkerId}`;
    const metaSub = `account/${ids.accountId}/worker/${pinnedWorkerId}`;

    // 1. Prime cache with a valid content_read check.
    const initial = await withMockWorkers(
      { workers: [baseMockWorker(ids.scriptName)] },
      () => verifier.checkSubresourceAccess([contentSub]),
    );

    // 2. Run a mixed batch [contentSub (cached), metaSub (401 -> refresh narrows to metadata_read)].
    const batch = await withMockFetch(
      async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          return Response.json({
            access_token: "narrowed-batch-token",
            refresh_token: "narrowed-batch-refresh",
            expires_in: 3600,
            scope: "offline_access workers-scripts.metadata_read",
          });
        }
        const auth = input instanceof Request ? input.headers.get("authorization") : undefined;
        if (auth !== "Bearer narrowed-batch-token") return cfAuthError();
        if (url.endsWith(`/workers/workers/${pinnedWorkerId}`)) {
          return cfOk({ id: pinnedWorkerId, name: ids.scriptName });
        }
        return cfNotFound();
      },
      () => verifier.checkSubresourceAccess([contentSub, metaSub]),
    );
    return { initial, batch };
  }

  /** Finding #4: metadata-only user does NOT advertise worker-script (preserving grant-expansion UI), reconnect keeps metadata-only scopes, gatekeeper minting requires content_read, and observer verifier still allows metadata subresources while refusing content subresources. */
  async verifyMetadataOnlyAdvertisingScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const desc = await user.describe();
    const reconnect = await user.reconnect();
    const reconnectNonce = new URL(reconnect.url).pathname.split("/").at(-1)!;
    const account = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(userObjectId),
    ) as unknown as Fetcher<UserAccount>;
    const reconnectFlow = await account.beginOAuthFlow(reconnectNonce);
    const ensureResult = await user.ensureResources([WORKER_SCRIPT_RESOURCE.urlPattern]);
    let mintError: string | null = null;
    try {
      await user.getGatekeeperClassFor(workerScriptUrl(ids.accountId, ids.scriptName));
    } catch (err) {
      mintError = err instanceof Error ? err.message : String(err);
    }
    const verifier = exports.TestCloudflareVerifier({ props: { userObjectId } });
    const pinnedWorkerId = baseMockWorker(ids.scriptName).workerId!;
    const metaSub = `account/${ids.accountId}/worker/${pinnedWorkerId}`;
    const contentSub = `account/${ids.accountId}/worker-content/${pinnedWorkerId}`;
    const observerVerdicts = await withMockWorkers(
      { workers: [baseMockWorker(ids.scriptName)] },
      () => verifier.checkSubresourceAccess([metaSub, contentSub]),
    );
    return {
      advertisedPatterns: desc.grantedResourceUrlPatterns,
      reconnectScopes: reconnectFlow?.scopes ?? [],
      ensureNeedsReconnect: ensureResult.url !== undefined,
      mintError,
      observerVerdicts,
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
        worker.versionDetails = {
          ...worker.versionDetails,
          [V2_UUID]: { ...parsed.metadata, id: V2_UUID, number: 2, main_module: "index.js", bindings: [] },
        };
        return cfOk({ id: V2_UUID, number: 2 });
      },
      onPostDeployments: async (ctx) => {
        deployBodies.push(await ctx.json());
        return cfOk({ id: "33333333-3333-4333-8333-333333333333" });
      },
      onDeleteScript: async () => {
        scriptDeleted = true;
        return cfOk(null);
      },
    });

    return withMockWorkers({ workers: [worker] }, () =>
      openWorkerSession(gk, queue, async (session) => {
        // 1. All 6 read methods + subresource observation checks
        const content = await session.getScriptContent();
        const settings = await session.getSettings();
        const subdomain = await session.getSubdomain();
        const versions = await session.listVersions();
        const versionDetail = await session.getVersion(V1_UUID);
        const deployments = await session.listDeployments();

        // 2. Code-only upload: auto-approvable when previewsEnabled is false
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

        // 3. Config-change uploadVersion: escalates to manual approval + reject releases staged blobs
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

        // 5. Destructive deleteScript requires manual approval
        await session.deleteScript();
        const delScriptAction = queue.actions.at(-1)!;
        await gk.applyAction(delScriptAction.id, gitCache);

        return {
          obsSubresources: queue.observations.flatMap((o) => o.subresources),
          contentFormat: content.format,
          contentModules: content.modules.length,
          binaryOmitted:
            content.modules.find((m) => m.filename === "helper.wasm")?.content === undefined,
          settingsCompatDate: settings.compatibilityDate,
          settingsBindingsCount: settings.bindings!.length,
          subdomainEnabled: subdomain.enabled,
          subdomainPreviewsEnabled: subdomain.previewsEnabled,
          versionsCount: versions.length,
          versionBindingsCount: versionDetail.bindings.length,
          deploymentsCount: deployments.length,
          codeUploadTag: codeAction.description.actionKind?.tag,
          codeUploadAutoApprovable: codeAction.description.autoApprovable,
          uploadedKeepBindings: Array.isArray(uploadedMetadata?.["keep_bindings"])
            ? (uploadedMetadata["keep_bindings"] as string[])
            : [],
          uploadedLimits: (uploadedMetadata?.["limits"] ?? null) as Record<string, number> | null,
          uploadedModuleText,
          cfgUploadTag: cfgAction.description.actionKind?.tag,
          cfgUploadAutoApprovable: cfgAction.description.autoApprovable,
          filesAfterRejectCount: filesAfterReject.length,
          deployAutoApprovable: deployAction.description.autoApprovable,
          rollbackAutoApprovable: rollbackAction.description.autoApprovable,
          deployBodiesCount: deployBodies.length,
          delScriptAutoApprovable: delScriptAction.description.autoApprovable,
          delScriptDescription: delScriptAction.description.description,
          scriptDeleted,
        };
      }),
    );
  }

  async runGuardDriftAndExpiryScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const props: CloudflareWorkerScriptGatekeeperProps = {
      userObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: "worker-uuid-guard",
    };
    const gk = this.#workerGatekeeper("workers-guard-drift", props);
    const queue = new RecordingApprovalQueue();
    const gitCache = new RpcStub(new TestGitCache());
    let failVersionsReads = false;
    let failSubdomainOnce = false;
    let subdomainPostAttempts = 0;
    const worker = baseMockWorker(ids.scriptName, {
      workerId: "worker-uuid-guard",
      onGetVersions: () => (failVersionsReads ? cfNotFound() : undefined),
      onPostVersions: () => cfOk({ id: "00000003-0003-4000-8000-000000000003", number: 3 }),
      onPostSubdomain: () => {
        subdomainPostAttempts++;
        return failSubdomainOnce && subdomainPostAttempts === 1
          ? cfErr(404, "Could not route to script", 7003)
          : cfOk({ enabled: true, previews_enabled: false });
      },
    });

    return withMockWorkers({ workers: [worker] }, () =>
      openWorkerSession(gk, queue, async (session) => {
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
        worker.versions = [
          { id: V2_UUID, number: 2 },
          ...(worker.versions ?? []),
        ];
      worker.versionDetails = {
        ...worker.versionDetails,
        [V2_UUID]: {
            id: V2_UUID,
            number: 2,
            main_module: "index.js",
            compatibility_date: "2026-01-15",
            usage_model: "standard",
            limits: { cpu_ms: 50 },
            placement: { mode: "smart" },
            bindings: [],
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default { v: 2 };") }],
          },
        };
        let driftError: string | null = null;
        try {
          await gk.applyAction(firstId, gitCache);
        } catch (err) {
          driftError = err instanceof Error ? err.message : String(err);
        }
        const filesAfterDriftFail = await gk.listFileAllocKeys();

        // 3. Staged restart recovery (Pass 18 Finding 1): backdated staged upload preserves its module files
        // across orphan sweep so Workshop approval still succeeds after restart, then cleans up after resolution.
        await session.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { stale: true };" }],
        });
        const staleId = queue.actions.at(-1)!.id;
        const filesBeforeBackdate = await gk.listFileAllocKeys();
        await gk.markActionStagedForRestartTest(staleId);
        await gk.backdateStagedRecords(Date.now() - 48 * 60 * 60 * 1000);
        // Trigger orphan sweep via describe(): staged files MUST be preserved while the card is pending
        await gk.describe();
        const filesAfterStagedSweep = await gk.listFileAllocKeys();
        await gk.applyAction(staleId, gitCache);
        const filesAfterStagedApproved = await gk.listFileAllocKeys();

        // 4. Fail-closed preview gate when previewsEnabled is true
        worker.subdomain = { enabled: true, previews_enabled: true };
        await session.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { preview: true };" }],
        });
        const previewAction = queue.actions.at(-1)!;
        await gk.rejectAction(previewAction.id);

        // 5. Overlapping staging race: two concurrent mutation calls serialize; the second fails cleanly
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

        // 6. Fail-closed unverifiable baseline (Pass 18 Finding 3): setSubdomain & deleteScript must reject
        // before queueing an approval card when live versions cannot be read.
        failVersionsReads = true;
        const actionsBeforeUnknownBaseline = queue.actions.length;
        let setSubdomainUnknownBaselineErr: string | null = null;
        try {
          await session.setSubdomain({ enabled: true, previewsEnabled: false });
        } catch (err) {
          setSubdomainUnknownBaselineErr = err instanceof Error ? err.message : String(err);
        }
        let deleteScriptUnknownBaselineErr: string | null = null;
        try {
          await session.deleteScript();
        } catch (err) {
          deleteScriptUnknownBaselineErr = err instanceof Error ? err.message : String(err);
        }
        const actionsAddedOnUnknownBaseline = queue.actions.length - actionsBeforeUnknownBaseline;
        failVersionsReads = false;

        // 7. Transient routing 404 (7003) on setSubdomain keeps the approval card retryable through the DO
        failSubdomainOnce = true;
        await session.setSubdomain({ enabled: true, previewsEnabled: false });
        const subdomainActionId = queue.actions.at(-1)!.id;
        let transientSubdomain404Err: string | null = null;
        try {
          await gk.applyAction(subdomainActionId, gitCache);
        } catch (err) {
          transientSubdomain404Err = err instanceof Error ? err.message : String(err);
        }
        await gk.applyAction(subdomainActionId, gitCache);
        failSubdomainOnce = false;

        return {
          secondPendingError,
          driftError,
          filesAfterDriftFailCount: filesAfterDriftFail.length,
          filesBeforeBackdateCount: filesBeforeBackdate.length,
          filesAfterStagedSweepCount: filesAfterStagedSweep.length,
          filesAfterStagedApprovedCount: filesAfterStagedApproved.length,
          previewUploadAutoApprovable: previewAction.description.autoApprovable,
          previewUploadDelivery: previewAction.description.actionKind?.tag,
          raceSucceededCount,
          raceErrors,
          actionsAddedByRace,
          setSubdomainUnknownBaselineErr,
          deleteScriptUnknownBaselineErr,
          actionsAddedOnUnknownBaseline,
          transientSubdomain404Err,
          subdomainPostAttempts,
        };
      }),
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

    // 2. Create pending gatekeeper
    const createResult = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, ids.scriptName);
    const createAutoApprovable = createResult.action.autoApprovable;
    const pendingFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      "pending-worker-create",
      () => ({ class: createResult.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
    );
    (createResult as unknown as Disposable)[Symbol.dispose]?.();
    const pendingDesc = await pendingFacet.describe();

    // 3. Pending Worker fails closed on reads and applyAction before creation
    const queue = new RecordingApprovalQueue();
    let pendingReadError: string | null = null;
    try {
      await openWorkerSession(pendingFacet, queue, async (s) => {
        await s.getSettings();
      });
    } catch (err) {
      pendingReadError = err instanceof Error ? err.message : String(err);
    }

    // Queueing uploadVersion on a pending Worker succeeds and injects default compat date
    await openWorkerSession(pendingFacet, queue, async (s) => {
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

    // 4. Editor-only user fails closed on applyCreation; admin succeeds
    const editorVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: editorOnlyUserObjectId } });
    const adminVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: adminUserObjectId } });
    const otherAdminVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: otherAdminUserObjectId } });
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
    let createdBody: unknown = null;
    let uploadedOnNewWorker = false;
    let uploadedOnNewWorkerCount = 0;
    const creationRes = await withMockWorkers(
      {
        workers: [
          {
            scriptName: ids.scriptName,
            workerId: "new-worker-id-1",
            subdomain: { enabled: false, previews_enabled: false },
            versions: [],
            onPostVersions: async (ctx) => {
              if (!ctx.pathname.includes("/workers/workers/new-worker-id-1/versions")) return cfNotFound();
              uploadedOnNewWorker = true;
              uploadedOnNewWorkerCount += 1;
              return cfOk({ id: V1_UUID, number: 1 });
            },
          },
        ],
        fallback: async (ctx) => {
          if (ctx.req.method === "POST" && ctx.pathname === `/client/v4/accounts/${ids.accountId}/workers/workers`) {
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
        // Restart the SAME facet with the bound class (matching Overseer's creation handoff)
        this.ctx.facets.abort("pending-worker-create", new Error("replace with bound class"));
        const boundFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
          "pending-worker-create",
          () => ({
            class: applied.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
          }),
        );
        (applied as unknown as Disposable)[Symbol.dispose]?.();
        const boundDesc = await boundFacet.describe();

        // Pre-creation queued uploadVersion applies cleanly on the same restarted facet via modern JSON endpoint
        await boundFacet.applyAction(queuedOnPending.id, new RpcStub(new TestGitCache()));

        // Post-bind 0-version uploadVersion also requires manual approval and applies cleanly via modern JSON endpoint
        const postBindQueue = new RecordingApprovalQueue();
        await openWorkerSession(boundFacet, postBindQueue, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
        });
        const postBindAction = postBindQueue.actions.at(-1)!;
        await boundFacet.applyAction(postBindAction.id, new RpcStub(new TestGitCache()));

        return {
          resourceUrl: boundResourceUrl,
          replayUrl,
          diffApproverError,
          diffAccountError,
          boundDescUrl: boundDesc.url,
          postBindAutoApprovable: postBindAction.description.autoApprovable,
        };
      },
    );

    // 6. applyCreation HTTP 503 with { success: false } is treated as ambiguous and never replayed
    const ambCreateResult = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, `${ids.scriptName}-503`);
    const ambPendingFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>("pending-worker-503", () => ({
      class: ambCreateResult.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
    }));
    (ambCreateResult as unknown as Disposable)[Symbol.dispose]?.();
    let ambiguous500Posts = 0;
    let ambiguous500Error: string | null = null;
    let ambiguous500ReplayError: string | null = null;
    await withMockWorkers(
      {
        workers: [],
        fallback: async (ctx) => {
          if (ctx.req.method === "POST" && ctx.pathname === `/client/v4/accounts/${ids.accountId}/workers/workers`) {
            ambiguous500Posts += 1;
            return cfErr(503, "Upstream failure after dispatch", 10000);
          }
          return cfNotFound();
        },
      },
      async () => {
        try {
          await ambPendingFacet.applyCreation(
            adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
            accountUrl,
          );
        } catch (err) {
          ambiguous500Error = err instanceof Error ? err.message : String(err);
        }
        try {
          await ambPendingFacet.applyCreation(
            adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
            accountUrl,
          );
        } catch (err) {
          ambiguous500ReplayError = err instanceof Error ? err.message : String(err);
        }
      },
    );

    const adminEnsured = await editorUser.ensureResources([WORKER_ADMIN_GRANT]);

    return {
      invalidNameError,
      createAutoApprovable,
      pendingUrl: pendingDesc.url,
      pendingReadError,
      pendingApplyError,
      queuedOnPendingAutoApprovable: queuedOnPending.description.autoApprovable,
      queuedOnPendingMentionsDefaultCompat: JSON.stringify(queuedOnPending.description).includes("2024-09-23"),
      editorOnlyError,
      editorAdminGrantUrl: adminEnsured.url,
      createdBodyJson: JSON.stringify(createdBody ?? null),
      uploadedOnNewWorker,
      uploadedOnNewWorkerCount,
      ambiguous500Posts,
      ambiguous500Error,
      ambiguous500ReplayError,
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
          main_module: "index.js",
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      onPostVersions: async (ctx) => {
        uploadedMeta = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const unionRes = await withMockWorkers({ workers: [unionWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return openWorkerSession(gk, queue, async (session) => {
        await session.uploadVersion({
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
    });

    // Thread 1 (fail-closed): neither /settings nor modern version reports bindings -> manual approval
    const noBindingsWorker = baseMockWorker(ids.scriptName, {
      settings: { compatibility_date: "2026-01-15" },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
    });
    const failClosedAuto = await withMockWorkers({ workers: [noBindingsWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return openWorkerSession(gk, queue, async (session) => {
        try {
          await session.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
          const action = queue.actions.at(-1)!;
          await gk.rejectAction(action.id);
          return action.description.autoApprovable;
        } catch (err) {
          if (err instanceof Error && /binding inventory could not be verified/.test(err.message) && queue.actions.length === 0) {
            return false;
          }
          throw err;
        }
      });
    });

    // Thread 5: uploadVersionAwaitDecision (previews_enabled=true) allows chained deployVersion
    const chainedDeployOk = await withMockWorkers(
      { workers: [baseMockWorker(ids.scriptName, { subdomain: { enabled: true, previews_enabled: true } })] },
      async () => {
        const queue = new RecordingApprovalQueue();
        return openWorkerSession(gk, queue, async (session) => {
          const up = await session.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
          const upAction = queue.actions.at(-1)!;
          const dep = await session.deployVersion({
            versions: [{ versionId: up.versionId, percentage: 100 }],
          });
          const depAction = queue.actions.at(-1)!;
          await gk.rejectAction(depAction.id);
          await gk.rejectAction(upAction.id);
          return {
            uploadTag: upAction.description.actionKind?.tag,
            depVersions: dep.versions[0]?.versionId === up.versionId,
          };
        });
      },
    );

    // Thread 2: durable SQLite lease persists across renewal past short TTL and serializes concurrent callers
    const lockEvents: string[] = [];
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

  async runRound3RegressionsScenario(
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

    // #1451.1: pinned modern version limits carry over even when /settings omits limits
    let carriedLimits: Record<string, number> | null = null;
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
          main_module: "index.js",
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      onPostVersions: async (ctx) => {
        const meta = (await readMockVersionUpload(ctx)).metadata;
        carriedLimits = (meta["limits"] ?? null) as Record<string, number> | null;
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
    // - listVersions/getVersion/getScriptContent read pending upload via handle
    // - deployVersion/rollbackDeployment keep caller handle opaque without disclosing V2_UUID
    // - upload handle from gkA is refused on gkB (distinct gatekeeper instance)
    let deployedVersions: Array<{ version_id: string; percentage: number }> = [];
    const flowDeployments: Array<{ id: string; created_on: string; versions: Array<{ version_id: string; percentage: number }> }> = [
      { id: "dep-flow-init", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] },
    ];
    const flowWorker = baseMockWorker(ids.scriptName, {
      subdomain: { enabled: true, previews_enabled: true },
      versions: [
        { id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, main_module: "index.js", usage_model: "standard", limits: { cpu_ms: 50 }, placement: { mode: "smart" }, bindings: [] },
        [V2_UUID]: { id: V2_UUID, number: 2, main_module: "index.js", usage_model: "standard", limits: { cpu_ms: 50 }, placement: { mode: "smart" }, bindings: [] },
      },
      onGetDeployments: () => cfOk({ deployments: flowDeployments }),
      onPostVersions: () => cfOk({ id: V2_UUID, number: 3 }),
      onPostDeployments: async (ctx) => {
        const body = (await ctx.json()) as { versions?: Array<{ version_id: string; percentage: number }> };
        deployedVersions = body.versions ?? [];
        flowDeployments.unshift({ id: "33333333-3333-4333-8333-333333333333", created_on: "2026-01-17T00:00:00Z", versions: deployedVersions });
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
          contentText: content.modules[0]?.content ?? "",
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

    // #1451.5: legacy first version missing `id` is unknown (NOT versionless) -> fails closed before staging
    const missingIdWorker = baseMockWorker(ids.scriptName, {
      onGetVersions: (_ctx, isModern) =>
        isModern ? cfNotFound() : cfOk({ items: [{ number: 1, created_on: "2026-01-15T00:00:00Z" }] }),
    });
    const missingIdErr = await withMockWorkers({ workers: [missingIdWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return openWorkerSession(gkA, queue, async (s) => {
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

    // #1451.6: omitted /secrets result on Editor connection requires Workers Admin for keepBindings:false
    const missingSecretsWorker = baseMockWorker(ids.scriptName, {
      onGetSecrets: () => cfOk(undefined),
    });
    const missingSecretsErr = await withMockWorkers({ workers: [missingSecretsWorker] }, async () => {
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
    });

    return {
      limitsAutoApproved: limitsRes.autoApproved,
      carriedLimits: limitsRes.limits,
      ...flowRes,
      missingIdErr,
      missingSecretsErr,
    };
  }

  /** Pass 2 regressions (#1451): read-only connections, containers carry-forward, staged inherited binding projection + observer checks, and local refusal of unresolved upload handles. */
  async runPass2RegressionsScenario(
    readOnlyUserObjectId: string,
    editorUserObjectId: string,
    observerUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const pinnedWorkerId = baseMockWorker(ids.scriptName).workerId!;
    const gitCache = new RpcStub(new TestGitCache());

    // Finding 1: read-only connection (metadata_read + content_read, no edit) mints and serves reads, refuses mutations before staging
    const readOnlyUser = exports.TestUser({ props: { userObjectId: readOnlyUserObjectId } });
    const roWorker = baseMockWorker(ids.scriptName, {
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
    });
    const readOnlyRes = await withMockWorkers({ workers: [roWorker] }, async () => {
      using minted = await readOnlyUser.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.scriptName),
      );
      const gkRo = this.#workerGatekeeper("workers-pass2-ro", {
        userObjectId: readOnlyUserObjectId,
        accountId: ids.accountId,
        scriptName: ids.scriptName,
        workerId: pinnedWorkerId,
      });
      const roAutoApprovable = (await gkRo.getAutoApprovableActions()).map((k) => k.tag);
      const queueRo = new RecordingApprovalQueue();
      return openWorkerSession(gkRo, queueRo, async (s) => {
        const settings = await s.getSettings();
        const versions = await s.listVersions();
        const content = await s.getScriptContent();
        const mutationErrors: Record<string, string | null> = {};
        for (const [label, fn] of [
          [
            "uploadVersion",
            () =>
              s.uploadVersion({
                mainModule: "index.js",
                modules: [{ filename: "index.js", content: "export default {};" }],
              }),
          ],
          ["setSubdomain", () => s.setSubdomain({ enabled: false })],
          ["deployVersion", () => s.deployVersion({ versions: [{ versionId: V1_UUID, percentage: 100 }] })],
          ["rollbackDeployment", () => s.rollbackDeployment({ versionId: V1_UUID })],
        ] as const) {
          try {
            await fn();
            mutationErrors[label] = null;
          } catch (err) {
            mutationErrors[label] = err instanceof Error ? err.message : String(err);
          }
        }
        return {
          minted: Boolean(minted),
          roAutoApprovable,
          settingsName: settings.scriptName,
          versionsCount: versions.length,
          contentText: content.modules[0]?.content ?? "",
          stagedCount: queueRo.actions.length,
          mutationErrors,
        };
      });
    });

    // Findings 2, 4, 5 on Editor connection:
    // - containers carried in code-only multipart upload
    // - staged getVersion(handle) projects inherited R2 binding summary and runs observer checks before & after apply
    // - rejected upload handle and foreign handle fail locally on getVersion/getScriptContent with 0 upstream requests
    const gkEd = this.#workerGatekeeper("workers-pass2-ed", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
    });
    const gkForeign = this.#workerGatekeeper("workers-pass2-foreign", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: ids.scriptName,
      workerId: pinnedWorkerId,
    });
    const gkPendingCreate = this.#workerGatekeeper("workers-pass2-pending", {
      creation: { scriptName: "pending-worker" },
    });
    const edAutoApprovable = (await gkEd.getAutoApprovableActions()).map((k) => k.tag);
    const pendingAutoApprovable = (await gkPendingCreate.getAutoApprovableActions()).map((k) => k.tag);
    const verifier = exports.TestCloudflareVerifier({ props: { userObjectId: observerUserObjectId } });
    let uploadedContainers: Array<{ class_name: string }> | null = null;
    let upstreamRequestsAfterReject = 0;
    let countRequests = false;
    const edWorker = baseMockWorker(ids.scriptName, {
      subdomain: { enabled: true, previews_enabled: false },
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [{ name: "BUCKET", type: "r2_bucket", bucket_name: "b-1" }],
      },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          bindings: [{ name: "BUCKET", type: "r2_bucket", bucket_name: "b-1" }],
          containers: [{ class_name: "Sandbox" }],
        } as Record<string, unknown>,
      },
      onGetVersion: (ctx, versionId) => {
        if (countRequests) upstreamRequestsAfterReject += 1;
        void ctx;
        if (versionId === V2_UUID) {
          return cfOk({
            id: V2_UUID,
            number: 2,
            main_module: "index.js",
            bindings: [{ name: "BUCKET", type: "r2_bucket", bucket_name: "b-1" }],
            containers: [{ class_name: "Sandbox" }],
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v2';") }],
          });
        }
        return undefined;
      },
      onGetScriptContent: () => {
        if (countRequests) upstreamRequestsAfterReject += 1;
        return undefined;
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        uploadedContainers = Array.isArray(parsed.metadata["containers"])
          ? (parsed.metadata["containers"] as Array<{ class_name: string }>)
          : null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const edRes = await withMockWorkers({ workers: [edWorker] }, async () => {
      const queueEd = new RecordingApprovalQueue();
      return openWorkerSession(gkEd, queueEd, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        const upAction = queueEd.actions.at(-1)!;
        const obsBeforeStart = queueEd.observations.length;
        const detailBefore = await s.getVersion(up.versionId);
        const obsBeforeSubresources = queueEd.observations.slice(obsBeforeStart).flatMap((o) => [...(o.subresources ?? [])]);
        const obsBeforeOk = await verifier.checkSubresourceAccess(obsBeforeSubresources);

        await gkEd.applyAction(upAction.id, gitCache);
        const obsAfterStart = queueEd.observations.length;
        const detailAfter = await s.getVersion(up.versionId);
        const obsAfterSubresources = queueEd.observations.slice(obsAfterStart).flatMap((o) => [...(o.subresources ?? [])]);
        const obsAfterOk = await verifier.checkSubresourceAccess(obsAfterSubresources);

        // Stage and reject a second upload, then verify getVersion/getScriptContent fail locally with 0 upstream calls
        const rejUp = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'rej';" }],
        });
        await gkEd.rejectAction(queueEd.actions.at(-1)!.id);

        // Mint a foreign handle on gkForeign (not bound on gkEd)
        const queueForeign = new RecordingApprovalQueue();
        const foreignHandle = await openWorkerSession(gkForeign, queueForeign, async (sF) => {
          const fUp = await sF.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'foreign';" }],
          });
          await gkForeign.rejectAction(queueForeign.actions.at(-1)!.id);
          return fUp.versionId;
        });

        countRequests = true;
        const localHandleErrors: Record<string, string | null> = {};
        for (const [label, fn] of [
          ["rejectedGetVersion", () => s.getVersion(rejUp.versionId)],
          ["rejectedGetContent", () => s.getScriptContent({ versionId: rejUp.versionId })],
          ["foreignGetVersion", () => s.getVersion(foreignHandle)],
          ["foreignGetContent", () => s.getScriptContent({ versionId: foreignHandle })],
        ] as const) {
          try {
            await fn();
            localHandleErrors[label] = null;
          } catch (err) {
            localHandleErrors[label] = err instanceof Error ? err.message : String(err);
          }
        }
        countRequests = false;

      return {
        edAutoApprovable,
        pendingAutoApprovable,
        uploadedContainers,
        detailBeforeBindings: detailBefore.bindings.map((b) => ({ name: b.name, type: b.type })),
          detailAfterBindings: detailAfter.bindings.map((b) => ({ name: b.name, type: b.type })),
          obsBeforeSubresources,
          obsBeforeOk,
          obsAfterOk,
          localHandleErrors,
          upstreamRequestsAfterReject,
        };
      });
    });

    return { readOnlyRes, edRes };
  }

  /**
   * Pass 4 regression scenario:
   * - Finding 1: explicit `assets` binding preserves `keep_assets: true` on a Worker with live assets.
   * - Finding 3: versionless Worker first staged upload `getScriptContent(handle)` authorizes under the
   *   Worker container so collaborators with Worker access succeed (while unauthorized collaborators fail),
   *   and after apply, provider-fetched `getScriptContent()` retains source-content observer checks.
   * - Finding 4: `CloudflarePlatformConfiguratorUI` exposes `hasWorkerEditorAccess()` independently of
   *   `hasWorkerAdminAccess()` so legacy read-only connections get an Editor-only upgrade path.
   */
  async runPass4RegressionsScenario(
    readOnlyUserObjectId: string,
    editorUserObjectId: string,
    adminUserObjectId: string,
    metaOnlyCollabUserObjectId: string,
    noScriptCollabUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const gitCache = new RpcStub(new TestGitCache());
    const pinnedWorkerId = "11111111-1111-4111-8111-111111111111";
    const v1Uuid = "00000001-0001-4000-8000-000000000001";
    const v2Uuid = "00000002-0002-4000-8000-000000000002";

    // Finding 4: startResourceConfigurator RPC exposes hasWorkerEditorAccess vs hasWorkerAdminAccess
    const checkConfiguratorAccess = async (userObjectId: string) => {
      const user = exports.TestUser({ props: { userObjectId } });
      const frame = await user.startResourceConfigurator(WORKER_SCRIPT_RESOURCE.urlPattern);
      try {
        const ui = frame.ui as unknown as {
          hasWorkerEditorAccess(): Promise<boolean>;
          hasWorkerAdminAccess(): Promise<boolean>;
        };
        return {
          editor: await ui.hasWorkerEditorAccess(),
          admin: await ui.hasWorkerAdminAccess(),
        };
      } finally {
        (frame as unknown as Disposable)[Symbol.dispose]?.();
      }
    };
    const configuratorAccess = {
      readOnly: await checkConfiguratorAccess(readOnlyUserObjectId),
      editor: await checkConfiguratorAccess(editorUserObjectId),
      admin: await checkConfiguratorAccess(adminUserObjectId),
    };

    // Finding 1: explicit `assets` binding must still preserve `keep_assets: true`
    let assetsUploadKeepAssets: boolean | null = null;
    let assetsUploadBindings: Array<{ name: string; type: string; namespace_id?: string }> | null = null;
    const gkAssets = this.#workerGatekeeper("workers-pass4-assets", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-assets`,
      workerId: pinnedWorkerId,
    });
    const assetsWorker = baseMockWorker(`${ids.scriptName}-assets`, {
      workerId: pinnedWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        assets: { directory: "./public" },
        bindings: [
          { name: "ASSETS", type: "assets" },
          { name: "KV", type: "kv_namespace", namespace_id: "ns-old" },
        ],
      },
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          assets: { directory: "./public" },
          bindings: [
            { name: "ASSETS", type: "assets" },
            { name: "KV", type: "kv_namespace", namespace_id: "ns-old" },
          ],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        assetsUploadKeepAssets = typeof parsed.metadata["keep_assets"] === "boolean" ? parsed.metadata["keep_assets"] : null;
        assetsUploadBindings = Array.isArray(parsed.metadata["bindings"])
          ? (parsed.metadata["bindings"] as Array<{ name: string; type: string; namespace_id?: string }>)
          : null;
        return cfOk({ id: v2Uuid, number: 2 });
      },
    });
    await withMockWorkers({ workers: [assetsWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      await openWorkerSession(gkAssets, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          bindings: [
            { name: "ASSETS", type: "assets" },
            { name: "CFG", type: "plain_text", text: "v2" },
          ],
        });
        await gkAssets.applyAction(queue.actions.at(-1)!.id, gitCache);
      });
    });

    // Finding 3: versionless Worker first staged upload `getScriptContent(handle)` + post-apply content auth
    let hasUploadedFirst = false;
    const v0WorkerId = "22222222-2222-4222-8222-222222222222";
    const v0ScriptName = `${ids.scriptName}-v0`;
    const gkV0 = this.#workerGatekeeper("workers-pass4-v0", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: v0ScriptName,
      workerId: v0WorkerId,
    });
    const v0Worker = baseMockWorker(v0ScriptName, {
      workerId: v0WorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: [],
      versionDetails: {},
      onGetVersions: (_ctx, isModern) => {
        const items = hasUploadedFirst
          ? [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }]
          : [];
        return isModern ? cfOk(items) : cfOk({ items });
      },
      onGetVersion: (_ctx, versionId) => {
        if (hasUploadedFirst && (versionId === v1Uuid || versionId === "latest")) {
          return cfOk({
            id: v1Uuid,
            number: 1,
            main_module: "index.js",
            compatibility_date: "2026-01-15",
            bindings: [],
            modules: [
              {
                name: "index.js",
                content_type: "application/javascript+module",
                content_base64: btoa("export default 'first-v0';"),
              },
            ],
          });
        }
        return cfNotFound();
      },
      onGetScriptContent: () =>
        hasUploadedFirst
          ? new Response("export default 'first-v0';", {
              status: 200,
              headers: { "Content-Type": "application/javascript+module" },
            })
          : cfNotFound(),
      onPostVersions: async () => {
        hasUploadedFirst = true;
        return cfOk({ id: v1Uuid, number: 1 });
      },
    });

    const collabReadOnlyVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: readOnlyUserObjectId } });
    const collabMetaOnlyVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: metaOnlyCollabUserObjectId } });
    const collabNoScriptVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: noScriptCollabUserObjectId } });

    const v0Res = await withMockWorkers({ workers: [v0Worker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkV0, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'first-v0';" }],
        });
        const upActionId = queue.actions.at(-1)!.id;
        const obsBeforeStart = queue.observations.length;
        const stagedContent = await s.getScriptContent({ versionId: up.versionId });
        const stagedSubresources = queue.observations.slice(obsBeforeStart).flatMap((o) => [...(o.subresources ?? [])]);
        const stagedAccess = {
          readOnly: await collabReadOnlyVerifier.checkSubresourceAccess(stagedSubresources),
          metaOnly: await collabMetaOnlyVerifier.checkSubresourceAccess(stagedSubresources),
          noScript: await collabNoScriptVerifier.checkSubresourceAccess(stagedSubresources),
        };

        await gkV0.applyAction(upActionId, gitCache);

        const obsAfterStart = queue.observations.length;
        const liveContent = await s.getScriptContent();
        const liveSubresources = queue.observations.slice(obsAfterStart).flatMap((o) => [...(o.subresources ?? [])]);
        const liveAccess = {
          readOnly: await collabReadOnlyVerifier.checkSubresourceAccess(liveSubresources),
          metaOnly: await collabMetaOnlyVerifier.checkSubresourceAccess(liveSubresources),
          noScript: await collabNoScriptVerifier.checkSubresourceAccess(liveSubresources),
        };

        return {
          stagedText: stagedContent.modules[0]?.content ?? null,
          stagedSubresources,
          stagedAccess,
          liveText: liveContent.modules[0]?.content ?? null,
          liveSubresources,
          liveAccess,
        };
      });
    });

    return {
      configuratorAccess,
      assetsUploadKeepAssets,
      assetsUploadBindings,
      v0Res,
    };
  }

  /**
   * Pass 5 regression scenario:
   * - Finding 1: code-only upload on a Worker with unmodeled `package_dependencies` on its pinned version
   *   requires manual approval and explicitly warns the approver about omitted live settings without leaking raw values.
   * - Finding 2: undeployed modern version holding a secret absent from `/secrets` uses the same secret-name union
   *   at staging and apply, so unchanged approved binding edits apply cleanly while real secret drift still fails.
   */
  async runPass5RegressionsScenario(
    adminUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache());
    const pinnedWorkerId = "33333333-3333-4333-8333-333333333333";
    const v1Uuid = "00000001-0001-4000-8000-000000000001";
    const v2Uuid = "00000002-0002-4000-8000-000000000002";

    // Finding 1: unmodeled `package_dependencies` on pinned modern version warns approver without leaking raw payload
    const gkPkg = this.#workerGatekeeper("workers-pass5-pkg", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-pkg`,
      workerId: pinnedWorkerId,
    });
    const pkgWorker = baseMockWorker(`${ids.scriptName}-pkg`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [],
          package_dependencies: [{ name: "SECRET_INTERNAL_PKG", version: "9.9.9-private" }],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
    });
    const pkgCardJson = await withMockWorkers({ workers: [pkgWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkPkg, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        const staged = queue.actions.at(-1)!;
        return {
          autoApprovable: staged.description.autoApprovable,
          descriptionJson: JSON.stringify(staged.description),
        };
      });
    });

    // Finding 2: undeployed modern version has an extra secret not returned by `/secrets`
    const gkSecrets = this.#workerGatekeeper("workers-pass5-secrets", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-secrets`,
      workerId: pinnedWorkerId,
    });
    let extraVersionSecret: string | null = "UNDEPLOYED_VERSION_SECRET";
    const secretsWorker = baseMockWorker(`${ids.scriptName}-secrets`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [{ name: "DEPLOYED_SECRET", type: "secret_text" }] },
      secrets: [{ name: "DEPLOYED_SECRET", type: "secret_text" }],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onGetVersion: (_ctx, versionId) => {
        if (versionId !== v1Uuid && versionId !== "latest") return cfNotFound();
        const bindings = [
          { name: "DEPLOYED_SECRET", type: "secret_text" },
          ...(extraVersionSecret ? [{ name: extraVersionSecret, type: "secret_text" }] : []),
        ];
        return cfOk({
          id: v1Uuid,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings,
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        });
      },
      onPostVersions: () => cfOk({ id: v2Uuid, number: 2 }),
    });
    const secretsRes = await withMockWorkers({ workers: [secretsWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkSecrets, queue, async (s) => {
        // 1) Unchanged live state -> approved binding edit applies cleanly
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: true,
          bindings: [{ name: "NEW_VAR", type: "plain_text", text: "v1" }],
        });
        await gkSecrets.applyAction(queue.actions.at(-1)!.id, gitCache);

        // 2) Undeployed version secret genuinely changes between staging and apply -> fails closed
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v3';" }],
          keepBindings: true,
          bindings: [{ name: "NEW_VAR", type: "plain_text", text: "v2" }],
        });
        extraVersionSecret = "DRIFTED_VERSION_SECRET";
        let driftError: string | null = null;
        try {
          await gkSecrets.applyAction(queue.actions.at(-1)!.id, gitCache);
        } catch (err) {
          driftError = err instanceof Error ? err.message : String(err);
        }
        return { appliedWithoutDrift: true, driftError };
      });
    });

    return { pkgCardJson, secretsRes };
  }

  /**
   * Pass 6 regression scenario:
   * - Finding 1: code-only upload preserves disjoint `/settings` + pinned-version `limits` subkeys without
   *   dropping `subrequests`, and withholds auto-approval when `/settings` and pinned version disagree on a subkey.
   * - Finding 3: default `getScriptContent()` (without `versionId`) resolves to the queued staged upload first
   *   and enforces the observer access check, matching `getScriptContent({ versionId })`.
   * - Finding 4: `deployVersion` approval card explains 0% split version-override exposure.
   */
  async runPass6RegressionsScenario(
    adminUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache());
    const pinnedWorkerId = "44444444-4444-4444-8444-444444444444";
    const v1Uuid = "00000001-0001-4000-8000-000000000001";
    const v2Uuid = "00000002-0002-4000-8000-000000000002";

    // Pass 51 + Pass 98 Finding 1: when /settings is verified against the 100%-deployed pinned version,
    // omitted runtime fields (placement, cache_options, limits.subrequests) are preserved while
    // non-auto-carry fields like containers are never resurrected.
    let uploadedDisjointMeta: Record<string, unknown> | null = null;
    const gkDisjoint = this.#workerGatekeeper("workers-pass6-disjoint", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p6-disjoint`,
      workerId: pinnedWorkerId,
    });
    const disjointWorker = baseMockWorker(`${ids.scriptName}-p6-disjoint`, {
      workerId: pinnedWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [],
        limits: { cpu_ms: 50, subrequests: 100 },
        placement: { mode: "smart" },
        cache_options: { enabled: true },
        containers: [{ class_name: "LegacyContainer" }],
      },
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [], limits: { cpu_ms: 50 },
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async (ctx) => {
        uploadedDisjointMeta = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: v2Uuid, number: 2 });
      },
    });
    const disjointRes = await withMockWorkers({ workers: [disjointWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkDisjoint, queue, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        const staged = queue.actions.at(-1)!;
        await gkDisjoint.applyAction(staged.id, gitCache);
        return {
          autoApprovable: staged.description.autoApprovable,
          uploadedLimits: (uploadedDisjointMeta?.["limits"] ?? null) as Record<string, number> | null,
          uploadedPlacement: (uploadedDisjointMeta?.["placement"] ?? null) as Record<string, string> | null,
          uploadedCacheOptions: (uploadedDisjointMeta?.["cache_options"] ?? null) as Record<string, boolean> | null,
          resurrectedStaleFields: ["containers"].filter((k) => uploadedDisjointMeta?.[k] !== undefined),
        };
      });
    });

    // Pass 98 Finding 1: when latest version (v2Uuid) is undeployed while /settings reflects v1Uuid,
    // code-only upload fails closed instead of silently dropping or resurrecting omitted runtime fields,
    // and explicit caller overrides succeed without resurrecting stale fields.
    let uploadedGapOverrideMeta: Record<string, unknown> | null = null;
    const gkGap = this.#workerGatekeeper("workers-pass98-gap", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p98-gap`,
      workerId: pinnedWorkerId,
    });
    const gapWorker = baseMockWorker(`${ids.scriptName}-p98-gap`, {
      workerId: pinnedWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [],
        limits: { cpu_ms: 50, subrequests: 100 },
        placement: { mode: "smart" },
        cache_options: { enabled: true },
        containers: [{ class_name: "LegacyContainer" }],
      },
      versions: [
        { id: v2Uuid, number: 2, created_on: "2026-01-15T00:05:00Z" },
        { id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      deployments: [{ id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1Uuid, percentage: 100 }] }],
      versionDetails: {
        [v2Uuid]: {
          id: v2Uuid, number: 2, compatibility_date: "2026-01-15", bindings: [], limits: { cpu_ms: 50 },
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v2-undeployed';") }],
        },
      },
      onPostVersions: async (ctx) => {
        uploadedGapOverrideMeta = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: "00000003-0003-4000-8000-000000000003", number: 3 });
      },
    });
    const undeployedGapRes = await withMockWorkers({ workers: [gapWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkGap, queue, async (s) => {
        let codeOnlyErr: string | null = null;
        try {
          await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v3';" }] });
        } catch (err) {
          codeOnlyErr = err instanceof Error ? err.message : String(err);
        }
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v3-explicit';" }],
          settings: { placement: null, cache_options: null, limits: { cpu_ms: 50, subrequests: null } },
        });
        const staged = queue.actions.at(-1)!;
        await gkGap.applyAction(staged.id, gitCache);
        return {
          codeOnlyErr,
          explicitLimits: (uploadedGapOverrideMeta?.["limits"] ?? null) as Record<string, number> | null,
          resurrectedFields: ["placement", "cache_options", "containers"].filter((k) => uploadedGapOverrideMeta?.[k] !== undefined),
        };
      });
    });

    // Latest version's updated limits override stale /settings limits without false conflict or restoration.
    let uploadedConflictLimits: Record<string, number> | null = null;
    const gkConflict = this.#workerGatekeeper("workers-pass6-conflict", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p6-conflict`,
      workerId: pinnedWorkerId,
    });
    const conflictWorker = baseMockWorker(`${ids.scriptName}-p6-conflict`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [], limits: { cpu_ms: 50 } },
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [], limits: { cpu_ms: 25 },
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async (ctx) => {
        const meta = (await readMockVersionUpload(ctx)).metadata;
        uploadedConflictLimits = (meta["limits"] ?? null) as Record<string, number> | null;
        return cfOk({ id: v2Uuid, number: 2 });
      },
    });
    const conflictRes = await withMockWorkers({ workers: [conflictWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkConflict, queue, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        const staged = queue.actions.at(-1)!;
        await gkConflict.applyAction(staged.id, gitCache);
        return { autoApprovable: staged.description.autoApprovable, uploadedLimits: uploadedConflictLimits };
      });
    });

    // Finding 3 & Finding 4: queued config-change upload is read by default getScriptContent() with observer checks,
    // and 0% deployVersion split card explains version-override exposure.
    const gkStaged = this.#workerGatekeeper("workers-pass6-staged", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p6-staged`,
      workerId: pinnedWorkerId,
    });
    const stagedWorker = baseMockWorker(`${ids.scriptName}-p6-staged`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'provider-v1';") }],
        },
      },
    });
    const stagedRes = await withMockWorkers({ workers: [stagedWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const first = await openWorkerSession(gkStaged, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'staged-v2';" }],
          compatibilityDate: "2026-02-01",
        });
        const obsAfterUpload = queue.observations.length;
        const defaultRead = await s.getScriptContent();
        const explicitRead = await s.getScriptContent({ versionId: up.versionId });
        const obsSubresources = queue.observations.slice(obsAfterUpload).map((o) => o.subresources ?? []);

        // Finding 4: 0% split deploy card
        await s.deployVersion({ versions: [{ versionId: v1Uuid, percentage: 100 }, { versionId: up.versionId, percentage: 0 }] });
        const deployCardJson = JSON.stringify(queue.actions.at(-1)!.description);

        return {
          pendingVersionId: up.versionId,
          defaultVersionId: defaultRead.versionId,
          defaultText: defaultRead.modules[0]?.content ?? null,
          explicitVersionId: explicitRead.versionId,
          explicitText: explicitRead.modules[0]?.content ?? null,
          obsCount: obsSubresources.length,
          defaultMatchesExplicitSubresources: JSON.stringify(obsSubresources[0]) === JSON.stringify(obsSubresources[1]) && (obsSubresources[0]?.length ?? 0) > 0,
          deployCardJson,
        };
      });
      // Verify default getScriptContent() enforces observation authorization (rejects when queue denies)
      const denyQueue = new RecordingApprovalQueue("Observer access denied");
      const deniedError = await openWorkerSession(gkStaged, denyQueue, async (s) => {
        try {
          await s.getScriptContent();
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });
      return { ...first, deniedError };
    });

    return { disjointRes, undeployedGapRes, conflictRes, stagedRes };
  }

  /**
   * Pass 8 regression scenario:
   * - Finding 1: when pinned modern version bindings are unavailable, `/secrets: []` is not treated as a complete
   *   secret inventory; binding edits require Workers Admin, withhold auto-approval, and drift-check fails closed
   *   if modern version details become unavailable at apply time.
   * - Finding 2: when `/settings` has `compatibility_flags: ["nodejs_compat"]` and the pinned latest version
   *   omits `compatibility_flags`, code-only upload normalizes the pinned omission to `[]`, remains auto-approvable,
   *   and does NOT restore `nodejs_compat`; explicit caller override to `["nodejs_compat"]` detects the change and
   *   withholds auto-approval.
   */
  async runPass8RegressionsScenario(
    editorUserObjectId: string,
    adminUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache());
    const pinnedWorkerId = "44444444-4444-4444-8444-444444444444";
    const v1Uuid = "00000001-0001-4000-8000-000000000001";
    const v2Uuid = "00000002-0002-4000-8000-000000000002";

    // Finding 1a: Editor binding edit when GET /versions/{id} is unavailable -> fails closed requiring Workers Admin
    const gkEditorUnverified = this.#workerGatekeeper("workers-pass8-f1-editor", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p8-f1-unverified`,
      workerId: pinnedWorkerId,
    });
    const unverifiedWorker = baseMockWorker(`${ids.scriptName}-p8-f1-unverified`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [], exports: {} },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        latest: { id: v1Uuid, number: 1 },
        [v1Uuid]: () => cfNotFound(),
      },
    });
    const editorDeniedErr = await withMockWorkers({ workers: [unverifiedWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkEditorUnverified, queue, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            keepBindings: false,
            bindings: [{ name: "API_KEY", type: "plain_text", text: "replaced" }],
          });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });
    });

    // Finding 1b: Admin binding edit on same unverified worker -> stages with manual approval + admin scope
    const gkAdminUnverified = this.#workerGatekeeper("workers-pass8-f1-admin", {
      userObjectId: adminUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p8-f1-unverified`,
      workerId: pinnedWorkerId,
    });
    const adminUnverifiedRes = await withMockWorkers({ workers: [unverifiedWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkAdminUnverified, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: false,
          bindings: [{ name: "API_KEY", type: "plain_text", text: "replaced" }],
        });
        const staged = queue.actions.at(-1)!;
        return {
          autoApprovable: staged.description.autoApprovable,
          descriptionJson: JSON.stringify(staged.description),
        };
      });
    });

    // Finding 1c: Editor stages when GET /versions/{id} is verified empty, then version details become unavailable at apply -> fails closed
    let modernVersionUnavailable = false;
    const gkEditorDrift = this.#workerGatekeeper("workers-pass8-f1-drift", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p8-f1-drift`,
      workerId: pinnedWorkerId,
    });
    const driftWorker = baseMockWorker(`${ids.scriptName}-p8-f1-drift`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        latest: { id: v1Uuid, number: 1 },
        [v1Uuid]: (_ctx, _vid, isModern) => {
          if (!isModern) return cfNotFound();
          if (modernVersionUnavailable) return cfNotFound();
          return cfOk({
            id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [],
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
          });
        },
      },
    });
    const applyDriftErr = await withMockWorkers({ workers: [driftWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkEditorDrift, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: true,
          bindings: [{ name: "NEW_VAR", type: "plain_text", text: "v2" }],
        });
        modernVersionUnavailable = true;
        try {
          await gkEditorDrift.applyAction(queue.actions.at(-1)!.id, gitCache);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });
    });

    // Finding 2: /settings has compatibility_flags: ["nodejs_compat"], pinned version omits compatibility_flags
    const uploadedFlagsCalls: Array<string[] | undefined> = [];
    const gkFlags = this.#workerGatekeeper("workers-pass8-f2-flags", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p8-f2-flags`,
      workerId: pinnedWorkerId,
    });
    const flagsWorker = baseMockWorker(`${ids.scriptName}-p8-f2-flags`, {
      workerId: pinnedWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        compatibility_flags: ["nodejs_compat"],
        bindings: [],
      },
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [],
          // compatibility_flags intentionally omitted per OpenAPI spec ("missing field means zero flags")
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async (ctx) => {
        const meta = (await readMockVersionUpload(ctx)).metadata;
        uploadedFlagsCalls.push(meta["compatibility_flags"] as string[] | undefined);
        return cfOk({ id: v2Uuid, number: 2 });
      },
    });
    const flagsRes = await withMockWorkers({ workers: [flagsWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkFlags, queue, async (s) => {
        // 2a: code-only upload must stay auto-approvable and NOT restore nodejs_compat
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        const codeOnlyStaged = queue.actions.at(-1)!;
        await gkFlags.applyAction(codeOnlyStaged.id, gitCache);

        // 2b: explicit override restoring nodejs_compat detects change and withholds auto-approval
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v3';" }],
          compatibilityFlags: ["nodejs_compat"],
        });
        const explicitStaged = queue.actions.at(-1)!;
        await gkFlags.applyAction(explicitStaged.id, gitCache);

        return {
          codeOnlyAutoApprovable: codeOnlyStaged.description.autoApprovable,
          codeOnlyUploadedFlags: uploadedFlagsCalls[0] ?? null,
          explicitAutoApprovable: explicitStaged.description.autoApprovable,
          explicitUploadedFlags: uploadedFlagsCalls[1] ?? null,
        };
      });
    });

    return { editorDeniedErr, adminUnverifiedRes, applyDriftErr, flagsRes };
  }

  /**
   * Pass 9 regression scenario:
   * - Finding 1: 200 { result: {} } on GET /versions/{id} (missing/mismatched id) must not count as known runtime state.
   * - Finding 2: applyCreation retries a 401 after refreshing OAuth credentials and re-checking Workers Admin scope.
   */
  async runPass9RegressionsScenario(
    editorUserObjectId: string,
    adminUserObjectId: string,
    narrowedAdminUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const vendor = exports.TestVendor;
    const adminVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: adminUserObjectId } });
    const narrowedVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: narrowedAdminUserObjectId } });
    const accountUrl = workerAccountUrl(ids.accountId);
    const pinnedWorkerId = "44444444-4444-4444-8444-444444444444";
    const v1Uuid = "00000001-0001-4000-8000-000000000001";

    // Finding 1: GET /versions/{id} returns 200 { result: {} } (missing id) -> runtime state is unverified
    const gkEmpty = this.#workerGatekeeper("workers-pass9-f1-empty", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p9-f1-empty`,
      workerId: pinnedWorkerId,
    });
    const emptyVersionWorker = baseMockWorker(`${ids.scriptName}-p9-f1-empty`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [], exports: {} },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        latest: { id: v1Uuid, number: 1 },
        [v1Uuid]: (_ctx, _vid, isModern) => (isModern ? cfOk({}) : cfNotFound()),
      },
    });
    const emptyVersionRes = await withMockWorkers({ workers: [emptyVersionWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkEmpty, queue, async (s) => {
        let bindingEditErr: string | null = null;
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            keepBindings: false,
            bindings: [{ name: "API_KEY", type: "plain_text", text: "replaced" }],
          });
        } catch (err) {
          bindingEditErr = err instanceof Error ? err.message : String(err);
        }
        let codeOnlyAutoApprovable = true;
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
          });
          codeOnlyAutoApprovable = queue.actions.at(-1)!.description.autoApprovable;
        } catch (err) {
          if (err instanceof Error && /binding inventory could not be verified/.test(err.message) && queue.actions.length === 0) {
            codeOnlyAutoApprovable = false;
          } else {
            throw err;
          }
        }
        return { codeOnlyAutoApprovable, bindingEditErr };
      });
    });

    // Finding 2a: applyCreation refreshes on HTTP 401 and retries with the fresh bearer token
    const retryScript = `${ids.scriptName}-p9-f2-retry`;
    const retryCreated = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, retryScript);
    const retryFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      "pending-worker-p9-f2-retry",
      () => ({
        class: retryCreated.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (retryCreated as unknown as Disposable)[Symbol.dispose]?.();
    const retryAuthHeaders: string[] = [];
    let retryRefreshCalls = 0;
    const retryAppliedUrl = await withMockFetch(
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          retryRefreshCalls += 1;
          return Response.json({
            access_token: "refreshed-admin-token",
            refresh_token: "refreshed-admin-rt",
            expires_in: 3600,
            scope: "offline_access workers-scripts.metadata_read workers-scripts.edit workers-scripts.admin",
          });
        }
        const auth =
          (input instanceof Request
            ? input.headers.get("authorization")
            : new Headers(init?.headers).get("authorization")) ?? "";
        if (url.includes(`/accounts/${ids.accountId}/workers/workers`)) {
          retryAuthHeaders.push(auth);
          if (retryAuthHeaders.length === 1) return cfAuthError();
          return cfOk({ id: "created-after-401-id", name: retryScript });
        }
        return cfNotFound();
      },
      async () => {
        const applied = await retryFacet.applyCreation(
          adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          accountUrl,
        );
        const resourceUrl = applied.resourceUrl;
        (applied as unknown as Disposable)[Symbol.dispose]?.();
        return resourceUrl;
      },
    );

    // Finding 2b: applyCreation fails closed without retrying POST if refresh drops Workers Admin scope
    const narrowedScript = `${ids.scriptName}-p9-f2-narrowed`;
    const narrowedCreated = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, narrowedScript);
    const narrowedFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      "pending-worker-p9-f2-narrowed",
      () => ({
        class: narrowedCreated.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (narrowedCreated as unknown as Disposable)[Symbol.dispose]?.();
    let narrowedPostCalls = 0;
    let narrowedRefreshCalls = 0;
    const narrowedErr = await withMockFetch(
      async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          narrowedRefreshCalls += 1;
          return Response.json({
            access_token: "narrowed-editor-token",
            refresh_token: "narrowed-editor-rt",
            expires_in: 3600,
            scope: "offline_access workers-scripts.metadata_read workers-scripts.edit",
          });
        }
        if (url.includes(`/accounts/${ids.accountId}/workers/workers`)) {
          narrowedPostCalls += 1;
          return cfAuthError();
        }
        return cfNotFound();
      },
      async () => {
        try {
          await narrowedFacet.applyCreation(
            narrowedVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
            accountUrl,
          );
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      },
    );

    return {
      emptyVersionRes,
      retryRefreshCalls,
      retryAuthHeaders,
      retryAppliedUrl,
      narrowedRefreshCalls,
      narrowedPostCalls,
      narrowedErr,
    };
  }

  /**
   * Pass 10 regressions through the production TestHooks Durable Object:
   * - Finding 1: pinned version binding entry wins over stale /settings entry on name collision so
   *   code-only upload preserves the pinned version's binding type (e.g. r2_bucket) in keep_bindings.
   * - Finding 2: rollbackDeployment to an already-applied DO migration version succeeds (e.g. canary
   *   rollback to stable V1), while an unapplied DO migration version is still rejected.
   */
  async runPass10RegressionsScenario(
    editorUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache());
    const pinnedWorkerId = "55555555-5555-4555-8555-555555555555";
    const v1Uuid = "00000001-0001-4000-8000-000000000010";
    const v2Uuid = "00000002-0002-4000-8000-000000000020";
    const v3Uuid = "00000003-0003-4000-8000-000000000030";

    // Finding 1: stale /settings reports DATA as plain_text, pinned version reports DATA as r2_bucket
    const gkBindings = this.#workerGatekeeper("workers-pass10-f1-bindings", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p10-f1`,
      workerId: pinnedWorkerId,
    });
    let uploadedMetadata: Record<string, unknown> | null = null;
    const collisionWorker = baseMockWorker(`${ids.scriptName}-p10-f1`, {
      workerId: pinnedWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [
          { name: "DATA", type: "plain_text", text: "stale-value" },
          { name: "LEGACY_FLAG", type: "plain_text", text: "keep-me" },
        ],
      },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid,
          number: 1,
          compatibility_date: "2026-01-15",
          bindings: [{ name: "DATA", type: "r2_bucket", bucket_name: "prod-data" }],
        },
      },
      onPostVersions: async (ctx) => {
        uploadedMetadata = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: v2Uuid, number: 2 });
      },
    });
    const bindingCollisionRes = await withMockWorkers({ workers: [collisionWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkBindings, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        const action = queue.actions.at(-1)!;
        await gkBindings.applyAction(action.id, gitCache);
        return {
          versionId: up.versionId,
          autoApprovable: action.description.autoApprovable,
          keepBindings: (uploadedMetadata?.["keep_bindings"] as string[] | undefined) ?? null,
        };
      });
    });

    // Finding 2: canary active [V1 (80%, applied DO migration v1), V2 (20%)] -> rollback to V1 succeeds,
    // while rollback to unapplied V3 (pending DO migration v2) is rejected.
    const gkRollback = this.#workerGatekeeper("workers-pass10-f2-rollback", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p10-f2`,
      workerId: pinnedWorkerId,
    });
    const postedDeployments: Array<{
      strategy: string;
      versions: Array<{ version_id: string; percentage: number }>;
      annotations?: Record<string, string>;
    }> = [];
    const canaryWorker = baseMockWorker(`${ids.scriptName}-p10-f2`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      secrets: [],
      deployments: [
        {
          id: "dep-canary",
          versions: [
            { version_id: v1Uuid, percentage: 80 },
            { version_id: v2Uuid, percentage: 20 },
          ],
        },
      ],
      versions: [
        { id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" },
        { id: v2Uuid, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: v3Uuid, number: 3, created_on: "2026-01-17T00:00:00Z" },
      ],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid,
          number: 1,
          migration_tag: "v1",
          migrations: { new_classes: ["CounterDO"], new_tag: "v1" },
        },
        [v2Uuid]: { id: v2Uuid, number: 2, migration_tag: "v1" },
        [v3Uuid]: {
          id: v3Uuid,
          number: 3,
          migrations: { new_classes: ["PendingDO"], old_tag: "v1", new_tag: "v2" },
        },
      },
      onPostDeployments: async (ctx) => {
        postedDeployments.push(
          (await ctx.json()) as {
            strategy: string;
            versions: Array<{ version_id: string; percentage: number }>;
            annotations?: Record<string, string>;
          },
        );
        return cfOk({ id: "66666666-6666-4666-8666-666666666666" });
      },
    });
    const rollbackRes = await withMockWorkers({ workers: [canaryWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkRollback, queue, async (s) => {
        await s.rollbackDeployment({ versionId: v1Uuid, message: "revert canary" });
        const okAction = queue.actions.at(-1)!;
        await gkRollback.applyAction(okAction.id, gitCache);

        let unappliedErr: string | null = null;
        try {
          await s.rollbackDeployment({ versionId: v3Uuid, message: "bad target" });
        } catch (err) {
          unappliedErr = err instanceof Error ? err.message : String(err);
        }
        return {
          postedDeployments,
          unappliedErr,
        };
      });
    });

    return {
      bindingCollisionRes,
      rollbackRes,
    };
  }

  /**
   * Pass 11 regressions through the production TestHooks Durable Object:
   * - Finding 1: conflicting pinned Worker subdomain flags vs legacy /subdomain must not auto-approve
   *   or apply an already-staged auto-approved uploadVersion.
   * - Finding 2: pending getVersion(handle) simulation uses pinned version bindings inventory,
   *   omitting bindings that exist only in stale /settings (e.g. LEGACY_FLAG).
   */
  async runPass11RegressionsScenario(
    editorUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache());
    const pinnedWorkerId = "55555555-5555-4555-8555-555555555556";
    const v1Uuid = "00000001-0001-4000-8000-000000000111";
    const v2Uuid = "00000002-0002-4000-8000-000000000112";

    // Finding 1a: staging conflict — pinned Worker reports { previews_enabled: true } (omits enabled),
    // legacy /subdomain reports { enabled: true, previews_enabled: false }. Must require manual approval.
    const gkConflict = this.#workerGatekeeper("workers-pass11-f1-stage", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p11-f1a`,
      workerId: pinnedWorkerId,
    });
    const conflictWorker = baseMockWorker(`${ids.scriptName}-p11-f1a`, {
      workerId: pinnedWorkerId,
      workerExtra: { subdomain: { previews_enabled: true } },
      subdomain: { enabled: true, previews_enabled: false },
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: { id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [] },
      },
    });
    const conflictStageAutoApprovable = await withMockWorkers({ workers: [conflictWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkConflict, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        return queue.actions.at(-1)!.description.autoApprovable;
      });
    });

    // Finding 1b: apply-time conflict — staged while previews_enabled=false, then before apply modern
    // Worker switches to { previews_enabled: true } while legacy /subdomain still says false.
    const gkApplyConflict = this.#workerGatekeeper("workers-pass11-f1-apply", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p11-f1b`,
      workerId: pinnedWorkerId,
    });
    const driftWorker = baseMockWorker(`${ids.scriptName}-p11-f1b`, {
      workerId: pinnedWorkerId,
      subdomain: { enabled: false, previews_enabled: false },
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: { id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [] },
      },
    });
    const applyConflictRes = await withMockWorkers({ workers: [driftWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkApplyConflict, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        const stagedAction = queue.actions.at(-1)!;
        // Now introduce conflicting modern vs legacy subdomain before applyAction runs
        driftWorker.workerExtra = { subdomain: { previews_enabled: true } };
        driftWorker.subdomain = { enabled: true, previews_enabled: false };
        let applyErr: string | null = null;
        try {
          await gkApplyConflict.applyAction(stagedAction.id, gitCache);
        } catch (err) {
          applyErr = err instanceof Error ? err.message : String(err);
        }
        return {
          stagedAutoApprovable: stagedAction.description.autoApprovable,
          applyErr,
        };
      });
    });

    // Finding 2: pending getVersion(handle) uses pinned version bindings inventory, not stale /settings union
    const gkPending = this.#workerGatekeeper("workers-pass11-f2", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p11-f2`,
      workerId: pinnedWorkerId,
    });
    const staleSettingsWorker = baseMockWorker(`${ids.scriptName}-p11-f2`, {
      workerId: pinnedWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [
          { name: "DATA", type: "plain_text", text: "stale-value" },
          { name: "LEGACY_FLAG", type: "plain_text", text: "only-in-settings" },
        ],
      },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid,
          number: 1,
          compatibility_date: "2026-01-15",
          bindings: [{ name: "DATA", type: "r2_bucket", bucket_name: "prod-data" }],
        },
      },
      onPostVersions: async () => cfOk({ id: v2Uuid, number: 2 }),
    });
    const pendingBindings = await withMockWorkers({ workers: [staleSettingsWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkPending, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        const pendingDetail = await s.getVersion(up.versionId);
        return pendingDetail.bindings;
      });
    });

    // Complete modern subdomain { enabled: false, previews_enabled: false } still checks legacy /subdomain
    const gkCompleteStage = this.#workerGatekeeper("workers-pass11-f1c-stage", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p11-f1c`,
      workerId: pinnedWorkerId,
    });
    const completeStageWorker = baseMockWorker(`${ids.scriptName}-p11-f1c`, {
      workerId: pinnedWorkerId,
      workerExtra: { subdomain: { enabled: false, previews_enabled: false } },
      subdomain: { enabled: false, previews_enabled: true },
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [v1Uuid]: { id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [] } },
    });
    const completeConflictStageAutoApprovable = await withMockWorkers({ workers: [completeStageWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkCompleteStage, queue, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        return queue.actions.at(-1)!.description.autoApprovable;
      });
    });
    const gkCompleteApply = this.#workerGatekeeper("workers-pass11-f1d-apply", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p11-f1d`,
      workerId: pinnedWorkerId,
    });
    const completeDriftWorker = baseMockWorker(`${ids.scriptName}-p11-f1d`, {
      workerId: pinnedWorkerId,
      workerExtra: { subdomain: { enabled: false, previews_enabled: false } },
      subdomain: { enabled: false, previews_enabled: false },
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [v1Uuid]: { id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [] } },
    });
    const completeApplyConflictRes = await withMockWorkers({ workers: [completeDriftWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkCompleteApply, queue, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        const stagedAction = queue.actions.at(-1)!;
        completeDriftWorker.subdomain = { enabled: false, previews_enabled: true };
        let applyErr: string | null = null;
        try { await gkCompleteApply.applyAction(stagedAction.id, gitCache); } catch (err) { applyErr = err instanceof Error ? err.message : String(err); }
        return { stagedAutoApprovable: stagedAction.description.autoApprovable, applyErr };
      });
    });

    return {
      conflictStageAutoApprovable,
      applyConflictRes,
      completeConflictStageAutoApprovable,
      completeApplyConflictRes,
      pendingBindings,
    };
  }

  /**
   * Pass 12 regressions:
   * - Finding 1: deployVersion staging and apply fail closed when GET /deployments returns a
   *   non-empty list whose active deployment lacks a valid string `id`.
   * - Finding 3: uploadVersion rejects before queuing approval or capturing files when
   *   serialized metadata + modules exceed MAX_UPLOAD_TOTAL_BYTES (including via inherited settings).
   */
  async runPass12RegressionsScenario(
    editorUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "55555555-5555-4555-8555-555555555512";
    const v1Uuid = "00000001-0001-4000-8000-000000000012";
    const gitCache = new RpcStub(new TestGitCache());

    // Finding 1a: staging fails closed on non-empty deployments without id
    const gkStageMissing = this.#workerGatekeeper("workers-pass12-f1-stage", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p12-f1a`,
      workerId: pinnedWorkerId,
    });
    const missingIdWorker = baseMockWorker(`${ids.scriptName}-p12-f1a`, {
      workerId: pinnedWorkerId,
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [v1Uuid]: { id: v1Uuid, number: 1 } },
      onGetDeployments: () => cfOk({ deployments: [{ versions: [{ version_id: v1Uuid, percentage: 100 }] }] }),
    });
    const stageMissingIdErr = await withMockWorkers({ workers: [missingIdWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkStageMissing, queue, async (s) => {
        try {
          await s.deployVersion({ versions: [{ versionId: v1Uuid, percentage: 100 }] });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });
    });

    // Finding 1b: apply fails closed when deployments list transitions from empty [] to non-empty without id
    const gkApplyMissing = this.#workerGatekeeper("workers-pass12-f1-apply", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p12-f1b`,
      workerId: pinnedWorkerId,
    });
    let applyPhaseMissingId = false;
    let postDeploymentsCalled = false;
    const driftMissingIdWorker = baseMockWorker(`${ids.scriptName}-p12-f1b`, {
      workerId: pinnedWorkerId,
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [v1Uuid]: { id: v1Uuid, number: 1 } },
      onGetDeployments: () =>
        applyPhaseMissingId
          ? cfOk({ deployments: [{ versions: [{ version_id: v1Uuid, percentage: 100 }] }] })
          : cfOk({ deployments: [] }),
      onPostDeployments: async () => {
        postDeploymentsCalled = true;
        return cfOk({ id: "44444444-4444-4444-8444-444444444412" });
      },
    });
    const applyMissingIdRes = await withMockWorkers({ workers: [driftMissingIdWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkApplyMissing, queue, async (s) => {
        await s.deployVersion({ versions: [{ versionId: v1Uuid, percentage: 100 }] });
        const stagedAction = queue.actions.at(-1)!;
        applyPhaseMissingId = true;
        let applyErr: string | null = null;
        try {
          await gkApplyMissing.applyAction(stagedAction.id, gitCache);
        } catch (err) {
          applyErr = err instanceof Error ? err.message : String(err);
        }
        return { applyErr, postDeploymentsCalled };
      });
    });

    // Finding 3: inherited outgoingSettings pushes metadata + modules over 10 MiB; must fail before queuing or storing files
    const gkOversize = this.#workerGatekeeper("workers-pass12-f3", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p12-f3`,
      workerId: pinnedWorkerId,
    });
    const oversizeWorker = baseMockWorker(`${ids.scriptName}-p12-f3`, {
      workerId: pinnedWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        compatibility_flags: ["nodejs_compat", "streams_enable_constructors"],
        limits: { cpu_ms: 50 },
      },
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid,
          number: 1,
          compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat", "streams_enable_constructors"],
          limits: { cpu_ms: 50 },
          bindings: [],
        },
      },
    });
    const oversizeRes = await withMockWorkers({ workers: [oversizeWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkOversize, queue, async (s) => {
        // Minimal input metadata is ~86 bytes (`{"main_module":"a.js","keep_bindings":["secret_text","secret_key","plain_text","json"]}`),
        // so a module of MAX_UPLOAD_TOTAL_BYTES - 140 passes input-only validation, while merged outgoingSettings
        // (compatibility_date + compatibility_flags + limits) pushes total metadata + modules past MAX_UPLOAD_TOTAL_BYTES.
        const moduleSize = MAX_UPLOAD_TOTAL_BYTES - 140;
        let uploadErr: string | null = null;
        try {
          await s.uploadVersion({
            mainModule: "a.js",
            modules: [{ filename: "a.js", content: "x".repeat(moduleSize) }],
          });
        } catch (err) {
          uploadErr = err instanceof Error ? err.message : String(err);
        }
        return { uploadErr, queuedCount: queue.actions.length };
      });
    });

    return {
      stageMissingIdErr,
      applyMissingIdRes,
      oversizeRes,
    };
  }

  /**
   * Pass 13 regressions:
   * - Finding 1: code-only upload against a deployed Durable Object Worker with `migration_tag: "v1"`
   *   stays auto-approvable with no dropped-config warning.
   * - Finding 3: with 100 live deployable versions and a pending upload, `listVersions({ deployable: true })`
   *   and `deployVersion` share the 100-version projected window (excluding the 100th live version that ages out).
   */
  async runPass13RegressionsScenario(
    editorUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "66666666-6666-4666-8666-666666666613";
    const v1Uuid = "00000001-0001-4000-8000-000000000013";

    // Finding 1: Durable Object Worker with migration_tag: "v1" stays auto-approvable on code-only upload
    const gkDo = this.#workerGatekeeper("workers-pass13-f1", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p13-f1`,
      workerId: pinnedWorkerId,
    });
    const doWorker = baseMockWorker(`${ids.scriptName}-p13-f1`, {
      workerId: pinnedWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        migration_tag: "v1",
        bindings: [],
      },
      secrets: [],
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid,
          number: 1,
          compatibility_date: "2026-01-15",
          migration_tag: "v1",
          bindings: [],
        },
      },
    });
    const migrationTagRes = await withMockWorkers({ workers: [doWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkDo, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const staged = queue.actions.at(-1)!;
        return {
          autoApprovable: staged.description.autoApprovable,
          descriptionJson: JSON.stringify(staged.description),
        };
      });
    });

    // Finding 3: 100 live deployable versions + pending upload projects a 100-version window
    const gkWindow = this.#workerGatekeeper("workers-pass13-f3", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: `${ids.scriptName}-p13-f3`,
      workerId: pinnedWorkerId,
    });
    // Build 100 newest-first live deployable versions: v100 (index 0) down to v001 (index 99)
    const liveVersions = Array.from({ length: 100 }, (_, i) => {
      const num = 100 - i;
      const hex = num.toString(16).padStart(12, "0");
      return { id: `00000000-0000-4000-8000-${hex}`, number: num, created_on: "2026-01-15T00:00:00Z" };
    });
    const newestLiveId = liveVersions[0]!.id;
    const secondOldestLiveId = liveVersions[98]!.id;
    const oldestLiveId = liveVersions[99]!.id;
    const windowWorker = baseMockWorker(`${ids.scriptName}-p13-f3`, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15" },
      versions: liveVersions,
      versionDetails: {
        [newestLiveId]: { id: newestLiveId, number: 100, compatibility_date: "2026-01-15", bindings: [] },
        [secondOldestLiveId]: { id: secondOldestLiveId, number: 2, compatibility_date: "2026-01-15", bindings: [] },
        [oldestLiveId]: { id: oldestLiveId, number: 1, compatibility_date: "2026-01-15", bindings: [] },
      },
    });
    const windowRes = await withMockWorkers({ workers: [windowWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkWindow, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const allDeployable = await s.listVersions({ deployable: true });
        const pagedDeployable = await s.listVersions({ deployable: true, page: 5, perPage: 20 });

        let agedOutDeployErr: string | null = null;
        try {
          await s.deployVersion({
            versions: [
              { versionId: up.versionId, percentage: 50 },
              { versionId: oldestLiveId, percentage: 50 },
            ],
          });
        } catch (err) {
          agedOutDeployErr = err instanceof Error ? err.message : String(err);
        }

        const retainedDeploy = await s.deployVersion({
          versions: [
            { versionId: up.versionId, percentage: 50 },
            { versionId: secondOldestLiveId, percentage: 50 },
          ],
        });

        return {
          provId: up.versionId,
          oldestLiveId,
          secondOldestLiveId,
          allDeployableLen: allDeployable.length,
          allDeployableFirstId: allDeployable[0]?.id,
          allDeployableLastId: allDeployable.at(-1)?.id,
          allDeployableIncludesOldest: allDeployable.some((v) => v.id === oldestLiveId),
          pagedDeployableLen: pagedDeployable.length,
          pagedDeployableLastId: pagedDeployable.at(-1)?.id,
          agedOutDeployErr,
          retainedDeployVersions: retainedDeploy.versions,
        };
      });
    });

    return {
      migrationTagRes,
      windowRes,
    };
  }

  /**
   * Pass 14 Finding 1:
   * Two CloudflareWorkerScriptGatekeeper facets targeting the same Worker must stay
   * mutually fenced when a write's outcome is unknown, until the owning facet reconciles
   * (rejects) the failed action.
   */
  async runPass14RegressionsScenario(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "77777777-7777-4777-8777-777777777714";
    const scriptName = `${ids.scriptName}-p14-fence`;
    const gkA = this.#workerGatekeeper("workers-pass14-facet-a", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });
    const gkB = this.#workerGatekeeper("workers-pass14-facet-b", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });

    let deployPostCount = 0;
    let failFirstDeployWithUnknownOutcome = true;
    let timedOutDeployLanded = false;
    const worker = baseMockWorker(scriptName, {
      workerId: pinnedWorkerId,
      versions: [
        { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
        { id: V2_UUID, number: 2, created_on: "2026-01-15T00:05:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat"],
          usage_model: "standard",
          handlers: ["fetch"],
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
        [V2_UUID]: {
          id: V2_UUID,
          number: 2,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat"],
          usage_model: "standard",
          handlers: ["fetch"],
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      onGetDeployments: async () =>
        cfOk({
          deployments: [
            timedOutDeployLanded
              ? { id: "88888888-8888-4888-8888-000000000001", created_on: "2026-01-15T00:09:00Z", versions: [{ version_id: V2_UUID, percentage: 100 }] }
              : { id: "88888888-8888-4888-8888-000000000000", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] },
          ],
        }),
      onPostDeployments: async () => {
        deployPostCount += 1;
        if (failFirstDeployWithUnknownOutcome) {
          failFirstDeployWithUnknownOutcome = false;
          return cfErr(504, "Gateway Timeout after dispatch", 10000);
        }
        return cfOk({
          id: `88888888-8888-4888-8888-${String(deployPostCount).padStart(12, "0")}`,
          created_on: "2026-01-15T00:10:00Z",
          versions: [{ version_id: V2_UUID, percentage: 100 }],
        });
      },
    });

    return await withMockWorkers({ workers: [worker] }, async () => {
      const queueA = new RecordingApprovalQueue();
      const queueB = new RecordingApprovalQueue();
      const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

      // 1. Stage deployVersion on facet A and apply it -> 504 triggers ActionOutcomeUnknownError
      const actionAId = await openWorkerSession(gkA, queueA, async (sA) => {
        await sA.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queueA.actions.at(-1)!.id;
      });
      let applyAErr: string | null = null;
      try {
        await gkA.applyAction(actionAId, gitCache);
      } catch (err) {
        applyAErr = err instanceof Error ? err.message : String(err);
      }
      const postsAfterA = deployPostCount;

      // 2. Stage deployVersion on facet B targeting the SAME Worker -> applyAction MUST be fenced
      const actionBId = await openWorkerSession(gkB, queueB, async (sB) => {
        await sB.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queueB.actions.at(-1)!.id;
      });
      let applyBFencedErr: string | null = null;
      try {
        await gkB.applyAction(actionBId, gitCache);
      } catch (err) {
        applyBFencedErr = err instanceof Error ? err.message : String(err);
      }
      const postsAfterBFenced = deployPostCount;

      // 3. Rejecting facet B's fenced action must NOT clear facet A's unknown-outcome fence
      await gkB.rejectAction(actionBId);
      const actionB2Id = await openWorkerSession(gkB, queueB, async (sB) => {
        await sB.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queueB.actions.at(-1)!.id;
      });
      let applyB2StillFencedErr: string | null = null;
      try {
        await gkB.applyAction(actionB2Id, gitCache);
      } catch (err) {
        applyB2StillFencedErr = err instanceof Error ? err.message : String(err);
      }
      const postsAfterB2StillFenced = deployPostCount;
      await gkB.rejectAction(actionB2Id);

        // 4. Rejecting facet A's timed-out action dismisses the card but MUST KEEP the fence (Pass 17 Finding 1)
        await gkA.rejectAction(actionAId);
        // Originating workspace (facet A) retains detailed fence diagnostics on subsequent fenced writes (Pass 31 Finding 1)
        const actionA2Id = await openWorkerSession(gkA, queueA, async (sA) => {
          await sA.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
          return queueA.actions.at(-1)!.id;
        });
        let applyAFencedErr: string | null = null;
        try {
          await gkA.applyAction(actionA2Id, gitCache);
        } catch (err) {
          applyAFencedErr = err instanceof Error ? err.message : String(err);
        }
        await gkA.rejectAction(actionA2Id);
        const actionB2bId = await openWorkerSession(gkB, queueB, async (sB) => {
          await sB.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
          return queueB.actions.at(-1)!.id;
        });
        let applyAfterRejectAStillFencedErr: string | null = null;
        try {
          await gkB.applyAction(actionB2bId, gitCache);
        } catch (err) {
          applyAfterRejectAStillFencedErr = err instanceof Error ? err.message : String(err);
        }
        const postsAfterRejectAStillFenced = deployPostCount;
        await gkB.rejectAction(actionB2bId);
        // 5. Pass 48 Finding 2: deployVersion cannot be proven automatically from live state, so reconcileUnknownOutcome()
        // throws directing the caller to clearUnknownOutcomeFence() WITHOUT queuing a pending approval card.
        const queueLenBeforeReconcile = queueB.actions.length;
        const indetReconcileErr = await openWorkerSession(gkB, queueB, async (sB) => {
          try {
            await sB.reconcileUnknownOutcome();
            return null;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        });
        // Even once Cloudflare reflects the new target split/deployment ID, reconcileUnknownOutcome() still directs to clearUnknownOutcomeFence()
        // without queuing an approval, so clearUnknownOutcomeFence() can immediately submit without rejecting anything.
        timedOutDeployLanded = true;
        const landedIndetReconcileErr = await openWorkerSession(gkB, queueB, async (sB) => {
          try {
            await sB.reconcileUnknownOutcome();
            return null;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        });
        const queueLenAfterRejectedReconcile = queueB.actions.length;
        const clearActionId = await openWorkerSession(gkB, queueB, async (sB) => {
          await sB.clearUnknownOutcomeFence();
          return queueB.actions.at(-1)!.id;
        });
        if (queueLenAfterRejectedReconcile !== queueLenBeforeReconcile) throw new Error("reconcileUnknownOutcome queued a dead-end approval");
        await gkB.applyAction(clearActionId, gitCache);
        const actionB3Id = await openWorkerSession(gkB, queueB, async (sB) => {
          await sB.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
          return queueB.actions.at(-1)!.id;
        });
        await gkB.applyAction(actionB3Id, gitCache);
        const postsAfterB3Applied = deployPostCount;
        // Verify uploadVersion UUID fence message stays private to originating workspace and redacted for other bindings (Pass 31 Finding 1)
        const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${pinnedWorkerId.toLowerCase()}`);
        const lockStub = this.ctx.exports.UserAccount.get(lockId);
        const uploadLease = await lockStub.acquireWorkerMutationLease(60_000, { ownerKey: "ws-origin:1", actionLabel: "uploadVersion" });
        const uploadUuid = "99999999-9999-4999-8999-999999999999";
        if (uploadLease.ok) {
          await lockStub.fenceWorkerMutationUnknownOutcome(
            uploadLease.leaseId,
            "ws-origin:1",
            "uploadVersion",
            `Cloudflare Worker mutations are fenced because a prior uploadVersion had an unknown outcome (Cloudflare uploadVersion succeeded with version ${uploadUuid}, but recording the version handle failed.). Verify the Worker state in Cloudflare and reconcile before running another mutation.`,
          );
        }
        const sameWsFenced = await lockStub.acquireWorkerMutationLease(60_000, { ownerKey: "ws-origin:2", actionLabel: "deployVersion" });
        const otherWsFenced = await lockStub.acquireWorkerMutationLease(60_000, { ownerKey: "ws-other:1", actionLabel: "deployVersion" });
        const noWsFenced = await lockStub.acquireWorkerMutationLease(60_000);
        const uploadFence = await lockStub.readWorkerMutationUnknownOutcome();
        if (uploadFence) await lockStub.reconcileWorkerMutationUnknownOutcome(uploadFence.fenceId);
        return {
          applyAErr,
          applyAFencedErr,
          postsAfterA,
          applyBFencedErr,
          postsAfterBFenced,
          applyB2StillFencedErr,
          postsAfterB2StillFenced,
          applyAfterRejectAStillFencedErr,
          postsAfterRejectAStillFenced,
          indetReconcileErr,
          landedIndetReconcileErr,
          postsAfterB3Applied,
          sameWsUploadFenceReason: sameWsFenced.ok ? null : sameWsFenced.reason,
          otherWsUploadFenceReason: otherWsFenced.ok ? null : otherWsFenced.reason,
          noWsUploadFenceReason: noWsFenced.ok ? null : noWsFenced.reason,
        };
    });
  }

  /**
   * Pass 15 Findings 1 & 2:
   * - Finding 1: Authorized sibling facet can recover a fenced Worker via reconcileUnknownOutcome()
   *   after verifying live Cloudflare state (e.g. if the original facet was removed), and
   *   rejectAction() reconciliation is idempotent on retry.
   * - Finding 2: A lease with persisted dispatch intent that expires without finishing transitions
   *   to fenced (blocking a second lease / mutation) until reconciled.
   */
  async runPass15RegressionsScenario(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "77777777-7777-4777-8777-777777777715";
    const scriptName = `${ids.scriptName}-p15-fence`;
    const gkA = this.#workerGatekeeper("workers-pass15-facet-a", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });
    const gkB = this.#workerGatekeeper("workers-pass15-facet-b", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });

    let deployPostCount = 0;
    let failNextDeploy = true;
    let failDeploymentsRead = false;
    let timedOutDeployLanded = false;
    const worker = baseMockWorker(scriptName, {
      onGetDeployments: async () =>
        failDeploymentsRead
          ? cfErr(500, "Deployments API unavailable", 10000)
          : cfOk({
              deployments: [
                timedOutDeployLanded
                  ? { id: "99999999-9999-4999-8999-000000000001", created_on: "2026-01-15T00:09:00Z", versions: [{ version_id: V2_UUID, percentage: 100 }] }
                  : { id: "99999999-9999-4999-8999-000000000000", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] },
              ],
            }),
      workerId: pinnedWorkerId,
      versions: [
        { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z", metadata: { created_on: "2026-01-15T00:00:00Z", hasPreview: true } },
        { id: V2_UUID, number: 2, created_on: "2026-01-15T00:05:00Z", metadata: { created_on: "2026-01-15T00:05:00Z", hasPreview: false } },
      ],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID, number: 1, main_module: "index.js", compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat"], usage_model: "standard", handlers: ["fetch"], bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
        [V2_UUID]: {
          id: V2_UUID, number: 2, main_module: "index.js", compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat"], usage_model: "standard", handlers: ["fetch"], bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      onPostDeployments: async () => {
        deployPostCount += 1;
        if (failNextDeploy) {
          failNextDeploy = false;
          return cfErr(504, "Gateway Timeout after dispatch", 10000);
        }
        return cfOk({
          id: `99999999-9999-4999-8999-${String(deployPostCount).padStart(12, "0")}`,
          created_on: "2026-01-15T00:10:00Z",
          versions: [{ version_id: V2_UUID, percentage: 100 }],
        });
      },
    });

    return await withMockWorkers({ workers: [worker] }, async () => {
      const queueA = new RecordingApprovalQueue();
      const queueB = new RecordingApprovalQueue();
      const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

      // Check hasPreview boolean preservation (Pass 16 Finding 3) and no-op reconcile when unfenced
      const { listedHasPreviews, noopReconcileStatus } = await openWorkerSession(gkB, queueB, async (sB) => {
        const versions = await sB.listVersions();
        const noop = await sB.reconcileUnknownOutcome();
        return { listedHasPreviews: versions.map((v) => v.hasPreview), noopReconcileStatus: noop.status };
      });
      const queueLenAfterNoop = queueB.actions.length;

      // Part 1 (Pass 15/17 Finding 1): Facet A fails with unknown outcome; Facet B cannot reconcile while deployments API fails (even though listVersions succeeds)
      const actionAId = await openWorkerSession(gkA, queueA, async (sA) => {
        await sA.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queueA.actions.at(-1)!.id;
      });
      try { await gkA.applyAction(actionAId, gitCache); } catch { /* expected unknown outcome */ }

      // Pass 48 Finding 2: deployVersion lock directs sibling facet straight to clearUnknownOutcomeFence() without queuing a dead-end reconcile card.
      const siblingReconcileErr = await openWorkerSession(gkB, queueB, async (sB) => {
        try {
          await sB.reconcileUnknownOutcome();
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });
      const queueLenAfterSiblingReconcile = queueB.actions.length;
      if (queueLenAfterSiblingReconcile !== queueLenAfterNoop) throw new Error("deployVersion reconcileUnknownOutcome queued an approval");
      timedOutDeployLanded = true;
      const siblingReconcile = await openWorkerSession(gkB, queueB, async (sB) => {
        const res = await sB.clearUnknownOutcomeFence();
        return { res, action: queueB.actions.at(-1)! };
      });
      await gkB.applyAction(siblingReconcile.action.id, gitCache);
      const siblingReconcileStatus = siblingReconcile.res.status;
      const deploymentsCheckFailedErr = siblingReconcileErr;
      // Dismiss timed-out card on Facet A after sibling reconciled
      await gkA.rejectAction(actionAId);
      await gkA.rejectAction(actionAId);

      const actionB1Id = await openWorkerSession(gkB, queueB, async (sB) => {
        await sB.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queueB.actions.at(-1)!.id;
      });
      await gkB.applyAction(actionB1Id, gitCache);
      const postsAfterSiblingRecover = deployPostCount;

      // Part 2 (Pass 15/17 Finding 2): Expired lease fences writes; stale reconcile submission fails when fence changes before approval
      const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${pinnedWorkerId.toLowerCase()}`);
      const lockStub = this.ctx.exports.UserAccount.get(lockId);
      const acquired = await lockStub.acquireWorkerMutationLease(100, {
        ownerKey: "crashed-facet:99",
        actionLabel: "deployVersion",
      });
      await new Promise((r) => setTimeout(r, 150));

      const actionB2Id = await openWorkerSession(gkB, queueB, async (sB) => {
        await sB.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queueB.actions.at(-1)!.id;
      });
      let expiredLeaseFenceErr: string | null = null;
      try {
        await gkB.applyAction(actionB2Id, gitCache);
      } catch (err) {
        expiredLeaseFenceErr = err instanceof Error ? err.message : String(err);
      }
      const postsWhileExpiredFenced = deployPostCount;
      await gkB.rejectAction(actionB2Id);

      // Pass 20 Finding 1: Two explicit fence-clear cards observe the same indeterminate expired fence; clearing it and reacquiring a fresh live lease with the SAME ownerKey must NOT be disrupted by the stale card
      const staleReconcileActionId = await openWorkerSession(gkA, queueA, async (sA) => {
        await sA.clearUnknownOutcomeFence();
        return queueA.actions.at(-1)!.id;
      });
      const liveReconcileActionId = await openWorkerSession(gkB, queueB, async (sB) => {
        await sB.clearUnknownOutcomeFence();
        return queueB.actions.at(-1)!.id;
      });
      await gkB.applyAction(liveReconcileActionId, gitCache);
      const retriedLiveLease = await lockStub.acquireWorkerMutationLease(60_000, {
        ownerKey: "crashed-facet:99",
        actionLabel: "deployVersion",
      });
      let staleWhileLiveErr: string | null = null;
      try {
        await gkA.applyAction(staleReconcileActionId, gitCache);
      } catch (err) {
        staleWhileLiveErr = err instanceof Error ? err.message : String(err);
      }
      const liveLeaseSurvivedStaleReconcile = retriedLiveLease.ok
        ? await lockStub.renewWorkerMutationLease(retriedLiveLease.leaseId, 60_000)
        : false;
      if (retriedLiveLease.ok) await lockStub.releaseWorkerMutationLease(retriedLiveLease.leaseId);

      await gkA.rejectAction(staleReconcileActionId);

      // Even if the SAME ownerKey later expires into a newer fence, a stale reconciliation card from an earlier fence must reject because fenceId differs
      const secondExpired = await lockStub.acquireWorkerMutationLease(100, { ownerKey: "crashed-facet:99", actionLabel: "deployVersion" });
      await new Promise((r) => setTimeout(r, 150));
      const staleReconcileActionId2 = await openWorkerSession(gkA, queueA, async (sA) => {
        await sA.clearUnknownOutcomeFence();
        return queueA.actions.at(-1)!.id;
      });
      if (secondExpired.ok) await lockStub.reconcileWorkerMutationUnknownOutcome(secondExpired.leaseId);
      await lockStub.acquireWorkerMutationLease(100, { ownerKey: "crashed-facet:99", actionLabel: "deployVersion" });
      await new Promise((r) => setTimeout(r, 150));
      let staleReconcileErr: string | null = null;
      try {
        await gkA.applyAction(staleReconcileActionId2, gitCache);
      } catch (err) {
        staleReconcileErr = err instanceof Error ? err.message : String(err);
      }
      await gkA.rejectAction(staleReconcileActionId2);

      // Clear the newer indeterminate expired fence through operator-approved session.clearUnknownOutcomeFence() + applyAction() and verify subsequent mutation succeeds
      const expiredReconcile = await openWorkerSession(gkB, queueB, async (sB) => {
        const res = await sB.clearUnknownOutcomeFence();
        return { res, action: queueB.actions.at(-1)! };
      });
      await gkB.applyAction(expiredReconcile.action.id, gitCache);
      const expiredReconcileStatus = expiredReconcile.res.status;
      const actionB3Id = await openWorkerSession(gkB, queueB, async (sB) => {
        await sB.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queueB.actions.at(-1)!.id;
      });
      await gkB.applyAction(actionB3Id, gitCache);
      const postsAfterExpiredRecover = deployPostCount;

      return {
        listedHasPreviews,
        noopReconcileStatus,
        queueLenAfterNoop,
        siblingReconcileTag: siblingReconcile.action.description.actionKind?.tag,
        siblingReconcileAutoApprovable: siblingReconcile.action.description.autoApprovable,
        siblingReconcileAwaitDecision: siblingReconcile.action.description.awaitDecision,
        siblingReconcileCardJson: JSON.stringify(siblingReconcile.action.description),
        deploymentsCheckFailedErr,
        siblingReconcileStatus,
        postsAfterSiblingRecover,
        acquiredLeaseOk: acquired.ok,
        expiredLeaseFenceErr,
        postsWhileExpiredFenced,
        staleWhileLiveErr,
        liveLeaseSurvivedStaleReconcile,
        staleReconcileErr,
        expiredReconcileStatus,
        postsAfterExpiredRecover,
      };
    });
  }

  /**
   * Pass 21 Finding 2: large staged uploads (e.g. small JS entrypoint + 3 MiB Wasm + oversized text)
   * remain inspectable via `getScriptContent({ versionId })` and default `getScriptContent()` without
   * throwing at the 2 MiB inline inspection cap.
   */
  async runPass21LargeStagedUploadScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "w-pass21-large-staged";
    const v1Uuid = "00000021-0001-4000-8000-000000000001";
    const scriptName = `${ids.scriptName}-p21-large`;
    const gk = this.#workerGatekeeper("workers-pass21-large-staged", {
      userObjectId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });
    const v2Uuid = "00000021-0002-4000-8000-000000000002";
    const entrySource = "export default { fetch() { return new Response('ok'); } };";
    const tailSource = "export const ok = true;";
    const wasmBytes = 3 * 1024 * 1024;
    const wasmBase64 = `AGFzbQEAAAAA${"AAAA".repeat(1_048_573)}`;
    const subWasmBytes = 1_572_864; // 1.5 MiB each (< 2 MiB inline cap); 2x base64 exceeds MAX_VERSION_MODULES_RESPONSE_BYTES
    const subWasmBase64 = `AGFzbQEAAAAA${"AAAA".repeat(524_285)}`;
    const hugeTextBytes = 2_621_440;
    const hugeTextSource = `// ${"a".repeat(hugeTextBytes - 3)}`;
    const hugeTextBase64 = btoa(hugeTextSource);
    const v2Details = {
      id: v2Uuid, number: 2, main_module: "index.js", compatibility_date: "2026-02-01", bindings: [],
      modules: [
        { name: "index.js", content_type: "application/javascript+module", content_base64: btoa(entrySource) },
        { name: "helper.wasm", content_type: "application/wasm", content_base64: wasmBase64 },
        { name: "sub1.wasm", content_type: "application/wasm", content_base64: subWasmBase64 },
        { content_base64: subWasmBase64, name: "sub2.wasm", content_type: "application/wasm" },
        { name: "huge.js", content_type: "application/javascript+module", content_base64: hugeTextBase64 },
        { name: "tail.js", content_type: "application/javascript+module", content_base64: btoa(tailSource) },
      ],
    };
    const mockWorker = baseMockWorker(scriptName, {
      workerId: pinnedWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: [{ id: v1Uuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [v1Uuid]: {
          id: v1Uuid, number: 1, compatibility_date: "2026-01-15", bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: () => {
        mockWorker.versions = [
          { id: v2Uuid, number: 2, created_on: "2026-01-16T00:00:00Z" },
          ...(mockWorker.versions ?? []),
        ];
        mockWorker.versionDetails![v2Uuid] = v2Details;
        return cfOk({ id: v2Uuid, number: 2 });
      },
    });
    return await withMockWorkers({ workers: [mockWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const res = await openWorkerSession(gk, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          compatibilityDate: "2026-02-01",
        modules: [
          { filename: "index.js", content: entrySource },
          { filename: "helper.wasm", contentType: "application/wasm", contentBase64: wasmBase64 },
          { filename: "sub1.wasm", contentType: "application/wasm", contentBase64: subWasmBase64 },
          { filename: "sub2.wasm", contentType: "application/wasm", contentBase64: subWasmBase64 },
          { filename: "huge.js", content: hugeTextSource },
          { filename: "tail.js", content: tailSource },
        ],
        });
        const byHandle = await s.getScriptContent({ versionId: up.versionId });
        const byDefault = await s.getScriptContent();
        return { versionId: up.versionId, actionId: queue.actions.at(-1)!.id, byHandle, byDefault };
      });
      await gk.applyAction(res.actionId, new RpcStub(new TestGitCache()) as GitCache);
      const afterApply = await openWorkerSession(gk, queue, async (s) => {
        const afterApplyByHandle = await s.getScriptContent({ versionId: res.versionId });
        const afterApplyByDefault = await s.getScriptContent();
        return { afterApplyByHandle, afterApplyByDefault };
      });
      const observerAccess = await this.checkConnectedObserver(
        "workers-pass21-large-staged",
        { userObjectId, accountId: ids.accountId, workerName: scriptName },
        userObjectId,
        [
          `account/${ids.accountId}/worker-content/${pinnedWorkerId}`,
          `account/${ids.accountId}/worker-content/${pinnedWorkerId}/legacy-version/${v2Uuid}`,
        ],
      );
      return {
        versionId: res.versionId,
        resolvedVersionId: v2Uuid,
      expectedTotalBytes: entrySource.length + wasmBytes + subWasmBytes * 2 + hugeTextBytes + tailSource.length,
      wasmBytes,
      subWasmBytes,
      hugeTextBytes,
        entrySource,
        tailSource,
        byHandle: res.byHandle,
        byDefault: res.byDefault,
        afterApplyByHandle: afterApply.afterApplyByHandle,
        afterApplyByDefault: afterApply.afterApplyByDefault,
        observerAllowed: observerAccess.allowedObserverIds,
      };
    });
  }

  /** Pass 22 Findings 1 & 2: late mutation error cannot overwrite a newer lease/fence, and deleteScript unknown-outcome reconciliation succeeds on confirmed 404 while failing closed on transient 500. */
  async runPass22RegressionsScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "w-pass22-del";
    const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${pinnedWorkerId.toLowerCase()}`);
    const lockStub = this.ctx.exports.UserAccount.get(lockId);

    // Part 1 (Finding 1): late error from expired/reconciled lease A cannot overwrite active lease B or fence B
    const leaseA = await lockStub.acquireWorkerMutationLease(100, { ownerKey: "pass22-sub", actionLabel: "setSubdomain" });
    await new Promise((r) => setTimeout(r, 150));
    const fenceA = await lockStub.readWorkerMutationUnknownOutcome();
    const reconciledA = fenceA ? await lockStub.reconcileWorkerMutationUnknownOutcome(fenceA.fenceId) : false;
    const leaseB = await lockStub.acquireWorkerMutationLease(60_000, { ownerKey: "pass22-dep", actionLabel: "deployVersion" });
    const lateOverActiveLease = leaseA.ok ? await lockStub.fenceWorkerMutationUnknownOutcome(leaseA.leaseId, "pass22-sub", "setSubdomain", "late A error") : true;
    const fenceAfterLateOnLease = await lockStub.readWorkerMutationUnknownOutcome();
    const leaseBStillAlive = leaseB.ok ? await lockStub.renewWorkerMutationLease(leaseB.leaseId, 60_000) : false;
    const fencedB = leaseB.ok ? await lockStub.fenceWorkerMutationUnknownOutcome(leaseB.leaseId, "pass22-dep", "deployVersion", "unknown deploy B") : false;
    const lateOverNewerFence = leaseA.ok ? await lockStub.fenceWorkerMutationUnknownOutcome(leaseA.leaseId, "pass22-sub", "setSubdomain", "late A error 2") : true;
    const preservedFenceB = await lockStub.readWorkerMutationUnknownOutcome();
    if (leaseB.ok) await lockStub.reconcileWorkerMutationUnknownOutcome(leaseB.leaseId);

    // Part 2 (Finding 2): deleteScript with lost response (deleted upstream, then network error) reconciles on confirmed 404 and fails closed on 500
    const scriptName = `${ids.scriptName}-p22-del`;
    const gk = this.#workerGatekeeper("workers-pass22-del", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });
    const mockWorker = baseMockWorker(scriptName, { workerId: pinnedWorkerId });
    let upstreamDeleted = false;
    let simulate500OnVerify = false;
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    return await withMockWorkers(
      {
        workers: [mockWorker],
        before: (ctx) => {
          if (ctx.method === "DELETE" && ctx.pathname.endsWith(`/workers/workers/${pinnedWorkerId}`)) {
            upstreamDeleted = true;
            throw new TypeError("socket closed after delete");
          }
          if (ctx.method === "GET" && ctx.pathname.endsWith(`/workers/workers/${pinnedWorkerId}`)) {
            if (simulate500OnVerify) {
              return Response.json({ success: false, errors: [{ code: 10000, message: "internal error" }], messages: [], result: null }, { status: 500 });
            }
            if (upstreamDeleted) {
              return Response.json({ success: false, errors: [{ code: 10007, message: "workers.api.error.script_not_found" }], messages: [], result: null }, { status: 404 });
            }
          }
          return undefined;
        },
      },
      async () => {
        const queue = new RecordingApprovalQueue();
        const delActionId = await openWorkerSession(gk, queue, async (s) => {
          await s.deleteScript();
          return queue.actions.at(-1)!.id;
        });
        let deleteApplyErr: string | null = null;
        try { await gk.applyAction(delActionId, gitCache); } catch (err) { deleteApplyErr = err instanceof Error ? err.message : String(err); }
        const fenceAfterDelete = await lockStub.readWorkerMutationUnknownOutcome();

        simulate500OnVerify = true;
        const failReconcileActionId = await openWorkerSession(gk, queue, async (s) => {
          await s.reconcileUnknownOutcome();
          return queue.actions.at(-1)!.id;
        });
        let reconcile500Err: string | null = null;
        try { await gk.applyAction(failReconcileActionId, gitCache); } catch (err) { reconcile500Err = err instanceof Error ? err.message : String(err); }
        await gk.rejectAction(failReconcileActionId);
        const fenceAfter500 = await lockStub.readWorkerMutationUnknownOutcome();

        simulate500OnVerify = false;
        const okReconcile = await openWorkerSession(gk, queue, async (s) => {
          const res = await s.reconcileUnknownOutcome();
          return { status: res.status, actionId: queue.actions.at(-1)!.id };
        });
        await gk.applyAction(okReconcile.actionId, gitCache);
        const fenceAfter404Reconcile = await lockStub.readWorkerMutationUnknownOutcome();
        return {
          reconciledA,
          lateOverActiveLease,
          fenceAfterLateOnLease: fenceAfterLateOnLease?.fenceId ?? null,
          leaseBStillAlive,
          fencedB,
          lateOverNewerFence,
          preservedFenceActionLabel: preservedFenceB?.actionLabel ?? null,
          preservedFenceMatchesB: leaseB.ok && preservedFenceB?.fenceId === leaseB.leaseId,
          deleteApplyErr,
          fenceAfterDeleteAction: fenceAfterDelete?.actionLabel ?? null,
          reconcile500Err,
          fenceStillPresentAfter500: fenceAfter500 !== null,
          okReconcileStatus: okReconcile.status,
          fenceAfter404Reconcile: fenceAfter404Reconcile?.fenceId ?? null,
        };
      },
    );
  }

  /** Pass 23 Finding 1: single provider-supported MIME list across inference, staging validation, and multipart upload transport. */
  async runPass23UploadMimeScenario(
    editorUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const scriptName = `${ids.scriptName}-p23-mime`;
    const pinnedWorkerId = baseMockWorker(scriptName).workerId!;
    const gk = this.#workerGatekeeper("workers-pass23-mime", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });
    const uploadedParts: Array<{ name: string; contentType: string }> = [];
    const mockWorker = baseMockWorker(scriptName, {
      workerId: pinnedWorkerId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        for (const [name, contentType] of parsed.moduleContentTypes) {
          uploadedParts.push({ name, contentType });
        }
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    return await withMockWorkers(
      { workers: [mockWorker] },
      async () => {
        const queue = new RecordingApprovalQueue();
        const explicitCssErr = await openWorkerSession(gk, queue, async (s) => {
          try {
            await s.uploadVersion({
              mainModule: "index.js",
              modules: [
                { filename: "index.js", content: "export default {};" },
                { filename: "styles.css", content: "body{}", contentType: "text/css" as never },
              ],
            });
            return null;
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        });
        const queuedAfterExplicitCss = queue.actions.length;

        const cssActionId = await openWorkerSession(gk, queue, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [
              { filename: "index.js", content: "export default {};" },
              { filename: "styles.css", content: "body{}" },
            ],
          });
          return queue.actions.at(-1)!.id;
        });
        await gk.applyAction(cssActionId, gitCache);
        return { explicitCssErr, queuedAfterExplicitCss, uploadedParts };
      },
    );
  }

  /** Pass 24 Finding 1: preserve worker entrypoint cache overrides on code-only uploads and fail closed on unsupported/unverified exports. */
  async runPass24UploadExportsScenario(
    editorUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

    // 1. Pinned Worker with global cache_options.enabled=true and per-entrypoint cache opt-out -> preserved and auto-approvable.
    const carryName = `${ids.scriptName}-p24-carry`;
    const carryWorkerId = "worker-uuid-p24-carry";
    const carryGk = this.#workerGatekeeper("workers-pass24-carry", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: carryName,
      workerId: carryWorkerId,
    });
    let carriedMeta: Record<string, unknown> | undefined;
    const carryWorker = baseMockWorker(carryName, {
      workerId: carryWorkerId,
      settings: {
        compatibility_date: "2026-01-01",
        cache_options: { enabled: true },
        bindings: [],
      },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-01",
          cache_options: { enabled: true },
          bindings: [],
          exports: { api: { type: "worker", cache: { enabled: false } } },
        },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        carriedMeta = parsed.metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });

    // 2. Pinned Worker with durable-object exports -> fails closed before queuing.
    const doName = `${ids.scriptName}-p24-do`;
    const doWorkerId = "worker-uuid-p24-do";
    const doGk = this.#workerGatekeeper("workers-pass24-do", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: doName,
      workerId: doWorkerId,
    });
    const doWorker = baseMockWorker(doName, {
      workerId: doWorkerId,
      settings: { compatibility_date: "2026-01-01", cache_options: { enabled: true }, bindings: [] },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-01",
          cache_options: { enabled: true },
          bindings: [],
          exports: { Counter: { type: "durable-object", storage: "sqlite" } },
        },
      },
    });

    // 3. Unpinned (legacy-only) Worker with global cache_options.enabled=true -> cannot verify exports -> fails closed.
    const unpinnedName = `${ids.scriptName}-p24-unpinned`;
    const unpinnedGk = this.#workerGatekeeper("workers-pass24-unpinned", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: unpinnedName,
    });
    const unpinnedWorker = baseMockWorker(unpinnedName, {
      workerId: "worker-uuid-p24-unpinned",
      settings: { compatibility_date: "2026-01-01", cache_options: { enabled: true }, bindings: [] },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
    });

    // 4. Pass 37 Finding 1: Unpinned (legacy-only) Worker with global cache_options.enabled=false and omitted exports -> still fails closed!
    const unpinnedOffName = `${ids.scriptName}-p24-unpinned-off`;
    const unpinnedOffGk = this.#workerGatekeeper("workers-pass24-unpinned-off", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: unpinnedOffName,
    });
    const unpinnedOffWorker = baseMockWorker(unpinnedOffName, {
      workerId: "worker-uuid-p24-unpinned-off",
      settings: { compatibility_date: "2026-01-01", cache_options: { enabled: false }, bindings: [] },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
    });

    // 5. Pass 37 Finding 1: Unpinned (legacy-only) Worker with global cache_options.enabled=false and explicit per-entrypoint opt-in in settings.exports -> preserves exports.
    const legacyOptInName = `${ids.scriptName}-p24-legacy-optin`;
    const legacyOptInGk = this.#workerGatekeeper("workers-pass24-legacy-optin", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: legacyOptInName,
    });
    let legacyOptInMeta: Record<string, unknown> | undefined;
    const legacyOptInWorker = baseMockWorker(legacyOptInName, {
      workerId: "worker-uuid-p24-legacy-optin",
      settings: {
        compatibility_date: "2026-01-01",
        cache_options: { enabled: false },
        bindings: [],
        exports: { api: { type: "worker", cache: { enabled: true } } },
      },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        legacyOptInMeta = parsed.metadata;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });

    return await withMockWorkers(
      { workers: [carryWorker, doWorker, unpinnedWorker, unpinnedOffWorker, legacyOptInWorker] },
      async () => {
        const carryQueue = new RecordingApprovalQueue();
        const carryAction = await openWorkerSession(carryGk, carryQueue, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
          return carryQueue.actions.at(-1)!;
        });
        await carryGk.applyAction(carryAction.id, gitCache);

        const doQueue = new RecordingApprovalQueue();
        const doErr = await openWorkerSession(doGk, doQueue, async (s) => {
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

        const unpinnedQueue = new RecordingApprovalQueue();
        const unpinnedErr = await openWorkerSession(unpinnedGk, unpinnedQueue, async (s) => {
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

        const unpinnedOffQueue = new RecordingApprovalQueue();
        const unpinnedOffErr = await openWorkerSession(unpinnedOffGk, unpinnedOffQueue, async (s) => {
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

        const legacyOptInQueue = new RecordingApprovalQueue();
        const legacyOptInAction = await openWorkerSession(legacyOptInGk, legacyOptInQueue, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
          return legacyOptInQueue.actions.at(-1)!;
        });
        await legacyOptInGk.applyAction(legacyOptInAction.id, gitCache);

        return {
          carryActionKind: carryAction.description.actionKind?.tag ?? null,
          carryAutoApprovable: carryAction.description.autoApprovable ?? false,
          carriedMetaJson: carriedMeta ? JSON.stringify(carriedMeta) : null,
          doErr,
          doQueued: doQueue.actions.length,
          unpinnedErr,
          unpinnedQueued: unpinnedQueue.actions.length,
          unpinnedOffErr,
          unpinnedOffQueued: unpinnedOffQueue.actions.length,
          legacyOptInMetaJson: legacyOptInMeta ? JSON.stringify(legacyOptInMeta) : null,
        };
      },
    );
  }

  /** Pass 25 Finding 2: reject multiple placement targets before queueing an approval action. */
  async runPass25PlacementTargetScenario(
    editorUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const workerName = `${ids.scriptName}-p25-placement`;
    const workerId = "worker-uuid-p25-placement";
    const gk = this.#workerGatekeeper("workers-pass25-placement", {
      userObjectId: editorUserObjectId,
      accountId: ids.accountId,
      scriptName: workerName,
      workerId,
    });
    const mockWorker = baseMockWorker(workerName, {
      workerId,
      settings: { compatibility_date: "2026-01-01", bindings: [] },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
    });

    return await withMockWorkers({ workers: [mockWorker] }, async () => {
      const multiQueue = new RecordingApprovalQueue();
      const multiErr = await openWorkerSession(gk, multiQueue, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
            settings: {
              placement: {
                mode: "targeted",
                target: [{ region: "aws:us-east-1" }, { hostname: "api.example.com" }],
              },
            },
          });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });

      const singleQueue = new RecordingApprovalQueue();
      const singleQueued = await openWorkerSession(gk, singleQueue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          settings: {
            placement: {
              mode: "targeted",
              target: [{ region: "aws:us-east-1" }],
            },
          },
        });
        return singleQueue.actions.length;
      });

      return {
        multiErr,
        multiQueued: multiQueue.actions.length,
        singleQueued,
      };
    });
  }

  /**
   * Pass 26 Finding 3: an interrupted reconciliation whose lock DO already cleared the fence
   * recognizes its own bounded receipt on retry, does not allow a different reconciliation action
   * to reuse the receipt, and does not disturb a newer unknown-outcome fence.
   */
  async runPass26ReconcileRetryScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const workerName = `${ids.scriptName}-p26-reconcile`;
    const workerId = "worker-uuid-p26-reconcile";
    const gkA = this.#workerGatekeeper("workers-pass26-reconcile-a", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: workerName,
      workerId,
    });
    const gkB = this.#workerGatekeeper("workers-pass26-reconcile-b", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: workerName,
      workerId,
    });
    const mockWorker = baseMockWorker(workerName, {
      workerId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-p26-new", created_on: "2026-01-15T00:05:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
    });
    const lockId = this.ctx.exports.UserAccount.idFromName(
      `worker-mutation-lock:${ids.accountId.toLowerCase()}:${workerId.toLowerCase()}`,
    );
    const lockStub = this.ctx.exports.UserAccount.get(lockId);

    return await withMockWorkers({ workers: [mockWorker] }, async () => {
      // 1. Fence the worker with an unknown-outcome lock F1
      const lease1 = await lockStub.acquireWorkerMutationLease(60_000, {
        ownerKey: "crashed-p26:1",
        actionLabel: "deployVersion",
      });
      if (lease1.ok) {
        await lockStub.fenceWorkerMutationUnknownOutcome(
          lease1.leaseId,
          "crashed-p26:1",
          "deployVersion",
          "Pass 26 test unknown outcome F1",
        );
      }
      // 2. Stage two fence-clear actions against F1 (across gkA and gkB)
      const queueA = new RecordingApprovalQueue();
      const firstActionId = await openWorkerSession(gkA, queueA, async (s) => {
        await s.clearUnknownOutcomeFence();
        return queueA.actions.at(-1)!.id;
      });
      const queueB = new RecordingApprovalQueue();
      const secondActionId = await openWorkerSession(gkB, queueB, async (s) => {
        await s.clearUnknownOutcomeFence();
        return queueB.actions.at(-1)!.id;
      });
      // 3. Apply firstActionId (clears F1 and records its receipt on the lock DO)
      await gkA.applyAction(firstActionId, gitCache);
      // 4. Simulate a crash right before journal markApplied persisted for firstActionId, then retry
      await gkA.markActionPendingForRestartTest(firstActionId);
      let ownRetryErr: string | null = null;
      try {
        await gkA.applyAction(firstActionId, gitCache);
      } catch (err) {
        ownRetryErr = err instanceof Error ? err.message : String(err);
      }
      // 5. A different reconciliation action for the same fence must still fail closed
      let otherActionErr: string | null = null;
      try {
        await gkB.applyAction(secondActionId, gitCache);
      } catch (err) {
        otherActionErr = err instanceof Error ? err.message : String(err);
      }
      // 6. Create a newer fence F2; retrying firstActionId (for F1) must still succeed without clearing F2
      const lease2 = await lockStub.acquireWorkerMutationLease(60_000, {
        ownerKey: "crashed-p26:2",
        actionLabel: "deployVersion",
      });
      if (lease2.ok) {
        await lockStub.fenceWorkerMutationUnknownOutcome(
          lease2.leaseId,
          "crashed-p26:2",
          "deployVersion",
          "Pass 26 test unknown outcome F2",
        );
      }
      await gkA.markActionPendingForRestartTest(firstActionId);
      let ownRetryWithNewerFenceErr: string | null = null;
      try {
        await gkA.applyAction(firstActionId, gitCache);
      } catch (err) {
        ownRetryWithNewerFenceErr = err instanceof Error ? err.message : String(err);
      }
      const newerFenceStillActive =
        (await lockStub.readWorkerMutationUnknownOutcome())?.fenceId === (lease2.ok ? lease2.leaseId : "");
      return {
        ownRetryErr,
        otherActionErr,
        ownRetryWithNewerFenceErr,
        newerFenceStillActive,
      };
    });
  }

  /** Pass 28 Findings 1 & 3: staging drift redacts version UUIDs, and listVersions paginates staged + live within perPage without skipping live entries. */
  async runPass28RegressionsScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const workerName = `${ids.scriptName}-p28`;
    const workerId = "worker-uuid-p28";
    const v1 = "00000001-0001-4000-8000-000000000028";
    const v2 = "00000002-0002-4000-8000-000000000028";
    const v3 = "00000003-0003-4000-8000-000000000028";
    const liveVersions = [
      { id: v1, number: 1, created_on: "2026-01-15T00:00:03Z" },
      { id: v2, number: 2, created_on: "2026-01-15T00:00:02Z" },
      { id: v3, number: 3, created_on: "2026-01-15T00:00:01Z" },
    ];
    let versionChecks = 0;
    const driftWorker = baseMockWorker(workerName, {
      workerId,
      versions: liveVersions,
      onGetVersions: async (ctx, isModern) => {
        if (isModern) return undefined;
        versionChecks += 1;
        // First read (page=1, per_page=1) sees v1; post-settings re-check sees v2 to simulate concurrent drift
        const list = versionChecks >= 2 ? [liveVersions[1]!, liveVersions[2]!] : liveVersions;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const start = (page - 1) * perPage;
        return cfOk({ items: list.slice(start, start + perPage) });
      },
    });
    const gkDrift = this.#workerGatekeeper("workers-p28-drift", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: workerName,
      workerId,
    });
    const stagingDriftErr = await withMockWorkers({ workers: [driftWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkDrift, queue, async (s) => {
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

    const pageWorkerName = `${ids.scriptName}-p28-page`;
    const pageWorker = baseMockWorker(pageWorkerName, {
      workerId: "worker-uuid-p28-page",
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: liveVersions,
      versionDetails: {
        [v1]: { id: v1, number: 3, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      },
      onGetVersions: async (ctx, isModern) => {
        if (isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const start = (page - 1) * perPage;
        return cfOk({ items: liveVersions.slice(start, start + perPage) });
      },
    });
    const gkPage = this.#workerGatekeeper("workers-p28-page", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: pageWorkerName,
      workerId: "worker-uuid-p28-page",
    });
    const pagination = await withMockWorkers({ workers: [pageWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkPage, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const p1s1 = (await s.listVersions({ page: 1, perPage: 1 })).map((x) => x.id);
        const p2s1 = (await s.listVersions({ page: 2, perPage: 1 })).map((x) => x.id);
        const p3s1 = (await s.listVersions({ page: 3, perPage: 1 })).map((x) => x.id);
        const p4s1 = (await s.listVersions({ page: 4, perPage: 1 })).map((x) => x.id);
        const p5s1 = (await s.listVersions({ page: 5, perPage: 1 })).map((x) => x.id);
        const p1s2 = (await s.listVersions({ page: 1, perPage: 2 })).map((x) => x.id);
        const p2s2 = (await s.listVersions({ page: 2, perPage: 2 })).map((x) => x.id);
        const p3s2 = (await s.listVersions({ page: 3, perPage: 2 })).map((x) => x.id);
        const nonDeployable = (await s.listVersions({ deployable: false, page: 1, perPage: 2 })).map((x) => x.id);
        const nonDeployableP2 = (await s.listVersions({ deployable: false, page: 2, perPage: 2 })).map((x) => x.id);
        return { provId: up.versionId, p1s1, p2s1, p3s1, p4s1, p5s1, p1s2, p2s2, p3s2, nonDeployable, nonDeployableP2 };
      });
    });
    return { stagingDriftErr, v1, v2, v3, pagination };
  }

  /** Pass 30 Findings 1 & 3: deployVersion succeeds when an in-flight upload handle is already bound (without shrinking the 100-version deployable window), and legacy reads do not nest pinned-identity checks. */
  async runPass30RegressionsScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    // Finding 1: 100 live versions including the newly uploaded provider UUID `vNew` and 100th version `v100`
    const vNew = "00000000-0000-4000-8000-000000000030";
    const live100 = [
      { id: vNew, number: 101, created_on: "2026-01-20T00:00:00Z" },
      ...Array.from({ length: 99 }, (_, i) => ({
        id: `00000030-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        number: 100 - i,
        created_on: `2026-01-19T00:${String(Math.floor((99 - i) / 60)).padStart(2, "0")}:${String((99 - i) % 60).padStart(2, "0")}Z`,
      })),
    ];
    const v100 = live100[99]!.id;
    const w1Name = `${ids.scriptName}-p30-f1`;
    const w1 = baseMockWorker(w1Name, {
      workerId: "worker-uuid-p30-f1",
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: live100,
      onGetVersions: async (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "100");
        const start = (page - 1) * perPage;
        const slice = live100.slice(start, start + perPage);
        return cfOk(isModern ? slice : { items: slice });
      },
      versionDetails: {
        [vNew]: { id: vNew, number: 101, compatibility_date: "2026-01-15", bindings: [] },
        [v100]: { id: v100, number: 1, compatibility_date: "2026-01-15", bindings: [] },
      },
    });
    const gk1 = this.#workerGatekeeper("workers-p30-f1", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: w1Name,
      workerId: "worker-uuid-p30-f1",
    });
    const deployResult = await withMockWorkers({ workers: [w1] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk1, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const uploadActionId = queue.actions.at(-1)!.id;
        await gk1.simulateBoundInFlightUploadForWindowTest(uploadActionId, up.versionId, vNew);
        // Pass 33 Finding 3: listVersions must deduplicate the resolved provisional UUID before trimming the 100-version window
        const listedDeployable = await s.listVersions({ deployable: true });
        const listedPage1 = await s.listVersions({ page: 1, perPage: 100 });
        const listedPage1Small = await s.listVersions({ page: 1, perPage: 2 });
        const listedPage2Small = await s.listVersions({ page: 2, perPage: 2 });
        const resolvedDetail = await s.getVersion(up.versionId);
        const resolvedDetailSubresources = [...(queue.observations.at(-1)?.subresources ?? [])];
        // Must both pass pending-mutation check for the claimed upload AND keep v100 in the 100-version window
        const deployed = await s.deployVersion({
          versions: [
            { versionId: up.versionId, percentage: 50 },
            { versionId: v100, percentage: 50 },
          ],
        });
        return {
          provId: up.versionId,
          vNew,
          v100,
          v2: live100[1]!.id,
          v3: live100[2]!.id,
          v4: live100[3]!.id,
          deployedVersions: deployed.versions,
          listedDeployableIds: listedDeployable.map((v) => v.id),
          listedPage1Ids: listedPage1.map((v) => v.id),
          listedPage1SmallIds: listedPage1Small.map((v) => v.id),
          listedPage2SmallIds: listedPage2Small.map((v) => v.id),
          resolvedDetail: { id: resolvedDetail.id, number: resolvedDetail.number },
          resolvedDetailSubresources,
        };
      });
    });

    // Finding 3: single before-and-after pinned-identity check per legacy request (no nested wrappers)
    const w3Name = `${ids.scriptName}-p30-f3`;
    const w3Id = "worker-uuid-p30-f3";
    const w3Versions = [
      { id: "00000031-0000-4000-8000-000000000001", number: 3, created_on: "2026-01-15T00:00:03Z" },
      { id: "00000031-0000-4000-8000-000000000002", number: 2, created_on: "2026-01-15T00:00:02Z" },
      { id: "00000031-0000-4000-8000-000000000003", number: 1, created_on: "2026-01-15T00:00:01Z" },
    ];
    let identityChecks = 0;
    let legacyVersionReads = 0;
    let legacySettingsReads = 0;
    const w3 = baseMockWorker(w3Name, {
      workerId: w3Id,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: w3Versions,
      versionDetails: {
        [w3Versions[0]!.id]: {
          id: w3Versions[0]!.id,
          number: 2,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [],
        },
      },
      onGetWorker: async () => {
        identityChecks += 1;
        return cfOk({ id: w3Id, name: w3Name, subdomain: { enabled: false, previews_enabled: false } });
      },
      onGetVersions: async (ctx, isModern) => {
        if (isModern) return undefined;
        legacyVersionReads += 1;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const start = (page - 1) * perPage;
        const slice = w3Versions.slice(start, start + perPage);
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { items: slice },
          result_info: {
            page,
            per_page: perPage,
            count: slice.length,
            total_count: w3Versions.length,
            total_pages: Math.ceil(w3Versions.length / perPage),
          },
        });
      },
      onGetSettings: async () => {
        legacySettingsReads += 1;
        return undefined;
      },
    });
    const gk3 = this.#workerGatekeeper("workers-p30-f3", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: w3Name,
      workerId: w3Id,
    });
    const requestCounts = await withMockWorkers({ workers: [w3] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk3, queue, async (s) => {
        identityChecks = 0;
        legacySettingsReads = 0;
        await s.getSettings();
        const getSettingsCounts = { identityChecks, legacySettingsReads };

        identityChecks = 0;
        legacyVersionReads = 0;
        await s.listVersions({ page: 1, perPage: 2 });
        const singlePageCounts = { identityChecks, legacyVersionReads };

        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        identityChecks = 0;
        legacyVersionReads = 0;
        const p2 = await s.listVersions({ page: 2, perPage: 2 });
        const twoPageCounts = { identityChecks, legacyVersionReads, count: p2.length };
        return { getSettingsCounts, singlePageCounts, twoPageCounts };
      });
    });

    return { deployResult, requestCounts };
  }

  /** Pass 32 / Pass 33 Finding 1: mint a real Worker binding via `getGatekeeperClassFor` into a persisted facet. */
  async mintPass32WorkerBinding(
    facetName: string,
    userObjectId: string,
    ids: { accountId: string; scriptName: string; workerId: string; access?: "read" | "edit" | "admin" },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const worker = baseMockWorker(ids.scriptName, { workerId: ids.workerId });
    return await withMockWorkers({ workers: [worker] }, async () => {
      const user = exports.TestUser({ props: { userObjectId } });
      const resolved = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.scriptName, ids.access),
      );
      const facet = this.ctx.facets.get(facetName, () => ({
        class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }));
      const desc = await facet.describe();
      (resolved as unknown as Disposable)[Symbol.dispose]?.();
      return { url: desc.url, tsType: desc.tsType, snippet: desc.snippet };
    });
  }

  /** Pass 68 Finding 1: attempt minting a Worker binding and return error text without propagating DO rejections. */
  async tryMintPass32WorkerBinding(
    facetName: string,
    userObjectId: string,
    ids: { accountId: string; scriptName: string; workerId: string; access?: "read" | "edit" | "admin" },
  ): Promise<{ ok: true; url: string; tsType: string; snippet: string } | { ok: false; error: string }> {
    try {
      const minted = await this.mintPass32WorkerBinding(facetName, userObjectId, ids);
      return { ok: true, ...minted };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }


  /** Pass 32 Finding 1: exercise an already-minted real binding facet or a legacy omitted-`access` facet. */
  async exercisePass32WorkerBinding(
    facetName: string,
    props: {
      userObjectId: string;
      accountId: string;
      scriptName: string;
      workerId: string;
      legacyOmittedAccess?: boolean;
    },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const mutations: string[] = [];
    const worker = baseMockWorker(props.scriptName, {
      workerId: props.workerId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onPostVersions: async () => {
        mutations.push("upload");
        return cfOk({ id: V2_UUID, number: 2 });
      },
      onPostDeployments: async () => {
        mutations.push("deploy");
        return cfOk({
          id: "00000000-0000-4000-8000-000000000099",
          versions: [{ version_id: V1_UUID, percentage: 100 }],
        });
      },
      onPostSubdomain: async () => {
        mutations.push("subdomain");
        return cfOk({ enabled: false, previews_enabled: false });
      },
      onDeleteScript: async () => {
        mutations.push("delete");
        return cfOk({ id: props.workerId });
      },
    });
    const gk = props.legacyOmittedAccess
      ? this.ctx.facets.get<TestInspectableWorkerScriptGatekeeper>(facetName, () => ({
          class: exports.TestInspectableWorkerScriptGatekeeper({
            props: {
              userObjectId: props.userObjectId,
              accountId: props.accountId,
              scriptName: props.scriptName,
              workerId: props.workerId,
            },
          }),
        }))
      : this.ctx.facets.get<TestInspectableWorkerScriptGatekeeper>(facetName, () => {
          throw new Error(`Expected facet "${facetName}" to be pre-minted`);
        });
    return await withMockWorkers({ workers: [worker] }, async () => {
      const desc = await gk.describe();
      const autoApprovable = (await gk.getAutoApprovableActions()).map((k) => k.tag);
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(
        gk,
        queue,
        async (s) => {
          const settings = await s.getSettings();
          const tryOp = async (fn: () => Promise<unknown>): Promise<string | null> => {
            const beforeCount = queue.actions.length;
            try {
              await fn();
              if (queue.actions.length > beforeCount) {
                const staged = queue.actions.at(-1)!;
          await gk.applyAction(
            staged.id,
            new RpcStub(new TestGitCache()) as unknown as GitCache,
          );
              }
              return null;
            } catch (err) {
              return err instanceof Error ? err.message : String(err);
            }
          };
          const uploadErr = await tryOp(() =>
            s.uploadVersion({
              mainModule: "index.js",
              modules: [{ filename: "index.js", content: "export default {};" }],
            }),
          );
          const deployErr = await tryOp(() =>
            s.deployVersion({ versions: [{ versionId: V1_UUID, percentage: 100 }] }),
          );
          const subdomainErr = await tryOp(() => s.setSubdomain({ enabled: false }));
          const rollbackErr = await tryOp(() => s.rollbackDeployment({ versionId: V1_UUID }));
          const deleteErr = await tryOp(() => s.deleteScript());
          return {
            tsType: desc.tsType,
            snippet: desc.snippet,
            autoApprovable,
            readOk: settings.scriptName === props.scriptName,
            uploadErr,
            deployErr,
            subdomainErr,
            rollbackErr,
            deleteErr,
            mutations,
          };
        },
      );
    });
  }

  /**
   * Pass 34 Finding 1: Keep mutation fence when live Cloudflare state still shows the old baseline
   * (indeterminate), across deployVersion, setSubdomain, deleteScript, and uploadVersion; clear via
   * reconcileUnknownOutcome ONLY when live state proves the mutation took effect, or via explicit
   * operator-approved clearUnknownOutcomeFence.
   */
  async runPass34IndeterminateFenceScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const workerId = "77777777-7777-4777-8777-777777777734";
    const scriptName = `${ids.scriptName}-p34-fence`;
    const gk = this.#workerGatekeeper("workers-pass34-fence", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId,
      access: "admin",
    });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const queue = new RecordingApprovalQueue();

    let deployPosts = 0;
    let failDeployOnce = true;
    let subdomainLive: { enabled: boolean; previews_enabled?: boolean } = { enabled: true, previews_enabled: true };
    let failSubdomainCount = 1;
    let failSubdomainRead = false;
    let scriptDeleted = false;
    let failDeleteOnce = true;
    let uploadVersionLanded = false;
    let failUploadOnce = true;

    const worker = baseMockWorker(scriptName, {
      workerId,
      settings: { compatibility_date: "2026-01-15", compatibility_flags: ["nodejs_compat"], usage_model: "standard", bindings: [] },
      versions: [
        { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
        { id: V2_UUID, number: 2, created_on: "2026-01-15T00:05:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID, number: 1, main_module: "index.js", compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat"], usage_model: "standard", handlers: ["fetch"], bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
        [V2_UUID]: {
          id: V2_UUID, number: 2, main_module: "index.js", compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat"], usage_model: "standard", handlers: ["fetch"], bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      onGetWorker: async () =>
        scriptDeleted
          ? cfNotFound("Worker not found")
          : cfOk({ id: workerId, name: scriptName, ...(failSubdomainRead ? {} : { subdomain: subdomainLive }) }),
      onGetDeployments: async () =>
        cfOk({
          deployments: [
            { id: "dep-p34-old", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] },
          ],
        }),
      onPostDeployments: async () => {
        deployPosts += 1;
        if (failDeployOnce) {
          failDeployOnce = false;
          return cfErr(504, "Gateway Timeout after deploy dispatch", 10000);
        }
        return cfOk({
          id: `34343434-3434-4343-8343-${String(deployPosts).padStart(12, "0")}`,
          created_on: "2026-01-15T00:10:00Z",
          versions: [{ version_id: V2_UUID, percentage: 100 }],
        });
      },
      onGetSubdomain: async () =>
        failSubdomainRead ? cfErr(503, "Subdomain read unavailable", 10000) : cfOk(subdomainLive),
      onPostSubdomain: async () => {
        if (failSubdomainCount > 0) {
          failSubdomainCount -= 1;
          return cfErr(504, "Gateway Timeout after subdomain dispatch", 10000);
        }
        return cfOk({ enabled: false, previews_enabled: false });
      },
      onGetVersions: async (ctx, isModern) => {
        const list = uploadVersionLanded
          ? [
              { id: "33333333-3333-4333-8333-333333333333", number: 3, created_on: "2026-01-15T00:12:00Z" },
              { id: V2_UUID, number: 2, created_on: "2026-01-15T00:05:00Z" },
              { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
            ]
          : [
              { id: V2_UUID, number: 2, created_on: "2026-01-15T00:05:00Z" },
              { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
            ];
        const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
        const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
        const slice = list.slice((page - 1) * perPage, page * perPage);
        return cfOk(isModern ? slice : { items: slice });
      },
      onPostVersions: async () => {
        if (failUploadOnce) {
          failUploadOnce = false;
          return cfErr(504, "Gateway Timeout after upload dispatch", 10000);
        }
        return cfOk({ id: "33333333-3333-4333-8333-333333333333", number: 3 });
      },
      onDeleteScript: async () => {
        if (failDeleteOnce) {
          failDeleteOnce = false;
          return cfErr(504, "Gateway Timeout after delete dispatch", 10000);
        }
        return cfOk({ id: workerId });
      },
    });

    const tryApply = async (actionId: number): Promise<string | null> => {
      try {
        await gk.applyAction(actionId, gitCache);
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };

    return await withMockWorkers({ workers: [worker] }, async () => {
      const tryReconcileSession = async (): Promise<{ err: string | null; queued: number }> => {
        const before = queue.actions.length;
        const err = await openWorkerSession(gk, queue, async (s) => {
          try {
            await s.reconcileUnknownOutcome();
            return null;
          } catch (e) {
            return e instanceof Error ? e.message : String(e);
          }
        });
        return { err, queued: queue.actions.length - before };
      };

      // 1. deployVersion times out -> reconcileUnknownOutcome directs to clearUnknownOutcomeFence without queuing an approval,
      // second deploy stays blocked, and immediate clearUnknownOutcomeFence (without rejecting anything) unblocks.
      const deploy1Id = await openWorkerSession(gk, queue, async (s) => {
        await s.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queue.actions.at(-1)!.id;
      });
      await tryApply(deploy1Id);
      await gk.rejectAction(deploy1Id);

      const deployRec = await tryReconcileSession();
      const deployIndetReconcileErr = deployRec.err;

      const deploy2BlockedId = await openWorkerSession(gk, queue, async (s) => {
        await s.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queue.actions.at(-1)!.id;
      });
      const deployStillFencedErr = await tryApply(deploy2BlockedId);
      const deployPostsWhileFenced = deployPosts;
      await gk.rejectAction(deploy2BlockedId);

      // Call reconcileUnknownOutcome and clearUnknownOutcomeFence in the SAME session to verify reconcile does not leave a pending action blocking clearUnknownOutcomeFence.
      const { sameSessionReconcileErr, clearCard } = await openWorkerSession(gk, queue, async (s) => {
        let recErr: string | null = null;
        try { await s.reconcileUnknownOutcome(); } catch (e) { recErr = e instanceof Error ? e.message : String(e); }
        await s.clearUnknownOutcomeFence();
        return { sameSessionReconcileErr: recErr, clearCard: queue.actions.at(-1)! };
      });
      const clearFenceErr = await tryApply(clearCard.id);

      const deploy2OkId = await openWorkerSession(gk, queue, async (s) => {
        await s.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        return queue.actions.at(-1)!.id;
      });
      const deployAfterClearErr = await tryApply(deploy2OkId);
      const deployPostsAfterClear = deployPosts;

      // 1b. rollbackDeployment times out -> reconcileUnknownOutcome directs to clearUnknownOutcomeFence without queuing an approval, then immediate clearUnknownOutcomeFence clears.
      failDeployOnce = true;
      const rollbackId = await openWorkerSession(gk, queue, async (s) => {
        await s.rollbackDeployment({ versionId: V1_UUID });
        return queue.actions.at(-1)!.id;
      });
      await tryApply(rollbackId);
      await gk.rejectAction(rollbackId);
      const rollbackRec = await tryReconcileSession();
      const rollbackClearId = await openWorkerSession(gk, queue, async (s) => {
        await s.clearUnknownOutcomeFence();
        return queue.actions.at(-1)!.id;
      });
      const rollbackClearErr = await tryApply(rollbackClearId);

      // 2. setSubdomain times out -> reconcileUnknownOutcome directs to clearUnknownOutcomeFence without queuing an approval (even after live booleans match).
      const subId = await openWorkerSession(gk, queue, async (s) => {
        await s.setSubdomain({ enabled: false, previewsEnabled: false });
        return queue.actions.at(-1)!.id;
      });
      await tryApply(subId);
      await gk.rejectAction(subId);

      const subRec1 = await tryReconcileSession();
      const subIndetReconcileErr = subRec1.err;

      subdomainLive = { enabled: false, previews_enabled: false };
      const subRec2 = await tryReconcileSession();
      const subProvenReconcileErr = subRec2.err;
      const subClearId = await openWorkerSession(gk, queue, async (s) => {
        await s.clearUnknownOutcomeFence();
        return queue.actions.at(-1)!.id;
      });
      const subClearErr = await tryApply(subClearId);

      // 2b. Pass 35 Finding 2: setSubdomain times out while live subdomain state is unreadable/indeterminate ->
      // reconcileUnknownOutcome directs to clearUnknownOutcomeFence without queuing, and operator-approved clearUnknownOutcomeFence still clears without live subdomain read.
      subdomainLive = { enabled: true, previews_enabled: true };
      failSubdomainCount = 1;
      const subUnreadableId = await openWorkerSession(gk, queue, async (s) => {
        await s.setSubdomain({ enabled: false, previewsEnabled: false });
        return queue.actions.at(-1)!.id;
      });
      await tryApply(subUnreadableId);
      await gk.rejectAction(subUnreadableId);
      failSubdomainRead = true;

      const subUnreadableRec = await tryReconcileSession();
      const subUnreadableReconcileErr = subUnreadableRec.err;

      const subUnreadableClearId = await openWorkerSession(gk, queue, async (s) => {
        await s.clearUnknownOutcomeFence();
        return queue.actions.at(-1)!.id;
      });
      const subUnreadableClearErr = await tryApply(subUnreadableClearId);
      failSubdomainRead = false;
      subdomainLive = { enabled: false, previews_enabled: false };

      // 3. Pass 35 Finding 1 / Pass 48 Finding 2: uploadVersion times out -> reconcileUnknownOutcome directs to clearUnknownOutcomeFence without queuing, even when an unrelated newer version appears.
      const upId = await openWorkerSession(gk, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        return queue.actions.at(-1)!.id;
      });
      await tryApply(upId);
      await gk.rejectAction(upId);

      const upRec1 = await tryReconcileSession();
      const uploadIndetReconcileErr = upRec1.err;

      uploadVersionLanded = true;
      const upRec2 = await tryReconcileSession();
      const uploadUnrelatedVersionReconcileErr = upRec2.err;

      const upClearId = await openWorkerSession(gk, queue, async (s) => {
        await s.clearUnknownOutcomeFence();
        return queue.actions.at(-1)!.id;
      });
      const uploadClearErr = await tryApply(upClearId);

      // 4. deleteScript times out while script still readable -> reconcile keeps fence until 404 proves deletion
      const delId = await openWorkerSession(gk, queue, async (s) => {
        await s.deleteScript();
        return queue.actions.at(-1)!.id;
      });
      await tryApply(delId);
      await gk.rejectAction(delId);

      const delRec1Id = await openWorkerSession(gk, queue, async (s) => {
        await s.reconcileUnknownOutcome();
        return queue.actions.at(-1)!.id;
      });
      const deleteIndetReconcileErr = await tryApply(delRec1Id);

      // Pass 37 Finding 2: indeterminate reconcile keeps the same approval card pending & retryable;
      // once Cloudflare returns 404 confirming deletion, retrying the SAME delRec1Id succeeds and clears the fence.
      scriptDeleted = true;
      const deleteProvenReconcileErr = await tryApply(delRec1Id);

      return {
        deployIndetReconcileErr,
        deployReconcileQueued: deployRec.queued,
        sameSessionReconcileErr,
        deployStillFencedErr,
        deployPostsWhileFenced,
        clearCardTag: clearCard.description.actionKind?.tag,
        clearCardAutoApprovable: clearCard.description.autoApprovable,
        clearCardAwaitDecision: clearCard.description.awaitDecision,
        clearFenceErr,
        deployAfterClearErr,
        deployPostsAfterClear,
        rollbackReconcileErr: rollbackRec.err,
        rollbackReconcileQueued: rollbackRec.queued,
        rollbackClearErr,
        subIndetReconcileErr,
        subProvenReconcileErr,
        subReconcileQueued: subRec1.queued + subRec2.queued + subUnreadableRec.queued,
        subClearErr,
        subUnreadableReconcileErr,
        subUnreadableClearErr,
        uploadIndetReconcileErr,
        uploadUnrelatedVersionReconcileErr,
        uploadReconcileQueued: upRec1.queued + upRec2.queued,
        uploadClearErr,
        deleteIndetReconcileErr,
        deleteProvenReconcileErr,
      };
    });
  }

  /**
   * Pass 36 Finding 1 & 3:
   * - Worker creation rejects underscore names (`demo_worker`) at createResource
   * - Default creation mints `edit` binding (uploads work, deleteScript blocked; replay rejects access mismatch)
   * - Explicit `?access=read` mints read-only binding (getSettings works, uploadVersion blocked)
   * - Explicit `?access=admin` mints admin binding (deleteScript works; replay succeeds with matching access)
   */
  async runPass36WorkerCreationAccessScenario(
    adminUserId: string,
    ids: { accountId: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const vendor = exports.TestVendor;
    const adminVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: adminUserId } });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

    let underscoreNameErr: string | null = null;
    const workerResourceId = WORKER_SCRIPT_RESOURCE.id ?? "worker-script";
    try {
      await vendor.createResource(workerResourceId, "demo_worker");
    } catch (err) {
      underscoreNameErr = err instanceof Error ? err.message : String(err);
    }

    const createRes = await vendor.createResource(workerResourceId, "p36-default-edit");
    const pendingFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      "p36-create-default-edit",
      () => ({
        class: createRes.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (createRes as unknown as Disposable)[Symbol.dispose]?.();

    const workerId = "worker-id-p36-default-edit";
    let deleted = false;
    const configUrl = workerAccountUrl(ids.accountId);
    const worker = baseMockWorker("p36-default-edit", {
      workerId,
      versions: [],
      onPostVersions: async (ctx) => {
        if (ctx.pathname.endsWith(`/workers/workers/${workerId}/versions`)) {
          return cfOk({ id: V1_UUID, number: 1 });
        }
        return cfNotFound();
      },
      onDeleteScript: async () => {
        deleted = true;
        return cfOk(null);
      },
    });
    const defaultEdit = await withMockWorkers({
      workers: [worker],
      fallback: async (ctx) => {
        if (ctx.req.method === "POST" && ctx.pathname === `/client/v4/accounts/${ids.accountId}/workers/workers`) {
          return cfOk({ id: workerId, name: "p36-default-edit" });
        }
        return cfNotFound();
      },
    }, async () => {
      const pendingDesc = await pendingFacet.describe();
      // Pass 76 Finding 1: non-"edit" creation URLs are rejected so creation never alters the pending interface.
      let readOverrideErr: string | null = null;
      try {
        await pendingFacet.applyCreation(
          adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          `${configUrl}?access=read`,
        );
      } catch (err) {
        readOverrideErr = err instanceof Error ? err.message : String(err);
      }
      let adminOverrideErr: string | null = null;
      try {
        await pendingFacet.applyCreation(
          adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          `${configUrl}?access=admin`,
        );
      } catch (err) {
        adminOverrideErr = err instanceof Error ? err.message : String(err);
      }

      const applied = await pendingFacet.applyCreation(
        adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
        configUrl,
      );
      const appliedResourceUrl = applied.resourceUrl;
      const replay = await pendingFacet.applyCreation(
        adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
        configUrl,
      );
      (replay as unknown as Disposable)[Symbol.dispose]?.();

      let mismatchReplayErr: string | null = null;
      try {
        const badReplay = await pendingFacet.applyCreation(
          adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          workerAccountUrl("ffffffffffffffffffffffffffffffff"),
        );
        (badReplay as unknown as Disposable)[Symbol.dispose]?.();
      } catch (err) {
        mismatchReplayErr = err instanceof Error ? err.message : String(err);
      }

      const boundFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        "p36-bound-default-edit",
        () => ({
          class: applied.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
        }),
      );
      const boundDesc = await boundFacet.describe();
      (applied as unknown as Disposable)[Symbol.dispose]?.();

      const queue = new RecordingApprovalQueue();
      const tryApply = async (actionId: number): Promise<string | null> => {
        try {
          await boundFacet.applyAction(actionId, gitCache);
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      };

      const settingsOk = await openWorkerSession(boundFacet, queue, async (s) => {
        const settings = await s.getSettings();
        return typeof settings === "object" && settings !== null;
      });

      let uploadErr: string | null = null;
      try {
        const uploadId = await openWorkerSession(boundFacet, queue, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
          return queue.actions.at(-1)!.id;
        });
        uploadErr = await tryApply(uploadId);
        if (uploadErr) await boundFacet.rejectAction(uploadId);
      } catch (err) {
        uploadErr = err instanceof Error ? err.message : String(err);
      }

      let deleteErr: string | null = null;
      try {
        const delId = await openWorkerSession(boundFacet, queue, async (s) => {
          await s.deleteScript();
          return queue.actions.at(-1)!.id;
        });
        deleteErr = await tryApply(delId);
        if (deleteErr) await boundFacet.rejectAction(delId);
      } catch (err) {
        deleteErr = err instanceof Error ? err.message : String(err);
      }

      return {
        pendingTsType: pendingDesc.tsType,
        boundTsType: boundDesc.tsType,
        resourceUrl: appliedResourceUrl,
        readOverrideErr,
        adminOverrideErr,
        mismatchReplayErr,
        settingsOk,
        uploadErr,
        deleteErr,
        deleted,
      };
    });

    return { underscoreNameErr, defaultEdit };
  }

  /**
   * Pass 36 Finding 2: seed an active deleteScript unknown-outcome fence.
   */
  async runPass36SeedDeleteFence(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const workerId = "77777777-7777-4777-8777-777777777736";
    const scriptName = `${ids.scriptName}-p36-clear`;
    const gk = this.#workerGatekeeper("workers-p36-clear", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId,
      access: "admin",
    });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const queue = new RecordingApprovalQueue();
    const worker = baseMockWorker(scriptName, {
      workerId,
      versions: [],
      onDeleteScript: async () => cfErr(504, "Gateway Timeout after delete dispatch", 10000),
    });

    return await withMockWorkers({
      workers: [worker],
    }, async () => {
      const delId = await openWorkerSession(gk, queue, async (s) => {
        await s.deleteScript();
        return queue.actions.at(-1)!.id;
      });
      let deleteErr: string | null = null;
      try {
        await gk.applyAction(delId, gitCache);
      } catch (err) {
        deleteErr = err instanceof Error ? err.message : String(err);
      }
      await gk.rejectAction(delId);
      return { deleteErr };
    });
  }

  /**
   * Pass 36 Finding 2: attempt clearUnknownOutcomeFence with expired access token
   * so token refresh is forced before clearing the lock.
   */
  async runPass36AttemptClearFence(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
    mode: "narrowed" | "refresh_error" | "admin" | "iam_revoked" | "worker_mismatch" | "retry_401_ok",
  ) {
    const workerId = "77777777-7777-4777-8777-777777777736";
    const scriptName = `${ids.scriptName}-p36-clear`;
    const gk = this.#workerGatekeeper("workers-p36-clear", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId,
      access: "admin",
    });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const queue = new RecordingApprovalQueue();
    let refreshCalls = 0;
    let workerApiCalls = 0;

    return await withMockFetch(
      async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          refreshCalls += 1;
          if (mode === "refresh_error") {
            return cfErr(500, "OAuth refresh failed", 10000);
          }
          const scope = mode === "narrowed"
            ? "offline_access workers-scripts.metadata_read workers-scripts.edit"
            : "offline_access workers-scripts.metadata_read workers-scripts.edit workers-scripts.admin";
          return Response.json({
            access_token: `refreshed-${mode}`,
            refresh_token: `refresh-${mode}`,
            expires_in: 3600,
            scope,
          });
        }
        workerApiCalls += 1;
        if (url.includes(`/accounts/${ids.accountId}/workers/workers/${workerId}`)) {
          if (mode === "iam_revoked") return cfErr(403, "Forbidden: Worker IAM access revoked", 10000);
          if (mode === "worker_mismatch") return cfOk({ id: workerId, name: `${scriptName}-other` });
          if (mode === "retry_401_ok" && workerApiCalls === 1) return cfErr(401, "Invalid access token", 10000);
          return cfOk({ id: workerId, name: scriptName });
        }
        return cfErr(500, "Unexpected Worker API call during clearUnknownOutcomeFence", 10000);
      },
      async () => {
        let clearId: number | null = null;
        let clearErr: string | null = null;
        try {
          clearId = await openWorkerSession(gk, queue, async (s) => {
            await s.clearUnknownOutcomeFence();
            return queue.actions.at(-1)!.id;
          });
          await gk.applyAction(clearId, gitCache);
        } catch (err) {
          clearErr = err instanceof Error ? err.message : String(err);
        }
        if (clearErr && clearId !== null) await gk.rejectAction(clearId);

        const fencePresent = Boolean(await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, workerId));
        return { clearErr, fencePresent, refreshCalls, workerApiCalls, queuedCount: queue.actions.length };
      },
    );
  }

  /**
   * Pass 38 regression scenarios:
   * - Finding 1: Pinned Worker with modern `assets.config` and NO `assets` binding (and legacy settings omitting `assets`)
   *   still preserves `keep_assets: true` on code-only uploadVersion (and requires manual approval since Pass 88 because keep_assets does not preserve _headers/_redirects).
   * - Finding 2: `reconcileUnknownOutcome` and `clearUnknownOutcomeFence` authorize observation before reading the shared
   *   unknown-outcome fence, preventing unapproved callers from probing cross-binding fence status.
   */
  async runPass38RegressionsScenario(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

    // Finding 1: pinned Worker with modern `assets.config` and NO `assets` binding
    const assetsWorkerId = "77777777-7777-4777-8777-777777777738";
    const assetsScriptName = `${ids.scriptName}-p38-unbound-assets`;
    const gkAssets = this.#workerGatekeeper("workers-p38-unbound-assets", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: assetsScriptName,
      workerId: assetsWorkerId,
    });
    let uploadKeepAssets: boolean | null = null;
    const unboundAssetsWorker = baseMockWorker(assetsScriptName, {
      workerId: assetsWorkerId,
      // Legacy settings returns no `assets` field and no `assets` binding
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [{ name: "KV", type: "kv_namespace", namespace_id: "ns-1" }],
      },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          // Modern version reports unbound static assets via `assets.config` without any `type: "assets"` binding
          assets: { config: { not_found_handling: "single-page-application", html_handling: "auto-trailing-slash" } },
          bindings: [{ name: "KV", type: "kv_namespace", namespace_id: "ns-1" }],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        uploadKeepAssets = typeof parsed.metadata["keep_assets"] === "boolean" ? parsed.metadata["keep_assets"] : null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const assetsUpload = await withMockWorkers({ workers: [unboundAssetsWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const action = await openWorkerSession(gkAssets, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        return queue.actions.at(-1)!;
      });
      await gkAssets.applyAction(action.id, gitCache);
      return {
        autoApprovable: action.description.autoApprovable ?? false,
        uploadKeepAssets,
      };
    });

    // Finding 2: recovery calls must authorize observation before reading the shared unknown-outcome fence
    const fenceWorkerId = "77777777-7777-4777-8777-777777777838";
    const fenceScriptName = `${ids.scriptName}-p38-fence-auth`;
    const gkFacetA = this.#workerGatekeeper("workers-p38-fence-a", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: fenceScriptName,
      workerId: fenceWorkerId,
    });
    const gkFacetB = this.#workerGatekeeper("workers-p38-fence-b", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: fenceScriptName,
      workerId: fenceWorkerId,
    });
    const denyNoFence = new RecordingApprovalQueue("Observer access denied");
    const reconcileNoFenceDeniedErr = await openWorkerSession(gkFacetB, denyNoFence, async (s) => {
      try {
        await s.reconcileUnknownOutcome();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    const clearNoFenceDeniedErr = await openWorkerSession(gkFacetB, denyNoFence, async (s) => {
      try {
        await s.clearUnknownOutcomeFence();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });

    // Seed a cross-binding unknown-outcome fence via the shared mutation lock DO
    const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${fenceWorkerId.toLowerCase()}`);
    const lockStub = this.ctx.exports.UserAccount.get(lockId);
    const lease = await lockStub.acquireWorkerMutationLease(60_000, {
      ownerKey: "p38-facet-a",
      actionLabel: "deployVersion",
    });
    if (!lease.ok) throw new Error(`Expected Pass 38 lease to succeed: ${lease.reason}`);
    await lockStub.fenceWorkerMutationUnknownOutcome(
      lease.leaseId,
      "p38-facet-a",
      "deployVersion",
      "Pass 38 simulated ambiguous deploy",
    );

    const denyWithFence = new RecordingApprovalQueue("Observer access denied");
    const reconcileWithFenceDeniedErr = await openWorkerSession(gkFacetB, denyWithFence, async (s) => {
      try {
        await s.reconcileUnknownOutcome();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    const clearWithFenceDeniedErr = await openWorkerSession(gkFacetB, denyWithFence, async (s) => {
      try {
        await s.clearUnknownOutcomeFence();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });

    // Authorized caller gets observation recorded with canonical Worker subresource and submits explicit fence clear
    const allowQueue = new RecordingApprovalQueue();
    const authorizedReconcile = await openWorkerSession(gkFacetA, allowQueue, async (s) => {
      return await s.clearUnknownOutcomeFence();
    });
    const authorizedSubresources = allowQueue.observations.flatMap((o) => o.subresources ?? []);

    return {
      assetsUpload,
      reconcileNoFenceDeniedErr,
      clearNoFenceDeniedErr,
      reconcileWithFenceDeniedErr,
      clearWithFenceDeniedErr,
      noFenceDeniedActions: denyNoFence.actions.length,
      withFenceDeniedActions: denyWithFence.actions.length,
      authorizedReconcileStatus: authorizedReconcile.status,
      authorizedSubresources,
      expectedSubresource: `account/${ids.accountId}/worker/${fenceWorkerId}`,
    };
  }

  /**
   * Pass 39 regression scenarios:
   * - Finding 1: Admin-only uploadVersion (replacing/clearing live secrets) fences with
   *   `requiresAdmin: true`, so Editor-only bindings cannot reconcile or clear the fence.
   * - Finding 3: listVersions() deduplicates a pending upload that finishes and resolves
   *   its provisional handle while the live GET /versions request is in flight.
   */
  async runPass39RegressionsScenario(
    adminUserId: string,
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

    // Finding 1: Admin-only uploadVersion replacing a live secret times out -> unknown-outcome fence requires Admin
    const secretWorkerId = "77777777-7777-4777-8777-777777777939";
    const secretScriptName = `${ids.scriptName}-p39-secret-fence`;
    const gkAdmin = this.#workerGatekeeper("workers-p39-admin", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: secretScriptName,
      workerId: secretWorkerId,
      access: "admin",
    });
    const gkEditor = this.#workerGatekeeper("workers-p39-editor", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: secretScriptName,
      workerId: secretWorkerId,
      access: "edit",
    });
    const secretWorker = baseMockWorker(secretScriptName, {
      workerId: secretWorkerId,
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [{ name: "API_SECRET", type: "secret_text" }],
      },
      secrets: [{ name: "API_SECRET", type: "secret_text" }],
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [{ name: "API_SECRET", type: "secret_text" }],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async () => cfErr(504, "Gateway Timeout", 504),
    });
    const uploadTimedOutErr = await withMockWorkers({ workers: [secretWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const actionId = await openWorkerSession(gkAdmin, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: false,
          bindings: [],
        });
        return queue.actions.at(-1)!.id;
      });
      try {
        await gkAdmin.applyAction(actionId, gitCache);
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${secretWorkerId.toLowerCase()}`);
    const lockStub = this.ctx.exports.UserAccount.get(lockId);
    const fenceAfterUpload = await lockStub.readWorkerMutationUnknownOutcome();

    // Editor-only binding must be rejected on both reconcileUnknownOutcome and clearUnknownOutcomeFence
    const editorQueue = new RecordingApprovalQueue();
    const editorReconcileErr = await openWorkerSession(gkEditor, editorQueue, async (s) => {
      try {
        await s.reconcileUnknownOutcome();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });
    const editorClearErr = await openWorkerSession(gkEditor, editorQueue, async (s) => {
      try {
        await s.clearUnknownOutcomeFence();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    });

    // Admin binding can clear the admin-only upload fence (verifying live pinned Worker access)
    const adminClearQueue = new RecordingApprovalQueue();
    const adminClearActionId = await openWorkerSession(gkAdmin, adminClearQueue, async (s) => {
      await s.clearUnknownOutcomeFence();
      return adminClearQueue.actions.at(-1)!.id;
    });
    await withMockWorkers({ workers: [secretWorker] }, async () => {
      await gkAdmin.applyAction(adminClearActionId, gitCache);
    });
    const fenceAfterAdminClear = await lockStub.readWorkerMutationUnknownOutcome();

    // Also verify lease-expiry promotion preserves requiresAdmin: true
    const expiryWorkerId = "77777777-7777-4777-8777-777777777940";
    const expiryLockStub = this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${expiryWorkerId.toLowerCase()}`),
    );
    const acquiredExpiry = await expiryLockStub.acquireWorkerMutationLease(100, {
      ownerKey: "p39-expiry-admin",
      actionLabel: "uploadVersion",
      requiresAdmin: true,
    });
    await new Promise((r) => setTimeout(r, 150));
    const fenceAfterLeaseExpiry = await expiryLockStub.readWorkerMutationUnknownOutcome();

    // Finding 3: listVersions() deduplicates an upload that finishes mid-fetch
    const raceWorkerId = "77777777-7777-4777-8777-777777777941";
    const raceScriptName = `${ids.scriptName}-p39-list-race`;
    const gkRace = this.#workerGatekeeper("workers-p39-list-race", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: raceScriptName,
      workerId: raceWorkerId,
    });
    const liveVersions: Array<{ id: string; number: number; created_on: string }> = [
      { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
    ];
    let holdNextVersionsFetch = false;
    let versionsFetchEntered = false;
    let uploadResolved = false;
    const raceWorker = baseMockWorker(raceScriptName, {
      workerId: raceWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: liveVersions,
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async () => {
        liveVersions.unshift({ id: V2_UUID, number: 2, created_on: "2026-01-15T01:00:00Z" });
        return cfOk({ id: V2_UUID, number: 2 });
      },
      onGetVersions: async (_ctx, isModern) => {
        if (isModern) return undefined;
        if (holdNextVersionsFetch) {
          holdNextVersionsFetch = false;
          versionsFetchEntered = true;
          for (let attempt = 0; attempt < 400; attempt++) {
            if (uploadResolved) break;
            await new Promise((r) => setTimeout(r, 5));
          }
        }
        return cfOk({ items: [...liveVersions] });
      },
    });
    const raceRes = await withMockWorkers({ workers: [raceWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkRace, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        const uploadActionId = queue.actions.at(-1)!.id;
        // Start listVersions() while upload is still pending/unresolved; mock holds the HTTP response
        holdNextVersionsFetch = true;
        const listPromise = s.listVersions();
        for (let attempt = 0; attempt < 400; attempt++) {
          if (versionsFetchEntered) break;
          await new Promise((r) => setTimeout(r, 5));
        }
        // Resolve the upload while GET /versions is still in flight
        await gkRace.applyAction(uploadActionId, gitCache);
        uploadResolved = true;
        const listed = await listPromise;
        return {
          provisionalId: up.versionId,
          listedIds: listed.map((v) => v.id),
        };
      });
    });

    return {
      uploadTimedOutErr,
      fenceActionLabel: fenceAfterUpload?.actionLabel ?? null,
      fenceRequiresAdmin: fenceAfterUpload?.requiresAdmin ?? false,
      editorReconcileErr,
      editorClearErr,
      editorQueuedActions: editorQueue.actions.length,
      fenceClearedAfterAdmin: fenceAfterAdminClear === null,
      acquiredExpiryOk: acquiredExpiry.ok,
      expiryFenceRequiresAdmin: fenceAfterLeaseExpiry?.requiresAdmin ?? false,
      raceProvisionalId: raceRes.provisionalId,
      raceListedIds: raceRes.listedIds,
      v1Uuid: V1_UUID,
      v2Uuid: V2_UUID,
    };
  }

  /** Pass 41 Finding 1: Secrets Store bindings are included in the secret inventory at staging and apply. */
  async runPass41SecretsStoreScenario(
    adminUserId: string,
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const workerId = "77777777-7777-4777-8777-777777777942";
    const scriptName = `${ids.scriptName}-p41-secrets-store`;
    const gkEditor = this.#workerGatekeeper("workers-p41-editor", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName,
      workerId,
      access: "edit",
    });
    const gkAdmin = this.#workerGatekeeper("workers-p41-admin", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId,
      access: "admin",
    });
    const liveBindings: Array<Record<string, unknown>> = [
      { name: "STORE_TOKEN", type: "secrets_store_secret", store_id: "store-1", secret_name: "prod_token" },
    ];
    const storeWorker = baseMockWorker(scriptName, {
      workerId,
      // Pinned /secrets response omits secrets_store_secret bindings (only lists secret_text/secret_key)
      secrets: [],
      settings: { compatibility_date: "2026-01-15", bindings: liveBindings },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: liveBindings,
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: () => cfOk({ id: V2_UUID, number: 2 }),
    });
    return await withMockWorkers({ workers: [storeWorker] }, async () => {
      const detachQueue = new RecordingApprovalQueue();
      const editorDetachErr = await openWorkerSession(gkEditor, detachQueue, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            keepBindings: false,
          });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });

      const replaceQueue = new RecordingApprovalQueue();
      const editorReplaceErr = await openWorkerSession(gkEditor, replaceQueue, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            keepBindings: true,
            bindings: [{ name: "STORE_TOKEN", type: "plain_text", text: "override" }],
          });
          return null;
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      });

      // Editor binding can still stage an upload touching a non-secret binding; out-of-band addition of a new
      // secrets_store_secret binding before apply must fail closed on secret baseline drift.
      const driftQueue = new RecordingApprovalQueue();
      const driftActionId = await openWorkerSession(gkEditor, driftQueue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: true,
          bindings: [{ name: "OTHER_VAR", type: "plain_text", text: "safe" }],
        });
        return driftQueue.actions.at(-1)!.id;
      });
      liveBindings.push({ name: "SECOND_STORE_TOKEN", type: "secrets_store_secret", store_id: "store-2", secret_name: "other" });
      let driftApplyErr: string | null = null;
      try {
        await gkEditor.applyAction(driftActionId, gitCache);
      } catch (err) {
        driftApplyErr = err instanceof Error ? err.message : String(err);
      }

      // Admin binding can stage and apply an upload that detaches the Secrets Store binding
      const adminQueue = new RecordingApprovalQueue();
      const adminActionId = await openWorkerSession(gkAdmin, adminQueue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v3';" }],
          keepBindings: false,
        });
        return adminQueue.actions.at(-1)!.id;
      });
      let adminApplyErr: string | null = null;
      try {
        await gkAdmin.applyAction(adminActionId, gitCache);
      } catch (err) {
        adminApplyErr = err instanceof Error ? err.message : String(err);
      }

      return {
        editorDetachErr,
        detachQueuedActions: detachQueue.actions.length,
        editorReplaceErr,
        replaceQueuedActions: replaceQueue.actions.length,
        driftApplyErr,
        adminApplyErr,
      };
    });
  }

  /** Pass 42 Finding 1: Pinned code-only uploads require verified binding inventory from the pinned version (never fall back to stale /settings). */
  async runPass42BindingInventoryScenario(
    adminUserId: string,
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const workerId = "77777777-7777-4777-8777-777777777943";
    const scriptName = `${ids.scriptName}-p42-bindings`;
    const gkEditor = this.#workerGatekeeper("workers-p42-editor", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName,
      workerId,
      access: "edit",
    });
    const gkAdmin = this.#workerGatekeeper("workers-p42-admin", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId,
      access: "admin",
    });

    // Case 1: /settings returns stale KV binding list, while pinned modern version omits `bindings`
    // (simulating a stale /settings response when the latest version has an R2 binding absent from /settings).
    const staleOnlyWorker = baseMockWorker(scriptName, {
      workerId,
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [{ name: "STALE_KV", type: "kv_namespace", namespace_id: "kv-1" }],
      },
      secrets: [],
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          compatibility_date: "2026-01-15",
          main_module: "index.js",
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
          // Note: `bindings` intentionally omitted on the pinned modern version
        },
      },
    });

    const staleRes = await withMockWorkers({ workers: [staleOnlyWorker] }, async () => {
      const codeOnlyQueue = new RecordingApprovalQueue();
      let codeOnlyErr: string | null = null;
      await openWorkerSession(gkEditor, codeOnlyQueue, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
          });
        } catch (err) {
          codeOnlyErr = err instanceof Error ? err.message : String(err);
        }
      });

      // Explicit replacement (keepBindings: false) by Admin still stages (manual approval) without promising preservation
      const explicitQueue = new RecordingApprovalQueue();
      const explicitAuto = await openWorkerSession(gkAdmin, explicitQueue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: false,
          bindings: [{ name: "NEW_VAR", type: "plain_text", text: "ok" }],
        });
        const action = explicitQueue.actions.at(-1)!;
        await gkAdmin.rejectAction(action.id);
        return action.description.autoApprovable;
      });

      return { codeOnlyErr, codeOnlyQueued: codeOnlyQueue.actions.length, explicitAuto };
    });

    // Case 2: Pinned modern version reports its own binding inventory (r2_bucket), overriding stale /settings (kv_namespace)
    let uploadedKeepBindings: string[] | null = null;
    const verifiedPinnedWorker = baseMockWorker(scriptName, {
      workerId,
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [{ name: "STALE_KV", type: "kv_namespace", namespace_id: "kv-1" }],
      },
      secrets: [],
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          compatibility_date: "2026-01-15",
          main_module: "index.js",
          bindings: [{ name: "DATA", type: "r2_bucket", bucket_name: "prod-data" }],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async (ctx) => {
        uploadedKeepBindings = ((await readMockVersionUpload(ctx)).metadata["keep_bindings"] as string[] | undefined) ?? null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });

    const verifiedRes = await withMockWorkers({ workers: [verifiedPinnedWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const autoApprovable = await openWorkerSession(gkEditor, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        const action = queue.actions.at(-1)!;
        await gkEditor.applyAction(action.id, gitCache);
        return action.description.autoApprovable;
      });
      return { autoApprovable, uploadedKeepBindings };
    });

    return {
      ...staleRes,
      verifiedAutoApprovable: verifiedRes.autoApprovable,
      verifiedKeepBindings: verifiedRes.uploadedKeepBindings,
    };
  }

  /** Pass 43 Finding 1: Attaching secrets_store_secret bindings requires Workers Admin at staging and dispatch. */
  async runPass43SecretsStoreAttachScenario(
    adminUserId: string,
    narrowedAdminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const zeroWorkerId = "88888888-8888-4888-8888-888888888943";
    const existingWorkerId = "99999999-9999-4999-8999-999999999943";
    const zeroName = `${ids.scriptName}-p43-zero`;
    const existingName = `${ids.scriptName}-p43-existing`;
    const secretBinding = {
      name: "ACCOUNT_SECRET",
      type: "secrets_store_secret" as const,
      store_id: "store-1",
      secret_name: "db-password",
    };
    const kvBinding = {
      name: "LIVE_KV",
      type: "kv_namespace" as const,
      namespace_id: "ns-existing",
    };

    // Editor-capped binding backed by an Admin-capable OAuth user
    const gkEditorZero = this.#workerGatekeeper("workers-p43-editor-zero", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: zeroName,
      workerId: zeroWorkerId,
      access: "edit",
    });
    const gkEditorExisting = this.#workerGatekeeper("workers-p43-editor-existing", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: existingName,
      workerId: existingWorkerId,
      access: "edit",
    });
    const gkAdminNarrowed = this.#workerGatekeeper("workers-p43-admin-narrowed", {
      userObjectId: narrowedAdminUserId,
      accountId: ids.accountId,
      scriptName: existingName,
      workerId: existingWorkerId,
      access: "admin",
    });
    const gkAdminOk = this.#workerGatekeeper("workers-p43-admin-ok", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: existingName,
      workerId: existingWorkerId,
      access: "admin",
    });

    const zeroWorker = baseMockWorker(zeroName, {
      workerId: zeroWorkerId,
      versions: [],
      versionDetails: {},
      subdomain: { enabled: false, previews_enabled: false },
      settings: { compatibility_date: "2026-01-15", bindings: [] },
    });
    const existingBindings = [
      { name: "PLAIN", type: "plain_text", text: "ok" },
      kvBinding,
      secretBinding,
    ];
    let postedBindings: Array<Record<string, unknown>> | null = null;
    let postedKeepBindings: unknown = null;
    const existingWorker = baseMockWorker(existingName, {
      workerId: existingWorkerId,
      subdomain: { enabled: false, previews_enabled: false },
      settings: { compatibility_date: "2026-01-15", bindings: existingBindings },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          compatibility_date: "2026-01-15",
          main_module: "index.js",
          bindings: existingBindings,
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async (ctx) => {
        const meta = (await readMockVersionUpload(ctx)).metadata;
        postedBindings = (meta["bindings"] as Array<Record<string, unknown>> | undefined) ?? null;
        postedKeepBindings = meta["keep_bindings"] ?? null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });

    // 1. Attaching/retargeting cross-resource bindings (secrets_store_secret, kv_namespace)
    // is rejected on both Editor and Admin bindings; removing an existing secrets_store_secret requires Admin.
    const editorStageRes = await withMockWorkers({ workers: [zeroWorker, existingWorker] }, async () => {
      const qZero = new RecordingApprovalQueue();
      let editorZeroErr: string | null = null;
      await openWorkerSession(gkEditorZero, qZero, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v1';" }],
            bindings: [secretBinding as never],
          });
        } catch (err) {
          editorZeroErr = err instanceof Error ? err.message : String(err);
        }
      });
      const qAdminCross = new RecordingApprovalQueue();
      let adminCrossErr: string | null = null;
      await openWorkerSession(gkAdminOk, qAdminCross, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            keepBindings: true,
            bindings: [{ name: "OTHER_KV", type: "kv_namespace", namespace_id: "ns-other" } as never],
          });
        } catch (err) {
          adminCrossErr = err instanceof Error ? err.message : String(err);
        }
      });
      const qExisting = new RecordingApprovalQueue();
      let editorExistingErr: string | null = null;
      await openWorkerSession(gkEditorExisting, qExisting, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            keepBindings: true,
            removeBindings: ["ACCOUNT_SECRET"],
          });
        } catch (err) {
          editorExistingErr = err instanceof Error ? err.message : String(err);
        }
      });
      // Preserving unchanged inherited cross-resource bindings + adding a local plain_text binding works on Editor
      const qPreserve = new RecordingApprovalQueue();
      const preservePosted = await openWorkerSession(gkEditorExisting, qPreserve, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: true,
          bindings: [{ name: "LOCAL_VAR", type: "plain_text", text: "safe" }],
        });
        const act = qPreserve.actions.at(-1)!;
        await gkEditorExisting.applyAction(act.id, gitCache);
        return { auto: act.description.autoApprovable, bindings: postedBindings, keepBindings: postedKeepBindings };
      });
      const qZeroAssets = new RecordingApprovalQueue();
      let zeroAssetsErr: string | null = null;
      await openWorkerSession(gkEditorZero, qZeroAssets, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v1';" }],
            bindings: [{ name: "ASSETS", type: "assets" }],
          });
        } catch (err) {
          zeroAssetsErr = err instanceof Error ? err.message : String(err);
        }
      });
      const qExistingAssets = new RecordingApprovalQueue();
      let existingAssetsErr: string | null = null;
      await openWorkerSession(gkEditorExisting, qExistingAssets, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            bindings: [{ name: "ASSETS", type: "assets" }],
          });
        } catch (err) {
          existingAssetsErr = err instanceof Error ? err.message : String(err);
        }
      });
      return {
        editorZeroErr,
        editorZeroQueued: qZero.actions.length,
        adminCrossErr,
        adminCrossQueued: qAdminCross.actions.length,
        editorExistingErr,
        editorExistingQueued: qExisting.actions.length,
        preserveAuto: preservePosted.auto,
        preserveBindingsJson: JSON.stringify(preservePosted.bindings),
        preserveKeepBindingsJson: JSON.stringify(preservePosted.keepBindings),
        zeroAssetsErr,
        zeroAssetsQueued: qZeroAssets.actions.length,
        existingAssetsErr,
        existingAssetsQueued: qExistingAssets.actions.length,
      };
    });

    // 1b. Existing Worker with unbound inherited static assets accepts an explicit "assets" binding and sends keep_assets: true
    const inheritedAssetsName = `${ids.scriptName}-p43-assets`;
    const inheritedAssetsWorkerId = "w-p43-assets";
    let inheritedAssetsPostedKeepAssets: boolean | null = null;
    let inheritedAssetsPostedBindings: Array<Record<string, unknown>> | null = null;
    const inheritedAssetsWorker = baseMockWorker(inheritedAssetsName, {
      workerId: inheritedAssetsWorkerId,
      subdomain: { enabled: false, previews_enabled: false },
      settings: { compatibility_date: "2026-01-15", assets: { config: { html_handling: "auto-trailing-slash" } }, bindings: [] },
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          compatibility_date: "2026-01-15",
          main_module: "index.js",
          assets: { config: { html_handling: "auto-trailing-slash" } },
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
      onPostVersions: async (ctx) => {
        const meta = (await readMockVersionUpload(ctx)).metadata;
        inheritedAssetsPostedKeepAssets = typeof meta["keep_assets"] === "boolean" ? meta["keep_assets"] : null;
        inheritedAssetsPostedBindings = (meta["bindings"] as Array<Record<string, unknown>> | undefined) ?? null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const gkEditorAssets = this.#workerGatekeeper("workers-p43-editor-assets", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: inheritedAssetsName,
      workerId: inheritedAssetsWorkerId,
      access: "edit",
    });
    const inheritedAssetsRes = await withMockWorkers({ workers: [inheritedAssetsWorker] }, async () => {
      const qAssets = new RecordingApprovalQueue();
      return openWorkerSession(gkEditorAssets, qAssets, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          bindings: [{ name: "ASSETS", type: "assets" }],
        });
        const act = qAssets.actions.at(-1)!;
        await gkEditorAssets.applyAction(act.id, gitCache);
        return {
          queued: qAssets.actions.length,
          keepAssets: inheritedAssetsPostedKeepAssets,
          bindingsJson: JSON.stringify(inheritedAssetsPostedBindings),
        };
      });
    });

    // 2. Admin binding stages removing existing secrets_store_secret, then 401 refresh narrows scope to Editor -> apply fails closed without retrying POST
    const narrowedQueue = new RecordingApprovalQueue();
    const narrowedStageAction = await withMockWorkers({ workers: [existingWorker] }, async () => {
      return openWorkerSession(gkAdminNarrowed, narrowedQueue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: true,
          removeBindings: ["ACCOUNT_SECRET"],
        });
        return narrowedQueue.actions.at(-1)!;
      });
    });

    let narrowedPostAttempts = 0;
    let narrowedRefreshCalls = 0;
    let narrowedApplyErr: string | null = null;
    await withMockWorkers(
      {
        workers: [
          {
            ...existingWorker,
            onPostVersions: async () => {
              narrowedPostAttempts += 1;
              return cfAuthError();
            },
          },
        ],
        fallback: async (ctx) => {
          if (ctx.url.href.includes("/oauth2/token")) {
            narrowedRefreshCalls += 1;
            return Response.json({
              access_token: "refreshed-editor-only-token",
              refresh_token: "refreshed-editor-only-rt",
              expires_in: 3600,
              scope: "offline_access workers-scripts.metadata_read workers-scripts.edit",
            });
          }
          return cfNotFound();
        },
      },
      async () => {
        try {
          await gkAdminNarrowed.applyAction(narrowedStageAction.id, gitCache);
        } catch (err) {
          narrowedApplyErr = err instanceof Error ? err.message : String(err);
        }
      },
    );

    // 3. Positive control: Admin binding with Workers Admin scope removes existing secrets_store_secret (manual approval) while preserving LIVE_KV & PLAIN
    const adminOkRes = await withMockWorkers({ workers: [existingWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const autoApprovable = await openWorkerSession(gkAdminOk, queue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: true,
          removeBindings: ["ACCOUNT_SECRET"],
        });
        const action = queue.actions.at(-1)!;
        await gkAdminOk.applyAction(action.id, gitCache);
        return action.description.autoApprovable;
      });
      return { autoApprovable, postedBindings, postedKeepBindings };
    });

    return {
      ...editorStageRes,
      inheritedAssetsQueued: inheritedAssetsRes.queued,
      inheritedAssetsKeepAssets: inheritedAssetsRes.keepAssets,
      inheritedAssetsBindingsJson: inheritedAssetsRes.bindingsJson,
      narrowedStageAutoApprovable: narrowedStageAction.description.autoApprovable,
      narrowedPostAttempts,
      narrowedRefreshCalls,
      narrowedApplyErr,
      adminOkAutoApprovable: adminOkRes.autoApprovable,
      adminOkPostedBindingsJson: JSON.stringify(adminOkRes.postedBindings),
      adminOkPostedKeepBindingsJson: JSON.stringify(adminOkRes.postedKeepBindings),
    };
  }

  /**
   * Pass 44 Finding 1: preflight lease expiry (before HTTP mutation dispatch) must NOT persist
   * an unknown-outcome fence, whereas post-dispatch lease expiry (after `markDispatched`) MUST
   * persist the unknown-outcome fence and block subsequent mutations until reconciled.
   */
  async runPass44PreflightLeaseExpiryScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "w-pass44-preflight";
    const lockId = this.ctx.exports.UserAccount.idFromName(
      `worker-mutation-lock:${ids.accountId.toLowerCase()}:${pinnedWorkerId.toLowerCase()}`,
    );
    const lockStub = this.ctx.exports.UserAccount.get(lockId);

    // 1. Direct DO check: preflight lease without dispatch metadata expires cleanly with NO fence
    const preflightLease = await lockStub.acquireWorkerMutationLease(100, undefined, "p44-preflight");
    await new Promise((r) => setTimeout(r, 150));
    const fenceAfterPreflightExpiry = await lockStub.readWorkerMutationUnknownOutcome();
    const postPreflightLease = await lockStub.acquireWorkerMutationLease(60_000, undefined, "p44-post");
    // 2. Same lease upgraded via dispatch-marking renew (markDispatched): expiry DOES persist fence
    const marked = postPreflightLease.ok
      ? await lockStub.renewWorkerMutationLease(postPreflightLease.leaseId, 100, {
          ownerKey: "p44-post",
          actionLabel: "setSubdomain",
        })
      : false;
    await new Promise((r) => setTimeout(r, 150));
    const fenceAfterPostDispatchExpiry = await lockStub.readWorkerMutationUnknownOutcome();
    const blockedAfterPostDispatch = await lockStub.acquireWorkerMutationLease(60_000, undefined, "p44-blocked");
    if (fenceAfterPostDispatchExpiry) {
      await lockStub.reconcileWorkerMutationUnknownOutcome(fenceAfterPostDispatchExpiry.fenceId);
    }

    // 3. End-to-end applyAction: preflight failure before HTTP write leaves NO fence and next write succeeds
    const scriptName = `${ids.scriptName}-p44-preflight`;
    const gk = this.#workerGatekeeper("workers-pass44-preflight", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });
    const gitCache = new RpcStub(new TestGitCache()) as GitCache;
    let failPreflightGet = false;
    let postSubdomainMode: "ok" | "504" = "ok";
    let postSubdomainCount = 0;
    const mockWorker = baseMockWorker(scriptName, {
      workerId: pinnedWorkerId,
      subdomain: { enabled: false, previews_enabled: false },
      onGetWorker: () => (failPreflightGet ? cfErr(500, "Transient preflight failure", 10000) : undefined),
      onPostSubdomain: () => {
        postSubdomainCount += 1;
        if (postSubdomainMode === "504") return cfErr(504, "Gateway timeout", 10000);
        mockWorker.subdomain = { enabled: true, previews_enabled: false };
        return cfOk({ enabled: true, previews_enabled: false });
      },
    });
    return await withMockWorkers({ workers: [mockWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const action1Id = await openWorkerSession(gk, queue, async (s) => {
        await s.setSubdomain({ enabled: true, previewsEnabled: false });
        return queue.actions.at(-1)!.id;
      });
      failPreflightGet = true;
      let preflightApplyErr: string | null = null;
      try {
        await gk.applyAction(action1Id, gitCache);
      } catch (err) {
        preflightApplyErr = err instanceof Error ? err.message : String(err);
      }
      const postsAfterPreflightFail = postSubdomainCount;
      const fenceAfterPreflightFail = await lockStub.readWorkerMutationUnknownOutcome();

      // Recovery: next apply succeeds immediately without needing unknown-outcome reconciliation
      failPreflightGet = false;
      await gk.applyAction(action1Id, gitCache);
      const postsAfterRecovery = postSubdomainCount;

      // Post-dispatch 504 still persists unknown-outcome fence
      const action2Id = await openWorkerSession(gk, queue, async (s) => {
        await s.setSubdomain({ enabled: false, previewsEnabled: false });
        return queue.actions.at(-1)!.id;
      });
      postSubdomainMode = "504";
      let postDispatch504Err: string | null = null;
      try {
        await gk.applyAction(action2Id, gitCache);
      } catch (err) {
        postDispatch504Err = err instanceof Error ? err.message : String(err);
      }
      const fenceAfter504 = await lockStub.readWorkerMutationUnknownOutcome();
      if (fenceAfter504) await lockStub.reconcileWorkerMutationUnknownOutcome(fenceAfter504.fenceId);
      await gk.rejectAction(action2Id);

      // Pass 47 Finding 2: pre-dispatch lease expiry in withWorkerMutationLock throws a retryable Error
      // (NOT terminal ActionApplyError) so applyAction keeps the journal pending and preserves staged upload modules.
      let expiredPreDispatchErr: unknown = null;
      try {
        await withWorkerMutationLock(
          this.ctx.exports,
          ids.accountId,
          pinnedWorkerId,
          async (markDispatched) => {
            const deadline = Date.now() + 130;
            while (Date.now() < deadline) {
              // Simulate event-loop stall preventing renewal timer before dispatch
            }
            await markDispatched();
          },
          { ttlMs: 100, ownerKey: "p47-stall", actionLabel: "uploadVersion" },
        );
      } catch (err) {
        expiredPreDispatchErr = err;
      }
      const preDispatchExpiryIsTerminal = expiredPreDispatchErr instanceof ActionApplyError;
      const preDispatchExpiryMsg = expiredPreDispatchErr instanceof Error ? expiredPreDispatchErr.message : String(expiredPreDispatchErr ?? "");

      return {
        preflightLeaseOk: preflightLease.ok,
        fenceAfterPreflightExpiry: fenceAfterPreflightExpiry?.actionLabel ?? null,
        postPreflightLeaseOk: postPreflightLease.ok,
        marked,
        fenceAfterPostDispatchAction: fenceAfterPostDispatchExpiry?.actionLabel ?? null,
        blockedAfterPostDispatchOk: blockedAfterPostDispatch.ok,
        preflightApplyErr,
        postsAfterPreflightFail,
        fenceAfterPreflightFail: fenceAfterPreflightFail?.actionLabel ?? null,
        postsAfterRecovery,
        postDispatch504Err,
        fenceAfter504Action: fenceAfter504?.actionLabel ?? null,
        preDispatchExpiryIsTerminal,
        preDispatchExpiryMsg,
      };
    });
  }

  /**
   * Pass 46 Finding 1: zero-version Worker upload fallback MUST require a confirmed not-found 404.
   * HTTP 404 with permission refusal (10023) or rate limit (971) MUST NOT send a second JSON POST.
   */
  async runPass46ZeroVersionFallback404Scenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "w-pass46-fallback404";
    const scriptName = `${ids.scriptName}-p46`;
    const gk = this.#workerGatekeeper("workers-pass46-fallback404", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
    });
    const gitCache = new RpcStub(new TestGitCache()) as GitCache;
    const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${pinnedWorkerId.toLowerCase()}`);
    const lockStub = this.ctx.exports.UserAccount.get(lockId);

    const runCase = async (legacy404Code: number, legacy404Msg: string) => {
      let legacyPostCount = 0;
      let modernPostCount = 0;
      const mockWorker = baseMockWorker(scriptName, {
        workerId: pinnedWorkerId,
        subdomain: { enabled: false, previews_enabled: false },
        versions: [],
        versionDetails: {},
        onPostVersions: (_ctx, isModern) => {
          if (isModern) {
            modernPostCount += 1;
            return cfOk({ id: V1_UUID, number: 1 });
          }
          legacyPostCount += 1;
          return cfErr(404, legacy404Msg, legacy404Code);
        },
      });
      return await withMockWorkers({ workers: [mockWorker] }, async () => {
        const queue = new RecordingApprovalQueue();
        const actionId = await openWorkerSession(gk, queue, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            compatibilityDate: "2026-02-01",
            modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('ok'); } };" }],
          });
          return queue.actions.at(-1)!.id;
        });
        let applyErr: string | null = null;
        try {
          await gk.applyAction(actionId, gitCache);
        } catch (err) {
          applyErr = err instanceof Error ? err.message : String(err);
          await gk.rejectAction(actionId);
        }
        const fence = await lockStub.readWorkerMutationUnknownOutcome();
        return { applyErr, legacyPostCount, modernPostCount, fence: fence?.actionLabel ?? null };
      });
    };

    const refusal404 = await runCase(10023, "You do not have permission to upload versions");
    const rateLimit404 = await runCase(971, "Rate limit exceeded");
    const confirmedNotFound404 = await runCase(10007, "Worker not found");
    return { refusal404, rateLimit404, confirmedNotFound404 };
  }

  /**
   * Pass 50 Finding 1: deleted-Worker lock recovery with a live observer-verifying approval queue.
   * Exercises real `verifyObserverAccess` on every `authorizeObservation` call (like ObserverLedger).
   */
  async runPass50DeletedDeleteRecoveryWithObserverScenario(
    adminUserId: string,
    preDeleteObserverUserId: string,
    observerUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const pinnedWorkerId = "77777777-7777-4777-8777-777777777950";
    const scriptName = `${ids.scriptName}-p50-delete`;
    const gkOrigin = this.#workerGatekeeper("workers-p50-origin", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: "admin",
    });
    const gkSibling = this.#workerGatekeeper("workers-p50-sibling", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: "admin",
    });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${pinnedWorkerId.toLowerCase()}`);
    const lockStub = this.ctx.exports.UserAccount.get(lockId);

    const makeObserverVerifyingQueue = (gk: typeof gkOrigin, obsUserId = observerUserId) =>
      new RecordingApprovalQueue(undefined, async (description) => {
        const res = await gk.verifyObserverAccess(
          [{ id: "obs-1", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: obsUserId } }) }],
          [...(description.subresources ?? [])],
        );
        if (!res.allowedObserverIds.includes("obs-1")) {
          throw new Error("observer access denied by verifyObserverAccess");
        }
      });

    let upstreamDeleted = false;
    let deleteFailsCleanly403 = false;
    const baseFetch = createMockWorkersRouter({
      workers: [{ ...baseMockWorker(scriptName), workerId: pinnedWorkerId, versions: [{ id: V1_UUID, number: 1 }] }],
    });
    return await withMockFetch(async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = (input instanceof Request ? input.method : init?.method ?? "GET").toUpperCase();
      if (method === "DELETE" && url.pathname.endsWith(`/workers/workers/${pinnedWorkerId}`)) {
        if (deleteFailsCleanly403) {
          return cfErr(403, "Forbidden delete", 10023);
        }
        upstreamDeleted = true;
        throw new Error("socket closed after delete");
      }
      if (upstreamDeleted && url.pathname.includes(pinnedWorkerId)) {
        return cfNotFound();
      }
      return await baseFetch(input, init);
    }, async () => {
      // 1. Non-ambiguous 403 deleteScript failure cleans up local delete recovery and leaves no fence.
      deleteFailsCleanly403 = true;
      const cleanQueue = makeObserverVerifyingQueue(gkOrigin, preDeleteObserverUserId);
      const cleanDeleteId = await openWorkerSession(gkOrigin, cleanQueue, async (s) => {
        await s.deleteScript();
        return cleanQueue.actions.at(-1)!.id;
      });
      let cleanDeleteErr: string | null = null;
      try {
        await gkOrigin.applyAction(cleanDeleteId, gitCache);
      } catch (err) {
        cleanDeleteErr = err instanceof Error ? err.message : String(err);
        await gkOrigin.rejectAction(cleanDeleteId);
      }
      const cleanReconcileQueue = makeObserverVerifyingQueue(gkOrigin, preDeleteObserverUserId);
      const cleanReconcileRes = await openWorkerSession(gkOrigin, cleanReconcileQueue, (s) => s.reconcileUnknownOutcome());
      deleteFailsCleanly403 = false;

      // 2. Ambiguous deleteScript succeeds upstream (Worker is now 404) then drops response, fencing the Worker.
      const deleteQueue = makeObserverVerifyingQueue(gkOrigin, preDeleteObserverUserId);
      const deleteActionId = await openWorkerSession(gkOrigin, deleteQueue, async (s) => {
        await s.deleteScript();
        return deleteQueue.actions.at(-1)!.id;
      });
      let deleteUnknownErr: string | null = null;
      try {
        await gkOrigin.applyAction(deleteActionId, gitCache);
      } catch (err) {
        deleteUnknownErr = err instanceof Error ? err.message : String(err);
      }
      const fenceAfterDelete = await lockStub.readWorkerMutationUnknownOutcome();

      // Confirm live observer probe genuinely denies the now-404 Worker.
      const probeAfterDelete = await gkOrigin.verifyObserverAccess(
        [{ id: "obs-1", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerUserId } }) }],
        [`account/${ids.accountId}/worker/${pinnedWorkerId}`],
      );

      // 3. Sibling binding (no local delete recovery) still runs observer probe and is denied on the 404 Worker.
      const siblingQueue = makeObserverVerifyingQueue(gkSibling);
      let siblingReconcileErr: string | null = null;
      try {
        await openWorkerSession(gkSibling, siblingQueue, (s) => s.reconcileUnknownOutcome());
      } catch (err) {
        siblingReconcileErr = err instanceof Error ? err.message : String(err);
      }

      // 4. Originating binding submits reconcileUnknownOutcome WITHOUT running the dead-Worker observer probe.
      const originReconcileQueue = makeObserverVerifyingQueue(gkOrigin);
      const originReconcile = await openWorkerSession(gkOrigin, originReconcileQueue, async (s) => {
        const res = await s.reconcileUnknownOutcome();
        return { status: res.status, actionId: originReconcileQueue.actions.at(-1)?.id ?? null };
      });
      const originReconcileObservations = originReconcileQueue.observations.length;

      return {
        cleanDeleteErr,
        cleanReconcileStatus: cleanReconcileRes.status,
        cleanReconcileObservations: cleanReconcileQueue.observations.length,
        deleteUnknownErr,
        fenceAfterDeleteAction: fenceAfterDelete?.actionLabel ?? null,
        probeAfterDeleteAllowed: probeAfterDelete.allowedObserverIds,
        siblingReconcileErr,
        originReconcileStatus: originReconcile.status,
        originReconcileActionId: originReconcile.actionId,
        originReconcileObservations,
      };
    });
  }

  async runPass50ApplyDeletedDeleteReconcileStep(
    adminUserId: string,
    observerUserId: string,
    ids: { accountId: string; scriptName: string },
    reconcileActionId: number | null,
    checkPostClearObserverProbe: boolean,
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const pinnedWorkerId = "77777777-7777-4777-8777-777777777950";
    const scriptName = `${ids.scriptName}-p50-delete`;
    const gkOrigin = this.#workerGatekeeper("workers-p50-origin", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: "admin",
    });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
    const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${pinnedWorkerId.toLowerCase()}`);
    const lockStub = this.ctx.exports.UserAccount.get(lockId);

    return await withMockFetch(async () => cfNotFound(), async () => {
      let actionId = reconcileActionId;
      let resubmitObservations = 0;
      if (actionId === null) {
        const resubmitQueue = new RecordingApprovalQueue(undefined, async (description) => {
          const res = await gkOrigin.verifyObserverAccess(
            [{ id: "obs-1", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerUserId } }) }],
            [...(description.subresources ?? [])],
          );
          if (!res.allowedObserverIds.includes("obs-1")) {
            throw new Error("observer access denied by verifyObserverAccess");
          }
        });
        actionId = await openWorkerSession(gkOrigin, resubmitQueue, async (s) => {
          await s.reconcileUnknownOutcome();
          return resubmitQueue.actions.at(-1)?.id ?? null;
        });
        resubmitObservations = resubmitQueue.observations.length;
      }
      let applyErr: string | null = null;
      try {
        await gkOrigin.applyAction(actionId!, gitCache);
      } catch (err) {
        applyErr = err instanceof Error ? err.message : String(err);
      }
      const fence = await lockStub.readWorkerMutationUnknownOutcome();
      let postClearReconcileErr: string | null = null;
      if (checkPostClearObserverProbe) {
        const postClearQueue = new RecordingApprovalQueue(undefined, async (description) => {
          const res = await gkOrigin.verifyObserverAccess(
            [{ id: "obs-1", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerUserId } }) }],
            [...(description.subresources ?? [])],
          );
          if (!res.allowedObserverIds.includes("obs-1")) {
            throw new Error("observer access denied by verifyObserverAccess");
          }
        });
        try {
          await openWorkerSession(gkOrigin, postClearQueue, (s) => s.reconcileUnknownOutcome());
        } catch (err) {
          postClearReconcileErr = err instanceof Error ? err.message : String(err);
        }
      }
      return {
        resubmitObservations,
        applyErr,
        fenceId: fence?.fenceId ?? null,
        postClearReconcileErr,
      };
    });
  }

  /**
   * Pass 51 Finding 2: expired token refresh updates OAuth scopes before write dispatch so:
   * - staging + apply with expired token & stale narrowed cached scopes succeeds when refresh grants Admin;
   * - stale cached Admin scopes with expired token that refreshes to Editor-only is rejected before dispatch.
   */
  async runPass51StageDeleteForRefreshStep(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
    facetSuffix: string,
  ) {
    const pinnedWorkerId = `77777777-7777-4777-8777-777777777${facetSuffix}`;
    const scriptName = `${ids.scriptName}-p51-${facetSuffix}`;
    const gk = this.#workerGatekeeper(`workers-p51-${facetSuffix}`, {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: "admin",
    });
    const worker = baseMockWorker(scriptName, { workerId: pinnedWorkerId });
    return await withMockWorkers({ workers: [worker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk, queue, async (s) => {
        await s.deleteScript();
        return { actionId: queue.actions.at(-1)!.id, scriptName, pinnedWorkerId };
      });
    });
  }

  async runPass51ApplyDeleteWithOAuthRefreshStep(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
    facetSuffix: string,
    actionId: number,
    refreshedScope: string,
  ) {
    const pinnedWorkerId = `77777777-7777-4777-8777-777777777${facetSuffix}`;
    const scriptName = `${ids.scriptName}-p51-${facetSuffix}`;
    const gk = this.#workerGatekeeper(`workers-p51-${facetSuffix}`, {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: "admin",
    });
    const gitCache = new RpcStub(new TestGitCache());
    let refreshCalls = 0;
    let deleteCalls = 0;
    const worker = baseMockWorker(scriptName, {
      workerId: pinnedWorkerId,
      onDeleteScript: () => {
        deleteCalls += 1;
        return cfOk(null);
      },
    });
    const mockWorkersRouter = createMockWorkersRouter({ workers: [worker] });
    return await withMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth2/token")) {
        refreshCalls += 1;
        return Response.json({
          access_token: `refreshed-p51-${refreshCalls}`,
          refresh_token: `refresh-p51-${refreshCalls}`,
          scope: refreshedScope,
          expires_in: 3600,
        });
      }
      return await mockWorkersRouter(input, init);
    }, async () => {
      let applyErr: string | null = null;
      try {
        await gk.applyAction(actionId, gitCache);
      } catch (err) {
        applyErr = err instanceof Error ? err.message : String(err);
      }
      return { refreshCalls, deleteCalls, applyErr };
    });
  }

  /**
   * Pass 52 Finding 1: staging uploadVersion checks live OAuth grant via scoped token resolver
   * before preflight reads or queuing a card, so refresh narrowing Editor -> Read fails at
   * staging with 0 Worker API calls and 0 queued cards (leaving the binding unblocked).
   * Pass 52 Finding 3: first upload on a 0-version Worker records `worker.resource.version.create_config`
   * in action history for both continue-with-simulation and await-decision paths.
   */
  async runPass52NarrowedStagingAndFirstUploadTagStep(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
    mode: "narrowed" | "restored" | "zero_version_await",
  ) {
    const pinnedWorkerId = mode === "zero_version_await"
      ? "77777777-7777-4777-8777-777777777522"
      : "77777777-7777-4777-8777-777777777521";
    const scriptName = mode === "zero_version_await" ? `${ids.scriptName}-p52-await` : `${ids.scriptName}-p52`;
    const gk = this.#workerGatekeeper(mode === "zero_version_await" ? "workers-p52-await" : "workers-p52", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: "edit",
    });
    const queue = new RecordingApprovalQueue();
    let refreshCalls = 0;
    let workerApiCalls = 0;
    const worker = baseMockWorker(scriptName, {
      workerId: pinnedWorkerId,
      versions: [],
      subdomain: { enabled: true, previews_enabled: mode === "zero_version_await" },
    });
    const mockWorkersRouter = createMockWorkersRouter({ workers: [worker] });
    return await withMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth2/token")) {
        refreshCalls += 1;
        return Response.json({
          access_token: `refreshed-p52-${mode}-${refreshCalls}`,
          refresh_token: `refresh-p52-${mode}-${refreshCalls}`,
          scope: mode === "narrowed"
            ? "offline_access workers-scripts.metadata_read"
            : "offline_access workers-scripts.metadata_read workers-scripts.edit",
          expires_in: 3600,
        });
      }
      workerApiCalls += 1;
      return await mockWorkersRouter(input, init);
    }, async () => {
      let stageErr: string | null = null;
      try {
        await openWorkerSession(gk, queue, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", contentType: "application/javascript+module", content: "export default { fetch() { return new Response('ok'); } };" }],
          });
        });
      } catch (err) {
        stageErr = err instanceof Error ? err.message : String(err);
      }
      const action = queue.actions.at(-1);
      return {
        stageErr,
        refreshCalls,
        workerApiCalls,
        queuedCount: queue.actions.length,
        actionTag: action?.description.actionKind?.tag ?? null,
        awaitDecision: action?.description.awaitDecision ?? false,
        autoApprovable: action?.description.autoApprovable ?? null,
      };
    });
  }

  /**
   * Pass 55 Finding 1 + 2:
   * - `_headers` and `_redirects` modules escalate uploadVersion to `worker.version.upload_config` (non-auto-approvable)
   *   even on an existing Worker with `previews_enabled: false` where code-only uploads stay auto-approvable.
   * - `getScriptContent()` recovers via the authorized live read path when a staged upload applies and cleans up
   *   its staged files mid-read, while genuine corruption on a still-pending upload still rejects.
   */
  async runPass55ConfigAssetsAndMidReadCleanupScenario(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "77777777-7777-4777-8777-777777777551";
    const v2Id = "00000002-0002-4000-8000-000000000055";
    const mkWorker = (scriptName: string) => baseMockWorker(scriptName, {
      workerId: pinnedWorkerId,
      subdomain: { enabled: false, previews_enabled: false },
      versions: [{
        id: V1_UUID,
        number: 1,
        main_module: "index.js",
        modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default { fetch() { return new Response('v1'); } };") }],
      }],
    });
    const stageKind = async (
      facetName: string,
      modules: Array<{ filename: string; contentType: "application/javascript+module" | "text/plain"; content: string }>,
    ) => {
      const scriptName = `${ids.scriptName}-${facetName}`;
      const gk = this.#workerGatekeeper(facetName, { userObjectId: editorUserId, accountId: ids.accountId, scriptName, workerId: pinnedWorkerId, access: "edit" });
      const queue = new RecordingApprovalQueue();
      return returnWithMockWorkers([mkWorker(scriptName)], async () => {
        await openWorkerSession(gk, queue, async (s) => { await s.uploadVersion({ mainModule: "index.js", modules }); });
        const action = queue.actions.at(-1);
        return { tag: action?.description.actionKind?.tag ?? null, autoApprovable: action?.description.autoApprovable ?? null };
      });
    };
    const returnWithMockWorkers = <T,>(workers: ReturnType<typeof baseMockWorker>[], fn: () => Promise<T>): Promise<T> =>
      withMockWorkers({ workers }, fn);
    const codeOnly = await stageKind("p55-code", [{ filename: "index.js", contentType: "application/javascript+module", content: "export default { fetch() { return new Response('ok'); } };" }]);
    const withHeaders = await stageKind("p55-hdrs", [
      { filename: "index.js", contentType: "application/javascript+module", content: "export default { fetch() { return new Response('ok'); } };" },
      { filename: "_headers", contentType: "text/plain", content: "/*\n  X-Frame-Options: DENY\n" },
    ]);
    const withRedirects = await stageKind("p55-redir", [
      { filename: "index.js", contentType: "application/javascript+module", content: "export default { fetch() { return new Response('ok'); } };" },
      { filename: "_redirects", contentType: "text/plain", content: "/old /new 301\n" },
    ]);

    // Finding 2: mid-read apply + staged file cleanup falls through to authorized live read (both explicit provId and default latest)
    const runMidReadApply = async (facetName: string, passProvisionalId: boolean) => {
      const scriptName = `${ids.scriptName}-${facetName}`;
      const gk = this.#workerGatekeeper(facetName, { userObjectId: editorUserId, accountId: ids.accountId, scriptName, workerId: pinnedWorkerId, access: "edit" });
      const queue = new RecordingApprovalQueue();
      const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;
      const worker = mkWorker(scriptName);
      let appliedLive = false;
      const v2Modules = [
        { name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default { fetch() { return new Response('v2'); } };") },
        { name: "helper.js", content_type: "application/javascript+module", content_base64: btoa("export const v = 2;") },
      ];
      worker.onPostVersions = async () => {
        appliedLive = true;
        const v2Detail = { id: v2Id, number: 2, main_module: "index.js", modules: v2Modules };
        worker.versions = [{ id: v2Id, number: 2 }, ...(worker.versions ?? [])];
        worker.versionDetails = { ...worker.versionDetails, [v2Id]: v2Detail, latest: v2Detail };
        return cfOk({ id: v2Id, number: 2 });
      };
      return withMockWorkers({ workers: [worker] }, async () => {
        let provId = "";
        let actionId = 0;
        await openWorkerSession(gk, queue, async (s) => {
          const up = await s.uploadVersion({
            mainModule: "index.js",
            modules: [
              { filename: "index.js", contentType: "application/javascript+module", content: "export default { fetch() { return new Response('v2'); } };" },
              { filename: "helper.js", contentType: "application/javascript+module", content: "export const v = 2;" },
            ],
          });
          provId = up.versionId;
          actionId = queue.actions.at(-1)!.id;
        });
        const queueStub = new RpcStub(queue) as unknown as ApprovalQueue;
        const rawContent = await gk.readWithMidReadApplyForTest(actionId, gitCache, queueStub, passProvisionalId ? provId : undefined);
        const content = {
          versionId: rawContent.versionId ?? null,
          modules: rawContent.modules.map((m) => ({ filename: m.filename, content: m.content ?? null })),
        };
        const liveObs = queue.observations.map((o) => o.title);
        return { provId, appliedLive, content, liveObs };
      });
    };
    const explicitProvFallback = await runMidReadApply("p55-race-prov", true);
    const defaultLatestFallback = await runMidReadApply("p55-race-latest", false);

    // Negative check: genuine file corruption on a STILL-PENDING upload still rejects
    const corruptScript = `${ids.scriptName}-p55-corrupt`;
    const corruptGk = this.#workerGatekeeper("p55-corrupt", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: corruptScript, workerId: pinnedWorkerId, access: "edit" });
    const corruptQueue = new RecordingApprovalQueue();
    let stillPendingErr: string | null = null;
    await withMockWorkers({ workers: [mkWorker(corruptScript)] }, async () => {
      await openWorkerSession(corruptGk, corruptQueue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", contentType: "application/javascript+module", content: "export default {};" }],
        });
        await corruptGk.corruptFirstStoredFileChunkForTest();
        try {
          await s.getScriptContent({ versionId: up.versionId });
        } catch (err) {
          stillPendingErr = err instanceof Error ? err.message : String(err);
        }
      });
    });

    return { codeOnly, withHeaders, withRedirects, explicitProvFallback, defaultLatestFallback, stillPendingErr, v2Id };
  }

  /**
   * Pass 56 Finding 1: confirmed 401 on an unexpired token during write staging triggers
   * forceRefresh through the scoped Editor/Admin resolver, rechecks the refreshed grant,
   * and retries the staging preflight reads cleanly (or rejects if the refresh narrowed scopes).
   */
  async runPass56Staging401RefreshStep(
    userId: string,
    ids: { accountId: string; scriptName: string },
    opts: {
      facetSuffix: string;
      action: "uploadVersion" | "deleteScript";
      refreshedScope: string;
    },
  ) {
    const pinnedWorkerId = `77777777-7777-4777-8777-777777777${opts.facetSuffix}`;
    const scriptName = `${ids.scriptName}-p56-${opts.facetSuffix}`;
    const gk = this.#workerGatekeeper(`workers-p56-${opts.facetSuffix}`, {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: opts.action === "deleteScript" ? "admin" : "edit",
    });
    const worker = baseMockWorker(scriptName, { workerId: pinnedWorkerId });
    const mockWorkersRouter = createMockWorkersRouter({ workers: [worker] });
    let refreshCalls = 0;
    let rejected401Calls = 0;
    let authorizedCalls = 0;
    return await withMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth2/token")) {
        refreshCalls += 1;
        return Response.json({
          access_token: `refreshed-p56-${opts.facetSuffix}-${refreshCalls}`,
          refresh_token: `refresh-p56-${opts.facetSuffix}-${refreshCalls}`,
          scope: opts.refreshedScope,
          expires_in: 3600,
        });
      }
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      const auth = headers.get("Authorization") ?? "";
      if (auth === "Bearer oauth-prod-token") {
        rejected401Calls += 1;
        return cfAuthError();
      }
      authorizedCalls += 1;
      return await mockWorkersRouter(input, init);
    }, async () => {
      const queue = new RecordingApprovalQueue();
      let stageErr: string | null = null;
      try {
        await openWorkerSession(gk, queue, async (s) => {
          if (opts.action === "deleteScript") {
            await s.deleteScript();
          } else {
            await s.uploadVersion({
              mainModule: "index.js",
              modules: [{ filename: "index.js", contentType: "application/javascript+module", content: "export default {};" }],
            });
          }
        });
      } catch (err) {
        stageErr = err instanceof Error ? err.message : String(err);
      }
      return {
        stageErr,
        refreshCalls,
        rejected401Calls,
        authorizedCalls,
        queuedCount: queue.actions.length,
        actionTag: queue.actions.at(-1)?.description.actionKind?.tag ?? null,
      };
    });
  }

  async runPass57RollbackWindowStagingStep(
    userId: string,
    ids: { accountId: string; scriptName: string },
    opts: { deployableMode: "99" | "100" | "404" | "missingItems" | "mixedDisplaced" | "mixedNonDeployable" | "zeroDeployable100"; facetSuffix: string },
  ) {
    const pinnedWorkerId = `77777777-7777-4777-8777-777777778${opts.facetSuffix}`;
    const scriptName = `${ids.scriptName}-p57-${opts.facetSuffix}`;
    const OLDEST_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const INELIGIBLE_ID = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const gk = this.#workerGatekeeper(`workers-p57-${opts.facetSuffix}`, {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: "edit",
    });
    const makeDeployable = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id:
          i === 0
            ? "11111111-1111-4111-8111-111111111111"
            : i === count - 1
              ? OLDEST_ID
              : `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        number: count - i,
      }));
    const worker = baseMockWorker(scriptName, {
      workerId: pinnedWorkerId,
      onGetVersions: (ctx, isModern) => {
        if (!isModern) {
          const isDeployable = ctx.url.searchParams.get("deployable") === "true";
          if (isDeployable || ctx.url.searchParams.get("per_page") !== "1") {
            if (opts.deployableMode === "404") return cfNotFound("deployable versions unavailable");
            if (opts.deployableMode === "missingItems") return cfOk({});
            const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
            const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
            const sliceItems = (all: readonly unknown[]) => cfOk({ items: all.slice((page - 1) * perPage, page * perPage) });
            if (opts.deployableMode === "mixedDisplaced") { const dep = makeDeployable(99); return sliceItems(isDeployable ? dep : [{ id: INELIGIBLE_ID, number: 100 }, ...dep]); }
            if (opts.deployableMode === "mixedNonDeployable") { const dep = makeDeployable(99); return sliceItems(isDeployable ? dep : [...dep, { id: INELIGIBLE_ID, number: 0 }]); }
            if (opts.deployableMode === "zeroDeployable100") return sliceItems(isDeployable ? [] : makeDeployable(100));
            return sliceItems(makeDeployable(opts.deployableMode === "100" ? 100 : 99));
          }
        }
        return undefined;
      },
    });
    return await withMockWorkers({ workers: [worker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const up = await openWorkerSession(gk, queue, async (s) =>
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", contentType: "application/javascript+module", content: "export default {};" }],
        }),
      );
      const last = queue.actions.at(-1);
      return {
        provisionalVersionId: up.versionId,
        actionTag: last?.description.actionKind?.tag ?? null,
        cardJson: JSON.stringify(last?.description ?? null),
        oldestId: OLDEST_ID,
        ineligibleId: INELIGIBLE_ID,
      };
    });
  }

  async runPass60RegressionScenario(userId: string, ids: { accountId: string; scriptName: string }) {
    const V1 = "11111111-1111-4111-8111-111111111111";
    const V2 = "22222222-2222-4222-8222-222222222222";
    const V3 = "33333333-3333-4333-8333-333333333333";

    // Finding 2: upload card description through real facet must not vary on pinned containers/exports
    const stageAndApplyUpload = async (suffix: string, withInherited: boolean) => {
      const workerId = `88888888-8888-4888-8888-888888888${suffix}`;
      const scriptName = `${ids.scriptName}-p60-same`;
      const gk = this.#workerGatekeeper(`workers-p60-${suffix}`, {
        userObjectId: userId,
        accountId: ids.accountId,
        scriptName,
        workerId,
        access: "edit",
      });
      let uploadedMeta: { containers?: Array<{ class_name?: string }>; exports?: Record<string, { type?: string; cache?: { enabled?: boolean } }> } | undefined;
      const worker = baseMockWorker(scriptName, {
        workerId,
        settings: { compatibility_date: "2026-01-15", bindings: [] },
        versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
        versionDetails: {
          [V1]: {
            id: V1,
            number: 1,
            main_module: "index.js",
            compatibility_date: "2026-01-15",
            bindings: [],
            ...(withInherited
              ? {
                  containers: [{ class_name: "Sandbox" }],
                  exports: { api: { type: "worker", cache: { enabled: false } } },
                }
              : {}),
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
          },
        },
        onPostVersions: async (ctx) => {
          const parsed = await readMockVersionUpload(ctx);
        uploadedMeta = parsed.metadata as typeof uploadedMeta;
        return cfOk({ id: V2, number: 2 });
        },
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queue = new RecordingApprovalQueue();
        const up = await openWorkerSession(gk, queue, async (s) =>
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", contentType: "application/javascript+module", content: "export default {};" }],
          }),
        );
        const staged = queue.actions.at(-1)!;
        await gk.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return {
          normalizedCard: JSON.stringify(staged.description).replaceAll(up.versionId, "<HANDLE>"),
          uploadedMeta,
        };
      });
    };
    const withInheritedRes = await stageAndApplyUpload("601", true);
    const withoutInheritedRes = await stageAndApplyUpload("602", false);

    // Finding 1: deployVersion rejects TOCTOU deployment drift between baseline check and migration validation read
    const driftWorkerId = "88888888-8888-4888-8888-888888888603";
    const driftScript = `${ids.scriptName}-p60-drift`;
    const driftGk = this.#workerGatekeeper("workers-p60-drift", {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName: driftScript,
      workerId: driftWorkerId,
      access: "edit",
    });
    let applyPhase = false;
    let applyGetDeploymentsCalls = 0;
    let postDeploymentsCalls = 0;
    const driftWorker = baseMockWorker(driftScript, {
      workerId: driftWorkerId,
      versions: [{ id: V1, number: 1 }, { id: V2, number: 2 }, { id: V3, number: 3 }],
      versionDetails: {
        [V1]: { id: V1, number: 1, migration_tag: "v1", migrations: { new_classes: ["CounterDO"], new_tag: "v1" } },
        [V2]: { id: V2, number: 2, migration_tag: "v1" },
        [V3]: { id: V3, number: 3, migration_tag: "v1" },
      },
      onGetDeployments: () => {
        if (!applyPhase) {
          return cfOk({ deployments: [{ id: "dep-1", versions: [{ version_id: V1, percentage: 80 }, { version_id: V2, percentage: 20 }] }] });
        }
        applyGetDeploymentsCalls += 1;
        if (applyGetDeploymentsCalls === 1) {
          return cfOk({ deployments: [{ id: "dep-1", versions: [{ version_id: V1, percentage: 80 }, { version_id: V2, percentage: 20 }] }] });
        }
        return cfOk({ deployments: [{ id: "dep-2", versions: [{ version_id: V1, percentage: 50 }, { version_id: V3, percentage: 50 }] }] });
      },
      onPostDeployments: async () => {
        postDeploymentsCalls += 1;
        return cfOk({ id: "44444444-4444-4444-8444-444444444444" });
      },
    });
    const driftRes = await withMockWorkers({ workers: [driftWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      await openWorkerSession(driftGk, queue, async (s) => {
        await s.deployVersion({ versions: [{ versionId: V1, percentage: 100 }] });
      });
      const staged = queue.actions.at(-1)!;
      applyPhase = true;
      let applyErr: string | null = null;
      try {
        await driftGk.applyAction(staged.id, new RpcStub(new TestGitCache()));
      } catch (err) {
        applyErr = err instanceof Error ? err.message : String(err);
      }
      return { applyErr, applyGetDeploymentsCalls, postDeploymentsCalls };
    });

    return { withInheritedRes, withoutInheritedRes, driftRes };
  }

  async runPass61RegressionScenario(userId: string, ids: { accountId: string; scriptName: string }) {
    const V1 = "11111111-1111-4111-8111-111111111111";
    const V2 = "22222222-2222-4222-8222-222222222222";

    // Finding 1: plain-version deployVersion detects active deployment drift occurring during target-version read
    const driftWorkerId = "88888888-8888-4888-8888-888888888611";
    const driftScript = `${ids.scriptName}-p61-plain-drift`;
    const driftGk = this.#workerGatekeeper("workers-p61-plain-drift", { userObjectId: userId, accountId: ids.accountId, scriptName: driftScript, workerId: driftWorkerId, access: "edit" });
    let applyPhase = false;
    let currentDepId = "dep-1";
    let applyVersionReads = 0;
    let applyDeploymentReads = 0;
    let postDeploymentsCalls = 0;
    const driftWorker = baseMockWorker(driftScript, {
      workerId: driftWorkerId,
      versions: [{ id: V1, number: 1 }, { id: V2, number: 2 }],
      onGetVersion: (_ctx, versionId) => {
        if (applyPhase) {
          applyVersionReads += 1;
          currentDepId = "dep-2";
        }
        return cfOk({ id: versionId, number: versionId === V1 ? 1 : 2 });
      },
      onGetDeployments: () => {
        if (applyPhase) applyDeploymentReads += 1;
        return cfOk({ deployments: [{ id: currentDepId, versions: [{ version_id: V2, percentage: 100 }] }] });
      },
      onPostDeployments: async () => {
        postDeploymentsCalls += 1;
        return cfOk({ id: "44444444-4444-4444-8444-444444444444" });
      },
    });
    const plainDriftRes = await withMockWorkers({ workers: [driftWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      await openWorkerSession(driftGk, queue, async (s) => {
        await s.deployVersion({ versions: [{ versionId: V1, percentage: 100 }] });
      });
      const staged = queue.actions.at(-1)!;
      applyPhase = true;
      let applyErr: string | null = null;
      try {
        await driftGk.applyAction(staged.id, new RpcStub(new TestGitCache()));
      } catch (err) {
        applyErr = err instanceof Error ? err.message : String(err);
      }
      return { applyErr, applyVersionReads, applyDeploymentReads, postDeploymentsCalls };
    });

    // Finding 2: empty package_dependencies normalizes to absent (auto-approvable code-only upload), nonempty still warns
    const stagePkgUpload = async (suffix: string, pkgDeps?: readonly Record<string, unknown>[]) => {
      const workerId = `88888888-8888-4888-8888-888888888${suffix}`;
      const scriptName = `${ids.scriptName}-p61-${suffix}`;
      const gk = this.#workerGatekeeper(`workers-p61-${suffix}`, { userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "edit" });
      const worker = baseMockWorker(scriptName, {
        workerId,
        settings: { compatibility_date: "2026-01-15", bindings: [] },
        versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
        versionDetails: {
          [V1]: {
            id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [],
            ...(pkgDeps !== undefined ? { package_dependencies: pkgDeps } : {}),
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
          },
        },
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queue = new RecordingApprovalQueue();
        const up = await openWorkerSession(gk, queue, async (s) => s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        }));
        const staged = queue.actions.at(-1)!;
        return {
          autoApprovable: staged.description.autoApprovable,
          normalizedCard: JSON.stringify(staged.description).replaceAll(up.versionId, "<HANDLE>").replaceAll(scriptName, "<SCRIPT>"),
        };
      });
    };
    const emptyPkgRes = await stagePkgUpload("612", []);
    const omittedPkgRes = await stagePkgUpload("613");
    const nonemptyPkgRes = await stagePkgUpload("614", [{ name: "lodash", installedVersion: "4.17.21" }]);

    return { plainDriftRes, emptyPkgRes, omittedPkgRes, nonemptyPkgRes };
  }

  async runPass62RegressionScenario(
    editorUserId: string,
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const V1 = "11111111-1111-4111-8111-111111111111";
    const V2 = "22222222-2222-4222-8222-222222222222";

    // Finding 1: modern version with binding row missing usable type must fail closed on code-only upload & editor binding edit
    const badBindWorkerId = "88888888-8888-4888-8888-888888888621";
    const badBindScript = `${ids.scriptName}-p62-badbind`;
    const badBindWorker = baseMockWorker(badBindScript, {
      workerId: badBindWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1]: {
          id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15",
          bindings: [{ name: "UNVERIFIED_BINDING" }],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
    });
    const editorBadGk = this.#workerGatekeeper("workers-p62-badbind-ed", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: badBindScript, workerId: badBindWorkerId, access: "edit",
    });
    const adminBadGk = this.#workerGatekeeper("workers-p62-badbind-adm", {
      userObjectId: adminUserId, accountId: ids.accountId, scriptName: badBindScript, workerId: badBindWorkerId, access: "admin",
    });
    const badBindingRes = await withMockWorkers({ workers: [badBindWorker] }, async () => {
      let codeOnlyErr: string | null = null;
      try {
        await openWorkerSession(editorBadGk, new RecordingApprovalQueue(), async (s) => {
          await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        });
      } catch (err) {
        codeOnlyErr = err instanceof Error ? err.message : String(err);
      }

      let editorReplaceErr: string | null = null;
      try {
        await openWorkerSession(editorBadGk, new RecordingApprovalQueue(), async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            keepBindings: false,
            bindings: [{ name: "SAFE_VAR", type: "plain_text", text: "1" }],
          });
        });
      } catch (err) {
        editorReplaceErr = err instanceof Error ? err.message : String(err);
      }

      const adminQueue = new RecordingApprovalQueue();
      await openWorkerSession(adminBadGk, adminQueue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: false,
          bindings: [{ name: "SAFE_VAR", type: "plain_text", text: "1" }],
        });
      });
      const adminAutoApprovable = adminQueue.actions.at(-1)!.description.autoApprovable;
      return { codeOnlyErr, editorReplaceErr, adminAutoApprovable };
    });

    // Finding 2a: multipart upload with repeated compatibilityFlags auto-approves, reads back normalized flags, and sends deduplicated flags
    const dupMultipartWorkerId = "88888888-8888-4888-8888-888888888622";
    const dupMultipartScript = `${ids.scriptName}-p62-dup-mp`;
    let multipartUploadedMeta: Record<string, unknown> | undefined;
    const dupMultipartWorker = baseMockWorker(dupMultipartScript, {
      workerId: dupMultipartWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1]: {
          id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15",
          compatibility_flags: ["nodejs_compat"], bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        multipartUploadedMeta = parsed.metadata;
        return cfOk({ id: V2, number: 2 });
      },
    });
    const dupMultipartGk = this.#workerGatekeeper("workers-p62-dup-mp", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: dupMultipartScript, workerId: dupMultipartWorkerId, access: "edit",
    });
    const multipartFlagsRes = await withMockWorkers({ workers: [dupMultipartWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const { stagedFlags } = await openWorkerSession(dupMultipartGk, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          compatibilityFlags: ["nodejs_compat", "nodejs_compat"],
        });
        const detail = await s.getVersion(up.versionId);
        return { stagedFlags: detail.compatibilityFlags };
      });
      const staged = queue.actions.at(-1)!;
      await dupMultipartGk.applyAction(staged.id, new RpcStub(new TestGitCache()));
      return {
        autoApprovable: staged.description.autoApprovable,
        stagedFlags,
        uploadedFlags: multipartUploadedMeta?.["compatibility_flags"] as string[] | undefined,
      };
    });

    // Finding 2b: 0-version Worker JSON fallback sends normalized compatibility_flags and staged read-back matches
    const dupJsonWorkerId = "88888888-8888-4888-8888-888888888623";
    const dupJsonScript = `${ids.scriptName}-p62-dup-json`;
    let jsonFallbackBody: Record<string, unknown> | undefined;
    const dupJsonWorker = baseMockWorker(dupJsonScript, {
      workerId: dupJsonWorkerId,
      versions: [],
      onPostVersions: async (ctx, isModern) => {
        if (!isModern) return cfNotFound("script not found");
        jsonFallbackBody = await ctx.json();
        return cfOk({ id: V1, number: 1 });
      },
    });
    const dupJsonGk = this.#workerGatekeeper("workers-p62-dup-json", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: dupJsonScript, workerId: dupJsonWorkerId, access: "edit",
    });
    const jsonFallbackFlagsRes = await withMockWorkers({ workers: [dupJsonWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const { stagedFlags } = await openWorkerSession(dupJsonGk, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v1';" }],
          compatibilityFlags: ["b_flag", "a_flag", "b_flag"],
        });
        const detail = await s.getVersion(up.versionId);
        return { stagedFlags: detail.compatibilityFlags };
      });
      const staged = queue.actions.at(-1)!;
      await dupJsonGk.applyAction(staged.id, new RpcStub(new TestGitCache()));
      return {
        autoApprovable: staged.description.autoApprovable,
        stagedFlags,
        uploadedFlags: jsonFallbackBody?.["compatibility_flags"] as string[] | undefined,
      };
    });

    return { badBindingRes, multipartFlagsRes, jsonFallbackFlagsRes };
  }

  async runPass63RegressionScenario(userId: string, ids: { accountId: string; scriptName: string }) {
    const V1 = "11111111-1111-4111-8111-111111111111";
    const V2 = "22222222-2222-4222-8222-222222222222";
    const V3 = "33333333-3333-4333-8333-333333333333";
    const OLDEST_ID = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const makeDeployable = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: i === 0 ? V1 : i === count - 1 ? OLDEST_ID : `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        number: count - i,
      }));

    // Finding 1: during applyAction, latest version advances from V1 -> V2 while reading deployable=true rollback window
    const driftWorkerId = "88888888-8888-4888-8888-888888888631";
    const driftScript = `${ids.scriptName}-p63-drift`;
    let applyPhase = false;
    let currentLatest = V1;
    const applyOrder: string[] = [];
    let postVersionsCalls = 0;
    const driftWorker = baseMockWorker(driftScript, {
      workerId: driftWorkerId,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1]: {
          id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
        onGetVersions: (ctx, isModern) => {
          const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
          if (!isModern && ctx.url.searchParams.get("deployable") === "true") {
            if (applyPhase) {
              applyOrder.push("deployable");
              currentLatest = V2;
            }
            return cfOk({ items: page === 1 ? [{ id: V1, number: 1 }] : [] });
          }
          if (!isModern && (ctx.url.searchParams.get("per_page") !== "1" || page > 1)) {
            return cfOk({ items: page === 1 ? [{ id: currentLatest, number: currentLatest === V1 ? 1 : 2 }] : [] });
          }
          if (applyPhase) applyOrder.push(isModern ? "latest-modern" : "latest-legacy");
          return isModern
            ? cfOk([{ id: currentLatest, number: currentLatest === V1 ? 1 : 2 }])
            : cfOk({ items: [{ id: currentLatest, number: currentLatest === V1 ? 1 : 2 }] });
        },
      onPostVersions: () => {
        postVersionsCalls += 1;
        return cfOk({ id: V3, number: 3 });
      },
    });
    const driftGk = this.#workerGatekeeper("workers-p63-drift", {
      userObjectId: userId, accountId: ids.accountId, scriptName: driftScript, workerId: driftWorkerId, access: "edit",
    });
    const driftRes = await withMockWorkers({ workers: [driftWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      await openWorkerSession(driftGk, queue, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
      });
      const staged = queue.actions.at(-1)!;
      applyPhase = true;
      let applyErr: string | null = null;
      try {
        await driftGk.applyAction(staged.id, new RpcStub(new TestGitCache()));
      } catch (err) {
        applyErr = err instanceof Error ? err.message : String(err);
      }
      return { applyErr, applyOrder, postVersionsCalls };
    });

    // Finding 2: staged uploadVersionConfig cards are identical across 99, 100, and 404 deployable responses (never revealing rollback-window fullness or unverifiability)
    const stageConfigCard = async (mode: "99" | "100" | "404", suffix: string) => {
      const workerId = `88888888-8888-4888-8888-888888888${suffix}`;
      const scriptName = `${ids.scriptName}-p63-${suffix}`;
      const worker = baseMockWorker(scriptName, {
        workerId,
        settings: { compatibility_date: "2026-01-15", bindings: [] },
        versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
        versionDetails: {
          [V1]: {
            id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [],
            modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
          },
        },
        onGetVersions: (ctx, isModern) => {
          if (!isModern && (ctx.url.searchParams.get("deployable") === "true" || ctx.url.searchParams.get("per_page") !== "1")) {
            if (mode === "404") return cfNotFound("deployable versions unavailable");
            const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
            const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
            return cfOk({ items: makeDeployable(mode === "100" ? 100 : 99).slice((page - 1) * perPage, page * perPage) });
          }
          return undefined;
        },
      });
      const gk = this.#workerGatekeeper(`workers-p63-${suffix}`, {
        userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "edit",
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queue = new RecordingApprovalQueue();
        const up = await openWorkerSession(gk, queue, async (s) =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            compatibilityDate: "2026-02-01",
          }),
        );
        const staged = queue.actions.at(-1)!;
        return {
          actionTag: staged.description.actionKind?.tag ?? null,
          normalizedCard: JSON.stringify(staged.description).replaceAll(up.versionId, "<HANDLE>").replaceAll(scriptName, "<SCRIPT>"),
        };
      });
    };
    const card99 = await stageConfigCard("99", "632");
    const card100 = await stageConfigCard("100", "633");
    const card404 = await stageConfigCard("404", "634");

    return { driftRes, card99, card100, card404, oldestId: OLDEST_ID };
  }

  async runPass65RegressionScenario(userId: string, ids: { accountId: string; scriptName: string }) {
    const V1 = "11111111-1111-4111-8111-111111111111";
    // Finding 1: 0-version upload where previews_enabled or subdomain.enabled flips during multipart 404 refuses before JSON fallback POST
    const runZeroVersionDrift = async (flip: "previews" | "subdomain", suffix: string) => {
      const workerId = `88888888-8888-4888-8888-888888888${suffix}`;
      const scriptName = `${ids.scriptName}-p65-${suffix}`;
      const liveSub = { enabled: false, previews_enabled: false };
      let modernPostCalls = 0;
      const worker = baseMockWorker(scriptName, {
        workerId,
        subdomain: liveSub,
        versions: [],
        onPostVersions: (_ctx, isModern) => {
          if (!isModern) {
            if (flip === "previews") liveSub.previews_enabled = true;
            else liveSub.enabled = true;
            return cfNotFound("script not found");
          }
          modernPostCalls += 1;
          return cfOk({ id: V1, number: 1 });
        },
      });
      const gk = this.#workerGatekeeper(`workers-p65-${suffix}`, {
        userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "edit",
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queue = new RecordingApprovalQueue();
        await openWorkerSession(gk, queue, async (s) =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v1';" }],
          }),
        );
        const staged = queue.actions.at(-1)!;
        let applyErr: string | null = null;
        try {
          await gk.applyAction(staged.id, new RpcStub(new TestGitCache()));
        } catch (err) {
          applyErr = err instanceof Error ? err.message : String(err);
        }
        return {
          autoApprovable: staged.description.autoApprovable,
          applyErr,
          modernPostCalls,
        };
      });
    };
    const previewFlipRes = await runZeroVersionDrift("previews", "651");
    const subdomainFlipRes = await runZeroVersionDrift("subdomain", "652");

    // Finding 3: explicit pinned Worker logs.enabled overrides /settings top-level shorthand when enabled agrees
    const readObsSettings = async (
      suffix: string,
      settingsObs: Record<string, unknown>,
      workerObs: Record<string, unknown>,
    ) => {
      const workerId = `88888888-8888-4888-8888-888888888${suffix}`;
      const scriptName = `${ids.scriptName}-p65-${suffix}`;
      const worker = baseMockWorker(scriptName, {
        workerId,
        workerExtra: { observability: workerObs },
        settings: { compatibility_date: "2026-01-15", observability: settingsObs, bindings: [] },
      });
      const gk = this.#workerGatekeeper(`workers-p65-${suffix}`, {
        userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "read",
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queue = new RecordingApprovalQueue();
        const s = await openWorkerSession(gk, queue, async (session) => session.getSettings());
        return { observabilityEnabled: s.observabilityEnabled, logsEnabled: s.logsEnabled };
      });
    };
    const explicitDisabledLogs = await readObsSettings("653", { enabled: true }, { enabled: true, logs: { enabled: false } });
    const explicitEnabledLogsWhileDisabled = await readObsSettings("654", { enabled: false }, { enabled: false, logs: { enabled: true } });
    const staleWorkerIgnored = await readObsSettings("655", { enabled: false }, { enabled: true, logs: { enabled: true } });

    return { previewFlipRes, subdomainFlipRes, explicitDisabledLogs, explicitEnabledLogsWhileDisabled, staleWorkerIgnored };
  }

  async runPass66RegressionScenario(userId: string, ids: { accountId: string; scriptName: string }) {
    const V1 = "11111111-1111-4111-8111-111111111111";
    const V2 = "22222222-2222-4222-8222-222222222222";
    const V3 = "33333333-3333-4333-8333-333333333333";
    const runFencedUpload = async (suffix: string, workerChangedDuringTimeout: boolean) => {
      const workerId = `88888888-8888-4888-8888-888888888${suffix}`;
      const scriptName = `${ids.scriptName}-p66-${suffix}`;
      const moduleBody = `export default "preserved-p66-${suffix}";`;
      let uploadPosts = 0;
      let uploadedText: string | null = null;
      const versions = [
        { id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ];
      const versionDetails: Record<string, Record<string, unknown>> = {
        [V1]: { id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [], modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }] },
      };
      const worker = baseMockWorker(scriptName, {
        workerId,
        settings: { compatibility_date: "2026-01-15", bindings: [] },
        versions,
        versionDetails,
        onPostDeployments: () => cfErr(504, "Gateway Timeout after dispatch", 10000),
        onPostVersions: async (ctx) => {
          uploadPosts += 1;
          const parsed = await readMockVersionUpload(ctx);
          uploadedText = parsed.moduleTexts.get("index.js") ?? null;
          return cfOk({ id: V3, number: 3 });
        },
      });
      const gkA = this.#workerGatekeeper(`workers-p66-${suffix}-a`, {
        userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "edit",
      });
      const gkB = this.#workerGatekeeper(`workers-p66-${suffix}-b`, {
        userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "edit",
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queueA = new RecordingApprovalQueue();
        const queueB = new RecordingApprovalQueue();
        const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

        // Facet A triggers a 504 timeout on deployVersion -> unknown-outcome fence on shared worker lock
        const deployId = await openWorkerSession(gkA, queueA, async (sA) => {
          await sA.deployVersion({ versions: [{ versionId: V1, percentage: 100 }] });
          return queueA.actions.at(-1)!.id;
        });
        try { await gkA.applyAction(deployId, gitCache); } catch { /* expected unknown outcome */ }

        // Facet B stages an uploadVersion against V1 and tries to apply while fenced
        const uploadId = await openWorkerSession(gkB, queueB, async (sB) => {
          await sB.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: moduleBody }],
          });
          return queueB.actions.at(-1)!.id;
        });
        let fencedErr: string | null = null;
        try {
          await gkB.applyAction(uploadId, gitCache);
        } catch (err) {
          fencedErr = err instanceof Error ? err.message : String(err);
        }
        const postsWhileFenced = uploadPosts;

        // Reconcile / clear the unknown-outcome fence on Facet A
        const clearId = await openWorkerSession(gkA, queueA, async (sA) => {
          await sA.clearUnknownOutcomeFence();
          return queueA.actions.at(-1)!.id;
        });
        await gkA.applyAction(clearId, gitCache);

        // Optionally simulate the Worker changing before Facet B retries
        if (workerChangedDuringTimeout) {
          versions.unshift({ id: V2, number: 2, created_on: "2026-01-16T00:00:00Z" });
          versionDetails[V2] = { id: V2, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [], modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v2';") }] };
        }

        // Retry Facet B's ORIGINAL upload approval without re-staging
        let retryErr: string | null = null;
        try {
          await gkB.applyAction(uploadId, gitCache);
        } catch (err) {
          retryErr = err instanceof Error ? err.message : String(err);
        }
        const postsAfterRetry = uploadPosts;

        // Even if Worker versions revert back to V1, a terminally failed action stays failed
        // (returns cached error without dispatching) whereas an applied action is idempotent
        if (workerChangedDuringTimeout) {
          versions.shift();
        }
        let thirdErr: string | null = null;
        try {
          await gkB.applyAction(uploadId, gitCache);
        } catch (err) {
          thirdErr = err instanceof Error ? err.message : String(err);
        }
        const postsAfterThird = uploadPosts;

        return {
          fencedErr,
          postsWhileFenced,
          retryErr,
          postsAfterRetry,
          uploadedText,
          expectedBody: moduleBody,
          thirdErr,
          postsAfterThird,
        };
      });
    };

    const unchangedRes = await runFencedUpload("661", false);
    const driftedRes = await runFencedUpload("662", true);
    return { unchangedRes, driftedRes };
  }

  async runPass67RegressionScenario(
    userId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const V1 = "11111111-1111-4111-8111-111111111111";
    const VNEW = "33333333-3333-4333-8333-333333333333";

    // Finding 1: same-connection recovery from a fenced pending upload without rejecting/re-staging
    const runSameConnectionRecovery = async () => {
      const workerId = "88888888-8888-4888-8888-888888888671";
      const scriptName = `${ids.scriptName}-p67-f1`;
      const moduleBody = `export default "same-conn-recovery-p67";`;
      let uploadPosts = 0;
      let uploadedText: string | null = null;
      const versions = [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }];
      const versionDetails: Record<string, Record<string, unknown>> = {
        [V1]: { id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [], modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }] },
      };
      const worker = baseMockWorker(scriptName, {
        workerId,
        settings: { compatibility_date: "2026-01-15", bindings: [] },
        versions,
        versionDetails,
        onPostDeployments: () => cfErr(504, "Gateway Timeout after dispatch", 10000),
        onPostVersions: async (ctx) => {
          uploadPosts += 1;
          const parsed = await readMockVersionUpload(ctx);
          uploadedText = parsed.moduleTexts.get("index.js") ?? null;
          return cfOk({ id: VNEW, number: 2 });
        },
      });
      const gkA = this.#workerGatekeeper("workers-p67-f1-a", {
        userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "edit",
      });
      const gkB = this.#workerGatekeeper("workers-p67-f1-b", {
        userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "edit",
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queueA = new RecordingApprovalQueue();
        const queueB = new RecordingApprovalQueue();
        const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

        // Facet A triggers an unknown-outcome fence via 504 on deployVersion
        const deployId = await openWorkerSession(gkA, queueA, async (sA) => {
          await sA.deployVersion({ versions: [{ versionId: V1, percentage: 100 }] });
          return queueA.actions.at(-1)!.id;
        });
        try { await gkA.applyAction(deployId, gitCache); } catch { /* expected unknown outcome */ }

        // Facet B stages an upload and attempts apply while fenced -> retryable, stays pending
        const uploadId = await openWorkerSession(gkB, queueB, async (sB) => {
          await sB.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: moduleBody }],
          });
          return queueB.actions.at(-1)!.id;
        });
        let fencedErr: string | null = null;
        try { await gkB.applyAction(uploadId, gitCache); } catch (err) { fencedErr = err instanceof Error ? err.message : String(err); }

        // Same connection (Facet B) clears the fence WITHOUT rejecting/re-staging the pending upload
        const clearId = await openWorkerSession(gkB, queueB, async (sB) => {
          await sB.clearUnknownOutcomeFence();
          return queueB.actions.at(-1)!.id;
        });
        // A second concurrent recovery action on the same connection is still blocked
        let duplicateRecoveryErr: string | null = null;
        try {
          await openWorkerSession(gkB, queueB, async (sB) => {
            await sB.clearUnknownOutcomeFence();
          });
        } catch (err) {
          duplicateRecoveryErr = err instanceof Error ? err.message : String(err);
        }
        // Approve the same-connection clearUnknownOutcomeFence
        await gkB.applyAction(clearId, gitCache);

        // Now retry Facet B's original upload approval without re-staging
        let retryErr: string | null = null;
        try { await gkB.applyAction(uploadId, gitCache); } catch (err) { retryErr = err instanceof Error ? err.message : String(err); }

        return {
          fencedErr,
          duplicateRecoveryErr,
          retryErr,
          uploadPosts,
          uploadedText,
          expectedBody: moduleBody,
        };
      });
    };

    // Finding 3: upload resolving during deployVersion's deployable-versions fetch must not trim the 100th slot
    const runWindowRace = async (resolveDuringFetch: boolean) => {
      const suffix = resolveDuringFetch ? "673a" : "673b";
      const workerId = `88888888-8888-4888-8888-88888888${suffix}`;
      const scriptName = `${ids.scriptName}-p67-${suffix}`;
      const v100 = "00000000-0000-4000-8000-000000000001";
      // Start with 100 live versions (newest = 100, oldest 100th = v100)
      const versions: Array<{ id: string; number: number; created_on: string }> = [];
      const versionDetails: Record<string, Record<string, unknown>> = {};
      for (let i = 100; i >= 1; i -= 1) {
        const id = `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`;
        versions.push({ id, number: i, created_on: `2026-01-15T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z` });
        versionDetails[id] = { id, number: i, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [], modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa(`export default ${i};`) }] };
      }
      const v101 = "00000000-0000-4000-8000-000000000101";
      let pendingUploadActionId = -1;
      const gk = this.#workerGatekeeper(`workers-p67-${suffix}`, {
        userObjectId: userId, accountId: ids.accountId, scriptName, workerId, access: "edit",
      });
      const worker = baseMockWorker(scriptName, {
        workerId,
        settings: { compatibility_date: "2026-01-15", bindings: [] },
        versions,
        versionDetails,
        onPostVersions: () => {
          // Uploading v101 pushes out v99 so [v101, v100_newest..v1] has 100 deployable versions with v1 at index 99
          versions.splice(1, 1);
          versions.unshift({ id: v101, number: 101, created_on: "2026-01-16T00:00:00Z" });
          versionDetails[v101] = { id: v101, number: 101, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [], modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 101;") }] };
          return cfOk({ id: v101, number: 101 });
        },
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queue = new RecordingApprovalQueue();
        const provId = await openWorkerSession(gk, queue, async (s) => {
          const uploaded = await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 101;" }],
          });
          pendingUploadActionId = queue.actions.at(-1)!.id;
          return uploaded.versionId;
        });
        const splits = [
          { versionId: provId, percentage: 50 },
          { versionId: v100, percentage: 50 },
        ];
        let deployErr: string | null = null;
        let stagedSplits: Array<{ versionId: string; percentage: number }> | null = null;
        try {
          if (resolveDuringFetch) {
            const gitCache = new RpcStub(new TestGitCache());
            const qStub = new RpcStub(queue);
            try {
              const res = await gk.deployWithMidFetchUploadApplyForTest(pendingUploadActionId, gitCache, qStub as unknown as ApprovalQueue, splits);
              stagedSplits = res.versions;
            } finally {
              qStub[Symbol.dispose]();
              gitCache[Symbol.dispose]();
            }
          } else {
            const res = await openWorkerSession(gk, queue, async (s) => await s.deployVersion({ versions: splits }));
            stagedSplits = res.versions;
          }
        } catch (err) {
          deployErr = err instanceof Error ? err.message : String(err);
        }
        return { deployErr, stagedSplits, v100, provId };
      });
    };

    const sameConnRes = await runSameConnectionRecovery();
    const resolvedDuringFetchRes = await runWindowRace(true);
    const unresolvedDuringFetchRes = await runWindowRace(false);
    return { sameConnRes, resolvedDuringFetchRes, unresolvedDuringFetchRes };
  }

  /** Pass 68 Finding 2: uppercase provider UUIDs in deployable versions and deployments match lowercase normalized version IDs. */
  async runPass68RegressionScenario(
    userId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const v1Upper = "00000000-0000-4000-8000-0000000000AA";
    const v2Upper = "00000000-0000-4000-8000-0000000000BB";
    const v1Lower = v1Upper.toLowerCase();
    const v2Lower = v2Upper.toLowerCase();
    const rbWorkerId = "88888888-8888-4888-8888-888888888682";
    const depWorkerId = "88888888-8888-4888-8888-888888888683";
    const rbScript = `${ids.scriptName}-p68-f2-rb`;
    const depScript = `${ids.scriptName}-p68-f2-dep`;
    const gk = this.#workerGatekeeper("workers-p68-f2-rb", {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName: rbScript,
      workerId: rbWorkerId,
      access: "edit",
    });
    const gkDeploy = this.#workerGatekeeper("workers-p68-f2-deploy", {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName: depScript,
      workerId: depWorkerId,
      access: "edit",
    });
    const sharedVersions = [
      { id: v2Upper, number: 2, created_on: "2026-01-16T00:00:00Z" },
      { id: v1Upper, number: 1, created_on: "2026-01-15T00:00:00Z" },
    ];
    const sharedDetails = {
      [v1Lower]: {
        id: v1Upper,
        number: 1,
        main_module: "index.js",
        compatibility_date: "2026-01-15",
        migration_tag: "v1",
        migrations: { new_classes: ["CounterDO"], new_tag: "v1" },
        bindings: [],
        modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 1;") }],
      },
      [v2Lower]: {
        id: v2Upper,
        number: 2,
        main_module: "index.js",
        compatibility_date: "2026-01-15",
        migration_tag: "v1",
        bindings: [],
        modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 2;") }],
      },
    };
    const rbWorker = baseMockWorker(rbScript, {
      workerId: rbWorkerId,
      versions: sharedVersions,
      versionDetails: sharedDetails,
      deployments: [
        { id: "dep-2", created_on: "2026-01-16T00:00:00Z", versions: [{ version_id: v2Upper, percentage: 100 }] },
        { id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1Upper, percentage: 100 }] },
      ],
    });
    const depWorker = baseMockWorker(depScript, {
      workerId: depWorkerId,
      versions: sharedVersions,
      versionDetails: sharedDetails,
      deployments: [
        { id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1Upper, percentage: 100 }] },
      ],
    });
    return await withMockWorkers({ workers: [rbWorker, depWorker] }, async () => {
      let rollbackErr: string | null = null;
      let rollbackVersionId: string | null = null;
      let deployErr: string | null = null;
      let deploySplits: Array<{ versionId: string; percentage: number }> | null = null;
      try {
        const rb = await openWorkerSession(gk, new RecordingApprovalQueue(), async (s) =>
          await s.rollbackDeployment({ versionId: v1Lower, message: "revert uppercase" }),
        );
        rollbackVersionId = rb.versionId;
      } catch (err) {
        rollbackErr = err instanceof Error ? err.message : String(err);
      }
      try {
        const dep = await openWorkerSession(gkDeploy, new RecordingApprovalQueue(), async (s) =>
          await s.deployVersion({
            versions: [
              { versionId: v1Lower, percentage: 50 },
              { versionId: v2Lower, percentage: 50 },
            ],
          }),
        );
        deploySplits = dep.versions;
      } catch (err) {
        deployErr = err instanceof Error ? err.message : String(err);
      }
      return { rollbackErr, rollbackVersionId, deployErr, deploySplits, v1Lower, v2Lower };
    });
  }

  /** Pass 69 Finding 1: interrupted "staged" journal entries still hold the single-mutation fence and remain visible to upload read-back. */
  async runPass69RegressionScenario(
    userId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const workerId = "88888888-8888-4888-8888-888888888691";
    const scriptName = `${ids.scriptName}-p69-f1`;
    const gk = this.#workerGatekeeper("workers-p69-f1", {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName,
      workerId,
      access: "edit",
    });
    const worker = baseMockWorker(scriptName, { workerId });
    return await withMockWorkers({ workers: [worker] }, async () => {
      const uploadQueue = new RecordingApprovalQueue();
      const uploaded = await openWorkerSession(gk, uploadQueue, async (s) =>
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('staged-p69'); } };" }],
          message: "p69 staged upload",
        }),
      );
        const uploadActionId = uploadQueue.actions[0]!.id;
      await gk.markActionStagedForRestartTest(uploadActionId);

      let subdomainErrWhileStaged: string | null = null;
      try {
        await openWorkerSession(gk, new RecordingApprovalQueue(), async (s) =>
          await s.setSubdomain({ enabled: true }),
        );
      } catch (err) {
        subdomainErrWhileStaged = err instanceof Error ? err.message : String(err);
      }

      let chainedDeployErrWhileStaged: string | null = null;
      try {
        await openWorkerSession(gk, new RecordingApprovalQueue(), async (s) =>
          await s.deployVersion({ versions: [{ versionId: uploaded.versionId, percentage: 100 }] }),
        );
      } catch (err) {
        chainedDeployErrWhileStaged = err instanceof Error ? err.message : String(err);
      }

      let readBackByIdErr: string | null = null;
      try {
        await openWorkerSession(gk, new RecordingApprovalQueue(), async (s) =>
          await s.getScriptContent({ versionId: uploaded.versionId }),
        );
      } catch (err) {
        readBackByIdErr = err instanceof Error ? err.message : String(err);
      }
      const readBackLatest = await openWorkerSession(gk, new RecordingApprovalQueue(), async (s) =>
        await s.getScriptContent(),
      );
      const listedVersions = await openWorkerSession(gk, new RecordingApprovalQueue(), async (s) =>
        await s.listVersions(),
      );

      await gk.rejectAction(uploadActionId);

      let subdomainErrAfterReject: string | null = null;
      try {
        await openWorkerSession(gk, new RecordingApprovalQueue(), async (s) =>
          await s.setSubdomain({ enabled: true }),
        );
      } catch (err) {
        subdomainErrAfterReject = err instanceof Error ? err.message : String(err);
      }

      return {
        provId: uploaded.versionId,
        subdomainErrWhileStaged,
        chainedDeployErrWhileStaged,
        readBackByIdErr,
        readBackLatestContent: readBackLatest.modules[0]?.content ?? null,
        listedVersionIds: listedVersions.map((v) => v.id),
        subdomainErrAfterReject,
      };
    });
  }

  /** Pass 70 Findings 1 & 2: reconcileStagedSubmission recovers no-card interrupted staged writes without discarding accepted cards, and listVersions fetches page 2 after a short page 1 with a pending upload. */
  async runPass70RegressionsScenario(
    userId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    // Finding 1a: No-card interrupted staged upload recovered via reconcileStagedSubmission()
    const w1Id = "88888888-8888-4888-8888-888888888701";
    const w1Name = `${ids.scriptName}-p70-f1a`;
    const gk1 = this.#workerGatekeeper("workers-p70-f1a", {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName: w1Name,
      workerId: w1Id,
      access: "edit",
    });
    const w1 = baseMockWorker(w1Name, { workerId: w1Id });
    const f1a = await withMockWorkers({ workers: [w1] }, async () => {
      const lostQueue = new RecordingApprovalQueue();
      const uploaded = await openWorkerSession(gk1, lostQueue, async (s) =>
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('lost-card'); } };" }],
          message: "p70 no-card staged upload",
        }),
      );
      const lostActionId = lostQueue.actions[0]!.id;
      await gk1.markActionStagedForRestartTest(lostActionId);
      const allocsBefore = await gk1.listFileAllocKeys();

      let blockedSubdomainErr: string | null = null;
      try {
        await openWorkerSession(gk1, new RecordingApprovalQueue(), async (s) =>
          await s.setSubdomain({ enabled: true }),
        );
      } catch (err) {
        blockedSubdomainErr = err instanceof Error ? err.message : String(err);
      }

      const recQueue = new RecordingApprovalQueue();
      const firstRec = await openWorkerSession(gk1, recQueue, async (s) =>
        await s.reconcileStagedSubmission(),
      );
      const recAction = recQueue.actions[0]!;

      let dupRecErr: string | null = null;
      try {
        await openWorkerSession(gk1, new RecordingApprovalQueue(), async (s) =>
          await s.reconcileStagedSubmission(),
        );
      } catch (err) {
        dupRecErr = err instanceof Error ? err.message : String(err);
      }

      const listedWhileRecPending = await openWorkerSession(gk1, new RecordingApprovalQueue(), async (s) =>
        (await s.listVersions()).map((v) => v.id),
      );

      const gitCache = new RpcStub(new TestGitCache());
      await gk1.applyAction(recAction.id, gitCache);
      const allocsAfter = await gk1.listFileAllocKeys();
      const afterClearRec = await openWorkerSession(gk1, new RecordingApprovalQueue(), async (s) =>
        await s.reconcileStagedSubmission(),
      );

      let lateOrigApplyErr: string | null = null;
      try {
        await gk1.applyAction(lostActionId, gitCache);
      } catch (err) {
        lateOrigApplyErr = err instanceof Error ? err.message : String(err);
      }

      const subQueue = new RecordingApprovalQueue();
      await openWorkerSession(gk1, subQueue, async (s) =>
        await s.setSubdomain({ enabled: true }),
      );

      return {
        provId: uploaded.versionId,
        allocsBeforeCount: allocsBefore.length,
        allocsAfterCount: allocsAfter.length,
        blockedSubdomainErr,
        firstRecStatus: firstRec.status,
        recActionKind: recAction.description.actionKind,
        recAutoApprovable: recAction.description.autoApprovable,
        dupRecErr,
        listedWhileRecPending,
        afterClearRecStatus: afterClearRec.status,
        lateOrigApplyErr,
        subQueuedCount: subQueue.actions.length,
      };
    });

    // Finding 1b: Queue DID accept original card; approving original card succeeds and stale reconcile card fails safely without discarding it
    const w2Id = "88888888-8888-4888-8888-888888888702";
    const w2Name = `${ids.scriptName}-p70-f1b`;
    const gk2 = this.#workerGatekeeper("workers-p70-f1b", {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName: w2Name,
      workerId: w2Id,
      access: "edit",
    });
    const w2 = baseMockWorker(w2Name, { workerId: w2Id, onPostVersions: () => cfOk({ id: V2_UUID, number: 2 }) });
    const f1b = await withMockWorkers({ workers: [w2] }, async () => {
      const origQueue = new RecordingApprovalQueue();
      await openWorkerSession(gk2, origQueue, async (s) =>
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('accepted-card'); } };" }],
          message: "p70 accepted staged upload",
        }),
      );
      const origActionId = origQueue.actions[0]!.id;
      await gk2.markActionStagedForRestartTest(origActionId);

      const recQueue = new RecordingApprovalQueue();
      await openWorkerSession(gk2, recQueue, async (s) =>
        await s.reconcileStagedSubmission(),
      );
      const recActionId = recQueue.actions[0]!.id;

      // Original card is approved first
        const gitCache = new RpcStub(new TestGitCache());
        await gk2.applyAction(origActionId, gitCache);
        let staleRecApplyErr: string | null = null;
        try { await gk2.applyAction(recActionId, gitCache); } catch (err) { staleRecApplyErr = err instanceof Error ? err.message : String(err); }

      const afterApplyRec = await openWorkerSession(gk2, new RecordingApprovalQueue(), async (s) =>
        await s.reconcileStagedSubmission(),
      );
      return { staleRecApplyErr, afterApplyRecStatus: afterApplyRec.status };
    });

    // Finding 2 (Pass 70 & Pass 71): short page absorbs pending shift so subsequent full pages do not repeat tails
    const w3Id = "88888888-8888-4888-8888-888888888703";
    const w3Name = `${ids.scriptName}-p70-f2`;
    const v1 = V1_UUID;
    const v2 = "00000070-0000-4000-8000-000000000002";
    const v3 = "00000070-0000-4000-8000-000000000003";
    const v4 = "00000070-0000-4000-8000-000000000004";
    const v5 = "00000070-0000-4000-8000-000000000005";
    const v6 = "00000070-0000-4000-8000-000000000006";
    const v7 = "00000070-0000-4000-8000-000000000007";
    const v8 = "00000070-0000-4000-8000-000000000008";
    let shortPageMode = true;
    const w3 = baseMockWorker(w3Name, {
      workerId: w3Id,
      onGetVersions: async (ctx, isModern) => {
        if (isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
      if (shortPageMode) {
        // Page 1 returns 2 rows (< perPage=3), pages 2 and 3 are full (3 rows each) without result_info
        const shortSlices: Record<number, Array<{ id: string; number: number; created_on: string }>> = {
          1: [{ id: v1, number: 8, created_on: "2026-01-18T00:00:00Z" }, { id: v2, number: 7, created_on: "2026-01-17T00:00:00Z" }],
          2: [{ id: v3, number: 6, created_on: "2026-01-16T00:00:00Z" }, { id: v4, number: 5, created_on: "2026-01-15T00:00:00Z" }, { id: v5, number: 4, created_on: "2026-01-14T00:00:00Z" }],
          3: [{ id: v6, number: 3, created_on: "2026-01-13T00:00:00Z" }, { id: v7, number: 2, created_on: "2026-01-12T00:00:00Z" }, { id: v8, number: 1, created_on: "2026-01-11T00:00:00Z" }],
        };
        return cfOk({ items: shortSlices[page] ?? [] });
      }
        // Full page 1 (3 rows == perPage=3), page 2 has 1 row -> carry-over + page 2
        if (page === 1) return cfOk({ items: [{ id: v1, number: 4, created_on: "2026-01-16T00:00:00Z" }, { id: v2, number: 3, created_on: "2026-01-15T00:00:00Z" }, { id: v3, number: 2, created_on: "2026-01-14T00:00:00Z" }] });
        if (page === 2) return cfOk({ items: [{ id: v4, number: 1, created_on: "2026-01-13T00:00:00Z" }] });
        return cfOk({ items: [] });
      },
    });
    const gk3 = this.#workerGatekeeper("workers-p70-f2", {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName: w3Name,
      workerId: w3Id,
      access: "edit",
    });
    const f2 = await withMockWorkers({ workers: [w3] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk3, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const shortP3First = (await s.listVersions({ page: 3, perPage: 3 })).map((x) => x.id);
        const shortP1 = (await s.listVersions({ page: 1, perPage: 3 })).map((x) => x.id);
        const shortP2 = (await s.listVersions({ page: 2, perPage: 3 })).map((x) => x.id);
        const shortP3 = (await s.listVersions({ page: 3, perPage: 3 })).map((x) => x.id);
        const shortP4 = (await s.listVersions({ page: 4, perPage: 3 })).map((x) => x.id);
        shortPageMode = false;
        const fullP1 = (await s.listVersions({ page: 1, perPage: 3 })).map((x) => x.id);
        const fullP2 = (await s.listVersions({ page: 2, perPage: 3 })).map((x) => x.id);
        return { provId: up.versionId, v1, v2, v3, v4, v5, v6, v7, v8, shortP3First, shortP1, shortP2, shortP3, shortP4, fullP1, fullP2 };
      });
    });

    return { f1a, f1b, f2 };
  }

  /** Pass 71 Finding 1: reconnect repairs legacy workers-observability.read-only grants with workers-scripts.metadata_read without adding worker edit scopes. */
  async verifyLegacyObservabilityReconnectScopes(userObjectId: string) {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const account = this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userObjectId));
    const reconnect = await user.reconnect();
    const nonce = new URL(reconnect.url).pathname.split("/").pop()!;
      const flow = await account.beginOAuthFlow(nonce);
      return { scopes: flow?.scopes ?? [] };
  }

  /** Pass 73 Findings 1 & 2: pending listVersions page cap and legacy 404 fallback/fail-closed in getSettings & listVersions. */
  async runPass73RegressionsScenario(
    userId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };

    // Finding 1: pending listVersions rejects page > 5 with 0 version-list requests.
    let versionListHits = 0;
    const w1Id = "73737373-7373-4737-8737-737373737301";
    const w1Name = `${ids.scriptName}-p73-f1`;
    const w1 = baseMockWorker(w1Name, {
      workerId: w1Id,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onGetVersions: () => { versionListHits += 1; return undefined; },
    });
    const gk1 = this.#workerGatekeeper("workers-p73-f1", {
      userObjectId: userId, accountId: ids.accountId, scriptName: w1Name, workerId: w1Id, access: "edit",
    });
    const f1 = await withMockWorkers({ workers: [w1] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk1, queue, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }] });
        const hitsBefore = versionListHits;
        const page6Err = await captureErr(() => s.listVersions({ page: 6, perPage: 1 }));
        const page100Err = await captureErr(() => s.listVersions({ page: 100, perPage: 1 }));
        return { page6Err, page100Err, hitsDuringRejectedPages: versionListHits - hitsBefore };
      });
    });

    // Finding 2: legacy 404 in getSettings & listVersions falls back to modern API or fails closed.
    const w2Id = "73737373-7373-4737-8737-737373737302";
    const w2Name = `${ids.scriptName}-p73-f2`;
    let mode: "modern" | "modern_missing_detail" | "empty" | "both_404" = "modern";
    const w2 = baseMockWorker(w2Name, {
      workerId: w2Id,
      workerExtra: { observability: { enabled: true, logs: { enabled: false } } },
      onGetSettings: () => cfNotFound("legacy settings 404"),
      onGetVersions: (ctx, isModern) => {
        if (!isModern) return cfNotFound("legacy versions 404");
        if (mode === "both_404") return cfNotFound("modern versions 404");
        if (mode === "empty") return cfOk([]);
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        if (page > 1) return cfOk([]);
        return cfOk([{ id: V1_UUID, number: 7, created_on: "2026-01-20T00:00:00Z", source: "api", annotations: { "workers/tag": "v7" } }]);
      },
      onGetVersion: (_ctx, versionId, isModern) => {
        if (!isModern || mode === "empty" || mode === "both_404") return cfNotFound("version 404");
        if (mode === "modern_missing_detail") {
          return versionId === "latest" ? cfOk({ id: V1_UUID, number: 7 }) : cfNotFound("version 404");
        }
        return cfOk({
          id: versionId === "latest" ? V1_UUID : versionId,
          number: 7,
          compatibility_date: "2026-01-20",
          compatibility_flags: ["nodejs_compat"],
          usage_model: "standard",
          bindings: [{ name: "MY_KV", type: "kv_namespace" }],
        });
      },
    });
    const gk2 = this.#workerGatekeeper("workers-p73-f2", {
      userObjectId: userId, accountId: ids.accountId, scriptName: w2Name, workerId: w2Id, access: "read",
    });
    const f2 = await withMockWorkers({ workers: [w2] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk2, queue, async (s) => {
        mode = "modern";
        const rawModernSettings = await s.getSettings();
        const { runtimeSettings: _modernRt, ...modernSettings } = rawModernSettings;
        const modernSettingsSubresources = [...(queue.observations.at(-1)?.subresources ?? [])];
        const modernVersions = await s.listVersions();
        const modernVersionsSubresources = [...(queue.observations.at(-1)?.subresources ?? [])];
      const modernUnfilteredVersions = await s.listVersions({ deployable: false });
      const modernUnfilteredSubresources = [...(queue.observations.at(-1)?.subresources ?? [])];
      let filteredModernVersions: Awaited<ReturnType<typeof s.listVersions>> = [];
      const filteredModernErr = await captureErr(async () => {
        filteredModernVersions = await s.listVersions({ deployable: true });
      });
      const filteredModernSubresources = [...(queue.observations.at(-1)?.subresources ?? [])];

        mode = "modern_missing_detail";
        const missingDetailSettingsErr = await captureErr(() => s.getSettings());

        mode = "empty";
        const rawEmptySettings = await s.getSettings();
        const { runtimeSettings: _emptyRt, ...emptySettings } = rawEmptySettings;
        const emptySettingsDesc = queue.observations.at(-1)?.description ?? "";
        const emptySettingsSubresources = [...(queue.observations.at(-1)?.subresources ?? [])];
        const emptyVersions = await s.listVersions();
        const emptyVersionsSubresources = [...(queue.observations.at(-1)?.subresources ?? [])];
        const emptyUnfilteredVersions = await s.listVersions({ deployable: false });
        const emptyFilteredVersions = await s.listVersions({ deployable: true });

        mode = "both_404";
        const both404SettingsErr = await captureErr(() => s.getSettings());
        const both404VersionsErr = await captureErr(() => s.listVersions());
        const both404UnfilteredErr = await captureErr(() => s.listVersions({ deployable: false }));
        const both404FilteredErr = await captureErr(() => s.listVersions({ deployable: true }));

        return {
          w2Id, v1: V1_UUID,
          modernSettings, modernSettingsSubresources, modernVersions, modernVersionsSubresources,
        modernUnfilteredVersions,
        modernUnfilteredSubresources,
        filteredModernVersions,
        filteredModernSubresources,
        filteredModernErr,
          missingDetailSettingsErr,
          emptySettings, emptySettingsDesc, emptySettingsSubresources, emptyVersions, emptyVersionsSubresources,
          emptyUnfilteredVersions, emptyFilteredVersions,
          both404SettingsErr, both404VersionsErr, both404UnfilteredErr, both404FilteredErr,
        };
      });
    });

    return { f1, f2 };
  }

  /** Pass 78 Findings 1 & 2: pre-dispatch Admin grant recheck on reconnect + orphaned provisional dependent cleanup on unknown-outcome recovery. */
  async runPass78RegressionsScenario(
    adminNarrowUserId: string,
    adminRotateUserId: string,
    editorUserId: string,
    ids: { accountId: string; scriptName: string; adminUserId: string },
  ) {
    const adminUserId = ids.adminUserId;
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const V2_UUID = "00000002-0002-4000-8000-000000000002";

    // Helper: run a real UserAccount reconnect flow (prepareReconnect -> beginOAuthFlow -> acceptAuthCode -> commitReconnect)
    const runRealReconnect = async (userId: string, label: string, scopes: string[]) => {
      const account = this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userId));
      const nonce = `p78-${label}`;
      await account.prepareReconnect(nonce, scopes);
      const flow = await account.beginOAuthFlow(nonce);
      const handoff = await account.acceptAuthCode(`code-${label}`, flow!.oauthNonce);
      const stageId = handoff!.ticket.replace(/^reconnect-/, "");
      await account.commitReconnect(stageId);
    };

    // Finding 1a: Admin -> Editor-only reconnect while deleteScript baseline read is paused -> no DELETE dispatched.
    const w1aId = "78787878-7878-4787-8787-787878787801";
    const w1aName = `${ids.scriptName}-p78-1a`;
    const gk1a = this.#workerGatekeeper("workers-p78-1a", {
      userObjectId: adminNarrowUserId,
      accountId: ids.accountId,
      scriptName: w1aName,
      workerId: w1aId,
      access: "admin",
    });
    let deleteCalls1a = 0;
    const worker1a = baseMockWorker(w1aName, {
      workerId: w1aId,
      onDeleteScript: () => {
        deleteCalls1a += 1;
        return cfOk(null);
      },
    });
    const f1a = await withMockWorkers({ workers: [worker1a] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk1a, queue, async (s) => {
        const deleteRes = await s.deleteScript();
        return { actionId: queue.actions.at(-1)!.id, deleteRes };
      });
    });
    const waitFlag = async (check: () => boolean) => {
      while (!check()) await new Promise((r) => setTimeout(r, 5));
    };
    const apply1a = await (() => {
      let applyVersionsStarted = false;
      let applyVersionsReleased = false;
      let pausedOnce = false;
      const router1aApply = createMockWorkersRouter({ workers: [worker1a] });
      return withMockFetch(async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          return Response.json({
            access_token: "narrowed-editor-token",
            refresh_token: "refresh-narrowed",
            scope: "offline_access workers-scripts.metadata_read workers-scripts.edit",
            expires_in: 3600,
          });
        }
        if (url.endsWith("/client/v4/user")) {
          return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-1", email: "dev@example.com", verified: true } });
        }
        if (url.includes("/versions") && (init?.method ?? "GET").toUpperCase() === "GET" && !pausedOnce) {
          pausedOnce = true;
          applyVersionsStarted = true;
          await waitFlag(() => applyVersionsReleased);
        }
        return await router1aApply(input, init);
      }, async () => {
        const gitCache = new RpcStub(new TestGitCache());
          const applyP = captureErr(() => gk1a.applyAction(f1a.actionId, gitCache));
        await waitFlag(() => applyVersionsStarted);
        try {
          await runRealReconnect(adminNarrowUserId, "narrow", [
            "offline_access",
            "workers-scripts.metadata_read",
            "workers-scripts.edit",
          ]);
        } finally {
          applyVersionsReleased = true;
        }
        const applyErr = await applyP;
        const rawFenceAfter = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, w1aId);
        const fenceAfter = rawFenceAfter ? { fenceId: rawFenceAfter.fenceId, actionLabel: rawFenceAfter.actionLabel } : null;
        return { applyErr, deleteCalls: deleteCalls1a, fenceAfter, deleteRes: f1a.deleteRes };
      });
    })();

    // Finding 1b: Admin reconnect with rotated token mid-baseline-read -> restarts guarded attempt and sends DELETE with rotated token only.
    const w1bId = "78787878-7878-4787-8787-787878787802";
    const w1bName = `${ids.scriptName}-p78-1b`;
    const gk1b = this.#workerGatekeeper("workers-p78-1b", {
      userObjectId: adminRotateUserId,
      accountId: ids.accountId,
      scriptName: w1bName,
      workerId: w1bId,
      access: "admin",
    });
    const deleteAuthHeaders1b: Array<string | null> = [];
    const worker1b = baseMockWorker(w1bName, {
      workerId: w1bId,
      onDeleteScript: (ctx) => {
        deleteAuthHeaders1b.push(ctx.req.headers.get("authorization"));
        return cfOk(null);
      },
    });
    const delId1b = await withMockWorkers({ workers: [worker1b] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk1b, queue, async (s) => {
        await s.deleteScript();
        return queue.actions.at(-1)!.id;
      });
    });
    let versionsCalls1b = 0;
    let rotateVersionsStarted = false;
    let rotateVersionsReleased = false;
    const router1b = createMockWorkersRouter({ workers: [worker1b] });
    const apply1b = await withMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth2/token")) {
        return Response.json({
          access_token: "rotated-admin-token",
          refresh_token: "refresh-rotated",
          scope: "offline_access workers-scripts.metadata_read workers-scripts.edit workers-scripts.admin",
          expires_in: 3600,
        });
      }
      if (url.endsWith("/client/v4/user")) {
        return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-1", email: "dev@example.com", verified: true } });
      }
      if (url.includes("/versions") && (init?.method ?? "GET").toUpperCase() === "GET") {
        versionsCalls1b += 1;
        if (versionsCalls1b === 1) {
          rotateVersionsStarted = true;
          await waitFlag(() => rotateVersionsReleased);
        }
      }
      return await router1b(input, init);
    }, async () => {
      const gitCache = new RpcStub(new TestGitCache());
      const applyP = captureErr(() => gk1b.applyAction(delId1b, gitCache));
      await waitFlag(() => rotateVersionsStarted);
      try {
        await runRealReconnect(adminRotateUserId, "rotate", [
          "offline_access",
          "workers-scripts.metadata_read",
          "workers-scripts.edit",
          "workers-scripts.admin",
        ]);
      } finally {
        rotateVersionsReleased = true;
      }
      const applyErr = await applyP;
      return { applyErr, deleteAuthHeaders: deleteAuthHeaders1b, versionsCalls: versionsCalls1b };
    });

    // Finding 2a: Upload unknown outcome with chained deployVersion -> clearUnknownOutcomeFence clears lock AND fails orphaned dependent deployVersion.
    const w2aId = "78787878-7878-4787-8787-787878787803";
    const w2aName = `${ids.scriptName}-p78-2a`;
    const gk2a = this.#workerGatekeeper("workers-p78-2a", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w2aName,
      workerId: w2aId,
      access: "edit",
    });
    const deployedIds2a: string[] = [];
    const worker2a = baseMockWorker(w2aName, {
      workerId: w2aId,
      onPostVersions: () => cfErr(500, "Transient upload timeout", 10001),
      onPostDeployments: async (ctx) => {
        const body = (await ctx.req.json()) as { versions?: Array<{ version_id?: string }> };
        for (const v of body.versions ?? []) if (v.version_id) deployedIds2a.push(v.version_id);
          return cfOk({ id: "22222222-2222-4222-8222-222222222222", versions: body.versions ?? [] });
      },
    });
    const f2a = await withMockWorkers({ workers: [worker2a] }, async () => {
      const queue = new RecordingApprovalQueue();
      const gitCache = new RpcStub(new TestGitCache());
      return await openWorkerSession(gk2a, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('v2'); } };" }],
        });
        const uploadId = queue.actions.at(-1)!.id;
        await s.deployVersion({ versions: [{ versionId: up.versionId!, percentage: 100 }] });
        const staleDeployId = queue.actions.at(-1)!.id;

        const uploadApplyErr = await captureErr(() => gk2a.applyAction(uploadId, gitCache));
        const fenceBefore = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, w2aId);
        // Simulate that the timed-out upload actually landed on Cloudflare as V2_UUID.
        worker2a.versions!.unshift({ id: V2_UUID, number: 2, created_on: "2026-01-02T00:00:00Z" });
        worker2a.versionDetails![V2_UUID] = { ...worker2a.versionDetails![V1_UUID]!, id: V2_UUID, number: 2 };
        const indetReconcileErr = await captureErr(() => s.reconcileUnknownOutcome());
        const clearRes = await s.clearUnknownOutcomeFence();
        const clearId = queue.actions.at(-1)!.id;
        await gk2a.applyAction(clearId, gitCache);
        const rawFenceAfterClear = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, w2aId);
        const fenceAfterClear = rawFenceAfterClear
          ? { fenceId: rawFenceAfterClear.fenceId, actionLabel: rawFenceAfterClear.actionLabel }
          : null;

        // Stale dependent deployVersion is already failed and cannot dispatch.
        const staleDeployApplyErr = await captureErr(() => gk2a.applyAction(staleDeployId, gitCache));
        const deployCallsBeforeReplacement = deployedIds2a.length;

        // Replacement deployVersion targeting the verified V2_UUID can be staged immediately WITHOUT rejecting staleDeployId first!
        await s.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 100 }] });
        const replacementDeployId = queue.actions.at(-1)!.id;
        await gk2a.applyAction(replacementDeployId, gitCache);
        const rejectStaleErr = await captureErr(() => gk2a.rejectAction(staleDeployId));

        return {
          uploadApplyErr,
          fenceBeforeAction: fenceBefore?.actionLabel ?? null,
          indetReconcileErr,
          clearStatus: clearRes.status,
          fenceAfterClear,
          staleDeployApplyErr,
          deployCallsBeforeReplacement,
          deployedIds: deployedIds2a,
          rejectStaleErr,
        };
      });
    });

    // Finding 2b: Cross-session lock clear -> Session A's clearUnknownOutcomeFence() hits !fence and still retires its orphaned deployVersion.
    const w2bId = "78787878-7878-4787-8787-787878787804";
    const w2bName = `${ids.scriptName}-p78-2b`;
    const gk2bA = this.#workerGatekeeper("workers-p78-2b-a", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w2bName,
      workerId: w2bId,
      access: "edit",
    });
    const gk2bB = this.#workerGatekeeper("workers-p78-2b-b", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w2bName,
      workerId: w2bId,
      access: "edit",
    });
    const worker2b = baseMockWorker(w2bName, {
      workerId: w2bId,
      onPostVersions: () => cfErr(500, "Transient upload timeout B", 10001),
    });
    const f2b = await withMockWorkers({ workers: [worker2b] }, async () => {
      const queueA = new RecordingApprovalQueue();
      const queueB = new RecordingApprovalQueue();
      const gitCache = new RpcStub(new TestGitCache());
      return await openWorkerSession(gk2bA, queueA, async (sA) => {
        const upA = await sA.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('v2b'); } };" }],
        });
        const uploadIdA = queueA.actions.at(-1)!.id;
          await sA.deployVersion({ versions: [{ versionId: upA.versionId!, percentage: 100 }] });
        const staleDeployIdA = queueA.actions.at(-1)!.id;
        await captureErr(() => gk2bA.applyAction(uploadIdA, gitCache));

        // Session B clears the Worker lock.
        await openWorkerSession(gk2bB, queueB, async (sB) => {
          await sB.clearUnknownOutcomeFence();
          const clearIdB = queueB.actions.at(-1)!.id;
          await gk2bB.applyAction(clearIdB, gitCache);
        });

        // Session A now observes no_lock and retires its orphaned dependent deployVersion.
        const clearResA = await sA.clearUnknownOutcomeFence();
        const staleApplyErrA = await captureErr(() => gk2bA.applyAction(staleDeployIdA, gitCache));
        // Session A can immediately stage a replacement deployVersion targeting V1_UUID.
        await sA.deployVersion({ versions: [{ versionId: V1_UUID, percentage: 100 }] });
        const replacementStageIdA = queueA.actions.at(-1)!.id;
        return {
          clearStatusA: clearResA.status,
          staleApplyErrA,
          replacementStaged: replacementStageIdA > staleDeployIdA,
        };
      });
    });

    // Pass 80 Finding 1: UserAccount.getWorker*AccessToken returns token + hasGrant + authority atomically in one RPC.
    const adminAcc = this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(adminRotateUserId));
    const rawAtomicAdmin = await adminAcc.getWorkerAdminAccessToken();
    const atomicAdmin = { token: rawAtomicAdmin.token, hasGrant: rawAtomicAdmin.hasGrant, authority: rawAtomicAdmin.authority };
    const rawAtomicEditor = await adminAcc.getWorkerEditorAccessToken();
    const atomicEditor = { token: rawAtomicEditor.token, hasGrant: rawAtomicEditor.hasGrant, authority: rawAtomicEditor.authority };

    // Pass 80 Finding 2: staged first upload on a pending-creation Worker is readable via getVersion(handle),
    // getScriptContent({ versionId: handle }), and getScriptContent() through the pending session's observation queue.
    const vendor = (this.ctx.exports as unknown as TestExports).TestVendor;
    const createRes = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, `${ids.scriptName}-p80-pending`);
    const pendingFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>("p80-pending-worker", () => ({
      class: createRes.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
    }));
    (createRes as unknown as Disposable)[Symbol.dispose]?.();
    const pendingQueue = new RecordingApprovalQueue();
    const pendingRead = await openWorkerSession(pendingFacet, pendingQueue, async (s) => {
      const up = await s.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('pending-v1'); } };" }],
        message: "initial staged upload",
        tag: "v0-staged",
        compatibilityFlags: ["nodejs_compat"],
        bindings: [{ name: "ENV", type: "plain_text", text: "dev" }],
      });
      const versionId = up.versionId!;
      const obsBefore = pendingQueue.observations.length;
      const rawVersionDetail = await s.getVersion(versionId);
      const rawContentByHandle = await s.getScriptContent({ versionId });
      const rawContentDefault = await s.getScriptContent();
      const obsAdded = pendingQueue.observations.slice(obsBefore);
      const unboundSettingsErr = await captureErr(() => s.getSettings());
      const unboundVersionErr = await captureErr(() => s.getVersion(V1_UUID));
      return {
        versionId,
        versionDetail: {
          id: rawVersionDetail.id,
          message: rawVersionDetail.message,
          tag: rawVersionDetail.tag,
          compatibilityFlags: rawVersionDetail.compatibilityFlags ? [...rawVersionDetail.compatibilityFlags] : undefined,
          bindings: rawVersionDetail.bindings.map((b) => ({ name: b.name, type: b.type })),
        },
        contentByHandle: {
          scriptName: rawContentByHandle.scriptName,
          versionId: rawContentByHandle.versionId,
          mainModule: rawContentByHandle.mainModule,
          modules: rawContentByHandle.modules.map((m) => ({ filename: m.filename, content: m.content })),
        },
        contentDefault: {
          scriptName: rawContentDefault.scriptName,
          versionId: rawContentDefault.versionId,
          mainModule: rawContentDefault.mainModule,
          modules: rawContentDefault.modules.map((m) => ({ filename: m.filename, content: m.content })),
        },
        obsTitles: obsAdded.map((o) => o.title),
        obsSubresources: obsAdded.map((o) => (o.subresources ? [...o.subresources] : undefined)),
        unboundSettingsErr,
        unboundVersionErr,
      };
    });

    // Pass 81 Finding 1: recheck Workers Admin immediately before clearing an Admin mutation lock when reconnect narrows scopes mid-read.
    const w81Id = "78787878-7878-4787-8787-787878787805";
    const w81Name = `${ids.scriptName}-p81-lock`;
    const gk81 = this.#workerGatekeeper("workers-p81-lock", {
      userObjectId: adminRotateUserId,
      accountId: ids.accountId,
      scriptName: w81Name,
      workerId: w81Id,
      access: "admin",
    });
    const malformedBindings = [null, "bad", { name: "BROKEN" }, { name: "KV", type: "kv_namespace" }] as unknown as Array<{ name: string; type: string }>;
    const worker81 = baseMockWorker(w81Name, {
      workerId: w81Id,
      settings: { compatibility_date: "2026-01-15", bindings: malformedBindings },
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, compatibility_date: "2026-01-15", bindings: malformedBindings },
      },
      onDeleteScript: () => cfErr(500, "Transient delete failure"),
    });
    // Pass 81 Finding 2: getSettings() and getVersion() tolerate malformed/null binding rows without throwing.
    const malformedRead = await withMockWorkers({ workers: [worker81] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk81, queue, async (s) => {
        const settings = await s.getSettings();
        const version = await s.getVersion(V1_UUID);
        return {
          settingsBindings: settings.bindings!.map((b) => ({ name: b.name, type: b.type })),
          versionBindings: version.bindings.map((b) => ({ name: b.name, type: b.type })),
        };
      });
    });
    const clearActionId81 = await withMockWorkers({ workers: [worker81] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk81, queue, async (s) => {
        await s.deleteScript();
        const delId = queue.actions.at(-1)!.id;
        const gitCache = new RpcStub(new TestGitCache());
        await captureErr(() => gk81.applyAction(delId, gitCache));
        await s.clearUnknownOutcomeFence();
        return queue.actions.at(-1)!.id;
      });
    });
    let fenceReadStarted = false;
    let fenceReadReleased = false;
    const router81 = createMockWorkersRouter({ workers: [worker81] });
    const narrowClearErr = await withMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth2/token")) {
        return Response.json({
          access_token: "narrowed-p81-editor-token",
          refresh_token: "refresh-p81-narrow",
          scope: "offline_access workers-scripts.metadata_read workers-scripts.edit",
          expires_in: 3600,
        });
      }
      if (url.endsWith("/client/v4/user")) {
        return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-1", email: "dev@example.com", verified: true } });
      }
      if (url.includes(`/workers/workers/${w81Id}`) && (init?.method ?? "GET").toUpperCase() === "GET" && !fenceReadStarted) {
        fenceReadStarted = true;
        await waitFlag(() => fenceReadReleased);
      }
      return await router81(input, init);
    }, async () => {
      const gitCache = new RpcStub(new TestGitCache());
      const clearP = captureErr(() => gk81.applyAction(clearActionId81, gitCache));
      await waitFlag(() => fenceReadStarted);
      try {
        await runRealReconnect(adminRotateUserId, "p81-narrow", [
          "offline_access",
          "workers-scripts.metadata_read",
          "workers-scripts.edit",
        ]);
      } finally {
        fenceReadReleased = true;
      }
      return await clearP;
    });
    const rawFenceAfterNarrow = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, w81Id);
    const fenceAfterNarrow = rawFenceAfterNarrow ? { fenceId: rawFenceAfterNarrow.fenceId, actionLabel: rawFenceAfterNarrow.actionLabel } : null;

    // Pass 82 Finding 1: refuse uploadVersion when baseline carries pending Durable Object migrations; allow when deployed.
    const w82PendingId = "78787878-7878-4787-8787-787878787806";
    const w82PendingName = `${ids.scriptName}-p82-pending`;
    const gk82Pending = this.#workerGatekeeper("workers-p82-pending", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w82PendingName,
      workerId: w82PendingId,
      access: "edit",
    });
    const worker82Pending = baseMockWorker(w82PendingName, {
      workerId: w82PendingId,
      versions: [
        { id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, bindings: [], migration_tag: "v1", migrations: { new_classes: ["CounterDO"], new_tag: "v1" } },
        [V2_UUID]: { id: V2_UUID, number: 2, bindings: [], migrations: { new_classes: ["PendingDO"], old_tag: "v1", new_tag: "v2" } },
      },
      deployments: [{ id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
    });
    const pendingMigRes = await withMockWorkers({ workers: [worker82Pending] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk82Pending, queue, async (s) => {
        const err = await captureErr(() => s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('ok'); } };" }],
        }));
        return { err, queuedCount: queue.actions.length };
      });
    });

    const w82DeployedId = "78787878-7878-4787-8787-787878787807";
    const w82DeployedName = `${ids.scriptName}-p82-deployed`;
    const gk82Deployed = this.#workerGatekeeper("workers-p82-deployed", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w82DeployedName,
      workerId: w82DeployedId,
      access: "edit",
    });
    const worker82Deployed = baseMockWorker(w82DeployedName, {
      workerId: w82DeployedId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, bindings: [], migration_tag: "v1", migrations: { new_classes: ["CounterDO"], new_tag: "v1" } },
      },
      deployments: [{ id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
    });
    const deployedMigRes = await withMockWorkers({ workers: [worker82Deployed] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk82Deployed, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('ok'); } };" }],
        });
        return { hasVersionId: Boolean(up.versionId), queuedCount: queue.actions.length };
      });
    });

    // Pass 82 Finding 2: transient releaseWorkerMutationLease failure retries against the real UserAccount DO in workerd.
    const w82LockKey = `${ids.scriptName}-p82-release-retry`;
    let w82ReleaseAttempts = 0;
    const realUa = this.ctx.exports.UserAccount;
    const flakyExports = {
      UserAccount: {
        idFromName: (name: string) => realUa.idFromName(name),
        get: (id: DurableObjectId) => {
          const stub = realUa.get(id);
          return {
            acquireWorkerMutationLease: (ttlMs?: number, dispatch?: unknown, callerOwnerKey?: string) => stub.acquireWorkerMutationLease(ttlMs, dispatch as never, callerOwnerKey),
            renewWorkerMutationLease: (leaseId: string, ttlMs?: number, dispatch?: unknown) => stub.renewWorkerMutationLease(leaseId, ttlMs, dispatch as never),
            fenceWorkerMutationUnknownOutcome: (leaseId: string, ownerKey: string, actionLabel: string, message: string, requiresAdmin?: boolean) => stub.fenceWorkerMutationUnknownOutcome(leaseId, ownerKey, actionLabel, message, requiresAdmin),
            releaseWorkerMutationLease: async (leaseId: string) => {
              w82ReleaseAttempts += 1;
              if (w82ReleaseAttempts === 1) throw new Error("transient workerd lease release failure");
              return await stub.releaseWorkerMutationLease(leaseId);
            },
          };
        },
      },
    } as unknown as Cloudflare.Exports;
    const firstRetryRes = await withWorkerMutationLock(flakyExports, ids.accountId, w82LockKey, async (markDispatched) => {
      await markDispatched();
      return "first-ok";
    }, { ttlMs: 10_000, ownerKey: "p82-retry", actionLabel: "uploadVersion" });
    const w82FenceAfterRetry = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, w82LockKey);
    const secondWriteAfterRetry = await withWorkerMutationLock(this.ctx.exports, ids.accountId, w82LockKey, async () => "second-ok", { ttlMs: 10_000, ownerKey: "p82-retry-2", actionLabel: "uploadVersion" });
    const releaseRetryRes = { firstRetryRes, releaseAttempts: w82ReleaseAttempts, fenceAfterRetry: w82FenceAfterRetry ? { fenceId: w82FenceAfterRetry.fenceId, actionLabel: w82FenceAfterRetry.actionLabel } : null, secondWriteAfterRetry };

    // Pass 83 Finding 1: /deployments 404 fails closed on non-empty Workers during staging and apply,
    // while confirmed empty deployments (200 []) and 0-version Workers (empty + 404) succeed through TestHooks DO.
    const w83NotFoundId = "78787878-7878-4787-8787-787878787808";
    const w83NotFoundName = `${ids.scriptName}-p83-dep404`;
    const gk83NotFound = this.#workerGatekeeper("workers-p83-dep404", {
      userObjectId: adminUserId, accountId: ids.accountId, scriptName: w83NotFoundName, workerId: w83NotFoundId, access: "admin",
    });
    const w83NonEmptyDep404 = baseMockWorker(w83NotFoundName, {
      workerId: w83NotFoundId,
      versions: [{ id: V1_UUID, number: 1 }],
      onGetDeployments: () => cfNotFound("legacy deployments route 404"),
    });
    const dep404NonEmptyStageRes = await withMockWorkers({ workers: [w83NonEmptyDep404] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gk83NotFound, queue, async (s) => {
        const delErr = await captureErr(() => s.deleteScript());
        const deployErr = await captureErr(() => s.deployVersion({ versions: [{ versionId: V1_UUID, percentage: 100 }] }));
        return { delErr, deployErr, queuedCount: queue.actions.length };
      });
    });

    let dep404ApplyMode: "empty200" | "404" = "empty200";
    let dep404ApplyDeletes = 0;
    const w83ApplyFlipId = "78787878-7878-4787-8787-787878787809";
    const w83ApplyFlipName = `${ids.scriptName}-p83-dep404-apply`;
    const gk83ApplyFlip = this.#workerGatekeeper("workers-p83-dep404-apply", {
      userObjectId: adminUserId, accountId: ids.accountId, scriptName: w83ApplyFlipName, workerId: w83ApplyFlipId, access: "admin",
    });
    const w83ApplyFlipWorker = baseMockWorker(w83ApplyFlipName, {
      workerId: w83ApplyFlipId,
      versions: [{ id: V1_UUID, number: 1 }],
      onGetDeployments: () => dep404ApplyMode === "empty200" ? cfOk({ deployments: [] }) : cfNotFound("transient 404 on apply"),
      onDeleteScript: () => { dep404ApplyDeletes += 1; return cfOk(null); },
    });
    const dep404ApplyRes = await withMockWorkers({ workers: [w83ApplyFlipWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const staged = await openWorkerSession(gk83ApplyFlip, queue, async (s) => {
        await s.deleteScript();
        return queue.actions.at(-1)!;
      });
      dep404ApplyMode = "404";
      const gitCache = new RpcStub(new TestGitCache());
      const applyErr = await captureErr(() => gk83ApplyFlip.applyAction(staged.id, gitCache));
      return { queuedCount: queue.actions.length, applyErr, deleteCalls: dep404ApplyDeletes };
    });

    let empty200Deletes = 0;
    const w83Empty200Id = "78787878-7878-4787-8787-787878787810";
    const w83Empty200Name = `${ids.scriptName}-p83-dep200`;
    const gk83Empty200 = this.#workerGatekeeper("workers-p83-dep200", {
      userObjectId: adminUserId, accountId: ids.accountId, scriptName: w83Empty200Name, workerId: w83Empty200Id, access: "admin",
    });
    const w83Empty200Worker = baseMockWorker(w83Empty200Name, {
      workerId: w83Empty200Id,
      versions: [{ id: V1_UUID, number: 1 }],
      onGetDeployments: () => cfOk({ deployments: [] }),
      onDeleteScript: () => { empty200Deletes += 1; return cfOk(null); },
    });
    const dep200EmptyRes = await withMockWorkers({ workers: [w83Empty200Worker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const staged = await openWorkerSession(gk83Empty200, queue, async (s) => {
        await s.deleteScript();
        return queue.actions.at(-1)!;
      });
      await gk83Empty200.applyAction(staged.id, new RpcStub(new TestGitCache()));
      return { queuedCount: queue.actions.length, deleteCalls: empty200Deletes };
    });

    let zeroVerDeletes = 0;
    const w83ZeroId = "78787878-7878-4787-8787-787878787811";
    const w83ZeroName = `${ids.scriptName}-p83-zero`;
    const gk83Zero = this.#workerGatekeeper("workers-p83-zero", {
      userObjectId: adminUserId, accountId: ids.accountId, scriptName: w83ZeroName, workerId: w83ZeroId, access: "admin",
    });
    const w83ZeroWorker = baseMockWorker(w83ZeroName, {
      workerId: w83ZeroId,
      versions: [],
      onGetDeployments: () => cfNotFound("0-version worker has no deployments"),
      onDeleteScript: () => { zeroVerDeletes += 1; return cfOk(null); },
    });
    const dep404ZeroVerRes = await withMockWorkers({ workers: [w83ZeroWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const staged = await openWorkerSession(gk83Zero, queue, async (s) => {
        await s.deleteScript();
        return queue.actions.at(-1)!;
      });
      await gk83Zero.applyAction(staged.id, new RpcStub(new TestGitCache()));
      return { queuedCount: queue.actions.length, deleteCalls: zeroVerDeletes };
    });

    // Pass 83 Finding 2: selective removeBindings preserves secrets without Admin for non-secret removal,
    // requires Admin for secret removal, and sends explicit inherit entries without keep_bindings.
    const w83RemoveId = "78787878-7878-4787-8787-787878787812";
    const w83RemoveName = `${ids.scriptName}-p83-remove`;
    const gk83RemoveEditor = this.#workerGatekeeper("workers-p83-remove-ed", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w83RemoveName, workerId: w83RemoveId, access: "edit",
    });
    const gk83RemoveAdmin = this.#workerGatekeeper("workers-p83-remove-adm", {
      userObjectId: adminUserId, accountId: ids.accountId, scriptName: w83RemoveName, workerId: w83RemoveId, access: "admin",
    });
    const uploadedMetaRecords: Array<{ url: string; hasKeepBindings: boolean; bindings: Array<{ name: string; type: string; text?: string }> }> = [];
    const w83RemoveWorker = baseMockWorker(w83RemoveName, {
      workerId: w83RemoveId,
      versions: [{ id: V1_UUID, number: 1 }],
      secrets: [{ name: "STRIPE_API_KEY", type: "secret_text" }],
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [
          { name: "OLD_VAR", type: "plain_text", text: "drop-me" },
          { name: "KEEP_KV", type: "kv_namespace", namespace_id: "kv-1" },
          { name: "STRIPE_API_KEY", type: "secret_text" },
        ],
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID, number: 1,
          bindings: [
            { name: "OLD_VAR", type: "plain_text", text: "drop-me" },
            { name: "KEEP_KV", type: "kv_namespace", namespace_id: "kv-1" },
            { name: "STRIPE_API_KEY", type: "secret_text" },
          ],
        },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        uploadedMetaRecords.push({
          url: ctx.url.search,
          hasKeepBindings: "keep_bindings" in parsed.metadata,
          bindings: (parsed.metadata.bindings ?? []) as Array<{ name: string; type: string; text?: string }>,
        });
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const removeBindingsRes = await withMockWorkers({ workers: [w83RemoveWorker] }, async () => {
      const editorQueue = new RecordingApprovalQueue();
      const editorNonSecret = await openWorkerSession(gk83RemoveEditor, editorQueue, async (s) => {
        const missingErr = await captureErr(() => s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          removeBindings: ["NO_SUCH_BINDING"],
        }));
        const secretByEditorErr = await captureErr(() => s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          removeBindings: ["STRIPE_API_KEY"],
        }));
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          bindings: [{ name: "NEW_VAR", type: "plain_text", text: "added" }],
          removeBindings: ["OLD_VAR"],
        });
        const pendingDetail = await s.getVersion(up.versionId);
        return {
          missingErr,
          secretByEditorErr,
          pendingBindings: pendingDetail.bindings,
          stagedId: editorQueue.actions.at(-1)!.id,
          stagedAutoApproved: editorQueue.actions.at(-1)!.description.autoApprovable ?? false,
        };
      });
      await gk83RemoveEditor.applyAction(editorNonSecret.stagedId, new RpcStub(new TestGitCache()));

      const adminQueue = new RecordingApprovalQueue();
      const adminSecret = await openWorkerSession(gk83RemoveAdmin, adminQueue, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          removeBindings: ["STRIPE_API_KEY"],
        });
        return {
          stagedId: adminQueue.actions.at(-1)!.id,
          stagedAutoApproved: adminQueue.actions.at(-1)!.description.autoApprovable ?? false,
        };
      });

      await gk83RemoveAdmin.applyAction(adminSecret.stagedId, new RpcStub(new TestGitCache()));

      return {
        missingErr: editorNonSecret.missingErr,
        secretByEditorErr: editorNonSecret.secretByEditorErr,
        pendingBindings: editorNonSecret.pendingBindings,
        editorAutoApproved: editorNonSecret.stagedAutoApproved,
        adminAutoApproved: adminSecret.stagedAutoApproved,
        uploads: uploadedMetaRecords,
      };
    });

    // Pass 84: preserve assets binding and keep_assets bundle independently during selective removal.
    const w84AssetsId = "78787878-7878-4787-8787-787878787813";
    const w84AssetsName = `${ids.scriptName}-p84-assets`;
    const gk84AssetsKeep = this.#workerGatekeeper("workers-p84-assets-keep", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w84AssetsName, workerId: w84AssetsId, access: "edit",
    });
    const gk84AssetsDrop = this.#workerGatekeeper("workers-p84-assets-drop", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w84AssetsName, workerId: w84AssetsId, access: "edit",
    });
    const assetsUploadMeta: Array<{ url: string; keepAssets: boolean | null; hasKeepBindings: boolean; bindings: Array<{ name: string; type: string }> }> = [];
    const w84AssetsWorker = baseMockWorker(w84AssetsName, {
      workerId: w84AssetsId,
      versions: [{ id: V1_UUID, number: 1 }],
      secrets: [{ name: "STRIPE_API_KEY", type: "secret_text" }],
      settings: {
        compatibility_date: "2026-01-15",
        assets: { config: { html_handling: "auto-trailing-slash" } },
        bindings: [
          { name: "ASSETS", type: "assets" },
          { name: "OLD_VAR", type: "plain_text", text: "drop-me" },
          { name: "KEEP_KV", type: "kv_namespace", namespace_id: "kv-1" },
          { name: "STRIPE_API_KEY", type: "secret_text" },
        ],
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID, number: 1,
          bindings: [
            { name: "ASSETS", type: "assets" },
            { name: "OLD_VAR", type: "plain_text", text: "drop-me" },
            { name: "KEEP_KV", type: "kv_namespace", namespace_id: "kv-1" },
            { name: "STRIPE_API_KEY", type: "secret_text" },
          ],
        },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        assetsUploadMeta.push({
          url: ctx.url.search,
          keepAssets: typeof parsed.metadata.keep_assets === "boolean" ? parsed.metadata.keep_assets : null,
          hasKeepBindings: "keep_bindings" in parsed.metadata,
          bindings: (parsed.metadata.bindings ?? []) as Array<{ name: string; type: string }>,
        });
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const assetsSelectiveRemoveRes = await withMockWorkers({ workers: [w84AssetsWorker] }, async () => {
      const keepQueue = new RecordingApprovalQueue();
      const keepAssetsStage = await openWorkerSession(gk84AssetsKeep, keepQueue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          removeBindings: ["OLD_VAR"],
        });
        const detail = await s.getVersion(up.versionId);
        return { pendingBindings: detail.bindings, stagedId: keepQueue.actions.at(-1)!.id, autoApproved: keepQueue.actions.at(-1)!.description.autoApprovable ?? false };
      });
      await gk84AssetsKeep.applyAction(keepAssetsStage.stagedId, new RpcStub(new TestGitCache()));

      const dropQueue = new RecordingApprovalQueue();
      const dropAssetsStage = await openWorkerSession(gk84AssetsDrop, dropQueue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          removeBindings: ["ASSETS"],
        });
        const detail = await s.getVersion(up.versionId);
        return { pendingBindings: detail.bindings, stagedId: dropQueue.actions.at(-1)!.id, autoApproved: dropQueue.actions.at(-1)!.description.autoApprovable ?? false };
      });
      await gk84AssetsDrop.applyAction(dropAssetsStage.stagedId, new RpcStub(new TestGitCache()));

      return {
        keepAssetsPendingBindings: keepAssetsStage.pendingBindings,
        keepAssetsAutoApproved: keepAssetsStage.autoApproved,
        dropAssetsPendingBindings: dropAssetsStage.pendingBindings,
        dropAssetsAutoApproved: dropAssetsStage.autoApproved,
        uploads: assetsUploadMeta,
      };
    });

    return { apply1a, apply1b, f2a, f2b, v2: V2_UUID, atomicAdmin, atomicEditor, pendingRead, malformedRead, narrowClearErr, fenceAfterNarrow, pendingMigRes, deployedMigRes, releaseRetryRes, dep404NonEmptyStageRes, dep404ApplyRes, dep200EmptyRes, dep404ZeroVerRes, removeBindingsRes, assetsSelectiveRemoveRes };
  }

  /** Pass 85 Findings 1 & 2: pinned-version selective removal and active-deployment getSettings() fallback. */
  async runPass85RegressionsScenario(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
    observers?: { activeOnlyObserverUserId: string; draftOnlyObserverUserId: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const V2_UUID = "00000002-0002-4000-8000-000000000002";
    // Pass 85 Finding 1: selective removal inherits only bindings present on the pinned version (never stale deployed-only secrets from /settings or /secrets), while keeping the conservative Admin check on secret overwrite.
    const w85StaleId = "78787878-7878-4787-8787-787878787814";
    const w85StaleName = `${ids.scriptName}-p85-stale-secret`;
    const gk85Stale = this.#workerGatekeeper("workers-p85-stale-secret", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w85StaleName, workerId: w85StaleId, access: "edit",
    });
    const staleUploads: Array<{ url: string; bindings: Array<{ name: string; type: string }> }> = [];
    const w85StaleWorker = baseMockWorker(w85StaleName, {
      workerId: w85StaleId,
      versions: [{ id: V1_UUID, number: 1 }],
      secrets: [{ name: "PINNED_SECRET", type: "secret_text" }, { name: "STALE_DEPLOYED_SECRET", type: "secret_text" }],
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [
          { name: "OLD_VAR", type: "plain_text", text: "drop-me" },
          { name: "KEEP_KV", type: "kv_namespace", namespace_id: "kv-1" },
          { name: "PINNED_SECRET", type: "secret_text" },
          { name: "STALE_DEPLOYED_SECRET", type: "secret_text" },
        ],
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID, number: 1,
          bindings: [
            { name: "OLD_VAR", type: "plain_text", text: "drop-me" },
            { name: "KEEP_KV", type: "kv_namespace", namespace_id: "kv-1" },
            { name: "PINNED_SECRET", type: "secret_text" },
          ],
        },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        staleUploads.push({
          url: ctx.url.search,
          bindings: (parsed.metadata.bindings ?? []) as Array<{ name: string; type: string }>,
        });
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const staleSecretRemoveRes = await withMockWorkers({ workers: [w85StaleWorker] }, async () => {
      const q = new RecordingApprovalQueue();
      const stage = await openWorkerSession(gk85Stale, q, async (s) => {
        const removeStaleErr = await captureErr(() => s.uploadVersion({
          mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }], removeBindings: ["STALE_DEPLOYED_SECRET"],
        }));
        const overwriteStaleErr = await captureErr(() => s.uploadVersion({
          mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }],
          bindings: [{ name: "STALE_DEPLOYED_SECRET", type: "plain_text", text: "override" }],
        }));
        const up = await s.uploadVersion({
          mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }], removeBindings: ["OLD_VAR"],
        });
        const detail = await s.getVersion(up.versionId);
        return { removeStaleErr, overwriteStaleErr, pendingBindings: detail.bindings, stagedId: q.actions.at(-1)!.id };
      });
      await gk85Stale.applyAction(stage.stagedId, new RpcStub(new TestGitCache()));
      return { removeStaleErr: stage.removeStaleErr, overwriteStaleErr: stage.overwriteStaleErr, pendingBindings: stage.pendingBindings, uploads: staleUploads };
    });

    // Pass 85 Finding 2: getSettings() fallback on legacy /settings 404 resolves the active 100% deployment (never draft latest uploaded version) and fails closed on split/empty/404 deployments.
    const w85SettingsId = "78787878-7878-4787-8787-787878787815";
    const w85SettingsName = `${ids.scriptName}-p85-active-settings`;
    const gk85Settings = this.#workerGatekeeper("workers-p85-active-settings", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w85SettingsName, workerId: w85SettingsId, access: "read",
    });
    let depMode: "active_v1" | "split" | "empty" | "not_found" = "active_v1";
    const w85SettingsWorker = baseMockWorker(w85SettingsName, {
      workerId: w85SettingsId,
      versions: [{ id: V2_UUID, number: 2 }, { id: V1_UUID, number: 1 }],
      onGetSettings: () => cfNotFound("legacy settings 404"),
      onGetDeployments: () => {
        if (depMode === "not_found") return cfNotFound("deployments 404");
        if (depMode === "empty") return cfOk({ deployments: [] });
        if (depMode === "split") return cfOk({ deployments: [{ id: "dep-split", versions: [{ version_id: V1_UUID, percentage: 50 }, { version_id: V2_UUID, percentage: 50 }] }] });
        return cfOk({ deployments: [{ id: "dep-active", versions: [{ version_id: V1_UUID, percentage: 100 }] }] });
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID, number: 1, compatibility_date: "2026-01-10", limits: { cpu_ms: 50 },
          bindings: [{ name: "ACTIVE_KV", type: "kv_namespace", namespace_id: "kv-active" }],
        },
        [V2_UUID]: {
          id: V2_UUID, number: 2, compatibility_date: "2026-02-20", limits: { cpu_ms: 999 },
          bindings: [{ name: "DRAFT_VAR", type: "plain_text", text: "not-deployed" }],
        },
      },
    });
    const w85Router = createMockWorkersRouter({ workers: [w85SettingsWorker] });
    const activeSettingsRes = await withMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const auth =
        (input instanceof Request ? input.headers.get("authorization") : null) ??
        (init?.headers instanceof Headers
          ? init.headers.get("authorization")
          : Array.isArray(init?.headers)
            ? init.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1]
            : (init?.headers as Record<string, string> | undefined)?.authorization ?? (init?.headers as Record<string, string> | undefined)?.Authorization);
      const parsed = new URL(url);
      const isActiveVersionPath = parsed.pathname.endsWith(`/workers/workers/${w85SettingsId}/versions/${V1_UUID}`);
      const isDraftOrLatestPath = parsed.pathname.endsWith(`/workers/workers/${w85SettingsId}/versions/${V2_UUID}`)
        || parsed.pathname.endsWith(`/workers/workers/${w85SettingsId}/versions/latest`);
      if (auth?.endsWith("oauth-p85-active-only") && isDraftOrLatestPath) {
        return Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });
      }
      if (auth?.endsWith("oauth-p85-draft-only") && isActiveVersionPath) {
        return Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });
      }
      return w85Router(input, init);
    }, async () => {
      const q = new RecordingApprovalQueue();
      const sessionRes = await openWorkerSession(gk85Settings, q, async (s) => {
        depMode = "active_v1";
        const rawActive = await s.getSettings();
        const active = {
          compatibilityDate: rawActive.compatibilityDate,
          bindings: rawActive.bindings,
          runtimeSettingsJson: JSON.stringify(rawActive.runtimeSettings ?? null),
        };
        const activeSubresources = q.observations.flatMap((o) => o.subresources ?? []);
        depMode = "split";
        const splitErr = await captureErr(() => s.getSettings());
        depMode = "empty";
        const emptyErr = await captureErr(() => s.getSettings());
        depMode = "not_found";
        const notFoundErr = await captureErr(() => s.getSettings());
        return { active, activeSubresources, splitErr, emptyErr, notFoundErr };
      });
      const exports = this.ctx.exports as unknown as TestExports;
      const activeAllowedObserverIds = observers
        ? (await gk85Settings.verifyObserverAccess(
            [
              { id: "active-only", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observers.activeOnlyObserverUserId } }) },
              { id: "draft-only", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observers.draftOnlyObserverUserId } }) },
            ],
            sessionRes.activeSubresources,
          )).allowedObserverIds
        : [];
      return { ...sessionRes, workerId: w85SettingsId, activeVersionId: V1_UUID, activeAllowedObserverIds };
    });

    // Pass 87 Finding 1: listVersions({ deployable: true }) consistently queries the full 100-version window before, during, and after an upload (not falling back to 20-item pages once the upload finishes).
    const w87Id = "87878787-8787-4787-8787-878787878701";
    const w87Name = `${ids.scriptName}-p87-window`;
    const gk87 = this.#workerGatekeeper("workers-p87-window", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w87Name, workerId: w87Id, access: "edit",
    });
    const liveVersions87 = Array.from({ length: 100 }, (_, i) => {
      const num = 100 - i;
      const hex = num.toString(16).padStart(12, "0");
      return { id: `00000087-0000-4000-8000-${hex}`, number: num, created_on: "2026-01-15T00:00:00Z" };
    });
    const oldestId87 = liveVersions87[99]!.id;
    const secondOldestId87 = liveVersions87[98]!.id;
    const uploadedV101Id = "00000087-0000-4000-8000-000000000101";
    const versionQueries: Array<{ deployable: string | null; page: string | null; perPage: string | null }> = [];
    const deploymentQueriesPerPage: Array<string | null> = [];
    const latestId87 = liveVersions87[0]!.id;
    const w87Deployments = [
      { id: "dep-p87-init", versions: [{ version_id: latestId87, percentage: 100 }] },
      { id: "dep-p87-prev", versions: [{ version_id: secondOldestId87, percentage: 100 }] },
    ];
    const w87Worker = baseMockWorker(w87Name, {
      workerId: w87Id,
      versions: liveVersions87,
      versionDetails: {
        [latestId87]: { id: latestId87, number: 100, compatibility_date: "2026-01-15", bindings: [] },
        [secondOldestId87]: { id: secondOldestId87, number: 2, compatibility_date: "2026-01-15", bindings: [] },
        [uploadedV101Id]: { id: uploadedV101Id, number: 101, compatibility_date: "2026-01-15", bindings: [] },
      },
      onGetDeployments: (ctx) => {
        const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
        const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
        deploymentQueriesPerPage.push(ctx.url.searchParams.get("per_page"));
        return cfOk({ deployments: w87Deployments.slice((page - 1) * perPage, page * perPage) });
      },
      onGetVersions: (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const deployable = ctx.url.searchParams.get("deployable");
        if (!isModern) versionQueries.push({ deployable, page: ctx.url.searchParams.get("page"), perPage: ctx.url.searchParams.get("per_page") });
        const start = (page - 1) * perPage;
        const slice = liveVersions87.slice(start, start + perPage);
        return isModern ? cfOk(slice) : cfOk({ items: slice });
      },
      onPostVersions: async () => {
        liveVersions87.unshift({ id: uploadedV101Id, number: 101, created_on: "2026-01-16T00:00:00Z" });
        return cfOk({ id: uploadedV101Id, number: 101 });
      },
      onPostDeployments: async () => cfOk({ id: "dep-p87-rollback", versions: [{ version_id: secondOldestId87, percentage: 100 }] }),
    });
    const deployableWindowRes = await withMockWorkers({ workers: [w87Worker] }, async () => {
      const q = new RecordingApprovalQueue();
      return await openWorkerSession(gk87, q, async (s) => {
        const beforeDefault = await s.listVersions({ deployable: true });
        const beforePaged = await s.listVersions({ deployable: true, page: 5, perPage: 5 });
        const plainPage = await s.listVersions();
        const up = await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }] });
        const uploadActionId = q.actions.at(-1)!.id;
        const duringPending = await s.listVersions({ deployable: true });
        await gk87.applyAction(uploadActionId, new RpcStub(new TestGitCache()));
        const afterUpload = await s.listVersions({ deployable: true });
        const afterUploadPaged = await s.listVersions({ deployable: true, page: 3, perPage: 10 });
        let undeployedRollbackErr: string | null = null;
        try {
          await s.rollbackDeployment({ versionId: uploadedV101Id });
        } catch (err) {
          undeployedRollbackErr = err instanceof Error ? err.message : String(err);
        }
        const rb = await s.rollbackDeployment({ versionId: secondOldestId87 });
        return {
          beforeLen: beforeDefault.length,
          beforeLastId: beforeDefault.at(-1)?.id ?? null,
          beforePagedLen: beforePaged.length,
          plainPageLen: plainPage.length,
          duringLen: duringPending.length,
          duringFirstId: duringPending[0]?.id ?? null,
          duringLastId: duringPending.at(-1)?.id ?? null,
          afterLen: afterUpload.length,
          afterFirstId: afterUpload[0]?.id ?? null,
          afterLastId: afterUpload.at(-1)?.id ?? null,
          afterPagedLen: afterUploadPaged.length,
          undeployedRollbackErr,
          rollbackTarget: rb.versionId,
          provId: up.versionId,
          oldestId: oldestId87,
          secondOldestId: secondOldestId87,
          uploadedId: uploadedV101Id,
          deployableQueriesPerPage: versionQueries.filter((vq) => vq.deployable === "true").map((vq) => vq.perPage),
          deploymentQueriesPerPage,
        };
      });
    });

    // Pass 88 Finding 1: static-asset Worker with existing _headers/_redirects modules requires manual approval on code-only upload (while preserving keep_assets: true), whereas non-asset Worker auto-approves.
    const w88AssetsId = "88888888-8888-4888-8888-888888888801";
    const w88AssetsName = `${ids.scriptName}-p88-assets`;
    const gk88Assets = this.#workerGatekeeper("workers-p88-assets", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w88AssetsName,
      workerId: w88AssetsId,
      access: "edit",
    });
    let assetsKeepFlag: boolean | null = null;
    const w88AssetsWorker = baseMockWorker(w88AssetsName, {
      workerId: w88AssetsId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [{ name: "ASSETS", type: "assets" }],
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          assets: { config: { html_handling: "auto-trailing-slash" } },
          bindings: [{ name: "ASSETS", type: "assets" }],
          modules: [
            { name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") },
            { name: "_headers", content_type: "text/plain", content_base64: btoa("/*\n  X-Frame-Options: DENY\n") },
            { name: "_redirects", content_type: "text/plain", content_base64: btoa("/old /new 301\n") },
          ],
        },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        assetsKeepFlag = typeof parsed.metadata["keep_assets"] === "boolean" ? parsed.metadata["keep_assets"] : null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const w88PlainId = "88888888-8888-4888-8888-888888888802";
    const w88PlainName = `${ids.scriptName}-p88-plain`;
    const gk88Plain = this.#workerGatekeeper("workers-p88-plain", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w88PlainName,
      workerId: w88PlainId,
      access: "edit",
    });
    const w88PlainWorker = baseMockWorker(w88PlainName, {
      workerId: w88PlainId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
    });
    const assetsHeaderRulesRes = await withMockWorkers({ workers: [w88AssetsWorker, w88PlainWorker] }, async () => {
      const qAssets = new RecordingApprovalQueue();
      const assetsAction = await openWorkerSession(gk88Assets, qAssets, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        return qAssets.actions.at(-1)!;
      });
      await gk88Assets.applyAction(assetsAction.id, new RpcStub(new TestGitCache()));
      const qPlain = new RecordingApprovalQueue();
      const plainAction = await openWorkerSession(gk88Plain, qPlain, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        return qPlain.actions.at(-1)!;
      });
      return {
        assetsAutoApprovable: assetsAction.description.autoApprovable ?? false,
        assetsKeepFlag,
        assetsCardJson: JSON.stringify(assetsAction.description),
        plainAutoApprovable: plainAction.description.autoApprovable ?? false,
        plainCardJson: JSON.stringify(plainAction.description),
      };
    });

    // Pass 90 Finding 1: uploadVersion authorizes live Worker/version metadata before exposing config in upload cards.
    const w90AuthId = "90909090-9090-4090-8090-909090909001";
    const w90AuthName = `${ids.scriptName}-p90-auth`;
    const gk90Auth = this.#workerGatekeeper("workers-p90-auth", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w90AuthName,
      workerId: w90AuthId,
      access: "edit",
    });
    const w90AuthWorker = baseMockWorker(w90AuthName, {
      workerId: w90AuthId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [{ name: "ASSETS", type: "assets" }],
        assets: { config: { html_handling: "auto-trailing-slash" } },
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [{ name: "ASSETS", type: "assets" }],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
    });
    const w90ZeroId = "90909090-9090-4090-8090-909090909002";
    const w90ZeroName = `${ids.scriptName}-p90-zero`;
    const gk90Zero = this.#workerGatekeeper("workers-p90-zero", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w90ZeroName,
      workerId: w90ZeroId,
      access: "edit",
    });
    const w90ZeroWorker = baseMockWorker(w90ZeroName, {
      workerId: w90ZeroId,
      versions: [],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {},
    });
    const uploadAuthRes = await withMockWorkers({ workers: [w90AuthWorker, w90ZeroWorker] }, async () => {
      const qDenied = new RecordingApprovalQueue("Observer access denied");
      let deniedErr: string | null = null;
      await openWorkerSession(gk90Auth, qDenied, async (s) => {
        try {
          await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        } catch (err) {
          deniedErr = err instanceof Error ? err.message : String(err);
        }
      });
      const filesAfterDenied = await gk90Auth.listFileAllocKeys();
        const qAllowed = new RecordingApprovalQueue();
        const authUpload = await openWorkerSession(gk90Auth, qAllowed, async (s) =>
          s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] }),
        );
        const qAllowedRead = new RecordingApprovalQueue();
        await openWorkerSession(gk90Auth, qAllowedRead, async (s) => {
          await s.getVersion(authUpload.versionId);
        });
        const qZeroDenied = new RecordingApprovalQueue("Observer access denied");
        let zeroDeniedErr: string | null = null;
        await openWorkerSession(gk90Zero, qZeroDenied, async (s) => {
          try {
            await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v1';" }] });
          } catch (err) {
            zeroDeniedErr = err instanceof Error ? err.message : String(err);
          }
        });
        const qZeroAllowed = new RecordingApprovalQueue();
        await openWorkerSession(gk90Zero, qZeroAllowed, async (s) => {
          await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v1';" }] });
        });
        return {
          deniedErr,
          deniedActionsCount: qDenied.actions.length,
          filesAfterDeniedCount: filesAfterDenied.length,
          allowedObsSubresources: qAllowed.observations.map((o) => [...(o.subresources ?? [])]),
          allowedReadObsSubresources: qAllowedRead.observations.map((o) => [...(o.subresources ?? [])]),
          zeroDeniedErr,
          zeroDeniedActionsCount: qZeroDenied.actions.length,
          zeroAllowedObsSubresources: qZeroAllowed.observations.map((o) => [...(o.subresources ?? [])]),
          w90AuthId,
          w90ZeroId,
        };
    });

    // Pass 90 Finding 2: getScriptContent() requests include=modules,sourcemaps in both live read paths so .map modules remain readable after upload resolves.
    const w90MapId = "90909090-9090-4090-8090-909090909003";
    const w90MapName = `${ids.scriptName}-p90-map`;
    const gk90Map = this.#workerGatekeeper("workers-p90-map", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w90MapName,
      workerId: w90MapId,
      access: "edit",
    });
    const mapJson = JSON.stringify({ version: 3, file: "index.js", sources: ["src/index.ts"], mappings: "AAAA" });
    const liveIncludeParams: Array<string | null> = [];
    let uploadedV2 = false;
    const v2Details = {
      id: V2_UUID,
      number: 2,
      main_module: "index.js",
      compatibility_date: "2026-01-15",
      bindings: [],
      modules: [
        { name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default { fetch: () => new Response('v2') };\n//# sourceMappingURL=index.js.map") },
        { name: "index.js.map", content_type: "application/source-map", content_base64: btoa(mapJson) },
      ],
    };
    const w90MapWorker = baseMockWorker(w90MapName, {
      workerId: w90MapId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      onGetVersions: (_ctx, isModern) => {
        const items = uploadedV2
          ? [
              { id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
              { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
            ]
          : [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }];
        return isModern ? cfOk(items) : cfOk({ items });
      },
      versionDetails: {
        [V1_UUID]: {
          id: V1_UUID,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
        [V2_UUID]: (ctx, _vid, isModern) => {
          if (!isModern) return cfNotFound();
          const inc = ctx.url.searchParams.get("include");
          if (inc !== null) liveIncludeParams.push(inc);
          if (inc !== "modules" && inc !== "modules,sourcemaps") {
            const { modules: _omitted, ...metaOnly } = v2Details;
            return metaOnly;
          }
          return inc === "modules,sourcemaps"
            ? v2Details
            : { ...v2Details, modules: v2Details.modules.filter((m) => m.content_type !== "application/source-map") };
        },
      },
      onGetVersion: (ctx, versionId, isModern) => {
        if (!isModern || !uploadedV2 || (versionId !== "latest" && versionId !== V2_UUID)) return undefined;
        const inc = ctx.url.searchParams.get("include");
        if (inc !== null) liveIncludeParams.push(inc);
        if (inc !== "modules" && inc !== "modules,sourcemaps") {
          const { modules: _omitted, ...metaOnly } = v2Details;
          return cfOk(metaOnly);
        }
        return cfOk(
          inc === "modules,sourcemaps"
            ? v2Details
            : { ...v2Details, modules: v2Details.modules.filter((m) => m.content_type !== "application/source-map") },
        );
      },
      onPostVersions: async () => {
        uploadedV2 = true;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const sourceMapRes = await withMockWorkers({ workers: [w90MapWorker] }, async () => {
      const qMap = new RecordingApprovalQueue();
      return await openWorkerSession(gk90Map, qMap, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [
            { filename: "index.js", content: "export default { fetch: () => new Response('v2') };\n//# sourceMappingURL=index.js.map" },
            { filename: "index.js.map", content: mapJson, contentType: "application/source-map" },
          ],
        });
        const stagedDefault = await s.getScriptContent();
        const stagedExplicit = await s.getScriptContent({ versionId: up.versionId });
        await gk90Map.applyAction(qMap.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        const liveDefault = await s.getScriptContent();
        const liveExplicit = await s.getScriptContent({ versionId: up.versionId });
        return {
          stagedDefaultMap: stagedDefault.modules.find((m) => m.filename === "index.js.map") ?? null,
          stagedExplicitMap: stagedExplicit.modules.find((m) => m.filename === "index.js.map") ?? null,
          liveDefaultMap: liveDefault.modules.find((m) => m.filename === "index.js.map") ?? null,
          liveExplicitMap: liveExplicit.modules.find((m) => m.filename === "index.js.map") ?? null,
          liveIncludeParams,
          expectedMapJson: mapJson,
        };
      });
    });

    // Pass 91 Finding 1 + Pass 93 Finding 2: when pinned modern version omits compatibility_date while /settings reports a non-default date,
    // carry it only when /settings is verified to describe that same 100%-active version; otherwise fail closed until compatibilityDate is passed explicitly.
    const w91DateActiveId = "91919191-9191-4191-8191-919191919101";
    const w91DateActiveName = `${ids.scriptName}-p91-date-active`;
    const gk91DateActive = this.#workerGatekeeper("workers-p91-date-active", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w91DateActiveName,
      workerId: w91DateActiveId,
      access: "edit",
    });
    let carriedDateSent: string | null = null;
    const w91DateActiveWorker = baseMockWorker(w91DateActiveName, {
      workerId: w91DateActiveId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      deployments: [{ id: "dep-p91-active", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, main_module: "index.js", bindings: [] },
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        carriedDateSent = typeof parsed.metadata["compatibility_date"] === "string" ? parsed.metadata["compatibility_date"] : null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const w91DateStaleId = "91919191-9191-4191-8191-919191919102";
    const w91DateStaleName = `${ids.scriptName}-p91-date-stale`;
    const gk91DateStale = this.#workerGatekeeper("workers-p91-date-stale", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w91DateStaleName,
      workerId: w91DateStaleId,
      access: "edit",
    });
    const w91DateStaleWorker = baseMockWorker(w91DateStaleName, {
      workerId: w91DateStaleId,
      versions: [
        { id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      deployments: [{ id: "dep-p91-old", versions: [{ version_id: V1_UUID, percentage: 100 }] }],
      versionDetails: {
        [V2_UUID]: { id: V2_UUID, number: 2, main_module: "index.js", bindings: [] },
        [V1_UUID]: { id: V1_UUID, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      },
    });
    const compatDateRes = await withMockWorkers({ workers: [w91DateActiveWorker, w91DateStaleWorker] }, async () => {
      const qActive = new RecordingApprovalQueue();
      const activeAction = await openWorkerSession(gk91DateActive, qActive, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v2';" }] });
        return qActive.actions.at(-1)!;
      });
      await gk91DateActive.applyAction(activeAction.id, new RpcStub(new TestGitCache()));
      const qStale = new RecordingApprovalQueue();
      const { staleErr, staleExplicitAction } = await openWorkerSession(gk91DateStale, qStale, async (s) => {
        const staleErr = await captureErr(() =>
          s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v3';" }] }),
        );
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v3';" }],
          compatibilityDate: "2026-01-16",
        });
        return { staleErr, staleExplicitAction: qStale.actions.at(-1)! };
      });
      return {
        activeAutoApprovable: activeAction.description.autoApprovable ?? false,
        carriedDateSent,
        staleErr,
        staleAutoApprovable: staleExplicitAction.description.autoApprovable ?? false,
      };
    });

    // Pass 91 Finding 2: rollbackDeployment paginates deployment history past page 1 (up to bounded limit)
    // and distinguishes truncated history from a genuinely undeployed target.
    const w91DepId = "91919191-9191-4191-8191-919191919103";
    const w91DepName = `${ids.scriptName}-p91-dep-pages`;
    const gk91Dep = this.#workerGatekeeper("workers-p91-dep-pages", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w91DepName,
      workerId: w91DepId,
      access: "edit",
    });
    const w91TruncId = "91919191-9191-4191-8191-919191919104";
    const w91TruncName = `${ids.scriptName}-p91-dep-trunc`;
    const gk91Trunc = this.#workerGatekeeper("workers-p91-dep-trunc", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: w91TruncName,
      workerId: w91TruncId,
      access: "edit",
    });
    const page2TargetId = "00000091-0000-4000-8000-000000000002";
    const undeployedId = "00000091-0000-4000-8000-000000000099";
    const p91Deps = Array.from({ length: 120 }, (_, i) => ({
      id: `dep-p91-${120 - i}`,
      versions: [{ version_id: i === 115 ? page2TargetId : V1_UUID, percentage: 100 }],
    }));
    const p91PagesRequested: number[] = [];
    const w91DepWorker = baseMockWorker(w91DepName, {
      workerId: w91DepId,
      versions: [
        { id: V1_UUID, number: 3, created_on: "2026-01-17T00:00:00Z" },
        { id: page2TargetId, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: undeployedId, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 3, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        [page2TargetId]: { id: page2TargetId, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        [undeployedId]: { id: undeployedId, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      },
      onGetDeployments: (ctx) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        p91PagesRequested.push(page);
        const start = (page - 1) * perPage;
        const slice = p91Deps.slice(start, start + perPage);
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: { deployments: slice },
            result_info: { page, per_page: perPage, total_count: p91Deps.length, total_pages: Math.ceil(p91Deps.length / perPage) },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
      onPostDeployments: async () => cfOk({ id: "00000091-0000-4000-8000-000000000010", versions: [{ version_id: page2TargetId, percentage: 100 }] }),
    });
    const w91TruncWorker = baseMockWorker(w91TruncName, {
      workerId: w91TruncId,
      versions: [
        { id: V1_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: page2TargetId, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        [page2TargetId]: { id: page2TargetId, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      },
      onGetDeployments: (ctx) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const slice = Array.from({ length: perPage }, (_, i) => ({
          id: `dep-trunc-p${page}-${i}`,
          versions: [{ version_id: V1_UUID, percentage: 100 }],
        }));
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: { deployments: slice },
            result_info: { page, per_page: perPage, total_count: 1500, total_pages: 15 },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      },
    });
    // Pass 95 Finding 1: short deployment pages without result_info totals keep walking until an empty page or stalled page.
    const w95ShortId = "95959595-9595-4595-8595-959595959501";
    const w95ShortName = `${ids.scriptName}-p95-short`;
    const gk95Short = this.#workerGatekeeper("workers-p95-short", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w95ShortName, workerId: w95ShortId, access: "edit",
    });
    const w95StuckId = "95959595-9595-4595-8595-959595959502";
    const w95StuckName = `${ids.scriptName}-p95-stuck`;
    const gk95Stuck = this.#workerGatekeeper("workers-p95-stuck", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w95StuckName, workerId: w95StuckId, access: "edit",
    });
    const shortDeps = Array.from({ length: 30 }, (_, i) => ({
      id: `dep-short-${30 - i}`,
      versions: [{ version_id: i === 25 ? page2TargetId : V1_UUID, percentage: 100 }],
    }));
    const shortPagesRequested: number[] = [];
    const w95ShortWorker = baseMockWorker(w95ShortName, {
      workerId: w95ShortId,
      versions: [
        { id: V1_UUID, number: 3, created_on: "2026-01-17T00:00:00Z" },
        { id: page2TargetId, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: undeployedId, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 3, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        [page2TargetId]: { id: page2TargetId, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        [undeployedId]: { id: undeployedId, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      },
      onGetDeployments: (ctx) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        shortPagesRequested.push(page);
        // Simulate Cloudflare returning 20 items per page with no result_info totals even when per_page=100 is requested.
        const slice = shortDeps.slice((page - 1) * 20, page * 20);
        return cfOk({ deployments: slice });
      },
      onPostDeployments: async () => cfOk({ id: "00000095-0000-4000-8000-000000000010", versions: [{ version_id: page2TargetId, percentage: 100 }] }),
    });
    const w95StuckWorker = baseMockWorker(w95StuckName, {
      workerId: w95StuckId,
      versions: [
        { id: V1_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: page2TargetId, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        [page2TargetId]: { id: page2TargetId, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      },
      onGetDeployments: () => cfOk({ deployments: shortDeps.slice(0, 20) }),
    });

    const depHistoryRes = await withMockWorkers({ workers: [w91DepWorker, w91TruncWorker, w95ShortWorker, w95StuckWorker] }, async () => {
      const qOk = new RecordingApprovalQueue();
      const rbRes = await openWorkerSession(gk91Dep, qOk, async (s) => {
        const staged = await s.rollbackDeployment({ versionId: page2TargetId });
        await gk91Dep.applyAction(qOk.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        let undeployedErr: string | null = null;
        try {
          await s.rollbackDeployment({ versionId: undeployedId });
        } catch (err) {
          undeployedErr = err instanceof Error ? err.message : String(err);
        }
        return { versionId: staged.versionId, undeployedErr };
      });
      const qTrunc = new RecordingApprovalQueue();
      let truncatedErr: string | null = null;
      await openWorkerSession(gk91Trunc, qTrunc, async (s) => {
        try {
          await s.rollbackDeployment({ versionId: page2TargetId });
        } catch (err) {
          truncatedErr = err instanceof Error ? err.message : String(err);
        }
      });
      const qShort = new RecordingApprovalQueue();
      const shortRes = await openWorkerSession(gk95Short, qShort, async (s) => {
        const staged = await s.rollbackDeployment({ versionId: page2TargetId });
        await gk95Short.applyAction(qShort.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        let shortUndeployedErr: string | null = null;
        try {
          await s.rollbackDeployment({ versionId: undeployedId });
        } catch (err) {
          shortUndeployedErr = err instanceof Error ? err.message : String(err);
        }
        return { versionId: staged.versionId, shortUndeployedErr };
      });
      const qStuck = new RecordingApprovalQueue();
      let shortStuckErr: string | null = null;
      await openWorkerSession(gk95Stuck, qStuck, async (s) => {
        try {
          await s.rollbackDeployment({ versionId: page2TargetId });
        } catch (err) {
          shortStuckErr = err instanceof Error ? err.message : String(err);
        }
      });
      return {
        page2RollbackVersionId: rbRes.versionId,
        expectedPage2TargetId: page2TargetId,
        undeployedErr: rbRes.undeployedErr,
        truncatedErr,
        p91PagesRequested,
        shortPage2RollbackVersionId: shortRes.versionId,
        shortUndeployedErr: shortRes.shortUndeployedErr,
        shortStuckErr,
        shortPagesRequested,
      };
    });

    return {
      staleSecretRemoveRes,
      activeSettingsRes,
      deployableWindowRes,
      assetsHeaderRulesRes,
      uploadAuthRes,
      sourceMapRes,
      compatDateRes,
      depHistoryRes,
    };
  }

  /** Pass 92 Findings 1 & 2: legacy limits.subrequests preservation/conflict refusal and omitted subdomain flags on pending-creation upload. */
  async runPass92RegressionsScenario(
    editorUserId: string,
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const V2_UUID = "00000002-0002-4000-8000-000000000002";

    // Pass 92 Finding 1: uploadVersion merges legacy version detail limits.subrequests without copying stale /settings, and refuses modern/legacy limit conflicts.
    const w92SubreqId = "92929292-9292-4292-8292-929292929201";
    const w92SubreqName = `${ids.scriptName}-p92-subreq`;
    const gk92Subreq = this.#workerGatekeeper("workers-p92-subreq", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w92SubreqName, workerId: w92SubreqId, access: "edit",
    });
    let p92UploadedLimits: unknown = null;
    const w92SubreqWorker = baseMockWorker(w92SubreqName, {
      workerId: w92SubreqId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: { compatibility_date: "2026-01-15", bindings: [], limits: { cpu_ms: 999, subrequests: 9999 } },
      versionDetails: {
        [V1_UUID]: (_ctx, _vid, isModern) =>
          isModern
            ? cfOk({ id: V1_UUID, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [], limits: { cpu_ms: 50 } })
            : cfOk({
                id: V1_UUID,
                number: 1,
                resources: {
                  script_runtime: {
                    compatibility_date: "2026-01-15",
                    limits: { cpu_ms: 50, subrequests: 1000 },
                  },
                  bindings: [],
                },
              }),
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        p92UploadedLimits = parsed.metadata["limits"] ?? null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const w92ConflictId = "92929292-9292-4292-8292-929292929202";
    const w92ConflictName = `${ids.scriptName}-p92-conflict`;
    const gk92Conflict = this.#workerGatekeeper("workers-p92-conflict", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w92ConflictName, workerId: w92ConflictId, access: "edit",
    });
    const w92ConflictWorker = baseMockWorker(w92ConflictName, {
      workerId: w92ConflictId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {
        [V1_UUID]: (_ctx, _vid, isModern) =>
          isModern
            ? cfOk({ id: V1_UUID, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [], limits: { cpu_ms: 50 } })
            : cfOk({
                id: V1_UUID,
                number: 1,
                resources: {
                  script_runtime: {
                    compatibility_date: "2026-01-15",
                    limits: { cpu_ms: 100, subrequests: 1000 },
                  },
                  bindings: [],
                },
              }),
      },
    });
    const legacyLimitsRes = await withMockWorkers({ workers: [w92SubreqWorker, w92ConflictWorker] }, async () => {
      const qSubreq = new RecordingApprovalQueue();
      const subreqRes = await openWorkerSession(gk92Subreq, qSubreq, async (s) => {
        const ver = await s.getVersion(V1_UUID);
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }],
        });
        const staged = qSubreq.actions.at(-1)!;
        const qReplay = new RecordingApprovalQueue();
        const replayedVer = await openWorkerSession(gk92Subreq, qReplay, async (s2) => s2.getVersion(up.versionId));
        const replaySubresources = qReplay.observations.flatMap((o) => o.subresources ?? []);
        await gk92Subreq.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return {
          getVersionLimitsJson: JSON.stringify(ver.runtimeSettings?.["limits"] ?? null),
          replayedLimitsJson: JSON.stringify(replayedVer.runtimeSettings?.["limits"] ?? null),
          replaySubresourcesJson: JSON.stringify(replaySubresources),
          expectedLegacySubresource: workerLegacyVersionSubresourceId(ids.accountId, w92SubreqId, V1_UUID, true),
          autoApprovable: staged.description.autoApprovable ?? false,
          uploadedLimitsJson: JSON.stringify(p92UploadedLimits),
        };
      });
      const qConflict = new RecordingApprovalQueue();
      const conflictErr = await openWorkerSession(gk92Conflict, qConflict, async (s) =>
        captureErr(() =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          }),
        ),
      );
      return { ...subreqRes, conflictErr };
    });

    // Pass 92 Finding 2: upload staged before Worker creation requires manual review and succeeds after applyCreation even when Cloudflare omits both subdomain flags and legacy /subdomain returns 404.
    const testExports = this.ctx.exports as unknown as TestExports;
    const vendor = testExports.TestVendor;
    const p92CreateName = `${ids.scriptName}-p92-omitted-sub`;
    const p92CreateRes = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, p92CreateName);
    const p92PendingFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>("p92-pending-create", () => ({
      class: p92CreateRes.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
    }));
    (p92CreateRes as unknown as Disposable)[Symbol.dispose]?.();
    const p92Queue = new RecordingApprovalQueue();
    await openWorkerSession(p92PendingFacet, p92Queue, async (s) => {
      await s.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('created') };" }],
        compatibilityDate: "2026-01-15",
      });
    });
    const p92StagedAction = p92Queue.actions.at(-1)!;
    const p92StagedAutoApprovable = p92StagedAction.description.autoApprovable ?? false;
    const p92StagedDescJson = JSON.stringify(p92StagedAction.description);
    let p92UploadedAfterCreate = false;
    const p92CreatedWorkerId = "92929292-9292-4292-8292-929292929203";
    const p92CreatedWorker = baseMockWorker(p92CreateName, {
      workerId: p92CreatedWorkerId,
      subdomain: {},
      missingSubdomain: true,
      versions: [],
      onPostVersions: async (ctx) => {
        if (!ctx.pathname.includes(`/workers/workers/${p92CreatedWorkerId}/versions`)) return cfNotFound();
        p92UploadedAfterCreate = true;
        return cfOk({ id: V1_UUID, number: 1 });
      },
    });
    const p92AdminVerifier = testExports.TestCloudflareVerifier({ props: { userObjectId: adminUserId } });
    const p92AccountUrl = workerAccountUrl(ids.accountId);
    const pendingCreateOmittedSubRes = await withMockWorkers(
      {
        workers: [p92CreatedWorker],
        fallback: async (ctx) => {
          if (ctx.req.method === "POST" && ctx.pathname === `/client/v4/accounts/${ids.accountId}/workers/workers`) {
            return cfOk({ id: p92CreatedWorkerId, name: p92CreateName, subdomain: {} });
          }
          return cfNotFound();
        },
      },
      async () => {
        const applied = await p92PendingFacet.applyCreation(
          p92AdminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          p92AccountUrl,
        );
        this.ctx.facets.abort("p92-pending-create", new Error("replace with bound class"));
        const p92BoundFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>("p92-pending-create", () => ({
          class: applied.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
        }));
        (applied as unknown as Disposable)[Symbol.dispose]?.();
        const applyErr = await captureErr(() =>
          p92BoundFacet.applyAction(p92StagedAction.id, new RpcStub(new TestGitCache())),
        );
        return {
          stagedAutoApprovable: p92StagedAutoApprovable,
          stagedDescJson: p92StagedDescJson,
          applyErr,
          uploadedAfterCreate: p92UploadedAfterCreate,
        };
      },
    );

    // Pass 95 Finding 2: preserve active canary version order when targets are unchanged, and preserve caller order when targets change.
    const V3_UUID = "00000003-0003-4000-8000-000000000003";
    const w95OrderId = "95959595-9595-4595-8595-959595959503";
    const w95OrderName = `${ids.scriptName}-p95-order`;
    const gk95Order = this.#workerGatekeeper("workers-p95-order", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w95OrderName, workerId: w95OrderId, access: "edit",
    });
    const sentDeployBodies: unknown[] = [];
    const w95OrderWorker = baseMockWorker(w95OrderName, {
      workerId: w95OrderId,
      versions: [
        { id: V3_UUID, number: 3, created_on: "2026-01-17T00:00:00Z" },
        { id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [V1_UUID]: { id: V1_UUID, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        [V2_UUID]: { id: V2_UUID, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        [V3_UUID]: { id: V3_UUID, number: 3, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      },
      deployments: [{ id: "dep-canary-1", versions: [{ version_id: V1_UUID, percentage: 90 }, { version_id: V2_UUID, percentage: 10 }] }],
      onPostDeployments: async (ctx) => {
        const body = await ctx.json<{ versions: unknown }>();
        sentDeployBodies.push(body);
        return cfOk({ id: `00000095-0000-4000-8000-${String(sentDeployBodies.length + 1).padStart(12, "0")}`, versions: body.versions });
      },
    });
    const canaryOrderRes = await withMockWorkers({ workers: [w95OrderWorker] }, async () => {
      const qSame = new RecordingApprovalQueue();
      const sameRes = await openWorkerSession(gk95Order, qSame, async (s) => {
        const res = await s.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 20 }, { versionId: V1_UUID, percentage: 80 }] });
        const cardJson = JSON.stringify(qSame.actions.at(-1)!.description);
        await gk95Order.applyAction(qSame.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        return { returnedJson: JSON.stringify(res.versions), cardJson };
      });
      const qChanged = new RecordingApprovalQueue();
      const changedRes = await openWorkerSession(gk95Order, qChanged, async (s) => {
        const res = await s.deployVersion({ versions: [{ versionId: V2_UUID, percentage: 50 }, { versionId: V3_UUID, percentage: 50 }] });
        const cardJson = JSON.stringify(qChanged.actions.at(-1)!.description);
        await gk95Order.applyAction(qChanged.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        return { returnedJson: JSON.stringify(res.versions), cardJson };
      });
      return {
        sameReturnedJson: sameRes.returnedJson,
        sameCardJson: sameRes.cardJson,
        changedReturnedJson: changedRes.returnedJson,
        sentBodiesJson: JSON.stringify(sentDeployBodies),
      };
    });

    // Pass 96 Finding 1: uploadVersion preserves legacy resources.script_runtime.exports in multipart metadata and refuses modern/legacy export disagreement.
    const w96ExpId = "96969696-9696-4696-8696-969696969601";
    const w96ExpName = `${ids.scriptName}-p96-exp`;
    const gk96Exp = this.#workerGatekeeper("workers-p96-exp", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w96ExpName, workerId: w96ExpId, access: "edit",
    });
    let p96UploadedExports: unknown = null;
    const w96ExpWorker = baseMockWorker(w96ExpName, {
      workerId: w96ExpId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {
        [V1_UUID]: (_ctx, _vid, isModern) =>
          isModern
            ? cfOk({ id: V1_UUID, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] })
            : cfOk({
                id: V1_UUID,
                resources: {
                  script_runtime: {
                    compatibility_date: "2026-01-15",
                    exports: { api: { type: "worker", cache: { enabled: false } } },
                  },
                },
              }),
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        p96UploadedExports = parsed.metadata["exports"] ?? null;
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    const w96ExpConflictId = "96969696-9696-4696-8696-969696969602";
    const w96ExpConflictName = `${ids.scriptName}-p96-exp-conflict`;
    const gk96ExpConflict = this.#workerGatekeeper("workers-p96-exp-conflict", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: w96ExpConflictName, workerId: w96ExpConflictId, access: "edit",
    });
    const w96ExpConflictWorker = baseMockWorker(w96ExpConflictName, {
      workerId: w96ExpConflictId,
      versions: [{ id: V1_UUID, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {
        [V1_UUID]: (_ctx, _vid, isModern) =>
          isModern
            ? cfOk({
                id: V1_UUID, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [],
                exports: { api: { type: "worker", cache: { enabled: true } } },
              })
            : cfOk({
                id: V1_UUID,
                resources: {
                  script_runtime: {
                    compatibility_date: "2026-01-15",
                    exports: { api: { type: "worker", cache: { enabled: false } } },
                  },
                },
              }),
      },
    });
    const legacyExportsRes = await withMockWorkers({ workers: [w96ExpWorker, w96ExpConflictWorker] }, async () => {
      const qExp = new RecordingApprovalQueue();
      const expRes = await openWorkerSession(gk96Exp, qExp, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }] });
        const staged = qExp.actions.at(-1)!;
        await gk96Exp.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return { autoApprovable: staged.description.autoApprovable ?? false, uploadedExportsJson: JSON.stringify(p96UploadedExports) };
      });
      const qConflict = new RecordingApprovalQueue();
      const conflictErr = await openWorkerSession(gk96ExpConflict, qConflict, (s) =>
        captureErr(() => s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }] })),
      );
      return { ...expRes, conflictErr };
    });

    // Pass 96 Finding 3: Worker picker 10023 permission refusal emits read-only guidance (never Workers Scripts Write / Admin).
    const p96User = (this.ctx.exports as unknown as TestExports).TestUser({ props: { userObjectId: editorUserId } });
    const picker10023Res = await withMockFetch(
      async () => cfErr(403, "Forbidden", 10023),
      async () => {
        const frame = await p96User.startResourceConfigurator(WORKER_SCRIPT_RESOURCE.urlPattern);
        try {
          const ui = frame.ui as unknown as {
            listWorkerScripts(accountId: string, query: string): Promise<Array<{ value: string; title: string }>>;
          };
          const err = await captureErr(() => ui.listWorkerScripts(ids.accountId, ""));
          return { err };
        } finally {
          (frame as unknown as Disposable)[Symbol.dispose]();
          (p96User as unknown as Disposable)[Symbol.dispose]?.();
        }
      },
    );

    return { legacyLimitsRes, pendingCreateOmittedSubRes, canaryOrderRes, legacyExportsRes, picker10023Res };
  }

  /** Pass 100 Finding 1: legacy connection gaining a pinned Cloudflare identity during preflight or on 401 refresh must never dispatch under the new authority. */
  async runPass100AuthorityFenceRaceScenario(
    legacyPreflightUserId: string,
    legacy401UserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const V1 = "00000001-0001-4000-8000-000000000001";
    const runRealReconnect = async (userId: string, label: string, scopes: string[]) => {
      const account = this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userId));
      const nonce = `p100-${label}`;
      await account.prepareReconnect(nonce, scopes);
      const flow = await account.beginOAuthFlow(nonce);
      const handoff = await account.acceptAuthCode(`code-${label}`, flow!.oauthNonce);
      const stageId = handoff!.ticket.replace(/^reconnect-/, "");
      await account.commitReconnect(stageId);
    };
    const adminScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"];

    // 1. Legacy connection gains pinned identity during preflight GET /versions -> must refuse before DELETE (0 DELETE calls).
    const wAId = "78787878-7878-4787-8787-787878787901";
    const wAName = `${ids.scriptName}-p100-preflight`;
    const gkA = this.#workerGatekeeper("workers-p100-a", {
      userObjectId: legacyPreflightUserId,
      accountId: ids.accountId,
      scriptName: wAName,
      workerId: wAId,
      access: "admin",
    });
    let deleteCallsA = 0;
    const workerA = baseMockWorker(wAName, {
      workerId: wAId,
      onDeleteScript: () => {
        deleteCallsA += 1;
        return cfOk(null);
      },
    });
    const resA = await withMockWorkers({ workers: [workerA] }, async () => {
      const q = new RecordingApprovalQueue();
      const deleteId = await openWorkerSession(gkA, q, async (s) => {
        await s.deleteScript();
        return q.actions.at(-1)!.id;
      });
      let versionsCalls = 0;
      let reconnectStarted = false;
      let reconnectDone = false;
      const waitFlag = async (check: () => boolean) => {
        while (!check()) await new Promise((r) => setTimeout(r, 5));
      };
      const router = createMockWorkersRouter({ workers: [workerA] });
      const applyErr = await withMockFetch(
        async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/oauth2/token")) {
            return Response.json({
              access_token: "pinned-after-preflight-tok",
              refresh_token: "pinned-after-preflight-refresh",
              scope: adminScopes.join(" "),
              expires_in: 3600,
            });
          }
          if (url.endsWith("/client/v4/user")) {
            return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-pinned-a", email: "pinned-a@example.com", verified: true } });
          }
          if (url.includes("/versions") && (init?.method ?? "GET").toUpperCase() === "GET") {
            versionsCalls += 1;
            if (versionsCalls === 1) {
              reconnectStarted = true;
              await waitFlag(() => reconnectDone);
            }
          }
          return router(input, init);
        },
        async () => {
          const applyP = captureErr(() => gkA.applyAction(deleteId, new RpcStub(new TestGitCache())));
          try {
            await waitFlag(() => reconnectStarted);
            await runRealReconnect(legacyPreflightUserId, "preflight-pin", adminScopes);
          } finally {
            reconnectDone = true;
          }
          return applyP;
        },
      );
      const rawFence = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, wAId);
      return { applyErr, deleteCalls: deleteCallsA, rawFence: rawFence ? { fenceId: rawFence.fenceId, actionLabel: rawFence.actionLabel } : null };
    });

    // 2. Legacy connection gains pinned identity before 401 refresh -> must fail without retrying DELETE (1 DELETE call total).
    const wBId = "78787878-7878-4787-8787-787878787902";
    const wBName = `${ids.scriptName}-p100-401`;
    const gkB = this.#workerGatekeeper("workers-p100-b", {
      userObjectId: legacy401UserId,
      accountId: ids.accountId,
      scriptName: wBName,
      workerId: wBId,
      access: "admin",
    });
    let deleteCallsB = 0;
    const workerB = baseMockWorker(wBName, {
      workerId: wBId,
      versions: [{ id: V1, number: 1 }],
      onDeleteScript: () => {
        deleteCallsB += 1;
        return deleteCallsB === 1
          ? Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 401 })
          : cfOk(null);
      },
    });
    const resB = await withMockWorkers({ workers: [workerB] }, async () => {
      const q = new RecordingApprovalQueue();
      const deleteId = await openWorkerSession(gkB, q, async (s) => {
        await s.deleteScript();
        return q.actions.at(-1)!.id;
      });
      let firstDeleteStarted = false;
      let reconnectDone = false;
      const waitFlag = async (check: () => boolean) => {
        while (!check()) await new Promise((r) => setTimeout(r, 5));
      };
      const router = createMockWorkersRouter({ workers: [workerB] });
      const applyErr = await withMockFetch(
        async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/oauth2/token")) {
            return Response.json({
              access_token: "pinned-after-401-tok",
              refresh_token: "pinned-after-401-refresh",
              scope: adminScopes.join(" "),
              expires_in: 3600,
            });
          }
          if (url.endsWith("/client/v4/user")) {
            return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-pinned-b", email: "pinned-b@example.com", verified: true } });
          }
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          if (method === "DELETE" && deleteCallsB === 0) {
            firstDeleteStarted = true;
            await waitFlag(() => reconnectDone);
          }
          return router(input, init);
        },
        async () => {
          const applyP = captureErr(() => gkB.applyAction(deleteId, new RpcStub(new TestGitCache())));
          try {
            await waitFlag(() => firstDeleteStarted);
            await runRealReconnect(legacy401UserId, "401-pin", adminScopes);
          } finally {
            reconnectDone = true;
          }
          return applyP;
        },
      );
      return { applyErr, deleteCalls: deleteCallsB };
    });

    return { resA, resB };
  }

  /** Pass 101 Finding 1: code-only upload reconciles /settings exports against verified same-version deployments and refuses unverified/conflicting exports. */
  async runPass101SettingsExportsReconcileScenario(editorUserId: string, ids: { accountId: string; scriptName: string }) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const V1 = "00000001-0001-4000-8000-000000000001";
    const V2 = "00000002-0002-4000-8000-000000000002";

    // 1. Verified 100%-deployed latest version: modern + legacy version responses omit exports, /settings carries per-entrypoint cache override -> carried into multipart metadata with autoApprovable: true
    const verifiedId = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a101";
    const verifiedName = `${ids.scriptName}-p101-verified`;
    const gkVerified = this.#workerGatekeeper("workers-p101-verified", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: verifiedName,
      workerId: verifiedId,
      access: "edit",
    });
    let verifiedUploadedExports: unknown = null;
    const wVerified = baseMockWorker(verifiedName, {
      workerId: verifiedId,
      versions: [{ id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }],
      deployments: [{ id: "dep-p101-v1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1, percentage: 100 }] }],
      settings: { compatibility_date: "2026-01-15", bindings: [], exports: { api: { type: "worker", cache: { enabled: true } } } },
      versionDetails: {
        [V1]: (_ctx, _vid, isModern) =>
          cfOk(
            isModern
              ? { id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }
              : { id: V1, resources: { script_runtime: { compatibility_date: "2026-01-15" } } },
          ),
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        verifiedUploadedExports = parsed.metadata["exports"] ?? null;
        return cfOk({ id: V2, number: 2 });
      },
    });

    // 2. Unverified draft latest version (v2 undeployed while v1 is deployed): /settings carries exports, modern+legacy omit exports -> fail closed
    const unverifiedId = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a102";
    const unverifiedName = `${ids.scriptName}-p101-unverified`;
    const gkUnverified = this.#workerGatekeeper("workers-p101-unverified", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: unverifiedName,
      workerId: unverifiedId,
      access: "edit",
    });
    const wUnverified = baseMockWorker(unverifiedName, {
      workerId: unverifiedId,
      versions: [
        { id: V2, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        { id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      ],
      deployments: [{ id: "dep-p101-old", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1, percentage: 100 }] }],
      settings: { compatibility_date: "2026-01-15", bindings: [], exports: { api: { type: "worker", cache: { enabled: true } } } },
      versionDetails: {
        [V2]: (_ctx, _vid, isModern) =>
          cfOk(
            isModern
              ? { id: V2, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }
              : { id: V2, resources: { script_runtime: { compatibility_date: "2026-01-15" } } },
          ),
      },
    });

    // 3. Verified 100%-deployed latest version where modern version exports and /settings exports disagree -> fail closed
    const conflictId = "a1a1a1a1-a1a1-4a1a-8a1a-a1a1a1a1a103";
    const conflictName = `${ids.scriptName}-p101-conflict`;
    const gkConflict = this.#workerGatekeeper("workers-p101-conflict", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: conflictName,
      workerId: conflictId,
      access: "edit",
    });
    const wConflict = baseMockWorker(conflictName, {
      workerId: conflictId,
      versions: [{ id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }],
      deployments: [{ id: "dep-p101-c1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1, percentage: 100 }] }],
      settings: { compatibility_date: "2026-01-15", bindings: [], exports: { api: { type: "worker", cache: { enabled: true } } } },
      versionDetails: {
        [V1]: (_ctx, _vid, isModern) =>
          cfOk(
            isModern
              ? { id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [], exports: { api: { type: "worker", cache: { enabled: false } } } }
              : { id: V1, resources: { script_runtime: { compatibility_date: "2026-01-15" } } },
          ),
      },
    });

    return await withMockWorkers({ workers: [wVerified, wUnverified, wConflict] }, async () => {
      const qV = new RecordingApprovalQueue();
      const verifiedRes = await openWorkerSession(gkVerified, qV, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }] });
        const staged = qV.actions.at(-1)!;
        await gkVerified.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return { autoApprovable: staged.description.autoApprovable ?? false, uploadedExportsJson: JSON.stringify(verifiedUploadedExports) };
      });
      const qU = new RecordingApprovalQueue();
      const unverifiedErr = await openWorkerSession(gkUnverified, qU, (s) =>
        captureErr(() => s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v3') };" }] })),
      );
      const qC = new RecordingApprovalQueue();
      const conflictErr = await openWorkerSession(gkConflict, qC, (s) =>
        captureErr(() => s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }] })),
      );
      return { verifiedRes, unverifiedErr, conflictErr };
    });
  }

  /** Pass 102 Finding 1: omitted compatibility_flags means [] on modern/legacy versions; disagreement must fail closed instead of inheriting legacy flags. */
  async runPass102CompatFlagsOmissionReconcileScenario(editorUserId: string, ids: { accountId: string; scriptName: string }) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => { try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); } };
    const V1 = "00000001-0001-4000-8000-000000000001", V2 = "00000002-0002-4000-8000-000000000002";
    // 1. Modern omits compatibility_flags (= []), legacy reports ["nodejs_compat"] -> must fail closed
    const modOmitId = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a201", modOmitName = `${ids.scriptName}-p102-mod-omit`;
    const gkModOmit = this.#workerGatekeeper("workers-p102-mod-omit", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: modOmitName, workerId: modOmitId, access: "edit" });
    const wModOmit = baseMockWorker(modOmitName, {
      workerId: modOmitId, versions: [{ id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {
        [V1]: (_ctx, _vid, isModern) =>
          cfOk(isModern
            ? { id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }
            : { id: V1, resources: { script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: ["nodejs_compat"] } } }),
      },
    });
    // 2. Modern reports ["nodejs_compat"], legacy script_runtime omits compatibility_flags (= []) -> must fail closed
    const legOmitId = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a202", legOmitName = `${ids.scriptName}-p102-leg-omit`;
    const gkLegOmit = this.#workerGatekeeper("workers-p102-leg-omit", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: legOmitName, workerId: legOmitId, access: "edit" });
    const wLegOmit = baseMockWorker(legOmitName, {
      workerId: legOmitId, versions: [{ id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", compatibility_flags: ["nodejs_compat"], bindings: [] }],
      settings: { compatibility_date: "2026-01-15", compatibility_flags: ["nodejs_compat"], bindings: [] },
      versionDetails: {
        [V1]: (_ctx, _vid, isModern) =>
          cfOk(isModern
            ? { id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", compatibility_flags: ["nodejs_compat"], bindings: [] }
            : { id: V1, resources: { script_runtime: { compatibility_date: "2026-01-15" } } }),
      },
    });
    // 3. Modern omits compatibility_flags (= []), legacy reports [] -> agrees and auto-approves with []
    const agreeId = "a2a2a2a2-a2a2-4a2a-8a2a-a2a2a2a2a203", agreeName = `${ids.scriptName}-p102-agree-empty`;
    const gkAgree = this.#workerGatekeeper("workers-p102-agree-empty", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: agreeName, workerId: agreeId, access: "edit" });
    let uploadedFlags: unknown = "unset";
    const wAgree = baseMockWorker(agreeName, {
      workerId: agreeId, versions: [{ id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {
        [V1]: (_ctx, _vid, isModern) =>
          cfOk(isModern
            ? { id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }
            : { id: V1, resources: { script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [] } } }),
      },
      onPostVersions: async (ctx) => { const parsed = await readMockVersionUpload(ctx); uploadedFlags = parsed.metadata["compatibility_flags"] ?? null; return cfOk({ id: V2, number: 2 }); },
    });
    return await withMockWorkers({ workers: [wModOmit, wLegOmit, wAgree] }, async () => {
      const modOmitErr = await openWorkerSession(gkModOmit, new RecordingApprovalQueue(), (s) =>
        captureErr(() => s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }] })),
      );
      const legOmitErr = await openWorkerSession(gkLegOmit, new RecordingApprovalQueue(), (s) =>
        captureErr(() => s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }] })),
      );
      const qA = new RecordingApprovalQueue();
      const agreeRes = await openWorkerSession(gkAgree, qA, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }] });
        const staged = qA.actions.at(-1)!;
        await gkAgree.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return { autoApprovable: staged.description.autoApprovable ?? false, uploadedFlagsJson: JSON.stringify(uploadedFlags) };
      });
      return { modOmitErr, legOmitErr, agreeRes };
    });
  }

  /** Pass 103 Finding 1: when modern version detail returns 404, uploadVersion must use legacy version detail (not /settings) and refuse when /settings cannot be tied to the latest version. */
  async runPass103LegacyFallbackRuntimeScenario(editorUserId: string, ids: { accountId: string; scriptName: string }) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const V0 = "00000000-0000-4000-8000-000000000000", V1 = "00000001-0001-4000-8000-000000000001", V2 = "00000002-0002-4000-8000-000000000002";
    // 1. Modern version 404 + 100% latest deployment -> uses legacy version limits (10 ms, NOT 50 ms from /settings) and carries verified /settings placement.
    const verId = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a301", verName = `${ids.scriptName}-p103-verified`;
    const gkVer = this.#workerGatekeeper("workers-p103-verified", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: verName, workerId: verId, access: "admin" });
    let uploadedMeta: Record<string, unknown> | null = null;
    const wVer = baseMockWorker(verName, {
      workerId: verId,
      secrets: [],
      versions: [{ id: V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] }],
      deployments: [{ id: "dep-v1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V1, percentage: 100 }] }],
      settings: { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 }, placement: { mode: "smart" }, exports: {}, bindings: [] },
      versionDetails: {
        latest: { id: V1, number: 1 },
        [V1]: (_ctx, _vid, isModern) =>
          isModern
            ? cfNotFound()
            : cfOk({ id: V1, resources: { script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [], limits: { cpu_ms: 10 }, exports: {} } } }),
      },
      onPostVersions: async (ctx) => { const parsed = await readMockVersionUpload(ctx); uploadedMeta = parsed.metadata; return cfOk({ id: V2, number: 2 }); },
    });
    // 2. Modern version 404 + /settings belongs to an older deployed version V0 -> must fail closed (refuse upload rather than inheriting V0 /settings).
    const unvId = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a302", unvName = `${ids.scriptName}-p103-unverified`;
    const gkUnv = this.#workerGatekeeper("workers-p103-unverified", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: unvName, workerId: unvId, access: "admin" });
    const wUnv = baseMockWorker(unvName, {
      workerId: unvId,
      secrets: [],
      versions: [
        { id: V1, number: 2, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
        { id: V0, number: 1, main_module: "index.js", compatibility_date: "2026-01-15", bindings: [] },
      ],
      deployments: [{ id: "dep-v0", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: V0, percentage: 100 }] }],
      settings: { compatibility_date: "2026-01-15", limits: { cpu_ms: 50 }, placement: { mode: "smart" }, exports: {}, bindings: [] },
      versionDetails: {
        latest: { id: V1, number: 2 },
        [V1]: (_ctx, _vid, isModern) =>
          isModern
            ? cfNotFound()
            : cfOk({ id: V1, resources: { script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [], limits: { cpu_ms: 10 }, exports: {} } } }),
      },
    });
    return await withMockWorkers({ workers: [wVer, wUnv] }, async () => {
      const qV = new RecordingApprovalQueue();
      const verifiedRes = await openWorkerSession(gkVer, qV, async (s) => {
        await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }], keepBindings: false, bindings: [] });
        const staged = qV.actions.at(-1)!;
        await gkVer.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return { autoApprovable: staged.description.autoApprovable ?? false, uploadedMetaJson: JSON.stringify(uploadedMeta) };
      });
      const unverifiedErr = await openWorkerSession(gkUnv, new RecordingApprovalQueue(), (s) =>
        captureErr(() => s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default { fetch: () => new Response('v2') };" }], keepBindings: false, bindings: [] })),
      );
      return { verifiedRes, unverifiedErr };
    });
  }

  /** Pass 103 Finding 2: unknown-outcome reconciliation must compare every live grant against the approved fence authority and refuse to clear the lock if a legacy connection gains a pinned identity. */
  async runPass103ReconcileAuthorityFenceScenario(
    legacyRecUserId: string,
    legacyClearUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const adminScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"];
    const runRealReconnect = async (userId: string, label: string) => {
      const account = this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userId));
      const nonce = `p103-${label}`;
      await account.prepareReconnect(nonce, adminScopes);
      const flow = await account.beginOAuthFlow(nonce);
      const handoff = await account.acceptAuthCode(`code-${label}`, flow!.oauthNonce);
      await account.commitReconnect(handoff!.ticket.replace(/^reconnect-/, ""));
    };
    const waitFlag = async (check: () => boolean) => { while (!check()) await new Promise((r) => setTimeout(r, 5)); };

    // 1. reconcileUnknownOutcome on a timed-out deleteScript: legacy connection gains a pinned identity during live 404 verify -> must fail and keep the lock active.
    const wAId = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a311", wAName = `${ids.scriptName}-p103-rec-auth`;
    const gkA = this.#workerGatekeeper("workers-p103-rec-auth", { userObjectId: legacyRecUserId, accountId: ids.accountId, scriptName: wAName, workerId: wAId, access: "admin" });
    let workerADeleted = false;
    const workerA = baseMockWorker(wAName, {
      workerId: wAId,
      onDeleteScript: () => { workerADeleted = true; return new Response("upstream timeout", { status: 504 }); },
      onGetSettings: () => (workerADeleted ? cfNotFound() : undefined),
      onGetSubdomain: () => (workerADeleted ? cfNotFound() : undefined),
      onGetVersions: () => (workerADeleted ? cfNotFound() : undefined),
    });
    const resA = await withMockWorkers({ workers: [workerA] }, async () => {
      const q = new RecordingApprovalQueue();
      const deleteId = await openWorkerSession(gkA, q, async (s) => { await s.deleteScript(); return q.actions.at(-1)!.id; });
      await captureErr(() => gkA.applyAction(deleteId, new RpcStub(new TestGitCache())));
      const fenceBefore = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, wAId);
      const recId = await openWorkerSession(gkA, q, async (s) => { await s.reconcileUnknownOutcome(); return q.actions.at(-1)!.id; });
      let verifyStarted = false, reconnectDone = false;
      const router = createMockWorkersRouter({ workers: [workerA] });
      const applyErr = await withMockFetch(
        async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/oauth2/token")) return Response.json({ access_token: "pinned-p103-a", refresh_token: "pinned-p103-a-ref", scope: adminScopes.join(" "), expires_in: 3600 });
          if (url.endsWith("/client/v4/user")) return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-pinned-p103-a", email: "p103a@example.com", verified: true } });
          if (!verifyStarted && url.includes(`/accounts/${ids.accountId}/workers/`)) {
            verifyStarted = true;
            await waitFlag(() => reconnectDone);
            return cfNotFound();
          }
          return router(input, init);
        },
        async () => {
          const applyP = captureErr(() => gkA.applyAction(recId, new RpcStub(new TestGitCache())));
          try { await waitFlag(() => verifyStarted); await runRealReconnect(legacyRecUserId, "rec-pin"); } finally { reconnectDone = true; }
          return applyP;
        },
      );
      const fenceAfter = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, wAId);
      return { applyErr, lockKept: fenceBefore !== null && fenceAfter?.fenceId === fenceBefore.fenceId };
    });

    // 2. clearUnknownOutcomeFence with 401 refresh: legacy connection gains pinned identity before retry -> fails before retry and keeps lock active.
    const wBId = "a3a3a3a3-a3a3-4a3a-8a3a-a3a3a3a3a312", wBName = `${ids.scriptName}-p103-clear-auth`;
    const gkB = this.#workerGatekeeper("workers-p103-clear-auth", { userObjectId: legacyClearUserId, accountId: ids.accountId, scriptName: wBName, workerId: wBId, access: "admin" });
    const workerB = baseMockWorker(wBName, {
      workerId: wBId,
      onDeleteScript: () => new Response("upstream timeout", { status: 504 }),
    });
    const resB = await withMockWorkers({ workers: [workerB] }, async () => {
      const q = new RecordingApprovalQueue();
      const deleteId = await openWorkerSession(gkB, q, async (s) => { await s.deleteScript(); return q.actions.at(-1)!.id; });
      await captureErr(() => gkB.applyAction(deleteId, new RpcStub(new TestGitCache())));
      const fenceBefore = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, wBId);
      const clearId = await openWorkerSession(gkB, q, async (s) => { await s.clearUnknownOutcomeFence(); return q.actions.at(-1)!.id; });
      let verifyCalls = 0, verifyStarted = false, reconnectDone = false;
      const router = createMockWorkersRouter({ workers: [workerB] });
      const applyErr = await withMockFetch(
        async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          if (url.includes("/oauth2/token")) return Response.json({ access_token: "pinned-p103-b", refresh_token: "pinned-p103-b-ref", scope: adminScopes.join(" "), expires_in: 3600 });
          if (url.endsWith("/client/v4/user")) return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-pinned-p103-b", email: "p103b@example.com", verified: true } });
          if (url.includes(`/accounts/${ids.accountId}/workers/`)) {
            verifyCalls += 1;
            if (verifyCalls === 1) {
              verifyStarted = true;
              await waitFlag(() => reconnectDone);
              return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }] }, { status: 401 });
            }
          }
          return router(input, init);
        },
        async () => {
          const applyP = captureErr(() => gkB.applyAction(clearId, new RpcStub(new TestGitCache())));
          try { await waitFlag(() => verifyStarted); await runRealReconnect(legacyClearUserId, "clear-pin"); } finally { reconnectDone = true; }
          return applyP;
        },
      );
      const fenceAfter = await readWorkerMutationUnknownOutcome(this.ctx.exports, ids.accountId, wBId);
      return { applyErr, verifyCalls, lockKept: fenceBefore !== null && fenceAfter?.fenceId === fenceBefore.fenceId };
    });
    return { resA, resB };
  }

  /** Pass 104 Finding 1: exact `_headers`/`_redirects` name + `text/plain` MIME consistency across validation, policy, approval card, and outgoing multipart upload. */
  async runPass104AssetRuleModulesScenario(editorUserId: string, ids: { accountId: string; scriptName: string }) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => { try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); } };
    const wId = "a4a4a4a4-a4a4-4a4a-8a4a-a4a4a4a4a401", wName = `${ids.scriptName}-p104-assets`;
    const gk = this.#workerGatekeeper("workers-p104-assets", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: wName, workerId: wId, access: "edit" });
    const capturedParts: Array<{ filenames: readonly string[]; contentTypes: Record<string, string> }> = [];
    const worker = baseMockWorker(wName, {
      workerId: wId,
      settings: { compatibility_date: "2026-01-15", assets: { config: { html_handling: "auto-trailing-slash" } }, bindings: [{ name: "ASSETS", type: "assets" }] },
      versionDetails: {
        [V1_UUID]: (_ctx, _vid, isModern) => isModern ? cfOk({
          id: V1_UUID, number: 1, compatibility_date: "2026-01-15", compatibility_flags: [],
          assets: { config: { html_handling: "auto-trailing-slash" } },
          bindings: [{ name: "ASSETS", type: "assets" }],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default { fetch() { return new Response('v1'); } };") }],
        }) : cfOk({
          id: V1_UUID, number: 1,
          resources: { script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [] }, bindings: [{ name: "ASSETS", type: "assets" }] },
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default { fetch() { return new Response('v1'); } };") }],
        }),
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        capturedParts.push({ filenames: parsed.filenames, contentTypes: Object.fromEntries(parsed.moduleContentTypes.entries()) });
        return cfOk({ id: V2_UUID, number: 2 });
      },
    });
    return await withMockWorkers({ workers: [worker] }, async () => {
      // 1. Nested `assets/_headers` must NOT claim to upload `_headers` rules on approval card, and sends `assets/_headers` verbatim in multipart upload.
      const qNested = new RecordingApprovalQueue();
      const nestedRes = await openWorkerSession(gk, qNested, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [
            { filename: "index.js", content: "export default { fetch() { return new Response('v2'); } };" },
            { filename: "assets/_headers", contentType: "text/plain", content: "/*\n  X-Frame-Options: DENY\n" },
          ],
        });
        const staged = qNested.actions.at(-1)!;
        await gk.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return { actionKind: staged.description.actionKind?.tag ?? null, autoApprovable: staged.description.autoApprovable ?? false, cardJson: JSON.stringify(staged.description) };
      });
      const nestedMultipart = capturedParts.at(-1) ?? null;

      // 2. Exact `_headers` with wrong MIME (`application/octet-stream`) must be rejected at validation.
      const qBadMime = new RecordingApprovalQueue();
      const badMimeErr = await openWorkerSession(gk, qBadMime, (s) => captureErr(() => s.uploadVersion({
        mainModule: "index.js",
        modules: [
          { filename: "index.js", content: "export default { fetch() { return new Response('v2'); } };" },
          { filename: "_headers", contentType: "application/octet-stream", content: "/*\n  X-Frame-Options: DENY\n" },
        ],
      })));

      // 3. Exact `_headers` and `_redirects` with `text/plain` escalate to `worker.version.upload_config`, show rule modules on card, and send exact `_headers`/`_redirects` text/plain parts.
      const qExact = new RecordingApprovalQueue();
      const exactRes = await openWorkerSession(gk, qExact, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [
            { filename: "index.js", content: "export default { fetch() { return new Response('v2'); } };" },
            { filename: "_headers", content: "/*\n  X-Frame-Options: DENY\n" },
            { filename: "_redirects", contentType: "text/plain", content: "/old /new 301\n" },
          ],
        });
        const staged = qExact.actions.at(-1)!;
        await gk.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return { actionKind: staged.description.actionKind?.tag ?? null, autoApprovable: staged.description.autoApprovable ?? false, cardJson: JSON.stringify(staged.description) };
      });
      const exactMultipart = capturedParts.at(-1) ?? null;
      return { nestedRes, nestedMultipart, badMimeErr, exactRes, exactMultipart };
    });
  }

  /** Pass 105 Findings 1 & 2: legacy upload fallback reports only legacy version subresource (passing real observer check) and preserves/verifies legacy resources.bindings inventory. */
  async runPass105LegacyFallbackObserverAndBindingsScenario(
    editorUserId: string,
    observerUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const v0 = "00000001-0001-4000-8000-000000000001";
    const v1 = "00000002-0002-4000-8000-000000000002";
    const exports = this.ctx.exports as unknown as TestExports;
    const mkObserverQueue = (gk: Fetcher<TestInspectableWorkerScriptGatekeeper>) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const res = await gk.verifyObserverAccess(
          [{ id: "obs", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerUserId } }) }],
          [...(desc.subresources ?? [])],
        );
        if (!res.allowedObserverIds.includes("obs")) {
          throw new Error(`Observer denied: ${(desc.subresources ?? []).join(",")}`);
        }
      });

    const okId = "a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a501";
    const okName = `${ids.scriptName}-p105-ok`;
    const okGk = this.#workerGatekeeper("workers-p105-ok", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: okName, workerId: okId, access: "edit" });
    let uploadedMeta: Record<string, unknown> | null = null;
    const okWorker = baseMockWorker(okName, {
      workerId: okId,
      versions: [{ id: v0, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-v0", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v0, percentage: 100 }] }],
      secrets: [],
      settings: { compatibility_date: "2026-01-15", bindings: [{ name: "KV_DATA", type: "kv_namespace" }], exports: {} },
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : undefined),
      versionDetails: {
        [v0]: (_ctx, _vid, isModern) =>
          isModern
            ? cfNotFound()
            : cfOk({
                id: v0,
                number: 1,
                resources: {
                  script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [] },
                  bindings: [
                    { name: "KV_DATA", type: "kv_namespace" },
                    { name: "ASSETS", type: "assets" },
                    { name: "UNDEPLOYED_SECRET", type: "secret_text" },
                  ],
                },
              }),
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        uploadedMeta = parsed.metadata;
        return cfOk({ id: v1, number: 2 });
      },
    });

    const missingId = "a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a502";
    const missingName = `${ids.scriptName}-p105-missing`;
    const missingGk = this.#workerGatekeeper("workers-p105-missing", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: missingName, workerId: missingId, access: "edit" });
    const missingWorker = baseMockWorker(missingName, {
      workerId: missingId,
      versions: [{ id: v0, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-v0", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v0, percentage: 100 }] }],
      secrets: [],
      settings: { compatibility_date: "2026-01-15", bindings: [{ name: "KV_DATA", type: "kv_namespace" }], exports: {} },
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : undefined),
      versionDetails: {
        [v0]: (_ctx, _vid, isModern) =>
          isModern ? cfNotFound() : cfOk({ id: v0, number: 1, resources: { script_runtime: { compatibility_date: "2026-01-15" } } }),
      },
    });

    const badBindId = "a5a5a5a5-a5a5-4a5a-8a5a-a5a5a5a5a503";
    const badBindName = `${ids.scriptName}-p105-badbind`;
    const badBindGk = this.#workerGatekeeper("workers-p105-badbind", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: badBindName, workerId: badBindId, access: "edit" });
    const badBindWorker = baseMockWorker(badBindName, {
      workerId: badBindId,
      versions: [{ id: v0, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-v0", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v0, percentage: 100 }] }],
      secrets: [],
      settings: { compatibility_date: "2026-01-15", bindings: [{ name: "KV_DATA", type: "kv_namespace" }], exports: {} },
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : undefined),
      versionDetails: {
        [v0]: (_ctx, _vid, isModern) =>
          isModern
            ? cfNotFound()
            : cfOk({ id: v0, number: 1, resources: { script_runtime: { compatibility_date: "2026-01-15" }, bindings: [{ name: "BROKEN" }] } }),
      },
    });

    return await withMockWorkers({ workers: [okWorker, missingWorker, badBindWorker] }, async () => {
      const qOk = mkObserverQueue(okGk);
      const okRes = await openWorkerSession(okGk, qOk, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
          keepBindings: true,
        });
        const stageSubresources = qOk.observations[0]?.subresources ?? [];
        await s.getVersion(up.versionId);
        const getVersionSubresources = qOk.observations[1]?.subresources ?? [];
        const staged = qOk.actions.at(-1)!;
        await okGk.applyAction(staged.id, new RpcStub(new TestGitCache()));
        return {
          subresources: stageSubresources,
          getVersionSubresources,
          uploadedMetaJson: JSON.stringify(uploadedMeta),
        };
      });
      const secretGuardErr = await openWorkerSession(okGk, mkObserverQueue(okGk), async (s) =>
        captureErr(() =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
            keepBindings: false,
          }),
        ),
      );
      const missingBindingsErr = await openWorkerSession(missingGk, mkObserverQueue(missingGk), async (s) =>
        captureErr(() =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
            keepBindings: true,
          }),
        ),
      );
      const badBindingRowErr = await openWorkerSession(badBindGk, mkObserverQueue(badBindGk), async (s) =>
        captureErr(() =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
            keepBindings: true,
          }),
        ),
      );
      return { ...okRes, secretGuardErr, missingBindingsErr, badBindingRowErr };
    });
  }

  /** Pass 106 Findings 1 & 2: modern version omitting `bindings` uses pinned legacy inventory at stage+apply; legacy-fallback upload+deploy succeeds for gatekeeper-uploaded versions while external versions still fail closed. */
  async runPass106LegacyUploadDeployAndModernOmittedBindingsScenario(
    editorUserId: string,
    adminUserId: string,
    observerUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const v0 = "00000001-0001-4000-8000-000000000001";
    const v1 = "00000002-0002-4000-8000-000000000002";
    const vExt = "00000003-0003-4000-8000-000000000003";
    const exports = this.ctx.exports as unknown as TestExports;
    const mkObserverQueue = (gk: Fetcher<TestInspectableWorkerScriptGatekeeper>) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const res = await gk.verifyObserverAccess([{ id: "obs", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerUserId } }) }], desc.subresources ?? []);
        if (!res.allowedObserverIds.includes("obs")) throw new Error("Observer access denied");
      });

    // 1. Modern response omits `bindings`, pinned legacy response has complete inventory (including undeployed secret)
    const omitId = "a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a601";
    const omitName = `${ids.scriptName}-p106-omit`;
    const omitEditorGk = this.#workerGatekeeper("workers-p106-omit-ed", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: omitName, workerId: omitId, access: "edit" });
    const omitAdminGk = this.#workerGatekeeper("workers-p106-omit-adm", { userObjectId: adminUserId, accountId: ids.accountId, scriptName: omitName, workerId: omitId, access: "admin" });
    let omitKeepMeta: Record<string, unknown> | null = null;
    const omitWorker = baseMockWorker(omitName, {
      workerId: omitId,
      versions: [{ id: v0, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-v0", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v0, percentage: 100 }] }],
      secrets: [],
      settings: { compatibility_date: "2026-01-15", bindings: [{ name: "KV_DATA", type: "kv_namespace" }], exports: {} },
      versionDetails: {
        [v0]: (_ctx, _vid, isModern) =>
          isModern
            ? cfOk({ id: v0, number: 1, compatibility_date: "2026-01-15", compatibility_flags: [], exports: {} })
            : cfOk({
                id: v0,
                number: 1,
                resources: {
                  script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [] },
                  bindings: [
                    { name: "KV_DATA", type: "kv_namespace" },
                    { name: "ASSETS", type: "assets" },
                    { name: "UNDEPLOYED_SECRET", type: "secret_text" },
                  ],
                },
              }),
      },
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        if (!omitKeepMeta) omitKeepMeta = parsed.metadata;
        return cfOk({ id: v1, number: 2 });
      },
    });

    // 1b. Modern omits bindings AND legacy omits resources.bindings -> still fails closed
    const omitNoLegId = "a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a602";
    const omitNoLegName = `${ids.scriptName}-p106-omit-noleg`;
    const omitNoLegGk = this.#workerGatekeeper("workers-p106-omit-noleg", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: omitNoLegName, workerId: omitNoLegId, access: "edit" });
    const omitNoLegWorker = baseMockWorker(omitNoLegName, {
      workerId: omitNoLegId,
      versions: [{ id: v0, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-v0", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v0, percentage: 100 }] }],
      secrets: [],
      settings: { compatibility_date: "2026-01-15", bindings: [{ name: "KV_DATA", type: "kv_namespace" }], exports: {} },
      versionDetails: {
        [v0]: (_ctx, _vid, isModern) =>
          isModern
            ? cfOk({ id: v0, number: 1, compatibility_date: "2026-01-15", compatibility_flags: [], exports: {} })
            : cfOk({ id: v0, number: 1, resources: { script_runtime: { compatibility_date: "2026-01-15" } } }),
      },
    });

    // 2. Legacy-fallback two-step upload + deploy when modern versions endpoint stays 404
    const flowId = "a6a6a6a6-a6a6-4a6a-8a6a-a6a6a6a6a603";
    const flowName = `${ids.scriptName}-p106-flow`;
    const flowGk = this.#workerGatekeeper("workers-p106-flow", { userObjectId: editorUserId, accountId: ids.accountId, scriptName: flowName, workerId: flowId, access: "edit" });
    const deployBodies: unknown[] = [];
    const vDrift = "00000004-0004-4000-8000-000000000004";
    let driftDuringRawRead = false;
    const flowWorker = baseMockWorker(flowName, {
      workerId: flowId,
      versions: [
        { id: v0, number: 1, created_on: "2026-01-15T00:00:00Z" },
        { id: vExt, number: 2, created_on: "2026-01-15T01:00:00Z" },
      ],
      deployments: [{ id: "dep-v0", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v0, percentage: 100 }] }],
      secrets: [],
      settings: { compatibility_date: "2026-01-15", bindings: [{ name: "KV_DATA", type: "kv_namespace" }], exports: {} },
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : undefined),
      onGetScriptContent: () => {
        if (driftDuringRawRead) {
          driftDuringRawRead = false;
          flowWorker.versions = [{ id: vDrift, number: 4, created_on: "2026-01-16T01:00:00Z" }, ...(flowWorker.versions ?? [])];
        }
        return new Response('export default { fetch() { return new Response("v2"); } };', {
          status: 200,
          headers: { "content-type": "application/javascript+module" },
        });
      },
      versionDetails: {
        [v0]: (_ctx, _vid, isModern) =>
          isModern
            ? cfNotFound()
            : cfOk({
                id: v0,
                number: 1,
                resources: {
                  script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [] },
                  bindings: [{ name: "KV_DATA", type: "kv_namespace" }],
                },
              }),
        [vExt]: (_ctx, _vid, isModern) =>
          isModern
            ? cfNotFound()
            : cfOk({
                id: vExt,
                number: 2,
                resources: {
                  script_runtime: { compatibility_date: "2026-01-15", compatibility_flags: [] },
                  bindings: [{ name: "KV_DATA", type: "kv_namespace" }],
                },
              }),
        [v1]: (_ctx, _vid, isModern) => (isModern ? cfNotFound() : cfOk({ id: v1, number: 3, resources: { script_runtime: { compatibility_date: "2026-01-15" }, bindings: [{ name: "KV_DATA", type: "kv_namespace" }] } })),
      },
      onPostVersions: async (_ctx, isModern) => {
        if (isModern) return cfNotFound();
        flowWorker.versions = [{ id: v1, number: 3, created_on: "2026-01-16T00:00:00Z" }, ...(flowWorker.versions ?? [])];
        return cfOk({ id: v1, number: 3 });
      },
      onPostDeployments: async (ctx) => {
        const body = await ctx.json();
        deployBodies.push(body);
        const depUuid = `33333333-3333-4333-8333-33333333333${deployBodies.length}`;
        flowWorker.deployments = [
          { id: depUuid, created_on: "2026-01-16T00:01:00Z", versions: [{ version_id: v1, percentage: 100 }] },
          ...(flowWorker.deployments ?? []),
        ];
        return cfOk({ id: depUuid });
      },
    });

    return withMockWorkers({ workers: [omitWorker, omitNoLegWorker, flowWorker] }, async () => {
      // 1a. Default upload with modern omitting bindings succeeds
      const qOmitEd = mkObserverQueue(omitEditorGk);
      const omitKeepErr = await captureErr(() =>
        openWorkerSession(omitEditorGk, qOmitEd, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
            keepBindings: true,
          });
          await omitEditorGk.applyAction(qOmitEd.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        }),
      );
      // 1b. Secret guard triggers for editor on keepBindings:false
      const omitEditorSecretGuardErr = await openWorkerSession(omitEditorGk, mkObserverQueue(omitEditorGk), async (s) =>
        captureErr(() =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
            keepBindings: false,
          }),
        ),
      );
      // 1c. Admin keepBindings:false stages AND applies (apply-time captureLiveBaseline secret check uses legacy bindings too)
      const qOmitAdm = mkObserverQueue(omitAdminGk);
      const omitAdminClearErr = await captureErr(() =>
        openWorkerSession(omitAdminGk, qOmitAdm, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
            keepBindings: false,
          });
          await omitAdminGk.applyAction(qOmitAdm.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        }),
      );
      // 1d. Modern omits bindings AND legacy omits resources.bindings -> fails closed
      const omitNoLegErr = await openWorkerSession(omitNoLegGk, mkObserverQueue(omitNoLegGk), async (s) =>
        captureErr(() =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
            keepBindings: true,
          }),
        ),
      );

      // 2. Two-step legacy-fallback upload + post-apply handle read-back + deploy via returned handle, then direct UUID, while external version fails closed
      const qFlow = mkObserverQueue(flowGk);
      let uploadedHandle = "";
      let postApplyHandleContent: { versionId?: string; moduleContent?: string } | null = null;
      let postApplyOlderVersionErr: string | null = null;
      let postApplyDriftErr: string | null = null;
      const flowUploadAndDeployHandleErr = await captureErr(() =>
        openWorkerSession(flowGk, qFlow, async (s) => {
          const up = await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
            keepBindings: true,
          });
          uploadedHandle = up.versionId;
          await flowGk.applyAction(qFlow.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
          const readBack = await s.getScriptContent({ versionId: uploadedHandle });
          postApplyHandleContent = { versionId: readBack.versionId, moduleContent: readBack.modules[0]?.content };
          postApplyOlderVersionErr = await captureErr(() => s.getScriptContent({ versionId: v0 }));
          const savedVersions = [...(flowWorker.versions ?? [])];
          driftDuringRawRead = true;
          postApplyDriftErr = await captureErr(() => s.getScriptContent({ versionId: uploadedHandle }));
          flowWorker.versions = savedVersions;
          await s.deployVersion({ versions: [{ versionId: uploadedHandle, percentage: 100 }] });
          await flowGk.applyAction(qFlow.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        }),
      );
      const flowDeployDirectUuidErr = await captureErr(() =>
        openWorkerSession(flowGk, qFlow, async (s) => {
          await s.deployVersion({ versions: [{ versionId: v1, percentage: 100 }] });
          await flowGk.applyAction(qFlow.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        }),
      );
      const flowExternalVersionErr = await openWorkerSession(flowGk, mkObserverQueue(flowGk), async (s) =>
        captureErr(() => s.deployVersion({ versions: [{ versionId: vExt, percentage: 100 }] })),
      );

      return {
        omitKeepErr,
        omitKeepMetaJson: JSON.stringify(omitKeepMeta),
        omitEditorSecretGuardErr,
        omitAdminClearErr,
        omitNoLegErr,
        uploadedHandle,
        postApplyHandleContent,
        postApplyOlderVersionErr,
        postApplyDriftErr,
        flowUploadAndDeployHandleErr,
        flowDeployDirectUuidErr,
        flowExternalVersionErr,
        deployBodiesJson: JSON.stringify(deployBodies),
      };
    });
  }

  /** Pass 107 Findings 1 & 2: pin staging authority across reads/401/admin-escalation and omit bindings_inherit/keep_bindings on verified first upload. */
  async runPass107StagingAuthorityAndFirstUploadBindingsScenario(
    legacyStageUserId: string,
    legacy401UserId: string,
    legacyAdminEscUserId: string,
    firstUploadUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const runRealReconnect = async (userId: string, label: string, scopes: string[]) => {
      const account = this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userId));
      const nonce = `p107-${label}`;
      await account.prepareReconnect(nonce, scopes);
      const flow = await account.beginOAuthFlow(nonce);
      const handoff = await account.acceptAuthCode(`code-${label}`, flow!.oauthNonce);
      const stageId = handoff!.ticket.replace(/^reconnect-/, "");
      await account.commitReconnect(stageId);
    };
    const editorScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit"];
    const adminScopes = [...editorScopes, "workers-scripts.admin"];
    const v1 = "00000001-0001-4000-8000-000000000001";

    // 1a. Legacy connection gains pinned identity DURING staging read -> action fence stays pinned to OLD authority, so apply rejects with 0 POSTs.
    const wStageId = "79797979-7979-4797-8797-797979797901";
    const wStageName = `${ids.scriptName}-p107-stage`;
    const gkStage = this.#workerGatekeeper("workers-p107-stage", {
      userObjectId: legacyStageUserId,
      accountId: ids.accountId,
      scriptName: wStageName,
      workerId: wStageId,
      access: "edit",
    });
    let stagePostCalls = 0;
    const wStage = baseMockWorker(wStageName, {
      workerId: wStageId,
      onPostSubdomain: () => {
        stagePostCalls += 1;
        return cfOk({ enabled: true, previews_enabled: false });
      },
    });
    const stageRouter = createMockWorkersRouter({ workers: [wStage] });
    let stageReconnected = false;
    const stageRes = await withMockFetch(
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          return Response.json({ access_token: "p107-stage-pinned-tok", refresh_token: "p107-stage-refresh", scope: editorScopes.join(" "), expires_in: 3600 });
        }
        if (url.endsWith("/client/v4/user")) {
          return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-p107-stage", email: "p107-stage@example.com", verified: true } });
        }
        if (url.includes("/versions") && (init?.method ?? "GET").toUpperCase() === "GET" && !stageReconnected) {
          stageReconnected = true;
          await runRealReconnect(legacyStageUserId, "stage", editorScopes);
        }
        return stageRouter(input, init);
      },
      async () => {
        const q = new RecordingApprovalQueue();
        const actionId = await openWorkerSession(gkStage, q, async (s) => {
          await s.setSubdomain({ enabled: true, previewsEnabled: false });
          return q.actions.at(-1)!.id;
        });
        const applyErr = await captureErr(() => gkStage.applyAction(actionId, new RpcStub(new TestGitCache())));
        return { applyErr, postCalls: stagePostCalls };
      },
    );

    // 1b. Legacy connection gains pinned identity BEFORE 401 refresh during staging -> staging itself rejects with authority drift (0 queued actions).
    const w401Id = "79797979-7979-4797-8797-797979797902";
    const w401Name = `${ids.scriptName}-p107-401`;
    const gk401 = this.#workerGatekeeper("workers-p107-401", {
      userObjectId: legacy401UserId,
      accountId: ids.accountId,
      scriptName: w401Name,
      workerId: w401Id,
      access: "edit",
    });
    const w401 = baseMockWorker(w401Name, { workerId: w401Id });
    const router401 = createMockWorkersRouter({ workers: [w401] });
    let hit401 = false;
    const res401 = await withMockFetch(
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          return Response.json({ access_token: "p107-401-pinned-tok", refresh_token: "p107-401-refresh", scope: editorScopes.join(" "), expires_in: 3600 });
        }
        if (url.endsWith("/client/v4/user")) {
          return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-p107-401", email: "p107-401@example.com", verified: true } });
        }
        if (url.includes("/versions") && (init?.method ?? "GET").toUpperCase() === "GET" && !hit401) {
          hit401 = true;
          await runRealReconnect(legacy401UserId, "401", editorScopes);
          return Response.json({ success: false, errors: [{ code: 10000, message: "Authentication error" }], messages: [], result: null }, { status: 401 });
        }
        return router401(input, init);
      },
      async () => {
        const q = new RecordingApprovalQueue();
        const stageErr = await openWorkerSession(gk401, q, (s) => captureErr(() => s.setSubdomain({ enabled: true, previewsEnabled: false })));
        return { stageErr, queuedCount: q.actions.length };
      },
    );

    // 1c. Legacy connection gains pinned identity during uploadVersion baseline read before admin escalation -> staging rejects (0 queued actions).
    const wAdminId = "79797979-7979-4797-8797-797979797903";
    const wAdminName = `${ids.scriptName}-p107-admin`;
    const gkAdmin = this.#workerGatekeeper("workers-p107-admin", {
      userObjectId: legacyAdminEscUserId,
      accountId: ids.accountId,
      scriptName: wAdminName,
      workerId: wAdminId,
      access: "admin",
    });
    const wAdmin = baseMockWorker(wAdminName, {
      workerId: wAdminId,
      secrets: [{ name: "API_KEY", type: "secret_text" }],
    });
    const routerAdmin = createMockWorkersRouter({ workers: [wAdmin] });
    let adminReconnected = false;
    const adminEscRes = await withMockFetch(
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          return Response.json({ access_token: "p107-admin-pinned-tok", refresh_token: "p107-admin-refresh", scope: adminScopes.join(" "), expires_in: 3600 });
        }
        if (url.endsWith("/client/v4/user")) {
          return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-user-p107-admin", email: "p107-admin@example.com", verified: true } });
        }
        if (url.includes("/secrets") && (init?.method ?? "GET").toUpperCase() === "GET" && !adminReconnected) {
          adminReconnected = true;
          await runRealReconnect(legacyAdminEscUserId, "admin", adminScopes);
        }
        return routerAdmin(input, init);
      },
      async () => {
        const q = new RecordingApprovalQueue();
        const stageErr = await openWorkerSession(gkAdmin, q, (s) =>
          captureErr(() =>
            s.uploadVersion({
              mainModule: "index.js",
              modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
              keepBindings: false,
            }),
          ),
        );
        return { stageErr, queuedCount: q.actions.length };
      },
    );

    // 2. Verified first upload on a 0-version Worker with default keepBindings:true omits bindings_inherit and keep_bindings.
    const wFirstId = "79797979-7979-4797-8797-797979797904";
    const wFirstName = `${ids.scriptName}-p107-first`;
    const gkFirst = this.#workerGatekeeper("workers-p107-first", {
      userObjectId: firstUploadUserId,
      accountId: ids.accountId,
      scriptName: wFirstName,
      workerId: wFirstId,
      access: "edit",
    });
    let firstQuery: string | null = "unset";
    let firstMeta: Record<string, unknown> | null = null;
    const wFirst = baseMockWorker(wFirstName, {
      workerId: wFirstId,
      versions: [],
      deployments: [],
      onPostVersions: async (ctx, isModern) => {
        if (isModern) return cfOk({ id: v1, number: 1 });
        firstQuery = ctx.url.searchParams.get("bindings_inherit");
        firstMeta = (await readMockVersionUpload(ctx)).metadata;
        return cfOk({ id: v1, number: 1 });
      },
    });
    const firstRes = await withMockWorkers({ workers: [wFirst] }, async () => {
      const q = new RecordingApprovalQueue();
      const applyErr = await captureErr(() =>
        openWorkerSession(gkFirst, q, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v1"); } };' }],
          });
          await gkFirst.applyAction(q.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
        }),
      );
      return { applyErr, firstQuery, firstMetaJson: JSON.stringify(firstMeta) };
    });

    return { stageRes, res401, adminEscRes, firstRes };
  }

  /** Pass 108 Finding 1: modern versions list endpoint uses its own `worker-versions` probe so an observer with list access but 403 on version details passes `listVersions` while still failing `getVersion`, and an observer with 403 on list fails `listVersions`. */
  async runPass108ModernVersionsListPermissionSplitScenario(
    editorUserId: string,
    listOnlyObserverUserId: string,
    listDeniedObserverUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const v1 = "00000001-0001-4000-8000-000000000001";
    const wId = "88888888-8888-4888-8888-888888888801";
    const wName = `${ids.scriptName}-p108-split`;
    const gk = this.#workerGatekeeper("workers-p108-split", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: wName,
      workerId: wId,
      access: "edit",
    });
    const exports = this.ctx.exports as unknown as TestExports;
    const w = baseMockWorker(wName, {
      workerId: wId,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-v1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1, percentage: 100 }] }],
      onGetVersions: (_ctx, isModern) => (isModern ? undefined : cfNotFound("legacy versions 404")),
      versionDetails: {
        [v1]: (_ctx, vid, isModern) =>
          isModern
            ? cfOk({ id: vid, number: 1, compatibility_date: "2026-01-15", usage_model: "standard", bindings: [] })
            : cfNotFound("legacy version detail 404"),
      },
    });
    const router = createMockWorkersRouter({ workers: [w] });
    const forbidden = () =>
      Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });

    return await withMockFetch(
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const auth =
          (input instanceof Request ? input.headers.get("authorization") : null) ??
          (init?.headers instanceof Headers
            ? init.headers.get("authorization")
            : Array.isArray(init?.headers)
              ? init.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1]
              : (init?.headers as Record<string, string> | undefined)?.authorization ??
                (init?.headers as Record<string, string> | undefined)?.Authorization);
        const parsed = new URL(url);
        const isModernVersionDetail = parsed.pathname.includes(`/workers/workers/${wId}/versions/`);
        const isModernVersionList = parsed.pathname.endsWith(`/workers/workers/${wId}/versions`);
        if (auth?.endsWith("oauth-p108-list-only") && isModernVersionDetail) {
          return forbidden();
        }
        if (auth?.endsWith("oauth-p108-list-denied") && (isModernVersionList || isModernVersionDetail)) {
          return forbidden();
        }
        return router(input, init);
      },
      async () => {
        let listSubresources: string[] = [];
        let listAllowed: string[] = [];
        let detailSubresources: string[] = [];
        let detailAllowed: string[] = [];
        const observers = [
          { id: "list-only", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: listOnlyObserverUserId } }) },
          { id: "list-denied", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: listDeniedObserverUserId } }) },
        ];
        const qList = new RecordingApprovalQueue(undefined, async (desc) => {
          listSubresources = [...(desc.subresources ?? [])];
          listAllowed = (await gk.verifyObserverAccess(observers, listSubresources)).allowedObserverIds;
        });
        const listResult = await openWorkerSession(gk, qList, (s) => s.listVersions());
        const qDetail = new RecordingApprovalQueue(undefined, async (desc) => {
          detailSubresources = [...(desc.subresources ?? [])];
          detailAllowed = (await gk.verifyObserverAccess(observers, detailSubresources)).allowedObserverIds;
        });
        const detailErr = await captureErr(() => openWorkerSession(gk, qDetail, (s) => s.getVersion(v1)));
        const emptyWId = "88888888-8888-4888-8888-888888888802";
        const emptyWName = `${ids.scriptName}-empty-versions`;
        const gkEmpty = this.#workerGatekeeper("workers-empty-versions", {
          userObjectId: editorUserId,
          accountId: ids.accountId,
          scriptName: emptyWName,
          workerId: emptyWId,
          access: "edit",
        });
        const wEmpty = baseMockWorker(emptyWName, {
          workerId: emptyWId,
          versions: [],
          deployments: [],
          onGetVersions: (_ctx, isModern) => (isModern ? cfOk([]) : cfNotFound("legacy versions 404")),
          onGetVersion: () => cfNotFound("version 404"),
        });
        const emptyRouter = createMockWorkersRouter({ workers: [wEmpty] });
        const {
          emptyListAllowed,
          emptyDetailAllowed,
          emptyUploadSubresources,
          emptyUploadAllowed,
          emptyUploadDeniedErr,
          emptyUploadDeniedQueuedCount,
          emptyUploadAllowedActionKind,
        } = await withMockFetch(
          async (input, init) => {
            const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
            const auth =
              (input instanceof Request ? input.headers.get("authorization") : null) ??
              (init?.headers instanceof Headers
                ? init.headers.get("authorization")
                : Array.isArray(init?.headers)
                  ? init.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1]
                  : (init?.headers as Record<string, string> | undefined)?.authorization ??
                    (init?.headers as Record<string, string> | undefined)?.Authorization);
            const parsed = new URL(url);
            const isEmptyDetail = parsed.pathname.includes(`/workers/workers/${emptyWId}/versions/`);
            const isEmptyList = parsed.pathname.endsWith(`/workers/workers/${emptyWId}/versions`);
            if (auth?.endsWith("oauth-p108-list-denied") && (isEmptyList || isEmptyDetail)) return forbidden();
            return emptyRouter(input, init);
          },
          async () => {
            const emptyListAllowed = (await gkEmpty.verifyObserverAccess(observers, [`account/${ids.accountId}/worker-versions/${emptyWId}`])).allowedObserverIds;
            const emptyDetailAllowed = (await gkEmpty.verifyObserverAccess(observers, [`account/${ids.accountId}/worker-version/${emptyWId}`])).allowedObserverIds;
            let emptyUploadSubresources: string[] = [];
            let emptyUploadAllowed: string[] = [];
            const qDenied = new RecordingApprovalQueue(undefined, async (desc) => {
              emptyUploadSubresources = [...(desc.subresources ?? [])];
              emptyUploadAllowed = (await gkEmpty.verifyObserverAccess(observers, emptyUploadSubresources)).allowedObserverIds;
              if (!emptyUploadAllowed.includes("list-denied")) throw new Error("observer access denied by verifyObserverAccess");
            });
            const emptyUploadDeniedErr = await captureErr(() =>
              openWorkerSession(gkEmpty, qDenied, (s) =>
                s.uploadVersion({
                  mainModule: "index.js",
                  modules: [{ filename: "index.js", contentType: "application/javascript+module", content: "export default { fetch() { return new Response('first'); } };" }],
                }),
              ),
            );
            const qAllowed = new RecordingApprovalQueue(undefined, async (desc) => {
              const allowed = (await gkEmpty.verifyObserverAccess([observers[0]!], [...(desc.subresources ?? [])])).allowedObserverIds;
              if (!allowed.includes("list-only")) throw new Error("observer access denied by verifyObserverAccess");
            });
            await openWorkerSession(gkEmpty, qAllowed, (s) =>
              s.uploadVersion({
                mainModule: "index.js",
                modules: [{ filename: "index.js", contentType: "application/javascript+module", content: "export default { fetch() { return new Response('first'); } };" }],
              }),
            );
            return {
              emptyListAllowed,
              emptyDetailAllowed,
              emptyUploadSubresources,
              emptyUploadAllowed,
              emptyUploadDeniedErr,
              emptyUploadDeniedQueuedCount: qDenied.actions.length,
              emptyUploadAllowedActionKind: qAllowed.actions.at(-1)?.description.actionKind?.tag ?? null,
            };
          },
        );
        return {
          wId,
          emptyWId,
          v1,
          listCount: listResult.length,
          listSubresources,
          listAllowed,
          detailErr,
          detailSubresources,
          detailAllowed,
          emptyListAllowed,
          emptyDetailAllowed,
          emptyUploadSubresources,
          emptyUploadAllowed,
          emptyUploadDeniedErr,
          emptyUploadDeniedQueuedCount,
          emptyUploadAllowedActionKind,
        };
      },
    );
  }

  /** Verifies create + upload + deploy when `/deployments` returns 404 uses pinned `deployed_on: null` (both newly staged and chained), while missing or non-null `deployed_on` fails closed; and `deleteScript` verifies redacted `/settings` fingerprint on stage + apply. */
  async runFirstRolloutAndDeleteSettingsScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const exports = this.ctx.exports as unknown as TestExports;
    const vendor = exports.TestVendor;
    const adminVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: adminUserId } });
    const accountUrl = workerAccountUrl(ids.accountId);

    const runCreateUploadDeploy = async (
      suffix: string,
      mode: "staged-after-upload" | "chained-before-upload" | "missing-deployed-on" | "non-null-deployed-on",
      opts?: { legacyDeployable404?: boolean; overrideDeployVersionId?: string; extraModernVersion?: boolean; deployExtraModernVersion?: boolean },
    ) => {
      const hex = String(suffix.length).padStart(2, "0");
      const name = `${ids.scriptName}-rollout-${suffix}`;
      const workerId = `89898989-8989-4898-8989-8989898989${hex}`;
      const v1Id = `00000109-0001-4000-8000-0000000000${hex}`;
      const v2Id = `00000109-0002-4000-8000-0000000000${hex}`;
      const createRes = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, name);
      const facet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(`rollout-${suffix}`, () => ({
        class: createRes.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }));
      (createRes as unknown as Disposable)[Symbol.dispose]?.();

      let created = false;
      let uploaded = false;
      let deployed = false;
      let deployPosts = 0;
      const deploymentsHistory: Array<{ id: string; created_on: string; versions: Array<{ version_id: string; percentage: number }> }> = [];
      const deployedOnValue =
        mode === "missing-deployed-on"
          ? undefined
          : mode === "non-null-deployed-on"
            ? "2026-01-15T00:00:30Z"
            : null;
      const w = baseMockWorker(name, {
        workerId,
        versions: [],
        onGetWorker: () =>
          created
            ? cfOk({
                id: workerId,
                name,
                created_on: "2026-01-15T00:00:00Z",
                updated_on: "2026-01-15T00:00:00Z",
                subdomain: { enabled: false, previews_enabled: false },
                ...(deployedOnValue !== undefined ? { deployed_on: deployed ? "2026-01-15T00:01:00Z" : deployedOnValue } : {}),
              })
            : cfNotFound("not created yet"),
        onGetVersions: (ctx, isModern) => {
          if (opts?.legacyDeployable404 && !isModern && ctx.url.searchParams.get("deployable") === "true") {
            return cfNotFound("legacy deployable versions 404 before first deploy");
          }
          const items = uploaded
            ? opts?.extraModernVersion
              ? [{ id: v2Id, number: 2, created_on: "2026-01-15T00:00:20Z" }, { id: v1Id, number: 1, created_on: "2026-01-15T00:00:10Z" }]
              : [{ id: v1Id, number: 1, created_on: "2026-01-15T00:00:10Z" }]
            : [];
          const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
          const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
          const slice = items.slice((page - 1) * perPage, page * perPage);
          return cfOk(isModern ? slice : { items: slice });
        },
        onGetVersion: (_ctx, vid) =>
          uploaded && (vid === v1Id || (opts?.extraModernVersion && vid === v2Id))
            ? cfOk({ id: vid, number: vid === v2Id ? 2 : 1, compatibility_date: "2026-01-15", usage_model: "standard", bindings: [] })
            : cfNotFound("version missing"),
        onPostVersions: () => {
          uploaded = true;
          return cfOk({ id: v1Id, number: 1 });
        },
        onGetDeployments: () =>
          deployed
            ? cfOk({ deployments: deploymentsHistory })
            : cfNotFound("legacy deployments 404 before first deploy"),
        onPostDeployments: async (ctx) => {
          deployPosts += 1;
          deployed = true;
          const body = (await ctx.json()) as { versions?: Array<{ version_id: string; percentage: number }> };
          const dep = {
            id: deployPosts === 1 ? `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb${hex}` : `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbb${String(deployPosts).padStart(3, "0")}`,
            created_on: `2026-01-15T00:0${deployPosts}:00Z`,
            versions: body.versions ?? [{ version_id: v1Id, percentage: 100 }],
          };
          deploymentsHistory.unshift(dep);
          return cfOk(dep);
        },
      });
      const router = createMockWorkersRouter({ workers: [w] });
      return await withMockFetch(
        async (input, init) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
          const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
          if (method === "POST" && new URL(url).pathname === `/client/v4/accounts/${ids.accountId}/workers/workers`) {
            created = true;
            return cfOk({ id: workerId, name, created_on: "2026-01-15T00:00:00Z", updated_on: "2026-01-15T00:00:00Z", deployed_on: deployedOnValue ?? null });
          }
          return router(input, init);
        },
        async () => {
          const applied = await facet.applyCreation(
            adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
            accountUrl,
          );
          this.ctx.facets.abort(`rollout-${suffix}`, new Error("replace with bound class"));
          const boundFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(`rollout-${suffix}`, () => ({
            class: applied.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
          }));
          (applied as unknown as Disposable)[Symbol.dispose]?.();
          const q = new RecordingApprovalQueue();
          let deployStageErr: string | null = null;
          let deployApplyErr: string | null = null;
          let deployStatus: string | null = null;
          let deployPostsBeforeApply = 0;
          let listedDeployableIds: string[] | null = null;
          let listedDeployableErr: string | null = null;
      let listedDeployableSubresources: string[] = [];
      let postDeployListedDeployableErr: string | null = null;
      let postDeployListedDeployableIds: string[] | null = null;
      let secondDeployStageErr: string | null = null;
      let secondDeploySubresources: string[] = [];
      let secondDeployApplyErr: string | null = null;
      let rollbackStageErr: string | null = null;
      let rollbackSubresources: string[] = [];
      let rollbackApplyErr: string | null = null;
      let foreignRollbackStageErr: string | null = null;
          await openWorkerSession(boundFacet, q, async (s) => {
            const up = await s.uploadVersion({
              mainModule: "index.js",
              modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("rollout"); } };' }],
            });
            const upActionId = q.actions.at(-1)!.id;
            const targetVersionId = opts?.overrideDeployVersionId ?? (opts?.deployExtraModernVersion ? v2Id : up.versionId);
            if (mode === "chained-before-upload") {
              deployStageErr = await captureErr(async () => {
                const receipt = await s.deployVersion({ versions: [{ versionId: targetVersionId, percentage: 100 }] });
                deployStatus = receipt.status;
                deployPostsBeforeApply = deployPosts;
              });
              const depActionId = q.actions.at(-1)!.id;
              await boundFacet.applyAction(upActionId, new RpcStub(new TestGitCache()));
              if (!deployStageErr) {
                deployApplyErr = await captureErr(() => boundFacet.applyAction(depActionId, new RpcStub(new TestGitCache())));
              }
            } else {
              await boundFacet.applyAction(upActionId, new RpcStub(new TestGitCache()));
      if (opts?.legacyDeployable404) {
        listedDeployableErr = await captureErr(async () => {
          const listed = await s.listVersions({ deployable: true });
          listedDeployableIds = listed.map((v) => v.id);
        });
        listedDeployableSubresources = [...(q.observations.at(-1)?.subresources ?? [])];
      }
              deployStageErr = await captureErr(async () => {
                const receipt = await s.deployVersion({ versions: [{ versionId: targetVersionId, percentage: 100 }] });
                deployStatus = receipt.status;
                deployPostsBeforeApply = deployPosts;
              });
              if (!deployStageErr) {
                const depActionId = q.actions.at(-1)!.id;
                deployApplyErr = await captureErr(() => boundFacet.applyAction(depActionId, new RpcStub(new TestGitCache())));
                if (opts?.legacyDeployable404 && !deployApplyErr) {
                  postDeployListedDeployableErr = await captureErr(async () => {
                    const postListed = await s.listVersions({ deployable: true });
                    postDeployListedDeployableIds = postListed.map((v) => v.id);
                  });
                  if (opts?.extraModernVersion) {
                    secondDeployStageErr = await captureErr(async () => {
                      await s.deployVersion({ versions: [{ versionId: v1Id, percentage: 100 }] });
                    });
                    secondDeploySubresources = [...(q.observations.at(-1)?.subresources ?? [])];
                    if (!secondDeployStageErr) {
                      const dep2ActionId = q.actions.at(-1)!.id;
                      secondDeployApplyErr = await captureErr(() => boundFacet.applyAction(dep2ActionId, new RpcStub(new TestGitCache())));
                    }
                    if (!secondDeployApplyErr) {
                      rollbackStageErr = await captureErr(async () => {
                        await s.rollbackDeployment({ versionId: v2Id });
                      });
                      rollbackSubresources = [...(q.observations.at(-1)?.subresources ?? [])];
                      if (!rollbackStageErr) {
                        const rbActionId = q.actions.at(-1)!.id;
                        rollbackApplyErr = await captureErr(() => boundFacet.applyAction(rbActionId, new RpcStub(new TestGitCache())));
                      }
                      foreignRollbackStageErr = await captureErr(async () => {
                        await s.rollbackDeployment({ versionId: "00000109-9999-4000-8000-000000000099" });
                      });
                    }
                  }
                }
              }
            }
          });
          return {
            workerId,
            v1Id,
            v2Id,
            deployStageErr,
            deployApplyErr,
            deployPosts,
            deployStatus,
            deployPostsBeforeApply,
            listedDeployableIds,
            listedDeployableErr,
            listedDeployableSubresources,
            postDeployListedDeployableErr,
            postDeployListedDeployableIds,
            secondDeployStageErr,
            secondDeploySubresources,
            secondDeployApplyErr,
            rollbackStageErr,
            rollbackSubresources,
            rollbackApplyErr,
            foreignRollbackStageErr,
          };
        },
      );
    };

    const stagedAfterUpload = await runCreateUploadDeploy("a", "staged-after-upload");
    const chainedBeforeUpload = await runCreateUploadDeploy("bb", "chained-before-upload");
    const missingDeployedOn = await runCreateUploadDeploy("ccc", "missing-deployed-on");
    const nonNullDeployedOn = await runCreateUploadDeploy("dddd", "non-null-deployed-on");
    const legacy404StagedAfterUpload = await runCreateUploadDeploy("eeeee", "staged-after-upload", { legacyDeployable404: true });
    const legacy404ChainedBeforeUpload = await runCreateUploadDeploy("ffffff", "chained-before-upload", { legacyDeployable404: true });
    const legacy404ForeignVersion = await runCreateUploadDeploy("ggggggg", "staged-after-upload", { legacyDeployable404: true, overrideDeployVersionId: "00000109-9999-4000-8000-000000000099" });
    const legacy404MultiVersion = await runCreateUploadDeploy("hhhhhhhh", "staged-after-upload", { legacyDeployable404: true, extraModernVersion: true, deployExtraModernVersion: true });
    const legacy404UnverifiedDeployment = await runCreateUploadDeploy("iiiiiiiii", "missing-deployed-on", { legacyDeployable404: true });

    // deleteScript detects /settings drift (tail_consumers & non-secret KV target) and fails closed on /settings 404 for non-empty Worker, while allowing 0-version Worker with /settings 404
    const vDel = "00000109-0002-4000-8000-000000000001";
    const delDriftId = "89898989-8989-4898-8989-898989898911";
    const delDriftName = `${ids.scriptName}-del-settings-drift`;
    const gkDelDrift = this.#workerGatekeeper("workers-del-settings-drift", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: delDriftName,
      workerId: delDriftId,
      access: "admin",
    });
    let liveSettings: Record<string, unknown> = {
      compatibility_date: "2026-01-15",
      tail_consumers: [{ service: "tail-v1" }],
      bindings: [{ name: "MY_KV", type: "kv_namespace", namespace_id: "ns-1" }],
    };
    let driftDeletes = 0;
    const wDelDrift = baseMockWorker(delDriftName, {
      workerId: delDriftId,
      versions: [{ id: vDel, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-del", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: vDel, percentage: 100 }] }],
      onGetSettings: () => cfOk(liveSettings),
      onDeleteScript: () => { driftDeletes += 1; return cfOk(null); },
    });
    const delDriftRes = await withMockWorkers({ workers: [wDelDrift] }, async () => {
      const q = new RecordingApprovalQueue();
      const applyErr = await openWorkerSession(gkDelDrift, q, async (s) => {
        await s.deleteScript();
        liveSettings = { ...liveSettings, bindings: [{ name: "MY_KV", type: "kv_namespace", namespace_id: "ns-2" }] };
        return await captureErr(() => gkDelDrift.applyAction(q.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      });
      return { applyErr, driftDeletes };
    });

    const del404Id = "89898989-8989-4898-8989-898989898912";
    const del404Name = `${ids.scriptName}-del-settings-404`;
    const gkDel404 = this.#workerGatekeeper("workers-del-settings-404", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: del404Name,
      workerId: del404Id,
      access: "admin",
    });
    const wDel404 = baseMockWorker(del404Name, {
      workerId: del404Id,
      versions: [{ id: vDel, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-del", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: vDel, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("settings 404"),
    });
    const del404StageErr = await withMockWorkers({ workers: [wDel404] }, async () => {
      const q = new RecordingApprovalQueue();
      return await captureErr(() => openWorkerSession(gkDel404, q, (s) => s.deleteScript()));
    });

    const delZeroId = "89898989-8989-4898-8989-898989898913";
    const delZeroName = `${ids.scriptName}-del-settings-zero`;
    const gkDelZero = this.#workerGatekeeper("workers-del-settings-zero", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: delZeroName,
      workerId: delZeroId,
      access: "admin",
    });
    let zeroDeletes = 0;
    const wDelZero = baseMockWorker(delZeroName, {
      workerId: delZeroId,
      workerExtra: { deployed_on: null },
      versions: [],
      onGetDeployments: () => cfNotFound("0-version deployments 404"),
      onGetSettings: () => cfNotFound("0-version settings 404"),
      onDeleteScript: () => { zeroDeletes += 1; return cfOk(null); },
    });
    const delZeroRes = await withMockWorkers({ workers: [wDelZero] }, async () => {
      const q = new RecordingApprovalQueue();
      const applyErr = await openWorkerSession(gkDelZero, q, async (s) => {
        await s.deleteScript();
        return await captureErr(() => gkDelZero.applyAction(q.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      });
      return { applyErr, zeroDeletes };
    });

    const receiptsId = "89898989-8989-4898-8989-898989898914";
    const receiptsName = `${ids.scriptName}-routing-receipts`;
    const gkReceipts = this.#workerGatekeeper("workers-routing-receipts", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: receiptsName,
      workerId: receiptsId,
      access: "edit",
    });
    let receiptWrites = 0;
    const wReceipts = baseMockWorker(receiptsName, {
      workerId: receiptsId,
      versions: [{ id: vDel, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [vDel]: { id: vDel, number: 1, bindings: [] } },
      deployments: [{ id: "dep-receipt", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: vDel, percentage: 100 }] }],
      onPostSubdomain: () => { receiptWrites += 1; return cfOk({ enabled: true, previews_enabled: false }); },
      onPostDeployments: () => { receiptWrites += 1; return cfOk({ id: "dep-receipt-2", created_on: "2026-01-15T00:01:00Z", versions: [{ version_id: vDel, percentage: 100 }] }); },
    });
    const routingReceipts = await withMockWorkers({ workers: [wReceipts] }, async () => {
      const qSub = new RecordingApprovalQueue();
      const subReceipt = await openWorkerSession(gkReceipts, qSub, (s) => s.setSubdomain({ enabled: true, previewsEnabled: false }));
      await gkReceipts.rejectAction(qSub.actions.at(-1)!.id);
      const qRb = new RecordingApprovalQueue();
      const rbReceipt = await openWorkerSession(gkReceipts, qRb, (s) => s.rollbackDeployment({ versionId: vDel }));
      await gkReceipts.rejectAction(qRb.actions.at(-1)!.id);
      return { subStatus: subReceipt.status, rbStatus: rbReceipt.status, writesBeforeApply: receiptWrites };
    });

    return {
      stagedAfterUpload,
      chainedBeforeUpload,
      missingDeployedOn,
      nonNullDeployedOn,
      legacy404StagedAfterUpload,
      legacy404ChainedBeforeUpload,
      legacy404ForeignVersion,
      legacy404MultiVersion,
      legacy404UnverifiedDeployment,
      routingReceipts,
      delDriftRes,
      del404StageErr,
      delZeroRes,
    };
  }

  /** Reconciled-submission pruning, resolved-upload pagination, and canonical latest-version UUID scenarios. */
  async runReconcilePaginationAndVersionBaselineScenario(
    userId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };
    const v1 = "00000112-0001-4000-8000-000000000001";
    const v2 = "00000112-0002-4000-8000-000000000002";
    const v3 = "00000112-0003-4000-8000-000000000003";

    // >50 reconciled staged uploads do not exhaust DEFAULT_MAX_PENDING (50) and refuse late apply
    const f1aId = "89898989-8989-4898-8989-898989899112";
    const f1aName = `${ids.scriptName}-rec-cap`;
    const gkF1a = this.#workerGatekeeper("workers-rec-cap", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f1aName, workerId: f1aId, access: "edit",
    });
    const baseVer = (id: string, number: number) => ({ id, number, compatibility_date: "2026-01-15", bindings: [] });
    const baseSet = { compatibility_date: "2026-01-15", bindings: [] };
    const wF1a = baseMockWorker(f1aName, {
      workerId: f1aId,
      settings: baseSet,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [v1]: baseVer(v1, 1) },
    });
    const f1a = await withMockWorkers({ workers: [wF1a] }, async () => {
      let lastStagedId = 0;
      let cycleErr: string | null = null;
      let cyclesCompleted = 0;
      for (let i = 0; i < 52; i++) {
        const qUpload = new RecordingApprovalQueue();
        cycleErr = await captureErr(() => openWorkerSession(gkF1a, qUpload, (s) => s.uploadVersion({
          compatibilityDate: "2026-01-15",
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: `export default { fetch() { return new Response("rec-${i}"); } };` }],
        })));
        if (cycleErr) break;
        lastStagedId = qUpload.actions.at(-1)!.id;
        await gkF1a.markActionStagedForRestartTest(lastStagedId);
        const qRec = new RecordingApprovalQueue();
        cycleErr = await captureErr(() => openWorkerSession(gkF1a, qRec, (s) => s.reconcileStagedSubmission()));
        if (cycleErr) break;
        const recId = qRec.actions.at(-1)!.id;
        cycleErr = await captureErr(() => gkF1a.applyAction(recId, new RpcStub(new TestGitCache())));
        if (cycleErr) break;
        cyclesCompleted += 1;
      }
      const lateApplyErr = await captureErr(() => gkF1a.applyAction(lastStagedId, new RpcStub(new TestGitCache())));
      const qSub = new RecordingApprovalQueue();
      const postStageErr = await captureErr(() => openWorkerSession(gkF1a, qSub, (s) => s.setSubdomain({ enabled: true, previewsEnabled: false })));
      if (!postStageErr && qSub.actions.length > 0) await gkF1a.rejectAction(qSub.actions.at(-1)!.id);
      const allocsLeft = (await gkF1a.listFileAllocKeys()).length;
      return { cyclesCompleted, cycleErr, lateApplyErr, postStageErr, allocsLeft };
    });

    // Staged orphaned provisional dependent fails cleanly to prunable failed without holding a slot
    const f1bId = "89898989-8989-4898-8989-898989899113";
    const f1bName = `${ids.scriptName}-orphan-staged`;
    const gkF1b = this.#workerGatekeeper("workers-orphan-staged", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f1bName, workerId: f1bId, access: "edit",
    });
    let f1bTimedOut = false;
    const wF1b = baseMockWorker(f1bName, {
      workerId: f1bId,
      settings: baseSet,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [v1]: baseVer(v1, 1) },
      onPostVersions: () => {
        if (!f1bTimedOut) { f1bTimedOut = true; return cfErr(504, "timeout"); }
        return cfOk({ id: v2, number: 2 });
      },
    });
    const f1b = await withMockWorkers({ workers: [wF1b] }, async () => {
      const q = new RecordingApprovalQueue();
      const up = await openWorkerSession(gkF1b, q, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("f1b"); } };' }],
      }));
      const upId = q.actions.at(-1)!.id;
      await openWorkerSession(gkF1b, q, (s) => s.deployVersion({ versions: [{ versionId: up.versionId, percentage: 100 }] }));
      const depId = q.actions.at(-1)!.id;
      await gkF1b.markActionStagedForRestartTest(depId);
      await captureErr(() => gkF1b.applyAction(upId, new RpcStub(new TestGitCache())));
      const qClear = new RecordingApprovalQueue();
      await openWorkerSession(gkF1b, qClear, (s) => s.clearUnknownOutcomeFence());
      await gkF1b.applyAction(qClear.actions.at(-1)!.id, new RpcStub(new TestGitCache()));
      const lateDepApplyErr = await captureErr(() => gkF1b.applyAction(depId, new RpcStub(new TestGitCache())));
      const qNext = new RecordingApprovalQueue();
      const nextStageErr = await captureErr(() => openWorkerSession(gkF1b, qNext, (s) => s.setSubdomain({ enabled: true, previewsEnabled: false })));
      if (!nextStageErr && qNext.actions.length > 0) await gkF1b.rejectAction(qNext.actions.at(-1)!.id);
      return { lateDepApplyErr, nextStageErr };
    });

    // perPage=1 pagination after upload resolves (both mid-fetch and bound in-flight resolution)
    const f2Id = "89898989-8989-4898-8989-898989899114";
    const f2Name = `${ids.scriptName}-resolved-page`;
    const gkF2 = this.#workerGatekeeper("workers-resolved-page", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f2Name, workerId: f2Id, access: "edit",
    });
    const f2Live = [
      { id: v3, number: 3, created_on: "2026-01-17T00:00:00Z" },
      { id: v2, number: 2, created_on: "2026-01-16T00:00:00Z" },
      { id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" },
    ];
    let holdF2Fetch = false, f2FetchEntered = false, f2UploadDone = false;
    const wF2 = baseMockWorker(f2Name, {
      workerId: f2Id, settings: baseSet, versions: [f2Live[0]!, f2Live[2]!], versionDetails: { [v3]: baseVer(v3, 3), [v1]: baseVer(v1, 1) }, onPostVersions: () => cfOk({ id: v2, number: 2 }),
      onGetVersions: async (ctx, isModern) => {
        if (isModern) return undefined;
        if (holdF2Fetch) {
          holdF2Fetch = false;
          f2FetchEntered = true;
          for (let i = 0; i < 400; i++) { if (f2UploadDone) break; await new Promise((r) => setTimeout(r, 5)); }
        }
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "100");
        const items = f2UploadDone ? f2Live : [f2Live[0]!, f2Live[2]!];
        return cfOk({ items: items.slice((page - 1) * perPage, page * perPage) });
      },
    });
    const f2 = await withMockWorkers({ workers: [wF2] }, async () => {
      const q = new RecordingApprovalQueue();
      await openWorkerSession(gkF2, q, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("f2"); } };' }],
      }));
      const upId = q.actions.at(-1)!.id;
      // Mid-fetch resolution on page 1 with perPage=1 while another version v3 is at slot 0 and v2 is at slot 1
      holdF2Fetch = true;
      const p1MidPromise = openWorkerSession(gkF2, new RecordingApprovalQueue(), (s) => s.listVersions({ page: 1, perPage: 1 }));
      for (let i = 0; i < 400; i++) { if (f2FetchEntered) break; await new Promise((r) => setTimeout(r, 5)); }
      await gkF2.applyAction(upId, new RpcStub(new TestGitCache()));
      f2UploadDone = true;
      const p1Mid = (await p1MidPromise).map((x) => x.id);
      const p2After = (await openWorkerSession(gkF2, new RecordingApprovalQueue(), (s) => s.listVersions({ page: 2, perPage: 1 }))).map((x) => x.id);
      // Bound in-flight upload (claimed + resolved before finish) across pages 1, 2, 3 with perPage=1
      const q2 = new RecordingApprovalQueue();
      const up2 = await openWorkerSession(gkF2, q2, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("f2b"); } };' }],
      }));
      await gkF2.simulateBoundInFlightUploadForWindowTest(q2.actions.at(-1)!.id, up2.versionId, v2);
      const boundP1 = (await openWorkerSession(gkF2, new RecordingApprovalQueue(), (s) => s.listVersions({ page: 1, perPage: 1 }))).map((x) => x.id);
      const boundP2 = (await openWorkerSession(gkF2, new RecordingApprovalQueue(), (s) => s.listVersions({ page: 2, perPage: 1 }))).map((x) => x.id);
      const boundP3 = (await openWorkerSession(gkF2, new RecordingApprovalQueue(), (s) => s.listVersions({ page: 3, perPage: 1 }))).map((x) => x.id);
      return { p1Mid, p2After, boundP1, boundP2, boundP3, v1, v2, v3 };
    });

    // Malformed latest version ID fails closed; uppercase/lowercase canonical UUID does not false-drift
    const f3BadId = "89898989-8989-4898-8989-898989899115";
    const f3BadName = `${ids.scriptName}-ver-bad`;
    const gkF3Bad = this.#workerGatekeeper("workers-ver-bad", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f3BadName, workerId: f3BadId, access: "edit",
    });
    let badPosts = 0;
    const wF3Bad = baseMockWorker(f3BadName, {
      workerId: f3BadId,
      settings: baseSet,
      versions: [{ id: "malformed-not-uuid", number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onPostVersions: () => { badPosts += 1; return cfOk({ id: v2, number: 2 }); },
    });
    const f3Bad = await withMockWorkers({ workers: [wF3Bad] }, async () => {
      const q = new RecordingApprovalQueue();
      const stageErr = await captureErr(() => openWorkerSession(gkF3Bad, q, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("bad"); } };' }],
      })));
      const applyErr = stageErr ? null : await captureErr(() => gkF3Bad.applyAction(q.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      return { stageErr, applyErr, badPosts };
    });

    const f3CaseId = "89898989-8989-4898-8989-898989899116";
    const f3CaseName = `${ids.scriptName}-ver-case`;
    const gkF3Case = this.#workerGatekeeper("workers-ver-case", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f3CaseName, workerId: f3CaseId, access: "edit",
    });
    let caseReads = 0, casePosts = 0;
    const wF3Case = baseMockWorker(f3CaseName, {
      workerId: f3CaseId,
      settings: baseSet,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [v1]: baseVer(v1, 1) },
      onGetVersions: (_ctx, isModern) => {
        if (isModern) return undefined;
        caseReads += 1;
        return cfOk({ items: [{ id: caseReads <= 2 ? v1.toUpperCase() : v1.toLowerCase(), number: 1, created_on: "2026-01-15T00:00:00Z" }] });
      },
      onPostVersions: () => { casePosts += 1; return cfOk({ id: v2, number: 2 }); },
    });
    const f3Case = await withMockWorkers({ workers: [wF3Case] }, async () => {
      const q = new RecordingApprovalQueue();
      const stageErr = await captureErr(() => openWorkerSession(gkF3Case, q, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("case"); } };' }],
      })));
      const applyErr = stageErr ? null : await captureErr(() => gkF3Case.applyAction(q.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      return { stageErr, applyErr, casePosts };
    });

    const f4StageId = "89898989-8989-4898-8989-898989899117";
    const f4StageName = `${ids.scriptName}-ver-disagree-stage`;
    const gkF4Stage = this.#workerGatekeeper("workers-ver-disagree-stage", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f4StageName, workerId: f4StageId, access: "edit",
    });
    let stageDisagreePosts = 0;
    const wF4Stage = baseMockWorker(f4StageName, {
      workerId: f4StageId,
      settings: baseSet,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { latest: baseVer(v2, 2), [v1]: baseVer(v1, 1), [v2]: baseVer(v2, 2) },
      onPostVersions: () => { stageDisagreePosts += 1; return cfOk({ id: v3, number: 3 }); },
    });
    const f4StageDisagree = await withMockWorkers({ workers: [wF4Stage] }, async () => {
      const q = new RecordingApprovalQueue();
      const stageErr = await captureErr(() => openWorkerSession(gkF4Stage, q, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("disagree-stage"); } };' }],
      })));
      return { stageErr, queued: q.actions.length, posts: stageDisagreePosts };
    });

    const f4ApplyId = "89898989-8989-4898-8989-898989899118";
    const f4ApplyName = `${ids.scriptName}-ver-disagree-apply`;
    const gkF4Apply = this.#workerGatekeeper("workers-ver-disagree-apply", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f4ApplyName, workerId: f4ApplyId, access: "edit",
    });
    let applyLatestId = v1, applyDisagreePosts = 0;
    const wF4Apply = baseMockWorker(f4ApplyName, {
      workerId: f4ApplyId,
      settings: baseSet,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: {
        latest: () => cfOk(applyLatestId === v1 ? baseVer(v1, 1) : baseVer(v2, 2)),
        [v1]: baseVer(v1, 1),
        [v2]: baseVer(v2, 2),
      },
      onPostVersions: () => { applyDisagreePosts += 1; return cfOk({ id: v3, number: 3 }); },
    });
    const f4ApplyDisagree = await withMockWorkers({ workers: [wF4Apply] }, async () => {
      const q = new RecordingApprovalQueue();
      const stageErr = await captureErr(() => openWorkerSession(gkF4Apply, q, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("disagree-apply"); } };' }],
      })));
      applyLatestId = v2;
      const applyErr = stageErr ? null : await captureErr(() => gkF4Apply.applyAction(q.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      return { stageErr, applyErr, posts: applyDisagreePosts };
    });

    const f5OmitId = "89898989-8989-4898-8989-898989899119";
    const f5OmitName = `${ids.scriptName}-ver-omit-items`;
    const gkF5Omit = this.#workerGatekeeper("workers-ver-omit-items", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f5OmitName, workerId: f5OmitId, access: "edit",
    });
    let f5Uploaded = false, f5ModernHits = 0;
    const wF5Omit = baseMockWorker(f5OmitName, {
      workerId: f5OmitId,
      settings: baseSet,
      versions: [],
      onGetVersions: (ctx, isModern) => {
        if (!isModern) return cfOk({});
        f5ModernHits += 1;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        if (page > 1) return cfOk([]);
        return cfOk(f5Uploaded ? [{ id: v2, number: 2, created_on: "2026-01-16T00:00:00Z" }] : []);
      },
      onPostVersions: () => { f5Uploaded = true; return cfOk({ id: v2, number: 2 }); },
    });
    const f5OmittedItems = await withMockWorkers({ workers: [wF5Omit] }, async () => {
      const q = new RecordingApprovalQueue();
      const stageErr = await captureErr(() => openWorkerSession(gkF5Omit, q, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("omit-items"); } };' }],
      })));
      const pendingIds = (await openWorkerSession(gkF5Omit, new RecordingApprovalQueue(), (s) => s.listVersions())).map((v) => v.id);
      const applyErr = stageErr ? null : await captureErr(() => gkF5Omit.applyAction(q.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      const afterIds = (await openWorkerSession(gkF5Omit, new RecordingApprovalQueue(), (s) => s.listVersions())).map((v) => v.id);
      return { stageErr, applyErr, pendingCount: pendingIds.length, afterIds, modernHits: f5ModernHits };
    });

    const f5EmptyId = "89898989-8989-4898-8989-898989899120";
    const f5EmptyName = `${ids.scriptName}-ver-explicit-empty`;
    const gkF5Empty = this.#workerGatekeeper("workers-ver-explicit-empty", {
      userObjectId: userId, accountId: ids.accountId, scriptName: f5EmptyName, workerId: f5EmptyId, access: "edit",
    });
    let f5EmptyModernHits = 0;
    const wF5Empty = baseMockWorker(f5EmptyName, {
      workerId: f5EmptyId,
      settings: baseSet,
      versions: [],
      onGetVersions: (_ctx, isModern) => {
        if (!isModern) return cfOk({ items: [] });
        f5EmptyModernHits += 1;
        return cfOk([{ id: v2, number: 2, created_on: "2026-01-16T00:00:00Z" }]);
      },
    });
    const f5ExplicitEmpty = await withMockWorkers({ workers: [wF5Empty] }, async () => {
      const idsOut = (await openWorkerSession(gkF5Empty, new RecordingApprovalQueue(), (s) => s.listVersions())).map((v) => v.id);
      return { idsOut, modernHits: f5EmptyModernHits };
    });

    return { f1a, f1b, f2, f3Bad, f3Case, f4StageDisagree, f4ApplyDisagree, f5OmittedItems, f5ExplicitEmpty };
  }

  async runCreationAuthorityAndRollbackDisclosureScenario(
    legacyAdminUserId: string,
    editorUserId: string,
    observerAllowUserId: string,
    observerDenyUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const exports = this.ctx.exports as unknown as TestExports;
    const vendor = exports.TestVendor;
    const adminVerifier = exports.TestCloudflareVerifier({ props: { userObjectId: legacyAdminUserId } });
    const mkVerifier = (userObjectId: string) => exports.TestCloudflareVerifier({ props: { userObjectId } });
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (err) { return err instanceof Error ? err.message : String(err); }
    };

    // 1. Legacy unpinned connection reconnects to a different Workers Admin principal during applyCreation 401 retry
    const adminScopes = ["offline_access", "workers-scripts.metadata_read", "workers-scripts.edit", "workers-scripts.admin"];
    const accountUrl = workerAccountUrl(ids.accountId);
    const creationScriptName = `${ids.scriptName}-create-auth-swap`;
    const createdResource = await vendor.createResource(WORKER_SCRIPT_RESOURCE.id!, creationScriptName);
    const pendingFacet = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      "pending-worker-create-auth-swap",
      () => ({ class: createdResource.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
    );
    (createdResource as unknown as Disposable)[Symbol.dispose]?.();
    let createPostCalls = 0, reconnectDone = false;
    const createAuthSwapErr = await withMockFetch(
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/oauth2/token")) {
          return Response.json({
            access_token: reconnectDone ? "other-admin-refreshed-token" : "other-admin-token",
            refresh_token: "other-admin-rt",
            expires_in: 3600,
            scope: adminScopes.join(" "),
          });
        }
        if (url.endsWith("/client/v4/user")) {
          return Response.json({ success: true, errors: [], messages: [], result: { id: "cf-other-admin", email: "other-admin@example.com", verified: true } });
        }
        const method = (input instanceof Request ? input.method : init?.method ?? "GET").toUpperCase();
        if (url.includes(`/accounts/${ids.accountId}/workers/workers`) && method === "POST") {
          createPostCalls += 1;
          if (!reconnectDone) {
            const account = this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(legacyAdminUserId));
            const nonce = "create-auth-swap-nonce";
            await account.prepareReconnect(nonce, adminScopes);
            const flow = await account.beginOAuthFlow(nonce);
            const handoff = await account.acceptAuthCode("code-other-admin", flow!.oauthNonce);
            await account.commitReconnect(handoff!.ticket.replace(/^reconnect-/, ""));
            reconnectDone = true;
            return cfAuthError();
          }
          return cfOk({ id: "should-not-create", name: creationScriptName });
        }
        return cfNotFound();
      },
      async () => captureErr(() => pendingFacet.applyCreation(adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>, accountUrl)),
    );

    // 2. Full 100-version rollback window discloses displaced UUID and authorizes its legacy-version subresource before staging
    const v1 = "11111111-1111-4111-8111-111111111111";
    const oldestId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    const makeDeployable = (count: number) =>
      Array.from({ length: count }, (_, i) => ({
        id: i === 0 ? v1 : i === count - 1 ? oldestId : `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
        number: count - i,
      }));
    const rbWorkerId = "89898989-8989-4898-8989-898989899121";
    const rbScriptName = `${ids.scriptName}-rb-disclose`;
    const gkRb = this.#workerGatekeeper("workers-rb-disclose", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: rbScriptName, workerId: rbWorkerId, access: "edit",
    });
    const baseSettings = { compatibility_date: "2026-01-15", bindings: [] as unknown[] };
    const mkVersionDetail = (id: string, number: number) => ({
      id,
      number,
      main_module: "index.js",
      compatibility_date: "2026-01-15",
      bindings: [],
      resources: { bindings: [], script_runtime: { compatibility_date: "2026-01-15" } },
      modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
    });
    const mkRbWorker = (denyOldestForObserver: boolean) => baseMockWorker(rbScriptName, {
      workerId: rbWorkerId,
      settings: baseSettings,
      versions: [{ id: v1, number: 100, created_on: "2026-01-15T00:00:00Z" }],
      versionDetails: { [v1]: mkVersionDetail(v1, 100) },
      onGetVersions: (ctx, isModern) => {
        if (!isModern && (ctx.url.searchParams.get("deployable") === "true" || ctx.url.searchParams.get("per_page") !== "1")) return cfOk({ items: makeDeployable(100) });
        return undefined;
      },
      onGetVersion: (_ctx, vid, isModern) => {
        if (!isModern && vid === oldestId) {
          return denyOldestForObserver
            ? cfErr(403, "Forbidden displaced version", 10023)
            : cfOk({ id: oldestId, number: 1, main_module: "index.js", created_on: "2025-12-01T00:00:00Z" });
        }
        return undefined;
      },
    });
    const rbQueue = new RecordingApprovalQueue();
    const rbStageErr = await withMockWorkers({ workers: [mkRbWorker(false)] }, async () =>
      captureErr(() => openWorkerSession(gkRb, rbQueue, (s) => s.uploadVersion({
        compatibilityDate: "2026-01-15",
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("rb-full"); } };' }],
      }))),
    );
    const rbDescription = rbQueue.actions.at(-1)?.description;
    const stagingSubresources = [...(rbQueue.observations.at(-1)?.subresources ?? [])];
    const expectedDisplacedSubresource = `account/${ids.accountId}/worker/${rbWorkerId}/legacy-version-exact/${oldestId}`;
    const observerAllowed = await withMockWorkers({ workers: [mkRbWorker(false)] }, async () =>
      (await gkRb.verifyObserverAccess([{ id: "obs-allow", verifier: mkVerifier(observerAllowUserId) }], stagingSubresources)).allowedObserverIds,
    );
    const observerDenied = await withMockWorkers({ workers: [mkRbWorker(true)] }, async () =>
      (await gkRb.verifyObserverAccess([{ id: "obs-deny", verifier: mkVerifier(observerDenyUserId) }], stagingSubresources)).allowedObserverIds,
    );

    // 3. rollbackDeployment approval card renders typed Message field with descriptionIsComplete=true and sends annotations["workers/message"]
    const v2 = "22222222-2222-4222-8222-222222222222";
    const depWorkerId = "89898989-8989-4898-8989-898989899122";
    const depScriptName = `${ids.scriptName}-rb-message`;
    const gkDep = this.#workerGatekeeper("workers-rb-message", {
      userObjectId: editorUserId, accountId: ids.accountId, scriptName: depScriptName, workerId: depWorkerId, access: "edit",
    });
    const postedDeploymentBodies: unknown[] = [];
    const depWorker = baseMockWorker(depScriptName, {
      workerId: depWorkerId,
      settings: baseSettings,
      versions: [
        { id: v2, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: { [v2]: mkVersionDetail(v2, 2), [v1]: mkVersionDetail(v1, 1) },
      deployments: [
        { id: "dep-live", created_on: "2026-01-16T00:00:00Z", versions: [{ version_id: v2, percentage: 100 }] },
        { id: "dep-prev", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1, percentage: 100 }] },
      ],
      onPostDeployments: async (ctx) => {
        postedDeploymentBodies.push(await ctx.json());
        return cfOk({
          id: "33333333-3333-4333-8333-333333333333",
          created_on: "2026-01-16T01:00:00Z",
          versions: [{ version_id: v1, percentage: 100 }],
        });
      },
    });
    const rollbackMsgResult = await withMockWorkers({ workers: [depWorker] }, async () => {
      const qMsg = new RecordingApprovalQueue();
      await openWorkerSession(gkDep, qMsg, (s) => s.rollbackDeployment({ versionId: v1, message: "Revert canary after 5xx spike" }));
      const withMsgAction = qMsg.actions.at(-1)!;
      await gkDep.applyAction(withMsgAction.id, new RpcStub(new TestGitCache()));

      const qBlank = new RecordingApprovalQueue();
      await openWorkerSession(gkDep, qBlank, (s) => s.rollbackDeployment({ versionId: v1, message: "   " }));
      const blankMsgAction = qBlank.actions.at(-1)!;
      await gkDep.applyAction(blankMsgAction.id, new RpcStub(new TestGitCache()));

      return {
        withMsgComplete: withMsgAction.description.descriptionIsComplete !== false,
        withMsgFieldsJson: JSON.stringify(withMsgAction.description.fields ?? []),
        blankMsgFieldsJson: JSON.stringify(blankMsgAction.description.fields ?? []),
        postedDeploymentBodiesJson: JSON.stringify(postedDeploymentBodies),
      };
    });

    return {
      createAuthSwapErr,
      createPostCalls,
      rbStageErr,
      rbFieldsJson: JSON.stringify(rbDescription?.fields ?? []),
      stagingSubresources,
      expectedDisplacedSubresource,
      oldestId,
      observerAllowed,
      observerDenied,
      rollbackMsgResult,
    };
  }

  /**
   * Verifies:
   * 1. Modern first-rollout deployable versions fallback backs off page size on 1 MiB body_too_large
   *    and walks bounded pages for both listVersions({ deployable: true }) and deployVersion(),
   *    including server-clamped per_page with mid-walk page-2 body_too_large backoff.
   * 2. deleteScript approval card explicitly discloses permanent deletion of all versions and
   *    deployments with no version history to roll back to.
   */
  async runFirstRolloutBackoffAndDeleteCardScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const baseSettings = { compatibility_date: "2026-01-15", usage_model: "standard" };
    const mkId = (prefix: string, n: number) => `${prefix}0000-0000-4000-8000-${String(n).padStart(12, "0")}`;

    // 1a. 14 heavy versions (~120 KB each): 100/50/25/12 exceed 1 MiB; per_page=6 succeeds across 3 pages.
    const heavyWorkerId = "77777777-7777-4777-8777-777777777701";
    const heavyScript = `${ids.scriptName}-backoff-heavy`;
    const heavyPad = "a".repeat(120_000);
    const heavyVersions = Array.from({ length: 14 }, (_, i) => ({
      id: mkId("aaaa", 14 - i),
      number: 14 - i,
      created_on: `2026-01-15T00:00:${String(59 - i).padStart(2, "0")}Z`,
      large_payload: heavyPad,
    }));
    const heavyOldestId = heavyVersions.at(-1)!.id;
    const heavyRequests: Array<{ page: number; perPage: number }> = [];
    let heavyDeployPosts = 0;

    const heavyWorker = baseMockWorker(heavyScript, {
      workerId: heavyWorkerId,
      settings: baseSettings,
      versions: heavyVersions,
      versionDetails: Object.fromEntries(
        heavyVersions.map((v) => [
          v.id,
          { id: v.id, number: v.number, main_module: "index.js", created_on: v.created_on },
        ]),
      ),
      deployments: [],
      onGetDeployments: () => cfOk({ deployments: [] }),
      onPostDeployments: () => {
        heavyDeployPosts += 1;
        return cfOk({
          id: "44444444-4444-4444-8444-444444444444",
          created_on: "2026-01-16T00:00:00Z",
          versions: [{ version_id: heavyOldestId, percentage: 100 }],
        });
      },
      onGetVersions: (ctx, isModern) => {
        if (!isModern) return cfNotFound("legacy deployable versions 404 before first deploy");
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        heavyRequests.push({ page, perPage });
        const start = (page - 1) * perPage;
        const slice = heavyVersions.slice(start, start + perPage);
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: slice,
            result_info: {
              page,
              per_page: perPage,
              count: slice.length,
              total_count: heavyVersions.length,
              total_pages: Math.ceil(heavyVersions.length / perPage),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const gkHeavy = this.#workerGatekeeper("workers-backoff-heavy", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: heavyScript,
      workerId: heavyWorkerId,
      access: "admin",
    });

    // Also verify ordinary listVersions (default per_page=20 and explicit page=2) backs off on body_too_large,
    // and never-deployed Worker (deployed_on: null, 1+ uploaded version) with /settings 404 can stage and apply deleteScript.
    let preDeployDeleted = false;
    const preDeployWorker = baseMockWorker(`${heavyScript}-predeploy-del`, {
      workerId: "77777777-7777-4777-8777-777777777703",
      workerExtra: { deployed_on: null, tags: ["env:staging"] },
      settings: baseSettings,
      versions: [heavyVersions[0]!],
      versionDetails: { [heavyVersions[0]!.id]: { id: heavyVersions[0]!.id, number: heavyVersions[0]!.number, main_module: "index.js", created_on: heavyVersions[0]!.created_on } },
      deployments: [],
      onGetDeployments: () => cfNotFound("deployments 404 before first deploy"),
      onGetSettings: () => cfNotFound("legacy settings 404 before first deploy"),
      onDeleteScript: () => { preDeployDeleted = true; return cfOk(null); },
    });
    const gkPreDeploy = this.#workerGatekeeper("workers-predeploy-del", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: `${heavyScript}-predeploy-del`,
      workerId: "77777777-7777-4777-8777-777777777703",
      access: "admin",
    });

    const heavyResult = await withMockWorkers({ workers: [heavyWorker, preDeployWorker] }, async () => {
      const qOrdinary = new RecordingApprovalQueue();
      const ordinaryPage1 = await openWorkerSession(gkHeavy, qOrdinary, (s) => s.listVersions());
      const ordinaryPage1Requests = [...heavyRequests];
      heavyRequests.length = 0;

      const ordinaryPage2 = await openWorkerSession(gkHeavy, qOrdinary, (s) => s.listVersions({ page: 2, perPage: 6 }));
      const ordinaryPage2Requests = [...heavyRequests];
      heavyRequests.length = 0;

      const qPreDel = new RecordingApprovalQueue();
      const preDelReceipt = await openWorkerSession(gkPreDeploy, qPreDel, (s) => s.deleteScript());
      const preDelAction = qPreDel.actions.at(-1)!;
      await gkPreDeploy.applyAction(preDelAction.id, new RpcStub(new TestGitCache()));

      const qList = new RecordingApprovalQueue();
      let listDeployableErr: string | null = null;
      try {
        await openWorkerSession(gkHeavy, qList, (s) => s.listVersions({ deployable: true }));
      } catch (err) {
        listDeployableErr = err instanceof Error ? err.message : String(err);
      }
      heavyRequests.length = 0;

      const qDeploy = new RecordingApprovalQueue();
      const receipt = await openWorkerSession(gkHeavy, qDeploy, (s) =>
        s.deployVersion({ versions: [{ versionId: heavyOldestId, percentage: 100 }] }),
      );
      const deployRequests = [...heavyRequests];
      const deployAction = qDeploy.actions.at(-1)!;
      await gkHeavy.applyAction(deployAction.id, new RpcStub(new TestGitCache()));

      const qDelete = new RecordingApprovalQueue();
      await openWorkerSession(gkHeavy, qDelete, (s) => s.deleteScript());
      const deleteDesc = qDelete.actions.at(-1)!.description.description;

      return {
        ordinaryPage1Ids: ordinaryPage1.map((v) => v.id),
        ordinaryPage1RequestsJson: JSON.stringify(ordinaryPage1Requests),
        ordinaryPage2Ids: ordinaryPage2.map((v) => v.id),
        ordinaryPage2RequestsJson: JSON.stringify(ordinaryPage2Requests),
        preDeployDeleteStatus: preDelReceipt.status,
        preDeployDeleted,
        expectedIds: heavyVersions.map((v) => v.id),
        listDeployableErr,
        deployRequestsJson: JSON.stringify(deployRequests),
        deployStatus: receipt.status,
        heavyDeployPosts,
        deleteDesc,
      };
    });

    // 1b. Server-clamped per_page (100 -> 6 on page 1) + mid-walk page-2 body_too_large -> backoff to per_page=3 at page 3.
    const clampedWorkerId = "77777777-7777-4777-8777-777777777702";
    const clampedScript = `${ids.scriptName}-backoff-clamped`;
    const bigItemPad = "b".repeat(360_000);
    const clampedVersions = Array.from({ length: 10 }, (_, i) => ({
      id: mkId("bbbb", 10 - i),
      number: 10 - i,
      created_on: `2026-01-15T00:01:${String(59 - i).padStart(2, "0")}Z`,
      // Items 6..9 (on page 2 when per_page=6) together exceed 1 MiB, while 3 items stay < 1.1 MiB -> use 300 KB so 3 = 900 KB < 1 MiB and 4 = 1.2 MB > 1 MiB
      ...(i >= 6 ? { large_payload: bigItemPad.slice(0, 300_000) } : {}),
    }));
    const clampedRequests: Array<{ page: number; perPage: number }> = [];

    const clampedWorker = baseMockWorker(clampedScript, {
      workerId: clampedWorkerId,
      settings: baseSettings,
      versions: clampedVersions,
      versionDetails: Object.fromEntries(clampedVersions.map((v) => [v.id, { id: v.id, number: v.number, main_module: "index.js", created_on: v.created_on }])),
      deployments: [],
      onGetDeployments: () => cfOk({ deployments: [] }),
      onGetVersions: (ctx, isModern) => {
        if (!isModern) return cfNotFound("legacy deployable versions 404 before first deploy");
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const requestedPerPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        clampedRequests.push({ page, perPage: requestedPerPage });
        const effectivePerPage = Math.min(requestedPerPage, 6);
        const start = (page - 1) * effectivePerPage;
        const slice = clampedVersions.slice(start, start + effectivePerPage);
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: slice,
            result_info: {
              page,
              per_page: effectivePerPage,
              count: slice.length,
              total_count: clampedVersions.length,
              total_pages: Math.ceil(clampedVersions.length / effectivePerPage),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });

    const gkClamped = this.#workerGatekeeper("workers-backoff-clamped", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: clampedScript,
      workerId: clampedWorkerId,
      access: "admin",
    });

    const clampedResult = await withMockWorkers({ workers: [clampedWorker] }, async () => {
      const q = new RecordingApprovalQueue();
      const receipt = await openWorkerSession(gkClamped, q, (s) =>
        s.deployVersion({ versions: [{ versionId: clampedVersions.at(-1)!.id, percentage: 100 }] }),
      );
      return {
        deployStatus: receipt.status,
        clampedRequestsJson: JSON.stringify(clampedRequests),
      };
    });

    // 1c. Server caps page size AND omits `result_info` metadata completely,
    // plus mid-walk `body_too_large` on page 2 -> must NOT stop after page 1 and must list + deploy later-page version
    const omittedScript = `${ids.scriptName}-omitted-meta`;
    const omittedWorkerId = "88888888-8888-4888-8888-888888888802";
    // Items 0..3 are small (page 1 succeeds with 4 items < requested 100 and NO result_info);
    // items 4..9 are large (page 2 at per_page=4 hits body_too_large -> backs off to per_page=2 at page 3)
    const omittedVersions = Array.from({ length: 10 }, (_, i) => ({
      id: mkId("cccc", 10 - i),
      number: 10 - i,
      created_on: `2026-01-15T00:02:${String(59 - i).padStart(2, "0")}Z`,
      ...(i >= 4 ? { big_item: bigItemPad } : {}),
    }));
    const omittedOldestId = omittedVersions.at(-1)!.id;
    const omittedRequests: Array<{ page: number; perPage: number }> = [];
    let omittedDeployPosts = 0;
    const omittedWorker = baseMockWorker(omittedScript, {
      workerId: omittedWorkerId,
      settings: baseSettings,
      versions: omittedVersions,
      versionDetails: Object.fromEntries(
        omittedVersions.map((v) => [
          v.id,
          { id: v.id, number: v.number, main_module: "index.js", created_on: v.created_on },
        ]),
      ),
      deployments: [],
      onGetDeployments: () => cfOk({ deployments: [] }),
      onPostDeployments: () => {
        omittedDeployPosts += 1;
        return cfOk({ id: "66666666-6666-4666-8666-666666666666", versions: [{ version_id: omittedOldestId, percentage: 100 }] });
      },
      onGetVersions: (ctx, isModern) => {
        if (!isModern) return cfNotFound("legacy deployable versions 404 before first deploy");
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const requestedPerPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        omittedRequests.push({ page, perPage: requestedPerPage });
        const effectivePerPage = Math.min(requestedPerPage, 4);
        const start = (page - 1) * effectivePerPage;
        const slice = omittedVersions.slice(start, start + effectivePerPage);
        // Intentionally omit `result_info` completely (optional per OpenAPI spec)
        // Page 2 at per_page=4 exceeds 1 MiB (4 * 300 KB > 1 MiB) -> triggers body_too_large mid-walk!
        return new Response(
          JSON.stringify({ success: true, errors: [], messages: [], result: slice }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gkOmitted = this.#workerGatekeeper("workers-backoff-omitted-meta", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: omittedScript,
      workerId: omittedWorkerId,
      access: "admin",
    });
    const omittedResult = await withMockWorkers({ workers: [omittedWorker] }, async () => {
      const qDeploy = new RecordingApprovalQueue();
      const receipt = await openWorkerSession(gkOmitted, qDeploy, (s) =>
        s.deployVersion({ versions: [{ versionId: omittedOldestId, percentage: 100 }] }),
      );
      const deployReqs = [...omittedRequests];
      await gkOmitted.applyAction(qDeploy.actions.at(-1)!.id, new RpcStub(new TestGitCache()) as unknown as GitCache);
      return {
        deployRequestsJson: JSON.stringify(deployReqs),
        deployStatus: receipt.status,
        omittedDeployPosts,
      };
    });

    // 1d. Provider caps per_page at 3 while caller requests perPage=10 across pages 1..3 (no body_too_large):
    // listVersions must stitch sub-pages cleanly with zero skipped entries.
    const cappedListWorkerId = "88888888-8888-4888-8888-888888888803";
    const cappedListScript = `${ids.scriptName}-capped-list`;
    const cappedListVersions = Array.from({ length: 22 }, (_, i) => ({
      id: mkId("dddd", 22 - i),
      number: 22 - i,
      created_on: `2026-01-15T00:00:${String(22 - i).padStart(2, "0")}Z`,
    }));
    const cappedListWorker = baseMockWorker(cappedListScript, {
      workerId: cappedListWorkerId,
      settings: baseSettings,
      versions: cappedListVersions,
      versionDetails: Object.fromEntries(
        cappedListVersions.map((v) => [
          v.id,
          { id: v.id, number: v.number, main_module: "index.js", created_on: v.created_on },
        ]),
      ),
      deployments: [{ id: "77777777-7777-4777-8777-777777777777", versions: [{ version_id: cappedListVersions[0]!.id, percentage: 100 }] }],
      onGetVersions: (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const requestedPerPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const effectivePerPage = Math.min(requestedPerPage, 3);
        const start = (page - 1) * effectivePerPage;
        const slice = cappedListVersions.slice(start, start + effectivePerPage);
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: isModern ? slice : { items: slice },
            result_info: {
              page,
              per_page: effectivePerPage,
              count: slice.length,
              total_count: cappedListVersions.length,
              total_pages: Math.ceil(cappedListVersions.length / effectivePerPage),
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gkCappedList = this.#workerGatekeeper("workers-capped-list", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: cappedListScript,
      workerId: cappedListWorkerId,
      access: "read",
    });
    const cappedListResult = await withMockWorkers({ workers: [cappedListWorker] }, async () => {
      const qList = new RecordingApprovalQueue();
      return openWorkerSession(gkCappedList, qList, async (s) => {
        const p1 = await s.listVersions({ page: 1, perPage: 10 });
        const p2 = await s.listVersions({ page: 2, perPage: 10 });
        const p3 = await s.listVersions({ page: 3, perPage: 10 });
        return {
          p1Ids: p1.map((v) => v.id),
          p2Ids: p2.map((v) => v.id),
          p3Ids: p3.map((v) => v.id),
          expectedIds: cappedListVersions.map((v) => v.id),
        };
      });
    });

    // 1e. Short upstream page 1 followed by full pages ([8, 20, 20], per_page: 20, total_pages: 3, total_count: 48):
    // page 1 stitches, complete page 2 takes direct-read path, mismatched page 3 falls back to stitching.
    const shortFirstWorkerId = "88888888-8888-4888-8888-888888888804";
    const shortFirstScript = `${ids.scriptName}-short-first-list`;
    const shortFirstVersions = Array.from({ length: 48 }, (_, i) => ({
      id: mkId("eeee", 48 - i),
      number: 48 - i,
      created_on: `2026-01-15T00:00:${String(48 - i).padStart(2, "0")}Z`,
    }));
    const shortFirstPages = [
      shortFirstVersions.slice(0, 8),
      shortFirstVersions.slice(8, 28),
      shortFirstVersions.slice(28, 48),
    ];
    const shortFirstWorker = baseMockWorker(shortFirstScript, {
      workerId: shortFirstWorkerId,
      settings: baseSettings,
      versions: shortFirstVersions,
      versionDetails: Object.fromEntries(
        shortFirstVersions.map((v) => [
          v.id,
          { id: v.id, number: v.number, main_module: "index.js", created_on: v.created_on },
        ]),
      ),
      deployments: [{ id: "77777777-7777-4777-8777-777777777778", versions: [{ version_id: shortFirstVersions[0]!.id, percentage: 100 }] }],
      onGetVersions: (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const slice = shortFirstPages[page - 1] ?? [];
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: isModern ? slice : { items: slice },
            result_info: { page, per_page: 20, count: slice.length, total_count: 48, total_pages: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gkShortFirst = this.#workerGatekeeper("workers-short-first-list", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: shortFirstScript,
      workerId: shortFirstWorkerId,
      access: "read",
    });
    const shortFirstListResult = await withMockWorkers({ workers: [shortFirstWorker] }, async () => {
      const qList = new RecordingApprovalQueue();
      return openWorkerSession(gkShortFirst, qList, async (s) => {
        const p1 = await s.listVersions({ page: 1, perPage: 20 });
        const p2 = await s.listVersions({ page: 2, perPage: 20 });
        const p3 = await s.listVersions({ page: 3, perPage: 20 });
        return {
          p1Ids: p1.map((v) => v.id),
          p2Ids: p2.map((v) => v.id),
          p3Ids: p3.map((v) => v.id),
          expectedIds: shortFirstVersions.map((v) => v.id),
        };
      });
    });

    // 1f. Short non-final pages in collectVersionsWindow ([2, 2, 2], per_page: 5, total_pages: 3, total_count: 6):
    // listVersions({ deployable: true }) and deployVersion must accept the complete 6-version window instead of rejecting.
    const shortWindowWorkerId = "88888888-8888-4888-8888-888888888805";
    const shortWindowScript = `${ids.scriptName}-short-window`;
    const shortWindowVersions = Array.from({ length: 6 }, (_, i) => ({
      id: mkId("ffff", 6 - i),
      number: 6 - i,
      created_on: `2026-01-15T00:00:${String(6 - i).padStart(2, "0")}Z`,
    }));
    const shortWindowOldestId = shortWindowVersions.at(-1)!.id;
    const shortWindowPages = [
      shortWindowVersions.slice(0, 2),
      shortWindowVersions.slice(2, 4),
      shortWindowVersions.slice(4, 6),
    ];
    let shortWindowDeployPosts = 0;
    const shortWindowWorker = baseMockWorker(shortWindowScript, {
      workerId: shortWindowWorkerId,
      settings: baseSettings,
      versions: shortWindowVersions,
      versionDetails: Object.fromEntries(
        shortWindowVersions.map((v) => [
          v.id,
          { id: v.id, number: v.number, main_module: "index.js", created_on: v.created_on },
        ]),
      ),
      deployments: [{ id: "77777777-7777-4777-8777-777777777779", versions: [{ version_id: shortWindowVersions[0]!.id, percentage: 100 }] }],
      onPostDeployments: () => {
        shortWindowDeployPosts += 1;
        return cfOk({ id: "77777777-7777-4777-8777-777777777780", versions: [{ version_id: shortWindowOldestId, percentage: 100 }] });
      },
      onGetVersions: (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const slice = shortWindowPages[page - 1] ?? [];
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: isModern ? slice : { items: slice },
            result_info: { page, per_page: 5, count: slice.length, total_count: 6, total_pages: 3 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      },
    });
    const gkShortWindow = this.#workerGatekeeper("workers-short-window", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: shortWindowScript,
      workerId: shortWindowWorkerId,
      access: "admin",
    });
    const shortWindowResult = await withMockWorkers({ workers: [shortWindowWorker] }, async () => {
      const qList = new RecordingApprovalQueue();
      const listed = await openWorkerSession(gkShortWindow, qList, (s) =>
        s.listVersions({ deployable: true }),
      );
      const qDeploy = new RecordingApprovalQueue();
      const receipt = await openWorkerSession(gkShortWindow, qDeploy, (s) =>
        s.deployVersion({ versions: [{ versionId: shortWindowOldestId, percentage: 100 }] }),
      );
      await gkShortWindow.applyAction(qDeploy.actions.at(-1)!.id, new RpcStub(new TestGitCache()) as unknown as GitCache);
      return {
        listedIds: listed.map((v) => v.id),
        expectedIds: shortWindowVersions.map((v) => v.id),
        deployStatus: receipt.status,
        shortWindowDeployPosts,
      };
    });

    return { heavyResult, clampedResult, omittedResult, cappedListResult, shortFirstListResult, shortWindowResult };
  }

  /**
   * Verifies that setSubdomain:
   * 1. Captures active deployment identity when enabling workers.dev routing and fails closed
   *    at apply time if a rollback or traffic split changes the active deployment (even when
   *    latest uploaded version and subdomain flags remain unchanged), and fails closed at staging
   *    when active deployment state cannot be verified.
   * 2. Rejects Worker names that cannot serve on workers.dev (underscores, >63 chars) before
   *    queuing an approval card for enablement, while still permitting disablement.
   */
  async runSetSubdomainDeploymentAndNameGuardScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const V1 = "11111111-1111-4111-8111-111111111111";
    const V2 = "22222222-2222-4222-8222-222222222222";
    const DEP_1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
    const DEP_2 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa2";
    const baseSettings = { compatibility_date: "2026-01-15", bindings: [] };
    const versions = [
      { id: V2, number: 2, created_on: "2026-01-15T01:00:00Z" },
      { id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" },
    ];
    const versionDetails = {
      [V2]: { id: V2, number: 2, main_module: "index.js", created_on: "2026-01-15T01:00:00Z" },
      [V1]: { id: V1, number: 1, main_module: "index.js", created_on: "2026-01-15T00:00:00Z" },
    };

    // 1a. Active deployment changes between setSubdomain staging and apply while latest version & subdomain flags stay identical
    const driftName = `${ids.scriptName}-sub-drift`;
    const driftWorkerId = "88888888-8888-4888-8888-888888888901";
    let activeDeployment: { id: string; versions: Array<{ version_id: string; percentage: number }> } = {
      id: DEP_1,
      versions: [{ version_id: V1, percentage: 100 }],
    };
    let driftSubdomainPosts = 0;
    let failDeploymentsRead = false;
    const driftWorker = baseMockWorker(driftName, {
      workerId: driftWorkerId,
      subdomain: { enabled: false, previews_enabled: false },
      settings: baseSettings,
      versions,
      versionDetails,
      onGetDeployments: () => {
        if (failDeploymentsRead) return cfNotFound("deployments endpoint unavailable");
        return cfOk({ deployments: [activeDeployment] });
      },
      onPostSubdomain: () => {
        driftSubdomainPosts += 1;
        return cfOk({ enabled: true, previews_enabled: false });
      },
    });
    const gkDrift = this.#workerGatekeeper("workers-sub-drift", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: driftName,
      workerId: driftWorkerId,
      access: "admin",
    });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

    const driftResult = await withMockWorkers({ workers: [driftWorker] }, async () => {
      // Unreadable deployments fails closed at staging for enabled: true
      failDeploymentsRead = true;
      const qUnverified = new RecordingApprovalQueue();
      let unverifiedErr: string | null = null;
      try {
        await openWorkerSession(gkDrift, qUnverified, (s) =>
          s.setSubdomain({ enabled: true, previewsEnabled: false }),
        );
      } catch (err) {
        unverifiedErr = err instanceof Error ? err.message : String(err);
      }
      failDeploymentsRead = false;

      // Stage enablement while active deployment is DEP_1 (V1 100%); latest uploaded version is V2
      const qDrift = new RecordingApprovalQueue();
      await openWorkerSession(gkDrift, qDrift, (s) =>
        s.setSubdomain({ enabled: true, previewsEnabled: false }),
      );
      const driftActionId = qDrift.actions.at(-1)!.id;

      // Rollback / traffic split changes active deployment to DEP_2 without touching V2 or subdomain flags
      activeDeployment = {
        id: DEP_2,
        versions: [
          { version_id: V1, percentage: 50 },
          { version_id: V2, percentage: 50 },
        ],
      };

      let driftApplyErr: string | null = null;
      try {
        await gkDrift.applyAction(driftActionId, gitCache);
      } catch (err) {
        driftApplyErr = err instanceof Error ? err.message : String(err);
      }

      // Re-staging against DEP_2 and applying with unchanged active deployment succeeds
      const qStable = new RecordingApprovalQueue();
      await openWorkerSession(gkDrift, qStable, (s) =>
        s.setSubdomain({ enabled: true, previewsEnabled: false }),
      );
      await gkDrift.applyAction(qStable.actions.at(-1)!.id, gitCache);

      // Disabling routing works even if active deployment changes before apply
      const qDisable = new RecordingApprovalQueue();
      await openWorkerSession(gkDrift, qDisable, (s) =>
        s.setSubdomain({ enabled: false, previewsEnabled: false }),
      );
      activeDeployment = {
        id: DEP_1,
        versions: [{ version_id: V1, percentage: 100 }],
      };
      await gkDrift.applyAction(qDisable.actions.at(-1)!.id, gitCache);

      return {
        unverifiedErr,
        unverifiedQueued: qUnverified.actions.length,
        driftApplyErr,
        driftSubdomainPosts,
      };
    });

    // 2. Worker names ineligible for workers.dev (e.g. underscore or >63 chars) are rejected before queuing
    const underscoreName = "reports_internal";
    const underscoreWorkerId = "88888888-8888-4888-8888-888888888902";
    let underscoreSubdomainPosts = 0;
    const underscoreWorker = baseMockWorker(underscoreName, {
      workerId: underscoreWorkerId,
      subdomain: { enabled: false, previews_enabled: false },
      settings: baseSettings,
      versions,
      versionDetails,
      deployments: [{ id: DEP_1, versions: [{ version_id: V1, percentage: 100 }] }],
      onPostSubdomain: () => {
        underscoreSubdomainPosts += 1;
        return cfOk({ enabled: false, previews_enabled: false });
      },
    });
    const gkUnderscore = this.#workerGatekeeper("workers-sub-underscore", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: underscoreName,
      workerId: underscoreWorkerId,
      access: "admin",
    });

    const nameResult = await withMockWorkers({ workers: [underscoreWorker] }, async () => {
      const qEnable = new RecordingApprovalQueue();
      let enableErr: string | null = null;
      try {
        await openWorkerSession(gkUnderscore, qEnable, (s) =>
          s.setSubdomain({ enabled: true, previewsEnabled: false }),
        );
      } catch (err) {
        enableErr = err instanceof Error ? err.message : String(err);
      }

      // Disabling subdomain on an underscore-named Worker is still allowed
      const qDisable = new RecordingApprovalQueue();
      await openWorkerSession(gkUnderscore, qDisable, (s) =>
        s.setSubdomain({ enabled: false, previewsEnabled: false }),
      );
      await gkUnderscore.applyAction(qDisable.actions.at(-1)!.id, gitCache);

      return {
        enableErr,
        enableQueued: qEnable.actions.length,
        disableQueued: qDisable.actions.length,
        underscoreSubdomainPosts,
      };
    });

    return { driftResult, nameResult };
  }

  async runPr7Review4SettingsAndAssetsScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ): Promise<{
    scriptVersionBindingsJson: string;
    scriptVersionSubresources: string[];
    modernBindingsJson: string;
    modernScriptVersionCalls: number;
    modernSubresources: string[];
    unavailableBindingsErr: string | null;
    unknownAttachErr: string | null;
    unknownAttachQueued: number;
    assetProof: Record<string, { keepAssets: boolean | null; autoApprovable: boolean }>;
    unknownCodeOnlyKeepAssets: boolean | null;
    staleSettingsAttachErr: string | null;
    staleSettingsAttachQueued: number;
  }> {
    const gitCache = new RpcStub(new TestGitCache());
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const V1 = "91919191-9191-4919-8919-919191919101";
    const V2 = "91919191-9191-4919-8919-919191919102";
    const V3 = "91919191-9191-4919-8919-919191919103";
    const DEP_1 = "92929292-9292-4929-8929-929292929201";

    // Finding 2a: /settings 404 + modern active version omits bindings -> scripts version supplies bindings and is authorized in subresources
    const f2aName = `${ids.scriptName}-f2a-script-version-bindings`;
    const f2aId = "93939393-9393-4939-8939-939393939301";
    const f2aWorker = baseMockWorker(f2aName, {
      workerId: f2aId,
      versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: DEP_1, versions: [{ version_id: V1, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("settings 404"),
      onGetVersion: (_ctx, _vid, isModern) =>
        isModern
          ? cfOk({ id: V1, number: 1, compatibility_date: "2026-01-20", compatibility_flags: ["nodejs_compat"] })
          : cfOk({
              id: V1,
              number: 1,
              resources: { bindings: [{ name: "SCRIPT_KV", type: "kv_namespace" }] },
            }),
    });
    const gkF2a = this.#workerGatekeeper("workers-f2a-script-version-bindings", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: f2aName,
      workerId: f2aId,
      access: "admin",
    });
    const f2a = await withMockWorkers({ workers: [f2aWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const settings = await openWorkerSession(gkF2a, queue, (s) => s.getSettings());
      return {
        bindingsJson: JSON.stringify(settings.bindings),
        subresources: [...(queue.observations.at(-1)?.subresources ?? [])],
      };
    });

    // Finding 2b: /settings 404 + modern active version includes verified bindings -> no scripts version read or secondary subresource
    const f2bName = `${ids.scriptName}-f2b-modern-bindings`;
    const f2bId = "93939393-9393-4939-8939-939393939302";
    let modernScriptVersionCalls = 0;
    const f2bWorker = baseMockWorker(f2bName, {
      workerId: f2bId,
      versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: DEP_1, versions: [{ version_id: V1, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("settings 404"),
      onGetVersion: (_ctx, _vid, isModern) => {
        if (!isModern) {
          modernScriptVersionCalls += 1;
          return cfNotFound("scripts version should not be called");
        }
        return cfOk({
          id: V1,
          number: 1,
          compatibility_date: "2026-01-20",
          bindings: [{ name: "MOD_KV", type: "kv_namespace" }],
        });
      },
    });
    const gkF2b = this.#workerGatekeeper("workers-f2b-modern-bindings", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: f2bName,
      workerId: f2bId,
      access: "admin",
    });
    const f2b = await withMockWorkers({ workers: [f2bWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      const settings = await openWorkerSession(gkF2b, queue, (s) => s.getSettings());
      return {
        bindingsJson: JSON.stringify(settings.bindings),
        subresources: [...(queue.observations.at(-1)?.subresources ?? [])],
      };
    });

    // Finding 2c: /settings 404 + modern omits bindings + scripts version 404 -> throws instead of returning bindings: []
    const f2cName = `${ids.scriptName}-f2c-unavailable-bindings`;
    const f2cId = "93939393-9393-4939-8939-939393939303";
    const f2cWorker = baseMockWorker(f2cName, {
      workerId: f2cId,
      versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: DEP_1, versions: [{ version_id: V1, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("settings 404"),
      onGetVersion: (_ctx, _vid, isModern) =>
        isModern
          ? cfOk({ id: V1, number: 1, compatibility_date: "2026-01-20" })
          : cfNotFound("scripts version 404"),
    });
    const gkF2c = this.#workerGatekeeper("workers-f2c-unavailable-bindings", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: f2cName,
      workerId: f2cId,
      access: "admin",
    });
    const unavailableBindingsErr = await withMockWorkers({ workers: [f2cWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await captureErr(() => openWorkerSession(gkF2c, queue, (s) => s.getSettings()));
    });

    // Finding 3a: unknown asset inventory rejects new explicit assets binding while code-only upload still sends keep_assets: true
    const f3aName = `${ids.scriptName}-f3a-unknown-assets`;
    const f3aId = "93939393-9393-4939-8939-939393939304";
    let unknownCodeOnlyKeepAssets: boolean | null = null;
    const f3aWorker = baseMockWorker(f3aName, {
      hasAssets: true,
      workerId: f3aId,
      versions: [{ id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: DEP_1, versions: [{ version_id: V1, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("settings 404"),
      onGetVersion: (_ctx, _vid, isModern) =>
        isModern
          ? cfOk({
              id: V1,
              number: 1,
              compatibility_date: "2026-01-20",
              usage_model: "standard",
              modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
            })
          : cfNotFound("scripts version 404"),
      onPostVersions: async (ctx) => {
        const parsed = await readMockVersionUpload(ctx);
        unknownCodeOnlyKeepAssets = typeof parsed.metadata.keep_assets === "boolean" ? parsed.metadata.keep_assets : null;
        return cfOk({ id: V2, number: 2 });
      },
    });
    const gkF3a = this.#workerGatekeeper("workers-f3a-unknown-assets", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: f3aName,
      workerId: f3aId,
      access: "admin",
    });
    const f3a = await withMockWorkers({ workers: [f3aWorker] }, async () => {
      const qAttach = new RecordingApprovalQueue();
      const attachErr = await captureErr(() =>
        openWorkerSession(gkF3a, qAttach, (s) =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
            keepBindings: false,
            bindings: [{ name: "ASSETS", type: "assets" }],
          }),
        ),
      );
      const qCode = new RecordingApprovalQueue();
      await openWorkerSession(gkF3a, qCode, (s) =>
        s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
          keepBindings: false,
          bindings: [],
        }),
      );
      await gkF3a.applyAction(qCode.actions.at(-1)!.id, gitCache);
      return { attachErr, attachQueued: qAttach.actions.length };
    });

    // Finding 3c: a version that omits `assets` proves absence only through `has_assets: false` on the sole deployment
    const assetProof: Record<string, { keepAssets: boolean | null; autoApprovable: boolean }> = {};
    for (const [label, hasAssets, v2Percentage] of [["absent", false, 100], ["unbound", true, 100], ["split", false, 10], ["unlisted", false, 100], ["rollback", false, 100]] as const) {
      const scriptName = `${ids.scriptName}-f3c-${label}`, workerId = `93939393-9393-4939-8939-9393939394${v2Percentage === 10 ? "10" : label === "absent" ? "11" : label === "unbound" ? "12" : label === "unlisted" ? "13" : "14"}`;
      let keepAssets: boolean | null = null;
      const worker = baseMockWorker(scriptName, {
        workerId,
        hasAssets,
        settings: { compatibility_date: "2026-01-20", usage_model: "standard", bindings: [] },
        secrets: [],
        versions: [{ id: V2, number: 2, created_on: "2026-01-20T00:00:00Z" }, { id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
        versionDetails: {
          [V2]: { id: V2, number: 2, compatibility_date: "2026-01-20", usage_model: "standard", bindings: [] },
          [V1]: { id: V1, number: 1, compatibility_date: "2026-01-20", usage_model: "standard", bindings: [] },
        },
        deployments: [{ id: DEP_1, created_on: "2026-01-20T00:00:00Z", versions: [{ version_id: V2, percentage: v2Percentage }, ...(v2Percentage === 100 ? [] : [{ version_id: V1, percentage: 100 - v2Percentage }])] }],
        onPostVersions: async (ctx) => {
          const sent = (await readMockVersionUpload(ctx)).metadata.keep_assets;
          keepAssets = typeof sent === "boolean" ? sent : null;
          return cfOk({ id: V3, number: 3 });
        },
      });
      const gk = this.#workerGatekeeper(`workers-f3c-${label}`, { userObjectId: adminUserId, accountId: ids.accountId, scriptName, workerId, access: "admin" });
      const before = (ctx: { pathname: string }) => {
        if (!ctx.pathname.endsWith("/workers/scripts")) return undefined;
        // The flag then describes V1, although the first deployment read named V2.
        if (label === "rollback") worker.deployments = [{ id: "dep-rollback", created_on: "2026-01-21T00:00:00Z", versions: [{ version_id: V1, percentage: 100 }] }];
        return label === "unlisted" ? cfErr(403, "Forbidden") : undefined;
      };
      assetProof[label] = await withMockWorkers({ workers: [worker], before }, async () => {
        const queue = new RecordingApprovalQueue();
        await openWorkerSession(gk, queue, (s) => s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default 'v3';" }] }));
        const action = queue.actions.at(-1)!;
        await gk.applyAction(action.id, gitCache);
        return { keepAssets, autoApprovable: action.description.autoApprovable };
      });
    }

    // Finding 3b: stale /settings from older deployed V1 (with assets) must not allow explicit assets binding on newer latest V2 (without assets)
    const f3bName = `${ids.scriptName}-f3b-stale-settings-assets`;
    const f3bId = "93939393-9393-4939-8939-939393939305";
    const f3bWorker = baseMockWorker(f3bName, {
      workerId: f3bId,
      settings: {
        compatibility_date: "2026-01-15",
        assets: { config: { html_handling: "auto-trailing-slash" } },
        bindings: [{ name: "ASSETS", type: "assets" }],
      },
      versions: [
        { id: V2, number: 2, created_on: "2026-01-20T00:00:00Z" },
        { id: V1, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [V2]: {
          id: V2,
          number: 2,
          compatibility_date: "2026-01-20",
          usage_model: "standard",
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v2';") }],
        },
        [V1]: {
          id: V1,
          number: 1,
          compatibility_date: "2026-01-15",
          usage_model: "standard",
          assets: { config: { html_handling: "auto-trailing-slash" } },
          bindings: [{ name: "ASSETS", type: "assets" }],
        },
      },
      deployments: [{ id: DEP_1, versions: [{ version_id: V1, percentage: 100 }] }],
      onPostVersions: () => cfOk({ id: V3, number: 3 }),
    });
    const gkF3b = this.#workerGatekeeper("workers-f3b-stale-settings-assets", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: f3bName,
      workerId: f3bId,
      access: "admin",
    });
    const f3b = await withMockWorkers({ workers: [f3bWorker] }, async () => {
      const qStale = new RecordingApprovalQueue();
      const staleErr = await captureErr(() =>
        openWorkerSession(gkF3b, qStale, (s) =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v3';" }],
            bindings: [{ name: "ASSETS", type: "assets" }],
          }),
        ),
      );
      return { staleErr, staleQueued: qStale.actions.length };
    });

    return {
      scriptVersionBindingsJson: f2a.bindingsJson,
      scriptVersionSubresources: f2a.subresources,
      modernBindingsJson: f2b.bindingsJson,
      modernScriptVersionCalls,
      modernSubresources: f2b.subresources,
      unavailableBindingsErr,
      unknownAttachErr: f3a.attachErr,
      unknownAttachQueued: f3a.attachQueued,
      assetProof,
      unknownCodeOnlyKeepAssets,
      staleSettingsAttachErr: f3b.staleErr,
      staleSettingsAttachQueued: f3b.staleQueued,
    };
  }

  /**
   * Regression scenarios for mixed-inventory rollback displacement filtering during pending uploads
   * (including modern-only first-rollout fallback) and `getScriptContent` oversized sourcemaps fallback.
   */
  async runRollbackDisplacementAndSourcemapFallbackScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const makeVersions = (prefix: string) =>
      Array.from({ length: 100 }, (_, i) => {
        const num = 100 - i;
        return {
          id: `${prefix}-0000-4000-8000-${String(num).padStart(12, "0")}`,
          number: num,
          created_on: `2026-01-20T00:${String(Math.floor(num / 60)).padStart(2, "0")}:${String(num % 60).padStart(2, "0")}Z`,
        };
      });

    // 1a. Mixed inventory: 1 newer ineligible (v100) + 99 deployable (v99..v1) -> upload displaces v1
    const mixedNewerVersions = makeVersions("a1a1a1a1");
    const mixedNewerDeployable = mixedNewerVersions.slice(1); // v99..v1 (99 deployable)
    const mixedNewerDisplaced = mixedNewerVersions[99]!.id; // v1
    const mixedNewerRetained = mixedNewerVersions[98]!.id; // v2
    const mixedNewerId = "a1a1a1a1-1111-4111-8111-111111111111";
    const mixedNewerName = `${ids.scriptName}-mixed-newer-ineligible`;
    const mixedNewerWorker = baseMockWorker(mixedNewerName, {
      workerId: mixedNewerId,
      settings: { compatibility_date: "2026-01-20", bindings: [] },
      versions: mixedNewerVersions,
      versionDetails: {
        [mixedNewerVersions[0]!.id]: { id: mixedNewerVersions[0]!.id, number: 100, compatibility_date: "2026-01-20", bindings: [] },
        [mixedNewerRetained]: { id: mixedNewerRetained, number: 2, compatibility_date: "2026-01-20", bindings: [] },
      },
      deployments: [{ id: "dep-mixed-newer", versions: [{ version_id: mixedNewerRetained, percentage: 100 }] }],
      onGetVersions: (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const list = !isModern && ctx.url.searchParams.get("deployable") === "true" ? mixedNewerDeployable : mixedNewerVersions;
        const start = (page - 1) * perPage;
        return cfOk({ items: list.slice(start, start + perPage) });
      },
    });
    const gkMixedNewer = this.#workerGatekeeper("workers-mixed-newer-ineligible", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: mixedNewerName,
      workerId: mixedNewerId,
      access: "edit",
    });
    const mixedNewer = await withMockWorkers({ workers: [mixedNewerWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkMixedNewer, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const deployableList = await s.listVersions({ deployable: true });
        const displacedErr = await captureErr(() =>
          s.deployVersion({
            versions: [
              { versionId: up.versionId, percentage: 50 },
              { versionId: mixedNewerDisplaced, percentage: 50 },
            ],
          }),
        );
        const retainedDeploy = await s.deployVersion({
          versions: [
            { versionId: up.versionId, percentage: 50 },
            { versionId: mixedNewerRetained, percentage: 50 },
          ],
        });
        return {
          deployableIds: deployableList.map((v) => v.id),
          displacedId: mixedNewerDisplaced,
          retainedId: mixedNewerRetained,
          displacedErr,
          retainedStatus: retainedDeploy.status,
        };
      });
    });

    // 1b. Mixed inventory: 99 deployable (v100..v2) + 1 older ineligible (v1 at slot 100) -> v2 stays deployable
    const mixedOlderVersions = makeVersions("b2b2b2b2");
    const mixedOlderDeployable = mixedOlderVersions.slice(0, 99); // v100..v2
    const mixedOlderRetained = mixedOlderVersions[98]!.id; // v2
    const mixedOlderId = "b2b2b2b2-2222-4222-8222-222222222222";
    const mixedOlderName = `${ids.scriptName}-mixed-older-ineligible`;
    const mixedOlderWorker = baseMockWorker(mixedOlderName, {
      workerId: mixedOlderId,
      settings: { compatibility_date: "2026-01-20", bindings: [] },
      versions: mixedOlderVersions,
      versionDetails: {
        [mixedOlderVersions[0]!.id]: { id: mixedOlderVersions[0]!.id, number: 100, compatibility_date: "2026-01-20", bindings: [] },
        [mixedOlderRetained]: { id: mixedOlderRetained, number: 2, compatibility_date: "2026-01-20", bindings: [] },
      },
      deployments: [{ id: "dep-mixed-older", versions: [{ version_id: mixedOlderRetained, percentage: 100 }] }],
      onGetVersions: (ctx, isModern) => {
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const list = !isModern && ctx.url.searchParams.get("deployable") === "true" ? mixedOlderDeployable : mixedOlderVersions;
        const start = (page - 1) * perPage;
        return cfOk({ items: list.slice(start, start + perPage) });
      },
    });
    const gkMixedOlder = this.#workerGatekeeper("workers-mixed-older-ineligible", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: mixedOlderName,
      workerId: mixedOlderId,
      access: "edit",
    });
    const mixedOlder = await withMockWorkers({ workers: [mixedOlderWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkMixedOlder, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const deployableList = await s.listVersions({ deployable: true });
        const retainedDeploy = await s.deployVersion({
          versions: [
            { versionId: up.versionId, percentage: 50 },
            { versionId: mixedOlderRetained, percentage: 50 },
          ],
        });
        return {
          deployableLen: deployableList.length,
          includesRetained: deployableList.some((v) => v.id === mixedOlderRetained),
          retainedStatus: retainedDeploy.status,
        };
      });
    });

    // 1c. Modern-only first-rollout fallback: legacy versions 404, 0 deployments, 100 modern versions -> reserves slot for pending upload
    const modernOnlyVersions = makeVersions("c3c3c3c3");
    const modernOnlyDisplaced = modernOnlyVersions[99]!.id; // v1
    const modernOnlyRetained = modernOnlyVersions[98]!.id; // v2
    const modernOnlyId = "c3c3c3c3-3333-4333-8333-333333333333";
    const modernOnlyName = `${ids.scriptName}-modern-first-rollout`;
    const modernOnlyWorker = baseMockWorker(modernOnlyName, {
      workerId: modernOnlyId,
      settings: undefined,
      versions: modernOnlyVersions,
      versionDetails: {
        [modernOnlyVersions[0]!.id]: { id: modernOnlyVersions[0]!.id, number: 100, compatibility_date: "2026-01-20", bindings: [] },
        [modernOnlyRetained]: { id: modernOnlyRetained, number: 2, compatibility_date: "2026-01-20", bindings: [] },
      },
      deployments: [],
      onGetSettings: () => cfNotFound(),
      onGetVersions: (ctx, isModern) => {
        if (!isModern) return cfNotFound();
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20");
        const start = (page - 1) * perPage;
        return cfOk(modernOnlyVersions.slice(start, start + perPage));
      },
    });
    const gkModernOnly = this.#workerGatekeeper("workers-modern-first-rollout", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: modernOnlyName,
      workerId: modernOnlyId,
      access: "edit",
    });
    const modernFirstRollout = await withMockWorkers({ workers: [modernOnlyWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkModernOnly, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const displacedErr = await captureErr(() =>
          s.deployVersion({
            versions: [
              { versionId: up.versionId, percentage: 50 },
              { versionId: modernOnlyDisplaced, percentage: 50 },
            ],
          }),
        );
        const retainedDeploy = await s.deployVersion({
          versions: [
            { versionId: up.versionId, percentage: 50 },
            { versionId: modernOnlyRetained, percentage: 50 },
          ],
        });
        return { displacedErr, retainedStatus: retainedDeploy.status };
      });
    });

    // 2. getScriptContent oversized sourcemaps fallback for explicit versionId, latest version, and normal non-omitted read
    const SM_V1 = "d4d4d4d4-4444-4444-8444-444444444401";
    const SM_WORKER_ID = "d4d4d4d4-4444-4444-8444-444444444444";
    const smName = `${ids.scriptName}-oversized-sourcemaps`;
    const explicitIncludes: Array<string | null> = [];
    const latestIncludes: Array<string | null> = [];
    const crowdedIncludes: Array<string | null> = [];
    const oversizedJsIncludes: Array<string | null> = [];
    const crowdedJs = "export default { fetch() { return new Response('crowded-ok'); } };\n" + "//".padEnd(100 * 1024, "x");
    let smMode: "oversized" | "normal" | "map_crowds_source" | "small_map_oversized_js" = "oversized";
    const smWorker = baseMockWorker(smName, {
      workerId: SM_WORKER_ID,
      versions: [{ id: SM_V1, number: 1, created_on: "2026-01-20T00:00:00Z" }],
      onGetVersion: (ctx, versionId, isModern) => {
        if (!isModern) return cfNotFound();
        const inc = ctx.url.searchParams.get("include");
        if (smMode === "map_crowds_source") {
          crowdedIncludes.push(inc);
          const modules = inc === "modules,sourcemaps"
            ? [
                { name: "index.js.map", content_type: "application/source-map", content_base64: btoa("m".repeat(2_000_000)) },
                { name: "index.js", content_type: "application/javascript+module", content_base64: btoa(crowdedJs) },
              ]
            : [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa(crowdedJs) }];
          return cfOk({ id: SM_V1, number: 1, main_module: "index.js", compatibility_date: "2026-01-20", bindings: [], modules });
        }
        if (smMode === "small_map_oversized_js") {
          oversizedJsIncludes.push(inc);
          return cfOk({
            id: SM_V1,
            number: 1,
            main_module: "index.js",
            compatibility_date: "2026-01-20",
            bindings: [],
            modules: [
              { name: "index.js.map", content_type: "application/source-map", content_base64: btoa("s".repeat(16 * 1024)) },
              { name: "index.js", content_type: "application/javascript+module", content_base64: btoa("j".repeat(2_200_000)) },
            ],
          });
        }
        if (versionId === "latest") latestIncludes.push(inc);
        else explicitIncludes.push(inc);
        if (smMode === "oversized" && inc === "modules,sourcemaps") {
          return new Response("{}", {
            status: 200,
            headers: {
              "content-type": "application/json",
              "content-length": String(40 * 1024 * 1024),
            },
          });
        }
        return cfOk({
          id: SM_V1,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-20",
          bindings: [],
          modules: [
            {
              name: "index.js",
              content_type: "application/javascript+module",
              content_base64: btoa("export default { fetch() { return new Response('ok'); } };"),
            },
          ],
        });
      },
    });
    const gkSm = this.#workerGatekeeper("workers-oversized-sourcemaps", {
      userObjectId,
      accountId: ids.accountId,
      scriptName: smName,
      workerId: SM_WORKER_ID,
      access: "read",
    });
    const sourcemapsFallback = await withMockWorkers({ workers: [smWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(gkSm, queue, async (s) => {
        const explicitContent = await s.getScriptContent({ versionId: SM_V1 });
        const latestContent = await s.getScriptContent();
        smMode = "normal";
        const normalContent = await s.getScriptContent({ versionId: SM_V1 });
        smMode = "map_crowds_source";
        const crowdedContent = await s.getScriptContent({ versionId: SM_V1 });
        smMode = "small_map_oversized_js";
        const oversizedJsContent = await s.getScriptContent({ versionId: SM_V1 });
        return {
          explicitIncludes,
          latestIncludes,
          explicitVersionId: explicitContent.versionId,
          explicitOmitted: explicitContent.sourcemapsOmitted,
          explicitModuleContent: explicitContent.modules[0]?.content,
          latestVersionId: latestContent.versionId,
          latestOmitted: latestContent.sourcemapsOmitted,
          latestModuleContent: latestContent.modules[0]?.content,
          normalHasOmittedKey: "sourcemapsOmitted" in normalContent,
          crowdedIncludes,
          crowdedOmitted: crowdedContent.sourcemapsOmitted,
          crowdedModuleNames: crowdedContent.modules.map((m) => m.filename),
          crowdedJsContentOmitted: crowdedContent.modules[0]?.contentOmitted,
          crowdedJsContentLen: crowdedContent.modules[0]?.content?.length ?? 0,
          crowdedJsContentHead: crowdedContent.modules[0]?.content?.slice(0, 64),
          oversizedJsIncludes,
          oversizedJsHasOmittedKey: "sourcemapsOmitted" in oversizedJsContent,
          oversizedJsMapLen: oversizedJsContent.modules[0]?.content?.length ?? 0,
          oversizedJsSourceOmitted: oversizedJsContent.modules[1]?.contentOmitted,
        };
      });
    });

    return { mixedNewer, mixedOlder, modernFirstRollout, sourcemapsFallback };
  }

  /** Pass 127 Finding 1: non-displacing code-only uploadVersion does not require legacy-version observer access; getVersion(handle) and displacing uploads still do. */
  async runUploadVersionObserverScopingScenario(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const mkSubresourceGateQueue = (denyPredicate: (sub: string) => boolean) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const blocked = (desc.subresources ?? []).find(denyPredicate);
        if (blocked) throw new Error(`Observer denied: ${blocked}`);
      });

    // 1. Non-displacing code-only upload on a Worker with legacy version & no assets/omitted settings
    const nonDispId = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b101";
    const nonDispV1 = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b10001";
    const nonDispName = `${ids.scriptName}-p127-nondisp`;
    const nonDispWorker = baseMockWorker(nonDispName, {
      workerId: nonDispId,
      versions: [{ id: nonDispV1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {
        [nonDispV1]: {
          id: nonDispV1,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v1';") }],
        },
      },
    });
    const nonDispGk = this.#workerGatekeeper("workers-p127-nondisp", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: nonDispName,
      workerId: nonDispId,
      access: "edit",
    });

    // 2. Displacing upload on a 100-version Worker where displacedRollbackVersion appears on the card
    const dispId = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b102";
    const dispName = `${ids.scriptName}-p127-disp`;
    const dispV1 = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b10101";
    const dispOldest = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b10200";
    const dispVersions = Array.from({ length: 100 }, (_, i) => ({
      id: i === 0 ? dispV1 : i === 99 ? dispOldest : `b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1${String(101 + i).padStart(4, "0")}`,
      number: 100 - i,
      created_on: "2026-01-15T00:00:00Z",
    }));
    const dispWorker = baseMockWorker(dispName, {
      workerId: dispId,
      versions: dispVersions,
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      versionDetails: {
        [dispV1]: {
          id: dispV1,
          number: 100,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v100';") }],
        },
      },
    });
    const dispGk = this.#workerGatekeeper("workers-p127-disp", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: dispName,
      workerId: dispId,
      access: "edit",
    });

    // 3. Displacing upload on a 100-version Worker that ALSO carries static assets from latest version
    const dispAssetsId = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b103";
    const dispAssetsName = `${ids.scriptName}-p128-dispassets`;
    const dispAssetsV1 = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b10301";
    const dispAssetsOldest = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b10400";
    const dispAssetsVersions = Array.from({ length: 100 }, (_, i) => ({
      id: i === 0 ? dispAssetsV1 : i === 99 ? dispAssetsOldest : `b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1${String(301 + i).padStart(4, "0")}`,
      number: 100 - i,
      created_on: "2026-01-15T00:00:00Z",
    }));
    const dispAssetsWorker = baseMockWorker(dispAssetsName, {
      workerId: dispAssetsId,
      versions: dispAssetsVersions,
      settings: { compatibility_date: "2026-01-15", bindings: [{ name: "ASSETS", type: "assets" }] },
      versionDetails: {
        [dispAssetsV1]: {
          id: dispAssetsV1,
          number: 100,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [{ name: "ASSETS", type: "assets" }],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default 'v100';") }],
        },
      },
    });
    const dispAssetsGk = this.#workerGatekeeper("workers-p128-dispassets", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: dispAssetsName,
      workerId: dispAssetsId,
      access: "edit",
    });

    return await withMockWorkers({ workers: [nonDispWorker, dispWorker, dispAssetsWorker] }, async () => {
      const qNonDispDenyWorker = mkSubresourceGateQueue((s) => s.endsWith(`/worker/${nonDispId}`));
      const nonDispUploadDenyWorkerErr = await captureErr(async () => {
        await openWorkerSession(nonDispGk, qNonDispDenyWorker, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
          });
        });
      });
      const qNonDispDenyModern = mkSubresourceGateQueue((s) => s.endsWith(`/version/${nonDispV1}`));
      const nonDispUploadDenyModernErr = await captureErr(async () => {
        await openWorkerSession(nonDispGk, qNonDispDenyModern, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
          });
        });
      });
      const qNonDispDenyLegacy = mkSubresourceGateQueue((s) => s.includes("/legacy-version-exact/"));
      const nonDispUploadDenyLegacyErr = await captureErr(async () => {
        await openWorkerSession(nonDispGk, qNonDispDenyLegacy, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v2';" }],
          });
        });
      });
      const qNonDispStageAllow = new RecordingApprovalQueue();
      let nonDispUploadVersionId = "";
      await openWorkerSession(nonDispGk, qNonDispStageAllow, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v2';" }],
        });
        nonDispUploadVersionId = up.versionId;
      });
      const nonDispGetVersionDeniedErr = await captureErr(async () => {
        await openWorkerSession(nonDispGk, qNonDispDenyLegacy, async (s) => {
          await s.getVersion(nonDispUploadVersionId);
        });
      });
      const qNonDispAllow = new RecordingApprovalQueue();
      await openWorkerSession(nonDispGk, qNonDispAllow, async (s) => {
        await s.getVersion(nonDispUploadVersionId);
      });

      const qDispDenyLegacy = mkSubresourceGateQueue((s) => s.includes("/legacy-version-exact/"));
      const dispDeniedErr = await captureErr(async () => {
        await openWorkerSession(dispGk, qDispDenyLegacy, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v101';" }],
          });
        });
      });
      const qDispAllow = new RecordingApprovalQueue();
      await openWorkerSession(dispGk, qDispAllow, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v101';" }],
        });
      });

      const qDispAssetsDenySource = mkSubresourceGateQueue((s) => s.endsWith(`/legacy-version-exact/${dispAssetsV1}`));
      const dispAssetsDenySourceErr = await captureErr(async () => {
        await openWorkerSession(dispAssetsGk, qDispAssetsDenySource, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v101';" }],
          });
        });
      });
      const qDispAssetsDenyDisplaced = mkSubresourceGateQueue((s) => s.endsWith(`/legacy-version-exact/${dispAssetsOldest}`));
      const dispAssetsDenyDisplacedErr = await captureErr(async () => {
        await openWorkerSession(dispAssetsGk, qDispAssetsDenyDisplaced, async (s) => {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default 'v101';" }],
          });
        });
      });
      const qDispAssetsAllow = new RecordingApprovalQueue();
      await openWorkerSession(dispAssetsGk, qDispAssetsAllow, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'v101';" }],
        });
      });

      return {
        nonDispId,
        nonDispV1,
        nonDispUploadDenyWorkerErr,
        nonDispUploadDenyWorkerActions: qNonDispDenyWorker.actions.length,
        nonDispUploadDenyModernErr,
        nonDispUploadDenyModernActions: qNonDispDenyModern.actions.length,
        nonDispUploadDenyLegacyErr,
        nonDispUploadDenyLegacyActions: qNonDispDenyLegacy.actions.length,
        nonDispStageSubresources: qNonDispStageAllow.observations.map((o) => [...(o.subresources ?? [])]),
        nonDispGetVersionDeniedErr,
        nonDispGetVersionSubresources: qNonDispAllow.observations.map((o) => [...(o.subresources ?? [])]),
        dispId,
        dispV1,
        dispOldest,
        dispDeniedErr,
        dispStageSubresources: qDispAllow.observations.map((o) => [...(o.subresources ?? [])]),
        dispAssetsId,
        dispAssetsV1,
        dispAssetsOldest,
        dispAssetsDenySourceErr,
        dispAssetsDenyDisplacedErr,
        dispAssetsStageSubresources: qDispAssetsAllow.observations.map((o) => [...(o.subresources ?? [])]),
      };
    });
  }

  /** Pass 128 Finding 1: delete recovery record survives reconcile while dispatch lease is still active and reconciles once lease expires. */
  async runDeleteRecoveryActiveLeaseScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const pinnedWorkerId = "w-pass128-del-lease";
    const scriptName = `${ids.scriptName}-p128-del-lease`;
    const lockId = this.ctx.exports.UserAccount.idFromName(`worker-mutation-lock:${ids.accountId.toLowerCase()}:${pinnedWorkerId.toLowerCase()}`);
    const lockStub = this.ctx.exports.UserAccount.get(lockId);
    const gk = this.#workerGatekeeper("workers-p128-del-lease", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: pinnedWorkerId,
      access: "admin",
    });
    const gitCache = new RpcStub(new TestGitCache()) as unknown as GitCache;

    const lease = await lockStub.acquireWorkerMutationLease(150, {
      ownerKey: "p128-del",
      actionLabel: "deleteScript",
      requiresAdmin: true,
    });
    if (!lease.ok) throw new Error(`Expected lease acquisition to succeed: ${lease.reason}`);
    await gk.seedLocalDeleteRecoveryForTest(lease.leaseId, "p128-del");

    return await withMockWorkers(
      {
        workers: [],
        before: (ctx) => {
          if (ctx.method === "GET" && ctx.pathname.endsWith(`/workers/workers/${pinnedWorkerId}`)) {
            return Response.json({ success: false, errors: [{ code: 10007, message: "workers.api.error.script_not_found" }], messages: [], result: null }, { status: 404 });
          }
          return undefined;
        },
      },
      async () => {
        const queue = new RecordingApprovalQueue();
        const recActionId = await openWorkerSession(gk, queue, async (s) => {
          const res = await s.reconcileUnknownOutcome();
          if (res.status !== "submitted") throw new Error(`Expected submitted, got ${res.status}`);
          return queue.actions.at(-1)!.id;
        });
        let activeLeaseErr: string | null = null;
        try {
          await gk.applyAction(recActionId, gitCache);
        } catch (err) {
          activeLeaseErr = err instanceof Error ? err.message : String(err);
        }
        const recoveryPreservedWhileActive = await gk.hasLocalDeleteRecoveryForTest();

        await new Promise((r) => setTimeout(r, 200));
        let retryAfterExpiryErr: string | null = null;
        try {
          await gk.applyAction(recActionId, gitCache);
        } catch (err) {
          retryAfterExpiryErr = err instanceof Error ? err.message : String(err);
        }
        const fenceAfterReconcile = (await lockStub.readWorkerMutationUnknownOutcome())?.fenceId ?? null;
        const recoveryClearedAfterReconcile = !(await gk.hasLocalDeleteRecoveryForTest());
        return {
          activeLeaseErr,
          recoveryPreservedWhileActive,
          retryAfterExpiryErr,
          fenceAfterReconcile,
          recoveryClearedAfterReconcile,
        };
      },
    );
  }

  async runDeployableListPaginatedScenario(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    // Case A: legacy server caps deployable page size to 20 across 100 versions (and pending upload displaces the 100th).
    const capWorkerId = "c9c9c9c9-c9c9-4c9c-8c9c-c9c9c9c9c901";
    const capName = `${ids.scriptName}-p129-cap`;
    const capGk = this.#workerGatekeeper("workers-p129-cap", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: capName,
      workerId: capWorkerId,
      access: "edit",
    });
    const capVersions = Array.from({ length: 100 }, (_, i) => {
      const num = 100 - i;
      const hex = num.toString(16).padStart(12, "0");
      return { id: `00000129-0000-4000-8000-${hex}`, number: num, created_on: "2026-01-15T00:00:00Z" };
    });
    const capQueries: Array<{ page: number; perPage: number }> = [];
    const capWorker = baseMockWorker(capName, {
      workerId: capWorkerId,
      versions: capVersions,
      versionDetails: {
        [capVersions[0]!.id]: { id: capVersions[0]!.id, number: 100, compatibility_date: "2026-01-15", bindings: [] },
      },
      onGetDeployments: () => cfOk({ deployments: [{ id: "dep-cap", versions: [{ version_id: capVersions[0]!.id, percentage: 100 }] }] }),
      onGetVersions: (ctx) => {
        const isModern = ctx.pathname.includes(`/workers/workers/${capWorkerId}/versions`);
        const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
        const requestedPerPage = Number(ctx.url.searchParams.get("per_page") ?? "20") || 20;
        const perPage = Math.min(requestedPerPage, 20);
        if (!isModern && ctx.url.searchParams.get("deployable") === "true") {
          capQueries.push({ page, perPage: requestedPerPage });
        }
        const start = (page - 1) * perPage;
        const slice = capVersions.slice(start, start + perPage);
        return isModern
          ? cfOk(slice)
          : Response.json({
              success: true,
              errors: [],
              messages: [],
              result: { items: slice },
              result_info: { page, per_page: perPage, total_pages: Math.ceil(capVersions.length / perPage), total_count: capVersions.length },
            });
      },
    });
    const capRes = await withMockWorkers({ workers: [capWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(capGk, queue, async (s) => {
        const before = await s.listVersions({ deployable: true });
        const up = await s.uploadVersion({ mainModule: "index.js", modules: [{ filename: "index.js", content: "export default {};" }] });
        const during = await s.listVersions({ deployable: true });
        return {
          beforeLen: before.length,
          beforeFirst: before[0]?.id ?? null,
          beforeLast: before.at(-1)?.id ?? null,
          duringLen: during.length,
          duringFirst: during[0]?.id ?? null,
          duringLast: during.at(-1)?.id ?? null,
          duringHasDisplaced: during.some((v) => v.id === capVersions.at(-1)!.id),
          provisionalId: up.versionId,
          oldestId: capVersions.at(-1)!.id,
          secondOldestId: capVersions.at(-2)!.id,
          capQueriesCount: capQueries.length,
        };
      });
    });

    // Case B: legacy returns oversized response on per_page=100, halves to 50 and still fetches all 100 versions.
    const bigWorkerId = "c9c9c9c9-c9c9-4c9c-8c9c-c9c9c9c9c902";
    const bigName = `${ids.scriptName}-p129-big`;
    const bigGk = this.#workerGatekeeper("workers-p129-big", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: bigName,
      workerId: bigWorkerId,
      access: "read",
    });
    const bigPerPages: number[] = [];
    const bigWorker = baseMockWorker(bigName, {
      workerId: bigWorkerId,
      versions: capVersions,
      onGetVersions: (ctx) => {
        const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
        const perPage = Number(ctx.url.searchParams.get("per_page") ?? "20") || 20;
        bigPerPages.push(perPage);
        if (perPage > 50) {
          return new Response("x".repeat(2 * 1024 * 1024), { status: 200, headers: { "content-type": "application/json" } });
        }
        const start = (page - 1) * perPage;
        const slice = capVersions.slice(start, start + perPage);
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { items: slice },
          result_info: { page, per_page: perPage, total_pages: Math.ceil(capVersions.length / perPage), total_count: capVersions.length },
        });
      },
    });
    const bigRes = await withMockWorkers({ workers: [bigWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(bigGk, queue, async (s) => {
        const list = await s.listVersions({ deployable: true });
        return { len: list.length, first: list[0]?.id ?? null, last: list.at(-1)?.id ?? null, perPages: bigPerPages };
      });
    });

    // Case C: legacy deployable endpoint returns 404 -> modern first-rollout fallback still works.
    const modWorkerId = "c9c9c9c9-c9c9-4c9c-8c9c-c9c9c9c9c903";
    const modName = `${ids.scriptName}-p129-mod`;
    const modGk = this.#workerGatekeeper("workers-p129-mod", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: modName,
      workerId: modWorkerId,
      access: "edit",
    });
    const modVersions = capVersions.slice(0, 3);
    const modWorker = baseMockWorker(modName, {
      workerId: modWorkerId,
      versions: modVersions,
      versionDetails: Object.fromEntries(modVersions.map((v) => [v.id, { id: v.id, number: v.number, main_module: "index.js", created_on: v.created_on }])),
      onGetDeployments: () => cfOk({ deployments: [] }),
      onGetVersions: (ctx) => {
        const isModern = ctx.pathname.includes(`/workers/workers/${modWorkerId}/versions`);
        if (!isModern) {
          return Response.json({ success: false, errors: [{ code: 10007, message: "not found" }], messages: [], result: null }, { status: 404 });
        }
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: modVersions,
          result_info: { page: 1, per_page: 100, total_pages: 1, total_count: modVersions.length },
        });
      },
    });
    const modRes = await withMockWorkers({ workers: [modWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(modGk, queue, async (s) => {
        let listErr: string | null = null;
        try {
          await s.listVersions({ deployable: true });
        } catch (err) {
          listErr = err instanceof Error ? err.message : String(err);
        }
        const deploy = await s.deployVersion({ versions: [{ versionId: modVersions.at(-1)!.id, percentage: 100 }] });
        return { listErr, deployStatus: deploy.status };
      });
    });

    return { capRes, bigRes, modRes, expectedModIds: modVersions.map((v) => v.id) };
  }

  /** Real Cloudflare deployable=true ignores pagination and omits result_info for < 100 versions */
  async runUnpaginatedDeployableVersionsScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const runCase = async (count: number, suffix: string) => {
      const workerId = `d1d1d1d1-1111-4111-8111-${suffix.padStart(12, "0")}`;
      const scriptName = `${ids.scriptName}-r17-${suffix}`;
      const gk = this.#workerGatekeeper(`workers-r17-${suffix}`, {
        userObjectId: adminUserId,
        accountId: ids.accountId,
        scriptName,
        workerId,
        access: "admin",
      });
      const versions = Array.from({ length: count }, (_, i) => {
        const num = count - i;
        return {
          id: `00000170-0000-4000-8000-${num.toString(16).padStart(12, "0")}`,
          number: num,
          created_on: "2026-01-15T00:00:00Z",
        };
      });
      const latestId = versions[0]!.id;
      const targetId = versions[versions.length - 1]!.id;
      const versionDetails: Record<string, Record<string, unknown>> = Object.fromEntries(
        versions.map((v) => [
          v.id,
          { id: v.id, number: v.number, compatibility_date: "2026-01-15", bindings: [] },
        ]),
      );
      const deployablePages: number[] = [];
      let deploymentPosts = 0;
      const deployments: Array<{ id: string; created_on: string; versions: Array<{ version_id: string; percentage: number }> }> = [
        { id: "bbbbbbbb-bbbb-4bbb-8bbb-000000000002", created_on: "2026-01-15T00:02:00Z", versions: [{ version_id: latestId, percentage: 100 }] },
        { id: "bbbbbbbb-bbbb-4bbb-8bbb-000000000001", created_on: "2026-01-15T00:01:00Z", versions: [{ version_id: targetId, percentage: 100 }] },
      ];
      const worker = baseMockWorker(scriptName, {
        workerId,
        versions,
        versionDetails,
        onGetDeployments: () => cfOk({ deployments }),
        onPostDeployments: async (ctx) => {
          deploymentPosts += 1;
          const body = (await ctx.req.json()) as { versions?: Array<{ version_id: string; percentage: number }> };
          const next = {
            id: `bbbbbbbb-bbbb-4bbb-8bbb-${(deploymentPosts + 2).toString(16).padStart(12, "0")}`,
            created_on: "2026-01-15T00:03:00Z",
            versions: body.versions ?? [{ version_id: targetId, percentage: 100 }],
          };
          deployments.unshift(next);
          return cfOk(next);
        },
        onGetVersions: (ctx, isModern) => {
          if (!isModern && ctx.url.searchParams.get("deployable") === "true") {
            deployablePages.push(Number(ctx.url.searchParams.get("page") ?? "1"));
            // Real Cloudflare ignores page/per_page when deployable=true and omits result_info
            return cfOk({ items: versions });
          }
          const page = Math.max(1, Number(ctx.url.searchParams.get("page") ?? "1") || 1);
          const perPage = Math.max(1, Number(ctx.url.searchParams.get("per_page") ?? "100") || 100);
          const slice = versions.slice((page - 1) * perPage, page * perPage);
          return cfOk(isModern ? slice : { items: slice });
        },
      });
      return await withMockWorkers({ workers: [worker] }, async () => {
        const queue = new RecordingApprovalQueue();
        return await openWorkerSession(gk, queue, async (s) => {
          const listed = await s.listVersions({ deployable: true });
          let tinySplitErr: string | null = null;
          try {
            await s.deployVersion({
              versions: [
                { versionId: targetId, percentage: 0.001 },
                { versionId: latestId, percentage: 99.999 },
              ],
            });
          } catch (err) {
            tinySplitErr = err instanceof Error ? err.message : String(err);
          }
          const queuedAfterTinySplit = queue.actions.length;
          const deployReceipt = await s.deployVersion({
            versions:
              count === 2
                ? [
                    { versionId: targetId, percentage: 0.01 },
                    { versionId: latestId, percentage: 99.99 },
                  ]
                : [
                    { versionId: targetId, percentage: 100 },
                    { versionId: latestId, percentage: 0 },
                  ],
          });
          const deployActionId = queue.actions.at(-1)!.id;
          let deployApplyErr: string | null = null;
          try {
            await gk.applyAction(deployActionId, new RpcStub(new TestGitCache()));
          } catch (err) {
            deployApplyErr = err instanceof Error ? err.message : String(err);
          }
          const rollbackReceipt = await s.rollbackDeployment({ versionId: latestId });
          const rollbackActionId = queue.actions.at(-1)!.id;
          let rollbackApplyErr: string | null = null;
          try {
            await gk.applyAction(rollbackActionId, new RpcStub(new TestGitCache()));
          } catch (err) {
            rollbackApplyErr = err instanceof Error ? err.message : String(err);
          }
          return {
            listedLen: listed.length,
            tinySplitErr,
            queuedAfterTinySplit,
            deployStatus: deployReceipt.status,
            deployApplyErr,
            rollbackStatus: rollbackReceipt.status,
            rollbackApplyErr,
            deploymentPosts,
            deployablePages,
          };
        });
      });
    };
    const two = await runCase(2, "2");
    const ninetyNine = await runCase(99, "99");
    return { two, ninetyNine };
  }

  /** Mid-walk page-size backoff on 100 versions blocks upload auto-approval; contradictory empty version pages fail closed. */
  async runBackoffUploadAndContradictoryEmptyScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    // Case 1: 100-version Worker where page 1 returns 40 items (total_pages=3) and page 2 backs off to 20 items (total_pages=5).
    // Upload must walk all 100 versions and require manual approval (uploadVersion, NOT auto-approved uploadVersionConfig).
    const backoffWorkerId = "e1e1e1e1-1111-4111-8111-000000000001";
    const backoffName = `${ids.scriptName}-backoff-upload`;
    const backoffGk = this.#workerGatekeeper("workers-backoff-upload", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: backoffName,
      workerId: backoffWorkerId,
      access: "admin",
    });
    const versions100 = Array.from({ length: 100 }, (_, i) => {
      const num = 100 - i;
      return {
        id: `00000191-0000-4000-8000-${num.toString(16).padStart(12, "0")}`,
        number: num,
        created_on: "2026-01-19T00:00:00Z",
      };
    });
    const backoffRuntime = {
      compatibility_date: "2026-01-15",
      compatibility_flags: ["nodejs_compat"],
      usage_model: "standard",
    };
    const backoffLatestDetail = {
      id: versions100[0]!.id,
      number: 100,
      main_module: "index.js",
      ...backoffRuntime,
      limits: { cpu_ms: 50 },
      placement: { mode: "smart" },
      bindings: [],
      resources: { script: { handlers: ["fetch"] }, script_runtime: backoffRuntime, bindings: [] },
    };
    const backoffWorker = baseMockWorker(backoffName, {
      workerId: backoffWorkerId,
      versions: versions100,
      settings: { ...backoffRuntime, limits: { cpu_ms: 50 }, placement: { mode: "smart" }, bindings: [] },
      deployments: [
        { id: "dep-backoff-1", created_on: "2026-01-19T00:00:00Z", versions: [{ version_id: versions100[0]!.id, percentage: 100 }] },
      ],
      versionDetails: {
        latest: backoffLatestDetail,
        [versions100[0]!.id]: backoffLatestDetail,
      },
      onGetVersions: (ctx, isModern) => {
        if (isModern) return undefined;
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const requested = Number(ctx.url.searchParams.get("per_page") ?? "100");
        if (page === 1 && requested >= 40) {
          return Response.json({
            success: true,
            errors: [],
            messages: [],
            result: { items: versions100.slice(0, 40) },
            result_info: { page: 1, per_page: 40, total_pages: 3, total_count: 100 },
          });
        }
        if (page === 2 && requested > 20) {
          return new Response("x".repeat(2 * 1024 * 1024), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const perPage = Math.min(requested, 20);
        const start = (page - 1) * perPage;
        return Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { items: versions100.slice(start, start + perPage) },
          result_info: {
            page,
            per_page: perPage,
            total_pages: Math.ceil(100 / perPage),
            total_count: 100,
          },
        });
      },
    });
    const backoffRes = await withMockWorkers({ workers: [backoffWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(backoffGk, queue, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
        });
        const card = queue.actions.at(-1);
        return {
          versionId: up.versionId,
          autoApproved: card?.description.autoApprovable ?? null,
          queuedCount: queue.actions.length,
        };
      });
    });

    // Case 2: Contradictory empty modern versions page (result: [], total_pages: 2, total_count: 2)
    // must refuse uploadVersion, getScriptContent (on 404), and listVersions instead of treating Worker as 0-version empty.
    const emptyWorkerId = "e1e1e1e1-1111-4111-8111-000000000002";
    const emptyName = `${ids.scriptName}-contradictory-empty`;
    const emptyGk = this.#workerGatekeeper("workers-contradictory-empty", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: emptyName,
      workerId: emptyWorkerId,
      access: "admin",
    });
    const emptyWorker = baseMockWorker(emptyName, {
      workerId: emptyWorkerId,
      versions: [],
      versionDetails: { latest: () => cfNotFound("latest 404") },
      onGetScriptContent: () => cfNotFound("script content 404"),
      onGetVersions: (_ctx, isModern) =>
        isModern
          ? Response.json({
              success: true,
              errors: [],
              messages: [],
              result: [],
              result_info: { page: 1, per_page: 1, total_pages: 2, total_count: 2 },
            })
          : cfNotFound("legacy 404"),
    });
    const contradictoryRes = await withMockWorkers({ workers: [emptyWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      return await openWorkerSession(emptyGk, queue, async (s) => {
        let uploadErr: string | null = null;
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
          });
        } catch (err) {
          uploadErr = err instanceof Error ? err.message : String(err);
        }
        let contentErr: string | null = null;
        try {
          await s.getScriptContent();
        } catch (err) {
          contentErr = err instanceof Error ? err.message : String(err);
        }
        let listErr: string | null = null;
        try {
          await s.listVersions({ page: 1, perPage: 20 });
        } catch (err) {
          listErr = err instanceof Error ? err.message : String(err);
        }
        return { uploadErr, contentErr, listErr, queuedCount: queue.actions.length };
      });
    });

    return { backoffRes, contradictoryRes };
  }

  /** Reject zero-version setSubdomain before queuing when legacy /subdomain returns confirmed 404, and preserve access level in describe().url on reattach. */
  async runZeroVersionSubdomainAndDescribeReattachScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ): Promise<{
    missingRoute: { err: string | null; queuedCount: number; postCount: number };
    availableRoute: { status: string | null; queuedCount: number };
    transientRoute: { err: string | null; queuedCount: number; postCount: number };
    reattach: Record<
      "read" | "edit" | "admin",
      { initialUrl: string; initialTsType: string; reattachedUrl: string; reattachedTsType: string }
    >;
  }> {
    const missingWorkerId = "e2e2e2e2-2222-4222-8222-000000000001";
    const missingName = `${ids.scriptName}-zero-sub-404`;
    let missingPosts = 0;
    const missingWorker = baseMockWorker(missingName, {
      workerId: missingWorkerId,
      versions: [],
      versionDetails: { latest: () => cfNotFound("no latest") },
      missingSubdomain: true,
      onPostSubdomain: () => {
        missingPosts += 1;
        return cfOk({ enabled: true, previews_enabled: false });
      },
    });
    const missingGk = this.#workerGatekeeper("workers-zero-sub-404", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: missingName,
      workerId: missingWorkerId,
      access: "admin",
    });
    const missingRoute = await withMockWorkers({ workers: [missingWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      let err: string | null = null;
      await openWorkerSession(missingGk, queue, async (s) => {
        try {
          await s.setSubdomain({ enabled: true, previewsEnabled: false });
        } catch (e) {
          err = e instanceof Error ? e.message : String(e);
        }
      });
      return { err, queuedCount: queue.actions.length, postCount: missingPosts };
    });

    const availWorkerId = "e2e2e2e2-2222-4222-8222-000000000002";
    const availName = `${ids.scriptName}-zero-sub-ok`;
    const availWorker = baseMockWorker(availName, {
      workerId: availWorkerId,
      versions: [],
      versionDetails: { latest: () => cfNotFound("no latest") },
      subdomain: { enabled: false, previews_enabled: false },
    });
    const availGk = this.#workerGatekeeper("workers-zero-sub-ok", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: availName,
      workerId: availWorkerId,
      access: "admin",
    });
    const availableRoute = await withMockWorkers({ workers: [availWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      let status: string | null = null;
      await openWorkerSession(availGk, queue, async (s) => {
        const res = await s.setSubdomain({ enabled: true, previewsEnabled: false });
        status = res.status;
      });
      return { status, queuedCount: queue.actions.length };
    });

    const transientWorkerId = "e2e2e2e2-2222-4222-8222-000000000003";
    const transientName = `${ids.scriptName}-zero-sub-7003`;
    let transientPosts = 0;
    const transientWorker = baseMockWorker(transientName, {
      workerId: transientWorkerId,
      versions: [],
      versionDetails: { latest: () => cfNotFound("no latest") },
      onGetSubdomain: () => cfErr(404, "Could not route to script", 7003),
      onPostSubdomain: () => {
        transientPosts += 1;
        return cfOk({ enabled: true, previews_enabled: false });
      },
    });
    const transientGk = this.#workerGatekeeper("workers-zero-sub-7003", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: transientName,
      workerId: transientWorkerId,
      access: "admin",
    });
    const transientRoute = await withMockWorkers({ workers: [transientWorker] }, async () => {
      const queue = new RecordingApprovalQueue();
      let err: string | null = null;
      await openWorkerSession(transientGk, queue, async (s) => {
        try {
          await s.setSubdomain({ enabled: true, previewsEnabled: false });
        } catch (e) {
          err = e instanceof Error ? e.message : String(e);
        }
      });
      return { err, queuedCount: queue.actions.length, postCount: transientPosts };
    });

    const exports = this.ctx.exports as unknown as TestExports;
    const reattachWorker = baseMockWorker(ids.scriptName, {
      workerId: "e2e2e2e2-2222-4222-8222-000000000004",
    });
    const reattach = await withMockWorkers({ workers: [reattachWorker] }, async () => {
      const user = exports.TestUser({ props: { userObjectId: adminUserId } });
      const results = {} as Record<
        "read" | "edit" | "admin",
        { initialUrl: string; initialTsType: string; reattachedUrl: string; reattachedTsType: string }
      >;
      for (const access of ["read", "edit", "admin"] as const) {
        const initialResolved = await user.getGatekeeperClassFor(
          workerScriptUrl(ids.accountId, ids.scriptName, access),
        );
        const initialFacet = this.ctx.facets.get(`describe-initial-${access}`, () => ({
          class: initialResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
        }));
        const initialDesc = await initialFacet.describe();
        (initialResolved as unknown as Disposable)[Symbol.dispose]?.();

        const reattachedResolved = await user.getGatekeeperClassFor(initialDesc.url);
        const reattachedFacet = this.ctx.facets.get(`describe-reattach-${access}`, () => ({
          class: reattachedResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
        }));
        const reattachedDesc = await reattachedFacet.describe();
        (reattachedResolved as unknown as Disposable)[Symbol.dispose]?.();

        results[access] = {
          initialUrl: initialDesc.url,
          initialTsType: initialDesc.tsType,
          reattachedUrl: reattachedDesc.url,
          reattachedTsType: reattachedDesc.tsType,
        };
      }
      return results;
    });

    return { missingRoute, availableRoute, transientRoute, reattach };
  }

  async runRound26RawScriptAuthAndSecretsGatingScenario(
    editorUserId: string,
    modernVersionDeniedObserverId: string,
    fullAccessObserverId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const v1 = "00000001-0001-4000-8000-000000000026";
    const exports = this.ctx.exports as unknown as TestExports;
    const mkObserverQueue = (gk: Fetcher<TestInspectableWorkerScriptGatekeeper>, observerId: string) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const res = await gk.verifyObserverAccess([{ id: "obs", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerId } }) }], desc.subresources ?? []);
        if (!res.allowedObserverIds.includes("obs")) throw new Error("observer access denied");
      });

    // 1. Raw-script fallback when legacy versions list is unavailable and modern /versions/latest proves the version.
    const rawWId = "26262626-0001-4000-8000-000000000001";
    const rawName = `${ids.scriptName}-r26-raw-modern`;
    const rawWorker = baseMockWorker(rawName, {
      workerId: rawWId,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onGetVersions: (_ctx, isModern) => (isModern ? undefined : cfNotFound("legacy list 404")),
      onGetVersion: (ctx, versionId, isModern) => {
        if (isModern) {
          if (versionId === "latest" || (versionId === v1 && !ctx.url.searchParams.has("include"))) {
            return cfOk({ id: v1, number: 1 });
          }
          return cfNotFound("modern version 404");
        }
        return cfOk({ id: v1, number: 1, resources: { script: { handlers: ["fetch"] }, bindings: [] } });
      },
      onGetScriptContent: () =>
        new Response('export default { fetch() { return new Response("ok"); } };', {
          status: 200,
          headers: { "content-type": "application/javascript+module" },
        }),
    });
    const rawGk = this.#workerGatekeeper("workers-r26-raw-modern", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: rawName,
      workerId: rawWId,
      access: "edit",
    });

    // 2. Raw-script fallback when modern endpoints are unavailable and legacy list proves the version.
    const legacyWId = "26262626-0002-4000-8000-000000000002";
    const legacyName = `${ids.scriptName}-r26-raw-legacy`;
    const legacyWorker = baseMockWorker(legacyName, {
      workerId: legacyWId,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound("modern list 404") : undefined),
      onGetVersion: (_ctx, _versionId, isModern) =>
        isModern ? cfNotFound("modern 404") : cfOk({ id: v1, number: 1, resources: { script: { handlers: ["fetch"] }, bindings: [] } }),
      onGetScriptContent: () =>
        new Response('export default { fetch() { return new Response("legacy"); } };', {
          status: 200,
          headers: { "content-type": "application/javascript+module" },
        }),
    });
    const legacyGk = this.#workerGatekeeper("workers-r26-raw-legacy", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: legacyName,
      workerId: legacyWId,
      access: "edit",
    });

    // 3. /secrets gating: code-only preserve-all upload and first upload skip /secrets; binding-modifying uploads still call /secrets and fail closed on 503.
    let preserveSecretsCalls = 0;
    const preserveWId = "26262626-0003-4000-8000-000000000003";
    const preserveName = `${ids.scriptName}-r26-preserve`;
    const preserveWorker = baseMockWorker(preserveName, {
      workerId: preserveWId,
      onGetSecrets: () => {
        preserveSecretsCalls += 1;
        return cfErr(503, "Secrets inventory temporarily unavailable", 10053);
      },
    });
    const preserveGk = this.#workerGatekeeper("workers-r26-preserve", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: preserveName,
      workerId: preserveWId,
      access: "edit",
    });

    let firstSecretsCalls = 0;
    const firstWId = "26262626-0004-4000-8000-000000000004";
    const firstName = `${ids.scriptName}-r26-first`;
    const firstWorker = baseMockWorker(firstName, {
      workerId: firstWId,
      versions: [],
      versionDetails: { latest: () => cfNotFound("no latest") },
      onGetSecrets: () => {
        firstSecretsCalls += 1;
        return cfErr(503, "Secrets inventory temporarily unavailable", 10053);
      },
    });
    const firstGk = this.#workerGatekeeper("workers-r26-first", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: firstName,
      workerId: firstWId,
      access: "edit",
    });

    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };

    const router = createMockWorkersRouter({ workers: [rawWorker, legacyWorker, preserveWorker, firstWorker] });
    const forbidden = () =>
      Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });

    return withMockFetch(
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const auth =
          (input instanceof Request ? input.headers.get("authorization") : null) ??
          (init?.headers instanceof Headers
            ? init.headers.get("authorization")
            : Array.isArray(init?.headers)
              ? init.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1]
              : (init?.headers as Record<string, string> | undefined)?.authorization ??
                (init?.headers as Record<string, string> | undefined)?.Authorization);
        const parsed = new URL(url);
        if (auth?.endsWith("oauth-r26-modern-denied") && parsed.pathname.includes(`/workers/workers/${rawWId}/versions`)) {
          return forbidden();
        }
        return router(input, init);
      },
      async () => {
      const deniedQ = mkObserverQueue(rawGk, modernVersionDeniedObserverId);
      const modernDeniedErr = await captureErr(() => openWorkerSession(rawGk, deniedQ, async (s) => s.getScriptContent({ versionId: v1 })));

      const fullQ = mkObserverQueue(rawGk, fullAccessObserverId);
      let modernAllowedVersionId: string | null = null;
      await openWorkerSession(rawGk, fullQ, async (s) => {
        const res = await s.getScriptContent({ versionId: v1 });
        modernAllowedVersionId = res.versionId ?? null;
      });
      const modernRawSubresources = fullQ.observations.at(-1)?.subresources ?? [];

      const legacyQ = new RecordingApprovalQueue();
      let legacyAllowedVersionId: string | null = null;
      await openWorkerSession(legacyGk, legacyQ, async (s) => {
        const res = await s.getScriptContent({ versionId: v1 });
        legacyAllowedVersionId = res.versionId ?? null;
      });
      const legacyRawSubresources = legacyQ.observations.at(-1)?.subresources ?? [];

      const preserveQ = new RecordingApprovalQueue();
      let preserveVersionId: string | null = null;
      await openWorkerSession(preserveGk, preserveQ, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v2"); } };' }],
          keepBindings: true,
        });
        preserveVersionId = up.versionId;
      });
      const preserveCallsAfterCodeOnly = preserveSecretsCalls;

      // Now a binding-modifying upload on a fresh gatekeeper must still fetch /secrets and fail closed on 503.
      const modifyGk = this.#workerGatekeeper("workers-r26-modify", {
        userObjectId: editorUserId,
        accountId: ids.accountId,
        scriptName: preserveName,
        workerId: preserveWId,
        access: "edit",
      });
      const modifyQ = new RecordingApprovalQueue();
      const modifyErr = await captureErr(() =>
        openWorkerSession(modifyGk, modifyQ, async (s) =>
          s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v3"); } };' }],
            keepBindings: true,
            bindings: [{ name: "NEW_VAR", type: "plain_text", text: "value" }],
          }),
        ),
      );
      const preserveCallsAfterModify = preserveSecretsCalls;

      const firstQ = new RecordingApprovalQueue();
      let firstVersionId: string | null = null;
      await openWorkerSession(firstGk, firstQ, async (s) => {
        const up = await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: 'export default { fetch() { return new Response("v1"); } };' }],
          keepBindings: false,
          bindings: [{ name: "FIRST_VAR", type: "plain_text", text: "ok" }],
        });
        firstVersionId = up.versionId;
      });

      return {
        rawWId,
        legacyWId,
        v1,
        modernDeniedErr,
        modernAllowedVersionId,
        modernRawSubresources,
        legacyAllowedVersionId,
        legacyRawSubresources,
        preserveVersionId,
        preserveCallsAfterCodeOnly,
        modifyErr,
        preserveCallsAfterModify,
        firstVersionId,
        firstSecretsCalls,
      };
    },
    );
  }

  async runGetSettingsFallbackErrorRedactionScenario(
    editorUserId: string,
    deniedObserverId: string,
    workerDeniedObserverId: string,
    allowedObserverId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const activeVersionId = "27272727-0001-4000-8000-000000000001";
    const splitSecondVersionId = "27272727-0009-4000-8000-000000000009";
    const missingDetailWId = "27272727-0002-4000-8000-000000000002";
    const omittedBindingsWId = "27272727-0003-4000-8000-000000000003";
    const okFallbackWId = "27272727-0004-4000-8000-000000000004";
    const undeployedWId = "27272727-0005-4000-8000-000000000005";
    const splitWId = "27272727-0006-4000-8000-000000000006";
    const unknownStateWId = "27272727-0007-4000-8000-000000000007";
    const ok200OmittedWId = "27272727-000a-4000-8000-00000000000a";
    const zero200OmittedWId = "27272727-000b-4000-8000-00000000000b";
    const split200OmittedWId = "27272727-000c-4000-8000-00000000000c";
    const activeOmitted200WId = "27272727-000d-4000-8000-00000000000d";
    const transientErr200WId = "27272727-000e-4000-8000-00000000000e";
    const identityErr200WId = "27272727-000f-4000-8000-00000000000f";
    const version503Omitted200WId = "27272727-0010-4000-8000-000000000010";
    const legacy503Omitted200WId = "27272727-0011-4000-8000-000000000011";
    const versions503Omitted200WId = "27272727-0012-4000-8000-000000000012";
    const missingDetailName = `${ids.scriptName}-settings-missing-detail`;
    const omittedBindingsName = `${ids.scriptName}-settings-omitted-bindings`;
    const okFallbackName = `${ids.scriptName}-settings-ok-fallback`;
    const undeployedName = `${ids.scriptName}-settings-undeployed`;
    const splitName = `${ids.scriptName}-settings-split`;
    const unknownStateName = `${ids.scriptName}-settings-unknown`;
    const ok200OmittedName = `${ids.scriptName}-settings-200-omitted-ok`;
    const zero200OmittedName = `${ids.scriptName}-settings-200-omitted-zero`;
    const split200OmittedName = `${ids.scriptName}-settings-200-omitted-split`;
    const activeOmitted200Name = `${ids.scriptName}-settings-200-omitted-active-omitted`;
    const transientErr200Name = `${ids.scriptName}-settings-200-omitted-500`;
    const identityErr200Name = `${ids.scriptName}-settings-200-omitted-identity`;
    const version503Omitted200Name = `${ids.scriptName}-settings-200-omitted-ver503`;
    const legacy503Omitted200Name = `${ids.scriptName}-settings-200-omitted-leg503`;
    const versions503Omitted200Name = `${ids.scriptName}-settings-200-omitted-list503`;

    const missingDetailWorker = baseMockWorker(missingDetailName, {
      workerId: missingDetailWId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("Settings 404"),
      onGetVersion: (_ctx, vid, isModern) =>
        isModern && vid === "latest" ? cfOk({ id: activeVersionId, number: 1 }) : cfNotFound("Version detail 404"),
    });
    const omittedBindingsWorker = baseMockWorker(omittedBindingsName, {
      workerId: omittedBindingsWId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("Settings 404"),
      onGetVersion: (_ctx, _vid, isModern) =>
        isModern
          ? cfOk({ id: activeVersionId, number: 1, compatibility_date: "2026-01-20", compatibility_flags: ["nodejs_compat"] })
          : cfNotFound("Legacy version 404"),
    });
    const okFallbackWorker = baseMockWorker(okFallbackName, {
      workerId: okFallbackWId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-1", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () => cfNotFound("Settings 404"),
      onGetVersion: (_ctx, _vid, isModern) =>
        isModern
          ? cfOk({
              id: activeVersionId,
              number: 1,
              compatibility_date: "2026-01-20",
              compatibility_flags: ["nodejs_compat"],
              bindings: [{ name: "MY_KV", type: "kv_namespace" }],
            })
          : cfNotFound("Legacy version 404"),
    });

    const missingDetailGk = this.#workerGatekeeper("workers-gs-missing-detail", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: missingDetailName,
      workerId: missingDetailWId,
      access: "read",
    });
    const omittedBindingsGk = this.#workerGatekeeper("workers-gs-omitted-bindings", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: omittedBindingsName,
      workerId: omittedBindingsWId,
      access: "read",
    });
    const undeployedWorker = baseMockWorker(undeployedName, {
      workerId: undeployedWId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [],
      onGetSettings: () => cfNotFound("Settings 404"),
      onGetVersion: (ctx, _vid, isModern) => isModern && ctx.url.searchParams.has("include") ? cfNotFound("Modules 404") : undefined,
      onGetScriptContent: () => cfNotFound("Content 404"),
    });
    const splitWorker = baseMockWorker(splitName, {
      workerId: splitWId,
      versions: [
        { id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" },
        { id: splitSecondVersionId, number: 2, created_on: "2026-01-15T00:00:01Z" },
      ],
      deployments: [
        {
          id: "dep-split",
          created_on: "2026-01-15T00:00:01Z",
          versions: [
            { version_id: activeVersionId, percentage: 50 },
            { version_id: splitSecondVersionId, percentage: 50 },
          ],
        },
      ],
      onGetSettings: () => cfNotFound("Settings 404"),
    });
    const unknownStateWorker = baseMockWorker(unknownStateName, {
      workerId: unknownStateWId,
      versions: [],
      onGetSettings: () => cfNotFound("Settings 404"),
      onGetVersions: () => cfNotFound("Versions 404"),
      onGetVersion: () => cfNotFound("Latest 404"),
      onGetScriptContent: () => cfNotFound("Content 404"),
    });
    const ok200OmittedWorker = baseMockWorker(ok200OmittedName, {
      workerId: ok200OmittedWId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-200-ok", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () =>
        cfOk({
          compatibility_date: "2026-02-01",
          compatibility_flags: ["nodejs_compat"],
          observability: { enabled: true },
        }),
      onGetVersion: (_ctx, _vid, isModern) =>
        isModern
          ? cfOk({
              id: activeVersionId,
              number: 1,
              compatibility_date: "2025-12-01",
              bindings: [{ name: "ACTIVE_KV", type: "kv_namespace" }],
            })
          : cfNotFound("Legacy version 404"),
    });
    const zero200OmittedWorker = baseMockWorker(zero200OmittedName, {
      workerId: zero200OmittedWId,
      versions: [],
      onGetSettings: () =>
        cfOk({
          compatibility_date: "2026-02-02",
          compatibility_flags: ["nodejs_compat"],
        }),
    });
    const split200OmittedWorker = baseMockWorker(split200OmittedName, {
      workerId: split200OmittedWId,
      versions: [
        { id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" },
        { id: splitSecondVersionId, number: 2, created_on: "2026-01-15T00:00:01Z" },
      ],
      deployments: [
        {
          id: "dep-200-split",
          created_on: "2026-01-15T00:00:01Z",
          versions: [
            { version_id: activeVersionId, percentage: 50 },
            { version_id: splitSecondVersionId, percentage: 50 },
          ],
        },
      ],
      onGetSettings: () => cfOk({ compatibility_date: "2026-02-03" }),
    });
    const activeOmitted200Worker = baseMockWorker(activeOmitted200Name, {
      workerId: activeOmitted200WId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-200-active-omitted", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () => cfOk({ compatibility_date: "2026-02-04" }),
      onGetVersion: (_ctx, _vid, isModern) =>
        isModern
          ? cfOk({ id: activeVersionId, number: 1, compatibility_date: "2026-02-04" })
          : cfNotFound("Legacy version 404"),
    });
    const transientErr200Worker = baseMockWorker(transientErr200Name, {
      workerId: transientErr200WId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-200-500", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () => cfOk({ compatibility_date: "2026-02-05", observability: { enabled: true } }),
      onGetDeployments: () => Response.json({ success: false, errors: [{ code: 10000, message: "Internal error" }], messages: [] }, { status: 500 }),
    });
    const identityErr200Worker = baseMockWorker(identityErr200Name, {
      workerId: identityErr200WId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-200-id", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetWorker: () => cfOk({ id: "27272727-9999-4000-8000-000000000099", name: identityErr200Name }),
      onGetSettings: () => cfOk({ compatibility_date: "2026-02-06" }),
    });
    const version503Omitted200Worker = baseMockWorker(version503Omitted200Name, {
      workerId: version503Omitted200WId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-200-ver-503", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () => cfOk({ compatibility_date: "2026-02-07", observability: { enabled: true } }),
      onGetVersion: (_ctx, vid, isModern) =>
        isModern && vid === activeVersionId
          ? Response.json({ success: false, errors: [{ code: 10000, message: "Service unavailable" }], messages: [] }, { status: 503 })
          : undefined,
    });
    const legacy503Omitted200Worker = baseMockWorker(legacy503Omitted200Name, {
      workerId: legacy503Omitted200WId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-200-leg-503", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () => cfOk({ compatibility_date: "2026-02-08" }),
      onGetVersion: (_ctx, vid, isModern) =>
        vid !== activeVersionId
          ? undefined
          : isModern
            ? cfOk({ id: activeVersionId, number: 1, compatibility_date: "2026-02-08" })
            : Response.json({ success: false, errors: [{ code: 10000, message: "Service unavailable" }], messages: [] }, { status: 503 }),
    });
    const versions503Omitted200Worker = baseMockWorker(versions503Omitted200Name, {
      workerId: versions503Omitted200WId,
      versions: [{ id: activeVersionId, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-200-list-503", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: activeVersionId, percentage: 100 }] }],
      onGetSettings: () => cfOk({ compatibility_date: "2026-02-09" }),
      onGetVersions: (_ctx, isModern) =>
        isModern
          ? Response.json({ success: false, errors: [{ code: 10000, message: "Service unavailable" }], messages: [] }, { status: 503 })
          : undefined,
      onGetVersion: (_ctx, vid, isModern) =>
        isModern && vid === "latest"
          ? Response.json({ success: false, errors: [{ code: 10000, message: "Service unavailable" }], messages: [] }, { status: 503 })
          : undefined,
    });

    const okFallbackGk = this.#workerGatekeeper("workers-gs-ok-fallback", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: okFallbackName,
      workerId: okFallbackWId,
      access: "read",
    });
    const undeployedGk = this.#workerGatekeeper("workers-gs-undeployed", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: undeployedName,
      workerId: undeployedWId,
      access: "read",
    });
    const splitGk = this.#workerGatekeeper("workers-gs-split", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: splitName,
      workerId: splitWId,
      access: "read",
    });
    const unknownStateGk = this.#workerGatekeeper("workers-gs-unknown", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: unknownStateName,
      workerId: unknownStateWId,
      access: "read",
    });
    const ok200OmittedGk = this.#workerGatekeeper("workers-gs-200-omitted-ok", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: ok200OmittedName,
      workerId: ok200OmittedWId,
      access: "read",
    });
    const zero200OmittedGk = this.#workerGatekeeper("workers-gs-200-omitted-zero", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: zero200OmittedName,
      workerId: zero200OmittedWId,
      access: "read",
    });
    const split200OmittedGk = this.#workerGatekeeper("workers-gs-200-omitted-split", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: split200OmittedName,
      workerId: split200OmittedWId,
      access: "read",
    });
    const activeOmitted200Gk = this.#workerGatekeeper("workers-gs-200-omitted-active-omitted", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: activeOmitted200Name,
      workerId: activeOmitted200WId,
      access: "read",
    });
    const transientErr200Gk = this.#workerGatekeeper("workers-gs-200-omitted-500", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: transientErr200Name,
      workerId: transientErr200WId,
      access: "read",
    });
    const identityErr200Gk = this.#workerGatekeeper("workers-gs-200-omitted-identity", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: identityErr200Name,
      workerId: identityErr200WId,
      access: "read",
    });
    const version503Omitted200Gk = this.#workerGatekeeper("workers-gs-200-omitted-ver503", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: version503Omitted200Name,
      workerId: version503Omitted200WId,
      access: "read",
    });
    const legacy503Omitted200Gk = this.#workerGatekeeper("workers-gs-200-omitted-leg503", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: legacy503Omitted200Name,
      workerId: legacy503Omitted200WId,
      access: "read",
    });
    const versions503Omitted200Gk = this.#workerGatekeeper("workers-gs-200-omitted-list503", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: versions503Omitted200Name,
      workerId: versions503Omitted200WId,
      access: "read",
    });

    const exports = this.ctx.exports as unknown as TestExports;
    const mkObserverQueue = (gk: Fetcher<TestInspectableWorkerScriptGatekeeper>, observerId: string) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const res = await gk.verifyObserverAccess([{ id: "obs", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerId } }) }], desc.subresources ?? []);
        if (!res.allowedObserverIds.includes("obs")) throw new Error("Observer access denied");
      });

    const router = createMockWorkersRouter({
      workers: [
        missingDetailWorker,
        omittedBindingsWorker,
        okFallbackWorker,
        undeployedWorker,
        splitWorker,
        unknownStateWorker,
        ok200OmittedWorker,
        zero200OmittedWorker,
        split200OmittedWorker,
        activeOmitted200Worker,
        transientErr200Worker,
        identityErr200Worker,
        version503Omitted200Worker,
        legacy503Omitted200Worker,
        versions503Omitted200Worker,
      ],
    });
    const forbidden = () => Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });

    return withMockFetch(
      async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const auth =
          (input instanceof Request ? input.headers.get("authorization") : null) ??
          (init?.headers instanceof Headers
            ? init.headers.get("authorization")
            : Array.isArray(init?.headers)
              ? init.headers.find(([k]) => k.toLowerCase() === "authorization")?.[1]
              : (init?.headers as Record<string, string> | undefined)?.authorization ?? (init?.headers as Record<string, string> | undefined)?.Authorization);
        const parsed = new URL(url);
        if (auth?.endsWith("oauth-gs-denied") && parsed.pathname.includes(`/versions/${activeVersionId}`)) return forbidden();
        if (auth?.endsWith("oauth-gs-worker-denied") && parsed.pathname.includes("/workers/workers/")) return forbidden();
        return router(input, init);
      },
      async () => {
        const runErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
          try {
            await fn();
            return null;
          } catch (e) {
            return e instanceof Error ? e.message : String(e);
          }
        };

        const missingWorkerDeniedErr = await runErr(() => openWorkerSession(missingDetailGk, mkObserverQueue(missingDetailGk, workerDeniedObserverId), (s) => s.getSettings()));
        const missingQ = mkObserverQueue(missingDetailGk, deniedObserverId);
        const missingDetailErr = await runErr(() => openWorkerSession(missingDetailGk, missingQ, (s) => s.getSettings()));

        const omittedWorkerDeniedErr = await runErr(() => openWorkerSession(omittedBindingsGk, mkObserverQueue(omittedBindingsGk, workerDeniedObserverId), (s) => s.getSettings()));
        const omittedDeniedQ = mkObserverQueue(omittedBindingsGk, deniedObserverId);
        const omittedBindingsDeniedErr = await runErr(() => openWorkerSession(omittedBindingsGk, omittedDeniedQ, (s) => s.getSettings()));
        const omittedAllowedQ = mkObserverQueue(omittedBindingsGk, allowedObserverId);
        const omittedBindingsAllowedErr = await runErr(() => openWorkerSession(omittedBindingsGk, omittedAllowedQ, (s) => s.getSettings()));

        const undeployedDeniedErr = await runErr(() => openWorkerSession(undeployedGk, mkObserverQueue(undeployedGk, workerDeniedObserverId), (s) => s.getSettings()));
        const undeployedAllowedQ = mkObserverQueue(undeployedGk, allowedObserverId);
        const undeployedAllowedErr = await runErr(() => openWorkerSession(undeployedGk, undeployedAllowedQ, (s) => s.getSettings()));

        const splitDeniedErr = await runErr(() => openWorkerSession(splitGk, mkObserverQueue(splitGk, workerDeniedObserverId), (s) => s.getSettings()));
        const splitAllowedQ = mkObserverQueue(splitGk, allowedObserverId);
        const splitAllowedErr = await runErr(() => openWorkerSession(splitGk, splitAllowedQ, (s) => s.getSettings()));

        const unknownDeniedErr = await runErr(() => openWorkerSession(unknownStateGk, mkObserverQueue(unknownStateGk, workerDeniedObserverId), (s) => s.getSettings()));
        const unknownAllowedQ = mkObserverQueue(unknownStateGk, allowedObserverId);
        const unknownAllowedErr = await runErr(() => openWorkerSession(unknownStateGk, unknownAllowedQ, (s) => s.getSettings()));

        const rawHasVersionsDeniedErr = await runErr(() => openWorkerSession(undeployedGk, mkObserverQueue(undeployedGk, workerDeniedObserverId), (s) => s.getScriptContent()));
        const rawHasVersionsAllowedQ = mkObserverQueue(undeployedGk, allowedObserverId);
        const rawHasVersionsAllowedErr = await runErr(() => openWorkerSession(undeployedGk, rawHasVersionsAllowedQ, (s) => s.getScriptContent()));

        const rawUnknownDeniedErr = await runErr(() => openWorkerSession(unknownStateGk, mkObserverQueue(unknownStateGk, workerDeniedObserverId), (s) => s.getScriptContent()));
        const rawUnknownAllowedQ = mkObserverQueue(unknownStateGk, allowedObserverId);
        const rawUnknownAllowedErr = await runErr(() => openWorkerSession(unknownStateGk, rawUnknownAllowedQ, (s) => s.getScriptContent()));

        const okDeniedQ = mkObserverQueue(okFallbackGk, deniedObserverId);
        const okDeniedErr = await runErr(() => openWorkerSession(okFallbackGk, okDeniedQ, (s) => s.getSettings()));

        const okAllowedQ = mkObserverQueue(okFallbackGk, allowedObserverId);
        let okCompatibilityDate: string | undefined;
        await openWorkerSession(okFallbackGk, okAllowedQ, async (s) => {
          const settings = await s.getSettings();
          okCompatibilityDate = settings.compatibilityDate;
        });

        const ok200OmittedDeniedErr = await runErr(() => openWorkerSession(ok200OmittedGk, mkObserverQueue(ok200OmittedGk, deniedObserverId), (s) => s.getSettings()));
        const ok200OmittedAllowedQ = mkObserverQueue(ok200OmittedGk, allowedObserverId);
        let ok200OmittedSettingsJson = "";
        await openWorkerSession(ok200OmittedGk, ok200OmittedAllowedQ, async (s) => {
          ok200OmittedSettingsJson = JSON.stringify(await s.getSettings());
        });

        const zero200OmittedAllowedQ = mkObserverQueue(zero200OmittedGk, allowedObserverId);
        let zero200OmittedSettingsJson = "";
        await openWorkerSession(zero200OmittedGk, zero200OmittedAllowedQ, async (s) => {
          zero200OmittedSettingsJson = JSON.stringify(await s.getSettings());
        });

        const split200OmittedDeniedErr = await runErr(() => openWorkerSession(split200OmittedGk, mkObserverQueue(split200OmittedGk, workerDeniedObserverId), (s) => s.getSettings()));
        const split200OmittedAllowedQ = mkObserverQueue(split200OmittedGk, allowedObserverId);
        let split200OmittedSettingsJson = "";
        await openWorkerSession(split200OmittedGk, split200OmittedAllowedQ, async (s) => {
          split200OmittedSettingsJson = JSON.stringify(await s.getSettings());
        });

        const activeOmitted200DeniedErr = await runErr(() => openWorkerSession(activeOmitted200Gk, mkObserverQueue(activeOmitted200Gk, deniedObserverId), (s) => s.getSettings()));
        const activeOmitted200AllowedQ = mkObserverQueue(activeOmitted200Gk, allowedObserverId);
        let activeOmitted200SettingsJson = "";
        await openWorkerSession(activeOmitted200Gk, activeOmitted200AllowedQ, async (s) => {
          activeOmitted200SettingsJson = JSON.stringify(await s.getSettings());
        });

        const transientErr200DeniedErr = await runErr(() => openWorkerSession(transientErr200Gk, mkObserverQueue(transientErr200Gk, workerDeniedObserverId), (s) => s.getSettings()));
        const transientErr200AllowedQ = mkObserverQueue(transientErr200Gk, allowedObserverId);
        let transientErr200SettingsJson = "";
        await openWorkerSession(transientErr200Gk, transientErr200AllowedQ, async (s) => {
          transientErr200SettingsJson = JSON.stringify(await s.getSettings());
        });

        const identityErr200Err = await runErr(() => openWorkerSession(identityErr200Gk, mkObserverQueue(identityErr200Gk, allowedObserverId), (s) => s.getSettings()));

        const version503Omitted200DeniedErr = await runErr(() => openWorkerSession(version503Omitted200Gk, mkObserverQueue(version503Omitted200Gk, workerDeniedObserverId), (s) => s.getSettings()));
        const version503Omitted200AllowedQ = mkObserverQueue(version503Omitted200Gk, allowedObserverId);
        let version503Omitted200SettingsJson = "";
        await openWorkerSession(version503Omitted200Gk, version503Omitted200AllowedQ, async (s) => {
          version503Omitted200SettingsJson = JSON.stringify(await s.getSettings());
        });

        const legacy503Omitted200DeniedErr = await runErr(() => openWorkerSession(legacy503Omitted200Gk, mkObserverQueue(legacy503Omitted200Gk, deniedObserverId), (s) => s.getSettings()));
        const legacy503Omitted200AllowedQ = mkObserverQueue(legacy503Omitted200Gk, allowedObserverId);
        let legacy503Omitted200SettingsJson = "";
        await openWorkerSession(legacy503Omitted200Gk, legacy503Omitted200AllowedQ, async (s) => {
          legacy503Omitted200SettingsJson = JSON.stringify(await s.getSettings());
        });

        const versions503Omitted200DeniedErr = await runErr(() => openWorkerSession(versions503Omitted200Gk, mkObserverQueue(versions503Omitted200Gk, workerDeniedObserverId), (s) => s.getSettings()));
        const versions503Omitted200AllowedQ = mkObserverQueue(versions503Omitted200Gk, allowedObserverId);
        let versions503Omitted200SettingsJson = "";
        await openWorkerSession(versions503Omitted200Gk, versions503Omitted200AllowedQ, async (s) => {
          versions503Omitted200SettingsJson = JSON.stringify(await s.getSettings());
        });

        return {
          activeVersionId,
          okFallbackWId,
          ok200OmittedWId,
          zero200OmittedWId,
          split200OmittedWId,
          activeOmitted200WId,
          transientErr200WId,
          version503Omitted200WId,
          legacy503Omitted200WId,
          versions503Omitted200WId,
          missingWorkerDeniedErr,
          missingDetailErr,
          missingDetailObsCount: missingQ.observations.length,
          omittedWorkerDeniedErr,
          omittedBindingsDeniedErr,
          omittedBindingsDeniedObsCount: omittedDeniedQ.observations.length,
          omittedBindingsAllowedErr,
          omittedBindingsAllowedObsCount: omittedAllowedQ.observations.length,
          undeployedDeniedErr,
          undeployedAllowedErr,
          undeployedAllowedObsCount: undeployedAllowedQ.observations.length,
          splitDeniedErr,
          splitAllowedErr,
          splitAllowedObsCount: splitAllowedQ.observations.length,
          unknownDeniedErr,
          unknownAllowedErr,
          unknownAllowedObsCount: unknownAllowedQ.observations.length,
          rawHasVersionsDeniedErr,
          rawHasVersionsAllowedErr,
          rawHasVersionsAllowedObsCount: rawHasVersionsAllowedQ.observations.length,
          rawUnknownDeniedErr,
          rawUnknownAllowedErr,
          rawUnknownAllowedObsCount: rawUnknownAllowedQ.observations.length,
          okDeniedErr,
          okCompatibilityDate,
          okAllowedSubresources: okAllowedQ.observations.at(-1)?.subresources ?? [],
          ok200OmittedDeniedErr,
          ok200OmittedSettingsJson,
          ok200OmittedAllowedSubresources: ok200OmittedAllowedQ.observations.at(-1)?.subresources ?? [],
          zero200OmittedSettingsJson,
          zero200OmittedAllowedSubresources: zero200OmittedAllowedQ.observations.at(-1)?.subresources ?? [],
          split200OmittedDeniedErr,
          split200OmittedSettingsJson,
          split200OmittedAllowedSubresources: split200OmittedAllowedQ.observations.at(-1)?.subresources ?? [],
          activeOmitted200DeniedErr,
          activeOmitted200SettingsJson,
          activeOmitted200AllowedSubresources: activeOmitted200AllowedQ.observations.at(-1)?.subresources ?? [],
          transientErr200DeniedErr,
          transientErr200SettingsJson,
          transientErr200AllowedSubresources: transientErr200AllowedQ.observations.at(-1)?.subresources ?? [],
          identityErr200Err,
          version503Omitted200DeniedErr,
          version503Omitted200SettingsJson,
          version503Omitted200AllowedSubresources: version503Omitted200AllowedQ.observations.at(-1)?.subresources ?? [],
          legacy503Omitted200DeniedErr,
          legacy503Omitted200SettingsJson,
          legacy503Omitted200AllowedSubresources: legacy503Omitted200AllowedQ.observations.at(-1)?.subresources ?? [],
          versions503Omitted200DeniedErr,
          versions503Omitted200SettingsJson,
          versions503Omitted200AllowedSubresources: versions503Omitted200AllowedQ.observations.at(-1)?.subresources ?? [],
        };
      },
    );
  }

  /** Round 29: pre-auth live-state/binding errors in uploadVersion + setSubdomain, and omitted result_info pagination bounds. */
  async runRound29AuthAndPaginationBoundsScenario(
    editorUserId: string,
    deniedObserverId: string,
    allowedObserverId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const existingWId = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b29000";
    const existingWName = `${ids.scriptName}-r29-existing`;
    const existingV1 = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b29001";
    const zeroWId = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b29002";
    const zeroWName = `${ids.scriptName}-r29-zero`;
    const pagWId = "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b29003";
    const pagWName = `${ids.scriptName}-r29-pag`;

    const existingWorker = baseMockWorker(existingWName, {
      workerId: existingWId,
      versions: [{ id: existingV1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      settings: {
        compatibility_date: "2026-01-15",
        bindings: [
          { name: "KEEP_KV", type: "kv_namespace", namespace_id: "ns-1" },
          { name: "API_SECRET", type: "secret_text" },
        ],
      },
      versionDetails: {
        [existingV1]: {
          id: existingV1,
          number: 1,
          main_module: "index.js",
          compatibility_date: "2026-01-15",
          bindings: [
            { name: "KEEP_KV", type: "kv_namespace", namespace_id: "ns-1" },
            { name: "API_SECRET", type: "secret_text" },
          ],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      workerExtra: { subdomain: { previews_enabled: true } },
      subdomain: { enabled: true, previews_enabled: false }, // previews_enabled conflict -> indeterminate
    });
    const zeroWorker = baseMockWorker(zeroWName, {
      workerId: zeroWId,
      versions: [],
      settings: undefined,
      versionDetails: {},
      subdomain: { enabled: false, previews_enabled: false },
    });

    const pagIds = Array.from({ length: 20 }, (_, i) => `00000029-0000-4000-8000-${String(i + 1).padStart(12, "0")}`);
    let emptyPage2Mode = false;
    const pagWorker = baseMockWorker(pagWName, {
      workerId: pagWId,
      onGetVersions: async (ctx, isModern) => {
        if (isModern) {
          return Response.json({ success: false, errors: [{ code: 10007, message: "not found" }], messages: [] }, { status: 404 });
        }
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        const toRow = (id: string, idx: number) => ({ id, number: 20 - idx, created_on: "2026-01-15T00:00:00Z" });
        const slices: Record<number, Array<{ id: string; number: number; created_on: string }>> = {
          1: pagIds.slice(0, 8).map((id, i) => toRow(id, i)),
          2: emptyPage2Mode ? [] : pagIds.slice(8, 12).map((id, i) => toRow(id, 8 + i)),
          3: pagIds.slice(12, 20).map((id, i) => toRow(id, 12 + i)),
        };
        const items = slices[page] ?? [];
        const body =
          page === 2
            ? { success: true, errors: [], messages: [], result: { items } }
            : {
                success: true,
                errors: [],
                messages: [],
                result: { items },
                result_info: { page, per_page: 8, count: items.length, total_pages: 3, total_count: 20 },
              };
        return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      },
    });

    const existingGk = this.#workerGatekeeper("workers-r29-existing", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: existingWName,
      workerId: existingWId,
      access: "edit",
    });
    const zeroGk = this.#workerGatekeeper("workers-r29-zero", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: zeroWName,
      workerId: zeroWId,
      access: "edit",
    });
    const pagGk = this.#workerGatekeeper("workers-r29-pag", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: pagWName,
      workerId: pagWId,
      access: "edit",
    });

    const exports = this.ctx.exports as unknown as TestExports;
    const mkObserverQueue = (gk: Fetcher<TestInspectableWorkerScriptGatekeeper>, observerId: string) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const res = await gk.verifyObserverAccess([{ id: "obs", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerId } }) }], desc.subresources ?? []);
        if (!res.allowedObserverIds.includes("obs")) throw new Error("Observer access denied");
      });

    const baseRouter = createMockWorkersRouter({ workers: [existingWorker, zeroWorker, pagWorker] });
    const forbidden = () => Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    const mod = [{ filename: "index.js", content: "export default {};" }];

      return await withMockFetch(async (input, init) => {
        const auth = (input instanceof Request ? input.headers.get("authorization") : null) ?? new Headers(init?.headers).get("authorization");
        if (auth?.endsWith("oauth-r29-denied")) return forbidden();
        return baseRouter(input, init);
      }, async () => {
        const qDeniedMissing = mkObserverQueue(existingGk, deniedObserverId);
        const deniedMissingRemoveErr = await captureErr(() =>
          openWorkerSession(existingGk, qDeniedMissing, (s) => s.uploadVersion({ mainModule: "index.js", modules: mod, removeBindings: ["NO_SUCH_BINDING"] })),
        );
        const qDeniedPresent = mkObserverQueue(existingGk, deniedObserverId);
        const deniedPresentRemoveErr = await captureErr(() =>
          openWorkerSession(existingGk, qDeniedPresent, (s) => s.uploadVersion({ mainModule: "index.js", modules: mod, removeBindings: ["KEEP_KV"] })),
        );
        const qAllowedMissing = mkObserverQueue(existingGk, allowedObserverId);
        const allowedMissingRemoveErr = await captureErr(() =>
          openWorkerSession(existingGk, qAllowedMissing, (s) => s.uploadVersion({ mainModule: "index.js", modules: mod, removeBindings: ["NO_SUCH_BINDING"] })),
        );
        const qDeniedAssets = mkObserverQueue(existingGk, deniedObserverId);
        const deniedAssetsErr = await captureErr(() =>
          openWorkerSession(existingGk, qDeniedAssets, (s) =>
            s.uploadVersion({ mainModule: "index.js", modules: mod, bindings: [{ name: "ASSETS", type: "assets" }] }),
          ),
        );
        const qDeniedSecret = mkObserverQueue(existingGk, deniedObserverId);
        const deniedSecretScopeErr = await captureErr(() =>
          openWorkerSession(existingGk, qDeniedSecret, (s) => s.uploadVersion({ mainModule: "index.js", modules: mod, keepBindings: false })),
        );
        const qDeniedAlias = mkObserverQueue(zeroGk, deniedObserverId);
        const deniedZeroAliasErr = await captureErr(() =>
          openWorkerSession(zeroGk, qDeniedAlias, (s) => s.uploadVersion({ mainModule: "index.js", modules: mod, alias: "v1" })),
        );
        const qDeniedSub = mkObserverQueue(existingGk, deniedObserverId);
        const deniedSubdomainErr = await captureErr(() =>
          openWorkerSession(existingGk, qDeniedSub, (s) => s.setSubdomain({ enabled: true })),
        );
        const qAllowedSub = mkObserverQueue(existingGk, allowedObserverId);
        const allowedSubdomainErr = await captureErr(() =>
          openWorkerSession(existingGk, qAllowedSub, (s) => s.setSubdomain({ enabled: true })),
        );

        const qPag = new RecordingApprovalQueue();
        const stitchedIds = await openWorkerSession(pagGk, qPag, async (s) => (await s.listVersions({ page: 1, perPage: 20 })).map((v) => v.id));
        emptyPage2Mode = true;
        const emptyPage2Err = await captureErr(() =>
          openWorkerSession(pagGk, qPag, (s) => s.listVersions({ page: 1, perPage: 20 })),
        );

        return {
          deniedMissingRemoveErr,
          deniedPresentRemoveErr,
          allowedMissingRemoveErr,
          allowedMissingObsCount: qAllowedMissing.observations.length,
          deniedAssetsErr,
          deniedSecretScopeErr,
          deniedZeroAliasErr,
          deniedSubdomainErr,
          allowedSubdomainErr,
          allowedSubObsCount: qAllowedSub.observations.length,
          stitchedIds,
          expectedPagIds: pagIds,
          emptyPage2Err,
        };
      },
    );
  }

  /** Verifies pre-auth gating of upload export errors, per-subkey limits override, and deploy/rollback/delete preflight auth. */
  async runPreflightAuthAndPartialLimitsScenario(
    adminUserId: string,
    deniedObserverId: string,
    allowedObserverId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const v1 = "31313131-0001-4000-8000-000000000001";
    const v2 = "31313131-0002-4000-8000-000000000002";
    const missingV = "31313131-0099-4000-8000-000000000099";

    const doWId = "31313131-aaaa-4000-8000-000000000001";
    const doWName = `${ids.scriptName}-do-export`;
    const doWorker = baseMockWorker(doWName, {
      workerId: doWId,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-do", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1, percentage: 100 }] }],
      versionDetails: {
        [v1]: {
          id: v1,
          number: 1,
          compatibility_date: "2026-01-15",
          bindings: [],
          exports: { SecretRoomDO: { type: "durable_object" } },
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      settings: { compatibility_date: "2026-01-15", bindings: [] },
    });

    const limWId = "31313131-bbbb-4000-8000-000000000002";
    const limWName = `${ids.scriptName}-partial-limits`;
    const limWorker = baseMockWorker(limWName, {
      workerId: limWId,
      versions: [
        { id: v2, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      deployments: [{ id: "dep-lim", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1, percentage: 100 }] }],
      versionDetails: {
        [v2]: {
          id: v2,
          number: 2,
          compatibility_date: "2026-01-15",
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
        [v1]: {
          id: v1,
          number: 1,
          compatibility_date: "2026-01-15",
          bindings: [],
          limits: { cpu_ms: 50, subrequests: 100 },
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      settings: { compatibility_date: "2026-01-15", bindings: [], limits: { cpu_ms: 50, subrequests: 100 } },
    });

    const delWId = "31313131-cccc-4000-8000-000000000003";
    const delWName = `${ids.scriptName}-preflight-ops`;
    let breakDelSettings = false;
    const delWorker = baseMockWorker(delWName, {
      workerId: delWId,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-ops", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1, percentage: 100 }] }],
      versionDetails: {
        [v1]: {
          id: v1,
          number: 1,
          compatibility_date: "2026-01-15",
          bindings: [],
          modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa("export default {};") }],
        },
      },
      settings: { compatibility_date: "2026-01-15", bindings: [] },
      onGetSettings: () => (breakDelSettings ? cfNotFound("settings unavailable") : undefined),
    });

    const doGk = this.#workerGatekeeper("workers-pf-do", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: doWName,
      workerId: doWId,
      access: "admin",
    });
    const limPartialGk = this.#workerGatekeeper("workers-pf-lim-partial", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: limWName,
      workerId: limWId,
      access: "admin",
    });
    const limSubClearGk = this.#workerGatekeeper("workers-pf-lim-subclear", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: limWName,
      workerId: limWId,
      access: "admin",
    });
    const limFullGk = this.#workerGatekeeper("workers-pf-lim-full", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: limWName,
      workerId: limWId,
      access: "admin",
    });
    const limNullGk = this.#workerGatekeeper("workers-pf-lim-null", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: limWName,
      workerId: limWId,
      access: "admin",
    });
    const deployGk = this.#workerGatekeeper("workers-pf-deploy", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: delWName,
      workerId: delWId,
      access: "admin",
    });
    const rollbackGk = this.#workerGatekeeper("workers-pf-rollback", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: delWName,
      workerId: delWId,
      access: "admin",
    });
    const deleteGk = this.#workerGatekeeper("workers-pf-delete", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: delWName,
      workerId: delWId,
      access: "admin",
    });

    const exports = this.ctx.exports as unknown as TestExports;
    const mkObserverQueue = (gk: Fetcher<TestInspectableWorkerScriptGatekeeper>, observerId: string) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const res = await gk.verifyObserverAccess([{ id: "obs", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerId } }) }], desc.subresources ?? []);
        if (!res.allowedObserverIds.includes("obs")) throw new Error("Observer access denied");
      });
    const baseRouter = createMockWorkersRouter({ workers: [doWorker, limWorker, delWorker] });
    const forbidden = () => Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (e) {
        return e instanceof Error ? e.message : String(e);
      }
    };
    const mod = [{ filename: "index.js", content: "export default {};" }];

    return await withMockFetch(async (input, init) => {
      const auth = (input instanceof Request ? input.headers.get("authorization") : null) ?? new Headers(init?.headers).get("authorization");
      if (auth?.endsWith("oauth-pf-denied")) return forbidden();
      return baseRouter(input, init);
    }, async () => {
      // 1. DO export throw in uploadVersion gated behind observer auth
      const qDoDenied = mkObserverQueue(doGk, deniedObserverId);
      const doDeniedErr = await captureErr(() => openWorkerSession(doGk, qDoDenied, (s) => s.uploadVersion({ mainModule: "index.js", modules: mod })));
      const qDoAllowed = mkObserverQueue(doGk, allowedObserverId);
      const doAllowedErr = await captureErr(() => openWorkerSession(doGk, qDoAllowed, (s) => s.uploadVersion({ mainModule: "index.js", modules: mod })));

      // 2. Partial limits override rejected; explicit subkey clear, full override, and limits: null accepted
      const qLimPartial = new RecordingApprovalQueue();
      const partialLimitsErr = await captureErr(() =>
        openWorkerSession(limPartialGk, qLimPartial, (s) => s.uploadVersion({ mainModule: "index.js", modules: mod, settings: { limits: { cpu_ms: 100 } } })),
      );
      const qLimSubClear = new RecordingApprovalQueue();
      const subClearRes = await openWorkerSession(limSubClearGk, qLimSubClear, (s) =>
        s.uploadVersion({ mainModule: "index.js", modules: mod, settings: { limits: { cpu_ms: 100, subrequests: null } } }),
      );
      const qLimFull = new RecordingApprovalQueue();
      const fullLimitsRes = await openWorkerSession(limFullGk, qLimFull, (s) =>
        s.uploadVersion({ mainModule: "index.js", modules: mod, settings: { limits: { cpu_ms: 100, subrequests: 200 } } }),
      );
      const qLimNull = new RecordingApprovalQueue();
      const nullLimitsRes = await openWorkerSession(limNullGk, qLimNull, (s) =>
        s.uploadVersion({ mainModule: "index.js", modules: mod, settings: { limits: null } }),
      );

      // 3. deployVersion / rollbackDeployment / deleteScript observer auth on refusal and submission
      const qDepRefuseDenied = mkObserverQueue(deployGk, deniedObserverId);
      const deployRefuseDeniedErr = await captureErr(() =>
        openWorkerSession(deployGk, qDepRefuseDenied, (s) => s.deployVersion({ versions: [{ versionId: missingV, percentage: 100 }] })),
      );
      const qDepRefuseAllowed = mkObserverQueue(deployGk, allowedObserverId);
      const deployRefuseAllowedErr = await captureErr(() =>
        openWorkerSession(deployGk, qDepRefuseAllowed, (s) => s.deployVersion({ versions: [{ versionId: missingV, percentage: 100 }] })),
      );
      const qDepSubmitDenied = mkObserverQueue(deployGk, deniedObserverId);
      const deploySubmitDeniedErr = await captureErr(() =>
        openWorkerSession(deployGk, qDepSubmitDenied, (s) => s.deployVersion({ versions: [{ versionId: v1, percentage: 100 }] })),
      );
      const qDepSubmitAllowed = mkObserverQueue(deployGk, allowedObserverId);
      const deploySubmitRes = await openWorkerSession(deployGk, qDepSubmitAllowed, (s) =>
        s.deployVersion({ versions: [{ versionId: v1, percentage: 100 }] }),
      );

      const qRbRefuseDenied = mkObserverQueue(rollbackGk, deniedObserverId);
      const rollbackRefuseDeniedErr = await captureErr(() =>
        openWorkerSession(rollbackGk, qRbRefuseDenied, (s) => s.rollbackDeployment({ versionId: missingV })),
      );
      const qRbRefuseAllowed = mkObserverQueue(rollbackGk, allowedObserverId);
      const rollbackRefuseAllowedErr = await captureErr(() =>
        openWorkerSession(rollbackGk, qRbRefuseAllowed, (s) => s.rollbackDeployment({ versionId: missingV })),
      );
      const qRbSubmitDenied = mkObserverQueue(rollbackGk, deniedObserverId);
      const rollbackSubmitDeniedErr = await captureErr(() =>
        openWorkerSession(rollbackGk, qRbSubmitDenied, (s) => s.rollbackDeployment({ versionId: v1 })),
      );
      const qRbSubmitAllowed = mkObserverQueue(rollbackGk, allowedObserverId);
      const rollbackSubmitRes = await openWorkerSession(rollbackGk, qRbSubmitAllowed, (s) =>
        s.rollbackDeployment({ versionId: v1 }),
      );

      breakDelSettings = true;
      const qDelRefuseDenied = mkObserverQueue(deleteGk, deniedObserverId);
      const deleteRefuseDeniedErr = await captureErr(() => openWorkerSession(deleteGk, qDelRefuseDenied, (s) => s.deleteScript()));
      const qDelRefuseAllowed = mkObserverQueue(deleteGk, allowedObserverId);
      const deleteRefuseAllowedErr = await captureErr(() => openWorkerSession(deleteGk, qDelRefuseAllowed, (s) => s.deleteScript()));
      breakDelSettings = false;
      const qDelSubmitDenied = mkObserverQueue(deleteGk, deniedObserverId);
      const deleteSubmitDeniedErr = await captureErr(() => openWorkerSession(deleteGk, qDelSubmitDenied, (s) => s.deleteScript()));
      const qDelSubmitAllowed = mkObserverQueue(deleteGk, allowedObserverId);
      const deleteSubmitRes = await openWorkerSession(deleteGk, qDelSubmitAllowed, (s) => s.deleteScript());

      return {
        delWId,
        doDeniedErr,
        doAllowedErr,
        doAllowedObsCount: qDoAllowed.observations.length,
        partialLimitsErr,
        subClearVersionId: subClearRes.versionId,
        fullLimitsVersionId: fullLimitsRes.versionId,
        nullLimitsVersionId: nullLimitsRes.versionId,
        deployRefuseDeniedErr,
        deployRefuseAllowedErr,
        deployRefuseAllowedObsCount: qDepRefuseAllowed.observations.length,
        deploySubmitDeniedErr,
        deploySubmitStatus: deploySubmitRes.status,
        deploySubmitSubresources: qDepSubmitAllowed.observations.flatMap((o) => o.subresources ?? []),
        rollbackRefuseDeniedErr,
        rollbackRefuseAllowedErr,
        rollbackRefuseAllowedObsCount: qRbRefuseAllowed.observations.length,
        rollbackSubmitDeniedErr,
        rollbackSubmitStatus: rollbackSubmitRes.status,
        rollbackSubmitSubresources: qRbSubmitAllowed.observations.flatMap((o) => o.subresources ?? []),
        deleteRefuseDeniedErr,
        deleteRefuseAllowedErr,
        deleteRefuseAllowedObsCount: qDelRefuseAllowed.observations.length,
        deleteSubmitDeniedErr,
        deleteSubmitStatus: deleteSubmitRes.status,
        deleteSubmitSubresources: qDelSubmitAllowed.observations.flatMap((o) => o.subresources ?? []),
      };
    });
  }

  /** Round 31 Findings 1 & 2: exact version UUID auth on getVersion/getScriptContent + legacy-only deleteScript without modern version probe. */
  async runRound31VersionAuthAndLegacyDeleteScenario(
    adminUserId: string,
    latestOnlyObserverId: string,
    fullObserverId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const v1 = "00000001-0001-4000-8000-000000000001";
    const v2 = "00000002-0002-4000-8000-000000000002";
    const modName = `${ids.scriptName}-r31-mod`;
    const legName = `${ids.scriptName}-r31-leg`;
    const modWId = "32323232-aaaa-4000-8000-000000000001";
    const legWId = "32323232-bbbb-4000-8000-000000000002";

    const modWorker = baseMockWorker(modName, {
      workerId: modWId,
      versions: [
        { id: v2, number: 2, created_on: "2026-01-16T00:00:00Z" },
        { id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" },
      ],
      versionDetails: {
        [v2]: { id: v2, number: 2, compatibility_date: "2026-01-16", main_module: "index.js", modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa('export default { v: 2 };') }] },
        [v1]: { id: v1, number: 1, compatibility_date: "2026-01-15", main_module: "index.js", modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa('export default { v: 1 };') }] },
      },
      onGetVersion: (ctx, versionId, isModern) => {
        if (!isModern) return cfNotFound();
        // Observer with latestOnlyObserverId token can read latest/v2, but gets 403 on v1.
        if ((ctx.req.headers.get("authorization") ?? "").endsWith("r31-latest-only") && versionId === v1) {
          return cfErr(403, "Forbidden historical version", 10023);
        }
        return undefined;
      },
    });

    const legWorker = baseMockWorker(legName, {
      workerId: legWId,
      versions: [{ id: v1, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      deployments: [{ id: "dep-leg", created_on: "2026-01-15T00:00:00Z", versions: [{ version_id: v1, percentage: 100 }] }],
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : undefined),
      onGetVersion: (_ctx, _versionId, isModern) => (isModern ? cfNotFound() : undefined),
    });

    const modGk = this.#workerGatekeeper("workers-r31-mod", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: modName,
      workerId: modWId,
      access: "admin",
    });
    const legGk = this.#workerGatekeeper("workers-r31-leg", {
      userObjectId: adminUserId,
      accountId: ids.accountId,
      scriptName: legName,
      workerId: legWId,
      access: "admin",
    });

    const exports = this.ctx.exports as unknown as TestExports;
    const mkObserverQueue = (gk: Fetcher<TestInspectableWorkerScriptGatekeeper>, observerId: string) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const res = await gk.verifyObserverAccess([{ id: "obs", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerId } }) }], desc.subresources ?? []);
        if (!res.allowedObserverIds.includes("obs")) throw new Error("Observer access denied");
      });
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (e) { return e instanceof Error ? e.message : String(e); }
    };

    return await withMockWorkers({ workers: [modWorker, legWorker] }, async () => {
      // 1. Observer allowed on `latest` (v2) but 403 on `v1` must be denied on both getVersion(v1) and getScriptContent({ versionId: v1 }),
      // while still allowed on latest getScriptContent() and getVersion(v2).
      const qLatestVerDenied = mkObserverQueue(modGk, latestOnlyObserverId);
      const latestOnlyGetV1Err = await captureErr(() => openWorkerSession(modGk, qLatestVerDenied, (s) => s.getVersion(v1)));
      const qLatestContentDenied = mkObserverQueue(modGk, latestOnlyObserverId);
      const latestOnlyContentV1Err = await captureErr(() => openWorkerSession(modGk, qLatestContentDenied, (s) => s.getScriptContent({ versionId: v1 })));
      const qLatestContentOk = mkObserverQueue(modGk, latestOnlyObserverId);
      const latestContentRes = await openWorkerSession(modGk, qLatestContentOk, (s) => s.getScriptContent());

      // 2. Observer allowed on v1 succeeds on both getVersion(v1) and getScriptContent({ versionId: v1 }) with exact versioned subresources.
      const qFullVer = mkObserverQueue(modGk, fullObserverId);
      const fullVerV1 = await openWorkerSession(modGk, qFullVer, (s) => s.getVersion(v1));
      const qFullContent = mkObserverQueue(modGk, fullObserverId);
      const fullContentV1 = await openWorkerSession(modGk, qFullContent, (s) => s.getScriptContent({ versionId: v1 }));

      // 3. Legacy-only Worker deleteScript succeeds when modern /versions and /versions/latest return 404,
      // and authorizes only the bound worker subresource (no modern worker-version probe).
      const qLegDelete = mkObserverQueue(legGk, latestOnlyObserverId);
      const legDeleteRes = await openWorkerSession(legGk, qLegDelete, (s) => s.deleteScript());

      return {
        v1,
        v2,
        modWId,
        legWId,
        latestOnlyGetV1Err,
        latestOnlyContentV1Err,
        latestContentResolved: latestContentRes.modules.map((m) => m.filename),
        latestContentSubresources: qLatestContentOk.observations.flatMap((o) => o.subresources ?? []),
        fullVerV1Id: fullVerV1.id,
        fullVerV1Subresources: qFullVer.observations.flatMap((o) => o.subresources ?? []),
        fullContentV1Files: fullContentV1.modules.map((m) => m.filename),
        fullContentV1Subresources: qFullContent.observations.flatMap((o) => o.subresources ?? []),
        legDeleteStatus: legDeleteRes.status,
        legDeleteSubresources: qLegDelete.observations.flatMap((o) => o.subresources ?? []),
      };
    });
  }

  async runHandlePrivacyAndShortPageScenario(
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const resolvedUuid = "32323232-0001-4000-8000-000000000001";
    const otherUuid = "32323232-0002-4000-8000-000000000002";
    const v3Uuid = "32323232-0003-4000-8000-000000000003";
    const v4Uuid = "32323232-0004-4000-8000-000000000004";
    const wId = "32323232-aaaa-4000-8000-000000000001";
    const scriptName = `${ids.scriptName}-handle-privacy`;

    type ErrorMode = "ok" | "no_modern_modules" | "legacy_not_latest" | "raw_404" | "raw_empty" | "not_found" | "mismatch";
    let mode: ErrorMode = "ok";
    const shortListPages: number[] = [];

    const worker = baseMockWorker(scriptName, {
      workerId: wId,
      settings: { compatibility_date: "2026-01-15", usage_model: "standard" },
      versions: [{ id: resolvedUuid, number: 1, created_on: "2026-01-15T00:00:00Z" }],
      onPostVersions: () => cfOk({ id: resolvedUuid, number: 1 }),
      onGetVersions: (ctx, isModern) => {
        if (isModern) return cfNotFound("modern list 404");
        const page = Number(ctx.url.searchParams.get("page") ?? "1");
        shortListPages.push(page);
        if (mode === "legacy_not_latest") {
          return page === 1 ? cfOk({ items: [{ id: otherUuid, number: 2 }] }) : cfOk({ items: [] });
        }
        if (page === 1) {
          return cfOk({
            items: [
              { id: resolvedUuid, number: 4, created_on: "2026-01-15T00:00:04Z" },
              { id: otherUuid, number: 3, created_on: "2026-01-15T00:00:03Z" },
            ],
          });
        }
        if (page === 2) {
          return cfOk({
            items: [
              { id: v3Uuid, number: 2, created_on: "2026-01-15T00:00:02Z" },
              { id: v4Uuid, number: 1, created_on: "2026-01-15T00:00:01Z" },
            ],
          });
        }
        return cfOk({ items: [] });
      },
      onGetVersion: (ctx, versionId, isModern) => {
        if (mode === "not_found") return cfNotFound("not found");
        if (mode === "mismatch") {
          if (isModern && versionId === "latest") {
            return cfOk({ id: resolvedUuid, number: 4, main_module: "index.js", modules: [] });
          }
          return isModern
            ? cfOk({ id: otherUuid, number: 2, main_module: "index.js", modules: [] })
            : cfOk({ id: otherUuid, number: 2, resources: { bindings: [] } });
        }
        if (mode === "no_modern_modules") {
          return isModern
            ? cfOk({ id: resolvedUuid, number: 1, main_module: "index.js" })
            : cfNotFound("legacy 404");
        }
        if (mode === "legacy_not_latest") {
          if (isModern) {
            return versionId === "latest" ? cfOk({ id: otherUuid, number: 2 }) : cfNotFound("modern 404");
          }
          return cfOk({ id: resolvedUuid, number: 1, resources: { bindings: [] } });
        }
        if (mode === "raw_404" || mode === "raw_empty") {
          if (isModern) {
            return versionId === "latest" ? cfOk({ id: resolvedUuid, number: 1 }) : cfNotFound("modern 404");
          }
          return cfOk({ id: resolvedUuid, number: 1, resources: { bindings: [] } });
        }
          if (isModern) {
            const wantModules = Boolean(ctx.url.searchParams.get("include")?.includes("modules"));
          return cfOk({
            id: resolvedUuid,
            number: 1,
            main_module: "index.js",
            ...(wantModules
              ? {
                  modules: [
                    {
                      name: "index.js",
                      content_type: "application/javascript+module",
                      content_base64: btoa("export default {};"),
                    },
                  ],
                }
              : {}),
          });
        }
        return cfOk({ id: resolvedUuid, number: 1, resources: { bindings: [] } });
      },
      onGetScriptContent: () => {
        if (mode === "raw_404") return cfNotFound("raw 404");
        if (mode === "raw_empty") return new Response(null, { status: 204 });
        return new Response("export default {};", { status: 200, headers: { "content-type": "application/javascript+module" } });
      },
    });

    const gk = this.#workerGatekeeper("workers-handle-privacy", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName,
      workerId: wId,
      access: "edit",
    });
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (e) { return e instanceof Error ? e.message : String(e); }
    };

    return await withMockWorkers({ workers: [worker] }, async () => {
      const q = new RecordingApprovalQueue();
      const uploadRes = await openWorkerSession(gk, q, (s) =>
        s.uploadVersion({
          mainModule: "index.js",
          compatibilityDate: "2026-01-15",
          usageModel: "standard",
          modules: [{ filename: "index.js", content: "export default {};" }],
        }),
      );
      const provId = uploadRes.versionId;
      await gk.applyAction(q.actions.at(-1)!.id, new RpcStub(new TestGitCache()));

      mode = "no_modern_modules";
      const noModernModulesErr = await captureErr(() => openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getScriptContent({ versionId: provId })));
      mode = "legacy_not_latest";
      const legacyNotLatestErr = await captureErr(() => openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getScriptContent({ versionId: provId })));
      mode = "raw_404";
      const raw404Err = await captureErr(() => openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getScriptContent({ versionId: provId })));
      mode = "raw_empty";
      const rawEmptyErr = await captureErr(() => openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getScriptContent({ versionId: provId })));
      mode = "not_found";
      const contentNotFoundErr = await captureErr(() => openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getScriptContent({ versionId: provId })));
      const versionNotFoundErr = await captureErr(() => openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getVersion(provId)));
      mode = "mismatch";
      const contentMismatchErr = await captureErr(() => openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getScriptContent({ versionId: provId })));
      const versionMismatchErr = await captureErr(() => openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getVersion(provId)));
      const uploadMismatchErr = await captureErr(() =>
        openWorkerSession(gk, new RecordingApprovalQueue(), (s) =>
          s.uploadVersion({
            mainModule: "index.js",
            compatibilityDate: "2026-01-15",
            usageModel: "standard",
            modules: [{ filename: "index.js", content: "export default {};" }],
          }),
        ),
      );

      mode = "ok";
      const okContent = await openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getScriptContent({ versionId: provId }));
      const okVersion = await openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.getVersion(provId));
      shortListPages.length = 0;
      const shortList = await openWorkerSession(gk, new RecordingApprovalQueue(), (s) => s.listVersions({ page: 1, perPage: 10 }));

      return {
        provId,
        resolvedUuid,
        noModernModulesErr,
        legacyNotLatestErr,
        raw404Err,
        rawEmptyErr,
        contentNotFoundErr,
        versionNotFoundErr,
        contentMismatchErr,
        versionMismatchErr,
        uploadMismatchErr,
        okContentVersionId: okContent.versionId,
        okVersionId: okVersion.id,
        shortListIds: shortList.map((v) => v.id),
        shortListExpectedIds: [resolvedUuid, otherUuid, v3Uuid, v4Uuid],
        shortListPages: [...shortListPages],
      };
    });
  }

  /** Verifies exact source version UUID auth on staged getVersion after latest advances, plus indeterminate setSubdomain refusal at staging and apply. */
  async runStagedVersionAuthAndSubdomainIndeterminateScenario(
    editorUserId: string,
    obsAOnlyId: string,
    obsBOnlyId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const wId = "33333333-aaaa-4000-8000-000000000001";
    const versionA = "33333333-0001-4000-8000-000000000001";
    const versionB = "33333333-0002-4000-8000-000000000002";
    const wName = `${ids.scriptName}-exact-src`;
    let latestIsB = false;
    let modernSub: { enabled?: boolean; previews_enabled?: boolean } = { enabled: true, previews_enabled: true };
    let legacySub: { enabled?: boolean; previews_enabled?: boolean } = { enabled: true, previews_enabled: true };
    let applySubdomainPosts = 0;

    const mkVersion = (id: string, num: number, body: string) => ({
      id,
      number: num,
      created_on: `2026-01-1${num}T00:00:00Z`,
      compatibility_date: "2026-01-15",
      usage_model: "standard",
      main_module: "index.js",
      bindings: [{ name: `BIND_${num}`, type: "plain_text" }],
      modules: [{ name: "index.js", content_type: "application/javascript+module", content_base64: btoa(body) }],
    });
    const verA = mkVersion(versionA, 1, "export default 'A';");
    const verB = mkVersion(versionB, 2, "export default 'B';");
    const worker = baseMockWorker(wName, {
      workerId: wId,
      subdomain: legacySub,
      workerExtra: { subdomain: modernSub },
      settings: { compatibility_date: "2026-01-15", usage_model: "standard", bindings: verA.bindings },
      versions: [verA],
      versionDetails: { [versionA]: verA, [versionB]: verB },
      onGetWorker: () =>
        cfOk({
          id: wId,
          name: wName,
          created_on: "2026-01-10T00:00:00Z",
          updated_on: "2026-01-12T00:00:00Z",
          subdomain: modernSub,
          observability: { enabled: false },
          tail_consumers: [],
        }),
      onGetSubdomain: () => cfOk(legacySub),
      onPostSubdomain: () => {
        applySubdomainPosts += 1;
        return cfOk(legacySub);
      },
      onGetVersions: (_ctx, isModern) => {
        const items = latestIsB
          ? [{ id: versionB, number: 2, created_on: verB.created_on }, { id: versionA, number: 1, created_on: verA.created_on }]
          : [{ id: versionA, number: 1, created_on: verA.created_on }];
        return Response.json({
          success: true,
          result: isModern ? items : { items },
          result_info: { page: 1, per_page: 10, total_count: items.length, total_pages: 1 },
          errors: [],
          messages: [],
        });
      },
      onGetVersion: (_ctx, id) => {
        if (id === "latest") return cfOk(latestIsB ? verB : verA);
        if (id === versionB) return latestIsB ? cfOk(verB) : cfNotFound("version B not yet uploaded");
        if (id === versionA) return cfOk(verA);
        return undefined;
      },
    });

    const gk = this.#workerGatekeeper("workers-exact-src", {
      userObjectId: editorUserId,
      accountId: ids.accountId,
      scriptName: wName,
      workerId: wId,
      access: "edit",
    });
    const exports = this.ctx.exports as unknown as TestExports;
    const mkObserverQueue = (observerId: string) =>
      new RecordingApprovalQueue(undefined, async (desc) => {
        const res = await gk.verifyObserverAccess([{ id: "obs", verifier: exports.TestCloudflareVerifier({ props: { userObjectId: observerId } }) }], desc.subresources ?? []);
        if (!res.allowedObserverIds.includes("obs")) throw new Error("Observer access denied");
      });
    const router = createMockWorkersRouter({ workers: [worker] });
    const forbidden = () =>
      Response.json({ success: false, errors: [{ code: 10023, message: "Forbidden" }], messages: [] }, { status: 403 });
    const captureErr = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try { await fn(); return null; } catch (e) { return e instanceof Error ? e.message : String(e); }
    };

    return await withMockFetch(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof Request ? input.url : input.toString();
      const auth = (input instanceof Request ? input.headers.get("authorization") : null) ?? new Headers(init?.headers).get("authorization");
      if (auth?.endsWith("oauth-obs-b-only") && url.includes(versionA)) return forbidden();
      if (auth?.endsWith("oauth-obs-a-only") && url.includes(versionB)) return forbidden();
      return router(input, init);
    }, async () => {
      // 1. Stage upload while versionA is latest
      const qStage = new RecordingApprovalQueue();
      const uploaded = await openWorkerSession(gk, qStage, (s) =>
        s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default 'staged';" }],
        }),
      );
      const uploadActionId = qStage.actions.at(-1)!.id;

      // Newer version B becomes latest while upload is still pending
      latestIsB = true;

      // Stored sourceSubresources path: obsBOnly denied, obsAOnly allowed with exact versionA subresource
      const qStoredDenied = mkObserverQueue(obsBOnlyId);
      const storedDeniedErr = await captureErr(() => openWorkerSession(gk, qStoredDenied, (s) => s.getVersion(uploaded.versionId)));
      const qStoredAllowed = mkObserverQueue(obsAOnlyId);
      const storedAllowed = await openWorkerSession(gk, qStoredAllowed, (s) => s.getVersion(uploaded.versionId));
      const storedAllowedSubs = qStoredAllowed.observations.flatMap((o) => [...(o.subresources ?? [])]);

      // Fallback path (cleared sourceSubresources): obsBOnly still denied, obsAOnly still allowed with exact versionA
      await gk.clearActionSourceSubresourcesForTest(uploadActionId);
      const qFallbackDenied = mkObserverQueue(obsBOnlyId);
      const fallbackDeniedErr = await captureErr(() => openWorkerSession(gk, qFallbackDenied, (s) => s.getVersion(uploaded.versionId)));
      const qFallbackAllowed = mkObserverQueue(obsAOnlyId);
      const fallbackAllowed = await openWorkerSession(gk, qFallbackAllowed, (s) => s.getVersion(uploaded.versionId));
      const fallbackAllowedSubs = qFallbackAllowed.observations.flatMap((o) => [...(o.subresources ?? [])]);

      await gk.rejectAction(uploadActionId);

      // 2a. setSubdomain staging refuses modern/legacy disagreement on enabled or previews_enabled even with explicit previewsEnabled
      const qConflict = new RecordingApprovalQueue();
      modernSub = { enabled: true, previews_enabled: true };
      legacySub = { enabled: false, previews_enabled: true };
      const enabledConflictTrueErr = await captureErr(() =>
        openWorkerSession(gk, qConflict, (s) => s.setSubdomain({ enabled: true, previewsEnabled: true })),
      );
      const enabledConflictFalseErr = await captureErr(() =>
        openWorkerSession(gk, qConflict, (s) => s.setSubdomain({ enabled: true, previewsEnabled: false })),
      );
      modernSub = { enabled: true, previews_enabled: true };
      legacySub = { enabled: true, previews_enabled: false };
      const previewsConflictTrueErr = await captureErr(() =>
        openWorkerSession(gk, qConflict, (s) => s.setSubdomain({ enabled: true, previewsEnabled: true })),
      );
      const previewsConflictFalseErr = await captureErr(() =>
        openWorkerSession(gk, qConflict, (s) => s.setSubdomain({ enabled: true, previewsEnabled: false })),
      );

      // 2b. setSubdomain applyAction refuses null baseline fields when live modern/legacy disagree without dispatching POST
      modernSub = { enabled: true, previews_enabled: true };
      legacySub = { enabled: true, previews_enabled: true };
      const qApply = new RecordingApprovalQueue();
      await openWorkerSession(gk, qApply, (s) => s.setSubdomain({ enabled: false, previewsEnabled: false }));
      const subActionId = qApply.actions.at(-1)!.id;
      await gk.patchActionBaselineForTest(subActionId, { subdomainEnabled: null, previewsEnabled: null });
      modernSub = { enabled: true, previews_enabled: false };
      legacySub = { enabled: false, previews_enabled: true };
      const applyNullBaselineErr = await captureErr(() => gk.applyAction(subActionId, new RpcStub(new TestGitCache())));

      return {
        wId,
        versionA,
        provId: uploaded.versionId,
        storedDeniedErr,
        storedAllowedId: storedAllowed.id,
        storedAllowedSubs,
        fallbackDeniedErr,
        fallbackAllowedId: fallbackAllowed.id,
        fallbackAllowedSubs,
        enabledConflictTrueErr,
        enabledConflictFalseErr,
        previewsConflictTrueErr,
        previewsConflictFalseErr,
        conflictQueuedCount: qConflict.actions.length,
        applyNullBaselineErr,
        applySubdomainPosts,
      };
    });
  }

  async stageReconcileStagedScopeCases(
    adminUserId: string,
    editorUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const cases = {
      delete: { wid: "88888888-8888-4888-8888-888888888711", name: `${ids.scriptName}-r36-del`, userId: adminUserId, access: "admin" as const },
      secretUpload: { wid: "88888888-8888-4888-8888-888888888712", name: `${ids.scriptName}-r36-sec`, userId: adminUserId, access: "admin" as const },
      plainUpload: { wid: "88888888-8888-4888-8888-888888888713", name: `${ids.scriptName}-r36-plain`, userId: editorUserId, access: "edit" as const },
    };
    const mkWorker = (c: { wid: string; name: string }) => baseMockWorker(c.name, { workerId: c.wid });
    return await withMockWorkers({ workers: [mkWorker(cases.delete), mkWorker(cases.secretUpload), mkWorker(cases.plainUpload)] }, async () => {
      const gkDel = this.#workerGatekeeper("r36-del", {
        userObjectId: cases.delete.userId,
        accountId: ids.accountId,
        scriptName: cases.delete.name,
        workerId: cases.delete.wid,
        access: "admin",
      });
      const qDel = new RecordingApprovalQueue();
      await openWorkerSession(gkDel, qDel, async (s) => s.deleteScript());
      const delStagedId = qDel.actions[0]!.id;
      await gkDel.markActionStagedForRestartTest(delStagedId);
      const qDelRec = new RecordingApprovalQueue();
      const delRecRes = await openWorkerSession(gkDel, qDelRec, async (s) => s.reconcileStagedSubmission());

      const gkSec = this.#workerGatekeeper("r36-sec", {
        userObjectId: cases.secretUpload.userId,
        accountId: ids.accountId,
        scriptName: cases.secretUpload.name,
        workerId: cases.secretUpload.wid,
        access: "admin",
      });
      const qSec = new RecordingApprovalQueue();
      await openWorkerSession(gkSec, qSec, async (s) =>
        s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('sec'); } };" }],
          removeBindings: ["STRIPE_API_KEY"],
        }),
      );
      const secStagedId = qSec.actions[0]!.id;
      await gkSec.markActionStagedForRestartTest(secStagedId);
      const secAllocsBefore = await gkSec.listFileAllocKeys();
      const qSecRec = new RecordingApprovalQueue();
      const secRecRes = await openWorkerSession(gkSec, qSecRec, async (s) => s.reconcileStagedSubmission());

      const gkPlain = this.#workerGatekeeper("r36-plain", {
        userObjectId: cases.plainUpload.userId,
        accountId: ids.accountId,
        scriptName: cases.plainUpload.name,
        workerId: cases.plainUpload.wid,
        access: "edit",
      });
      const qPlain = new RecordingApprovalQueue();
      await openWorkerSession(gkPlain, qPlain, async (s) =>
        s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('plain'); } };" }],
        }),
      );
      const plainStagedId = qPlain.actions[0]!.id;
      await gkPlain.markActionStagedForRestartTest(plainStagedId);
      const plainAllocsBefore = await gkPlain.listFileAllocKeys();
      const qPlainRec = new RecordingApprovalQueue();
      const plainRecRes = await openWorkerSession(gkPlain, qPlainRec, async (s) => s.reconcileStagedSubmission());

      return {
        deleteReconcileStatus: delRecRes.status,
        deleteReconcileActionId: qDelRec.actions[0]!.id,
        secretReconcileStatus: secRecRes.status,
        secretReconcileActionId: qSecRec.actions[0]!.id,
        secretAllocsBefore: secAllocsBefore.length,
        plainReconcileStatus: plainRecRes.status,
        plainReconcileActionId: qPlainRec.actions[0]!.id,
        plainAllocsBefore: plainAllocsBefore.length,
      };
    });
  }

  async applyOrResubmitReconcileStagedScopeStep(
    userId: string,
    ids: { accountId: string; scriptName: string },
    caseKind: "delete" | "secretUpload" | "plainUpload",
    actionId: number | null,
  ) {
    const cfg =
      caseKind === "delete"
        ? { doName: "r36-del", wid: "88888888-8888-4888-8888-888888888711", name: `${ids.scriptName}-r36-del`, access: "admin" as const }
        : caseKind === "secretUpload"
          ? { doName: "r36-sec", wid: "88888888-8888-4888-8888-888888888712", name: `${ids.scriptName}-r36-sec`, access: "admin" as const }
          : { doName: "r36-plain", wid: "88888888-8888-4888-8888-888888888713", name: `${ids.scriptName}-r36-plain`, access: "edit" as const };
    const gk = this.#workerGatekeeper(cfg.doName, {
      userObjectId: userId,
      accountId: ids.accountId,
      scriptName: cfg.name,
      workerId: cfg.wid,
      access: cfg.access,
    });
    if (actionId !== null) {
      let applyErr: string | null = null;
      try {
        await gk.applyAction(actionId, new RpcStub(new TestGitCache()));
      } catch (err) {
        applyErr = err instanceof Error ? err.message : String(err);
      }
      const allocsAfter = (await gk.listFileAllocKeys()).length;
      return { applyErr, allocsAfter, resubmitStatus: null as string | null, resubmitActionId: null as number | null };
    }
    const q = new RecordingApprovalQueue();
    const res = await openWorkerSession(gk, q, async (s) => s.reconcileStagedSubmission());
    const allocsAfter = (await gk.listFileAllocKeys()).length;
    return {
      applyErr: null as string | null,
      allocsAfter,
      resubmitStatus: res.status,
      resubmitActionId: q.actions.at(-1)?.id ?? null,
    };
  }

  async runWorkerSecretScenario(adminUserId: string, ids: { accountId: string; scriptName: string }) {
    const v2 = "22222222-2222-4222-8222-222222222801";
    const deletes: string[] = [];
    const mk = (suffix: string, n: number, extra: Partial<MockWorkerConfig> = {}) =>
      baseMockWorker(`${ids.scriptName}-${suffix}`, { workerId: `88888888-8888-4888-8888-8888888888${n}`, ...extra });
    const main = mk("ws-main", 11, {
      onDeleteSecret: (_ctx, name) => {
        deletes.push(name);
        return cfOk(null);
      },
    });
    const omitted = mk("ws-omitted", 12, { onGetSecrets: () => cfOk(undefined) });
    const empty = mk("ws-empty", 13, { secrets: [] });
    const v2State = {
      versions: [{ id: v2, number: 2 }, { id: V1_UUID, number: 1 }],
      versionDetails: { [v2]: { id: v2, number: 2, compatibility_date: "2026-01-15", bindings: [{ name: "STRIPE_API_KEY", type: "secret_text" }] } },
    };
    const deployed = (versions: { version_id: string; percentage: number }[], id = "dep-s") => ({ deployments: [{ id, created_on: "2026-01-15T00:00:00Z", versions }] });
    const split = mk("ws-split", 14, { ...v2State, ...deployed([{ version_id: V1_UUID, percentage: 90 }, { version_id: v2, percentage: 10 }]) });
    // Only the legacy version API knows this Worker.
    const legacyOnly = mk("ws-legacy", 25, {
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : undefined),
      onGetVersion: (_ctx, _versionId, isModern) => (isModern ? cfNotFound() : undefined),
    });
    const mismatched = mk("ws-mismatch", 26, {
      onGetVersions: (_ctx, isModern) => (isModern ? cfNotFound() : undefined),
      onGetVersion: (_ctx, _versionId, isModern) => (isModern ? cfNotFound() : cfOk({ id: v2, number: 2 })),
    });
    const failing = (match: (pathname: string) => boolean): Partial<MockWorkerConfig> => ({
      onGetVersion: (ctx, _versionId, isModern) => (isModern && match(ctx.pathname) ? cfErr(500, "version read failed", 10000) : undefined),
    });
    const pinnedFails = mk("ws-pinned-fails", 28, failing((path) => !path.endsWith("/latest")));
    const latestFails = mk("ws-latest-fails", 29, failing((path) => path.endsWith("/latest")));
    const settingsFail = mk("ws-settings-fail", 30, { onGetSettings: () => cfErr(500, "settings read failed", 10000) });
    // `latest` names a version that neither lookup by ID returns.
    const detailMissing = mk("ws-no-detail", 31, { onGetVersion: (_ctx, versionId) => (versionId === "latest" ? undefined : cfNotFound()) });
    const historyDown = (ctx: { req: Request }) => (ctx.req.url.includes("deployable=true") ? cfErr(500, "history read failed", 10000) : undefined);
    const historyFails = mk("ws-history-fails", 32, { onGetVersions: historyDown });
    const undeployedHistoryFails = mk("ws-undep-history", 33, { ...v2State, ...deployed([{ version_id: V1_UUID, percentage: 100 }]), onGetVersions: historyDown });
    const undeployed = mk("ws-undep", 15, { ...v2State, ...deployed([{ version_id: V1_UUID, percentage: 100 }]) });
    const noDeploymentId = mk("ws-noid", 16, deployed([{ version_id: V1_UUID, percentage: 100 }], ""));
    // Both allocations keep one usable version ID, so only the raw rows reveal the split.
    const partial = mk("ws-partial", 18, deployed([{ version_id: V1_UUID, percentage: 90 }]));
    const malformed = mk("ws-malformed", 19, deployed([{ version_id: V1_UUID, percentage: 100 }, { version_id: "", percentage: 0 }]));
    const reshaped = mk("ws-reshaped", 20), drift = mk("ws-drift", 17);
    const oldVersions = Array.from({ length: 100 }, (_, i) => ({ id: `77777777-7777-4777-8777-${777777770000 + i}`, number: 100 - i }));
    const windowDeletes: string[] = [];
    const fullWindow = (suffix: string, n: number) => mk(suffix, n, { onDeleteSecret: () => { windowDeletes.push(suffix); return cfOk(null); }, versions: [{ id: V1_UUID, number: 101 }, ...oldVersions.slice(0, 99)], ...deployed([{ version_id: V1_UUID, percentage: 100 }]) });
    // A deployment lands while apply reads the version windows, which still have room.
    let raceArmed = false;
    const raced: MockWorkerConfig = mk("ws-raced", 23, {
      onDeleteSecret: () => { windowDeletes.push("ws-raced"); return cfOk(null); },
      onGetVersions: (ctx) => {
        if (raceArmed && ctx.req.url.includes("deployable=true")) Object.assign(raced, v2State, deployed([{ version_id: v2, percentage: 100 }], "dep-ci"));
        return undefined;
      },
    });
    // Only the version binds STORE_KEY; the script-level endpoint does not list it.
    const store = mk("ws-store", 24, { versionDetails: { [V1_UUID]: { id: V1_UUID, number: 1, compatibility_date: "2026-01-15", bindings: [{ name: "STRIPE_API_KEY", type: "secret_text" }, { name: "STORE_KEY", type: "secrets_store_secret" }] } } });
    const full = fullWindow("ws-full", 21), shifted = fullWindow("ws-shifted", 22);
    const fullUndeployed = Object.assign(fullWindow("ws-full-undep", 27), deployed([{ version_id: oldVersions[0]!.id, percentage: 100 }]));
    const errorOf = async (fn: () => Promise<unknown>): Promise<string | null> => {
      try {
        await fn();
        return null;
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    };
    const open = (worker: MockWorkerConfig, facet: string) => ({
      gk: this.#workerGatekeeper(facet, { userObjectId: adminUserId, accountId: ids.accountId, scriptName: worker.scriptName, workerId: worker.workerId, access: "admin" }),
      queue: new RecordingApprovalQueue(),
    });
    return await withMockWorkers({ workers: [main, omitted, empty, split, undeployed, noDeploymentId, drift, partial, malformed, reshaped, full, shifted, raced, store, legacyOnly, mismatched, fullUndeployed, pinnedFails, latestFails, settingsFail, detailMissing, historyFails, undeployedHistoryFails] }, async () => {
      const m = open(main, "ws-main");
      const listed = await openWorkerSession(m.gk, m.queue, (s) => s.listSecrets());
      const missing = await openWorkerSession(m.gk, m.queue, (s) => errorOf(() => s.deleteSecret("NOPE")));
      const blank = await openWorkerSession(m.gk, m.queue, (s) => errorOf(() => s.deleteSecret("  ")));
      const stagedBefore = m.queue.actions.length;
      const submitted = await openWorkerSession(m.gk, m.queue, (s) => s.deleteSecret("STRIPE_API_KEY"));
      const deletesWhilePending = deletes.length;
      await m.gk.applyAction(m.queue.actions.at(-1)!.id, new RpcStub(new TestGitCache()));

      const refusals: Record<string, string | null> = {};
      for (const [key, worker] of Object.entries({ omitted, split, undeployed, noDeploymentId, partial, malformed })) {
        const t = open(worker, `ws-${key}`);
        refusals[key] = await openWorkerSession(t.gk, t.queue, (s) => errorOf(() => s.deleteSecret("STRIPE_API_KEY")));
        if (t.queue.actions.length > 0) refusals[key] = "staged";
      }
      const o = open(omitted, "ws-omitted-list"), e = open(empty, "ws-empty");
      const omittedList = await openWorkerSession(o.gk, o.queue, (s) => errorOf(() => s.listSecrets()));
      const emptyList = await openWorkerSession(e.gk, e.queue, (s) => s.listSecrets());

      const d = open(drift, "ws-drift");
      await openWorkerSession(d.gk, d.queue, (s) => s.deleteSecret("STRIPE_API_KEY"));
      Object.assign(drift, deployed([{ version_id: V1_UUID, percentage: 100 }], "dep-other"), { versions: v2State.versions });
      const driftErr = await errorOf(() => d.gk.applyAction(d.queue.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      // Same deployment and version IDs, but the allocation drops below 100% after staging.
      const r = open(reshaped, "ws-reshaped");
      await openWorkerSession(r.gk, r.queue, (s) => s.deleteSecret("STRIPE_API_KEY"));
      Object.assign(reshaped, deployed([{ version_id: V1_UUID, percentage: 60 }], "dep-1"));
      const reshapedErr = await errorOf(() => r.gk.applyAction(r.queue.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      const f = open(full, "ws-full"), h = open(shifted, "ws-shifted");
      const denied = new RecordingApprovalQueue(undefined, async (d) => {
        if (d.subresources?.some((sub) => sub.includes("/legacy-version-exact/"))) throw new Error("version history denied");
      });
      const historyErr = await errorOf(() => openWorkerSession(f.gk, denied, (s) => s.deleteSecret("STRIPE_API_KEY")));
      const stagedWithoutHistory = denied.actions.length;
      for (const t of [f, h]) await openWorkerSession(t.gk, t.queue, (s) => s.deleteSecret("STRIPE_API_KEY"));
      const fullCard = JSON.stringify(f.queue.actions.at(-1)!.description), roomyCard = JSON.stringify(m.queue.actions.at(-1)!.description);
      const fullErr = await errorOf(() => f.gk.applyAction(f.queue.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      // The latest version and deployment stay the same; only the oldest version differs.
      shifted.versions = [{ id: V1_UUID, number: 101 }, ...oldVersions.slice(1)];
      const shiftedErr = await errorOf(() => h.gk.applyAction(h.queue.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      const c = open(raced, "ws-raced"), k = open(store, "ws-store");
      await openWorkerSession(c.gk, c.queue, (s) => s.deleteSecret("STRIPE_API_KEY"));
      raceArmed = true;
      const racedErr = await errorOf(() => c.gk.applyAction(c.queue.actions.at(-1)!.id, new RpcStub(new TestGitCache())));
      const storeErr = await errorOf(() => openWorkerSession(k.gk, k.queue, (s) => s.deleteSecret("STORE_KEY")));
      const u = open(undeployed, "ws-undep-denied");
      const denying = (...parts: string[]) => new RecordingApprovalQueue(undefined, async (d) => {
        if (d.subresources?.some((sub) => parts.some((part) => sub.includes(part)))) throw new Error("version read denied");
      });
      const attempt = async (t: ReturnType<typeof open>, queue: RecordingApprovalQueue) => ({
        err: await errorOf(() => openWorkerSession(t.gk, queue, (s) => s.deleteSecret("STRIPE_API_KEY"))),
        staged: queue.actions.length,
      });
      const l = open(legacyOnly, "ws-legacy");
      const access = {
        listOnly: await attempt(u, denying("/version/")),
        detailOnly: await attempt(u, denying("/worker-versions/")),
        legacyWithoutModern: await attempt(l, denying("/version/", "/worker-versions/", "/worker-version/")),
        errorWithDetail: await attempt(open(mismatched, "ws-mismatch"), denying("/worker-versions/")),
        errorWithoutDetail: await attempt(open(mismatched, "ws-mismatch-denied"), denying("/legacy-version-exact/")),
        refusalWithoutHistory: await attempt(open(fullUndeployed, "ws-full-undep"), denying("/legacy-version-exact/")),
        pinnedErrorWithDetail: await attempt(open(pinnedFails, "ws-pinned-fails"), denying("/worker-versions/", "/worker-version/")),
        pinnedErrorWithoutDetail: await attempt(open(pinnedFails, "ws-pinned-denied"), denying("/version/")),
        latestErrorWithoutDetail: await attempt(open(latestFails, "ws-latest-denied"), denying("/worker-version/")),
        settingsErrorWithoutVersions: await attempt(open(settingsFail, "ws-settings-fail"), denying("/version/", "/worker-versions/", "/worker-version/")),
        missingDetail: await attempt(open(detailMissing, "ws-no-detail"), denying("/version/", "/worker-versions/", "/worker-version/")),
        historyError: await attempt(open(historyFails, "ws-history"), denying("/worker-versions/", "/legacy-version-exact/")),
        refusalDespiteHistoryError: await attempt(open(undeployedHistoryFails, "ws-undep-history"), denying("/worker-versions/")),
        legacyWithoutDetail: await attempt(open(legacyOnly, "ws-legacy-denied"), denying("/legacy-version-exact/")),
      };
      return { access, racedErr, storeErr, fullCard, roomyCard, oldest: oldVersions[98]!.id, fullErr, shiftedErr, windowDeletes, historyErr, stagedWithoutHistory, listed, missing, blank, stagedBefore, submitted, deletesWhilePending, deletes, refusals, omittedList, emptyList, driftErr, reshapedErr };
    });
  }

  async runUploadSecretReplacementApprovalCardScenario(
    adminUserId: string,
    ids: { accountId: string; scriptName: string },
  ) {
    const v1 = "11111111-1111-4111-8111-111111111721";
    const mkSecWorker = (name: string, wid: string, extra: Partial<MockWorkerConfig> = {}) =>
      baseMockWorker(name, {
        workerId: wid,
        versions: [{ id: v1, number: 1 }],
        secrets: [
          { name: "STRIPE_API_KEY", type: "secret_text" },
          { name: "WEBHOOK_SECRET", type: "secret_text" },
        ],
        settings: {
          compatibility_date: "2026-01-15",
          bindings: [
            { name: "STRIPE_API_KEY", type: "secret_text" },
            { name: "WEBHOOK_SECRET", type: "secret_text" },
            { name: "PUBLIC_VAR", type: "plain_text", text: "ok" },
          ],
        },
        versionDetails: {
          [v1]: {
            id: v1,
            number: 1,
            compatibility_date: "2026-01-15",
            bindings: [
              { name: "STRIPE_API_KEY", type: "secret_text" },
              { name: "WEBHOOK_SECRET", type: "secret_text" },
              { name: "PUBLIC_VAR", type: "plain_text", text: "ok" },
            ],
          },
        },
        ...extra,
      });

    const wReplace = mkSecWorker(`${ids.scriptName}-sec-rep`, "88888888-8888-4888-8888-888888888721");
    const wDropAll = mkSecWorker(`${ids.scriptName}-sec-drop`, "88888888-8888-4888-8888-888888888722");
    const wUnverified = baseMockWorker(`${ids.scriptName}-sec-unv`, {
      workerId: "88888888-8888-4888-8888-888888888723",
      versions: [{ id: v1, number: 1 }],
      onGetSecrets: () => cfNotFound(),
      onGetSettings: () => cfOk({ compatibility_date: "2026-01-15" }),
      onGetVersion: (_ctx, _vid, isModern) => (isModern ? cfOk({ id: v1, number: 1, compatibility_date: "2026-01-15" }) : cfNotFound()),
    });
    const manySecretNames = Array.from({ length: 25 }, (_, i) => `LIVE_SECRET_${String(i + 1).padStart(2, "0")}`);
    const removedPaddingNames = Array.from({ length: 250 }, (_, i) => `REMOVED_BINDING_PADDING_NAME_${String(i).padStart(4, "0")}_EXTRA_LONG_LABEL`);
    const bigLiveBindings = [
      ...manySecretNames.map((name) => ({ name, type: "secret_text" as const })),
      ...removedPaddingNames.map((name) => ({ name, type: "plain_text" as const, text: "old" })),
    ];
    const wBigCard = baseMockWorker(`${ids.scriptName}-sec-big`, {
      workerId: "88888888-8888-4888-8888-888888888724",
      versions: [{ id: v1, number: 1 }],
      secrets: manySecretNames.map((name) => ({ name, type: "secret_text" as const })),
      settings: { compatibility_date: "2026-01-15", bindings: bigLiveBindings },
      versionDetails: { [v1]: { id: v1, number: 1, compatibility_date: "2026-01-15", bindings: bigLiveBindings } },
    });

    return await withMockWorkers({ workers: [wReplace, wDropAll, wUnverified, wBigCard] }, async () => {
      // 1. Explicit non-secret binding replacing a same-name live secret (keepBindings: true)
      const gkReplace = this.#workerGatekeeper("sec-rep", {
        userObjectId: adminUserId,
        accountId: ids.accountId,
        scriptName: wReplace.scriptName,
        workerId: wReplace.workerId,
        access: "admin",
      });
      const qReplace = new RecordingApprovalQueue();
      await openWorkerSession(gkReplace, qReplace, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          bindings: [{ name: "STRIPE_API_KEY", type: "plain_text", text: "public-override" }],
          keepBindings: true,
        });
      });

      // 2. Observer denial blocks both secret-replacing and non-secret binding uploads (no secret-name oracle)
      const gkDenied = this.#workerGatekeeper("sec-rep-deny", {
        userObjectId: adminUserId,
        accountId: ids.accountId,
        scriptName: wReplace.scriptName,
        workerId: wReplace.workerId,
        access: "admin",
      });
      const qDenied = new RecordingApprovalQueue("observer denied secret-replacement read");
      let deniedErr: string | null = null;
      let nonSecretDeniedErr: string | null = null;
      await openWorkerSession(gkDenied, qDenied, async (s) => {
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
            bindings: [{ name: "STRIPE_API_KEY", type: "plain_text", text: "public-override" }],
            keepBindings: true,
          });
        } catch (err) {
          deniedErr = err instanceof Error ? err.message : String(err);
        }
        try {
          await s.uploadVersion({
            mainModule: "index.js",
            modules: [{ filename: "index.js", content: "export default {};" }],
            bindings: [{ name: "UNRELATED_VAR", type: "plain_text", text: "ok" }],
            keepBindings: true,
          });
        } catch (err) {
          nonSecretDeniedErr = err instanceof Error ? err.message : String(err);
        }
      });

      // 3. keepBindings: false replacing STRIPE_API_KEY and removing WEBHOOK_SECRET (no duplicate names)
      const gkDrop = this.#workerGatekeeper("sec-drop", {
        userObjectId: adminUserId,
        accountId: ids.accountId,
        scriptName: wDropAll.scriptName,
        workerId: wDropAll.workerId,
        access: "admin",
      });
      const qDrop = new RecordingApprovalQueue();
      await openWorkerSession(gkDrop, qDrop, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          bindings: [{ name: "STRIPE_API_KEY", type: "plain_text", text: "public-override" }],
          keepBindings: false,
        });
      });

      // 4. Unverified live secrets with keepBindings: false
      const gkUnv = this.#workerGatekeeper("sec-unv", {
        userObjectId: adminUserId,
        accountId: ids.accountId,
        scriptName: wUnverified.scriptName,
        workerId: wUnverified.workerId,
        access: "admin",
      });
      const qUnv = new RecordingApprovalQueue();
      await openWorkerSession(gkUnv, qUnv, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          keepBindings: false,
        });
      });

      // 5. Large Explicit bindings + Remove bindings saturating the 24 KiB upload-card budget still retain opening summary and Secret impact
      const gkBig = this.#workerGatekeeper("sec-big", {
        userObjectId: adminUserId,
        accountId: ids.accountId,
        scriptName: wBigCard.scriptName,
        workerId: wBigCard.workerId,
        access: "admin",
      });
      const qBig = new RecordingApprovalQueue();
      await openWorkerSession(gkBig, qBig, async (s) => {
        await s.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default {};" }],
          bindings: [
            ...manySecretNames.slice(0, 21).map((name) => ({ name, type: "plain_text" as const, text: "override" })),
            ...Array.from({ length: 250 }, (_, i) => ({ name: `CALLER_BINDING_PADDING_NAME_${String(i).padStart(4, "0")}_EXTRA_LONG_LABEL`, type: "plain_text" as const, text: "v" })),
          ],
          removeBindings: [...manySecretNames.slice(21), ...removedPaddingNames],
          keepBindings: true,
        });
      });
      const bigDesc = qBig.actions.at(-1)!.description;

      return {
        replaceAutoApprovable: qReplace.actions.at(-1)!.description.autoApprovable ?? false,
        replaceCard: JSON.stringify(qReplace.actions.at(-1)!.description),
        replaceObservedSubs: qReplace.observations.flatMap((o) => o.subresources ?? []),
        deniedErr,
        nonSecretDeniedErr,
        deniedStagedCount: qDenied.actions.length,
        dropAutoApprovable: qDrop.actions.at(-1)!.description.autoApprovable ?? false,
        dropCard: JSON.stringify(qDrop.actions.at(-1)!.description),
        unverifiedAutoApprovable: qUnv.actions.at(-1)!.description.autoApprovable ?? false,
        unverifiedCard: JSON.stringify(qUnv.actions.at(-1)!.description),
        unverifiedObservedSubs: qUnv.observations.flatMap((o) => o.subresources ?? []),
        bigAutoApprovable: bigDesc.autoApprovable ?? false,
        bigDescriptionIsComplete: bigDesc.descriptionIsComplete ?? false,
        bigDescription: bigDesc.description,
        bigCard: JSON.stringify(bigDesc),
        versionId: v1,
        replaceWorkerId: wReplace.workerId!,
        unverifiedWorkerId: wUnverified.workerId!,
      };
    });
  }
}





