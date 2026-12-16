// Url ids: what an address names a workspace or a gadget by (see storage-schema/url-ids-kv.ts).
// The workspace's own are made by its storage migration or as it is set up, and it puts them in
// URL_IDS, which only points at it: the workspace decides what each opens.
// The opens run against real Overseer and User DOs.

import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";
import {
  OPEN_WORKSPACE_ERROR_CODES, getOpenWorkspaceErrorCode, isUrlId, type AiChatAuthorInfo,
  type WorkspaceMetadata,
} from "@gadgets/workshop-shared/api";
import type { OverseerDurableObject } from "../src/overseer.js";
import type { UserDurableObject } from "../src/user.js";
import { makeOverseerStorage, type GadgetRecord } from "../src/storage-schema/overseer-storage.js";
import {
  migrateToUrlIds, type OverseerMigrationHost,
} from "../src/storage-schema/overseer-migrations.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import { createWorkshopLogger } from "../src/observability.js";
import { makeMockStorage } from "./mock-storage.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
    URL_IDS: KVNamespace;
  }
}

describe("migrateToUrlIds", () => {
  it("gives the workspace and each gadget a url id of its own, which then finds the gadget", () => {
    let raw = makeMockStorage();
    let storage = makeOverseerStorage(raw);
    storage.version.put(12);
    // As stored before version 13: no urlId, and so no entry in the index.
    for (let id of [1, 2]) {
      storage.gadgets.put({
        type: "gadget", id, title: `Gadget ${id}`, created: new Date(), bindingName: `G${id}`,
        bindings: {},
      } as Omit<GadgetRecord, "urlId"> as GadgetRecord);
    }
    storage.gadgets.put({
      type: "worktree", id: 3, title: "Notes", created: new Date(), chatId: 1, baseCommit: "b",
      headCommit: "b", pinBase: "b",
    });
    // Only storage, transactions and logging are used by this synchronous migration.
    let host = {
      storage, ctx: {storage: raw}, logger: createWorkshopLogger("test.url-ids"),
    } as OverseerMigrationHost;

    migrateToUrlIds(host);

    expect(storage.version.get()).toBe(13);
    let urlIds = [
      storage.urlId.get(), ...[1, 2].map(id => (storage.gadgets.get(id) as GadgetRecord).urlId),
    ];
    for (let urlId of urlIds) expect(isUrlId(urlId)).toBe(true);
    expect(new Set(urlIds).size).toBe(3);
    expect(urlIds.slice(1).map(urlId => storage.gadgets.byUrlId.get(urlId)?.id)).toEqual([1, 2]);
    expect(storage.gadgets.get(3)).not.toHaveProperty("urlId");
    // None is in URL_IDS yet, which the workspace's alarm sees to, and its next open for its own.
    expect(storage.unpublishedUrlIds.get().toSorted()).toEqual(urlIds.toSorted());
  });
});

// A workspace its owner's account lists, not yet opened, and so not yet set up.
async function newWorkspace() {
  let profile: AiChatAuthorInfo = {type: "user", id: `owner-${crypto.randomUUID()}`, name: "Owner"};
  let owner = env.TEST_USER.getByName(profile.id);
  await runInDurableObject(owner, (_instance, ctx) => makeUserStorage(ctx.storage).profile.put(profile));
  let workspace = env.TEST_OVERSEER.newUniqueId();
  await owner.newWorkspace(workspace.toString(), "Plans");
  return {workspace, ownerId: owner.id.toString(), profileId: profile.id};
}

// Runs the alarm of `workspace` once the time its unwritten url ids wait for has come, which may
// be later than what else it is set for. False where none is set.
async function runAlarmWhenDue(workspace: DurableObjectId): Promise<boolean> {
  let stub = env.TEST_OVERSEER.get(workspace);
  let due = await runInDurableObject(stub, async (instance: OverseerDurableObject, ctx) =>
      await ctx.storage.getAlarm() === null ? null : instance["impl"].storage.urlIdsRetryAt.get());
  if (due === null) return false;
  vi.useFakeTimers({ toFake: ["Date"], now: Math.max(Date.now(), due) });
  try {
    return await runDurableObjectAlarm(stub);
  } finally {
    vi.useRealTimers();
  }
}

// Runs the alarm of the instance at hand as at `time`.
async function runAlarmAt(instance: OverseerDurableObject, time: number): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"], now: time });
  try {
    await instance.alarm();
  } finally {
    vi.useRealTimers();
  }
}

// Ends the instance of `workspace`, as an eviction or a deploy does: the next use starts another.
async function restart(workspace: DurableObjectId): Promise<void> {
  await expect(runInDurableObject(env.TEST_OVERSEER.get(workspace), (_instance, ctx) => ctx.abort("Restart")))
      .rejects.toThrow("Restart");
}

