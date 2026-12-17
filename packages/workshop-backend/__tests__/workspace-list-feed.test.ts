// The user's workspace list is served live from their User DO through subscribeToWorkspaces():
// their own marks on a workspace (pin, mute) reach their own feed alone, and a rename in a shared
// workspace is mirrored by its Overseer into each collaborator's listing.
// Runs against real Overseer and User DOs.

import { env, RpcStub as NativeRpcStub } from "cloudflare:workers";
import { runInDurableObject } from "cloudflare:test";
import { RpcStub, RpcTarget } from "capnweb";
import { expect, it, vi } from "vitest";
import type { AiChatAuthorInfo, WorkspaceMetadataWithTimestamps, WorkspacesSubscriber } from "@gadgets/workshop-shared/api";
import { MAX_LOOK_NAME_LENGTH } from "@gadgets/workshop-shared/api";
import { UserDurableObject } from "../src/user.js";
import { OverseerDurableObject } from "../src/overseer.js";
import { makeUserStorage } from "../src/storage-schema/user-storage.js";
import { OVERSEER_STORAGE_VERSION } from "../src/storage-schema/overseer-migrations.js";

declare module "cloudflare:workers" {
  interface ProvidedEnv {
    TEST_USER: DurableObjectNamespace<UserDurableObject>;
    TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  }
}

const withImpl = <T>(stub: DurableObjectStub<OverseerDurableObject>,
    fn: (impl: OverseerDurableObject["impl"]) => Promise<T> | T) =>
  runInDurableObject(env.TEST_OVERSEER.get(stub.id), instance => fn(instance.impl));

const newUser = async (name: string) => {
  const profile: AiChatAuthorInfo = {type: "user", id: `${name}-${crypto.randomUUID()}`, name};
  const user = env.TEST_USER.getByName(profile.id);
  await runInDurableObject(user, (_instance, ctx) => makeUserStorage(ctx.storage).profile.put(profile));
  return {user, profile};
};

// An owner's workspace, listed (no longer provisional), and shared with a builder who has opened it.
const setup = async () => {
  const {user: owner, profile: ownerProfile} = await newUser("owner");
  const {user: reader, profile: readerProfile} = await newUser("reader");
  const workspace = env.TEST_OVERSEER.getByName(crypto.randomUUID());
  const workspaceId = workspace.id.toString();
  await owner.newWorkspace(workspaceId, "Plans");
  await owner.setWorkspaceLastActive(workspaceId, new Date(), undefined);
  await withImpl(workspace, impl => {
    impl.storage.version.put(OVERSEER_STORAGE_VERSION);
    impl.storage.ownerId.put(owner.id.toString());
    impl.ownerId = owner.id.toString();
    impl.storage.title.put("Plans");
    impl.storage.collaborators.put({profile: readerProfile,
      addedBy: [{type: "user", sharer: ownerProfile.id, role: "build", created: new Date()}]});
  });
  await reader.recordSharedWorkspaceOpen(workspaceId, "Plans", ownerProfile, "build", []);
  return {owner, reader, workspace, workspaceId};
};

class ListUpdates extends RpcTarget implements WorkspacesSubscriber {
  readonly snapshots: WorkspaceMetadataWithTimestamps[][] = [];
  readonly updates: [string, WorkspaceMetadataWithTimestamps | null][] = [];
  async snapshot(workspaces: WorkspaceMetadataWithTimestamps[]) { this.snapshots.push(workspaces); }
  async updated(workspaceId: string, workspace: WorkspaceMetadataWithTimestamps | null) {
    this.updates.push([workspaceId, workspace]);
  }
}

const subscribed = async (user: DurableObjectStub<UserDurableObject>) => {
  const updates = new ListUpdates();
  const callback = new RpcStub(updates);
  const subscription = await user.subscribeToWorkspaces(callback);
  await vi.waitFor(() => expect(updates.snapshots).toHaveLength(1));
  return {updates, [Symbol.dispose]: () => { subscription[Symbol.dispose](); callback[Symbol.dispose](); }};
};

