/**
 * Test worker for the workerd suite. Re-exports the production entrypoints so miniflare binds
 * the Durable Objects, and exports `TestHooks` (subclassing `GatekeeperTestHost`) to drive the
 * gatekeeper as a facet, including observer verification and the branch conformance harness.
 */

import { WorkerEntrypoint } from "cloudflare:workers";
import type {
  ConnectHandoff,
  GatekeeperConnectCallback,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  GatekeeperTestHost,
  branchHarnessCases,
  outcome,
  type Outcome,
} from "@gadgets/gatekeeper-kit/testing";

export { default } from "../src/alphasense.js";
export {
  AlphaSenseGatekeeperImpl,
  AlphaSenseSessionImpl,
  GatekeeperVendor,
  UserAccount,
  formatUserSubresourceId,
  parseUserSubresourceId,
} from "../src/alphasense.js";
import {
  AlphaSenseGatekeeperImpl,
  AlphaSenseVerifier as ProdAlphaSenseVerifier,
  GatekeeperUserImpl as ProdGatekeeperUserImpl,
} from "../src/alphasense.js";
import type { AlphaSenseAccount, RequestSummary } from "../src/types";

/**
 * Undecorated subclasses register cleanly in `ctx.exports` under `capnweb-validate/vite`, while
 * inheriting the production behavior and RPC validation intact.
 */
export class GatekeeperUserImpl extends ProdGatekeeperUserImpl {}
export class AlphaSenseVerifier extends ProdAlphaSenseVerifier {}
export class TestGatekeeper extends AlphaSenseGatekeeperImpl {}
export class TestVerifier extends ProdAlphaSenseVerifier {}

export type GatekeeperProps = { userObjectId: string };
type UserProps = { userObjectId: string };

const expiredNotices = new Map<string, number>();

export class TestCallback extends WorkerEntrypoint<Cloudflare.Env, UserProps> {
  async credentialsExpired(): Promise<void> {
    const id = this.ctx.props.userObjectId;
    expiredNotices.set(id, (expiredNotices.get(id) ?? 0) + 1);
  }

  async reconnectComplete(stageId: string): Promise<ConnectHandoff> {
    return { targetOrigin: "http://localhost:8787", ticket: stageId };
  }

  async complete(): Promise<ConnectHandoff> {
    return { targetOrigin: "http://localhost:8787", ticket: "connected" };
  }
}

type TestExports = {
  TestGatekeeper(options: { props: GatekeeperProps }): DurableObjectClass<AlphaSenseGatekeeperImpl>;
  TestVerifier(options: { props: UserProps }): Fetcher;
  TestCallback(options: { props: UserProps }): Fetcher<GatekeeperConnectCallback>;
  UserAccount: DurableObjectNamespace;
};

type AccountSeed = {
  clientId: string;
  clientSecret: string;
  apiKey?: string;
  refreshToken?: string;
  username?: string;
  password?: string;
};

