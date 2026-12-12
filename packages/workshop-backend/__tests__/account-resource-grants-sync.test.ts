import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import type { RpcStub } from "capnweb";
import type { ConnectedAccountsSubscriber } from "@gadgets/workshop-shared/api";
import type {
  AccountDescription,
  AccountResourceGrants,
  GatekeeperUser,
  GatekeeperVendor,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { FakeGatekeeperAccount, FakeGatekeeperAccountProps, UnupgradedFakeGatekeeperAccount } from "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}
type FakeAccountProps = FakeGatekeeperAccountProps;

type UserInternals = UserDurableObject & {
  env: Record<string, unknown>;
  vendors: Map<string, Fetcher<GatekeeperVendor>>;
  storage: {
    profile: { put(record: { id: string; displayName: string }): void };
    connectedAccounts: {
      get(id: number): { id: number; description: AccountDescription; credentialsExpired?: boolean } | undefined;
      put(record: unknown): void;
      delete(id: number): void;
    };
    nextAccountId: { get(): number; put(n: number): void };
  };
  ctx: DurableObjectState & {
    exports: {
      FakeGatekeeperAccount(options: { props: FakeAccountProps }): Fetcher<FakeGatekeeperAccount>;
      UnupgradedFakeGatekeeperAccount(options: { props: FakeAccountProps }): Fetcher<UnupgradedFakeGatekeeperAccount>;
    };
  };
};

const GRANTABLE_RESOURCES: SupportedResource[] = [
  {
    id: "worker-observability",
    urlPattern: "https://dash.cloudflare.com/*/workers/services/view/*",
    title: "Worker Observability",
    description: "Inspect worker logs",
    grantable: true,
  },
];

const NON_GRANTABLE_RESOURCES: SupportedResource[] = [
  {
    id: "repo",
    urlPattern: "https://github.com/*/*",
    title: "GitHub Repository",
    description: "Read repository",
  },
];

let userCounter = 0;

function freshUser() {
  const id = `account-grants-sync-${++userCounter}-${crypto.randomUUID().slice(0, 8)}`;
  const stub = env.TEST_USER.getByName(id);
  const inDo = <T>(f: (user: UserInternals) => Promise<T>): Promise<T> =>
    runInDurableObject(stub, async (instance: UserDurableObject) => {
      const user = instance as UserInternals;
      user.env = { ...user.env, BLUEPRINTS: { get: async () => null } };
      user.storage.profile.put({ id: "user-1", displayName: "Alice" });
      return f(user);
    });
  return { id, stub, inDo };
}

function makeFakeVendor(displayName: string, resources: SupportedResource[] = []): Fetcher<GatekeeperVendor> {
  const vendor = {
    async describe(): Promise<VendorDescription> {
      return { displayName, url: `https://${displayName.toLowerCase()}.example` };
    },
    async getSupportedResources(): Promise<SupportedResource[]> {
      return resources;
    },
  };
  return vendor as unknown as Fetcher<GatekeeperVendor>;
}

function makeFakeSubscriber() {
  const added: Array<{
    id: number;
    description: AccountDescription;
    vendorId: string;
    credentialsValid: boolean;
  }> = [];
  const removed: number[] = [];
  let readyCount = 0;

  const subscriber = {
    dup() {
      return subscriber;
    },
    async add(
      id: number,
      description: AccountDescription,
      _vendor: VendorDescription,
      _supportedResources: SupportedResource[],
      credentialsValid: boolean,
      vendorId: string,
    ) {
      added.push({ id, description, vendorId, credentialsValid });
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

describe("UserDurableObject resource grant sync", () => {
  it("syncs narrowed grants inline via getResourceGrants, preserves identity, and never calls describe", async () => {
    const { id, inDo } = freshUser();
    const accountName = `${id}-cf`;
    const cachedDescription: AccountDescription = {
      displayName: "Alice",
      uniqueName: "alice@example.com",
      avatar: { url: "https://example.com/avatar.png" },
      providesUi: { title: "Cloudflare UI" },
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const narrowedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: narrowedGrants,
          // Even if describe() would wipe identity or fail, it must never be called.
          failDescribe: true,
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: cachedDescription,
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      const { subscriber, added, readyCount } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber);

      expect(readyCount()).toBe(1);
      expect(added).toEqual([
        {
          id: 1,
          vendorId: "cloudflare",
          credentialsValid: true,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "https://example.com/avatar.png" },
            providesUi: { title: "Cloudflare UI" },
            grantedResourceUrlPatterns: [],
            grantedResourceTypeIds: [],
          },
        },
      ]);
      expect(user.storage.connectedAccounts.get(1)?.description).toEqual(added[0].description);
      expect(await account.calls()).toEqual(["getSupportedResources", "getResourceGrants"]);

      subscription[Symbol.dispose]();
    });
  });

  it("clears grant fields when getResourceGrants returns an empty legacy full grant", async () => {
    const { id, inDo } = freshUser();
    const accountName = `${id}-slack-legacy`;

    await inDo(async (user) => {
      user.vendors.set("slack", makeFakeVendor("Slack", GRANTABLE_RESOURCES));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: {},
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@workspace",
          avatar: { url: "" },
          grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
          grantedResourceTypeIds: ["worker-observability"],
        },
        vendorId: "slack",
        credentialsExpired: false,
      });

      const { subscriber, added } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber);

      expect(added[0].description).toEqual({
        displayName: "Alice",
        uniqueName: "alice@workspace",
        avatar: { url: "" },
      });
      expect(user.storage.connectedAccounts.get(1)?.description).toEqual({
        displayName: "Alice",
        uniqueName: "alice@workspace",
        avatar: { url: "" },
      });
      subscription[Symbol.dispose]();
    });
  });

  it("skips storage writes when live grants already match cached grants", async () => {
    const { id, inDo } = freshUser();
    const accountName = `${id}-unchanged`;
    const grants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: grants,
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          ...grants,
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      const putSpy = vi.spyOn(user.storage.connectedAccounts, "put");
      const { subscriber, added } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber);

      expect(added).toHaveLength(1);
      expect(putSpy).not.toHaveBeenCalled();

      subscription[Symbol.dispose]();
    });
  });

  it("skips getResourceGrants for non-grantable gatekeepers, expired accounts, and expiredOnly subscriptions", async () => {
    const { id, inDo } = freshUser();

    await inDo(async (user) => {
      user.vendors.set("github", makeFakeVendor("GitHub", NON_GRANTABLE_RESOURCES));
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));

      const nonGrantable = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-github`,
          supportedResources: NON_GRANTABLE_RESOURCES,
          failResourceGrants: true,
        },
      });
      const expiredGrantable = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-cf-expired`,
          supportedResources: GRANTABLE_RESOURCES,
          failResourceGrants: true,
        },
      });
      const healthyGrantable = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-cf-healthy`,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: { grantedResourceUrlPatterns: [], grantedResourceTypeIds: [] },
        },
      });

      user.storage.nextAccountId.put(4);
      user.storage.connectedAccounts.put({
        id: 1,
        account: nonGrantable as unknown as Fetcher<GatekeeperUser>,
        description: { displayName: "GitHub", avatar: { url: "" } },
        vendorId: "github",
        credentialsExpired: false,
      });
      user.storage.connectedAccounts.put({
        id: 2,
        account: expiredGrantable as unknown as Fetcher<GatekeeperUser>,
        description: { displayName: "CF Expired", avatar: { url: "" } },
        vendorId: "cloudflare",
        credentialsExpired: true,
      });
      user.storage.connectedAccounts.put({
        id: 3,
        account: healthyGrantable as unknown as Fetcher<GatekeeperUser>,
        description: { displayName: "CF Healthy", avatar: { url: "" } },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      // expiredOnly subscription must not call getResourceGrants on any account.
      const expiredSub = makeFakeSubscriber();
      const sub1 = await user.subscribeConnectedAccounts(expiredSub.subscriber, { expiredOnly: true });
      expect(expiredSub.added.map((a) => a.id)).toEqual([2]);
      expect(await nonGrantable.calls()).toEqual([]);
      expect(await expiredGrantable.calls()).toEqual(["getSupportedResources"]);
      expect(await healthyGrantable.calls()).toEqual([]);
      sub1[Symbol.dispose]();

      // Full subscription skips getResourceGrants for non-grantable and expired accounts.
      const fullSub = makeFakeSubscriber();
      const sub2 = await user.subscribeConnectedAccounts(fullSub.subscriber);
      expect(fullSub.added).toHaveLength(3);
      expect(await nonGrantable.calls()).toEqual(["getSupportedResources"]);
      expect(await expiredGrantable.calls()).toEqual([
        "getSupportedResources",
        "getSupportedResources",
      ]);
      expect(await healthyGrantable.calls()).toEqual([
        "getSupportedResources",
        "getResourceGrants",
      ]);
      sub2[Symbol.dispose]();
    });
  });

  it("falls back cleanly to cached description when getResourceGrants fails (rolling deploy)", async () => {
    using warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { id, inDo } = freshUser();
    const accountName = `${id}-rolling`;
    const cached: AccountDescription = {
      displayName: "Alice",
      uniqueName: "alice@example.com",
      avatar: { url: "" },
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          failResourceGrants: true,
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: cached,
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      const { subscriber, added, readyCount } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber);

      expect(readyCount()).toBe(1);
      expect(added).toHaveLength(1);
      expect(added[0].description).toEqual(cached);
      expect(user.storage.connectedAccounts.get(1)?.description).toEqual(cached);
      expect(warnings.mock.calls).toContainEqual([
        expect.objectContaining({
          event: "connected.account.resource.grants.failed",
          vendorId: "cloudflare",
          accountId: 1,
        }),
      ]);

      subscription[Symbol.dispose]();
    });
  });

  it.each(["disconnect", "expire", "newer write"] as const)(
    "preserves a concurrent %s while getResourceGrants is in flight",
    async (change) => {
      const { id, inDo } = freshUser();
      const accountName = `${id}-race-${change}`;
      const cached: AccountDescription = {
        displayName: "Cached",
        uniqueName: "alice",
        avatar: { url: "" },
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      };
      const inFlightGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: [],
        grantedResourceTypeIds: [],
      };
      const newerWrite: AccountDescription = {
        displayName: "From Authoritative Write",
        uniqueName: "alice",
        avatar: { url: "" },
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      };
      await inDo(async (user) => {
        user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));
        const account = user.ctx.exports.FakeGatekeeperAccount({
          props: {
            name: accountName,
            supportedResources: GRANTABLE_RESOURCES,
            resourceGrants: inFlightGrants,
          },
        });
        await account.pauseDescriptions(true);
        user.storage.nextAccountId.put(2);
        user.storage.connectedAccounts.put({
          id: 1,
          account: account as unknown as Fetcher<GatekeeperUser>,
          description: cached,
          vendorId: "cloudflare",
          credentialsExpired: false,
        });

        const { subscriber } = makeFakeSubscriber();
        const subPromise = user.subscribeConnectedAccounts(subscriber);

        await vi.waitFor(async () => {
          expect((await account.calls()).filter((c) => c === "getResourceGrants")).toHaveLength(1);
        });

        if (change === "disconnect") {
          await user.disconnectAccount(1);
        } else if (change === "expire") {
          await user.markCredentialsExpired(1);
        } else {
          const updatedAccount = user.ctx.exports.FakeGatekeeperAccount({
            props: {
              name: `${accountName}-updated`,
              supportedResources: GRANTABLE_RESOURCES,
              resourceGrants: {
                grantedResourceUrlPatterns: newerWrite.grantedResourceUrlPatterns,
                grantedResourceTypeIds: newerWrite.grantedResourceTypeIds,
              },
            },
          });
          await user.putConnectedAccount({
            id: 1,
            account: updatedAccount as unknown as Fetcher<GatekeeperUser>,
            description: newerWrite,
            vendorId: "cloudflare",
            credentialsExpired: false,
          });
        }

        await account.pauseDescriptions(false);
        const subscription = await subPromise;

        const stored = user.storage.connectedAccounts.get(1);
        if (change === "disconnect") {
          expect(stored).toBeUndefined();
        } else if (change === "expire") {
          expect(stored?.credentialsExpired).toBe(true);
          expect(stored?.description).toEqual(cached);
        } else {
          expect(stored?.description).toEqual(newerWrite);
        }

        subscription[Symbol.dispose]();
      });
    },
  );

  it("does not write or emit stale grants from an in-flight live update after subscription disposal and account replacement", async () => {
    const { id, inDo } = freshUser();
    const baseDescription: AccountDescription = {
      displayName: "Alice",
      uniqueName: "alice@example.com",
      avatar: { url: "" },
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));
      const initialAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-disposed-initial`,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: { grantedResourceUrlPatterns: [], grantedResourceTypeIds: [] },
        },
      });
      const liveTelemetryAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-disposed-inflight-telemetry`,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: {
            grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
            grantedResourceTypeIds: ["worker-observability"],
          },
        },
      });
      const replacementBillingAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-disposed-replacement-billing`,
          supportedResources: GRANTABLE_RESOURCES,
          description: baseDescription,
          resourceGrants: { grantedResourceUrlPatterns: [], grantedResourceTypeIds: [] },
        },
      });

      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: initialAccount as unknown as Fetcher<GatekeeperUser>,
        description: baseDescription,
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      const { subscriber, added } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber);
      expect(added).toHaveLength(1);

      // Start a live update whose `getResourceGrants()` pauses in flight.
      await liveTelemetryAccount.pauseDescriptions(true);
      user.storage.connectedAccounts.put({
        id: 1,
        account: liveTelemetryAccount as unknown as Fetcher<GatekeeperUser>,
        description: baseDescription,
        vendorId: "cloudflare",
        credentialsExpired: false,
      });
      await vi.waitFor(async () => {
        expect((await liveTelemetryAccount.calls()).filter(c => c === "getResourceGrants")).toHaveLength(1);
      });

      // Picker closes (disposing the subscription), then user signs in again with a billing-only grant
      // that reuses slot 1 without bumping the disposed subscription's `localRevision`.
      subscription[Symbol.dispose]();
      expect(
        await user.linkConnectedAccountFromLogin(
          replacementBillingAccount as unknown as Fetcher<GatekeeperUser>,
          "cloudflare",
        ),
      ).toBe(1);

      await liveTelemetryAccount.pauseDescriptions(false);
      await liveTelemetryAccount.calls();
      await replacementBillingAccount.calls();

      expect(user.storage.connectedAccounts.get(1)?.description).toEqual(baseDescription);
      expect(added).toHaveLength(1);
    });
  });

  it("ensureAccountResources refreshes grant fields via getResourceGrants, falls back to describe only when getResourceGrants is unimplemented, and keeps cached identity on transient grant errors", async () => {
    using warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { id, inDo } = freshUser();

    await inDo(async (user) => {
      const grantableAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-grantable`,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: {
            grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
            grantedResourceTypeIds: ["worker-observability"],
          },
          failDescribe: true,
        },
      });
      const unupgradedAccount = user.ctx.exports.UnupgradedFakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-unupgraded`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Fallback",
            uniqueName: "fallback@example.com",
            avatar: { url: "" },
            grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
            grantedResourceTypeIds: ["worker-observability"],
          },
        },
      });
      const transientFailureAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-transient-failure`,
          supportedResources: GRANTABLE_RESOURCES,
          failResourceGrants: true,
          // Simulate a provider whose `describe()` succeeds with blank identity when profile read fails.
          description: {
            displayName: undefined,
            uniqueName: undefined,
            avatar: { url: "" },
          },
        },
      });

      user.storage.nextAccountId.put(4);
      user.storage.connectedAccounts.put({
        id: 1,
        account: grantableAccount as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          grantedResourceUrlPatterns: [],
          grantedResourceTypeIds: [],
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });
      user.storage.connectedAccounts.put({
        id: 2,
        account: unupgradedAccount as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Old Fallback",
          uniqueName: "old@example.com",
          avatar: { url: "" },
          grantedResourceUrlPatterns: [],
          grantedResourceTypeIds: [],
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });
      const cachedBeforeTransientError: AccountDescription = {
        displayName: "Cached Identity",
        uniqueName: "cached@example.com",
        avatar: { url: "https://example.com/avatar.png" },
        grantedResourceUrlPatterns: [],
        grantedResourceTypeIds: [],
      };
      user.storage.connectedAccounts.put({
        id: 3,
        account: transientFailureAccount as unknown as Fetcher<GatekeeperUser>,
        description: cachedBeforeTransientError,
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      expect(await user.ensureAccountResources(1, [])).toBeNull();
      expect(user.storage.connectedAccounts.get(1)?.description).toEqual({
        displayName: "Alice",
        uniqueName: "alice@example.com",
        avatar: { url: "" },
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      });
      expect(await grantableAccount.calls()).toEqual([
        "ensureResources()",
        "getSupportedResources",
        "getResourceGrants",
      ]);

      expect(await user.ensureAccountResources(2, [])).toBeNull();
      expect(user.storage.connectedAccounts.get(2)?.description).toEqual({
        displayName: "Fallback",
        uniqueName: "fallback@example.com",
        avatar: { url: "" },
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      });
      expect(await unupgradedAccount.calls()).toEqual([
        "ensureResources()",
        "getSupportedResources",
        "describe",
      ]);

      expect(await user.ensureAccountResources(3, [])).toBeNull();
      expect(user.storage.connectedAccounts.get(3)?.description).toEqual(cachedBeforeTransientError);
      expect(await transientFailureAccount.calls()).toEqual([
        "ensureResources()",
        "getSupportedResources",
        "getResourceGrants",
      ]);
      expect(warnings.mock.calls).toContainEqual([
        expect.objectContaining({
          event: "connected.account.resource.grants.failed",
          vendorId: "cloudflare",
          accountId: 3,
        }),
      ]);
    });
  });

  it("ensureAccountResources does not attach an old grant to an account replaced mid-flight by linkConnectedAccountFromLogin", async () => {
    const { id, inDo } = freshUser();

    await inDo(async (user) => {
      const oldObservabilityAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-old-grant`,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: {
            grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
            grantedResourceTypeIds: ["worker-observability"],
          },
        },
      });
      const newBillingOnlyAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-new-billing`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            grantedResourceUrlPatterns: [],
            grantedResourceTypeIds: [],
          },
        },
      });

      await oldObservabilityAccount.pauseDescriptions(true);
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: oldObservabilityAccount as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          grantedResourceUrlPatterns: [],
          grantedResourceTypeIds: [],
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      const ensurePromise = user.ensureAccountResources(1, []);
      await vi.waitFor(async () =>
        expect((await oldObservabilityAccount.calls()).filter(c => c === "getResourceGrants")).toHaveLength(1),
      );

      // Re-login replaces slot 1 with a billing-only grant (same identity and empty grant fields).
      expect(
        await user.linkConnectedAccountFromLogin(
          newBillingOnlyAccount as unknown as Fetcher<GatekeeperUser>,
          "cloudflare",
        ),
      ).toBe(1);

      await oldObservabilityAccount.pauseDescriptions(false);
      expect(await ensurePromise).toBeNull();

      // Old observability grant must not overwrite the replacement billing-only account.
      expect(user.storage.connectedAccounts.get(1)?.description).toEqual({
        displayName: "Alice",
        uniqueName: "alice@example.com",
        avatar: { url: "" },
        grantedResourceUrlPatterns: [],
        grantedResourceTypeIds: [],
      });
    });
  });

  it("emits refreshed grants and returns a disposable subscription when cache persistence throws on initial load or live update", async () => {
    using warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { id, inDo } = freshUser();
    const accountName = `${id}-persist-failure`;

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: {
            grantedResourceUrlPatterns: [],
            grantedResourceTypeIds: [],
          },
          failDescribe: true,
        },
      });
      const staleDescription: AccountDescription = {
        displayName: "Alice",
        uniqueName: "alice@example.com",
        avatar: { url: "" },
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      };
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: staleDescription,
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      const realKvPut = user.ctx.storage.kv.put.bind(user.ctx.storage.kv) as typeof user.ctx.storage.kv.put;
      let failNextPut = true;
      const putSpy = vi.spyOn(user.ctx.storage.kv, "put").mockImplementation(((...args: Parameters<typeof realKvPut>) => {
        if (failNextPut) {
          failNextPut = false;
          throw new Error("SQLITE_FULL: database or disk is full");
        }
        return realKvPut(...args);
      }) as typeof user.ctx.storage.kv.put);
      const { subscriber, added, removed, readyCount } = makeFakeSubscriber();
      const subscription = await user.subscribeConnectedAccounts(subscriber);

      expect(readyCount()).toBe(1);
      expect(added).toEqual([
        {
          id: 1,
          vendorId: "cloudflare",
          credentialsValid: true,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            grantedResourceUrlPatterns: [],
            grantedResourceTypeIds: [],
          },
        },
      ]);

      // Trigger a live update whose grant-refresh cache write also throws at KV put.
      let liveUpdateDone = false;
      putSpy.mockImplementation(((...args: Parameters<typeof realKvPut>) => {
        if (!liveUpdateDone) {
          liveUpdateDone = true;
          failNextPut = true;
          return realKvPut(...args);
        }
        if (failNextPut) {
          failNextPut = false;
          throw new Error("SQLITE_FULL: database or disk is full");
        }
        return realKvPut(...args);
      }) as typeof user.ctx.storage.kv.put);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: staleDescription,
        vendorId: "cloudflare",
        credentialsExpired: false,
      });
      await vi.waitFor(() => expect(added).toHaveLength(2));
      expect(added[1].description).toEqual({
        displayName: "Alice",
        uniqueName: "alice@example.com",
        avatar: { url: "" },
        grantedResourceUrlPatterns: [],
        grantedResourceTypeIds: [],
      });

      // Disposing the returned lease still unsubscribes dbSubscriber cleanly.
      putSpy.mockRestore();
      const callsBeforeDispose = (await account.calls()).length;
      subscription[Symbol.dispose]();
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: staleDescription,
        vendorId: "cloudflare",
        credentialsExpired: false,
      });
      expect(await account.calls()).toHaveLength(callsBeforeDispose);
      expect(added).toHaveLength(2);

      // ensureAccountResources also treats grant-cache persistence as best-effort without falling back to describe().
      const ensurePutSpy = vi.spyOn(user.ctx.storage.kv, "put").mockImplementationOnce(() => {
        throw new Error("SQLITE_FULL: database or disk is full");
      });
      expect(await user.ensureAccountResources(1, [])).toBeNull();
      ensurePutSpy.mockRestore();

      user.storage.connectedAccounts.delete(1);
      expect(removed).toEqual([]);

      expect(warnings.mock.calls).toHaveLength(3);
      for (const call of warnings.mock.calls) {
        expect(call).toContainEqual(
          expect.objectContaining({
            event: "connected.account.resource.grants.persist.failed",
            vendorId: "cloudflare",
            accountId: 1,
          }),
        );
      }
    });
  });

  it("does not bounce grant-cache retries between two open subscriptions on persistent KV put failure and skips sibling grant re-reads once KV recovers", async () => {
    using warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { id, inDo } = freshUser();
    const accountName = `${id}-two-subs-kv-full`;

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));
      const refreshedGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      };
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: refreshedGrants,
          failDescribe: true,
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          grantedResourceUrlPatterns: [],
          grantedResourceTypeIds: [],
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      // Fail at the underlying KV `put` so `typed-storage` still runs its pre-write subscriber loop.
      const kvPutSpy = vi.spyOn(user.ctx.storage.kv, "put").mockImplementation(() => {
        throw new Error("SQLITE_FULL: database or disk is full");
      });

      const sub1 = makeFakeSubscriber();
      const sub2 = makeFakeSubscriber();
      const lease1 = await user.subscribeConnectedAccounts(sub1.subscriber);
      const lease2 = await user.subscribeConnectedAccounts(sub2.subscriber);

      expect(sub1.readyCount()).toBe(1);
      expect(sub2.readyCount()).toBe(1);
      expect(sub1.added).toHaveLength(1);
      expect(sub2.added).toHaveLength(1);
      expect(sub1.added[0].description.grantedResourceTypeIds).toEqual(["worker-observability"]);
      expect(sub2.added[0].description.grantedResourceTypeIds).toEqual(["worker-observability"]);

      // A third best-effort cache write from ensureAccountResources while KV is still full also does not trigger a loop.
      expect(await user.ensureAccountResources(1, [])).toBeNull();

      // Drain several RPC round-trips while KV `put` continues throwing so any unawaited background retry loop would surface.
      for (let i = 0; i < 4; i++) {
        await account.calls();
      }
      const grantReadsWhileFull = (await account.calls()).filter((c) => c === "getResourceGrants");
      expect(grantReadsWhileFull).toHaveLength(3);
      expect(sub1.added).toHaveLength(1);
      expect(sub2.added).toHaveLength(1);
      expect(warnings.mock.calls).toHaveLength(3);
      // Once KV recovers, persisting updated grants notifies open subscriptions without re-reading getResourceGrants().
      kvPutSpy.mockRestore();
      expect(await user.ensureAccountResources(1, [])).toBeNull();
      await vi.waitFor(() => {
        expect(sub1.added).toHaveLength(2);
        expect(sub2.added).toHaveLength(2);
      });
      expect(sub1.added[1].description.grantedResourceTypeIds).toEqual(["worker-observability"]);
      expect(sub2.added[1].description.grantedResourceTypeIds).toEqual(["worker-observability"]);

      const grantReadsAfterRecovery = (await account.calls()).filter((c) => c === "getResourceGrants");
      expect(grantReadsAfterRecovery).toHaveLength(4);

      lease1[Symbol.dispose]();
      lease2[Symbol.dispose]();
    });
  });

  it("persists narrowed grants when a concurrent subscription starts getResourceGrants after an earlier subscription commits broader grants", async () => {
    const { id, inDo } = freshUser();
    const accountName = `${id}-concurrent-vendor-pause`;
    await inDo(async (user) => {
      const tabBEnteredVendor = Promise.withResolvers<void>();
      const tabBReleaseVendor = Promise.withResolvers<void>();
      let vendorDescribeCalls = 0;
      const gatingVendor: GatekeeperVendor = {
        async describe(): Promise<VendorDescription> {
          vendorDescribeCalls++;
          if (vendorDescribeCalls === 1) {
            tabBEnteredVendor.resolve();
            await tabBReleaseVendor.promise;
          }
          return { displayName: "Cloudflare", url: "https://cloudflare.example" };
        },
        async getSupportedResources(): Promise<SupportedResource[]> {
          return GRANTABLE_RESOURCES;
        },
      };
      user.vendors.set("cloudflare", gatingVendor as unknown as Fetcher<GatekeeperVendor>);

      const broadGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      };
      const narrowGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: [],
        grantedResourceTypeIds: [],
      };
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: broadGrants,
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          grantedResourceUrlPatterns: [],
          grantedResourceTypeIds: [],
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      // Tab B captures its initial account revision and pauses in vendor.describe() before getResourceGrants().
      const tabB = makeFakeSubscriber();
      const leaseBPromise = user.subscribeConnectedAccounts(tabB.subscriber);
      await tabBEnteredVendor.promise;
      expect((await account.calls()).filter((c) => c === "getResourceGrants")).toHaveLength(0);

      // Tab A completes a grant refresh and commits broadGrants while Tab B's vendor lookup is still pending.
      const tabA = makeFakeSubscriber();
      const leaseA = await user.subscribeConnectedAccounts(tabA.subscriber);
      expect(tabA.added).toHaveLength(1);
      expect(tabA.added[0].description.grantedResourceTypeIds).toEqual(["worker-observability"]);
      expect(user.storage.connectedAccounts.get(1)?.description.grantedResourceTypeIds).toEqual(["worker-observability"]);

      // Provider refreshes to narrower scopes before Tab B starts getResourceGrants().
      await account.setResourceGrants(narrowGrants);
      tabBReleaseVendor.resolve();
      const leaseB = await leaseBPromise;

      // Tab B's later getResourceGrants() must persist narrowGrants and propagate them to Tab A without an extra grant read.
      expect(user.storage.connectedAccounts.get(1)?.description.grantedResourceTypeIds).toEqual([]);
      expect(tabB.added).toHaveLength(1);
      expect(tabB.added[0].description.grantedResourceTypeIds).toEqual([]);
      await vi.waitFor(() => {
        expect(tabA.added).toHaveLength(2);
      });
      expect(tabA.added[1].description.grantedResourceTypeIds).toEqual([]);
      expect((await account.calls()).filter((c) => c === "getResourceGrants")).toHaveLength(2);

      leaseA[Symbol.dispose]();
      leaseB[Symbol.dispose]();
    });
  });

  it("serializes per-account grant refreshes when an earlier RPC is delayed before reaching the gatekeeper DO", async () => {
    const { id, inDo } = freshUser();
    const accountName = `${id}-pre-do-reorder`;
    let vendorDescribeCalls = 0;
    const secondSubReachedRefresh = Promise.withResolvers<void>();
    const gatingVendor: GatekeeperVendor = {
      async describe(): Promise<VendorDescription> {
        vendorDescribeCalls++;
        if (vendorDescribeCalls >= 2) {
          secondSubReachedRefresh.resolve();
        }
        return { title: "Cloudflare", iconUrl: "https://cloudflare.example/icon.svg" };
      },
      async getSupportedResources(): Promise<SupportedResource[]> {
        return GRANTABLE_RESOURCES;
      },
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", gatingVendor as unknown as Fetcher<GatekeeperVendor>);
      const broadGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      };
      const narrowGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: [],
        grantedResourceTypeIds: [],
      };
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: broadGrants,
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
          grantedResourceTypeIds: ["worker-observability"],
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      // Delay Tab A's getResourceGrants() before it reads gatekeeper storage (simulating cross-stub RPC reordering).
      await account.holdNextResourceGrants({ beforeRead: true });
      const tabA = makeFakeSubscriber();
      const leaseAPromise = user.subscribeConnectedAccounts(tabA.subscriber);
      await account.waitNextResourceGrantsEntered();

      // Tab B and ensureAccountResources() start while Tab A is delayed; serialization keeps them queued behind Tab A.
      const tabB = makeFakeSubscriber();
      const leaseBPromise = user.subscribeConnectedAccounts(tabB.subscriber);
      await secondSubReachedRefresh.promise;
      const ensurePromise = user.ensureAccountResources(1, []);
      for (let i = 0; i < 3; i++) await account.calls();
      expect((await account.calls()).filter((c) => c === "getResourceGrants")).toHaveLength(1);

      // Provider narrows scopes before Tab A's delayed RPC reaches gatekeeper storage.
      await account.setResourceGrants(narrowGrants);
      await account.releaseHeldResourceGrants();

      const [leaseA, leaseB, ensureResult] = await Promise.all([
        leaseAPromise,
        leaseBPromise,
        ensurePromise,
      ]);
      expect(ensureResult).toBeNull();
      expect(user.storage.connectedAccounts.get(1)?.description.grantedResourceTypeIds).toEqual([]);
      expect(tabA.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      expect(tabB.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);

      leaseA[Symbol.dispose]();
      leaseB[Symbol.dispose]();
    });
  });

  it("converges all tabs to narrower grants when an earlier getResourceGrants snapshot completes before a queued refresh", async () => {
    const { id, inDo } = freshUser();
    const accountName = `${id}-out-of-order-grants`;
    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare", GRANTABLE_RESOURCES));
      const broadGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      };
      const narrowGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: [],
        grantedResourceTypeIds: [],
      };
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: broadGrants,
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
          grantedResourceTypeIds: ["worker-observability"],
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      // Hold Tab B's earlier getResourceGrants() call after it snapshots broadGrants.
      await account.holdNextResourceGrants();
      const tabB = makeFakeSubscriber();
      const leaseBPromise = user.subscribeConnectedAccounts(tabB.subscriber);
      await account.waitNextResourceGrantsEntered();

      // Provider narrows scopes while Tab A queues its serialized refresh behind Tab B.
      await account.setResourceGrants(narrowGrants);
      const tabA = makeFakeSubscriber();
      const leaseAPromise = user.subscribeConnectedAccounts(tabA.subscriber);

      await account.releaseHeldResourceGrants();
      const [leaseB, leaseA] = await Promise.all([leaseBPromise, leaseAPromise]);
      expect(user.storage.connectedAccounts.get(1)?.description.grantedResourceTypeIds).toEqual([]);
      expect(tabA.added).toHaveLength(1);
      expect(tabA.added[0].description.grantedResourceTypeIds).toEqual([]);
      await vi.waitFor(() => {
        expect(tabB.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      });

      leaseA[Symbol.dispose]();
      leaseB[Symbol.dispose]();
    });
  });

  it("keeps the accepted narrowed grant snapshot in memory for overlapping readers when KV put throws SQLITE_FULL", async () => {
    using warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { id, inDo } = freshUser();
    const accountName = `${id}-overlapping-kv-full`;
    let vendorDescribeCalls = 0;
    const slowEnteredVendor = Promise.withResolvers<void>();
    const releaseSlowVendor = Promise.withResolvers<void>();
    const gatingVendor: GatekeeperVendor = {
      async describe(): Promise<VendorDescription> {
        vendorDescribeCalls++;
        if (vendorDescribeCalls === 1) {
          slowEnteredVendor.resolve();
          await releaseSlowVendor.promise;
        }
        return { title: "Cloudflare", iconUrl: "https://cloudflare.example/icon.svg" };
      },
      async getSupportedResources(): Promise<SupportedResource[]> {
        return GRANTABLE_RESOURCES;
      },
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", gatingVendor as unknown as Fetcher<GatekeeperVendor>);
      const narrowGrants: AccountResourceGrants = {
        grantedResourceUrlPatterns: [],
        grantedResourceTypeIds: [],
      };
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          providesUi: true,
          supportedResources: GRANTABLE_RESOURCES,
          resourceGrants: narrowGrants,
        },
      });
      user.storage.nextAccountId.put(2);
      user.storage.connectedAccounts.put({
        id: 1,
        account: account as unknown as Fetcher<GatekeeperUser>,
        description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          providesUi: { title: "Cloudflare" },
          grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
          grantedResourceTypeIds: ["worker-observability"],
        },
        vendorId: "cloudflare",
        credentialsExpired: false,
      });

      using kvPutSpy = vi.spyOn(user.ctx.storage.kv, "put").mockImplementation(() => {
        throw new Error("SQLITE_FULL: database or disk is full");
      });

      // Start subSlow first and pause it in vendor.describe(), then let later-started subFast finish first.
      const subSlow = makeFakeSubscriber();
      const leaseSlowPromise = user.subscribeConnectedAccounts(subSlow.subscriber);
      await slowEnteredVendor.promise;

      const subFast = makeFakeSubscriber();
      const leaseFast = await user.subscribeConnectedAccounts(subFast.subscriber);
      expect(subFast.added).toHaveLength(1);
      expect(subFast.added[0].description.grantedResourceTypeIds).toEqual([]);
      // Raw KV still holds stale broad grants because put() threw SQLITE_FULL.
      expect(user.storage.connectedAccounts.get(1)?.description.grantedResourceTypeIds).toEqual([
        "worker-observability",
      ]);

      // Release subSlow: it must emit the fresh narrowed snapshot rather than reverting to stale KV grants,
      // and cache notifications must not trigger extra getResourceGrants() re-reads.
      releaseSlowVendor.resolve();
      const leaseSlow = await leaseSlowPromise;
      expect(subSlow.added).toHaveLength(1);
      expect(subSlow.added[0].description.grantedResourceTypeIds).toEqual([]);
      expect(subFast.added).toHaveLength(1);
      expect((await account.calls()).filter((c) => c === "getResourceGrants")).toHaveLength(2);
      expect(warnings.mock.calls).toHaveLength(2);

      // Even if a subsequent reader's own getResourceGrants() fails while KV remains full, it still sees
      // the accepted in-memory narrowed snapshot rather than stale KV grants.
      await account.failNextResourceGrants();
      const subFallback = makeFakeSubscriber();
      const leaseFallback = await user.subscribeConnectedAccounts(subFallback.subscriber);
      expect(subFallback.added).toHaveLength(1);
      expect(subFallback.added[0].description.grantedResourceTypeIds).toEqual([]);
      const provided = await user.listProvidedAccounts(false);
      expect(provided[0]?.description.grantedResourceTypeIds).toEqual([]);

      // ensureAccountResources() under SQLITE_FULL also updates the in-memory accepted snapshot and notifies
      // open subscriptions without triggering grant re-reads.
      const regranted: AccountResourceGrants = {
        grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
        grantedResourceTypeIds: ["worker-observability"],
      };
      await account.setResourceGrants(regranted);
      const readsBeforeEnsure = (await account.calls()).filter((c) => c === "getResourceGrants").length;
      expect(await user.ensureAccountResources(1, [])).toBeNull();
      await vi.waitFor(() => {
        expect(subFast.added.at(-1)?.description.grantedResourceTypeIds).toEqual(["worker-observability"]);
        expect(subSlow.added.at(-1)?.description.grantedResourceTypeIds).toEqual(["worker-observability"]);
      });
      expect((await account.calls()).filter((c) => c === "getResourceGrants")).toHaveLength(readsBeforeEnsure + 1);

      kvPutSpy.mockRestore();
      leaseFast[Symbol.dispose]();
      leaseSlow[Symbol.dispose]();
      leaseFallback[Symbol.dispose]();
    });
  });
});
