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


}
