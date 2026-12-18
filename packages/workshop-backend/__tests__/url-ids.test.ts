// Url ids: what an address names a workspace or a gadget by (see storage-schema/url-ids-kv.ts).
// The workspace's own are made by its storage migration or as it is set up, and it puts them in
// URL_IDS, which only points at it: the workspace decides what each opens.
// The opens run against real Overseer and User DOs.

import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, it, expect, vi } from "vitest";
import {
  OPEN_WORKSPACE_ERROR_CODES, getOpenWorkspaceErrorCode, isUrlId, type AiChatAuthorInfo,
  type Overseer, type WorkspaceMetadata,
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
    // None is in URL_IDS yet, which the workspace sees to once it has started.
    expect(storage.unpublishedUrlIds.get().toSorted()).toEqual(urlIds.toSorted());
  });
});

// A workspace its owner's account lists, not yet opened, and so not yet set up.
type NewWorkspace = {workspace: DurableObjectId, ownerId: string, profileId: string};
async function newWorkspace(): Promise<NewWorkspace> {
  let profile: AiChatAuthorInfo = {type: "user", id: `owner-${crypto.randomUUID()}`, name: "Owner"};
  let owner = env.TEST_USER.getByName(profile.id);
  await runInDurableObject(owner, (_instance, ctx) => makeUserStorage(ctx.storage).profile.put(profile));
  let workspace = env.TEST_OVERSEER.newUniqueId();
  await owner.newWorkspace(workspace.toString(), "Plans");
  return {workspace, ownerId: owner.id.toString(), profileId: profile.id};
}

// Runs `test` in the instance of a workspace (a new one, unless `made`), with what an open
// reaches outside it left out. `open` opens it as its owner, by its id or as `named`.
async function inWorkspace<T>(
    test: (instance: OverseerDurableObject, ctx: DurableObjectState,
        open: (named?: {workspace: string}) => Promise<Overseer>) => Promise<T>,
    made?: NewWorkspace): Promise<T> {
  let {workspace, ownerId, profileId} = made ?? await newWorkspace();
  return await runInDurableObject(env.TEST_OVERSEER.get(workspace), async (instance: OverseerDurableObject, ctx) => {
    let impl = instance["impl"];
    impl.ensureAmbientCapsules = async () => {};
    impl.syncDirectory = () => {};
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    return await test(instance, ctx, named =>
        instance.open(ownerId, profileId, notifyClosed, undefined, undefined, named));
  });
}

// Ends the instance of `workspace`, as an eviction or a deploy does: the next use starts another.
async function restart(workspace: DurableObjectId): Promise<void> {
  await expect(runInDurableObject(env.TEST_OVERSEER.get(workspace), (_instance, ctx) => ctx.abort("Restart")))
      .rejects.toThrow("Restart");
}