describe("a workspace's url ids", () => {
  it("are in URL_IDS once it has opened, as each gadget's is while the gadget lasts", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using client = await instance.open(ownerId, profileId, notifyClosed);

      let {id, urlId} = await client.getMetadata();
      expect(id).toBe(workspace.toString());
      expect(isUrlId(urlId!)).toBe(true);
      expect(await env.URL_IDS.get(urlId!)).toBe(id);
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([]);

      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      expect(isUrlId(gadget.urlId)).toBe(true);
      await vi.waitFor(async () => expect(await env.URL_IDS.get(gadget.urlId)).toBe(id));

      await impl.removeWorkpiece(gadget.id);
      await vi.waitFor(async () => expect(await env.URL_IDS.get(gadget.urlId)).toBeNull());
      expect(await env.URL_IDS.get(urlId!)).toBe(id);
    });
  });

  it("are written again by the next open after a write failed, the workspace's told to its sessions only then", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      let real = impl.env;
      impl.env = {...real, URL_IDS: {put: async () => { throw new Error("KV is down"); }}} as unknown as typeof real;
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      // The open goes ahead all the same, but is told no url id: an address by it would find
      // nothing.
      using first = await instance.open(ownerId, profileId, notifyClosed);
      let urlId = impl.storage.urlId.get();
      let told: (string | undefined)[] = [];
      using onMetadata = new NativeRpcStub((metadata: WorkspaceMetadata) => { told.push(metadata.urlId); });
      using _subscription = await first.subscribeToMetadata(onMetadata);
      expect((await first.getMetadata()).urlId).toBeUndefined();
      expect(await env.URL_IDS.get(urlId)).toBeNull();
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([urlId]);

      impl.env = real;
      using second = await instance.open(ownerId, profileId, notifyClosed);
      expect(await env.URL_IDS.get(urlId)).toBe(workspace.toString());
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([]);
      expect((await second.getMetadata()).urlId).toBe(urlId);
      // The session open since before is told too, so that its address can name the workspace
      // by it from then on.
      await vi.waitFor(() => expect(told).toEqual([undefined, urlId]));
    });
  });

  it("are written again by the alarm after a write failed, with no open, once each wait is over", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject, ctx) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using _client = await instance.open(ownerId, profileId, notifyClosed);

      // A gadget made while KV is down: a link to it finds nothing, so no open by it reaches the
      // workspace to put that right. Its first try is at once, and the alarm is set for the next.
      let real = impl.env;
      let puts: string[] = [];
      impl.env = {...real, URL_IDS: {put: async (key: string) => { puts.push(key); throw new Error("KV is down"); }}} as unknown as typeof real;
      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      await vi.waitFor(() => expect(puts).toEqual([gadget.urlId]));
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([gadget.urlId]);
      expect(await ctx.storage.getAlarm()).toBeLessThanOrEqual(impl.storage.urlIdsRetryAt.get());

      // An alarm that comes sooner, as for a chat's delivery, leaves the wait alone.
      await instance.alarm();
      expect(puts).toHaveLength(1);
      let due = impl.storage.urlIdsRetryAt.get();
      await runAlarmAt(instance, due);
      expect(puts).toHaveLength(2);
      expect(impl.storage.urlIdsRetries.get()).toBe(1);
      due = impl.storage.urlIdsRetryAt.get();

      // Another gadget made meanwhile is tried at once, alone: the first keeps its wait.
      let other = impl.createGadget("Sketch 2", "SKETCH_2", 7);
      await vi.waitFor(() => expect(puts).toHaveLength(3));
      expect(puts[2]).toBe(other.urlId);
      expect(impl.storage.urlIdsRetryAt.get()).toBe(due);
      expect(impl.storage.urlIdsRetries.get()).toBe(1);

      // The second wait is twice the first.
      await runAlarmAt(instance, due);
      expect(puts).toHaveLength(5);
      expect(impl.storage.urlIdsRetries.get()).toBe(2);
      expect(impl.storage.urlIdsRetryAt.get() - due).toBe(60_000);

      impl.env = real;
      await runAlarmAt(instance, impl.storage.urlIdsRetryAt.get());
      expect(await env.URL_IDS.get(gadget.urlId)).toBe(workspace.toString());
      expect(await env.URL_IDS.get(other.urlId)).toBe(workspace.toString());
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([]);
      expect(impl.storage.urlIdsRetries.get()).toBe(0);
    });
  });

  it("are written by the alarm of a workspace the storage migration has just given them, with no open", async () => {
    let {workspace, ownerId} = await newWorkspace();
    // A workspace set up before url ids, as its next instance finds it.
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), (instance: OverseerDurableObject) => {
      let {storage} = instance["impl"];
      storage.version.put(12);
      storage.ownerId.put(ownerId);
    });
    await restart(workspace);

    let urlId = await runInDurableObject(env.TEST_OVERSEER.get(workspace),
        (instance: OverseerDurableObject) => instance["impl"].storage.urlId.get());
    expect(isUrlId(urlId)).toBe(true);
    expect(await runAlarmWhenDue(workspace)).toBe(true);
    expect(await env.URL_IDS.get(urlId)).toBe(workspace.toString());
  });

  it("are not lost to a restart between a gadget's making and the write of its entry", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    let urlId = await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject, ctx) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using _client = await instance.open(ownerId, profileId, notifyClosed);
      // The write of its entry is still under way when the instance ends.
      impl.env = {...impl.env, URL_IDS: {put: () => new Promise(() => {})}} as unknown as typeof impl.env;
      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      // The alarm is set for it from the write that makes it, and stays set once whatever else
      // it was set for, as the listing's update, is done: nothing else would wake the workspace.
      await impl.deliverUserUpdates();
      let due = impl.storage.urlIdsRetryAt.get();
      expect(due).toBeGreaterThan(0);
      expect(await ctx.storage.getAlarm()).toBeLessThanOrEqual(due);
      return gadget.urlId;
    });
    await restart(workspace);

    expect(await env.URL_IDS.get(urlId)).toBeNull();
    expect(await runAlarmWhenDue(workspace)).toBe(true);
    expect(await env.URL_IDS.get(urlId)).toBe(workspace.toString());
  });

  it("hold up no open for a gadget's, and are each done with once written, whatever becomes of the others", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using _first = await instance.open(ownerId, profileId, notifyClosed);
      let urlId = impl.storage.urlId.get();
      // As the migration leaves them: the workspace's and two gadgets', all unwritten. One
      // gadget's write is slow, the other's fails.
      let slow = "e".repeat(32), refused = "f".repeat(32);
      impl.storage.unpublishedUrlIds.put([urlId, slow, refused]);
      impl.storage.urlIdsRetryAt.put(Date.now());
      let real = impl.env;
      let puts: string[] = [];
      let slowWrite = Promise.withResolvers<void>();
      impl.env = {...real, URL_IDS: {put: async (key: string, value: string) => {
        puts.push(key);
        if (key === slow) await slowWrite.promise;
        if (key === refused) throw new Error("KV refused this one");
        await real.URL_IDS.put(key, value);
      }}} as unknown as typeof real;

      // The alarm's round is under way, the slow write with it, when an open comes: it waits
      // for the workspace's own write alone, and is told it.
      let round = instance.alarm();
      await vi.waitFor(() => expect(puts).toEqual([urlId, slow, refused]));
      using client = await instance.open(ownerId, profileId, notifyClosed);
      expect((await client.getMetadata()).urlId).toBe(urlId);
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([slow, refused]);

      // Once the round is over, only the refused one is left.
      slowWrite.resolve();
      await round;
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([refused]);
      expect(impl.storage.urlIdsRetries.get()).toBe(1);

      // The next round writes only what is left.
      puts = [];
      await runAlarmAt(instance, impl.storage.urlIdsRetryAt.get());
      expect(puts).toEqual([refused]);
    });
  });

  it("are written a round to an alarm invocation, which a run held open by agents waits for not", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject, ctx) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using _client = await instance.open(ownerId, profileId, notifyClosed);

      // Many gadgets' entries unwritten, as a storage migration leaves a large workspace once
      // its own is written, while an agent's turn holds the alarm's run open.
      let gadgetUrlIds = Array.from({length: 250}, (_, index) => index.toString(16).padStart(32, "0"));
      impl.storage.unpublishedUrlIds.put(gadgetUrlIds);
      impl.storage.urlIdsRetryAt.put(Date.now());
      let agents = Promise.withResolvers<void>();
      impl.waitForAllAgentsToComplete = () => agents.promise;
      let real = impl.env;
      let puts = 0;
      impl.env = {...real, URL_IDS: {put: async (key: string, value: string) => {
        puts++;
        await real.URL_IDS.put(key, value);
      }}} as unknown as typeof real;

      // Each invocation writes a round, then hands off to the next, set for at once.
      await instance.alarm();
      expect(puts).toBe(100);
      expect(impl.storage.unpublishedUrlIds.get()).toEqual(gadgetUrlIds.slice(100));
      expect(await ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now());
      await instance.alarm();
      // The last round leaves nothing to hand off for, so that invocation holds the run open.
      let last = instance.alarm();
      await vi.waitFor(() => expect(impl.storage.unpublishedUrlIds.get()).toEqual([]));
      expect(puts).toBe(250);
      expect(await env.URL_IDS.get(gadgetUrlIds[249]!)).toBe(workspace.toString());
      agents.resolve();
      await last;
    });
  });

  it("leave a failure's wait to no gadget made after the one it was for is deleted", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using _client = await instance.open(ownerId, profileId, notifyClosed);
      let puts = 0;
      impl.env = {...impl.env, URL_IDS: {
        put: async () => { puts++; throw new Error("KV is down"); },
        delete: async () => {},
      }} as unknown as typeof impl.env;

      // Three rounds in a row fail for one gadget, each waiting longer than the last.
      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      await vi.waitFor(() => expect(puts).toBe(1));
      for (let retries = 1; retries <= 3; retries++) {
        await runAlarmAt(instance, impl.storage.urlIdsRetryAt.get());
        expect(impl.storage.urlIdsRetries.get()).toBe(retries);
      }
      await impl.removeWorkpiece(gadget.id);
      expect(impl.storage.urlIdsRetries.get()).toBe(0);
      expect(impl.storage.urlIdsRetryAt.get()).toBe(0);

      // The next gadget's first failed round waits as a first does.
      impl.createGadget("Sketch", "SKETCH", 7);
      await vi.waitFor(() => expect(puts).toBe(5));
      let due = impl.storage.urlIdsRetryAt.get();
      expect(due).toBeLessThanOrEqual(Date.now() + 1_000);
      await runAlarmAt(instance, due);
      expect(impl.storage.urlIdsRetries.get()).toBe(1);
      expect(impl.storage.urlIdsRetryAt.get() - due).toBe(30_000);
    });
  });

  it("keep a failure's wait across a restart, whatever else the alarm is set for", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    let {urlId, due} = await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using _client = await instance.open(ownerId, profileId, notifyClosed);
      let puts = 0;
      impl.env = {...impl.env, URL_IDS: {put: async () => { puts++; throw new Error("KV is down"); }}} as unknown as typeof impl.env;
      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      await vi.waitFor(() => expect(puts).toBe(1));
      await runAlarmAt(instance, impl.storage.urlIdsRetryAt.get());
      expect(impl.storage.urlIdsRetries.get()).toBe(1);
      return {urlId: gadget.urlId, due: impl.storage.urlIdsRetryAt.get()};
    });
    expect(due).toBeGreaterThan(Date.now() + 20_000);
    await restart(workspace);

    // The new instance, with KV back, is woken sooner for something else: it leaves the wait be.
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject) => {
      expect(instance["impl"].storage.urlIdsRetryAt.get()).toBe(due);
      await instance.alarm();
    });
    expect(await env.URL_IDS.get(urlId)).toBeNull();

    expect(await runAlarmWhenDue(workspace)).toBe(true);
    expect(await env.URL_IDS.get(urlId)).toBe(workspace.toString());
  });

  it("refuse an open that was waiting for them when the workspace was deleted", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      let real = impl.env;
      let writing = Promise.withResolvers<void>(), written = Promise.withResolvers<void>();
      impl.env = {...real, URL_IDS: {
        put: async () => { writing.resolve(); await written.promise; },
        delete: async () => {},
      }} as unknown as typeof real;
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      let opening = instance.open(ownerId, profileId, notifyClosed)
          .then(() => null, (error: unknown) => error);
      await writing.promise;
      impl.beginDeletion(new Set());
      written.resolve();
      expect(getOpenWorkspaceErrorCode(await opening)).toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    });
  });

  it("open the workspace only by the one it goes by, and tell it to no session that only uses a gadget", async () => {
    let {workspace, ownerId, profileId} = await newWorkspace();
    await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject) => {
      let impl = instance["impl"];
      impl.ensureAmbientCapsules = async () => {};
      impl.syncDirectory = () => {};
      using notifyClosed = new NativeRpcStub<() => void>(() => {});
      using client = await instance.open(ownerId, profileId, notifyClosed);
      let {urlId} = await client.getMetadata();

      using byUrlId = await instance.open(
          ownerId, profileId, notifyClosed, undefined, undefined, {workspace: urlId!});
      expect(await byUrlId.getMetadata()).toMatchObject({id: workspace.toString(), urlId});

      // An entry of URL_IDS that leads here for a url id the workspace doesn't go by, as one
      // left behind would, or one of its gadgets', which names no workspace.
      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      for (let other of ["0".repeat(32), gadget.urlId]) {
        let refusal = await instance.open(
            ownerId, profileId, notifyClosed, undefined, undefined, {workspace: other})
            .then(() => null, (error: unknown) => error);
        expect(getOpenWorkspaceErrorCode(refusal)).toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
      }

      using byGadget = await instance.open(
          ownerId, profileId, notifyClosed, undefined, undefined, {gadget: gadget.urlId});
      let scoped = await byGadget.getMetadata();
      expect(scoped).toMatchObject({id: workspace.toString(), role: "use"});
      expect(scoped).not.toHaveProperty("urlId");
    });
  });
});
