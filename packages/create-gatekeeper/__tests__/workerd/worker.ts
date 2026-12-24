// Test worker for the workerd suite: the generated gatekeeper's own entrypoints, so miniflare can
// bind its Durable Objects, and `TestHooks`, which does what only code inside the Worker can: mint
// the Workshop's connect callback and reach the account's entrypoint.

import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import type { Gatekeeper, GatekeeperUser } from "@gadgets/workshop-shared/gatekeeper";
import {
  GatekeeperTestHost, outcome, runBranchHarness, type Outcome,
} from "@gadgets/gatekeeper-kit/testing";
import { GatekeeperUserImpl } from "#gatekeeper/acme";
import type { AcmeGatekeeperImplProps } from "#gatekeeper/acme-resources";

export { default } from "#gatekeeper/acme";
export * from "#gatekeeper/acme";

type UserProps = { userObjectId: string };
type BranchGatekeeper = Gatekeeper<unknown> &
  Required<Pick<Gatekeeper<unknown>, "applyActions" | "stageActions">>;

/**
 * The account entrypoint, reachable for tests. Under the capnweb-validate vite plugin a decorated
 * `WorkerEntrypoint` export is not registered in `ctx.exports`; an undecorated subclass is, and
 * inherits the production behaviour exactly.
 */
export class TestUser extends GatekeeperUserImpl {}

/** A stand-in for the Workshop's connect callback. */
export class TestCallback extends WorkerEntrypoint<unknown, UserProps> {
  async credentialsExpired(): Promise<void> {}

  /** Describes the account before issuing a ticket, as the Workshop does. */
  async complete(account: Fetcher<GatekeeperUser>) {
    await account.describe();
    return { targetOrigin: "https://gadgets.test", ticket: "connected" };
  }

  /** A reconnect's handoff carries its stage id as the ticket, so a test can commit that stage. */
  async reconnectComplete(stageId: string) {
    return { targetOrigin: "https://gadgets.test", ticket: stageId };
  }
}

/** The generated suite's own host, so that the kit's is run with a staged action too. */
export class TestHost extends GatekeeperTestHost<AcmeGatekeeperImplProps> {
  protected gatekeeperClass(props: AcmeGatekeeperImplProps) {
    return (this.ctx.exports as any).AcmeGatekeeperImpl({ props });
  }

  /** Runs the kit's branch conformance harness against the generated gatekeeper facet. */
  async runBranches(facetName: string, props: AcmeGatekeeperImplProps): Promise<Outcome<void>> {
    return await outcome(async () => {
      const gk = await this.gatekeeper(facetName, props) as Fetcher<BranchGatekeeper>;
      await runBranchHarness<{ rename(title: string): Promise<void>; get(): Promise<{ title: string }> }>({
        startSession: (queue, branch) => gk.startSession(queue as never, branch) as never,
        applyActions: (branch, actions, cache) => gk.applyActions(branch, actions, cache),
        stageActions: (branch, actions) => gk.stageActions(branch, actions),
        submit: (session, marker) => session.rename(marker),
        reads: async (session, marker) => (await session.get()).title === marker,
      });
    });
  }
}

export class TestHooks extends DurableObject {
  /** Gives the account a Workshop callback and an initiation nonce, as `connectAccount` does. */
  async installCallback(userObjectId: string, initiationNonce: string): Promise<void> {
    const exports = this.ctx.exports as any;
    const callback = exports.TestCallback({ props: { userObjectId } });
    await exports.UserAccount.get(exports.UserAccount.idFromString(userObjectId)).setCallback(callback, initiationNonce);
  }

  /** Calls `method` on the account entrypoint for `userObjectId`. */
  async user(userObjectId: string, method: string, ...args: unknown[]): Promise<Outcome<unknown>> {
    return await outcome(() => (this.ctx.exports as any).TestUser({ props: { userObjectId } })[method](...args));
  }
}