describe("a workspace's url ids", () => {
  it("are in URL_IDS soon after each is made, a gadget's while the gadget lasts", async () => {
    await inWorkspace(async (instance, ctx, open) => {
      let impl = instance["impl"];
      let id = ctx.id.toString();
      using client = await open();

      let urlId = impl.storage.urlId.get();
      expect(isUrlId(urlId)).toBe(true);
      await vi.waitFor(() => expect(impl.storage.unpublishedUrlIds.get()).toEqual([]));
      expect(await env.URL_IDS.get(urlId)).toBe(id);
      expect(await client.getMetadata()).toMatchObject({id, urlId});

      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      expect(isUrlId(gadget.urlId)).toBe(true);
      await vi.waitFor(async () => expect(await env.URL_IDS.get(gadget.urlId)).toBe(id));

      await impl.removeWorkpiece(gadget.id);
      await vi.waitFor(async () => expect(await env.URL_IDS.get(gadget.urlId)).toBeNull());
      expect(await env.URL_IDS.get(urlId)).toBe(id);
    });
  });

  it("are written again by the alarm after a write failed, the workspace's told to its sessions only then", async () => {
    await inWorkspace(async (instance, ctx, open) => {
      let impl = instance["impl"];
      let real = impl.env;
      let puts = 0;
      impl.env = {...real, URL_IDS: {put: async () => { puts++; throw new Error("KV is down"); }}} as unknown as typeof real;
      // The open goes ahead all the same, but is told no url id: an address by it would find
      // nothing.
      using client = await open();
      let urlId = impl.storage.urlId.get();
      let told: (string | undefined)[] = [];
      using onMetadata = new NativeRpcStub((metadata: WorkspaceMetadata) => { told.push(metadata.urlId); });
      using _subscription = await client.subscribeToMetadata(onMetadata);
      await vi.waitFor(() => expect(puts).toBe(1));
      expect((await client.getMetadata()).urlId).toBeUndefined();
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([urlId]);

      // No open by it can reach the workspace to put that right: the alarm is set to.
      await vi.waitFor(async () => expect(await ctx.storage.getAlarm()).not.toBeNull());
      expect(await ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 30_000);
      impl.env = real;
      await instance.alarm();
      expect(await env.URL_IDS.get(urlId)).toBe(ctx.id.toString());
      expect(impl.storage.unpublishedUrlIds.get()).toEqual([]);
      // The session open since before is told, so that its address can name the workspace by it
      // from then on.
      await vi.waitFor(() => expect(told).toEqual([undefined, urlId]));
    });
  });

  it("are written by a workspace the storage migration has just given them, with no open", async () => {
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
    await vi.waitFor(async () => expect(await env.URL_IDS.get(urlId)).toBe(workspace.toString()));
  });

  it("are not lost to a restart between a gadget's making and the write of its entry", async () => {
    let made = await newWorkspace();
    let urlId = await inWorkspace(async (instance, ctx, open) => {
      let impl = instance["impl"];
      using _client = await open();
      await vi.waitFor(() => expect(impl.storage.unpublishedUrlIds.get()).toEqual([]));
      // The write of its entry is still under way when the instance ends.
      impl.env = {...impl.env, URL_IDS: {put: () => new Promise(() => {})}} as unknown as typeof impl.env;
      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      // The alarm is set for it from the write that makes it, and stays set once whatever else
      // it was set for, as the listing's update, is done: nothing else would wake the workspace.
      expect(await ctx.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 1_000);
      await impl.deliverUserUpdates();
      expect(await ctx.storage.getAlarm()).not.toBeNull();
      return gadget.urlId;
    }, made);
    await restart(made.workspace);

    expect(await env.URL_IDS.get(urlId)).toBeNull();
    expect(await runDurableObjectAlarm(env.TEST_OVERSEER.get(made.workspace))).toBe(true);
    await vi.waitFor(async () => expect(await env.URL_IDS.get(urlId)).toBe(made.workspace.toString()));
  });

  it("leave no entry for a gadget deleted while its own was being written", async () => {
    await inWorkspace(async (instance, _ctx, open) => {
      let impl = instance["impl"];
      using _client = await open();
      await vi.waitFor(() => expect(impl.storage.unpublishedUrlIds.get()).toEqual([]));
      let real = impl.env;
      let writing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      impl.env = {...real, URL_IDS: {
        put: async (key: string, value: string) => {
          writing.resolve();
          await release.promise;
          await real.URL_IDS.put(key, value);
        },
        delete: async (key: string) => await real.URL_IDS.delete(key),
      }} as unknown as typeof real;

      let gadget = impl.createGadget("Sketch", "SKETCH", 7);
      await writing.promise;
      await impl.removeWorkpiece(gadget.id);
      release.resolve();
      // The write lands, and only then is its entry taken out.
      await impl.publishUrlIds();
      await vi.waitFor(async () => expect(await env.URL_IDS.get(gadget.urlId)).toBeNull());
    });
  });

  it("hold up no deletion of the workspace while a write of them never ends", async () => {
    await inWorkspace(async (instance, _ctx, open) => {
      let impl = instance["impl"];
      using client = await open();
      await vi.waitFor(() => expect(impl.storage.unpublishedUrlIds.get()).toEqual([]));
      let writing = Promise.withResolvers<void>();
      impl.env = {...impl.env, URL_IDS: {
        put: () => { writing.resolve(); return new Promise(() => {}); },
        delete: () => new Promise(() => {}),
      }} as unknown as typeof impl.env;
      impl.createGadget("Sketch", "SKETCH", 7);
      await writing.promise;

      await client.deleteSelf();
      expect(impl.ownerId).toBeUndefined();
      expect(Array.from(impl.storage.gadgets.list())).toEqual([]);
    });
  });

  it("open the workspace only by the one it goes by", async () => {
    await inWorkspace(async (_instance, _ctx, open) => {
      using _client = await open();
      // An entry of URL_IDS that leads here for a url id the workspace doesn't go by, as one
      // left behind would.
      let refusal = await open({workspace: "0".repeat(22)}).then(() => null, (error: unknown) => error);
      expect(getOpenWorkspaceErrorCode(refusal)).toBe(OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound);
    });
  });
});
