import { describe, expect, it, vi } from "vitest";
import { env } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { RpcStub, RpcTarget } from "capnweb";
import type { ConnectedAccountsSubscriber } from "@gadgets/workshop-shared/api";
import type {
  AccountDescription,
  AccountResourceGrants,
  GatekeeperVendor,
  SupportedResource,
  VendorDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { UserDurableObject } from "../src/user.js";
import type { FakeGatekeeperAccount, UnupgradedFakeGatekeeperAccount } from "./test-worker.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
  }
}

type FakeAccountProps = {
  name: string;
  failDescribe?: boolean;
  failResourceGrants?: boolean;
  description?: AccountDescription;
  supportedResources?: SupportedResource[];
  resourceGrants?: AccountResourceGrants;
};

type UserInternals = Pick<
  UserDurableObject,
  "linkConnectedAccountFromLogin" | "subscribeConnectedAccounts" | "ensureAccountResources"
> & {
  env: Record<string, unknown>;
  vendors: Map<string, Fetcher<GatekeeperVendor>>;
  storage: {
    profile: { put(record: { id: string; displayName: string }): void };
    connectedAccounts: {
      get(id: number): { id: number; description: AccountDescription } | undefined;
      put(record: unknown): void;
      delete(id: number): void;
    };
  };
  ctx: DurableObjectState & {
    exports: {
      FakeGatekeeperAccount(options: { props: FakeAccountProps }): Fetcher<FakeGatekeeperAccount>;
      UnupgradedFakeGatekeeperAccount(
          options: { props: FakeAccountProps }): Fetcher<UnupgradedFakeGatekeeperAccount>;
    };
  };
};

const GRANTABLE_RESOURCES: SupportedResource[] = [
  {
    id: "worker-observability",
    urlPattern: "https://dash.cloudflare.com/*/workers/services/view/*",
    title: "Worker observability",
    description: "Inspect worker logs",
    grantable: true,
  },
];

const NON_GRANTABLE_RESOURCES: SupportedResource[] = [
  {
    id: "profile",
    urlPattern: "https://example.com/profile",
    title: "Profile",
    description: "Basic profile",
  },
];

let userCounter = 0;
function freshUser() {
  const id = `account-grants-sync-${++userCounter}-${crypto.randomUUID().slice(0, 8)}`;
  const stub = env.TEST_USER.getByName(id);
  const inDo = <T>(f: (user: UserInternals) => Promise<T>): Promise<T> =>
    runInDurableObject(stub, async (instance: UserDurableObject) => {
      const user = instance as unknown as UserInternals;
      user.env = { ...user.env, BLUEPRINTS: { get: async () => null } };
      user.storage.profile.put({ id: "user-1", displayName: "Alice" });
      return f(user);
    });
  return { id, stub, inDo };
}

function makeFakeVendor(displayName: string): Fetcher<GatekeeperVendor> {
  const vendor = {
    async describe(): Promise<VendorDescription> {
      return { displayName, url: `https://${displayName.toLowerCase()}.example` };
    },
  };
  return vendor as unknown as Fetcher<GatekeeperVendor>;
}