it("lists a workspace once it is no longer provisional, and mirrors the owner's rename to a collaborator", async () => {
  const {owner, reader, workspace, workspaceId} = await setup();
  using ownerFeed = await subscribed(owner);
  using readerFeed = await subscribed(reader);
  expect(readerFeed.updates.snapshots[0]).toMatchObject([{id: workspaceId, title: "Plans", role: "build"}]);

  const fresh = crypto.randomUUID();
  await owner.newWorkspace(fresh, "Untitled Workspace");
  expect(ownerFeed.updates.updates).toEqual([]);
  await owner.setWorkspaceLastActive(fresh, new Date(), undefined);
  await vi.waitFor(() => expect(ownerFeed.updates.updates).toMatchObject([[fresh, {id: fresh}]]));

  await withImpl(workspace, impl => impl.storage.title.put("Roadmap"));
  await vi.waitFor(() => expect(readerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, {id: workspaceId, title: "Roadmap"}]));
});

it("mirrors the workspace's rename and activity to its owner", async () => {
  const {owner, workspace, workspaceId} = await setup();
  using ownerFeed = await subscribed(owner);
  const lastActive = new Date(Date.now() + 60_000);
  await withImpl(workspace, impl => {
    impl.storage.totalCost.put(2.5);
    impl.storage.title.put("Roadmap");
    impl.bumpLastActive(lastActive);
  });
  await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, {id: workspaceId, title: "Roadmap"}]));
  await vi.waitFor(async () => expect(await owner.getWorkspace(workspaceId))
    .toMatchObject({title: "Roadmap", lastActive, totalCost: 2.5}));
});

it("mirrors a workspace's look, set by a client, to its owner and to a collaborator", async () => {
  const {owner, reader, workspace, workspaceId} = await setup();
  using readerFeed = await subscribed(reader);
  const look = {shape: "house", color: "teal"} as const;
  const ownerId = owner.id.toString(), ownerProfileId = (await owner.whoami()).id;
  await runInDurableObject(env.TEST_OVERSEER.get(workspace.id), async (instance: OverseerDurableObject) => {
    instance["impl"].ensureAmbientCapsules = async () => {};
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    using client = await instance.open(ownerId, ownerProfileId, notifyClosed);
    // Only what a look is made of is kept, whatever else a client sends with it.
    await client.setLook({...look, extra: new Map()} as typeof look);
    // A name is the client's to draw, so the server keeps any, only so long.
    await expect(client.setLook({shape: "x".repeat(MAX_LOOK_NAME_LENGTH + 1)})).rejects.toThrow("at most");
  });
  // The owner's list has it by the time setLook() returns, as it has a new title.
  expect((await owner.getWorkspace(workspaceId))?.look).toEqual(look);
  await vi.waitFor(() => expect(readerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, {id: workspaceId, look}]));
});

it("applies partial setLook patches, protects server-owned custom icons, and pins user shapes", async () => {
  const {owner, workspace, workspaceId} = await setup();
  const ownerId = owner.id.toString(), ownerProfileId = (await owner.whoami()).id;
  const custom = {
    layers: ["M1 1H31V29H1Z", "M5 8H27V27H5Z"],
    marks: "M12 16A4 4 0 1 0 20 16A4 4 0 1 0 12 16Z",
  };

  await runInDurableObject(env.TEST_OVERSEER.get(workspace.id), async (instance: OverseerDurableObject) => {
    instance["impl"].ensureAmbientCapsules = async () => {};
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    using client = await instance.open(ownerId, ownerProfileId, notifyClosed);

    // Selecting `"custom"` before the server has generated one fails; client cannot forge `custom`.
    await expect(client.setLook({shape: "custom"})).rejects.toThrow(/no custom icon/i);
    await client.setLook({color: "teal", custom} as Parameters<typeof client.setLook>[0]);
    expect(instance["impl"].storage.look.get()).toEqual({color: "teal"});
    // Choosing a colour alone does not pin the shape.
    expect(instance["impl"].storage.customIcon.get()).not.toBe("pinned");

    // Server publishes a custom icon while preserving the chosen colour.
    instance["impl"].storage.look.put({...instance["impl"].storage.look.get(), shape: "custom", custom});
    await client.setLook({color: "orange"});
    expect(instance["impl"].storage.look.get()).toEqual({shape: "custom", color: "orange", custom});

    // Switching to a preset keeps `custom` stored and pins the shape; user can switch back to custom.
    await client.setLook({shape: "house"});
    expect(instance["impl"].storage.look.get()).toEqual({shape: "house", color: "orange", custom});
    expect(instance["impl"].storage.customIcon.get()).toBe("pinned");
    await client.setLook({shape: "custom"});
    expect(instance["impl"].storage.look.get()).toEqual({shape: "custom", color: "orange", custom});
  });

  expect((await owner.getWorkspace(workspaceId))?.look).toEqual({shape: "custom", color: "orange", custom});
});

