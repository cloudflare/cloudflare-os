// Test worker for the workerd suite. Re-exports the production entrypoints so miniflare can bind the
// Durable Objects, and adds a hook Durable Object for the code that depends on `ctx.props`.
//
// `TestHooks` has to be a Durable Object rather than a WorkerEntrypoint: a `DurableObjectClass` from
// `ctx.exports.X({props})` is only reachable through `ctx.facets`, which is the same way the overseer
// instantiates a gatekeeper in production.

import { DurableObject, RpcStub, RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type { GatekeeperUserVerifier, GitCache, GitObjectType, GitOid }
  from "@gadgets/workshop-shared/gatekeeper";
import type {
  CloudflareObservabilityGatekeeper, CloudflareVerifier, CloudflareWorkerScriptGatekeeper,
  GatekeeperUserImpl,
} from "../src/cloudflare.js";

export { default } from "../src/cloudflare.js";
// The workerd test pool discovers named entrypoints from the test worker's explicit exports.
export { CloudflareVerifier, CloudflareWorkerScriptGatekeeper, GatekeeperUserImpl } from "../src/cloudflare.js";
export * from "../src/cloudflare.js";

type GatekeeperProps = {
  userObjectId: string;
  accountId: string;
  workerName?: string;
};

type WorkerScriptProps = {
  userObjectId: string;
  accountId: string;
  scriptName: string;
  workerId: string;
};

export type TestExports = {
  CloudflareObservabilityGatekeeper(options: { props: GatekeeperProps }):
    DurableObjectClass<CloudflareObservabilityGatekeeper>;
  TestConnectCallback(options: { props: { label: string } }): Fetcher<TestConnectCallback>;
  CloudflareWorkerScriptGatekeeper(options: { props: WorkerScriptProps }):
    DurableObjectClass<CloudflareWorkerScriptGatekeeper>;
  CloudflareVerifier(options: { props: { userObjectId: string } }): Fetcher<CloudflareVerifier>;
  GatekeeperUserImpl(options: { props: { userObjectId: string } }): Fetcher<GatekeeperUserImpl>;
};

/**
 * Stands in for the git cache the overseer passes to `applyAction()`. This read-only gatekeeper
 * never touches it, so every method just throws.
 */
class TestGitCache extends RpcTarget implements GitCache {
  async get(_id: GitOid): Promise<{type: GitObjectType, content: Uint8Array} | null> {
    throw new Error("not implemented");
  }
  async has(_id: GitOid): Promise<boolean> { throw new Error("not implemented"); }
  async stat(_id: GitOid): Promise<{type: GitObjectType, size: number} | null> {
    throw new Error("not implemented");
  }
  async put(_type: GitObjectType, _content: Uint8Array): Promise<GitOid> {
    throw new Error("not implemented");
  }
  async advertiseCommit(_commitId: GitOid): Promise<void> { throw new Error("not implemented"); }
  async buildPack(): Promise<ReadableStream<Uint8Array>> { throw new Error("not implemented"); }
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

/** Stands in for the Workshop's connect callback, which an account stores to report expiry. */
export class TestConnectCallback extends WorkerEntrypoint<Env, { label: string }> {
  async credentialsExpired(): Promise<void> {
    expiryNotices.push(this.ctx.props.label);
  }
}

export class TestHooks extends DurableObject<Env> {
  #gatekeeper(facetName: string, props: GatekeeperProps) {
    const exports = this.ctx.exports as unknown as TestExports;
    return this.ctx.facets.get<CloudflareObservabilityGatekeeper>(facetName, () => ({
      class: exports.CloudflareObservabilityGatekeeper({ props }),
    }));
  }

  /**
   * Run `addObserver` against a verifier with a known answer. Returns the thrown message, or null
   * when the collaborator was admitted, so the test can assert on both outcomes.
   */
  async addObserver(
    facetName: string, props: GatekeeperProps, outcome: boolean | string,
  ): Promise<string | null> {
    // A local RpcTarget stands in for the remote verifier the overseer would pass; only
    // `hasObservabilityAccess` is ever called on it.
    const verifier = new RpcStub(new TestVerifier(outcome)) as unknown as
      Fetcher<GatekeeperUserVerifier>;
    try {
      await this.#gatekeeper(facetName, props).addObserver("observer-1", verifier);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }

  async checkConnectedObserver(
    facetName: string, props: GatekeeperProps, userObjectId: string, subresources: string[],
  ): Promise<{ allowedObserverIds: string[]; admitted: boolean }> {
    const exports = this.ctx.exports as unknown as TestExports;
    const verifier = exports.CloudflareVerifier({ props: { userObjectId } });
    const binding = this.#gatekeeper(facetName, props);
    const { allowedObserverIds } =
      await binding.verifyObserverAccess([{ id: "observer", verifier }], subresources);
    try {
      await binding.addObserver("observer", verifier);
      return { allowedObserverIds, admitted: true };
    } catch (error) {
      if (!(error instanceof Error) ||
          !error.message.includes("does not have access to the bound Workers telemetry")) throw error;
      return { allowedObserverIds, admitted: false };
    }
  }

  async ensureResources(userObjectId: string, patterns: string[]): Promise<{ url?: string }> {
    const exports = this.ctx.exports as unknown as TestExports;
    const user = exports.GatekeeperUserImpl({ props: { userObjectId } });
    return user.ensureResources(patterns);
  }

  /**
   * Run `verifyObserverAccess` for observers, keyed by ID, whose verifiers have known answers.
   * Returns the allowed observer IDs or the thrown message, and what each verifier was asked.
   */
  async verifyObserverAccess(
    facetName: string, props: GatekeeperProps,
    outcomes: Record<string, boolean | string>, subresources: string[],
  ): Promise<{ result: string[] | string; asked: Record<string, string[]> }> {
    const verifiers = Object.entries(outcomes).map(([id, outcome]) => ({ id, target: new TestVerifier(outcome) }));
    const observers = verifiers.map(({ id, target }) => ({
      id, verifier: new RpcStub(target) as unknown as Fetcher<GatekeeperUserVerifier>,
    }));
    let result: string[] | string;
    try {
      ({ allowedObserverIds: result } =
        await this.#gatekeeper(facetName, props).verifyObserverAccess(observers, subresources));
    } catch (error) {
      result = error instanceof Error ? error.message : String(error);
    }
    return { result, asked: Object.fromEntries(verifiers.map(({ id, target }) => [id, target.asked])) };
  }

  /** The resource description for a binding, which encodes the account/Worker split. */
  async describeResource(
    facetName: string, props: GatekeeperProps,
  ): Promise<{ url: string; title: string; suggestedBindingName: string }> {
    const { url, title, suggestedBindingName } =
      await this.#gatekeeper(facetName, props).describe();
    return { url, title, suggestedBindingName };
  }

  /** Confirms the read-only resource refuses every mutating gatekeeper operation. */
  async applyActionMessage(facetName: string, props: GatekeeperProps): Promise<string> {
    try {
      // The overseer always passes an action-scoped git cache with the apply call, and the
      // validator (sharpened by the `Gatekeeper` interface) requires it, so the test passes a
      // stand-in the same way.
      await this.#gatekeeper(facetName, props).applyAction(1, new RpcStub(new TestGitCache()));
      return "did not throw";
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
}