function makeFakeSubscriber() {
  const added: Array<{ id: number; description: AccountDescription; vendorId: string }> = [];
  const removed: number[] = [];
  let readyCount = 0;
  const subscriber = {
    dup() { return subscriber; },
    async add(
      id: number,
      description: AccountDescription,
      _vendorDescription: VendorDescription,
      _supportedResources: SupportedResource[],
      _credentialsValid: boolean,
      vendorId: string,
    ) {
      added.push({ id, description, vendorId });
    },
    async remove(id: number) {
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
  it("reads live grants in subscribeConnectedAccounts without calling describe or writing KV", async () => {
    const { id, inDo } = freshUser();
    const cachedDescription: AccountDescription = {
      displayName: "Alice",
      uniqueName: "alice@example.com",
      avatar: { url: "" },
      providesUi: { title: "Cloudflare UI" },
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-read-through`,
          supportedResources: GRANTABLE_RESOURCES,
          description: cachedDescription,
          // Live grant in gatekeeper DO has been narrowed to empty.
          resourceGrants: { grantedResourceUrlPatterns: [], grantedResourceTypeIds: [] },
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      const putSpy = vi.spyOn(user.storage.connectedAccounts, "put");
      const sub = makeFakeSubscriber();
      const lease = await user.subscribeConnectedAccounts(sub.subscriber);
      try {
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.at(-1)?.description).toEqual({
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          providesUi: { title: "Cloudflare UI" },
          grantedResourceUrlPatterns: [],
          grantedResourceTypeIds: [],
        });
        expect(putSpy).not.toHaveBeenCalled();
        expect(user.storage.connectedAccounts.get(accountId)?.description).toEqual(
            cachedDescription);
        expect(await account.calls()).toEqual([
          "describe",
          "getSupportedResources",
          "getResourceGrants",
        ]);
      } finally {
        lease[Symbol.dispose]();
        putSpy.mockRestore();
      }
    });
  });

  it("skips getResourceGrants for non-grantable accounts and falls back to stored description on missing or failing RPC", async () => {
    const { id, inDo } = freshUser();
    const stored: AccountDescription = {
      displayName: "Alice",
      uniqueName: "alice@example.com",
      avatar: { url: "" },
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("nongrant", makeFakeVendor("NonGrant"));
      user.vendors.set("unupgraded", makeFakeVendor("Unupgraded"));
      user.vendors.set("failing", makeFakeVendor("Failing"));

      const nonGrant = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-non-grant`,
          supportedResources: NON_GRANTABLE_RESOURCES,
          description: { displayName: "NonGrant", uniqueName: "ng@example.com", avatar: { url: "" } },
        },
      });
      const unupgraded = user.ctx.exports.UnupgradedFakeGatekeeperAccount({
        props: {
          name: `${id}-unupgraded`,
          supportedResources: GRANTABLE_RESOURCES,
          description: stored,
        },
      });
      const failing = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-failing`,
          supportedResources: GRANTABLE_RESOURCES,
          description: stored,
          failResourceGrants: true,
        },
      });

      await user.linkConnectedAccountFromLogin(nonGrant, "nongrant");
      await user.linkConnectedAccountFromLogin(unupgraded, "unupgraded");
      await user.linkConnectedAccountFromLogin(failing, "failing");

      const sub = makeFakeSubscriber();
      const lease = await user.subscribeConnectedAccounts(sub.subscriber);
      try {
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.find(a => a.vendorId === "unupgraded")?.description).toEqual(stored);
        expect(sub.added.find(a => a.vendorId === "failing")?.description).toEqual(stored);
        expect(await nonGrant.calls()).not.toContain("getResourceGrants");
        expect(await failing.calls()).toContain("getResourceGrants");
      } finally {
        lease[Symbol.dispose]();
      }
    });
  });

  it("ensureAccountResources reads live grants once and pushes to all open subscribers without describe or KV write", async () => {
    const { id, inDo } = freshUser();
    const initialGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };
    const widenedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-broadcast`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...initialGrants,
          },
          resourceGrants: initialGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      const sub1 = makeFakeSubscriber();
      const sub2 = makeFakeSubscriber();
      const lease1 = await user.subscribeConnectedAccounts(sub1.subscriber);
      const lease2 = await user.subscribeConnectedAccounts(sub2.subscriber);
      const putSpy = vi.spyOn(user.storage.connectedAccounts, "put");
      try {
        const callsBefore = (await account.calls()).filter(c => c === "getResourceGrants").length;
        expect(sub1.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
        expect(sub2.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);

        await account.setResourceGrants(widenedGrants);
        expect(await user.ensureAccountResources(accountId, [])).toBeNull();
        await vi.waitFor(() => {
          expect(sub1.added.at(-1)?.description.grantedResourceTypeIds).toEqual(["worker-observability"]);
          expect(sub2.added.at(-1)?.description.grantedResourceTypeIds).toEqual(["worker-observability"]);
        });

        const callsAfter = (await account.calls()).filter(c => c === "getResourceGrants").length;
        // One getResourceGrants() RPC in ensureAccountResources, fanned out to both subscribers.
        expect(callsAfter - callsBefore).toBe(1);
        expect(putSpy).not.toHaveBeenCalled();
        expect((await account.calls()).filter(c => c === "describe")).toHaveLength(1);
      } finally {
        putSpy.mockRestore();
        lease1[Symbol.dispose]();
        lease2[Symbol.dispose]();
      }
    });
  });

  it("ensureAccountResources falls back to describe only for non-grantable or un-upgraded gatekeepers, not transient errors", async () => {
    const { id, inDo } = freshUser();

    await inDo(async (user) => {
      user.vendors.set("unupgraded", makeFakeVendor("Unupgraded"));
      user.vendors.set("failing", makeFakeVendor("Failing"));

      const unupgraded = user.ctx.exports.UnupgradedFakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-unupgraded`,
          supportedResources: GRANTABLE_RESOURCES,
          description: { displayName: "Updated Unupgraded", uniqueName: "u@example.com" },
        },
      });
      const failing = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-failing`,
          supportedResources: GRANTABLE_RESOURCES,
          description: { displayName: "Failing", uniqueName: "f@example.com", avatar: { url: "" } },
          failResourceGrants: true,
        },
      });

      const unupgradedId = await user.linkConnectedAccountFromLogin(unupgraded, "unupgraded");
      const failingId = await user.linkConnectedAccountFromLogin(failing, "failing");

      expect(await user.ensureAccountResources(unupgradedId, [])).toBeNull();
      expect(await user.ensureAccountResources(failingId, [])).toBeNull();

      // Un-upgraded fell back to describe() (initial login describe + fallback describe = 2).
      expect((await unupgraded.calls()).filter(c => c === "describe")).toHaveLength(2);
      // Transient getResourceGrants() error did not fall back to describe() (only initial login = 1).
      expect((await failing.calls()).filter(c => c === "describe")).toHaveLength(1);
    });
  });

  it("does not let a slow initial subscription grant read overwrite a newer ensureAccountResources push", async () => {
    const { id, inDo } = freshUser();
    const staleGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const newerGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-race`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
          displayName: "Alice",
          uniqueName: "alice@example.com",
          avatar: { url: "" },
          ...staleGrants,
        },
          resourceGrants: staleGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      await account.holdNextResourceGrants();
      const sub = makeFakeSubscriber();
      const leasePromise = user.subscribeConnectedAccounts(sub.subscriber);
      let lease: Awaited<typeof leasePromise> | undefined;
      try {
        await account.waitNextResourceGrantsEntered();

        // While initial read is held with staleGrants, narrow grants and push via ensureAccountResources.
        await account.setResourceGrants(newerGrants);
        expect(await user.ensureAccountResources(accountId, [])).toBeNull();

        // Superseded initial read must not block ready() or returning the lease.
        lease = await leasePromise;
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
        const deliveriesAtReady = sub.added.length;

        // Release the stale initial read; revision check must drop it so newerGrants stays visible.
        await account.releaseHeldResourceGrants();
        await account.calls();
        expect(sub.added).toHaveLength(deliveriesAtReady);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        await account.releaseHeldResourceGrants();
        lease?.[Symbol.dispose]();
      }
    });
  });

  it("does not let a slow ensureAccountResources probe overwrite a newer ensureAccountResources push", async () => {
    const { id, inDo } = freshUser();
    const staleGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };
    const newerGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-reverse-race`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...staleGrants,
          },
          resourceGrants: staleGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      const sub = makeFakeSubscriber();
      const lease = await user.subscribeConnectedAccounts(sub.subscriber);
      try {
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);

        // Hold the first ensureAccountResources probe with staleGrants.
        await account.holdNextResourceGrants();
        const slowProbe = user.ensureAccountResources(accountId, []);
        await account.waitNextResourceGrantsEntered();

        // While the first probe is stalled, grants widen and a newer ensureAccountResources finishes.
        await account.setResourceGrants(newerGrants);
        expect(await user.ensureAccountResources(accountId, [])).toBeNull();
        await vi.waitFor(() => {
          expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual(["worker-observability"]);
        });
        const deliveriesAfterNewer = sub.added.length;

        // Release the delayed older probe; its stale grants must be dropped.
        await account.releaseHeldResourceGrants();
        expect(await slowProbe).toBeNull();
        await Promise.resolve();
        expect(sub.added).toHaveLength(deliveriesAfterNewer);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual(["worker-observability"]);
      } finally {
        await account.releaseHeldResourceGrants();
        lease[Symbol.dispose]();
      }
    });
  });

  it("does not let a slow ensureAccountResources probe overwrite a replacement grant after login reuses the account id", async () => {
    const { id, inDo } = freshUser();
    const oldGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const replacementGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const oldAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-old-grant`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...oldGrants,
          },
          resourceGrants: oldGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(oldAccount, "cloudflare");

      const sub = makeFakeSubscriber();
      const lease = await user.subscribeConnectedAccounts(sub.subscriber);
      try {
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual(["worker-observability"]);

        // Hold an ensureAccountResources probe on the old account.
        await oldAccount.holdNextResourceGrants();
        const slowProbe = user.ensureAccountResources(accountId, []);
        await oldAccount.waitNextResourceGrantsEntered();

        // Repeated sign-in replaces the account in place under the same accountId.
        const replacementAccount = user.ctx.exports.FakeGatekeeperAccount({
          props: {
            name: `${id}-replacement-grant`,
            supportedResources: GRANTABLE_RESOURCES,
            description: {
              displayName: "Alice",
              uniqueName: "alice@example.com",
              avatar: { url: "" },
              ...replacementGrants,
            },
            resourceGrants: replacementGrants,
          },
        });
        expect(await user.linkConnectedAccountFromLogin(replacementAccount, "cloudflare"))
            .toBe(accountId);
        await vi.waitFor(() => {
          expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
        });
        const deliveriesAfterReplacement = sub.added.length;

        // Release the delayed probe on the old account; it must not overwrite the replacement grant.
        await oldAccount.releaseHeldResourceGrants();
        expect(await slowProbe).toBeNull();
        await Promise.resolve();
        expect(sub.added).toHaveLength(deliveriesAfterReplacement);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        await oldAccount.releaseHeldResourceGrants();
        lease[Symbol.dispose]();
      }
    });
  });

  it("falls back to cached grants when a held getResourceGrants read times out without a replacement", async () => {
    const { id, inDo } = freshUser();
    const cachedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const narrowedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };
    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-subscribe-timeout`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...cachedGrants,
          },
          resourceGrants: narrowedGrants,
        },
      });
      await user.linkConnectedAccountFromLogin(account, "cloudflare");
      await account.holdNextResourceGrants();

      const sub = makeFakeSubscriber();
      let lease: Awaited<ReturnType<UserInternals["subscribeConnectedAccounts"]>> | undefined;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        const leasePromise = user.subscribeConnectedAccounts(sub.subscriber);
        await account.waitNextResourceGrantsEntered();

        vi.advanceTimersByTime(5_000);
        lease = await leasePromise;
        vi.useRealTimers();

        await vi.waitFor(() => {
          expect(sub.readyCount()).toBe(1);
          expect(sub.added.at(-1)?.description.grantedResourceTypeIds)
              .toEqual(["worker-observability"]);
        });
        const deliveriesAtTimeout = sub.added.length;

        // Releasing the timed-out read must not emit a late delivery.
        await account.releaseHeldResourceGrants();
        await account.calls();
        expect(sub.added).toHaveLength(deliveriesAtTimeout);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds)
            .toEqual(["worker-observability"]);
      } finally {
        vi.useRealTimers();
        await account.releaseHeldResourceGrants();
        lease?.[Symbol.dispose]();
      }
    });
  });

  it("bounds ensureAccountResources when getResourceGrants times out and ignores the late reply", async () => {
    const { id, inDo } = freshUser();
    const staleGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };
    const newerGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-timeout`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...staleGrants,
          },
          resourceGrants: staleGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");
      const sub = makeFakeSubscriber();
      const lease = await user.subscribeConnectedAccounts(sub.subscriber);
      try {
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);

        await account.holdNextResourceGrants();
        vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
        const ensurePromise = user.ensureAccountResources(accountId, []);
        await account.waitNextResourceGrantsEntered();

        vi.advanceTimersByTime(5_000);
        expect(await ensurePromise).toBeNull();
        vi.useRealTimers();

        // Timeout must not fall back to describe().
        expect((await account.calls()).filter(c => c === "describe")).toHaveLength(1);

        // A later refresh succeeds and pushes the newer grants.
        await account.setResourceGrants(newerGrants);
        expect(await user.ensureAccountResources(accountId, [])).toBeNull();
        await vi.waitFor(() => {
          expect(sub.added.at(-1)?.description.grantedResourceTypeIds)
              .toEqual(["worker-observability"]);
        });
        const deliveriesAfterNewer = sub.added.length;

        // Releasing the timed-out first read must not overwrite the newer grants.
        await account.releaseHeldResourceGrants();
        await account.calls();
        expect(sub.added).toHaveLength(deliveriesAfterNewer);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds)
            .toEqual(["worker-observability"]);
      } finally {
        vi.useRealTimers();
        await account.releaseHeldResourceGrants();
        lease[Symbol.dispose]();
      }
    });
  });

  it("disposes a subscribeConnectedAccounts lease across a Durable Object RPC hop", async () => {
    const { id, stub, inDo } = freshUser();
    const initialGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };
    const widenedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    const accountName = `${id}-rpc-lease-dispose`;
    const accountId = await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: accountName,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...initialGrants,
          },
          resourceGrants: initialGrants,
        },
      });
      return await user.linkConnectedAccountFromLogin(account, "cloudflare");
    });

    class RpcRecordingSubscriber extends RpcTarget implements ConnectedAccountsSubscriber {
      readonly added: Array<{ id: number; description: AccountDescription; vendorId: string }> = [];
      readyCount = 0;

      async add(accountId: number, description: AccountDescription, vendorId: string) {
        this.added.push({ id: accountId, description, vendorId });
      }
      async remove(_accountId: number) {}
      async ready() {
        this.readyCount++;
      }
    }

    const rpcSub = new RpcRecordingSubscriber();
    const lease = await stub.subscribeConnectedAccounts(
        new RpcStub(rpcSub) as unknown as RpcStub<ConnectedAccountsSubscriber>);
    await vi.waitFor(() => {
      expect(rpcSub.readyCount).toBe(1);
      expect(rpcSub.added).toHaveLength(1);
    });
    expect(rpcSub.added[0].description.grantedResourceTypeIds).toEqual([]);

    lease[Symbol.dispose]();

    await inDo(async (user) => {
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: { name: accountName },
      });
      const supportedBefore = (await account.calls())
          .filter(c => c === "getSupportedResources").length;

      await account.setResourceGrants(widenedGrants);
      expect(await user.ensureAccountResources(accountId, [])).toBeNull();
      // Give any leaked listener callback a chance to run.
      await account.calls();

      const supportedAfter = (await account.calls())
          .filter(c => c === "getSupportedResources").length;
      // Only ensureAccountResources called getSupportedResources(); the disposed subscriber did not.
      expect(supportedAfter - supportedBefore).toBe(1);
    });
    expect(rpcSub.added).toHaveLength(1);
  });

  it("does not let a late ensureAccountResources probe overwrite a newer subscription grant snapshot", async () => {
    const { id, inDo } = freshUser();
    const wideGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const narrowGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-late-ensure-vs-sub`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...wideGrants,
          },
          resourceGrants: wideGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      // Hold ensureAccountResources after it captures the older wide grant snapshot.
      await account.holdNextResourceGrants();
      const ensurePromise = user.ensureAccountResources(accountId, []);
      let lease: Awaited<ReturnType<UserInternals["subscribeConnectedAccounts"]>> | undefined;
      try {
        await account.waitNextResourceGrantsEntered();

        // Narrow grants and open a new subscription that reads and accepts the newer snapshot.
        await account.setResourceGrants(narrowGrants);
        const sub = makeFakeSubscriber();
        lease = await user.subscribeConnectedAccounts(sub.subscriber);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
        const deliveriesAfterOpen = sub.added.length;

        // Release the older ensureAccountResources probe; it must not overwrite the newer snapshot.
        await account.releaseHeldResourceGrants();
        expect(await ensurePromise).toBeNull();
        await account.calls();

        expect(sub.added).toHaveLength(deliveriesAfterOpen);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        await account.releaseHeldResourceGrants();
        lease?.[Symbol.dispose]();
      }
    });
  });

  it("keeps an earlier ensureAccountResources probe when a newer probe fails", async () => {
    const { id, inDo } = freshUser();
    const staleGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };
    const newerGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-failed-newer-probe`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...staleGrants,
          },
          resourceGrants: staleGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      const sub = makeFakeSubscriber();
      const lease = await user.subscribeConnectedAccounts(sub.subscriber);
      try {
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);

        // Start probe A holding the newer grants, then start probe B whose grant RPC fails.
        await account.setResourceGrants(newerGrants);
        await account.holdNextResourceGrants();
        const probeA = user.ensureAccountResources(accountId, []);
        await account.waitNextResourceGrantsEntered();

        await account.failNextResourceGrants();
        expect(await user.ensureAccountResources(accountId, [])).toBeNull();

        // Releasing probe A must still push newerGrants to the open subscriber.
        await account.releaseHeldResourceGrants();
        expect(await probeA).toBeNull();
        await vi.waitFor(() => {
          expect(sub.added.at(-1)?.description.grantedResourceTypeIds)
              .toEqual(["worker-observability"]);
        });
      } finally {
        await account.releaseHeldResourceGrants();
        lease[Symbol.dispose]();
      }
    });
  });

  it("does not stall subscribeConnectedAccounts readiness on an account added during the initial drain", async () => {
    const { id, inDo } = freshUser();
    const grants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const accountA = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-initial-a`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice A",
            uniqueName: "alice-a@example.com",
            avatar: { url: "" },
            ...grants,
          },
          resourceGrants: grants,
        },
      });
      const accountB = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-live-b`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice B",
            uniqueName: "alice-b@example.com",
            avatar: { url: "" },
            ...grants,
          },
          resourceGrants: grants,
        },
      });
      const accountAId = await user.linkConnectedAccountFromLogin(accountA, "cloudflare");

      await accountA.holdNextResourceGrants();
      const sub = makeFakeSubscriber();
      const leasePromise = user.subscribeConnectedAccounts(sub.subscriber);
      let lease: Awaited<typeof leasePromise> | undefined;
      try {
        await accountA.waitNextResourceGrantsEntered();

        // Add account B with a held read while A's initial snapshot is still draining.
        await accountB.holdNextResourceGrants();
        const accountBId = await user.linkConnectedAccountFromLogin(accountB, "cloudflare");
        await accountB.waitNextResourceGrantsEntered();

        // Releasing A must resolve ready() and return the lease even while B is still blocked.
        await accountA.releaseHeldResourceGrants();
        lease = await leasePromise;
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.map(a => a.id)).toEqual([accountAId]);

        // Once B unblocks, it arrives as a live update.
        await accountB.releaseHeldResourceGrants();
        await vi.waitFor(() => {
          expect(sub.added.map(a => a.id)).toEqual([accountAId, accountBId]);
        });
      } finally {
        await accountA.releaseHeldResourceGrants();
        await accountB.releaseHeldResourceGrants();
        lease?.[Symbol.dispose]();
      }
    });
  });

  it("does not let an older ensureAccountResources push cancel a newer subscription read", async () => {
    const { id, inDo } = freshUser();
    const oldGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const narrowedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-older-push-newer-read`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...oldGrants,
          },
          resourceGrants: oldGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      // Start ensureAccountResources reading the old grants and hold it.
      await account.holdNextResourceGrants();
      const ensurePromise = user.ensureAccountResources(accountId, []);
      let lease: Awaited<ReturnType<UserInternals["subscribeConnectedAccounts"]>> | undefined;
      try {
        await account.waitNextResourceGrantsEntered();

        // Narrow grants on the gatekeeper, then open a subscription whose read starts after ensure.
        await account.setResourceGrants(narrowedGrants);
        await account.holdNextResourceGrants();
        const sub = makeFakeSubscriber();
        const leasePromise = user.subscribeConnectedAccounts(sub.subscriber);
        await account.waitNextResourceGrantsEntered();

        // Release the older ensure read first so its push arrives while subscribe's read is still held.
        await account.releaseHeldResourceGrants();
        expect(await ensurePromise).toBeNull();
        await vi.waitFor(() => {
          expect(sub.added.at(-1)?.description.grantedResourceTypeIds)
              .toEqual(["worker-observability"]);
        });

        // Release the newer subscription read; it must still accept and deliver the narrowed grants.
        await account.releaseHeldResourceGrants();
        lease = await leasePromise;
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        await account.releaseHeldResourceGrants();
        await account.releaseHeldResourceGrants();
        lease?.[Symbol.dispose]();
      }
    });
  });

  it("pushes a newer accepted snapshot to existing subscribers when ensureAccountResources loses the read race", async () => {
    const { id, inDo } = freshUser();
    const staleGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };
    const widenedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-ensure-broadcasts-newer`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...staleGrants,
          },
          resourceGrants: staleGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      const subA = makeFakeSubscriber();
      const leaseA = await user.subscribeConnectedAccounts(subA.subscriber);
      let leaseB: Awaited<ReturnType<UserInternals["subscribeConnectedAccounts"]>> | undefined;
      try {
        expect(subA.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);

        // Tab A calls ensureAccountResources while grants are widened on the gatekeeper; hold its read.
        await account.setResourceGrants(widenedGrants);
        await account.holdNextResourceGrants();
        const ensurePromise = user.ensureAccountResources(accountId, []);
        await account.waitNextResourceGrantsEntered();

        // Tab B subscribes concurrently and accepts a newer readSeq with the widened grants.
        const subB = makeFakeSubscriber();
        leaseB = await user.subscribeConnectedAccounts(subB.subscriber);
        expect(subB.added.at(-1)?.description.grantedResourceTypeIds)
            .toEqual(["worker-observability"]);
        const subBDeliveriesBefore = subB.added.length;

        // Release Tab A's older ensureAccountResources read; Tab A must still receive the accepted grants.
        await account.releaseHeldResourceGrants();
        expect(await ensurePromise).toBeNull();
        await vi.waitFor(() => {
          expect(subA.added.at(-1)?.description.grantedResourceTypeIds)
              .toEqual(["worker-observability"]);
        });
        // Tab B already delivered that sequence and should not receive a redundant push.
        await Promise.resolve();
        expect(subB.added).toHaveLength(subBDeliveriesBefore);
      } finally {
        await account.releaseHeldResourceGrants();
        leaseA[Symbol.dispose]();
        leaseB?.[Symbol.dispose]();
      }
    });
  });

  it("falls back to the last accepted in-memory grant snapshot before stale stored grants on a transient read failure", async () => {
    const { id, inDo } = freshUser();
    const storedBroaderGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const liveNarrowedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-transient-fail-memory-fallback`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...storedBroaderGrants,
          },
          resourceGrants: liveNarrowedGrants,
        },
      });
      await user.linkConnectedAccountFromLogin(account, "cloudflare");

      // First subscriber reads and accepts the live narrowed grants in memory.
      const subA = makeFakeSubscriber();
      const leaseA = await user.subscribeConnectedAccounts(subA.subscriber);
      let leaseB: Awaited<ReturnType<UserInternals["subscribeConnectedAccounts"]>> | undefined;
      try {
        expect(subA.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);

        // Second subscriber hits a transient getResourceGrants() failure; it must use the
        // accepted narrowed snapshot rather than reverting to stale stored broader grants.
        await account.failNextResourceGrants();
        const subB = makeFakeSubscriber();
        leaseB = await user.subscribeConnectedAccounts(subB.subscriber);
        expect(subB.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        leaseA[Symbol.dispose]();
        leaseB?.[Symbol.dispose]();
      }
    });
  });

  it("settles initial readiness and drops stale fallback when getSupportedResources fails after an ensureAccountResources push", async () => {
    const { id, inDo } = freshUser();
    const staleBroaderGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const narrowedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-supported-resources-fail-after-push`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...staleBroaderGrants,
          },
          resourceGrants: staleBroaderGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      // Hold the initial subscription's getSupportedResources() before inFlightGrantSeq is set.
      await account.holdNextSupportedResources();
      const sub = makeFakeSubscriber();
      const leasePromise = user.subscribeConnectedAccounts(sub.subscriber);
      let lease: Awaited<typeof leasePromise> | undefined;
      try {
        await account.waitNextSupportedResourcesEntered();

        // While initial getSupportedResources() is still pending, narrow grants and push via
        // ensureAccountResources(). Readiness must settle without waiting for the stuck initial read.
        await account.setResourceGrants(narrowedGrants);
        expect(await user.ensureAccountResources(accountId, [])).toBeNull();
        lease = await leasePromise;
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
        const deliveriesAfterPush = sub.added.length;

        // Now fail the original getSupportedResources(); the subscriber must not overwrite the
        // delivered narrowed grants with stale KV grants.
        await account.releaseHeldSupportedResources(true);
        await account.calls();
        await Promise.resolve();
        expect(sub.added).toHaveLength(deliveriesAfterPush);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        await account.releaseHeldSupportedResources(false);
        lease?.[Symbol.dispose]();
      }
    });
  });

  it("delivers initial readiness from an ensureAccountResources push while getSupportedResources is still pending", async () => {
    const { id, inDo } = freshUser();
    const staleGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const narrowedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-push-before-inflight-grant-seq`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...staleGrants,
          },
          resourceGrants: staleGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      await account.holdNextSupportedResources();
      const sub = makeFakeSubscriber();
      const leasePromise = user.subscribeConnectedAccounts(sub.subscriber);
      let lease: Awaited<typeof leasePromise> | undefined;
      try {
        await account.waitNextSupportedResourcesEntered();

        // Push narrowed grants while the initial task is still blocked in getSupportedResources().
        await account.setResourceGrants(narrowedGrants);
        expect(await user.ensureAccountResources(accountId, [])).toBeNull();
        lease = await leasePromise;
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);

        // Release the initial getSupportedResources() cleanly; subscriber still reflects narrowed grants.
        await account.releaseHeldSupportedResources(false);
        await account.calls();
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        await account.releaseHeldSupportedResources(false);
        lease?.[Symbol.dispose]();
      }
    });
  });

  it("drops a superseded account's getSupportedResources before it can overwrite inFlightGrantSeq", async () => {
    const { id, inDo } = freshUser();
    const initialGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const pushedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };

    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const oldAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-replaced-old`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...initialGrants,
          },
          resourceGrants: initialGrants,
        },
      });
      const replacementAccount = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-replaced-new`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...initialGrants,
          },
          resourceGrants: initialGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(oldAccount, "cloudflare");

      await oldAccount.holdNextSupportedResources();
      const sub = makeFakeSubscriber();
      const leasePromise = user.subscribeConnectedAccounts(sub.subscriber);
      let lease: Awaited<typeof leasePromise> | undefined;
      try {
        await oldAccount.waitNextSupportedResourcesEntered();

        // Replace the account in place under the same id; hold the replacement's initial grant read
        // so initial readiness is still pending.
        await replacementAccount.holdNextResourceGrants();
        expect(await user.linkConnectedAccountFromLogin(replacementAccount, "cloudflare")).toBe(accountId);
        await replacementAccount.waitNextResourceGrantsEntered();

        // Start a newer grant push on the replacement, let ensureAccountResources' own catalog read
        // proceed, and pause the resulting subscriber notifyAdd before it checks inFlightGrantSeq.
        await replacementAccount.setResourceGrants(pushedGrants);
        await replacementAccount.holdNextSupportedResources();
        const ensurePromise = user.ensureAccountResources(accountId, []);
        await replacementAccount.waitNextSupportedResourcesEntered();
        await replacementAccount.holdNextSupportedResources();
        await replacementAccount.releaseHeldSupportedResources(false);
        expect(await ensurePromise).toBeNull();
        await replacementAccount.waitNextSupportedResourcesEntered();

        await oldAccount.releaseHeldSupportedResources(false);
        await oldAccount.calls();
        expect(await oldAccount.calls()).not.toContain("getResourceGrants");

        // Releasing the replacement push must settle ready() and the subscription lease without
        // waiting on the replacement's held initial getResourceGrants().
        await replacementAccount.releaseHeldSupportedResources(false);
        lease = await leasePromise;
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        await oldAccount.releaseHeldSupportedResources(false);
        await replacementAccount.releaseHeldSupportedResources(false);
        await replacementAccount.releaseHeldResourceGrants();
        lease?.[Symbol.dispose]();
      }
    });
  });

  it("does not settle initial readiness from an ensureAccountResources read that predates the subscription", async () => {
    const { id, inDo } = freshUser();
    const oldGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: ["https://dash.cloudflare.com/*/workers/services/view/*"],
      grantedResourceTypeIds: ["worker-observability"],
    };
    const narrowedGrants: AccountResourceGrants = {
      grantedResourceUrlPatterns: [],
      grantedResourceTypeIds: [],
    };
    await inDo(async (user) => {
      user.vendors.set("cloudflare", makeFakeVendor("Cloudflare"));
      const account = user.ctx.exports.FakeGatekeeperAccount({
        props: {
          name: `${id}-predating-ensure`,
          supportedResources: GRANTABLE_RESOURCES,
          description: {
            displayName: "Alice",
            uniqueName: "alice@example.com",
            avatar: { url: "" },
            ...oldGrants,
          },
          resourceGrants: oldGrants,
        },
      });
      const accountId = await user.linkConnectedAccountFromLogin(account, "cloudflare");

      // Start an ensure read before the subscription opens and pause its reply after it snapshots oldGrants.
      await account.holdNextResourceGrants();
      const ensurePromise = user.ensureAccountResources(accountId, []);
      await account.waitNextResourceGrantsEntered();

      // Narrow scopes, then open a subscription whose initial getSupportedResources() is still pending.
      await account.setResourceGrants(narrowedGrants);
      await account.holdNextSupportedResources();
      const sub = makeFakeSubscriber();
      const leasePromise = user.subscribeConnectedAccounts(sub.subscriber);
      let lease: Awaited<typeof leasePromise> | undefined;
      try {
        await account.waitNextSupportedResourcesEntered();
        await account.releaseHeldResourceGrants();
        expect(await ensurePromise).toBeNull();
        await account.calls();
        expect(sub.readyCount()).toBe(0);

        await account.releaseHeldSupportedResources(false);
        lease = await leasePromise;
        expect(sub.readyCount()).toBe(1);
        expect(sub.added.at(-1)?.description.grantedResourceTypeIds).toEqual([]);
      } finally {
        await account.releaseHeldResourceGrants();
        await account.releaseHeldSupportedResources(false);
        lease?.[Symbol.dispose]();
      }
    });
  });
});
