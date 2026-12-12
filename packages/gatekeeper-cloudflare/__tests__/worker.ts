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
import {
  CloudflareObservabilityGatekeeper,
  CloudflareVerifier,
  CloudflareWorkerScriptGatekeeper,
  GatekeeperUserImpl,
  GatekeeperVendor,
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
import type { CloudflareWorkerScriptSession } from "../src/worker-script-types";
import cloudflareDefaultExport from "../src/cloudflare.js";
export { default } from "../src/cloudflare.js";
export * from "../src/cloudflare.js";

/**
 * Undecorated subclass so vitest-pool-workers registers the WorkerEntrypoint in `ctx.exports`
 * under the capnweb-validate Vite plugin (matching gatekeeper-gitlab/gatekeeper-microsoft).
 */
export class TestVendor extends GatekeeperVendor {}
export class TestUser extends GatekeeperUserImpl {}
export class TestCloudflareVerifier extends CloudflareVerifier {}

// Workers RPC `Rpc.Stubify` / `Rpc.Serializable` hits TS2589 on recursive array unions like
// `WorkerJsonValue[]`, though capnweb and workerd serialize JSON values cleanly at runtime.
type TestJsonLeaf = null | boolean | number | string;
type TestJsonValue =
  | TestJsonLeaf
  | TestJsonLeaf[]
  | Record<string, TestJsonLeaf | TestJsonLeaf[] | Record<string, TestJsonLeaf>>;
type WorkerSessionHandle = CloudflareWorkerScriptSession & Disposable;
async function openWorkerSession(
  gk: Fetcher<CloudflareWorkerScriptGatekeeper>,
  queue: ApprovalQueue,
): Promise<WorkerSessionHandle> {
  return (await gk.startSession(queue)) as unknown as WorkerSessionHandle;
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
  TestVendor: Fetcher<TestVendor>;
  TestUser(options: { props: { userObjectId: string } }): Fetcher<TestUser>;
  TestCloudflareVerifier(options: {
    props: { userObjectId: string };
  }): Fetcher<TestCloudflareVerifier>;
  TestConnectCallback(options: { props: { label: string } }): Fetcher<TestConnectCallback>;
};

/**
 * Stands in for the git cache the overseer passes to `applyAction()`.
 */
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

/** Stands in for another user's Cloudflare account during an observer access check. */
class TestVerifier extends RpcTarget {
  /** The account IDs `checkTelemetryAccess` was asked about, in order. */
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
    onCredentialsExpired?: () => Promise<void>;
    onReconnectComplete?: (stageId: string) => Promise<void>;
  }
>();

/** Stands in for the Workshop's connect callback, which an account stores to report expiry. */
export class TestConnectCallback extends WorkerEntrypoint<Env, { label: string }> {
  async credentialsExpired(): Promise<void> {
    expiryNotices.push(this.ctx.props.label);
    await callbackHooks.get(this.ctx.props.label)?.onCredentialsExpired?.();
  }

  async credentialsRestored(): Promise<void> {}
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

/** Test double implementing `CloudflareVerifierApi` for collaborator observer checks on production DOs. */
class TestSubresourceVerifier extends RpcTarget {
  readonly asked: string[] = [];
  constructor(private readonly outcome: boolean | string) {
    super();
  }
  async hasObservabilityAccess(_accountId: string, _workerName?: string): Promise<boolean> {
    return this.outcome === true;
  }
  async checkTelemetryAccess(accountIds: string[]): Promise<boolean[]> {
    return accountIds.map(() => this.outcome === true);
  }
  async canAccessSubresources(subresources: string[]): Promise<boolean[]> {
    this.asked.push(...subresources);
    if (typeof this.outcome === "string") throw new Error(this.outcome);
    return subresources.map(() => this.outcome === true);
  }
}

function createContentFilterApprovalQueue(allowContentRead: boolean) {
  const submitted: Array<{ id: number; description: ActionDescription }> = [];
  class ContentFilterApprovalQueue extends RpcTarget {
    async submitAction(id: number, description: ActionDescription): Promise<void> {
      submitted.push({ id, description });
    }
    async authorizeObservation(description: ObservationDescription): Promise<void> {
      if (!allowContentRead && description.subresources?.some((s) => s.includes("/worker-content/"))) {
        throw new Error("Content read denied by observer");
      }
    }
  }
  return { queue: new RpcStub(new ContentFilterApprovalQueue()) as unknown as ApprovalQueue, submitted };
}

export class TestHooks extends DurableObject<Cloudflare.Env> {
  #gatekeeper(facetName: string, props: GatekeeperProps) {
    const exports = this.ctx.exports as unknown as TestExports;
    return this.ctx.facets.get<CloudflareObservabilityGatekeeper>(facetName, () => ({
      class: exports.CloudflareObservabilityGatekeeper({ props }),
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

  /**
   * Exercises `GatekeeperUserImpl.getGatekeeperClassFor(url)` across all 3 Cloudflare resource URLs,
   * verifies each production DO's `describe()`, `getTypeScriptTypes()`, `getAutoApprovableActions()`,
   * `getHistoricalSubresources()`, observer no-ops, and fail-closed `verifyObserverAccess`.
   */
  async inspectAllProductionGatekeepers(
    userObjectId: string,
    ids: { accountId: string; scriptName: string; workerName: string },
  ): Promise<{
    entries: Array<{
      resourceId: string;
      url: string;
      describedUrl: string;
      title: string;
      suggestedBindingName: string;
      typesLength: number;
      autoApprovableCount: number;
      autoApprovableTags: string[];
      historicalCount: number;
      observerAllowed: string[];
      observerError: string | null;
    }>;
  }> {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      if (
        (url.pathname.endsWith(`/workers/workers/${ids.scriptName}`) ||
          url.pathname.endsWith("/workers/workers/worker-billing-1")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: { id: "worker-billing-1", name: ids.scriptName },
        });
      }
      return origFetch(input, init);
    };

    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const urls = [
      accountObservabilityUrl(ids.accountId),
      workerObservabilityUrl(ids.accountId, ids.workerName),
      workerScriptUrl(ids.accountId, ids.scriptName),
    ];

    const entries: Array<{
      resourceId: string;
      url: string;
      describedUrl: string;
      title: string;
      suggestedBindingName: string;
      typesLength: number;
      autoApprovableCount: number;
      autoApprovableTags: string[];
      historicalCount: number;
      observerAllowed: string[];
      observerError: string | null;
    }> = [];

    try {
      for (let i = 0; i < urls.length; i++) {
        const url = urls[i]!;
        const resolved = await user.getGatekeeperClassFor(url);
        const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
          `prod-inspect-${userObjectId}-${i}`,
          () => ({ class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
        );
        const resourceId = resolved.resource.id ?? "";
        (resolved as unknown as Disposable)[Symbol.dispose]?.();
        const [desc, types, autoKinds, historical] = await Promise.all([
          gk.describe(),
          gk.getTypeScriptTypes(),
          gk.getAutoApprovableActions(),
          i >= 2 ? gk.getHistoricalSubresources() : Promise.resolve([]),
        ]);
        let observerAllowed: string[] = [];
        let observerError: string | null = null;
        if (i >= 2) {
          const allowTarget = new TestSubresourceVerifier(true);
          const denyTarget = new TestSubresourceVerifier(false);
          const errTarget = new TestSubresourceVerifier("Cloudflare probe HTTP 503");
          await gk.addObserver(
            "noop",
            new RpcStub(allowTarget) as unknown as Fetcher<GatekeeperUserVerifier>,
          );
          await gk.removeObserver("noop");
          const ok = await gk.verifyObserverAccess(
            [
              {
                id: "alice",
                verifier: new RpcStub(allowTarget) as unknown as Fetcher<GatekeeperUserVerifier>,
              },
              {
                id: "bob",
                verifier: new RpcStub(denyTarget) as unknown as Fetcher<GatekeeperUserVerifier>,
              },
            ],
            [`account/${ids.accountId}/worker/worker-billing-1`],
          );
          observerAllowed = ok.allowedObserverIds;
          try {
            await gk.verifyObserverAccess(
              [
                {
                  id: "flaky",
                  verifier: new RpcStub(errTarget) as unknown as Fetcher<GatekeeperUserVerifier>,
                },
              ],
              [`account/${ids.accountId}/worker/worker-billing-1`],
            );
          } catch (err) {
            observerError = err instanceof Error ? err.message : String(err);
          }
        }

        entries.push({
          resourceId,
          url,
          describedUrl: desc.url,
          title: desc.title,
          suggestedBindingName: desc.suggestedBindingName,
          typesLength: types.length,
          autoApprovableCount: autoKinds.length,
          autoApprovableTags: autoKinds.map((k) => k.tag),
          historicalCount: historical.length,
          observerAllowed,
          observerError,
        });
      }
      return { entries };
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  /** Exercises `GatekeeperUserImpl.startResourceConfigurator` across all 3 resource URL patterns. */
  async inspectAllConfigurators(
    userObjectId: string,
    accountId: string,
  ): Promise<{
    frames: Array<{ id: string; htmlLength: number; accountsCount: number }>;
  }> {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname.endsWith("/accounts")) {
        return Response.json({
          success: true,
          result: [{ id: accountId, name: "Production Account" }],
        });
      }
      return origFetch(input, undefined);
    };

    try {
      const exports = this.ctx.exports as unknown as TestExports;
      const user = exports.TestUser({ props: { userObjectId } });
      const frames: Array<{ id: string; htmlLength: number; accountsCount: number }> = [];
      for (const resource of ALL_CLOUDFLARE_RESOURCES) {
        const frame = await user.startResourceConfigurator(resource.urlPattern);
        const ui = frame.ui as unknown as {
          listAccounts(q: string): Promise<Array<{ value: string; title: string }>>;
        };
        const accounts = await ui.listAccounts("");
        const htmlLength = frame.iframeHtml.length;
        (frame as unknown as Disposable)[Symbol.dispose]?.();
        frames.push({
          id: resource.id ?? "",
          htmlLength,
          accountsCount: accounts.length,
        });
      }
      return { frames };
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  /**
   * Exercises pure Cloudflare OAuth incremental scope elevation end-to-end:
   * An existing OAuth account with only `workers-observability.read` triggers
   * `ensureResources([worker-script])`, completes the staged PKCE OAuth reconnect
   * requesting `workers-scripts.metadata_read` + `workers-scripts.edit`, and upgrades
   * via `commitReconnect` without losing observability access.
   */
  async runOAuthScopeElevationScenario(
    label: string,
    seededOAuthUserObjectId: string,
  ): Promise<{
    grantedBeforeCount: number;
    observabilityEnsureUrlBefore: string | null;
    workerEnsureUrlBefore: string | null;
    requestedScopes: string[];
    grantedAfterCount: number;
    workerEnsureUrlAfter: string | null;
  }> {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      if (url.pathname === "/oauth2/token") {
        return Response.json({
          access_token: "oauth-elevated-access-token",
          refresh_token: "oauth-elevated-refresh-token",
          expires_in: 3600,
          scope:
            "offline_access aig.read aig.run user-details.read account-settings.read workers-observability.read workers-scripts.metadata_read workers-scripts.edit",
        });
      }
      if (url.pathname.endsWith("/user")) {
        return Response.json({
          success: true,
          result: {
            id: "cf-user-oauth-elevate",
            email: "dev@example.com",
            first_name: "Dev",
            last_name: "User",
          },
        });
      }
      return origFetch(input, init);
    };

    try {
      const exports = this.ctx.exports as unknown as TestExports;
      const acctId = this.env.USER_ACCOUNT.idFromString(seededOAuthUserObjectId);
      const acct = this.env.USER_ACCOUNT.get(acctId);
      const cb = exports.TestConnectCallback({ props: { label: `oauth-${label}` } });
      await acct.setCallback(
        cb,
        "init-nonce-1",
        ["offline_access", "workers-observability.read"],
        false,
      );

      const user = exports.TestUser({ props: { userObjectId: seededOAuthUserObjectId } });
      const descBefore = await user.describe();
      const obsPattern = ALL_CLOUDFLARE_RESOURCES.find(
        (r) => r.id === "account-observability",
      )!.urlPattern;
      const workerPattern = ALL_CLOUDFLARE_RESOURCES.find(
        (r) => r.id === "worker-script",
      )!.urlPattern;

      const obsEnsureBefore = await user.ensureResources([obsPattern]);
      const workerEnsureBefore = await user.ensureResources([workerPattern]);
      if (!workerEnsureBefore?.url)
        throw new Error("Expected OAuth reconnect URL for worker-script");

      const initiationNonce = workerEnsureBefore.url.split("/").pop()!;
      const begun = await acct.beginOAuthFlow(initiationNonce);
      if (!begun) throw new Error("Expected begun OAuth flow");

      const handoff = await acct.acceptAuthCode("auth-code-elevated", begun.oauthNonce);
      if (!handoff) throw new Error("Expected reconnect handoff");
      const stageId = handoff.ticket.replace(/^reconnect-/, "");
      await user.commitReconnect(stageId);

      const descAfter = await user.describe();
      const workerEnsureAfter = await user.ensureResources([workerPattern]);

      return {
        grantedBeforeCount: descBefore.grantedResourceUrlPatterns?.length ?? 0,
        observabilityEnsureUrlBefore: obsEnsureBefore?.url ?? null,
        workerEnsureUrlBefore: workerEnsureBefore.url,
        requestedScopes: begun.scopes,
        grantedAfterCount: descAfter.grantedResourceUrlPatterns?.length ?? 0,
        workerEnsureUrlAfter: workerEnsureAfter?.url ?? null,
      };
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  /**
   * Exercises CloudflareWorkerScriptGatekeeper end-to-end:
   * - Read surface (`getSettings`, `getSubdomain`, `listVersions`, `getVersion`, `listDeployments`, `listSecrets`)
   *   with canonical `account/{id}/worker/{name}` observations and zero secret value exposure
   * - Forge runtime dynamic evaluator (`worker-version-upload`):
   *   - Code-only upload preserving bindings (`keepBindings` default `true`) -> `worker.version.upload` (`autoApprovable: true`)
   *   - Config-changing upload (`keepBindings: false` / `compatibilityDate`) -> `worker.version.upload_config` (`autoApprovable: false`)
   * - Multipart `FormData` upload execution preserving inherited bindings (`keep_bindings`) from `/settings`
   * - Canary split `deployVersion`, 100% `rollbackDeployment`, `putSecret` (redacted), `deleteSecret`, and `deleteScript`
   */
  async runWorkersDeployScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ): Promise<{
    scriptContentFormat: string;
    scriptContentModuleCount: number;
    scriptContentTotalBytes: number;
    scriptContentModules: Array<{
      filename: string;
      contentType: string;
      sizeBytes: number;
      content?: string;
      isBinary: boolean;
    }>;
    scriptContentObservationDescription: string;
    settingsCompatibilityDate: string | undefined;
    settingsBindingCount: number;
    settingsRuntimeSettings: Record<string, TestJsonValue> | undefined;
    settingsUnmodeledLiveFields: Record<string, TestJsonValue> | undefined;
    subdomainEnabled: boolean;
    subdomainPreviewsEnabled: boolean | null;
    versionsCount: number;
    versionDetailHandlers: string[] | undefined;
    deploymentsCount: number;
    secretsCount: number;
    readObservationSubresources: string[];
    codeOnlyUploadTag: string;
    codeOnlyUploadAutoApprovable: boolean;
    codeOnlyUploadAwaitDecision: boolean;
    codeOnlyUploadAppliedVersionId: string | undefined;
    uploadedMetadataKeepBindings: string[];
    uploadedMetadataCompatibilityDate: string | undefined;
    uploadedMetadataCompatibilityFlags: string[] | undefined;
    uploadedMetadataUsageModel: string | undefined;
    uploadedMetadataPlacement: TestJsonValue | undefined;
    uploadedMetadataLimits: TestJsonValue | undefined;
    clearFlagsUploadTag: string;
    clearFlagsUploadAutoApprovable: boolean;
    clearFlagsMetadataCompatibilityFlags: string[] | undefined;
    uploadedModuleText: string | null;
    configChangeUploadTag: string;
    configChangeUploadAutoApprovable: boolean;
    configChangeDescription: string;
    deployAutoApprovable: boolean;
    deploySubmittedBody: string | null;
    invalidSplitError: string;
    negativeSplitError: string;
    smokeTestSplitAllowed: boolean;
    rollbackAutoApprovable: boolean;
    rollbackSubmittedBody: string | null;
    putSecretAutoApprovable: boolean;
    putSecretLeaked: boolean;
    deleteSecretAutoApprovable: boolean;
    deleteScriptAutoApprovable: boolean;
  }> {
    const origFetch = globalThis.fetch;
    const uploadedMetadatas: Array<{
      keep_bindings?: string[];
      compatibility_date?: string;
      compatibility_flags?: string[];
      usage_model?: string;
      placement?: TestJsonValue;
      limits?: TestJsonValue;
    }> = [];
    let uploadedModuleText: string | null = null;
    const deploymentBodies: string[] = [];
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const p = url.pathname;

      if (p.endsWith(`/workers/scripts/${ids.scriptName}/settings`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2026-01-15",
            compatibility_flags: ["nodejs_compat"],
            usage_model: "standard",
            bindings: [
              { name: "KV_STORE", type: "kv_namespace" },
              { name: "STRIPE_API_KEY", type: "secret_text" },
            ],
            observability: { enabled: true },
            logpush: false,
            placement: { mode: "smart" },
            limits: { cpu_ms: 50 },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}`) && method === "GET") {
        const fd = new FormData();
        fd.append(
          "index.js",
          new File(['export default { fetch() { return new Response("live"); } };'], "index.js", {
            type: "application/javascript+module",
          }),
        );
        fd.append(
          "helper.wasm",
          new File([new Uint8Array([0x00, 0x61, 0x73, 0x6d])], "helper.wasm", {
            type: "application/wasm",
          }),
        );
        return new Response(fd);
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/subdomain`) && method === "GET") {
        return Response.json({
          success: true,
          result: { enabled: true, previews_enabled: false },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}`) ||
          p.endsWith("/workers/workers/worker-billing-1")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "worker-billing-1",
            name: ids.scriptName,
            subdomain: {
              enabled: true,
              previews_enabled: false,
              url: `https://${ids.scriptName}.example.workers.dev`,
              preview_url_suffix: `${ids.scriptName}.example.workers.dev`,
            },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            items: [
              {
                id: "ver-0001-existing",
                number: 1,
                metadata: {
                  created_on: "2026-03-01T00:00:00Z",
                  source: "wrangler",
                  author_email: "dev@example.com",
                  hasPreview: true,
                },
              },
            ],
          },
        });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions/ver-0001-existing`) ||
          p.endsWith("/workers/workers/worker-billing-1/versions/ver-0001-existing")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-0001-existing",
            number: 1,
            metadata: {
              created_on: "2026-03-01T00:00:00Z",
              source: "wrangler",
              hasPreview: true,
            },
            resources: {
              bindings: [{ name: "KV_STORE", type: "kv_namespace" }],
              script: { etag: "etag-v1", handlers: ["fetch"] },
              script_runtime: {
                compatibility_date: "2026-01-15",
                compatibility_flags: ["nodejs_compat"],
                usage_model: "standard",
              },
            },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) && method === "POST") {
        const fd = init?.body as FormData;
        const metaEntry = fd.get("metadata");
        const metaText =
          typeof metaEntry === "string"
            ? metaEntry
            : metaEntry && typeof metaEntry === "object" && "text" in metaEntry
              ? await (metaEntry as Blob).text()
              : "{}";
        const parsedMeta = JSON.parse(metaText) as {
          keep_bindings?: string[];
          compatibility_date?: string;
          compatibility_flags?: string[];
          usage_model?: string;
          placement?: TestJsonValue;
          limits?: TestJsonValue;
        };
        uploadedMetadatas.push(parsedMeta);
        const modEntry = fd.get("index.js");
        uploadedModuleText =
          typeof modEntry === "string"
            ? modEntry
            : modEntry && typeof modEntry === "object" && "text" in modEntry
              ? await (modEntry as Blob).text()
              : null;
        return Response.json({
          success: true,
          result: {
            id: "ver-0002-uploaded",
            number: 2,
            metadata: { hasPreview: true },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            deployments: [
              {
                id: "dep-0001",
                created_on: "2026-03-01T00:00:00Z",
                source: "api",
                annotations: { "workers/message": "initial release" },
                versions: [{ version_id: "ver-0001-existing", percentage: 100 }],
              },
            ],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "POST") {
        const rawBody =
          typeof init?.body === "string"
            ? init.body
            : input instanceof Request
              ? await input.clone().text()
              : "{}";
        deploymentBodies.push(rawBody);
        return Response.json({
          success: true,
          result: { id: `dep-000${deploymentBodies.length + 1}` },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "GET") {
        return Response.json({
          success: true,
          result: [{ name: "STRIPE_API_KEY", type: "secret_text" }],
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "PUT") {
        return Response.json({ success: true, result: { name: "API_KEY", type: "secret_text" } });
      }
      if (p.includes(`/workers/scripts/${ids.scriptName}/secrets/`) && method === "DELETE") {
        return Response.json({ success: true, result: null });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}`) && method === "DELETE") {
        return Response.json({ success: true, result: null });
      }
      return origFetch(input, init);
    };

    const makeQueue = () => {
      const submitted: Array<{ id: number; description: ActionDescription }> = [];
      const observations: ObservationDescription[] = [];
      class Q extends RpcTarget {
        async submitAction(id: number, description: ActionDescription): Promise<void> {
          submitted.push({ id, description });
        }
        async authorizeObservation(description: ObservationDescription): Promise<void> {
          observations.push(description);
        }
      }
      return { queue: new RpcStub(new Q()) as unknown as ApprovalQueue, submitted, observations };
    };

    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });

    try {
      const resolved = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.scriptName),
      );
      const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        `prod-ws-${userObjectId}`,
        () => ({ class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
      );
      (resolved as unknown as Disposable)[Symbol.dispose]?.();

      const q = makeQueue();
      const session = await openWorkerSession(gk, q.queue);

      // 1. Read surface
      const scriptContent = await session.getScriptContent();
      const settings = await session.getSettings();
      const subdomain = await session.getSubdomain();
      const versions = await session.listVersions({ deployable: true });
      const detail = await session.getVersion("ver-0001-existing");
      const deployments = await session.listDeployments();
      const secrets = await session.listSecrets();

      // 2. Code-only uploadVersion -> Forge dynamic evaluator keeps worker.version.upload (autoApprovable: true)
      await session.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('v2'); } };",
          },
        ],
        message: "canary v2",
        alias: "canary",
      });
      const codeOnlySubmission = q.submitted[0]!;
      await gk.applyAction(
        codeOnlySubmission.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      // 3. Config-changing uploadVersion -> Forge dynamic evaluator escalates to worker.version.upload_config (autoApprovable: false)
      await session.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('v3'); } };",
          },
        ],
        keepBindings: false,
        compatibilityDate: "2026-04-01",
      });
      const configChangeSubmission = q.submitted[1]!;
      await gk.rejectAction(configChangeSubmission.id);

      // 3b. Explicit compatibilityFlags: [] clears flags and escalates to manual review
      await session.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('v3-clear'); } };",
          },
        ],
        compatibilityFlags: [],
      });
      const clearFlagsSubmission = q.submitted[2]!;
      await gk.applyAction(
        clearFlagsSubmission.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      // 4. deployVersion canary split + validation checks (sum != 100 and 0% split)
      let invalidSplitError = "";
      try {
        await session.deployVersion({
          versions: [{ versionId: "ver-0002-uploaded", percentage: 60 }],
        });
      } catch (err) {
        invalidSplitError = err instanceof Error ? err.message : String(err);
      }
      let negativeSplitError = "";
      try {
        await session.deployVersion({
          versions: [
            { versionId: "ver-0001-existing", percentage: 110 },
            { versionId: "ver-0002-uploaded", percentage: -10 },
          ],
        });
      } catch (err) {
        negativeSplitError = err instanceof Error ? err.message : String(err);
      }
      // 100% / 0% smoke-test splits are allowed (#1399.9); reject so it does not affect the canary check below.
      await session.deployVersion({
        versions: [
          { versionId: "ver-0001-existing", percentage: 100 },
          { versionId: "ver-0002-uploaded", percentage: 0 },
        ],
        message: "0% smoke-test deployment",
      });
      const smokeTestSubmission = q.submitted[q.submitted.length - 1]!;
      const smokeTestSplitAllowed = smokeTestSubmission.description.autoApprovable === false;
      await gk.rejectAction(smokeTestSubmission.id);

      await session.deployVersion({
        versions: [
          { versionId: "ver-0001-existing", percentage: 80 },
          { versionId: "ver-0002-uploaded", percentage: 20 },
        ],
        message: "20% canary rollout",
      });
      const deploySubmission = q.submitted[q.submitted.length - 1]!;
      await gk.applyAction(
        deploySubmission.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      // 5. rollbackDeployment
      await session.rollbackDeployment({
        versionId: "ver-0001-existing",
        message: "revert canary",
      });
      const rollbackSubmission = q.submitted[q.submitted.length - 1]!;
      await gk.applyAction(
        rollbackSubmission.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      // 6. Secrets & deleteScript (never echo secret values, always manual approval)
      const SECRET_CANARY = "SUPER_SECRET_VALUE_DO_NOT_ECHO_42";
      await session.putSecret({ name: "API_KEY", text: SECRET_CANARY });
      const putSecretSubmission = q.submitted[q.submitted.length - 1]!;
      await session.deleteSecret("API_KEY");
      const deleteSecretSubmission = q.submitted[q.submitted.length - 1]!;
      await session.deleteScript();
      const deleteScriptSubmission = q.submitted[q.submitted.length - 1]!;
      (session as unknown as Disposable)[Symbol.dispose]?.();

      return {
        scriptContentFormat: scriptContent.format,
        scriptContentModuleCount: scriptContent.modules.length,
        scriptContentTotalBytes: scriptContent.totalBytes,
        scriptContentModules: scriptContent.modules,
        scriptContentObservationDescription: q.observations[0]?.description ?? "",
        settingsCompatibilityDate: settings.compatibilityDate,
        settingsBindingCount: settings.bindings.length,
        settingsRuntimeSettings: settings.runtimeSettings as
          | Record<string, TestJsonValue>
          | undefined,
        settingsUnmodeledLiveFields: settings.unmodeledLiveFields as
          | Record<string, TestJsonValue>
          | undefined,
        subdomainEnabled: subdomain.enabled,
        subdomainPreviewsEnabled: subdomain.previewsEnabled,
        versionsCount: versions.length,
        versionDetailHandlers: detail.handlers,
        deploymentsCount: deployments.length,
        secretsCount: secrets.length,
        readObservationSubresources: q.observations.flatMap((o) => o.subresources ?? []),
        codeOnlyUploadTag: codeOnlySubmission.description.actionKind?.tag ?? "",
        codeOnlyUploadAutoApprovable: codeOnlySubmission.description.autoApprovable,
        codeOnlyUploadAwaitDecision: codeOnlySubmission.description.awaitDecision ?? false,
        codeOnlyUploadAppliedVersionId: "ver-0002-uploaded",
        uploadedMetadataKeepBindings: uploadedMetadatas[0]?.keep_bindings ?? [],
        uploadedMetadataCompatibilityDate: uploadedMetadatas[0]?.compatibility_date,
        uploadedMetadataCompatibilityFlags: uploadedMetadatas[0]?.compatibility_flags,
        uploadedMetadataUsageModel: uploadedMetadatas[0]?.usage_model,
        uploadedMetadataPlacement: uploadedMetadatas[0]?.placement,
        uploadedMetadataLimits: uploadedMetadatas[0]?.limits,
        clearFlagsUploadTag: clearFlagsSubmission.description.actionKind?.tag ?? "",
        clearFlagsUploadAutoApprovable: clearFlagsSubmission.description.autoApprovable,
        clearFlagsMetadataCompatibilityFlags: uploadedMetadatas[1]?.compatibility_flags,
        uploadedModuleText,
        configChangeUploadTag: configChangeSubmission.description.actionKind?.tag ?? "",
        configChangeUploadAutoApprovable: configChangeSubmission.description.autoApprovable,
        configChangeDescription: configChangeSubmission.description.description,
        deployAutoApprovable: deploySubmission.description.autoApprovable,
        deploySubmittedBody: deploymentBodies[0] ?? null,
        invalidSplitError,
        negativeSplitError,
        smokeTestSplitAllowed,
        rollbackAutoApprovable: rollbackSubmission.description.autoApprovable,
        rollbackSubmittedBody: deploymentBodies[1] ?? null,
        putSecretAutoApprovable: putSecretSubmission.description.autoApprovable,
        putSecretLeaked: JSON.stringify(putSecretSubmission.description).includes(SECRET_CANARY),
        deleteSecretAutoApprovable: deleteSecretSubmission.description.autoApprovable,
        deleteScriptAutoApprovable: deleteScriptSubmission.description.autoApprovable,
      };
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  async runGetScriptContentScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ): Promise<{
    singleFileFormat: string;
    singleFileContent: string | undefined;
    emptyFormat: string;
    emptyTotalBytes: number;
    emptyModulesCount: number;
    observerRejected: boolean;
    observerError: string;
    observationLeakedSource: boolean;
  }> {
    const origFetch = globalThis.fetch;
    let mode: "single-js" | "empty-404" = "single-js";
    const SECRET_SOURCE = "const SECRET_WORKER_SOURCE_TOKEN = 'secret-code-123';";

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const p = url.pathname;

      if (p.endsWith(`/workers/scripts/${ids.scriptName}`) && method === "GET") {
        if (mode === "single-js") {
          return new Response(`${SECRET_SOURCE} addEventListener('fetch', () => {});`, {
            status: 200,
            headers: { "content-type": "application/javascript; charset=utf-8" },
          });
        }
        return Response.json(
          { success: false, errors: [{ code: 10007, message: "Script not found" }] },
          { status: 404 },
        );
      }
      if (p.endsWith(`/workers/workers/${ids.scriptName}`) && method === "GET") {
        return Response.json({
          success: true,
          result: { id: ids.scriptName, name: ids.scriptName },
        });
      }
      if (p.endsWith(`/workers/workers/${ids.scriptName}/versions/latest`) && method === "GET") {
        return Response.json(
          { success: false, errors: [{ code: 10007, message: "Version not found" }] },
          { status: 404 },
        );
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) && method === "GET") {
        return Response.json({ success: true, result: { items: [] } });
      }
      if (p.endsWith(`/workers/workers/${ids.scriptName}/versions`) && method === "GET") {
        return Response.json({ success: true, result: [] });
      }
      return origFetch(input, init);
    };

    const makeQueue = () => {
      const observations: ObservationDescription[] = [];
      class Q extends RpcTarget {
        async submitAction(): Promise<void> {}
        async authorizeObservation(description: ObservationDescription): Promise<void> {
          observations.push(description);
        }
      }
      return { queue: new RpcStub(new Q()) as unknown as ApprovalQueue, observations };
    };

    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });

    try {
      const resolved = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.scriptName),
      );
      const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        `prod-ws-content-${userObjectId}`,
        () => ({ class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
      );
      (resolved as unknown as Disposable)[Symbol.dispose]?.();

      const q = makeQueue();
      const session = await openWorkerSession(gk, q.queue);

      mode = "single-js";
      const singleFile = await session.getScriptContent();

      mode = "empty-404";
      const empty = await session.getScriptContent();

      // Observer access enforcement: unauthorized observer is rejected
      let observerRejected = false;
      let observerError = "";
      const unauthorizedQueue = new RpcStub(
        new (class extends RpcTarget {
          async submitAction(): Promise<void> {}
          async authorizeObservation(): Promise<void> {
            throw new Error("Observer access denied");
          }
        })(),
      ) as unknown as ApprovalQueue;
      const unauthorizedSession = await openWorkerSession(gk, unauthorizedQueue);
      try {
        await unauthorizedSession.getScriptContent();
      } catch (err) {
        observerRejected = true;
        observerError = err instanceof Error ? err.message : String(err);
      }
      (unauthorizedSession as unknown as Disposable)[Symbol.dispose]?.();
      (session as unknown as Disposable)[Symbol.dispose]?.();

      return {
        singleFileFormat: singleFile.format,
        singleFileContent: singleFile.modules[0]?.content,
        emptyFormat: empty.format,
        emptyTotalBytes: empty.totalBytes,
        emptyModulesCount: empty.modules.length,
        observerRejected,
        observerError,
        observationLeakedSource: q.observations.some((o) => o.description.includes(SECRET_SOURCE)),
      };
    } finally {
      globalThis.fetch = origFetch;
    }
  }
  async testVerifierRefreshFailure(
    userObjectId: string,
    subresources: string[],
  ): Promise<{
    threw: boolean;
    errorMessage: string;
  }> {
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/oauth2/token")) {
        return new Response("Service Unavailable", { status: 503 });
      }
      return new Response("Unexpected call", { status: 500 });
    };

    try {
      const exports = this.ctx.exports as unknown as TestExports;
      const verifier = exports.TestCloudflareVerifier({ props: { userObjectId } });
      await verifier.canAccessSubresources(subresources);
      return { threw: false, errorMessage: "" };
    } catch (err) {
      return { threw: true, errorMessage: err instanceof Error ? err.message : String(err) };
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  async runLargeUploadAndReturnShapeCheck(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ): Promise<{
    uploadReturnKeys: string[];
    serializedDescBytes: number;
    descriptionIsComplete: boolean;
    fileFieldsCount: number;
    verbatimFieldsCount: number;
    hasByteSummary: boolean;
    doubleApplyError: string;
    uploadCalls: number;
  }> {
    const facetName = `prod-ws-large-${userObjectId}`;
    const origFetch = globalThis.fetch;
    let uploadCalls = 0;
    let firstUploadStarted = false;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        url.endsWith(`/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}/versions`) &&
        method === "POST"
      ) {
        uploadCalls++;
        if (uploadCalls === 1) {
          // Set a plain JS flag (no cross-DO I/O object) so TestHooks can abort the facet mid-dispatch
          firstUploadStarted = true;
          return new Promise<Response>(() => {});
        }
        return new Response(
          JSON.stringify({
            success: true,
            result: { id: "ver-large", number: 2 },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        (url.endsWith(`/accounts/${ids.accountId}/workers/workers/${ids.scriptName}`) ||
          url.endsWith(`/accounts/${ids.accountId}/workers/workers/worker-large-1`)) &&
        method === "GET"
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            result: {
              id: "worker-large-1",
              name: ids.scriptName,
              subdomain: { enabled: false, previews_enabled: false },
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      if (
        url.includes(`/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}/versions`) &&
        method === "GET"
      ) {
        return new Response(
          JSON.stringify({
            success: true,
            result: { items: [{ id: "ver-large-0", number: 1 }] },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ success: true, result: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const submitted: Array<{ id: number; description: ActionDescription }> = [];
    class Q extends RpcTarget {
      async submitAction(id: number, description: ActionDescription): Promise<void> {
        submitted.push({ id, description });
      }
      async authorizeObservation(_description: ObservationDescription): Promise<void> {}
    }
    const queue = new RpcStub(new Q()) as unknown as ApprovalQueue;

    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });

    try {
      const resolved = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.scriptName),
      );
      const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(facetName, () => ({
        class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }));
      (resolved as unknown as Disposable)[Symbol.dispose]?.();

      const session = await openWorkerSession(gk, queue);
      const res = await session.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content:
              "export default { fetch() { return new Response('ok'); } };\n" + "//a".repeat(5000),
          },
          { filename: "helper.js", content: "export const x = 1;\n" + "//b".repeat(4000) },
          { filename: "small.js", content: "export const y = 2;" },
        ],
      });
      const desc = submitted[0]!.description;
      (session as unknown as Disposable)[Symbol.dispose]?.();

      // First apply crashes mid-dispatch; because claimBeforeApply is true, a restarted facet
      // must refuse to replay the orphaned claim and never issue a second POST /versions.
      const applyPromise = gk.applyAction(
        submitted[0]!.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );
      for (let tick = 0; tick < 200; tick++) {
        if (firstUploadStarted) break;
        await new Promise((r) => setTimeout(r, 5));
      }
      this.ctx.facets.abort(facetName, new Error("test: mid-dispatch crash"));
      try {
        await applyPromise;
      } catch {
        // expected facet abort mid-dispatch
      }
      let doubleApplyError = "";
      const resolved2 = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.scriptName),
      );
      const gk2 = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(facetName, () => ({
        class: resolved2.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }));
      (resolved2 as unknown as Disposable)[Symbol.dispose]?.();
      try {
        await gk2.applyAction(
          submitted[0]!.id,
          new RpcStub(new TestGitCache()) as unknown as GitCache,
        );
      } catch (err) {
        doubleApplyError = err instanceof Error ? err.message : String(err);
      }

      const fields = desc.fields ?? [];
      return {
        uploadReturnKeys: Object.keys(res).toSorted(),
        serializedDescBytes: JSON.stringify(desc).length,
        descriptionIsComplete: desc.descriptionIsComplete === true,
        fileFieldsCount: fields.filter((f) => f.kind === "file").length,
        verbatimFieldsCount: fields.filter((f) => f.kind === "text").length,
        hasByteSummary: fields.some(
          (f) => f.label === "Modules" && f.kind === "inline" && f.value.includes("B total"),
        ),
        doubleApplyError,
        uploadCalls,
      };
    } finally {
      globalThis.fetch = origFetch;
    }
  }

  /**
   * Exercises creatable `worker-script` lifecycle end-to-end:
   * - `GatekeeperVendor.createResource` validation & pending gatekeeper creation
   * - `GatekeeperUserImpl.startCreationConfigurator` HTML + account picker RPC
   * - Pending-state `describe()`, queued `uploadVersion`, blocked reads, fail-closed observer check
   * - `applyCreation`: missing config, missing deploy scope, 409 conflict without adoption,
   *   serialized concurrent calls, idempotent retry, mismatched retry rejection
   * - Post-creation transition on the same facet: applying the queued `uploadVersion` against a
   *   fresh Worker (404 on `/settings`), bound `describe()`, and `deleteScript`
   */
  async runWorkerCreationScenario(
    deployUserObjectId: string,
    otherDeployUserObjectId: string,
    editorOnlyUserObjectId: string,
    obsOnlyUserObjectId: string,
    ids: { accountId: string; otherAccountId: string; scriptName: string },
  ): Promise<{
    invalidNameError: string;
    unsupportedTypeError: string;
    creationConfigHtmlLength: number;
    creationConfigAccountsCount: number;
    adminUserHasAdminAccess: boolean;
    editorUserHasAdminAccess: boolean;
    editorElevationUrlReturned: boolean;
    adminElevationNoop: boolean;
    adminPublicGrantedPatterns: string[];
    oauthInvalidScopeHintPresent: boolean;
    unsupportedCreationConfigError: string;
    createdResourceId: string;
    creationAutoApprovable: boolean;
    creationImplementsRevert: boolean;
    pendingUrl: string;
    pendingSnippet: string;
    pendingReadError: string;
    pendingApplyError: string;
    pendingObserverAllowed: string[];
    queuedUploadAutoApprovable: boolean;
    queuedUploadMentionsPendingAccount: boolean;
    missingConfigError: string;
    missingScopeError: string;
    editorOnlyScopeError: string;
    conflictError: string;
    createApiCallCount: number;
    maxConcurrentCreates: number;
    transientCreateError: string;
    createdBody: { name?: string } | null;
    concurrentUrlsMatch: boolean;
    boundResourceUrl: string;
    idempotentRetryMatched: boolean;
    differentApproverError: string;
    differentAccountError: string;
    boundDescribeUrl: string;
    zeroVersionObserverAllowed: string[];
    zeroVersionSettingsOk: boolean;
    zeroVersionSubdomainOk: boolean;
    zeroVersionEmptyListsOk: boolean;
    deleteWorkerResourceCalls: number;
    uploadCallsAfterBind: number;
    deleteCallsAfterBind: number;
  }> {
    const facetName = `prod-ws-create-${deployUserObjectId}`;
    const origFetch = globalThis.fetch;
    let createApiCallCount = 0;
    let inFlightCreates = 0;
    let maxConcurrentCreates = 0;
    let createdBody: { name?: string } | null = null;
    let returnConflict = true;
    let failNextCreateWith500 = true;
    let workerCreated = false;
    let versionUploaded = false;
    let deleteWorkerResourceCalls = 0;
    let uploadCallsAfterBind = 0;
    let deleteCallsAfterBind = 0;

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      if (url.pathname.endsWith("/accounts") && method === "GET") {
        return Response.json({
          success: true,
          result: [{ id: ids.accountId, name: "Deploy Account" }],
        });
      }
      if (url.pathname === "/client/v4/user" && method === "GET") {
        return Response.json({ success: true, result: { id: "u-1", email: "dev@example.com" } });
      }
      if (
        url.pathname === `/client/v4/accounts/${ids.accountId}/workers/workers` &&
        method === "POST"
      ) {
        if (returnConflict) {
          return Response.json(
            { success: false, errors: [{ code: 10040, message: "Worker already exists" }] },
            { status: 409 },
          );
        }
        createApiCallCount++;
        inFlightCreates++;
        if (inFlightCreates > maxConcurrentCreates) maxConcurrentCreates = inFlightCreates;
        try {
          // Yield briefly so concurrent applyCreation calls would overlap if not serialized.
          await new Promise((r) => setTimeout(r, 25));
          if (failNextCreateWith500) {
            failNextCreateWith500 = false;
            return Response.json(
              {
                success: false,
                errors: [{ code: 10000, message: "Temporary upstream rate limit" }],
              },
              { status: 429 },
            );
          }
          const rawBody =
            typeof init?.body === "string"
              ? init.body
              : input instanceof Request
                ? await input.clone().text()
                : "{}";
          createdBody = JSON.parse(rawBody);
          workerCreated = true;
          return Response.json({
            success: true,
            result: { id: "worker-uuid-1", name: ids.scriptName },
          });
        } finally {
          inFlightCreates--;
        }
      }
      if (
        (url.pathname ===
          `/client/v4/accounts/${ids.accountId}/workers/workers/${ids.scriptName}` ||
          url.pathname === `/client/v4/accounts/${ids.accountId}/workers/workers/worker-uuid-1`) &&
        method === "GET"
      ) {
        if (!workerCreated) {
          return Response.json(
            {
              success: false,
              errors: [{ code: 10007, message: "workers.api.error.worker_not_found" }],
            },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: {
            id: "worker-uuid-1",
            name: ids.scriptName,
            observability: { enabled: true },
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
      }
      if (
        (url.pathname ===
          `/client/v4/accounts/${ids.accountId}/workers/workers/${ids.scriptName}` ||
          url.pathname === `/client/v4/accounts/${ids.accountId}/workers/workers/worker-uuid-1`) &&
        method === "DELETE"
      ) {
        deleteWorkerResourceCalls++;
        return Response.json({ success: true, errors: [], messages: [] });
      }
      if (
        !versionUploaded &&
        url.pathname.startsWith(
          `/client/v4/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}`,
        ) &&
        (method === "GET" || method === "DELETE")
      ) {
        return Response.json(
          {
            success: false,
            errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
          },
          { status: 404 },
        );
      }
      if (
        url.pathname ===
          `/client/v4/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}/settings` &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: { compatibility_date: "2026-01-01", compatibility_flags: [], bindings: [] },
        });
      }
      if (
        url.pathname ===
          `/client/v4/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}/secrets` &&
        method === "GET"
      ) {
        return Response.json({ success: true, result: [] });
      }
      if (
        url.pathname ===
          `/client/v4/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}/deployments` &&
        method === "GET"
      ) {
        return Response.json({ success: true, result: { deployments: [] } });
      }
      if (
        url.pathname.endsWith(
          `/client/v4/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}/versions`,
        ) &&
        method === "GET"
      ) {
        if (!versionUploaded) {
          return Response.json(
            {
              success: false,
              errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
            },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: { items: [{ id: "ver-init-1", number: 1 }] },
        });
      }
      if (
        url.pathname.endsWith(
          `/client/v4/accounts/${ids.accountId}/workers/workers/worker-uuid-1/versions`,
        ) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: versionUploaded ? [{ id: "ver-init-1", number: 1 }] : [],
        });
      }
      if (
        url.pathname ===
          `/client/v4/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}/versions` &&
        method === "POST"
      ) {
        uploadCallsAfterBind++;
        versionUploaded = true;
        return Response.json({
          success: true,
          result: { id: "ver-initial", number: 1 },
        });
      }
      if (
        url.pathname === `/client/v4/accounts/${ids.accountId}/workers/scripts/${ids.scriptName}` &&
        method === "DELETE"
      ) {
        deleteCallsAfterBind++;
        return Response.json({ success: true, result: { id: ids.scriptName } });
      }
      return Response.json(
        {
          success: false,
          errors: [{ code: 9999, message: `Unexpected ${method} ${url.pathname}` }],
        },
        { status: 500 },
      );
    };

    const exports = this.ctx.exports as unknown as TestExports;
    const vendor = exports.TestVendor;
    const deployUser = exports.TestUser({ props: { userObjectId: deployUserObjectId } });
    const editorOnlyUser = exports.TestUser({ props: { userObjectId: editorOnlyUserObjectId } });
    const deployVerifier = exports.TestCloudflareVerifier({
      props: { userObjectId: deployUserObjectId },
    });
    const otherVerifier = exports.TestCloudflareVerifier({
      props: { userObjectId: otherDeployUserObjectId },
    });
    const editorOnlyVerifier = exports.TestCloudflareVerifier({
      props: { userObjectId: editorOnlyUserObjectId },
    });
    const obsOnlyVerifier = exports.TestCloudflareVerifier({
      props: { userObjectId: obsOnlyUserObjectId },
    });
    const submitted: Array<{ id: number; description: ActionDescription }> = [];
    class Q extends RpcTarget {
      async submitAction(id: number, description: ActionDescription): Promise<void> {
        submitted.push({ id, description });
      }
      async authorizeObservation(_description: ObservationDescription): Promise<void> {}
    }
    const queue = new RpcStub(new Q()) as unknown as ApprovalQueue;

    try {
      let invalidNameError = "";
      try {
        await vendor.createResource("worker-script", "My-Upper");
      } catch (err) {
        invalidNameError = err instanceof Error ? err.message : String(err);
      }

      let unsupportedTypeError = "";
      try {
        await vendor.createResource("account-observability", "my-worker");
      } catch (err) {
        unsupportedTypeError = err instanceof Error ? err.message : String(err);
      }

      const creationFrame = await deployUser.startCreationConfigurator("worker-script", "create");
      const creationUi = creationFrame.ui as unknown as {
        listAccounts(q: string): Promise<Array<{ value: string; title: string }>>;
        hasWorkerAdminAccess(): Promise<boolean>;
      };
      const creationAccounts = await creationUi.listAccounts("");
      const adminUserHasAdminAccess = await creationUi.hasWorkerAdminAccess();
      const creationConfigHtmlLength = creationFrame.iframeHtml.length;
      (creationFrame as unknown as Disposable)[Symbol.dispose]?.();

      const editorCreationFrame = await editorOnlyUser.startCreationConfigurator(
        "worker-script",
        "create",
      );
      const editorCreationUi = editorCreationFrame.ui as unknown as {
        hasWorkerAdminAccess(): Promise<boolean>;
      };
      const editorUserHasAdminAccess = await editorCreationUi.hasWorkerAdminAccess();
      (editorCreationFrame as unknown as Disposable)[Symbol.dispose]?.();

      const editorElevation = await editorOnlyUser.ensureResources([WORKER_ADMIN_GRANT]);
      const editorElevationUrlReturned =
        typeof editorElevation.url === "string" && editorElevation.url.length > 0;
      const adminElevation = await deployUser.ensureResources([WORKER_ADMIN_GRANT]);
      const adminElevationNoop = adminElevation.url === undefined;
      const adminAccountDesc = await deployUser.describe();
      const adminPublicGrantedPatterns = (adminAccountDesc.grantedResourceUrlPatterns ?? []).filter(
        (p) => p === WORKER_SCRIPT_RESOURCE.urlPattern,
      );

      const oauthInvalidScopeResp = await cloudflareDefaultExport.fetch(
        new Request(
          "http://localhost:8787/gatekeeper/cloudflare/oauth?error=invalid_scope&error_description=The+OAuth+2.0+Client+is+not+allowed+to+request+scope+'workers-scripts.admin'",
        ),
        this.env,
        {} as ExecutionContext,
      );
      const oauthInvalidScopeHtml = await oauthInvalidScopeResp.text();
      console.error("OAUTH_DEBUG:", oauthInvalidScopeResp.status, oauthInvalidScopeHtml);
      const oauthInvalidScopeHintPresent =
        oauthInvalidScopeResp.status === 400 &&
        oauthInvalidScopeHtml.includes("Workers Admin") &&
        oauthInvalidScopeHtml.includes("workers-scripts.admin");

      let unsupportedCreationConfigError = "";
      try {
        await deployUser.startCreationConfigurator("account-observability", "create");
      } catch (err) {
        unsupportedCreationConfigError = err instanceof Error ? err.message : String(err);
      }

      const created = await vendor.createResource("worker-script", ids.scriptName);
      const pendingGk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(facetName, () => ({
        class: created.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }));
      (created as unknown as Disposable)[Symbol.dispose]?.();

      const pendingDesc = await pendingGk.describe();
      const pendingSession = await openWorkerSession(pendingGk, queue);

      let pendingReadError = "";
      try {
        await pendingSession.getSettings();
      } catch (err) {
        pendingReadError = err instanceof Error ? err.message : String(err);
      }

      // Queue an uploadVersion while creation is still pending.
      await pendingSession.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('hi'); } };",
          },
        ],
      });
      const queuedUpload = submitted[0]!;
      (pendingSession as unknown as Disposable)[Symbol.dispose]?.();

      let pendingApplyError = "";
      try {
        await pendingGk.applyAction(
          queuedUpload.id,
          new RpcStub(new TestGitCache()) as unknown as GitCache,
        );
      } catch (err) {
        pendingApplyError = err instanceof Error ? err.message : String(err);
      }

      const pendingObsCheck = await pendingGk.verifyObserverAccess(
        [{ id: "obs-1", verifier: deployVerifier as unknown as Fetcher<GatekeeperUserVerifier> }],
        [`account/${ids.accountId}/worker/${ids.scriptName}`],
      );

      let missingConfigError = "";
      try {
        await pendingGk.applyCreation(
          deployVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          null,
        );
      } catch (err) {
        missingConfigError = err instanceof Error ? err.message : String(err);
      }

      let missingScopeError = "";
      try {
        await pendingGk.applyCreation(
          obsOnlyVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          workerAccountUrl(ids.accountId),
        );
      } catch (err) {
        missingScopeError = err instanceof Error ? err.message : String(err);
      }

      let editorOnlyScopeError = "";
      try {
        await pendingGk.applyCreation(
          editorOnlyVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          workerAccountUrl(ids.accountId),
        );
      } catch (err) {
        editorOnlyScopeError = err instanceof Error ? err.message : String(err);
      }

      let conflictError = "";
      try {
        await pendingGk.applyCreation(
          deployVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          workerAccountUrl(ids.accountId),
        );
      } catch (err) {
        conflictError = err instanceof Error ? err.message : String(err);
      }

      // Issue 3 concurrent applyCreation calls where call #1 hits a transient 500:
      // SerialTaskQueue must serialize #2 and #3 after #1 fails so #2 creates the Worker
      // and #3 reads the KV receipt idempotently (maxConcurrentCreates === 1).
      returnConflict = false;
      const [firstOutcome, secondBind, thirdBind] = await Promise.all([
        pendingGk
          .applyCreation(
            deployVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
            workerAccountUrl(ids.accountId),
          )
          .then(
            () => "",
            (err: unknown) => (err instanceof Error ? err.message : String(err)),
          ),
        pendingGk.applyCreation(
          deployVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          workerAccountUrl(ids.accountId),
        ),
        pendingGk.applyCreation(
          deployVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          workerAccountUrl(ids.accountId),
        ),
      ]);
      const transientCreateError = firstOutcome;
      const boundResourceUrl = secondBind.resourceUrl;
      const concurrentUrlsMatch = secondBind.resourceUrl === thirdBind.resourceUrl;
      (thirdBind as unknown as Disposable)[Symbol.dispose]?.();
      const retryBind = await pendingGk.applyCreation(
        deployVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
        workerAccountUrl(ids.accountId),
      );
      const idempotentRetryMatched = retryBind.resourceUrl === boundResourceUrl;
      (retryBind as unknown as Disposable)[Symbol.dispose]?.();

      let differentApproverError = "";
      try {
        await pendingGk.applyCreation(
          otherVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          workerAccountUrl(ids.accountId),
        );
      } catch (err) {
        differentApproverError = err instanceof Error ? err.message : String(err);
      }

      let differentAccountError = "";
      try {
        await pendingGk.applyCreation(
          deployVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
          workerAccountUrl(ids.otherAccountId),
        );
      } catch (err) {
        differentAccountError = err instanceof Error ? err.message : String(err);
      }

      // Simulate Overseer replacing the pending facet with the returned bound class over the same facet storage.
      this.ctx.facets.abort(facetName, new Error("replace with bound gatekeeper class"));
      const boundGk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(facetName, () => ({
        class: secondBind.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }));
      (secondBind as unknown as Disposable)[Symbol.dispose]?.();

      const boundDesc = await boundGk.describe();

      // Verify 0-version newly created Worker (404 on /workers/scripts/*) works for observer checks, reads, and delete.
      const zeroVersionObs = await boundGk.verifyObserverAccess(
        [{ id: "obs-1", verifier: deployVerifier as unknown as Fetcher<GatekeeperUserVerifier> }],
        [`account/${ids.accountId}/worker/worker-uuid-1`],
      );
      const zeroSession = await openWorkerSession(boundGk, queue);
      const zeroSettings = await zeroSession.getSettings();
      const zeroSubdomain = await zeroSession.getSubdomain();
      const zeroVersions = await zeroSession.listVersions();
      const zeroDeployments = await zeroSession.listDeployments();
      const zeroSecrets = await zeroSession.listSecrets();
      await zeroSession.deleteScript();
      const zeroDeleteSubmission = submitted[submitted.length - 1]!;
      (zeroSession as unknown as Disposable)[Symbol.dispose]?.();
      await boundGk.applyAction(
        zeroDeleteSubmission.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      // Apply the uploadVersion that was queued before creation completed.
      await boundGk.applyAction(
        queuedUpload.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      const boundSession = await openWorkerSession(boundGk, queue);
      await boundSession.deleteScript();
      const deleteSubmission = submitted[submitted.length - 1]!;
      (boundSession as unknown as Disposable)[Symbol.dispose]?.();
      await boundGk.applyAction(
        deleteSubmission.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      return {
        invalidNameError,
        unsupportedTypeError,
        creationConfigHtmlLength,
        creationConfigAccountsCount: creationAccounts.length,
        adminUserHasAdminAccess,
        editorUserHasAdminAccess,
        editorElevationUrlReturned,
        adminElevationNoop,
        adminPublicGrantedPatterns,
        oauthInvalidScopeHintPresent,
        unsupportedCreationConfigError,
        createdResourceId: created.resource.id ?? "",
        creationAutoApprovable: created.action.autoApprovable === true,
        creationImplementsRevert: created.action.implementsRevert === true,
        pendingUrl: pendingDesc.url,
        pendingSnippet: pendingDesc.snippet,
        pendingReadError,
        pendingApplyError,
        pendingObserverAllowed: pendingObsCheck.allowedObserverIds,
        queuedUploadAutoApprovable: queuedUpload.description.autoApprovable === true,
        queuedUploadMentionsPendingAccount: JSON.stringify(queuedUpload.description).includes(
          "selected on Worker creation approval",
        ),
        missingConfigError,
        missingScopeError,
        editorOnlyScopeError,
        conflictError,
        createApiCallCount,
        maxConcurrentCreates,
        transientCreateError,
        createdBody,
        concurrentUrlsMatch,
        boundResourceUrl,
        idempotentRetryMatched,
        differentApproverError,
        differentAccountError,
        boundDescribeUrl: boundDesc.url,
        zeroVersionObserverAllowed: zeroVersionObs.allowedObserverIds,
        zeroVersionSettingsOk:
          zeroSettings.scriptName === ids.scriptName && zeroSettings.observabilityEnabled === true,
        zeroVersionSubdomainOk:
          zeroSubdomain.enabled === false && zeroSubdomain.previewsEnabled === false,
        zeroVersionEmptyListsOk:
          zeroVersions.length === 1 &&
          zeroVersions[0]?.source === "gatekeeper-staged" &&
          zeroDeployments.length === 0 &&
          zeroSecrets.length === 0,
        deleteWorkerResourceCalls,
        uploadCallsAfterBind,
        deleteCallsAfterBind,
      };
    } finally {
      (queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }

  async testEnsureResourcesPreservesPartialScopes(
    userObjectId: string,
    requestedPatterns: string[],
  ): Promise<{ reconnectUrlReturned: boolean; reconnectScopes: string[] }> {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const res = await user.ensureResources(requestedPatterns);
    if (!res.url) {
      return { reconnectUrlReturned: false, reconnectScopes: [] };
    }
    const initiationNonce = new URL(res.url).pathname.split("/").pop() ?? "";
    const account = this.env.USER_ACCOUNT.get(this.env.USER_ACCOUNT.idFromString(userObjectId));
    const flow = await account.beginOAuthFlow(initiationNonce);
    return {
      reconnectUrlReturned: true,
      reconnectScopes: flow ? flow.scopes : [],
    };
  }

  async runReviewHardeningScenario(
    userObjectId: string,
    collaboratorUserId: string,
    metadataOnlyUserId: string,
    accountId: string,
    scriptName: string,
  ): Promise<{
    postInitStatus: number;
    postInitAllow: string | null;
    postOAuthStatus: number;
    badDoidStatus: number;
    shortNonceStatus: number;
    providerErrorStatus: number;
    replayedStateAfterErrorStatus: number;
    crossUserHttpStatus: number;
    crossUserHtmlIncludesDifferentAccount: boolean;
    previewRedirectUri: string | null;
    previewRelayStatus: number;
    previewRelayLocationOrigin: string | null;
    previewCompleteStatus: number;
    previewExchangedRedirectUri: string | null;
    secretsBefore: string[];
    secretsAfterPutSimulated: string[];
    settingsBindingsAfterPutSimulated: string[];
    secretsAfterDeleteSimulated: string[];
    settingsBindingsAfterDeleteSimulated: string[];
    secretsAfterPutRejected: string[];
    allowedProbeCalls: number;
    deniedProbeCalls: number;
    allowedProbeResults: boolean[][];
    deniedProbeResults: boolean[][];
    probeCallsAfterInvalidate: number;
    metadataOnlyProbeResult: boolean[];
    metadataOnlyProbeCalls: number;
  }> {
    const origFetch = globalThis.fetch;
    let allowedProbeCalls = 0;
    let deniedProbeCalls = 0;
    let lastTokenExchangeRedirectUri: string | null = null;
    let oauthUser = { id: "cf-http-owner", email: "owner@example.com", verified: true };
    let tokenScope = "offline_access user-details.read account-settings.read";
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const p = url.pathname;
      if (p.endsWith("/oauth2/token")) {
        const form = new URLSearchParams(new TextDecoder().decode(await req.clone().arrayBuffer()));
        lastTokenExchangeRedirectUri = form.get("redirect_uri");
        return Response.json({
          access_token: `tok-${oauthUser.id}`,
          refresh_token: `ref-${oauthUser.id}`,
          expires_in: 3600,
          scope: tokenScope,
        });
      }
      if (p.endsWith("/client/v4/user")) {
        return Response.json({ success: true, result: oauthUser });
      }
      if (
        (p.endsWith(`/workers/workers/${scriptName}`) ||
          p.endsWith("/workers/workers/worker-hardening-1")) &&
        req.method === "GET"
      ) {
        allowedProbeCalls++;
        return Response.json({
          success: true,
          result: {
            id: "worker-hardening-1",
            name: scriptName,
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
      }
      if (p.endsWith("/workers/workers/denied-worker") && req.method === "GET") {
        deniedProbeCalls++;
        return Response.json(
          { success: false, errors: [{ code: 10023, message: "Forbidden" }] },
          { status: 403 },
        );
      }
      if (p.endsWith(`/workers/scripts/${scriptName}/settings`) && req.method === "GET") {
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2026-01-15",
            compatibility_flags: [],
            bindings: [{ name: "EXISTING_SECRET", type: "secret_text" }],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${scriptName}/secrets`) && req.method === "GET") {
        return Response.json({
          success: true,
          result: [{ name: "EXISTING_SECRET", type: "secret_text" }],
        });
      }
      if (p.endsWith(`/workers/scripts/${scriptName}/deployments`) && req.method === "GET") {
        return Response.json({
          success: true,
              result: {
                deployments: [
                  {
                    id: "dep-hardening-1",
                    versions: [{ version_id: "ver-hardening-1", percentage: 100 }],
                  },
                ],
              },
        });
      }
      if (p.endsWith(`/workers/scripts/${scriptName}/subdomain`) && req.method === "GET") {
        return Response.json({
          success: true,
          result: { enabled: false, previews_enabled: false },
        });
      }
      if (p.endsWith(`/workers/scripts/${scriptName}/versions`) && req.method === "GET") {
        return Response.json({
          success: true,
          result: { items: [{ id: "ver-hardening-1", number: 1 }] },
        });
      }
      return origFetch(input, init);
    };

    const submitted: Array<{ id: number; description: ActionDescription }> = [];
    class Q extends RpcTarget {
      async submitAction(id: number, description: ActionDescription): Promise<void> {
        submitted.push({ id, description });
      }
      async authorizeObservation(_description: ObservationDescription): Promise<void> {}
    }
    const queue = new RpcStub(new Q()) as unknown as ApprovalQueue;

    try {
      const exports = this.ctx.exports as unknown as TestExports;
      const execCtx = { exports: this.ctx.exports } as unknown as ExecutionContext;
      const validNonce = "a".repeat(64);
      const postInitResp = await cloudflareDefaultExport.fetch(
        new Request(`http://localhost:8787/gatekeeper/cloudflare/${userObjectId}/${validNonce}`, {
          method: "POST",
        }),
        this.env,
        execCtx,
      );
      const postOAuthResp = await cloudflareDefaultExport.fetch(
        new Request("http://localhost:8787/gatekeeper/cloudflare/oauth?code=abc&state=xyz", {
          method: "POST",
        }),
        this.env,
        execCtx,
      );
      const badDoidResp = await cloudflareDefaultExport.fetch(
        new Request(`http://localhost:8787/gatekeeper/cloudflare/${"z".repeat(64)}/${validNonce}`),
        this.env,
        execCtx,
      );
      const shortNonceResp = await cloudflareDefaultExport.fetch(
        new Request(`http://localhost:8787/gatekeeper/cloudflare/${userObjectId}/shortnonce`),
        this.env,
        execCtx,
      );

      // Full HTTP OAuth flow: 1) provider error consumes oauthNonce; 2) cross-user reconnect returns 409 HTML.
      const vendor = exports.TestVendor;
      const cb = exports.TestConnectCallback({ props: { label: "http-connect-hardening" } });
      const conn1 = await vendor.connectAccount(cb);
      const redirect1 = await cloudflareDefaultExport.fetch(
        new Request(conn1.url!),
        this.env,
        execCtx,
      );
      const authUrl1 = new URL(redirect1.headers.get("Location")!);
      const sealedState1 = authUrl1.searchParams.get("state")!;
      const errCallbackResp = await cloudflareDefaultExport.fetch(
        new Request(
          `http://localhost:8787/gatekeeper/cloudflare/oauth?error=access_denied&error_description=Cancelled&state=${encodeURIComponent(sealedState1)}`,
        ),
        this.env,
        execCtx,
      );
      // Replaying the same state with a code after an OAuth error must fail (400 INVALID_LINK_HTML).
      const replayedResp = await cloudflareDefaultExport.fetch(
        new Request(
          `http://localhost:8787/gatekeeper/cloudflare/oauth?code=late-code&state=${encodeURIComponent(sealedState1)}`,
        ),
        this.env,
        execCtx,
      );

      // PreviewOAuth relay + cross-user reconnect on an already-pinned UserAccount.
      const pinnedAcct = this.env.USER_ACCOUNT.get(
        this.env.USER_ACCOUNT.idFromString(userObjectId),
      );
      await pinnedAcct.setCallback(
        cb,
        "b".repeat(32),
        ["offline_access", "user-details.read"],
        false,
      );
      const user2 = exports.TestUser({ props: { userObjectId } });
      type FetchEnv = Parameters<typeof cloudflareDefaultExport.fetch>[1];
      const previewEnv: FetchEnv = {
        ...this.env,
        BASE_URL: "https://pr42-cf-gatekeeper.acct.workers.dev",
        OAUTH_REDIRECT_URI: "https://cf-gatekeeper.acct.workers.dev/oauth",
        OAUTH_ALLOW_PREVIEW_REDIRECTS: "true",
        OAUTH_STATE_SIGNING_SECRET: "0123456789abcdef0123456789abcdef",
      };
      const stableEnv: FetchEnv = {
        ...this.env,
        BASE_URL: "https://cf-gatekeeper.acct.workers.dev",
        OAUTH_REDIRECT_URI: "",
        OAUTH_ALLOW_PREVIEW_REDIRECTS: "true",
        OAUTH_STATE_SIGNING_SECRET: "0123456789abcdef0123456789abcdef",
      };
      const previewReconn = await user2.reconnect();
      const previewInitPath = new URL(previewReconn.url!).pathname.replace(
        /^\/gatekeeper\/cloudflare/,
        "",
      );
      const previewStartResp = await cloudflareDefaultExport.fetch(
        new Request(`https://pr42-cf-gatekeeper.acct.workers.dev${previewInitPath}`),
        previewEnv,
        execCtx,
      );
      const previewAuthUrl = new URL(previewStartResp.headers.get("Location")!);
      const previewRedirectUri = previewAuthUrl.searchParams.get("redirect_uri");
      const previewSignedState = previewAuthUrl.searchParams.get("state")!;
      const previewRelayResp = await cloudflareDefaultExport.fetch(
        new Request(
          `https://cf-gatekeeper.acct.workers.dev/oauth?code=preview-code&state=${encodeURIComponent(previewSignedState)}`,
        ),
        stableEnv,
        execCtx,
      );
      const relayLocation = previewRelayResp.headers.get("Location");
      const previewRelayLocationOrigin = relayLocation ? new URL(relayLocation).origin : null;
      oauthUser = {
        id: "cf-user-review-hardening-owner",
        email: "dev@example.com",
        verified: true,
      };
      const previewCompleteResp = await cloudflareDefaultExport.fetch(
        new Request(relayLocation!),
        previewEnv,
        execCtx,
      );
      const previewExchangedRedirectUri = lastTokenExchangeRedirectUri;

      // Reconnect on an already-pinned UserAccount with a different Cloudflare user -> HTTP 409 HTML.
      const reconn = await user2.reconnect();
      const redirect3 = await cloudflareDefaultExport.fetch(
        new Request(reconn.url!),
        this.env,
        execCtx,
      );
      const sealedState3 = new URL(redirect3.headers.get("Location")!).searchParams.get("state")!;
      oauthUser = { id: "cf-http-intruder", email: "intruder@example.com", verified: true };
      const crossUserResp = await cloudflareDefaultExport.fetch(
        new Request(
          `http://localhost:8787/gatekeeper/cloudflare/oauth?code=intruder-code&state=${encodeURIComponent(sealedState3)}`,
        ),
        this.env,
        execCtx,
      );
      const crossUserHtml = await crossUserResp.text();
      // Pending putSecret / deleteSecret simulation on CloudflareWorkerScriptGatekeeper.
      const user = exports.TestUser({ props: { userObjectId } });
      const resolved = await user.getGatekeeperClassFor(workerScriptUrl(accountId, scriptName));
      const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        "review-hardening-gk",
        () => ({ class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
      );
      (resolved as unknown as Disposable)[Symbol.dispose]?.();
      const session = await openWorkerSession(gk, queue);
      const secretsBefore = (await session.listSecrets()).map((s) => s.name);
      await session.putSecret({ name: "NEW_SECRET", text: "super-secret-value" });
      const putSecretActionId = submitted[submitted.length - 1]!.id;
      const secretsAfterPutSimulated = (await session.listSecrets()).map((s) => s.name);
      const settingsBindingsAfterPutSimulated = (await session.getSettings()).bindings.map(
        (b) => `${b.name}:${b.type}`,
      );
      await session.deleteSecret("EXISTING_SECRET");
      const deleteSecretActionId = submitted[submitted.length - 1]!.id;
      const secretsAfterDeleteSimulated = (await session.listSecrets()).map((s) => s.name);
      const settingsBindingsAfterDeleteSimulated = (await session.getSettings()).bindings.map(
        (b) => `${b.name}:${b.type}`,
      );
      await gk.rejectAction(putSecretActionId);
      await gk.rejectAction(deleteSecretActionId);
      const secretsAfterPutRejected = (await session.listSecrets()).map((s) => s.name);
      (session as unknown as Disposable)[Symbol.dispose]?.();

      // A metadata-only grant can read this Worker's settings, but it could not
      // open a Worker script session, so it must not observe one either. The
      // refusal comes from the grant, before any call to Cloudflare.
      allowedProbeCalls = 0;
      const metadataOnlyVerifier = exports.TestCloudflareVerifier({
        props: { userObjectId: metadataOnlyUserId },
      });
      const metadataOnlyProbeResult = await metadataOnlyVerifier.canAccessSubresources([
        `account/${accountId}/worker/worker-hardening-1`,
      ]);
      const metadataOnlyProbeCalls = allowedProbeCalls;

      // KvTtlCache subresource access caching for a collaborator holding the Worker script grant.
      allowedProbeCalls = 0;
      deniedProbeCalls = 0;
      const verifier = exports.TestCloudflareVerifier({
        props: { userObjectId: collaboratorUserId },
      });
      const allowedSub = `account/${accountId}/worker/worker-hardening-1`;
      const deniedSub = `account/${accountId}/worker/denied-worker`;
      const allowedProbeResults = [
        await verifier.canAccessSubresources([allowedSub]),
        await verifier.canAccessSubresources([allowedSub]),
      ];
      const deniedProbeResults = [
        await verifier.canAccessSubresources([deniedSub]),
        await verifier.canAccessSubresources([deniedSub]),
      ];
      const callsBeforeInvalidate = allowedProbeCalls;
      // Reconnect / token invalidation clears #subresourceAccess cache.
      const metaAccount = this.env.USER_ACCOUNT.get(
        this.env.USER_ACCOUNT.idFromString(collaboratorUserId),
      );
      oauthUser = {
        id: "cf-user-script-collab",
        email: "dev@example.com",
        verified: true,
      };
      const collaboratorScopes = [
        "offline_access",
        "workers-scripts.metadata_read",
        "workers-scripts.edit",
      ];
      tokenScope = collaboratorScopes.join(" ");
      const metaCb = exports.TestConnectCallback({ props: { label: "meta-only-reconn" } });
      await metaAccount.setCallback(metaCb, "0".repeat(64), collaboratorScopes);
      await metaAccount.prepareReconnect("1".repeat(64), collaboratorScopes);
      const metaBegun = await metaAccount.beginOAuthFlow("1".repeat(64));
      const metaHandoff = await metaAccount.acceptAuthCode("meta-code", metaBegun!.oauthNonce);
      const metaStageId = metaHandoff!.ticket.replace(/^reconnect-/, "");
      await metaAccount.commitReconnect(metaStageId);
      await verifier.canAccessSubresources([allowedSub]);
      const probeCallsAfterInvalidate = allowedProbeCalls - callsBeforeInvalidate;

      return {
        postInitStatus: postInitResp.status,
        postInitAllow: postInitResp.headers.get("Allow"),
        postOAuthStatus: postOAuthResp.status,
        badDoidStatus: badDoidResp.status,
        shortNonceStatus: shortNonceResp.status,
        providerErrorStatus: errCallbackResp.status,
        replayedStateAfterErrorStatus: replayedResp.status,
        crossUserHttpStatus: crossUserResp.status,
        crossUserHtmlIncludesDifferentAccount:
          crossUserHtml.includes("different Cloudflare account") &&
          !crossUserHtml.includes("intruder@example.com") &&
          !crossUserHtml.includes("dev@example.com"),
        previewRedirectUri,
        previewRelayStatus: previewRelayResp.status,
        previewRelayLocationOrigin,
        previewCompleteStatus: previewCompleteResp.status,
        previewExchangedRedirectUri,
        secretsBefore,
        secretsAfterPutSimulated,
        settingsBindingsAfterPutSimulated,
        secretsAfterDeleteSimulated,
        settingsBindingsAfterDeleteSimulated,
        secretsAfterPutRejected,
        allowedProbeCalls: callsBeforeInvalidate,
        deniedProbeCalls,
        allowedProbeResults,
        deniedProbeResults,
        probeCallsAfterInvalidate,
        metadataOnlyProbeResult,
        metadataOnlyProbeCalls,
      };
    } finally {
      (queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }

  /**
   * Exercises Gap 1 end-to-end inside a real CloudflareWorkerScriptGatekeeper DO:
   * 1) Live before-snapshot + concrete diff approval cards (dropped bindings/secrets + traffic split)
   * 2) Provisional version ID (prov:ver:...) minting, chaining into deployVersion, pre-apply dependency error, and real UUID resolution
   * 3) Rejected upload stranding dependent deployVersion + blocking new deploys against the rejected handle
   * 4) Out-of-band drift stale-diff guard aborting apply() with zero upstream writes
   * 5) 0-version Worker (404 on /settings, /secrets, /deployments) staging and applying cleanly
   */
  async runGap1StateDiffAndChainingScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string; zeroVersionScriptName: string },
  ): Promise<{
    uploadProvisionalId: string;
    uploadDiffSummary: string[];
    deployDiffSummary: string[];
    deployMentionsProvisionalRef: boolean;
    deployBeforeUploadError: string;
    deployedRealVersionId: string | undefined;
    rejectedDeployApplyError: string;
    rejectedRestageError: string;
    staleDriftError: string;
    driftUpstreamDeployCalls: number;
    zeroVersionUploadProvisionalId: string;
    zeroVersionUploadApplied: boolean;
  }> {
    const origFetch = globalThis.fetch;
    let driftBindings = false;
    let uploadCounter = 0;
    const deployedPayloads: Array<{
      versions?: Array<{ version_id?: string; percentage?: number }>;
    }> = [];
    let driftUpstreamDeployCalls = 0;
    let activeDriftCheck = false;
    let zeroVersionUploaded = false;

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const p = url.pathname;
      // 0-version script returns 404 for legacy /settings, /secrets, /deployments
      if (p.includes(`/scripts/${ids.zeroVersionScriptName}/`)) {
        if (p.endsWith("/versions") && method === "POST") {
          zeroVersionUploaded = true;
          return Response.json({ success: true, result: { id: "ver-zero-first", number: 1 } });
        }
        return Response.json(
          {
            success: false,
            errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
          },
          { status: 404 },
        );
      }

      if (p.endsWith("/workers/workers/w-gap1-zero/versions") && method === "GET") {
        return Response.json({ success: true, result: [] });
      }
      if (
        (p.endsWith(`/workers/workers/${ids.zeroVersionScriptName}`) ||
          p.endsWith("/workers/workers/w-gap1-zero")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "w-gap1-zero",
            name: ids.zeroVersionScriptName,
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}`) ||
          p.endsWith("/workers/workers/w-gap1-existing")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "w-gap1-existing",
            name: ids.scriptName,
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
      }
      if (p.endsWith(`/scripts/${ids.scriptName}/settings`) && method === "GET") {
        const bindings = [
          { name: "PROD_DB", type: "d1" },
          { name: "CACHE_KV", type: "kv_namespace" },
          { name: "STRIPE_SECRET_KEY", type: "secret_text" },
          ...(driftBindings ? [{ name: "OOB_DRIFT_KV", type: "kv_namespace" }] : []),
        ];
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2025-11-01",
            compatibility_flags: ["nodejs_compat"],
            usage_model: "standard",
            bindings,
          },
        });
      }
      if (p.endsWith(`/scripts/${ids.scriptName}/secrets`) && method === "GET") {
        return Response.json({
          success: true,
          result: [{ name: "STRIPE_SECRET_KEY", type: "secret_text" }],
        });
      }
      if (p.endsWith(`/scripts/${ids.scriptName}/deployments`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            deployments: [
              {
                id: "dep-live-1",
                strategy: "percentage",
                versions: [{ version_id: "ver-0001-live", percentage: 100 }],
              },
            ],
          },
        });
      }
      if (p.endsWith(`/scripts/${ids.scriptName}/subdomain`) && method === "GET") {
        return Response.json({
          success: true,
          result: { enabled: false, previews_enabled: false },
        });
      }
      if (p.endsWith(`/scripts/${ids.scriptName}/versions`) && method === "GET") {
        return Response.json({
          success: true,
          result: { items: [{ id: "ver-0001-live", number: 1 }] },
        });
      }
      if (
        (p.endsWith(`/scripts/${ids.scriptName}/versions/ver-0001-live`) ||
          p.endsWith("/workers/workers/w-gap1-existing/versions/ver-0001-live")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-0001-live",
            number: 1,
            compatibility_date: "2025-11-01",
            compatibility_flags: ["nodejs_compat"],
            usage_model: "standard",
            bindings: [
              { name: "PROD_DB", type: "d1" },
              { name: "CACHE_KV", type: "kv_namespace" },
              { name: "STRIPE_SECRET_KEY", type: "secret_text" },
            ],
          },
        });
      }
      if (p.endsWith(`/scripts/${ids.scriptName}/versions`) && method === "POST") {
        uploadCounter++;
        return Response.json({
          success: true,
          result: { id: `ver-real-900${uploadCounter}`, number: uploadCounter + 1 },
        });
      }
      if (p.endsWith(`/scripts/${ids.scriptName}/deployments`) && method === "POST") {
        if (activeDriftCheck) driftUpstreamDeployCalls++;
        const rawBody =
          typeof init?.body === "string"
            ? init.body
            : input instanceof Request
              ? await input.clone().text()
              : "{}";
        deployedPayloads.push(
          JSON.parse(rawBody) as { versions?: Array<{ version_id?: string; percentage?: number }> },
        );
        return Response.json({
          success: true,
          result: { id: `dep-applied-${deployedPayloads.length}` },
        });
      }
      return origFetch(input, init);
    };

    const submitted: Array<{ id: number; description: ActionDescription }> = [];
    class Q extends RpcTarget {
      async submitAction(id: number, description: ActionDescription): Promise<void> {
        submitted.push({ id, description });
      }
      async authorizeObservation(_description: ObservationDescription): Promise<void> {}
    }
    const queue = new RpcStub(new Q()) as unknown as ApprovalQueue;

    const extractDiffList = (desc: ActionDescription): string[] => {
      const field = (desc.fields ?? []).find((f) => f.label === "State diff");
      return field && field.kind === "list" ? [...field.items] : [];
    };
    try {
      const exports = this.ctx.exports as unknown as TestExports;
      const user = exports.TestUser({ props: { userObjectId } });
      const resolved = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.scriptName),
      );
      const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        `gap1-ws-${userObjectId}`,
        () => ({ class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
      );
      (resolved as unknown as Disposable)[Symbol.dispose]?.();

      const session = await openWorkerSession(gk, queue);

      // 1. Stage uploadVersion(keepBindings: false) + chained deployVersion(provisionalVersionId)
      const upload1 = await session.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('v2'); } };",
          },
        ],
        keepBindings: false,
        compatibilityDate: "2026-04-01",
      });
      const uploadProvisionalId = upload1.provisionalVersionId ?? "";
      const upload1Sub = submitted[0]!;
      const uploadDiffSummary = extractDiffList(upload1Sub.description);

      await session.deployVersion({
        versions: [{ versionId: uploadProvisionalId, percentage: 100 }],
      });
      const deploy1Sub = submitted[1]!;
      const deployDiffSummary = extractDiffList(deploy1Sub.description);
      const deployMentionsProvisionalRef = JSON.stringify(deploy1Sub.description).includes(
        uploadProvisionalId,
      );

      // Applying deployVersion before uploadVersion MUST fail cleanly (dependsOn gatekeeper-kit check)
      let deployBeforeUploadError = "";
      try {
        await gk.applyAction(deploy1Sub.id, new RpcStub(new TestGitCache()) as unknown as GitCache);
      } catch (err) {
        deployBeforeUploadError = err instanceof Error ? err.message : String(err);
      }

      // Apply uploadVersion -> resolves prov:ver:... -> ver-real-9001; then apply deployVersion -> sends ver-real-9001
      await gk.applyAction(upload1Sub.id, new RpcStub(new TestGitCache()) as unknown as GitCache);
      await gk.applyAction(deploy1Sub.id, new RpcStub(new TestGitCache()) as unknown as GitCache);
      const deployedRealVersionId = deployedPayloads[0]?.versions?.[0]?.version_id;

      // 2. Rejected upload strands chained deployVersion AND rejects new staging against the handle
      const upload2 = await session.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('v3'); } };",
          },
        ],
        keepBindings: false,
      });
      const rejectedProvId = upload2.provisionalVersionId ?? "";
      const upload2Sub = submitted[2]!;
      await session.deployVersion({
        versions: [{ versionId: rejectedProvId, percentage: 100 }],
      });
      const deploy2Sub = submitted[3]!;
      await gk.rejectAction(upload2Sub.id);

      let rejectedDeployApplyError = "";
      try {
        await gk.applyAction(deploy2Sub.id, new RpcStub(new TestGitCache()) as unknown as GitCache);
      } catch (err) {
        rejectedDeployApplyError = err instanceof Error ? err.message : String(err);
      }

      let rejectedRestageError = "";
      try {
        await session.deployVersion({
          versions: [{ versionId: rejectedProvId, percentage: 100 }],
        });
      } catch (err) {
        rejectedRestageError = err instanceof Error ? err.message : String(err);
      }

      // 3. Out-of-band live Worker drift triggers stale-diff guard on apply() with 0 upstream writes
      await session.deployVersion({
        versions: [{ versionId: "ver-0001-live", percentage: 100 }],
      });
      const staleDeploySub = submitted[4]!;
      driftBindings = true;
      activeDriftCheck = true;
      let staleDriftError = "";
      try {
        await gk.applyAction(
          staleDeploySub.id,
          new RpcStub(new TestGitCache()) as unknown as GitCache,
        );
      } catch (err) {
        staleDriftError = err instanceof Error ? err.message : String(err);
      }
      activeDriftCheck = false;
      (session as unknown as Disposable)[Symbol.dispose]?.();

      // 4. 0-version Worker (404 on /settings, /secrets, /deployments) stages and applies cleanly
      const zeroResolved = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.zeroVersionScriptName),
      );
      const zeroGk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        `gap1-zero-${userObjectId}`,
        () => ({
          class: zeroResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
        }),
      );
      (zeroResolved as unknown as Disposable)[Symbol.dispose]?.();
      const zeroSession = await openWorkerSession(zeroGk, queue);
      const zeroUpload = await zeroSession.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('zero'); } };",
          },
        ],
      });
      const zeroUploadSub = submitted[submitted.length - 1]!;
      await zeroGk.applyAction(
        zeroUploadSub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );
      (zeroSession as unknown as Disposable)[Symbol.dispose]?.();

      return {
        uploadProvisionalId,
        uploadDiffSummary,
        deployDiffSummary,
        deployMentionsProvisionalRef,
        deployBeforeUploadError,
        deployedRealVersionId,
        rejectedDeployApplyError,
        rejectedRestageError,
        staleDriftError,
        driftUpstreamDeployCalls,
        zeroVersionUploadProvisionalId: zeroUpload.provisionalVersionId ?? "",
        zeroVersionUploadApplied: zeroVersionUploaded,
      };
    } finally {
      (queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }

  async runSimulationAndGreenfieldLifecycleScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string; greenfieldScriptName: string },
  ): Promise<{
    historicalVersionContent: string;
    stagedActiveContent: string;
    stagedProvisionalContent: string;
    echoedUploadActionKind: string;
    echoedStagedVersionNumber: number;
    echoedStagedVersionBindingNames: string[];
    rejectedProvisionalInspectError: string;
    stagedVersionsHasProvisional: boolean;
    stagedVersionNumber: number;
    stagedVersionMessage: string | undefined;
    stagedVersionTag: string | undefined;
    stagedVersionAlias: string | undefined;
    stagedVersionCpuMs: number | undefined;
    stagedVersionBindingNames: string[];
    stagedPromotedCompatDate: string | undefined;
    stagedPromotedBindingNames: string[];
    stagedDeploymentsHasProvisional: boolean;
    stagedSubdomainEnabled: boolean;
    stagedSubdomainPreviewsEnabled: boolean;
    stagedSubdomainUrl: string | undefined;
    simulatedDeletedEmpty: boolean;
    simulatedDeletedVersionsCount: number;
    simulatedDeletedDeploymentsCount: number;
    simulatedDeletedSubdomainEnabled: boolean;
    greenfieldInitialZeroStateOk: boolean;
    greenfieldUploadedViaWorkersEndpoint: boolean;
    greenfieldPostUploadContent: string;
    greenfieldDeployedRealVersionId: string;
    greenfieldSubdomainEnabled: boolean;
    greenfieldOutOfOrderUploadApplied: boolean;
    greenfieldSecondUploadDiffSummary: string[];
  }> {
    const origFetch = globalThis.fetch;
    const v1Base64 = btoa("export default { fetch() { return new Response('historical-v1'); } };");
    let greenfieldVersionUploaded = false;
    let greenfieldVersionBase64 = "";
    let greenfieldDeployedRealVersionId = "";
    let greenfieldSubdomainEnabled = false;

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const method = req.method.toUpperCase();
      const p = url.pathname;

      // Existing Worker endpoints
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}/versions/ver-hist-1`) ||
          p.endsWith("/workers/workers/w-existing/versions/ver-hist-1")) &&
        method === "GET"
      ) {
        if (url.searchParams.get("include") !== "modules") {
          return Response.json(
            { success: false, errors: [{ code: 10000, message: "missing include=modules" }] },
            { status: 400 },
          );
        }
        return Response.json({
          success: true,
          result: {
            id: "ver-hist-1",
            number: 1,
            main_module: "index.js",
            modules: [
              {
                name: "index.js",
                content_type: "application/javascript+module",
                content_base64: v1Base64,
              },
            ],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/settings`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2025-10-01",
            compatibility_flags: ["nodejs_compat"],
            usage_model: "standard",
            bindings: [{ name: "OLD_KV", type: "kv_namespace" }],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "GET") {
        return Response.json({
          success: true,
          result: [{ name: "API_SECRET", type: "secret_text" }],
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            items: [{ id: "ver-hist-1", number: 1, metadata: { source: "wrangler" } }],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            deployments: [
              {
                id: "dep-hist-1",
                source: "wrangler",
                strategy: "percentage",
                versions: [{ version_id: "ver-hist-1", percentage: 100 }],
              },
            ],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/subdomain`) && method === "GET") {
        return Response.json({
          success: true,
          result: { enabled: false, previews_enabled: false },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}`) ||
          p.endsWith("/workers/workers/w-existing")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "w-existing",
            name: ids.scriptName,
            subdomain: {
              enabled: false,
              previews_enabled: false,
              url: `https://${ids.scriptName}.acct.workers.dev`,
              preview_url_suffix: `${ids.scriptName}.acct.workers.dev`,
            },
          },
        });
      }

      // Greenfield 0-version Worker endpoints
      const gf = ids.greenfieldScriptName;
      if (
        (p.endsWith(`/workers/workers/${gf}`) || p.endsWith("/workers/workers/w-greenfield")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "w-greenfield",
            name: gf,
            subdomain: {
              enabled: greenfieldSubdomainEnabled,
              previews_enabled: false,
              url: `https://${gf}.acct.workers.dev`,
              preview_url_suffix: `${gf}.acct.workers.dev`,
            },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${gf}`) && method === "GET") {
        if (!greenfieldDeployedRealVersionId) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "not found" }] },
            { status: 404 },
          );
        }
        return new Response(atob(greenfieldVersionBase64), {
          status: 200,
          headers: { "content-type": "application/javascript; charset=utf-8" },
        });
      }
      if (p.endsWith(`/workers/scripts/${gf}/settings`) && method === "GET") {
        if (!greenfieldVersionUploaded) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2026-03-01",
            compatibility_flags: [],
            usage_model: "standard",
            bindings: [{ name: "STAGE", type: "plain_text" }],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${gf}/secrets`) && method === "GET") {
        if (!greenfieldVersionUploaded) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "not found" }] },
            { status: 404 },
          );
        }
        return Response.json({ success: true, result: [] });
      }
      if (p.endsWith(`/workers/scripts/${gf}/deployments`) && method === "GET") {
        if (!greenfieldVersionUploaded) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: {
            deployments: greenfieldDeployedRealVersionId
              ? [
                  {
                    id: "dep-gf-1",
                    versions: [{ version_id: greenfieldDeployedRealVersionId, percentage: 100 }],
                  },
                ]
              : [],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${gf}/subdomain`) && method === "GET") {
        if (!greenfieldVersionUploaded) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: { enabled: greenfieldSubdomainEnabled, previews_enabled: false },
        });
      }
      if (p.endsWith(`/workers/scripts/${gf}/versions`) && method === "GET") {
        if (!greenfieldVersionUploaded) {
          return Response.json(
            {
              success: false,
              errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
            },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: { items: [{ id: "ver-gf-real-1", number: 1 }] },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${gf}/versions`) ||
          p.endsWith("/workers/workers/w-greenfield/versions")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            items: greenfieldVersionUploaded ? [{ id: "ver-gf-real-1", number: 1 }] : [],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${gf}/versions`) && method === "POST") {
        if (!greenfieldVersionUploaded) {
          return Response.json(
            {
              success: false,
              errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
            },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: { id: "ver-gf-real-2", number: 2 },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${gf}/versions`) ||
          p.endsWith("/workers/workers/w-greenfield/versions")) &&
        method === "POST"
      ) {
        const body = (await req.json()) as {
          modules: Array<{ content_base64: string }>;
        };
        greenfieldVersionBase64 = body.modules[0]?.content_base64 ?? "";
        greenfieldVersionUploaded = true;
        return Response.json({
          success: true,
          result: { id: "ver-gf-real-1", number: 1 },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${gf}/versions/ver-gf-real-1`) ||
          p.endsWith("/workers/workers/w-greenfield/versions/ver-gf-real-1") ||
          p.endsWith(`/workers/workers/${gf}/versions/latest`) ||
          p.endsWith("/workers/workers/w-greenfield/versions/latest")) &&
        method === "GET"
      ) {
        if (!greenfieldVersionUploaded) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "Version not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: {
            id: "ver-gf-real-1",
            number: 1,
            main_module: "index.js",
            modules: [
              {
                name: "index.js",
                content_type: "application/javascript+module",
                content_base64: greenfieldVersionBase64,
              },
            ],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${gf}/deployments`) && method === "POST") {
        const body = (await req.json()) as { versions: Array<{ version_id: string }> };
        greenfieldDeployedRealVersionId = body.versions[0]?.version_id ?? "";
        return Response.json({
          success: true,
          result: {
            id: "dep-gf-1",
            versions: [{ version_id: greenfieldDeployedRealVersionId, percentage: 100 }],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${gf}/subdomain`) && method === "POST") {
        const body = (await req.json()) as { enabled: boolean };
        greenfieldSubdomainEnabled = Boolean(body.enabled);
        return Response.json({
          success: true,
          result: { enabled: greenfieldSubdomainEnabled, previews_enabled: false },
        });
      }
      return origFetch(input, init);
    };

    const submitted: Array<{ id: number; description: ActionDescription }> = [];
    class Q extends RpcTarget {
      async submitAction(id: number, description: ActionDescription): Promise<void> {
        submitted.push({ id, description });
      }
      async authorizeObservation(_description: ObservationDescription): Promise<void> {}
    }
    const queue = new RpcStub(new Q()) as unknown as ApprovalQueue;

    try {
      const exports = this.ctx.exports as unknown as TestExports;
      const user = exports.TestUser({ props: { userObjectId } });

      // Part A: Multi-step Code Mode simulation + per-version getScriptContent on existing Worker
      const resolved = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.scriptName),
      );
      const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        `sim-lifecycle-${userObjectId}`,
        () => ({ class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
      );
      (resolved as unknown as Disposable)[Symbol.dispose]?.();

      using session = await openWorkerSession(gk, queue);

      const histContent = await session.getScriptContent({ versionId: "ver-hist-1" });
      const historicalVersionContent = histContent.modules[0]?.content ?? "";

      const echoedUpload = await session.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('echoed-v2'); } };",
          },
        ],
        keepBindings: true,
        compatibilityDate: "2025-10-01",
        compatibilityFlags: ["nodejs_compat"],
        usageModel: "standard",
        settings: { placement: null },
        message: "echo unchanged settings",
        tag: "v2-echo",
        alias: "staging-preview",
      });
      const echoedSub = submitted[0]!;
      const echoedUploadActionKind = `${echoedSub.description.actionKind?.tag ?? ""}:${String(echoedSub.description.autoApprovable)}`;
      const echoedDetail = await session.getVersion(echoedUpload.provisionalVersionId ?? "");
      const echoedStagedVersionNumber = echoedDetail.number ?? 0;
      const echoedStagedVersionBindingNames = (echoedDetail.bindings ?? []).map((b) => b.name);
      await gk.rejectAction(echoedSub.id);
      let rejectedProvisionalInspectError = "";
      try {
        await session.getVersion(echoedUpload.provisionalVersionId ?? "");
      } catch (err) {
        rejectedProvisionalInspectError = err instanceof Error ? err.message : String(err);
      }

      const uploaded = await session.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('staged-v2'); } };",
          },
        ],
        keepBindings: false,
        bindings: [
          { name: "STAGE_ENV", type: "plain_text", text: "canary" },
          { name: "NEW_KV", type: "kv_namespace", namespace_id: "kv-999" },
        ],
        compatibilityDate: "2026-04-01",
        settings: { limits: { cpu_ms: 75 } },
        message: "canary v2",
        tag: "v2-canary",
        alias: "canary",
      });
      const provId = uploaded.provisionalVersionId ?? "";

      const stagedActive = await session.getScriptContent();
      const stagedProv = await session.getScriptContent({ versionId: provId });
      const stagedVers = await session.listVersions();
      const stagedVerDetail = await session.getVersion(provId);
      await session.deployVersion({
        versions: [{ versionId: provId, percentage: 100 }],
        message: "promote staged v2",
      });
      await session.putSecret({ name: "API_SECRET", text: "rotated-secret-value" });
      const promotedSettings = await session.getSettings();
      const stagedDeps = await session.listDeployments();

      await session.setSubdomain({ enabled: true, previewsEnabled: true });
      const stagedSub = await session.getSubdomain();

      await session.deleteScript();
      const deletedContent = await session.getScriptContent();
      const deletedVers = await session.listVersions();
      const deletedDeps = await session.listDeployments();
      const deletedSub = await session.getSubdomain();

      // Part B: Greenfield 0-version Worker upload -> getScriptContent -> deploy -> setSubdomain
      const gfResolved = await user.getGatekeeperClassFor(
        workerScriptUrl(ids.accountId, ids.greenfieldScriptName),
      );
      const gfGk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        `gf-lifecycle-${userObjectId}`,
        () => ({ class: gfResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
      );
      (gfResolved as unknown as Disposable)[Symbol.dispose]?.();

      using gfSession = await openWorkerSession(gfGk, queue);
      const gfInitialContent = await gfSession.getScriptContent();
      const gfInitialVersions = await gfSession.listVersions();
      const gfInitialDeployments = await gfSession.listDeployments();
      const gfInitialSecrets = await gfSession.listSecrets();
      const greenfieldInitialZeroStateOk =
        gfInitialContent.format === "empty" &&
        gfInitialContent.totalBytes === 0 &&
        gfInitialVersions.length === 0 &&
        gfInitialDeployments.length === 0 &&
        gfInitialSecrets.length === 0;
      const gfStartIdx = submitted.length;
      const gfUpload = await gfSession.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('greenfield-live'); } };",
          },
        ],
        bindings: [{ name: "STAGE", type: "plain_text", text: "prod" }],
      });
      const gfProvId = gfUpload.provisionalVersionId ?? "";
      await gfSession.deployVersion({
        versions: [{ versionId: gfProvId, percentage: 100 }],
      });
      await gfSession.setSubdomain({ enabled: true });

      const gfUploadSub = submitted[gfStartIdx]!;
      const gfDeploySub = submitted[gfStartIdx + 1]!;
      const gfSubdomainSub = submitted[gfStartIdx + 2]!;

      await gfGk.applyAction(
        gfUploadSub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );
      // Before deployment is applied, 0-version Worker's GET /scripts/{name} still 404s,
      // so getScriptContent() falls back to latestResolvedRealId!
      const gfPostUploadContent = (await gfSession.getScriptContent()).modules[0]?.content ?? "";

      await gfGk.applyAction(
        gfDeploySub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );
      await gfGk.applyAction(
        gfSubdomainSub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );
      // Queue orthogonal putSecret + second code-only uploadVersion on the now-live Worker,
      // then apply the second uploadVersion OUT OF ORDER while putSecret remains pending!
      const gfOrderIdx = submitted.length;
      await gfSession.putSecret({ name: "ORTHOGONAL_SECRET", text: "pending-secret-val" });
      await gfSession.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('greenfield-v2'); } };",
          },
        ],
      });
      const gfPendingSecretSub = submitted[gfOrderIdx]!;
      const gfOutOfOrderUploadSub = submitted[gfOrderIdx + 1]!;
      const gfStateDiffField = gfOutOfOrderUploadSub.description.fields?.find(
        (f) => f.label === "State diff",
      );
      const greenfieldSecondUploadDiffSummary =
        gfStateDiffField && "items" in gfStateDiffField && Array.isArray(gfStateDiffField.items)
          ? [...gfStateDiffField.items]
          : [];
      await gfGk.applyAction(
        gfOutOfOrderUploadSub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );
      await gfGk.rejectAction(gfPendingSecretSub.id);
      const greenfieldOutOfOrderUploadApplied = true;

      return {
        historicalVersionContent,
        stagedActiveContent: stagedActive.modules[0]?.content ?? "",
        stagedProvisionalContent: stagedProv.modules[0]?.content ?? "",
        echoedUploadActionKind,
        echoedStagedVersionNumber,
        echoedStagedVersionBindingNames,
        rejectedProvisionalInspectError,
        stagedVersionsHasProvisional: stagedVers.some(
          (v) => v.id === provId && v.source === "gatekeeper-staged",
        ),
        stagedVersionNumber: stagedVerDetail.number ?? 0,
        stagedVersionMessage: stagedVerDetail.message,
        stagedVersionTag: stagedVerDetail.tag,
        stagedVersionAlias: stagedVerDetail.alias,
        stagedVersionCpuMs: (
          stagedVerDetail.runtimeSettings?.["limits"] as { cpu_ms?: number } | undefined
        )?.cpu_ms,
        stagedVersionBindingNames: (stagedVerDetail.bindings ?? []).map((b) => b.name),
        stagedPromotedCompatDate: promotedSettings.compatibilityDate,
        stagedPromotedBindingNames: promotedSettings.bindings.map((b) => b.name),
        stagedDeploymentsHasProvisional: stagedDeps.some((d) =>
          d.versions.some((v) => v.versionId === provId),
        ),
        stagedSubdomainEnabled: stagedSub.enabled,
        stagedSubdomainPreviewsEnabled: stagedSub.previewsEnabled ?? false,
        stagedSubdomainUrl: stagedSub.url,
        simulatedDeletedEmpty: deletedContent.format === "empty" && deletedContent.totalBytes === 0,
        simulatedDeletedVersionsCount: deletedVers.length,
        simulatedDeletedDeploymentsCount: deletedDeps.length,
        simulatedDeletedSubdomainEnabled: deletedSub.enabled,
        greenfieldInitialZeroStateOk,
        greenfieldUploadedViaWorkersEndpoint: greenfieldVersionUploaded,
        greenfieldPostUploadContent: gfPostUploadContent,
        greenfieldDeployedRealVersionId,
        greenfieldSubdomainEnabled,
        greenfieldOutOfOrderUploadApplied,
        greenfieldSecondUploadDiffSummary,
      };
    } finally {
      (queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }

  async runWave2WorkerRegressionsScenario(
    userObjectId: string,
    ids: { accountId: string; scriptName: string },
  ): Promise<{
    undeployedLatestContent: string;
    noHandlersDetailHandlers: string[] | undefined;
    scheduledDetailHandlers: string[] | undefined;
    setSubdomainResultEnabled: boolean;
    subdomainGetCount: number;
  }> {
    const origFetch = globalThis.fetch;
    let subdomainGetCount = 0;
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(
        typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
      );
      const method = (
        init?.method ?? (input instanceof Request ? input.method : "GET")
      ).toUpperCase();
      const p = url.pathname;
      if (p.endsWith(`/workers/scripts/${ids.scriptName}`) && method === "GET") {
        // Undeployed Worker: legacy script source returns 404.
        return Response.json(
          {
            success: false,
            errors: [{ code: 10007, message: "workers.api.error.script_not_found" }],
          },
          { status: 404 },
        );
      }
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}`) ||
          p.endsWith(`/workers/workers/w-wave2`)) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "w-wave2",
            name: ids.scriptName,
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/subdomain`) && method === "GET") {
        subdomainGetCount++;
        if (subdomainGetCount > 1) {
          // A second post-submit subdomain GET must never happen (#1399.12).
          return new Response("Internal Server Error", { status: 500 });
        }
        return Response.json({
          success: true,
          result: { enabled: false, previews_enabled: false },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/settings`) && method === "GET") {
        return Response.json({
          success: true,
          result: { compatibility_date: "2026-03-01", bindings: [] },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "GET") {
        return Response.json({ success: true, result: [] });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "GET") {
        return Response.json({ success: true, result: { deployments: [] } });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) && method === "GET") {
        return Response.json({
          success: true,
          result: { items: [{ id: "ver-no-handlers", number: 1 }] },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}/versions/latest`) ||
          p.endsWith(`/workers/workers/w-wave2/versions/latest`)) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-no-handlers",
            number: 1,
            main_module: "index.js",
            modules: [
              {
                name: "index.js",
                content_type: "application/javascript+module",
                content_base64: btoa(
                  "export default { fetch() { return new Response('undeployed-latest-v1'); } };",
                ),
              },
            ],
          },
        });
      }
      if (
        p.endsWith(`/workers/scripts/${ids.scriptName}/versions/ver-no-handlers`) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-no-handlers",
            number: 1,
            resources: { bindings: [], script_runtime: { compatibility_date: "2026-03-01" } },
          },
        });
      }
      if (
        p.endsWith(`/workers/scripts/${ids.scriptName}/versions/ver-with-handlers`) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-with-handlers",
            number: 2,
            resources: {
              bindings: [],
              script: { handlers: ["scheduled"] },
              script_runtime: { compatibility_date: "2026-03-01" },
            },
          },
        });
      }
      return origFetch(input, init);
    };

    const submitted: Array<{ id: number; description: ActionDescription }> = [];
    class Q extends RpcTarget {
      async submitAction(id: number, description: ActionDescription): Promise<void> {
        submitted.push({ id, description });
      }
      async authorizeObservation(_description: ObservationDescription): Promise<void> {}
    }
    const queue = new RpcStub(new Q()) as unknown as ApprovalQueue;
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.TestUser({ props: { userObjectId } });
    const resolved = await user.getGatekeeperClassFor(
      workerScriptUrl(ids.accountId, ids.scriptName),
    );
    const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      `prod-ws-wave2-${userObjectId}`,
      () => ({ class: resolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }),
    );
    (resolved as unknown as Disposable)[Symbol.dispose]?.();
    const session = await openWorkerSession(gk, queue);
    try {
      const latestContent = await session.getScriptContent();
      const noHandlersDetail = await session.getVersion("ver-no-handlers");
      const scheduledDetail = await session.getVersion("ver-with-handlers");
      const subRes = await session.setSubdomain({ enabled: true, previewsEnabled: false });
      return {
        undeployedLatestContent: latestContent.modules[0]?.content ?? "",
        noHandlersDetailHandlers: noHandlersDetail.handlers,
        scheduledDetailHandlers: scheduledDetail.handlers,
        setSubdomainResultEnabled: subRes.enabled,
        subdomainGetCount,
      };
    } finally {
      (session as unknown as Disposable)[Symbol.dispose]?.();
      (queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }

  async runWave3WorkerRegressionsScenario(
    adminUserObjectId: string,
    editorOnlyUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ): Promise<{
    metadataOnlySettingsOk: boolean;
    metadataOnlyGetVersionError: string;
    metadataOnlyDeployError: string;
    metadataOnlyRollbackError: string;
    metadataOnlyPendingDeploySettingsError: string;
    setSubdomainPostBody: { enabled?: boolean; previews_enabled?: boolean } | undefined;
    setSubdomainCardIncludesPreviews: boolean;
    setSubdomainCardIncludesLatestVersion: boolean;
    putSecretCollisionError: string;
    putSecretCollisionSubmitted: boolean;
    previewUploadAwaitDecision: boolean | undefined;
    previewUploadAutoApprovable: boolean;
    noPreviewUploadAwaitDecision: boolean | undefined;
    noPreviewUploadAutoApprovable: boolean;
    editorPutSecretError: string;
    editorDeleteSecretError: string;
    editorDeleteScriptError: string;
    editorSubmittedCount: number;
  }> {
    const origFetch = globalThis.fetch;
    let currentSubdomainResponse: Record<string, unknown> = { enabled: false };
    let lastSubdomainPostBody: { enabled?: boolean; previews_enabled?: boolean } | undefined;

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const p = url.pathname;
      const method = req.method.toUpperCase();
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/settings`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2026-03-01",
            usage_model: "standard",
            bindings: [{ name: "PLAIN_VAR", type: "plain_text", text: "hello" }],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "GET") {
        return Response.json({ success: true, result: [] });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            deployments: [
              { id: "dep-w3-1", versions: [{ version_id: "ver-w3-1", percentage: 100 }] },
            ],
          },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}`) ||
          p.endsWith("/workers/workers/w-wave3")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "w-wave3",
            name: ids.scriptName,
            subdomain: currentSubdomainResponse,
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/subdomain`) && method === "GET") {
        return Response.json({ success: true, result: currentSubdomainResponse });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/subdomain`) && method === "POST") {
        lastSubdomainPostBody = (await req.json()) as {
          enabled?: boolean;
          previews_enabled?: boolean;
        };
        return Response.json({ success: true, result: lastSubdomainPostBody });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) ||
          p.endsWith("/workers/workers/w-wave3/versions")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: { items: [{ id: "ver-w3-1", number: 1 }] },
        });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions/ver-w3-1`) ||
          p.endsWith("/workers/workers/w-wave3/versions/ver-w3-1")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-w3-1",
            number: 1,
            resources: {
              bindings: [{ name: "PLAIN_VAR", type: "plain_text", text: "hello" }],
              script_runtime: { compatibility_date: "2026-03-01", usage_model: "standard" },
            },
          },
        });
      }
      return origFetch(input, init);
    };

    const exports = this.ctx.exports as unknown as TestExports;
    const baseSubresource = `account/${ids.accountId}/worker/w-wave3`;
    const makeQueue = (allowContentRead: boolean) => {
      const submitted: Array<{ id: number; description: ActionDescription }> = [];
      class Q extends RpcTarget {
        async submitAction(id: number, description: ActionDescription): Promise<void> {
          submitted.push({ id, description });
        }
        async authorizeObservation(description: ObservationDescription): Promise<void> {
          if (
            !allowContentRead &&
            description.subresources?.some((sub) => sub !== baseSubresource)
          ) {
            throw new Error("Content read denied by observer");
          }
        }
      }
      return { queue: new RpcStub(new Q()) as unknown as ApprovalQueue, submitted };
    };

    const adminUser = exports.TestUser({ props: { userObjectId: adminUserObjectId } });
    const adminResolved = await adminUser.getGatekeeperClassFor(
      workerScriptUrl(ids.accountId, ids.scriptName),
    );
    const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      `prod-ws-wave3-admin-${adminUserObjectId}`,
      () => ({
        class: adminResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (adminResolved as unknown as Disposable)[Symbol.dispose]?.();

    const editorUser = exports.TestUser({ props: { userObjectId: editorOnlyUserObjectId } });
    const editorResolved = await editorUser.getGatekeeperClassFor(
      workerScriptUrl(ids.accountId, ids.scriptName),
    );
    const editorGk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      `prod-ws-wave3-editor-${editorOnlyUserObjectId}`,
      () => ({
        class: editorResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (editorResolved as unknown as Disposable)[Symbol.dispose]?.();

    const fullQ = makeQueue(true);
    const metaOnlyQ = makeQueue(false);
    const editorQ = makeQueue(true);

    const metaOnlySession = await openWorkerSession(gk, metaOnlyQ.queue);
    const fullSession = await openWorkerSession(gk, fullQ.queue);
    const editorSession = await openWorkerSession(editorGk, editorQ.queue);

    try {
      // #1399.1: Metadata-only observer can call getSettings (no pending deploy),
      // but is rejected on getVersion, deployVersion, and rollbackDeployment.
      const baseSettings = await metaOnlySession.getSettings();
      const metadataOnlySettingsOk = baseSettings.scriptName === ids.scriptName;

      let metadataOnlyGetVersionError = "";
      try {
        await metaOnlySession.getVersion("ver-w3-1");
      } catch (err) {
        metadataOnlyGetVersionError = err instanceof Error ? err.message : String(err);
      }

      let metadataOnlyDeployError = "";
      try {
        await metaOnlySession.deployVersion({
          versions: [{ versionId: "ver-w3-1", percentage: 100 }],
        });
      } catch (err) {
        metadataOnlyDeployError = err instanceof Error ? err.message : String(err);
      }

      let metadataOnlyRollbackError = "";
      try {
        await metaOnlySession.rollbackDeployment({ versionId: "ver-w3-1" });
      } catch (err) {
        metadataOnlyRollbackError = err instanceof Error ? err.message : String(err);
      }

      // Now stage a deployVersion via the full session so journal has targetVersionConfig,
      // and verify metaOnlySession.getSettings() now demands content-read authorization!
      await fullSession.deployVersion({
        versions: [{ versionId: "ver-w3-1", percentage: 100 }],
      });
      const stagedDeploySub = fullQ.submitted[fullQ.submitted.length - 1]!;
      let metadataOnlyPendingDeploySettingsError = "";
      try {
        await metaOnlySession.getSettings();
      } catch (err) {
        metadataOnlyPendingDeploySettingsError = err instanceof Error ? err.message : String(err);
      }
      await gk.rejectAction(stagedDeploySub.id);

      // #1399.3: Omitted previews_enabled on setSubdomain({ enabled: true }) resolves & sends previews_enabled: true
      // and exposes latest version in the approval card.
      currentSubdomainResponse = { enabled: false }; // previews_enabled omitted!
      await fullSession.setSubdomain({ enabled: true });
      const setSubdomainSub = fullQ.submitted[fullQ.submitted.length - 1]!;
      const setSubdomainCardJson = JSON.stringify(setSubdomainSub.description);
      const setSubdomainCardIncludesPreviews =
        setSubdomainCardJson.includes("Preview URLs enabled");
      const setSubdomainCardIncludesLatestVersion = setSubdomainCardJson.includes("ver-w3-1");
      await gk.applyAction(
        setSubdomainSub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      // #1399.6: putSecret colliding with existing plain_text binding fails before queuing!
      const countBeforeCollision = fullQ.submitted.length;
      let putSecretCollisionError = "";
      try {
        await fullSession.putSecret({ name: "PLAIN_VAR", text: "secret-val" });
      } catch (err) {
        putSecretCollisionError = err instanceof Error ? err.message : String(err);
      }
      const putSecretCollisionSubmitted = fullQ.submitted.length > countBeforeCollision;

      // #1399.10: uploadVersion with previews_enabled true uses await-decision delivery;
      // with previews_enabled false uses continue-with-simulation.
      currentSubdomainResponse = { enabled: false, previews_enabled: true };
      await fullSession.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('p'); } };",
          },
        ],
      });
      const previewUploadSub = fullQ.submitted[fullQ.submitted.length - 1]!;
      await gk.rejectAction(previewUploadSub.id);

      currentSubdomainResponse = { enabled: false, previews_enabled: false };
      await fullSession.uploadVersion({
        mainModule: "index.js",
        modules: [
          {
            filename: "index.js",
            content: "export default { fetch() { return new Response('np'); } };",
          },
        ],
      });
      const noPreviewUploadSub = fullQ.submitted[fullQ.submitted.length - 1]!;
      await gk.rejectAction(noPreviewUploadSub.id);

      // #1399.11: Editor-only user is rejected before queuing on putSecret, deleteSecret, and deleteScript.
      let editorPutSecretError = "";
      try {
        await editorSession.putSecret({ name: "NEW_SECRET", text: "s" });
      } catch (err) {
        editorPutSecretError = err instanceof Error ? err.message : String(err);
      }
      let editorDeleteSecretError = "";
      try {
        await editorSession.deleteSecret("NEW_SECRET");
      } catch (err) {
        editorDeleteSecretError = err instanceof Error ? err.message : String(err);
      }
      let editorDeleteScriptError = "";
      try {
        await editorSession.deleteScript();
      } catch (err) {
        editorDeleteScriptError = err instanceof Error ? err.message : String(err);
      }

      return {
        metadataOnlySettingsOk,
        metadataOnlyGetVersionError,
        metadataOnlyDeployError,
        metadataOnlyRollbackError,
        metadataOnlyPendingDeploySettingsError,
        setSubdomainPostBody: lastSubdomainPostBody,
        setSubdomainCardIncludesPreviews,
        setSubdomainCardIncludesLatestVersion,
        putSecretCollisionError,
        putSecretCollisionSubmitted,
        previewUploadAwaitDecision: previewUploadSub.description.awaitDecision,
        previewUploadAutoApprovable: previewUploadSub.description.autoApprovable === true,
        noPreviewUploadAwaitDecision: noPreviewUploadSub.description.awaitDecision,
        noPreviewUploadAutoApprovable: noPreviewUploadSub.description.autoApprovable === true,
        editorPutSecretError,
        editorDeleteSecretError,
        editorDeleteScriptError,
        editorSubmittedCount: editorQ.submitted.length,
      };
    } finally {
      (metaOnlySession as unknown as Disposable)[Symbol.dispose]?.();
      (fullSession as unknown as Disposable)[Symbol.dispose]?.();
      (editorSession as unknown as Disposable)[Symbol.dispose]?.();
      (fullQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      (metaOnlyQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      (editorQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }

  async runWave4WorkerRegressionsScenario(
    adminUserObjectId: string,
    ids: { accountId: string; scriptName: string; creatableScriptName: string },
  ): Promise<{
    preCreateUploadAppliedOk: boolean;
    preCreateDriftedUploadError: string;
    resolvedProvisionalDeployProjectedBinding: boolean;
    resolvedProvisionalDeployProjectedSecret: boolean;
    metadataOnlyPendingDeployListSecretsError: string;
    putSecretZeroDeployError: string;
    putSecretCanaryError: string;
    putSecretStaleLatestError: string;
    deleteSecretStaleLatestError: string;
    putSecretLatest100AppliedOk: boolean;
    putSecretSentText: string;
  }> {
    const origFetch = globalThis.fetch;
    let createdWorkerExists = false;
    let createdWorkerCompatDate = "2026-03-01";
    let createdWorkerUploadCount = 0;

    let liveDeployments: Array<{
      id: string;
      versions: Array<{ version_id: string; percentage: number }>;
    }> = [];
    let liveVersions: Array<{ id: string; number: number }> = [{ id: "ver-w4-1", number: 1 }];
    let putSecretSentText = "";

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const p = url.pathname;
      const method = req.method.toUpperCase();

      // --- Creatable worker mocks (#1399.2) ---
      if (p.endsWith("/workers/workers") && method === "POST") {
        createdWorkerExists = true;
        return Response.json({
          success: true,
          result: {
            id: "w-wave4-created",
            name: ids.creatableScriptName,
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
      }
      if (
        (p.endsWith(`/workers/workers/${ids.creatableScriptName}`) ||
          p.endsWith("/workers/workers/w-wave4-created")) &&
        method === "GET"
      ) {
        if (!createdWorkerExists) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: {
            id: "w-wave4-created",
            name: ids.creatableScriptName,
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.creatableScriptName}/settings`) && method === "GET") {
        if (createdWorkerUploadCount === 0) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "script not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: {
            compatibility_date: createdWorkerCompatDate,
            usage_model: "standard",
            bindings: [],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.creatableScriptName}/subdomain`) && method === "GET") {
        if (createdWorkerUploadCount === 0) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "script not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: { enabled: false, previews_enabled: false },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.creatableScriptName}/deployments`) && method === "GET") {
        if (createdWorkerUploadCount === 0) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "script not found" }] },
            { status: 404 },
          );
        }
        return Response.json({ success: true, result: { deployments: [] } });
      }
      if (p.endsWith(`/workers/scripts/${ids.creatableScriptName}/secrets`) && method === "GET") {
        if (createdWorkerUploadCount === 0) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "script not found" }] },
            { status: 404 },
          );
        }
        return Response.json({ success: true, result: [] });
      }
      if (p.endsWith(`/workers/scripts/${ids.creatableScriptName}/versions`) && method === "GET") {
        if (createdWorkerUploadCount === 0) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "script not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: { items: [{ id: "ver-created-1", number: 1 }] },
        });
      }
      if (p.endsWith("/workers/workers/w-wave4-created/versions") && method === "GET") {
        return Response.json({
          success: true,
          result:
            createdWorkerUploadCount === 0 ? [] : [{ id: "ver-created-1", number: 1 }],
        });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.creatableScriptName}/versions/ver-created-1`) ||
          p.endsWith("/workers/workers/w-wave4-created/versions/ver-created-1")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-created-1",
            number: 1,
            resources: {
              bindings: [],
              script_runtime: {
                compatibility_date: createdWorkerCompatDate,
                usage_model: "standard",
              },
            },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.creatableScriptName}/versions`) && method === "POST") {
        if (createdWorkerUploadCount === 0) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "script not found" }] },
            { status: 404 },
          );
        }
        createdWorkerUploadCount++;
        return Response.json({
          success: true,
          result: { id: `ver-created-${createdWorkerUploadCount}` },
        });
      }
      if (p.endsWith("/workers/workers/w-wave4-created/versions") && method === "POST") {
        createdWorkerUploadCount++;
        return Response.json({
          success: true,
          result: { id: `ver-created-${createdWorkerUploadCount}` },
        });
      }

      // --- Existing worker mocks (#1399.3, #1399.7, #1399.8) ---
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}`) ||
          p.endsWith("/workers/workers/w-wave4")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "w-wave4",
            name: ids.scriptName,
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/settings`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2026-03-01",
            usage_model: "standard",
            bindings: [{ name: "BASE_KV", type: "kv_namespace" }],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/subdomain`) && method === "GET") {
        return Response.json({
          success: true,
          result: { enabled: false, previews_enabled: false },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "GET") {
        return Response.json({
          success: true,
          result: [{ name: "EXISTING_SECRET", type: "secret_text" }],
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "PUT") {
        const body = (await req.json()) as { name?: string; text?: string };
        putSecretSentText = body.text ?? "";
        return Response.json({
          success: true,
          result: { name: body.name ?? "WAVE4_SEC", type: "secret_text" },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "GET") {
        return Response.json({ success: true, result: { deployments: liveDeployments } });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) ||
          p.endsWith("/workers/workers/w-wave4/versions")) &&
        method === "GET"
      ) {
        return Response.json({ success: true, result: { items: liveVersions } });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) && method === "POST") {
        liveVersions = [
          { id: "ver-w4-2", number: 2 },
          { id: "ver-w4-1", number: 1 },
        ];
        return Response.json({ success: true, result: { id: "ver-w4-2" } });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions/ver-w4-1`) ||
          p.endsWith("/workers/workers/w-wave4/versions/ver-w4-1")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-w4-1",
            number: 1,
            resources: {
              bindings: [
                { name: "BASE_KV", type: "kv_namespace" },
                { name: "EXISTING_SECRET", type: "secret_text" },
              ],
              script_runtime: { compatibility_date: "2026-03-01", usage_model: "standard" },
            },
          },
        });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions/ver-w4-2`) ||
          p.endsWith("/workers/workers/w-wave4/versions/ver-w4-2")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-w4-2",
            number: 2,
            resources: {
              bindings: [
                { name: "RESOLVED_KV", type: "kv_namespace" },
                { name: "RESOLVED_SEC", type: "secret_text" },
              ],
              script_runtime: { compatibility_date: "2026-04-01", usage_model: "standard" },
            },
          },
        });
      }
      return origFetch(input, init);
    };

    const exports = this.ctx.exports as unknown as TestExports;
    const baseSubresource = `account/${ids.accountId}/worker/w-wave4`;
    const makeQueue = (allowContentRead: boolean) => {
      const submitted: Array<{ id: number; description: ActionDescription }> = [];
      class Q extends RpcTarget {
        async submitAction(id: number, description: ActionDescription): Promise<void> {
          submitted.push({ id, description });
        }
        async authorizeObservation(description: ObservationDescription): Promise<void> {
          if (
            !allowContentRead &&
            description.subresources?.some((sub) => sub !== baseSubresource)
          ) {
            throw new Error("Content read denied by observer");
          }
        }
      }
      return { queue: new RpcStub(new Q()) as unknown as ApprovalQueue, submitted };
    };

    const adminUser = exports.TestUser({ props: { userObjectId: adminUserObjectId } });
    const adminResolved = await adminUser.getGatekeeperClassFor(
      workerScriptUrl(ids.accountId, ids.scriptName),
    );
    const gk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      `prod-ws-wave4-existing-${adminUserObjectId}`,
      () => ({
        class: adminResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (adminResolved as unknown as Disposable)[Symbol.dispose]?.();

    const vendor = exports.TestVendor;
    const adminVerifier = exports.TestCloudflareVerifier({
      props: { userObjectId: adminUserObjectId },
    });
    const created = await vendor.createResource("worker-script", ids.creatableScriptName);
    const creatableFacetName = `prod-ws-wave4-created-${adminUserObjectId}`;
    const creatableGk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
      creatableFacetName,
      () => ({
        class: created.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (created as unknown as Disposable)[Symbol.dispose]?.();

    const creatableQ = makeQueue(true);
    const fullQ = makeQueue(true);
    const metaOnlyQ = makeQueue(false);

    const creatableSession = await openWorkerSession(creatableGk, creatableQ.queue);
    const fullSession = await openWorkerSession(gk, fullQ.queue);
    const metaOnlySession = await openWorkerSession(gk, metaOnlyQ.queue);

    try {
      // #1399.2: Stage two uploads BEFORE Worker creation, apply creation, verify first applies
      // cleanly against post-creation baseline, then inject out-of-band drift and verify second rejects.
      await creatableSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('v1'); } };" }],
        compatibilityDate: "2026-03-01",
      });
      const firstPreCreateSub = creatableQ.submitted[0]!;
      await creatableSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('v2'); } };" }],
        compatibilityDate: "2026-03-01",
      });
      const secondPreCreateSub = creatableQ.submitted[1]!;

      (creatableSession as unknown as Disposable)[Symbol.dispose]?.();
      const bindResult = await creatableGk.applyCreation(
        adminVerifier as unknown as Fetcher<GatekeeperUserVerifier>,
        workerAccountUrl(ids.accountId),
      );
      this.ctx.facets.abort(creatableFacetName, new Error("replace with bound gatekeeper class"));
      const boundCreatedGk = this.ctx.facets.get<CloudflareWorkerScriptGatekeeper>(
        creatableFacetName,
        () => ({
          class: bindResult.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
        }),
      );
      (bindResult as unknown as Disposable)[Symbol.dispose]?.();

      await boundCreatedGk.applyAction(
        firstPreCreateSub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );
      const preCreateUploadAppliedOk = createdWorkerUploadCount === 1;

      // Out-of-band drift: live worker compatibility_date changed before second pre-creation action applies.
      createdWorkerCompatDate = "2026-09-01";
      let preCreateDriftedUploadError = "";
      try {
        await boundCreatedGk.applyAction(
          secondPreCreateSub.id,
          new RpcStub(new TestGitCache()) as unknown as GitCache,
        );
      } catch (err) {
        preCreateDriftedUploadError = err instanceof Error ? err.message : String(err);
      }

      // #1399.3 & #1399.7: Upload a version (getting provisional ID), apply it so it resolves to ver-w4-2,
      // then call deployVersion using that already-resolved provisional ID and verify settings + secrets
      // projection AND metadata-only observer content-read rejection on listSecrets.
      const uploadRes = await fullSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('w4-v2'); } };" }],
        compatibilityDate: "2026-04-01",
      });
      const uploadSub = fullQ.submitted[fullQ.submitted.length - 1]!;
      await gk.applyAction(
        uploadSub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );

      await fullSession.deployVersion({
        versions: [{ versionId: uploadRes.provisionalVersionId!, percentage: 100 }],
        message: "deploy already-resolved provisional",
      });
      const pendingDeploySub = fullQ.submitted[fullQ.submitted.length - 1]!;
      const projectedSettings = await fullSession.getSettings();
      const projectedSecrets = await fullSession.listSecrets();
      const resolvedProvisionalDeployProjectedBinding = projectedSettings.bindings.some(
        (b) => b.name === "RESOLVED_KV",
      );
      const resolvedProvisionalDeployProjectedSecret = projectedSecrets.some(
        (s) => s.name === "RESOLVED_SEC",
      );

      let metadataOnlyPendingDeployListSecretsError = "";
      try {
        await metaOnlySession.listSecrets();
      } catch (err) {
        metadataOnlyPendingDeployListSecretsError = err instanceof Error ? err.message : String(err);
      }
      await gk.rejectAction(pendingDeploySub.id);

      // #1399.8: putSecret & deleteSecret deployment guard against 0% / canary / non-latest 100%,
      // then succeeds when latest version is deployed at 100%.
      liveDeployments = [];
      let putSecretZeroDeployError = "";
      try {
        await fullSession.putSecret({ name: "WAVE4_SEC", text: "secret-val-4" });
      } catch (err) {
        putSecretZeroDeployError = err instanceof Error ? err.message : String(err);
      }

      liveDeployments = [
        {
          id: "dep-canary",
          versions: [
            { version_id: "ver-w4-1", percentage: 80 },
            { version_id: "ver-w4-2", percentage: 20 },
          ],
        },
      ];
      let putSecretCanaryError = "";
      try {
        await fullSession.putSecret({ name: "WAVE4_SEC", text: "secret-val-4" });
      } catch (err) {
        putSecretCanaryError = err instanceof Error ? err.message : String(err);
      }

      liveDeployments = [
        {
          id: "dep-stale",
          versions: [{ version_id: "ver-w4-1", percentage: 100 }],
        },
      ];
      let putSecretStaleLatestError = "";
      try {
        await fullSession.putSecret({ name: "WAVE4_SEC", text: "secret-val-4" });
      } catch (err) {
        putSecretStaleLatestError = err instanceof Error ? err.message : String(err);
      }
      let deleteSecretStaleLatestError = "";
      try {
        await fullSession.deleteSecret("EXISTING_SECRET");
      } catch (err) {
        deleteSecretStaleLatestError = err instanceof Error ? err.message : String(err);
      }

      liveDeployments = [
        {
          id: "dep-latest",
          versions: [{ version_id: "ver-w4-2", percentage: 100 }],
        },
      ];
      await fullSession.putSecret({ name: "WAVE4_SEC", text: "secret-val-4" });
      const putSecretSub = fullQ.submitted[fullQ.submitted.length - 1]!;
      await gk.applyAction(
        putSecretSub.id,
        new RpcStub(new TestGitCache()) as unknown as GitCache,
      );
      const putSecretLatest100AppliedOk = putSecretSentText === "secret-val-4";

      return {
        preCreateUploadAppliedOk,
        preCreateDriftedUploadError,
        resolvedProvisionalDeployProjectedBinding,
        resolvedProvisionalDeployProjectedSecret,
        metadataOnlyPendingDeployListSecretsError,
        putSecretZeroDeployError,
        putSecretCanaryError,
        putSecretStaleLatestError,
        deleteSecretStaleLatestError,
        putSecretLatest100AppliedOk,
        putSecretSentText,
      };
    } finally {
      (creatableSession as unknown as Disposable)[Symbol.dispose]?.();
      (fullSession as unknown as Disposable)[Symbol.dispose]?.();
      (metaOnlySession as unknown as Disposable)[Symbol.dispose]?.();
      (creatableQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      (fullQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      (metaOnlyQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }

  async runAdversarialWorkerRegressionsScenario(
    adminUserObjectId: string,
    ids: { accountId: string; scriptName: string },
  ): Promise<{
    outOfBandCompatDiffEscalated: boolean;
    outOfBandUnreadableStagingError: string;
    concurrentSecretsSent: Record<string, string>;
    pendingProvDeployProjectedBinding: boolean;
    pendingProvDeployProjectedCompatDate: string | undefined;
    metaOnlyPendingProvDeploySettingsError: string;
    metaOnlyPendingProvDeploySecretsError: string;
    disableSubdomainReturnedPreviewsEnabled: boolean | null | undefined;
    disableSubdomainReadPreviewsEnabled: boolean | null | undefined;
  }> {
    const origFetch = globalThis.fetch;
    let liveSubdomain: Record<string, unknown> = { enabled: false, previews_enabled: false };
    let liveDeployments: Array<{
      id: string;
      versions: Array<{ version_id: string; percentage: number }>;
    }> = [{ id: "dep-adv-1", versions: [{ version_id: "ver-deployed", percentage: 100 }] }];
    let liveVersions: Array<{ id: string; number: number }> = [
      { id: "ver-out-of-band", number: 2 },
      { id: "ver-deployed", number: 1 },
    ];
    let outOfBandReadable = true;
    const concurrentSecretsSent: Record<string, string> = {};
    let uploadCounter = 2;

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const p = url.pathname;
      const method = req.method.toUpperCase();
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}`) ||
          p.endsWith("/workers/workers/w-adv")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "w-adv",
            name: ids.scriptName,
            subdomain: liveSubdomain,
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/settings`) && method === "GET") {
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2025-01-01",
            usage_model: "standard",
            bindings: [{ name: "DEPLOYED_KV", type: "kv_namespace" }],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/subdomain`) && method === "GET") {
        return Response.json({
          success: true,
          result: liveSubdomain,
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "GET") {
        return Response.json({
          success: true,
          result: [{ name: "DEPLOYED_SEC", type: "secret_text" }],
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "PUT") {
        const body = (await req.json()) as { name?: string; text?: string };
        if (body.name && typeof body.text === "string") {
          concurrentSecretsSent[body.name] = body.text;
        }
        return Response.json({
          success: true,
          result: { name: body.name ?? "UNKNOWN", type: "secret_text" },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "GET") {
        return Response.json({
          success: true,
          result: { deployments: liveDeployments },
        });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) ||
          p.endsWith("/workers/workers/w-adv/versions")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: { items: liveVersions },
        });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions/ver-out-of-band`) ||
          p.endsWith("/workers/workers/w-adv/versions/ver-out-of-band")) &&
        method === "GET"
      ) {
        if (!outOfBandReadable) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "Not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: {
            id: "ver-out-of-band",
            number: 2,
            compatibility_date: "2026-04-01",
            usage_model: "standard",
            bindings: [
              { name: "OOB_KV", type: "kv_namespace" },
              { name: "OOB_SEC", type: "secret_text" },
            ],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) && method === "POST") {
        uploadCounter += 1;
        const newId = `ver-adv-${uploadCounter}`;
        liveVersions = [{ id: newId, number: uploadCounter }, ...liveVersions];
        return Response.json({
          success: true,
          result: { id: newId, number: uploadCounter },
        });
      }
      return Response.json({ success: false, errors: [{ code: 404, message: `Unexpected ${method} ${p}` }] }, { status: 404 });
    };

    const exports = this.ctx.exports as unknown as TestExports;
    const adminUser = exports.TestUser({ props: { userObjectId: adminUserObjectId } });
    const adminResolved = await adminUser.getGatekeeperClassFor(
      workerScriptUrl(ids.accountId, ids.scriptName),
    );
    const gk = this.ctx.facets.get(
      "prod-adv-worker",
      () => ({
        class: adminResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
      }),
    );
    (adminResolved as unknown as Disposable)[Symbol.dispose]?.();

    const fullQ = createContentFilterApprovalQueue(true);
    const metaOnlyQ = createContentFilterApprovalQueue(false);
    const fullSession = await openWorkerSession(gk, fullQ.queue);
    const metaOnlySession = await openWorkerSession(gk, metaOnlyQ.queue);

    try {
      // Finding 1a: Passing compatibilityDate matching deployed /settings (2025-01-01) differs from
      // out-of-band latest version (2026-04-01), so uploadVersion must escalate to uploadVersionConfig.
      await fullSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('a'); } }" }],
        compatibilityDate: "2025-01-01",
      });
      const oobEntry = fullQ.submitted[fullQ.submitted.length - 1]!;
      const outOfBandCompatDiffEscalated = !oobEntry.description.autoApprovable;
      await gk.rejectAction(oobEntry.id);

      // Finding 1b: When out-of-band latest version metadata is unreadable, staging keepBindings: true fails closed.
      outOfBandReadable = false;
      let outOfBandUnreadableStagingError = "";
      try {
        await fullSession.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('b'); } }" }],
          keepBindings: true,
        });
      } catch (err) {
        outOfBandUnreadableStagingError = err instanceof Error ? err.message : String(err);
      }
      outOfBandReadable = true;

      // Finding 3: Concurrent putSecret calls must not prune each other's pending KV secret handles.
      liveVersions = [{ id: "ver-deployed", number: 1 }];
      liveDeployments = [{ id: "dep-adv-1", versions: [{ version_id: "ver-deployed", percentage: 100 }] }];
      const beforeSecretsLen = fullQ.submitted.length;
      await Promise.all([
        fullSession.putSecret({ name: "CONC_SEC_A", text: "secret-alpha" }),
        fullSession.putSecret({ name: "CONC_SEC_B", text: "secret-beta" }),
      ]);
      const secIdA = fullQ.submitted[beforeSecretsLen]!.id;
      const secIdB = fullQ.submitted[beforeSecretsLen + 1]!.id;
      await gk.applyAction(secIdA, new RpcStub(new TestGitCache()) as unknown as GitCache);
      await gk.applyAction(secIdB, new RpcStub(new TestGitCache()) as unknown as GitCache);

      // Finding 4: Stage uploadVersion (provId) + pending deployVersion(provId), apply uploadVersion so provId
      // resolves and retires while deployVersion stays pending -> simulation and content-read auth must still project provId.
      const uploadRes = await fullSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('c'); } }" }],
        compatibilityDate: "2026-05-01",
        bindings: [{ name: "STAGED_PROV_KV", type: "kv_namespace", namespace_id: "ns-staged" }],
      });
      const uploadActionId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      await fullSession.deployVersion({
        versions: [{ versionId: uploadRes.provisionalVersionId!, percentage: 100 }],
        message: "deploy pending provisional",
      });
      const pendingDeployId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      await gk.applyAction(uploadActionId, new RpcStub(new TestGitCache()) as unknown as GitCache);

      const projectedSettings = await fullSession.getSettings();
      const pendingProvDeployProjectedBinding = projectedSettings.bindings.some(
        (b) => b.name === "STAGED_PROV_KV",
      );
      const pendingProvDeployProjectedCompatDate = projectedSettings.compatibilityDate;

      let metaOnlyPendingProvDeploySettingsError = "";
      try {
        await metaOnlySession.getSettings();
      } catch (err) {
        metaOnlyPendingProvDeploySettingsError = err instanceof Error ? err.message : String(err);
      }
      let metaOnlyPendingProvDeploySecretsError = "";
      try {
        await metaOnlySession.listSecrets();
      } catch (err) {
        metaOnlyPendingProvDeploySecretsError = err instanceof Error ? err.message : String(err);
      }
      await gk.rejectAction(pendingDeployId);

      // Finding 5: setSubdomain({ enabled: false }) must return previewsEnabled: false matching getSubdomain()
      // when previews_enabled was omitted/defaulted on the live Worker.
      liveSubdomain = { enabled: true };
      const disableSubdomainRes = await fullSession.setSubdomain({ enabled: false });
      const disableSubdomainRead = await fullSession.getSubdomain();
      const subActionId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      await gk.rejectAction(subActionId);

      return {
        outOfBandCompatDiffEscalated,
        outOfBandUnreadableStagingError,
        concurrentSecretsSent,
        pendingProvDeployProjectedBinding,
        pendingProvDeployProjectedCompatDate,
        metaOnlyPendingProvDeploySettingsError,
        metaOnlyPendingProvDeploySecretsError,
        disableSubdomainReturnedPreviewsEnabled: disableSubdomainRes.previewsEnabled,
        disableSubdomainReadPreviewsEnabled: disableSubdomainRead.previewsEnabled,
      };
    } finally {
      (fullSession as unknown as Disposable)[Symbol.dispose]?.();
      (metaOnlySession as unknown as Disposable)[Symbol.dispose]?.();
      (fullQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      (metaOnlyQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }

  async runWave5WorkerRegressionsScenario(
    adminUserObjectId: string,
    ids: { accountId: string; scriptName: string; zeroVersionScriptName: string },
  ): Promise<{
    metaOnlyOobUploadError: string;
    metaOnlySoleDeployedUploadOk: boolean;
    inheritedFlagsClearEscalated: boolean;
    inheritedFlagsClearReason: string;
    inheritedBindingDropEscalated: boolean;
    inheritedBindingDropSummary: string;
    plainToSecretChainStagedOk: boolean;
    plainToSecretChainAppliedOk: boolean;
    stagedGetVersionCompatDate: string | undefined;
    stagedGetVersionLimitsCpuMs: number | undefined;
    empty204Format: string;
    empty204TotalBytes: number;
    empty204MetaOnlyError: string;
    preUploadSubdomainDriftedError: string;
    deleteSecretKeyAppliedOk: boolean;
    putSecretStagedDeploymentId: string | undefined;
    putSecretCanaryAppliedOk: boolean;
    putSecretCanarySentVersionId: string | undefined;
  }> {
    const origFetch = globalThis.fetch;
    let liveSubdomain: Record<string, unknown> = { enabled: false, previews_enabled: false };
    let liveDeployments: Array<{
      id: string;
      versions: Array<{ version_id: string; percentage: number }>;
    }> = [{ id: "dep-w5-1", versions: [{ version_id: "ver-w5-deployed", percentage: 100 }] }];
    let liveVersions: Array<{ id: string; number: number }> = [
      { id: "ver-w5-oob", number: 2 },
      { id: "ver-w5-deployed", number: 1 },
    ];
    let liveSettings: Record<string, unknown> = {
      compatibility_date: "2025-01-01",
      compatibility_flags: ["nodejs_compat"],
      usage_model: "standard",
      bindings: [
        { name: "LIVE_KV", type: "kv_namespace" },
        { name: "SHARED_NAME", type: "plain_text", text: "plain-v1" },
        { name: "SIGNING_KEY", type: "secret_key" },
      ],
    };
    let liveSecrets: Array<{ name: string; type: string }> = [
      { name: "SIGNING_KEY", type: "secret_key" },
    ];
    let oobVersionPayload: Record<string, unknown> = {
      id: "ver-w5-oob",
      number: 2,
      compatibility_date: "2025-01-01",
      compatibility_flags: [],
      usage_model: "standard",
      bindings: [
        { name: "SHARED_NAME", type: "plain_text", text: "plain-v1" },
        { name: "SIGNING_KEY", type: "secret_key" },
      ],
    };
    let uploadCounter = 2;
    let deploymentCounter = 1;
    let lastDeploySentVersionId: string | undefined;

    // Separate state for 0-version Worker (#1399.7)
    let zeroLiveVersions: Array<{ id: string; number: number }> = [];
    let zeroLiveSubdomain: Record<string, unknown> = { enabled: false, previews_enabled: false };

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = new URL(req.url);
      const p = url.pathname;
      const method = req.method.toUpperCase();

      // --- 0-version Worker routes (#1399.7) ---
      if (
        (p.endsWith(`/workers/workers/${ids.zeroVersionScriptName}`) ||
          p.endsWith("/workers/workers/w-w5-zero")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: { id: "w-w5-zero", name: ids.zeroVersionScriptName, subdomain: zeroLiveSubdomain },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.zeroVersionScriptName}/settings`) && method === "GET") {
        if (zeroLiveVersions.length === 0) {
          return Response.json(
            { success: false, errors: [{ code: 10007, message: "Not found" }] },
            { status: 404 },
          );
        }
        return Response.json({
          success: true,
          result: {
            compatibility_date: "2026-03-01",
            usage_model: "standard",
            bindings: [],
          },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.zeroVersionScriptName}/subdomain`) && method === "GET") {
        return Response.json({ success: true, result: zeroLiveSubdomain });
      }
      if (p.endsWith(`/workers/scripts/${ids.zeroVersionScriptName}/subdomain`) && method === "POST") {
        const body = (await req.json()) as Record<string, unknown>;
        zeroLiveSubdomain = { ...zeroLiveSubdomain, ...body };
        return Response.json({ success: true, result: zeroLiveSubdomain });
      }
      if (p.endsWith(`/workers/scripts/${ids.zeroVersionScriptName}/secrets`) && method === "GET") {
        return Response.json({ success: true, result: [] });
      }
      if (p.endsWith(`/workers/scripts/${ids.zeroVersionScriptName}/deployments`) && method === "GET") {
        return Response.json({ success: true, result: { deployments: [] } });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.zeroVersionScriptName}/versions`) ||
          p.endsWith("/workers/workers/w-w5-zero/versions")) &&
        method === "GET"
      ) {
        return Response.json({ success: true, result: { items: zeroLiveVersions } });
      }
      if (p.endsWith(`/workers/scripts/${ids.zeroVersionScriptName}/versions`) && method === "POST") {
        const newId = "ver-zero-first-w5";
        zeroLiveVersions = [{ id: newId, number: 1 }];
        return Response.json({ success: true, result: { id: newId, number: 1 } });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.zeroVersionScriptName}/versions/ver-zero-first-w5`) ||
          p.endsWith("/workers/workers/w-w5-zero/versions/ver-zero-first-w5")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: {
            id: "ver-zero-first-w5",
            number: 1,
            compatibility_date: "2026-03-01",
            usage_model: "standard",
            bindings: [],
          },
        });
      }

      // --- Main Wave 5 Worker routes ---
      if (
        (p.endsWith(`/workers/workers/${ids.scriptName}`) ||
          p.endsWith("/workers/workers/w-w5")) &&
        method === "GET"
      ) {
        return Response.json({
          success: true,
          result: { id: "w-w5", name: ids.scriptName, subdomain: liveSubdomain },
        });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}`) && method === "GET") {
        // #1399.5: Static-assets-only Worker returns HTTP 204 No Content.
        return new Response(null, { status: 204 });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/settings`) && method === "GET") {
        return Response.json({ success: true, result: liveSettings });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/subdomain`) && method === "GET") {
        return Response.json({ success: true, result: liveSubdomain });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "GET") {
        return Response.json({ success: true, result: liveSecrets });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/secrets`) && method === "PUT") {
        const body = (await req.json()) as { name?: string; text?: string };
        const secretName = body.name ?? "UNKNOWN";
        if (!liveSecrets.some((s) => s.name === secretName)) {
          liveSecrets = [...liveSecrets, { name: secretName, type: "secret_text" }];
        }
        const prevBindings = (liveSettings.bindings as Array<{ name: string; type: string }>) ?? [];
        liveSettings = {
          ...liveSettings,
          bindings: [
            ...prevBindings.filter((b) => b.name !== secretName),
            { name: secretName, type: "secret_text" },
          ],
        };
        uploadCounter += 1;
        const newVerId = `ver-w5-sec-${uploadCounter}`;
        liveVersions = [{ id: newVerId, number: uploadCounter }, ...liveVersions];
        deploymentCounter += 1;
        liveDeployments = [
          { id: `dep-w5-${deploymentCounter}`, versions: [{ version_id: newVerId, percentage: 100 }] },
          ...liveDeployments,
        ];
        return Response.json({
          success: true,
          result: { name: secretName, type: "secret_text" },
        });
      }
      if (p.includes(`/workers/scripts/${ids.scriptName}/secrets/`) && method === "DELETE") {
        const delName = decodeURIComponent(p.split("/secrets/")[1] ?? "");
        liveSecrets = liveSecrets.filter((s) => s.name !== delName);
        const prevBindings = (liveSettings.bindings as Array<{ name: string; type: string }>) ?? [];
        liveSettings = {
          ...liveSettings,
          bindings: prevBindings.filter((b) => b.name !== delName),
        };
        uploadCounter += 1;
        const newVerId = `ver-w5-delsec-${uploadCounter}`;
        liveVersions = [{ id: newVerId, number: uploadCounter }, ...liveVersions];
        deploymentCounter += 1;
        liveDeployments = [
          { id: `dep-w5-${deploymentCounter}`, versions: [{ version_id: newVerId, percentage: 100 }] },
          ...liveDeployments,
        ];
        return Response.json({ success: true, result: null });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "GET") {
        return Response.json({ success: true, result: { deployments: liveDeployments } });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/deployments`) && method === "POST") {
        const body = (await req.json()) as {
          versions: Array<{ version_id: string; percentage: number }>;
        };
        lastDeploySentVersionId = body.versions[0]?.version_id;
        deploymentCounter += 1;
        liveDeployments = [
          { id: `dep-w5-${deploymentCounter}`, versions: body.versions },
          ...liveDeployments,
        ];
        // If deploying the version that dropped SHARED_NAME, reflect it in liveSettings.
        if (body.versions.length === 1 && body.versions[0]?.percentage === 100) {
          const prevBindings = (liveSettings.bindings as Array<{ name: string; type: string }>) ?? [];
          liveSettings = {
            ...liveSettings,
            bindings: prevBindings.filter((b) => b.name !== "SHARED_NAME"),
          };
        }
        return Response.json({
          success: true,
          result: { id: `dep-w5-${deploymentCounter}`, versions: body.versions },
        });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) ||
          p.endsWith("/workers/workers/w-w5/versions")) &&
        method === "GET"
      ) {
        return Response.json({ success: true, result: { items: liveVersions } });
      }
      if (
        (p.endsWith(`/workers/scripts/${ids.scriptName}/versions/ver-w5-oob`) ||
          p.endsWith("/workers/workers/w-w5/versions/ver-w5-oob")) &&
        method === "GET"
      ) {
        return Response.json({ success: true, result: oobVersionPayload });
      }
      if (p.endsWith(`/workers/scripts/${ids.scriptName}/versions`) && method === "POST") {
        uploadCounter += 1;
        const newId = `ver-w5-${uploadCounter}`;
        liveVersions = [{ id: newId, number: uploadCounter }, ...liveVersions];
        return Response.json({ success: true, result: { id: newId, number: uploadCounter } });
      }
      return Response.json(
        { success: false, errors: [{ code: 404, message: `Unexpected ${method} ${p}` }] },
        { status: 404 },
      );
    };

    const exports = this.ctx.exports as unknown as TestExports;
    const adminUser = exports.TestUser({ props: { userObjectId: adminUserObjectId } });
    const mainResolved = await adminUser.getGatekeeperClassFor(
      workerScriptUrl(ids.accountId, ids.scriptName),
    );
    const zeroResolved = await adminUser.getGatekeeperClassFor(
      workerScriptUrl(ids.accountId, ids.zeroVersionScriptName),
    );
    const gk = this.ctx.facets.get("prod-w5-worker", () => ({
      class: mainResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
    }));
    const zeroGk = this.ctx.facets.get("prod-w5-zero-worker", () => ({
      class: zeroResolved.class as DurableObjectClass<CloudflareWorkerScriptGatekeeper>,
    }));
    (mainResolved as unknown as Disposable)[Symbol.dispose]?.();
    (zeroResolved as unknown as Disposable)[Symbol.dispose]?.();

    const fullQ = createContentFilterApprovalQueue(true);
    const metaOnlyQ = createContentFilterApprovalQueue(false);
    const zeroQ = createContentFilterApprovalQueue(true);
    const fullSession = await openWorkerSession(gk, fullQ.queue);
    const metaOnlySession = await openWorkerSession(gk, metaOnlyQ.queue);
    const zeroSession = await openWorkerSession(zeroGk, zeroQ.queue);

    try {
      // #1399.1: Metadata-only observer cannot stage uploadVersion when an undeployed out-of-band latest version exists.
      let metaOnlyOobUploadError = "";
      try {
        await metaOnlySession.uploadVersion({
          mainModule: "index.js",
          modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('m'); } }" }],
        });
      } catch (err) {
        metaOnlyOobUploadError = err instanceof Error ? err.message : String(err);
      }

      // #1399.2 & #1399.6: Undeployed latest version (ver-w5-oob) cleared compatibility_flags and dropped LIVE_KV.
      // A code-only uploadVersion omitting compatibilityFlags and bindings (keepBindings: true) must escalate!
      await fullSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('c'); } }" }],
      });
      const inheritedSub = fullQ.submitted[fullQ.submitted.length - 1]!;
      const inheritedCardJson = JSON.stringify(inheritedSub.description);
      const inheritedFlagsClearEscalated = !inheritedSub.description.autoApprovable;
      const inheritedFlagsClearReason = inheritedCardJson;
      const inheritedBindingDropEscalated = !inheritedSub.description.autoApprovable;
      const inheritedBindingDropSummary = inheritedCardJson;
      await gk.rejectAction(inheritedSub.id);

      // #1399.5: HTTP 204 empty source response succeeds for authorized session and enforces content-read auth for metaOnly.
      const emptyContent = await fullSession.getScriptContent();
      let empty204MetaOnlyError = "";
      try {
        await metaOnlySession.getScriptContent();
      } catch (err) {
        empty204MetaOnlyError = err instanceof Error ? err.message : String(err);
      }

      // Align latestVersionId to the sole 100%-deployed version so metadata-only uploadVersion works without content-read auth.
      liveVersions = [{ id: "ver-w5-deployed", number: 1 }];
      await metaOnlySession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('ok'); } }" }],
      });
      const metaOnlySoleSub = metaOnlyQ.submitted[metaOnlyQ.submitted.length - 1]!;
      const metaOnlySoleDeployedUploadOk = Boolean(metaOnlySoleSub);
      await gk.rejectAction(metaOnlySoleSub.id);

      // #1399.4: Staged uploadVersion changing compatibilityDate and limits -> getVersion(provisionalVersionId)
      // reflects the staged upload's projected runtime settings without losing them!
      const runtimeUploadRes = await fullSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('r'); } }" }],
        compatibilityDate: "2026-06-15",
        settings: { limits: { cpu_ms: 42 } },
      });
      const runtimeUploadId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      const stagedVerDetail = await fullSession.getVersion(runtimeUploadRes.provisionalVersionId!);
      const stagedGetVersionCompatDate = stagedVerDetail.compatibilityDate;
      const limitsObj = stagedVerDetail.runtimeSettings?.limits as { cpu_ms?: number } | undefined;
      const stagedGetVersionLimitsCpuMs = limitsObj?.cpu_ms;
      await gk.rejectAction(runtimeUploadId);

      // #1399.8: deleteSecret removes a secret_key binding cleanly.
      await fullSession.deleteSecret("SIGNING_KEY");
      const deleteSecretKeyId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      await gk.applyAction(deleteSecretKeyId, new RpcStub(new TestGitCache()) as unknown as GitCache);
      const deleteSecretKeyAppliedOk = !liveSecrets.some((s) => s.name === "SIGNING_KEY");

      // #1399.3: Worker has plain_text binding SHARED_NAME. Agent stages uploadVersion (dropping SHARED_NAME)
      // + deployVersion(100%) + putSecret(SHARED_NAME). Invalid subset skipping deployVersion must NOT abort staging!
      const dropPlainUpload = await fullSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('d'); } }" }],
        keepBindings: false,
        bindings: [{ name: "LIVE_KV", type: "kv_namespace", namespace_id: "ns-live" }],
      });
      const dropPlainUploadId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      await fullSession.deployVersion({
        versions: [{ versionId: dropPlainUpload.provisionalVersionId!, percentage: 100 }],
        message: "remove plain_text SHARED_NAME",
      });
      const dropPlainDeployId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      await fullSession.putSecret({ name: "SHARED_NAME", text: "now-a-secret" });
      const putSharedSecretId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      const plainToSecretChainStagedOk = true;

      await gk.applyAction(dropPlainUploadId, new RpcStub(new TestGitCache()) as unknown as GitCache);
      await gk.applyAction(dropPlainDeployId, new RpcStub(new TestGitCache()) as unknown as GitCache);
      await gk.applyAction(putSharedSecretId, new RpcStub(new TestGitCache()) as unknown as GitCache);
      const plainToSecretChainAppliedOk = true;
      // #1399.9: Pending putSecret appears at index 0 of listDeployments() with a provisional version ID,
      // and a canary deployVersion using that ID chains onto putSecret and applies cleanly!
      await fullSession.putSecret({ name: "CANARY_SECRET", text: "canary-val" });
      const putCanarySecretId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      const deploymentsWithPendingSecret = await fullSession.listDeployments();
      const putSecretStagedDeploymentId = deploymentsWithPendingSecret[0]?.versions[0]?.versionId;
      const prevVersionId = liveDeployments[0]?.versions[0]?.version_id ?? "ver-w5-deployed";
      await fullSession.deployVersion({
        versions: [
          { versionId: putSecretStagedDeploymentId!, percentage: 80 },
          { versionId: prevVersionId, percentage: 20 },
        ],
        message: "canary with pending secret",
      });
      const canaryDeployId = fullQ.submitted[fullQ.submitted.length - 1]!.id;
      await gk.applyAction(putCanarySecretId, new RpcStub(new TestGitCache()) as unknown as GitCache);
      await gk.applyAction(canaryDeployId, new RpcStub(new TestGitCache()) as unknown as GitCache);
      const putSecretCanaryAppliedOk = true;
      const putSecretCanarySentVersionId = lastDeploySentVersionId;

      // #1399.7: Pre-upload setSubdomain({ enabled: true, previewsEnabled: false }) staged on a 0-version Worker
      // must fail the stale-diff fence after the first uploadVersion creates ver-zero-first-w5!
      await zeroSession.setSubdomain({ enabled: true, previewsEnabled: false });
      const preUploadSubdomainId = zeroQ.submitted[zeroQ.submitted.length - 1]!.id;
      await zeroSession.uploadVersion({
        mainModule: "index.js",
        modules: [{ filename: "index.js", content: "export default { fetch() { return new Response('z'); } }" }],
      });
      const zeroFirstUploadId = zeroQ.submitted[zeroQ.submitted.length - 1]!.id;
      await zeroGk.applyAction(zeroFirstUploadId, new RpcStub(new TestGitCache()) as unknown as GitCache);
      let preUploadSubdomainDriftedError = "";
      try {
        await zeroGk.applyAction(
          preUploadSubdomainId,
          new RpcStub(new TestGitCache()) as unknown as GitCache,
        );
      } catch (err) {
        preUploadSubdomainDriftedError = err instanceof Error ? err.message : String(err);
      }

      return {
        metaOnlyOobUploadError,
        metaOnlySoleDeployedUploadOk,
        inheritedFlagsClearEscalated,
        inheritedFlagsClearReason,
        inheritedBindingDropEscalated,
        inheritedBindingDropSummary,
        plainToSecretChainStagedOk,
        plainToSecretChainAppliedOk,
        stagedGetVersionCompatDate,
        stagedGetVersionLimitsCpuMs,
        empty204Format: emptyContent.format,
        empty204TotalBytes: emptyContent.totalBytes,
        empty204MetaOnlyError,
        preUploadSubdomainDriftedError,
        deleteSecretKeyAppliedOk,
        putSecretStagedDeploymentId,
        putSecretCanaryAppliedOk,
        putSecretCanarySentVersionId,
      };
    } finally {
      (fullSession as unknown as Disposable)[Symbol.dispose]?.();
      (metaOnlySession as unknown as Disposable)[Symbol.dispose]?.();
      (zeroSession as unknown as Disposable)[Symbol.dispose]?.();
      (fullQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      (metaOnlyQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      (zeroQ.queue as unknown as Disposable)[Symbol.dispose]?.();
      globalThis.fetch = origFetch;
    }
  }
}