it("withholds prompt-derived custom artwork from use-only collaborators while keeping it for builders", async () => {
  const {owner, reader: builder, workspace, workspaceId} = await setup();
  const {user: viewer, profile: viewerProfile} = await newUser("viewer");
  const ownerProfile = await owner.whoami();
  const custom = {
    layers: ["M1 1H31V29H1Z", "M5 8H27V27H5Z"],
    marks: "M12 16A4 4 0 1 0 20 16A4 4 0 1 0 12 16Z",
  };

  await withImpl(workspace, impl => {
    impl.storage.gadgets.put({type: "gadget", id: 1, title: "App", created: new Date(0), bindingName: "G1", bindings: {}});
    impl.storage.collaborators.put({profile: viewerProfile,
      addedBy: [{type: "user", sharer: ownerProfile.id, role: "use", gadgetId: 1, created: new Date()}]});
  });
  await viewer.recordSharedWorkspaceOpen(workspaceId, "Plans", ownerProfile, "use", []);
  using viewerFeed = await subscribed(viewer);
  using builderFeed = await subscribed(builder);

  // When custom is active, builders receive it while use-only collaborators receive only the colour.
  await withImpl(workspace, impl => impl.storage.look.put({shape: "custom", color: "teal", custom}));
  await vi.waitFor(() => expect(builderFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, {look: {shape: "custom", color: "teal", custom}}]));
  await vi.waitFor(() => expect(viewerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, {look: {color: "teal"}}]));
  expect((await viewer.getWorkspace(workspaceId))?.look).toEqual({color: "teal"});

  // When switched to a preset shape, use-only collaborators get the preset without custom artwork,
  // while builders keep custom artwork so their picker can switch back.
  await withImpl(workspace, impl => impl.storage.look.put({shape: "rocket", color: "teal", custom}));
  await vi.waitFor(() => expect(viewerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, {look: {shape: "rocket", color: "teal"}}]));
  expect((await viewer.getWorkspace(workspaceId))?.look).toEqual({shape: "rocket", color: "teal"});
  await vi.waitFor(() => expect(builderFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, {look: {shape: "rocket", color: "teal", custom}}]));
});

it("keeps workspace icon generating ephemeral on the ordered listing stream without persisting it to SQLite", async () => {
  const {owner, workspaceId} = await setup();
  using ownerFeed = await subscribed(owner);
  const custom = { layers: ["M1 1H31V29H1Z", "M5 8H27V27H5Z"] };
  const rev = Number.MAX_SAFE_INTEGER - 2;

  // Start generating: feed receives generating: true while stored SQLite row has no generating flag.
  await owner.syncWorkspaceListing(workspaceId, { listingRev: rev, look: { generating: true } });
  await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, { look: { generating: true } }]));
  expect((await owner.getWorkspace(workspaceId))?.look).toBeUndefined();

  // Failure/cancel clears generating cleanly via empty look on the same ordered stream.
  await owner.syncWorkspaceListing(workspaceId, { listingRev: rev + 1, look: {} });
  await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1)?.[1]?.look).toBeUndefined());

  // Start again, then complete in one ordered listing update directly replacing generating with custom.
  await owner.syncWorkspaceListing(workspaceId, { listingRev: rev + 2, look: { generating: true } });
  await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, { look: { generating: true } }]));
  const countBeforeCustom = ownerFeed.updates.updates.length;
  await owner.syncWorkspaceListing(workspaceId, { listingRev: rev + 3, look: { shape: "custom", custom } });
  await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, { look: { shape: "custom", custom } }]));
  // Exactly one update delivered the transition (no intermediate default-folder frame).
  expect(ownerFeed.updates.updates.length).toBe(countBeforeCustom + 1);
  expect(ownerFeed.updates.updates.at(-1)?.[1]?.look?.generating).toBeUndefined();
  expect((await owner.getWorkspace(workspaceId))?.look).toEqual({ shape: "custom", custom });
});