export class TestHooks extends GatekeeperTestHost<GatekeeperProps, Cloudflare.Env> {
  get #exports(): TestExports {
    return this.ctx.exports as unknown as TestExports;
  }

  protected override gatekeeperClass(props: GatekeeperProps) {
    return this.#exports.TestGatekeeper({ props });
  }

  async seedAccount(seed: AccountSeed): Promise<string> {
    const id = this.#exports.UserAccount.newUniqueId();
    const userObjectId = id.toString();
    const callback = this.#exports.TestCallback({ props: { userObjectId } });
    const account = this.#exports.UserAccount.get(id) as unknown as {
      setCallback(cb: Fetcher<GatekeeperConnectCallback>, nonce: string): Promise<void>;
      beginConnectForm(nonce: string): Promise<string | null>;
      submitCredentials(nonce: string, input: AccountSeed): Promise<{ kind: string; error?: string }>;
    };
    const nonce = "a".repeat(32);
    await account.setCallback(callback, nonce);
    const formNonce = await account.beginConnectForm(nonce);
    if (!formNonce) throw new Error("Failed to start connect form during seedAccount.");
    const res = await account.submitCredentials(formNonce, seed);
    if (res.kind !== "handoff") {
      throw new Error(`seedAccount submitCredentials failed: ${JSON.stringify(res)}`);
    }
    return userObjectId;
  }

  async createPendingAccount(initiationNonce: string): Promise<string> {
    const id = this.#exports.UserAccount.newUniqueId();
    const userObjectId = id.toString();
    const callback = this.#exports.TestCallback({ props: { userObjectId } });
    const account = this.#exports.UserAccount.get(id) as unknown as {
      setCallback(cb: Fetcher<GatekeeperConnectCallback>, nonce: string): Promise<void>;
    };
    await account.setCallback(callback, initiationNonce);
    return userObjectId;
  }

  async prepareReconnect(userObjectId: string, initiationNonce: string): Promise<void> {
    const account = this.#exports.UserAccount.get(
      this.#exports.UserAccount.idFromString(userObjectId),
    ) as unknown as { prepareReconnect(nonce: string): Promise<void> };
    await account.prepareReconnect(initiationNonce);
  }

  async commitReconnect(userObjectId: string, stageId: string): Promise<Outcome<void>> {
    const account = this.#exports.UserAccount.get(
      this.#exports.UserAccount.idFromString(userObjectId),
    ) as unknown as { commitReconnect(stageId: string): Promise<void> };
    return outcome(() => account.commitReconnect(stageId));
  }

  async getAccountIdentity(userObjectId: string): Promise<{ userId: string; userEmail?: string; displayName: string } | null> {
    const account = this.#exports.UserAccount.get(
      this.#exports.UserAccount.idFromString(userObjectId),
    ) as unknown as { getIdentity(): Promise<{ userId: string; userEmail?: string; displayName: string } | null> };
    return account.getIdentity();
  }

  async revokeAccount(userObjectId: string): Promise<void> {
    const account = this.#exports.UserAccount.get(
      this.#exports.UserAccount.idFromString(userObjectId),
    ) as unknown as { revoke(): Promise<void> };
    await account.revoke();
  }

  expiredNotices(userObjectId: string): number {
    return expiredNotices.get(userObjectId) ?? 0;
  }

  async getAutoApprovableActions(facetName: string, props: GatekeeperProps): Promise<Outcome<unknown>> {
    return outcome(async () => {
      const gk = await this.gatekeeper(facetName, props);
      return gk.getAutoApprovableActions!();
    });
  }

  async getHistoricalSubresources(facetName: string, props: GatekeeperProps): Promise<Outcome<string[]>> {
    return outcome(async () => {
      const gk = await this.gatekeeper(facetName, props) as unknown as {
        getHistoricalSubresources(): Promise<string[]>;
      };
      return gk.getHistoricalSubresources();
    });
  }

  async addObserver(
    facetName: string,
    props: GatekeeperProps,
    observerId: string,
    observerUserObjectId: string,
  ): Promise<Outcome<void>> {
    const verifier = this.#exports.TestVerifier({ props: { userObjectId: observerUserObjectId } });
    return outcome(async () => {
      const gk = await this.gatekeeper(facetName, props) as unknown as {
        addObserver(id: string, verifier: Fetcher): Promise<void>;
      };
      await gk.addObserver(observerId, verifier);
    });
  }

  async removeObserver(facetName: string, props: GatekeeperProps, observerId: string): Promise<Outcome<void>> {
    return outcome(async () => {
      const gk = await this.gatekeeper(facetName, props) as unknown as {
        removeObserver(id: string): Promise<void>;
      };
      await gk.removeObserver(observerId);
    });
  }

  async verifyObserverAccess(
    facetName: string,
    props: GatekeeperProps,
    observers: Array<{ id: string; userObjectId: string }>,
    subresources: string[],
  ): Promise<Outcome<{ allowedObserverIds: string[] }>> {
    return outcome(async () => {
      const gk = await this.gatekeeper(facetName, props) as unknown as {
        verifyObserverAccess(
          observers: Array<{ id: string; verifier: Fetcher }>,
          subresources: string[],
        ): Promise<{ allowedObserverIds: string[] }>;
      };
      return gk.verifyObserverAccess(
        observers.map(({ id, userObjectId }) => ({
          id,
          verifier: this.#exports.TestVerifier({ props: { userObjectId } }),
        })),
        subresources,
      );
    });
  }

  /** Runs the kit's `branchHarnessCases` against fresh `TestGatekeeper` facets for `props`. */
  async runBranchConformance(props: GatekeeperProps): Promise<Array<{ name: string; error?: string }>> {
    const results: Array<{ name: string; error?: string }> = [];
    const names = branchHarnessCases<AlphaSenseAccount>({
      startSession: async () => { throw new Error("unreachable"); },
      applyActions: async () => { throw new Error("unreachable"); },
      submit: async () => {},
      reads: async () => false,
    }).map(c => c.name);

    for (let i = 0; i < names.length; i++) {
      const facetName = `branch-harness-${crypto.randomUUID()}`;
      const gk = await this.gatekeeper(facetName, props) as unknown as {
        startSession(queue: unknown, branch: unknown): Promise<AlphaSenseAccount>;
        applyActions(branch: unknown, actions: number[], cache: unknown): Promise<unknown>;
      };
      const cases = branchHarnessCases<AlphaSenseAccount>({
        startSession: (queue, branch) => gk.startSession(queue, branch),
        applyActions: (branch, actions, cache) => gk.applyActions(branch, actions, cache) as never,
        submit: (session, marker) => session.requestGenSearch({ prompt: `marker:${marker}`, mode: "fast" }),
        reads: async (session, marker) => {
          const list = (await session.listRequests()) as RequestSummary[];
          return list.some(item => item.summary.includes(`marker:${marker}`));
        },
      });
      const current = cases[i]!;
      try {
        await current.run();
        results.push({ name: current.name });
      } catch (err) {
        results.push({ name: current.name, error: err instanceof Error ? err.message : String(err) });
      }
    }
    return results;
  }
}
