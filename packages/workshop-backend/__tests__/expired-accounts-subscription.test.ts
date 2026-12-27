import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { RpcStub } from "capnweb";
import type { ConnectedAccountsSubscriber } from "@gadgets/workshop-shared/api";
import type {
  AccountDescription,
  GatekeeperUser,
  GatekeeperVendor,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { UserDurableObject } from "../src/user.js";
import type { FakeGatekeeperAccount } from "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

type UserInternals = UserDurableObject & {
  env: Record<string, unknown>;
  vendors: Map<string, Fetcher<GatekeeperVendor>>;
  storage: {
    profile: { put(record: { id: string; displayName: string }): void };
    connectedAccounts: {
      put(record: unknown): void;
      delete(id: number): void;
    };
    nextAccountId: { get(): number; put(n: number): void };
  };
  ctx: DurableObjectState & {
    exports: {
      FakeGatekeeperAccount(options: { props: { name: string } }): Fetcher<FakeGatekeeperAccount>;
    };
  };
};

let userCounter = 0;
function freshUser() {
  const stub = env.TEST_USER.getByName(`expired-accounts-filter-${++userCounter}`);
  return {
    stub,
    inDo<T>(f: (user: UserInternals) => Promise<T>): Promise<T> {
      return runInDurableObject(stub, (instance: UserDurableObject) => {
        const user = instance as UserInternals;
        user.env = { ...user.env, BLUEPRINTS: { get: async () => null } };
        user.storage.profile.put({ id: "user-1", displayName: "Alice" });
        return f(user);
      });
    },
  };
}

function makeFakeVendor(displayName: string) {
  let describeCalls = 0;
  const vendor = {
    async describe(): Promise<VendorDescription> {
      describeCalls++;
      return { displayName, url: `https://${displayName.toLowerCase()}.example` };
    },
  };
  return {
    vendor: vendor as unknown as Fetcher<GatekeeperVendor>,
    describeCalls: () => describeCalls,
  };
}

function makeFakeSubscriber() {
  const added: Array<{ id: number; vendorId: string; credentialsValid: boolean; supportedResources: SupportedResource[] }> = [];
  const removed: number[] = [];
  let readyCount = 0;
  const subscriber = {
    dup() { return subscriber; },
    async add(
      id: number,
      _description: AccountDescription,
      _vendor: VendorDescription,
      supportedResources: SupportedResource[],
      credentialsValid: boolean,
      vendorId: string,
    ) {
      added.push({ id, vendorId, credentialsValid, supportedResources });
    },
    remove(id: number) {
      removed.push(id);
    },
    async ready() {
      readyCount++;
    },
    [Symbol.dispose]() {},
  };
  return {
    subscriber: subscriber as unknown as RpcStub<ConnectedAccountsSubscriber>,
    added,
    removed,
    readyCount: () => readyCount,
  };
}

describe("UserDurableObject.subscribeConnectedAccounts({ expiredOnly: true })", () => {
  it("skips healthy accounts with zero gatekeeper RPCs, emits expired accounts, and removes recovered accounts", async () => {
    const { inDo } = freshUser();

    await inDo(async (user) => {
      const googleVendor = makeFakeVendor("Google");
      const notionVendor = makeFakeVendor("Notion");
      user.vendors.set("google", googleVendor.vendor);
      user.vendors.set("notion", notionVendor.vendor);

      const google = user.ctx.exports.FakeGatekeeperAccount({ props: { name: "google" } });
      const notion = user.ctx.exports.FakeGatekeeperAccount({ props: { name: "notion" } });

      user.storage.nextAccountId.put(3);
      user.storage.connectedAccounts.put({
        id: 1,
        account: google as unknown as Fetcher<GatekeeperUser>,
        description: { displayName: "alice@work.com" },
        vendorId: "google",
        credentialsExpired: false,
      });
      user.storage.connectedAccounts.put({
        id: 2,
        account: notion as unknown as Fetcher<GatekeeperUser>,
        description: { uniqueName: "Notion HQ" },
        vendorId: "notion",
        credentialExpiresAt: new Date(Date.now() - 60_000),
      });

      const { subscriber, added, removed, readyCount } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber, { expiredOnly: true });

      // Only the expired Notion account is emitted; healthy Google is never pinged.
      expect(readyCount()).toBe(1);
      expect(added).toEqual([
        { id: 2, vendorId: "notion", credentialsValid: false, supportedResources: [] },
      ]);
      expect(googleVendor.describeCalls()).toBe(0);
      expect(notionVendor.describeCalls()).toBe(1);
      expect(await google.calls()).toEqual([]);

      // Marking Google expired emits it.
      await user.markCredentialsExpired(1);
      await vi.waitFor(() => expect(added).toHaveLength(2));
      expect(added).toEqual([
        { id: 2, vendorId: "notion", credentialsValid: false, supportedResources: [] },
        { id: 1, vendorId: "google", credentialsValid: false, supportedResources: [] },
      ]);
      expect(googleVendor.describeCalls()).toBe(1);

      // Restoring Google removes it from the expired-only subscription.
      await user.markCredentialsRestored(1);
      expect(removed).toEqual([1]);

      subscription[Symbol.dispose]();
    });
  });

  it("omits an account disconnected while the initial snapshot is waiting for vendor.describe()", async () => {
    const { inDo } = freshUser();
    await inDo(async (user) => {
      let resolveDescribe!: (desc: VendorDescription) => void;
      user.vendors.set("google", {
        describe: () => new Promise<VendorDescription>((resolve) => {
          resolveDescribe = resolve;
        }),
      } as unknown as Fetcher<GatekeeperVendor>);
      const google = user.ctx.exports.FakeGatekeeperAccount({ props: { name: "google-disconnected-initial" } });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1, account: google, vendorId: "google",
        description: { displayName: "alice@work.com" }, credentialsExpired: true,
      });

      const { subscriber, added, removed, readyCount } = makeFakeSubscriber();
      const pending = user.subscribeConnectedAccounts(subscriber, { expiredOnly: true });
      await vi.waitFor(() => expect(resolveDescribe).toBeTypeOf("function"));
      expect(readyCount()).toBe(0);
      await user.disconnectAccount(1);
      resolveDescribe({ displayName: "Google", url: "https://google.example" });
      const subscription = await pending;
      try {
        // ready() follows every initial notifyAdd(), so no late add can escape this assertion.
        expect(readyCount()).toBe(1);
        expect(added).toEqual([]);
        expect(removed).toEqual([]);
      } finally {
        subscription[Symbol.dispose]();
      }
    });
  });

  it("drops a stale expired add when the account recovers while vendor.describe() is still pending", async () => {
    const { inDo } = freshUser();

    await inDo(async (user) => {
      let resolveDescribe!: (desc: VendorDescription) => void;
      const slowVendor = {
        describe: () => new Promise<VendorDescription>((resolve) => {
          resolveDescribe = resolve;
        }),
      } as unknown as Fetcher<GatekeeperVendor>;
      user.vendors.set("google", slowVendor);

      const google = user.ctx.exports.FakeGatekeeperAccount({ props: { name: "google-mid-flight" } });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: google as unknown as Fetcher<GatekeeperUser>,
        description: { displayName: "alice@work.com" },
        vendorId: "google",
        credentialsExpired: false,
      });

      const { subscriber, added, removed } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber, { expiredOnly: true });
      expect(added).toEqual([]);

      // Expire Google — notifyAdd() starts awaiting slowVendor.describe().
      await user.markCredentialsExpired(1);
      await vi.waitFor(() => expect(resolveDescribe).toBeTypeOf("function"));

      // Restore Google before describe() resolves.
      await user.markCredentialsRestored(1);

      // Now let the earlier describe() resolve; wait for its getSupportedResources() continuation
      // to complete, then verify the stale expired add was dropped.
      resolveDescribe({ displayName: "Google", url: "https://google.example" });
      await vi.waitFor(async () => expect(await google.calls()).toContain("getSupportedResources"));

      expect(added).toEqual([]);
      expect(removed).toEqual([]);

      subscription[Symbol.dispose]();
    });
  });

  it("honors vendorIds without contacting excluded vendors or accounts", async () => {
    const { inDo } = freshUser();

    await inDo(async (user) => {
      const googleVendor = makeFakeVendor("Google");
      const slackVendor = makeFakeVendor("Slack");
      user.vendors.set("google", googleVendor.vendor);
      user.vendors.set("slack", slackVendor.vendor);

      const google = user.ctx.exports.FakeGatekeeperAccount({ props: { name: "google-filtered" } });
      const slack = user.ctx.exports.FakeGatekeeperAccount({ props: { name: "slack-filtered" } });
      user.storage.nextAccountId.put(3);
      user.storage.connectedAccounts.put({
        id: 1,
        account: google as unknown as Fetcher<GatekeeperUser>,
        description: { displayName: "alice@work.com" },
        vendorId: "google",
      });
      user.storage.connectedAccounts.put({
        id: 2,
        account: slack as unknown as Fetcher<GatekeeperUser>,
        description: { displayName: "alice-slack" },
        vendorId: "slack",
      });

      const { subscriber, added } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber, { vendorIds: ["google"] });
      try {
        expect(added.map(a => a.vendorId)).toEqual(["google"]);
        expect(googleVendor.describeCalls()).toBe(1);
        expect(slackVendor.describeCalls()).toBe(0);
        expect(await slack.calls()).toEqual([]);
      } finally {
        subscription[Symbol.dispose]();
      }
    });
  });
});
