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
  GatekeeperUserVerifier,
  GitCache,
  GitObjectType,
  GitOid,
  ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { CloudflareObservabilitySession } from "../src/types.js";
import type { ConnectHandoff, GatekeeperUser } from "@gadgets/workshop-shared/gatekeeper";
import {
  CloudflareObservabilityGatekeeper,
  CloudflareVerifier,
  GatekeeperUserImpl,
  GatekeeperVendor,
} from "../src/cloudflare.js";
export { default } from "../src/cloudflare.js";
export * from "../src/cloudflare.js";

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

/** Minimal approval queue stub for testing observability session reads on existing bindings. */
class TestApprovalQueue extends RpcTarget {
  async authorizeObservation(_description: ObservationDescription): Promise<void> {}
  async submitAction(_action: number, _description: ActionDescription): Promise<void> {}
  async bindHook(): Promise<void> {}
}

type ObservabilitySessionHandle = CloudflareObservabilitySession & Disposable;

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
}
