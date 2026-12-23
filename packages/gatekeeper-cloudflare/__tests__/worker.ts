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
  UserAccount,
} from "../src/cloudflare.js";
import {
  ALL_CLOUDFLARE_RESOURCES,
  WORKER_SCRIPT_RESOURCE,
  accountObservabilityUrl,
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
    return this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(facetName, () => ({
      class: exports.CloudflareWorkerScriptGatekeeper({ props }),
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
    // Pass 9 Finding 3: omitted `items` in legacy version list (when modern returns 404) confirms zero versions instead of failing closed as unavailable.
    const { value: raw404LegacyOmittedItems, subresources: raw404LegacyOmittedItemsSubresources } = await runCase(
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
      raw404LegacyOmittedItemsFormat: raw404LegacyOmittedItems.format,
      raw404LegacyOmittedItemsSubresources,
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

    // Pass 7 Finding 1: expired historical version (V1_UUID -> 404) falls back to live V2_UUID so collaborators are not locked out.
    const V2_UUID = "00000002-0002-4000-8000-000000000002";
    const fullResult = await withMockWorkers(
      {
        workers: [{
          ...baseMockWorker(ids.scriptName),
          versions: [{ id: V2_UUID, number: 2, created_on: "2026-01-16T00:00:00Z" }],
          versionDetails: {
            [V1_UUID]: () => cfNotFound(),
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

    return { fullResult, directLegacyListNoIdResult, metaOnlyResult, versionDeniedResult, modulesDeniedResult, transientError, indeterminateLegacy404Error };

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
}