it("notifies open subscribers when the workspace icon generating TTL expires, and preserves explicit clears after clock jumps", async () => {
  const {owner, workspaceId} = await setup();
  using ownerFeed = await subscribed(owner);
  const rev = Number.MAX_SAFE_INTEGER - 10;

  // 1. Timer expiry actively publishes a clearing update to already-open subscribers.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await owner.syncWorkspaceListing(workspaceId, { listingRev: rev, look: { generating: true } });
    await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1))
      .toMatchObject([workspaceId, { look: { generating: true } }]));

    await runInDurableObject(owner, () => vi.advanceTimersByTimeAsync(35_000));
    await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1)?.[1]?.look).toBeUndefined());
    expect((await owner.listWorkspaces()).find(w => w.id === workspaceId)?.look).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }

  // 2. If wall-clock Date jumps past the TTL before the timer fires, a late explicit clear still
  // notifies open subscribers because the feed tracks what it last sent rather than Date.now().
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    await owner.syncWorkspaceListing(workspaceId, { listingRev: rev + 1, look: { generating: true } });
    await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1))
      .toMatchObject([workspaceId, { look: { generating: true } }]));

    vi.setSystemTime(Date.now() + 60_000);
    await owner.syncWorkspaceListing(workspaceId, { listingRev: rev + 2, look: {} });
    await vi.waitFor(() => expect(ownerFeed.updates.updates.at(-1)?.[1]?.look).toBeUndefined());
  } finally {
    vi.useRealTimers();
  }
});



it("ignores activity from a listing older than one already taken", async () => {
  const {owner, workspaceId} = await setup();
  const newer = new Date(Date.now() + 60_000), older = new Date(Date.now() + 30_000);
  const rev = Number.MAX_SAFE_INTEGER;
  await owner.syncWorkspaceListing(workspaceId, {listingRev: rev, activity: {lastActive: newer, totalCost: 2}});
  await owner.syncWorkspaceListing(workspaceId, {listingRev: rev - 1, activity: {lastActive: older, totalCost: 1}});
  expect(await owner.getWorkspace(workspaceId)).toMatchObject({lastActive: newer, totalCost: 2});
});

it("keeps the owner's newer title when an older listing's arrives late", async () => {
  const {owner, workspaceId} = await setup();
  const rev = Number.MAX_SAFE_INTEGER;
  await owner.syncWorkspaceListing(workspaceId, {listingRev: rev, title: "Timeline"});
  await owner.syncWorkspaceListing(workspaceId, {listingRev: rev - 1, title: "Roadmap"});
  expect(await owner.listWorkspaces()).toMatchObject([{id: workspaceId, title: "Timeline"}]);
});

it("keeps a newer mirrored title when a shared-open write arrives late", async () => {
  const {owner, reader, workspace, workspaceId} = await setup();
  using readerFeed = await subscribed(reader);
  const olderRevision = await withImpl(workspace, impl => impl.storage.listingRev.get());
  await withImpl(workspace, impl => impl.storage.title.put("Roadmap"));
  await vi.waitFor(() => expect(readerFeed.updates.updates.at(-1))
    .toMatchObject([workspaceId, {title: "Roadmap"}]));

  await reader.recordSharedWorkspaceOpen(workspaceId, "Plans", await owner.whoami(), "build", [], olderRevision);
  // A delayed push of the older title is taken as already there.
  await reader.syncWorkspaceListing(workspaceId, {listingRev: 1, title: "Plans"});
  const [listing] = await reader.listWorkspaces();
  expect(listing).toMatchObject({id: workspaceId, title: "Roadmap"});
});

it("returns from a rename once the owner's list has the new title", async () => {
  const {owner, workspace} = await setup();
  const ownerId = owner.id.toString(), ownerProfileId = (await owner.whoami()).id;
  await runInDurableObject(env.TEST_OVERSEER.get(workspace.id), async (instance: OverseerDurableObject) => {
    const impl = instance["impl"];
    impl.ensureAmbientCapsules = async () => {};
    impl.syncDirectory = () => {};
    // The owner's User DO takes the new title only when let.
    const offered = Promise.withResolvers<void>(), taken = Promise.withResolvers<void>();
    const users = impl.users;
    impl.users = {
      idFromName: (name: string) => users.idFromName(name),
      idFromString: (id: string) => users.idFromString(id),
      get: (id: DurableObjectId) => id.toString() !== ownerId ? users.get(id) : new Proxy(users.get(id), {
        get: (target, key) => key !== "syncWorkspaceListing" ? Reflect.get(target, key)
          : async (...args: Parameters<UserDurableObject["syncWorkspaceListing"]>) => {
            if (args[1].title === "Roadmap") {
              offered.resolve();
              await taken.promise;
            }
            return target.syncWorkspaceListing(...args);
          },
      }),
    } as unknown as typeof users;
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    using client = await instance.open(ownerId, ownerProfileId, notifyClosed);
    let returned = false;
    const renaming = client.setTitle("Roadmap").then(() => { returned = true; });
    await offered.promise;
    expect(returned).toBe(false);
    taken.resolve();
    await renaming;
  });
  expect(await owner.listWorkspaces()).toMatchObject([{title: "Roadmap"}]);
});

it("returns from a rename without waiting on a collaborator whose account never answers", async () => {
  const {owner, reader, workspace} = await setup();
  const ownerId = owner.id.toString(), ownerProfileId = (await owner.whoami()).id;
  const readerId = reader.id.toString();
  await runInDurableObject(env.TEST_OVERSEER.get(workspace.id), async (instance: OverseerDurableObject) => {
    const impl = instance["impl"];
    impl.ensureAmbientCapsules = async () => {};
    impl.syncDirectory = () => {};
    const asked = Promise.withResolvers<void>();
    const users = impl.users;
    impl.users = {
      idFromName: (name: string) => users.idFromName(name),
      idFromString: (id: string) => users.idFromString(id),
      get: (id: DurableObjectId) => id.toString() !== readerId ? users.get(id) : new Proxy(users.get(id), {
        get: (target, key) => key !== "syncWorkspaceListing" ? Reflect.get(target, key)
          : () => { asked.resolve(); return new Promise(() => {}); },
      }),
    } as unknown as typeof users;
    using notifyClosed = new NativeRpcStub<() => void>(() => {});
    using client = await instance.open(ownerId, ownerProfileId, notifyClosed);
    await client.setTitle("Roadmap");
    await asked.promise;
    // The collaborator's send of "Roadmap" is still waiting when the owner renames again.
    const second = client.setTitle("Timeline").then(() => "returned");
    expect(await Promise.race([second, scheduler.wait(1_000).then(() => "waiting")])).toBe("returned");
  });
  expect(await owner.listWorkspaces()).toMatchObject([{title: "Timeline"}]);
});

it("sends the user's own pin and mute to their feed alone", async () => {
  const {owner, reader, workspaceId} = await setup();
  using ownerFeed = await subscribed(owner);
  using readerFeed = await subscribed(reader);
  const latest = () => ownerFeed.updates.updates.findLast(([updated]) => updated === workspaceId)?.[1];

  await owner.updatePinned(workspaceId, true);
  await owner.setWorkspaceNotificationMute(workspaceId, {indefinite: true});
  await vi.waitFor(() => expect(latest()).toMatchObject({pinned: true, notificationMute: {indefinite: true}}));

  await owner.updatePinned(workspaceId, false);
  await vi.waitFor(() => expect(latest()).toMatchObject({pinned: false}));

  // None of it is the collaborator's.
  expect(readerFeed.updates.updates).toEqual([]);
  expect((await reader.listWorkspaces())[0]).not.toHaveProperty("notificationMute");
});

it("says a workspace left the list when it is dismissed or deleted", async () => {
  const {owner, reader, workspaceId} = await setup();
  using ownerFeed = await subscribed(owner);
  using readerFeed = await subscribed(reader);

  await reader.forgetSharedWorkspace(workspaceId);
  await vi.waitFor(() => expect(readerFeed.updates.updates).toEqual([[workspaceId, null]]));

  await owner.workspaceRemoved(workspaceId);
  await vi.waitFor(() => expect(ownerFeed.updates.updates).toEqual([[workspaceId, null]]));
});
