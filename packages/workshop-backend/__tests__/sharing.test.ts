import { describe, it, expect, vi } from "vitest";
import * as fc from "fast-check";
import { PROPERTY_RUN_OPTIONS } from "@gadgets/scripts/property-runs";
import {
  SharingManager, SharingStorage, accessIncludesGadget, accessIncludesLiveGadget,
} from "../src/sharing.js";
import { makeOverseerStorage } from "../src/storage-schema/overseer-storage.js";
import {
  migrateToFrozenGadgetGrants, type OverseerMigrationHost,
} from "../src/storage-schema/overseer-migrations.js";
import { createWorkshopLogger } from "../src/observability.js";
import {
  AffectedCollaborator, AiChatAuthorInfo, PermissionEdge, CollaboratorRole, CollaboratorAccess,
  CollaboratorGrant, LinkAccess, ShareTarget, WorkpieceId, getOpenWorkspaceErrorCode,
  OPEN_WORKSPACE_ERROR_CODES,
} from "@gadgets/workshop-shared/api";
import { makeMockStorage } from "./mock-storage.js";

const OWNER = "owner@example.com";

// `gadgets` is the set of shareable gadget ids; tests may add or delete ids to model a gadget
// being published or deleted.
function makeManager(opts: {
  ownerInvitesOnly?: () => boolean;
  gadgets?: Iterable<WorkpieceId>;
} = {}) {
  let storage: SharingStorage = makeOverseerStorage(makeMockStorage());
  let gadgets = new Set<WorkpieceId>(opts.gadgets ?? [1, 2, 3]);
  let mgr = new SharingManager(
      storage, OWNER, opts.ownerInvitesOnly ?? (() => false), id => gadgets.has(id));
  return { storage, gadgets, mgr };
}

// A manager whose `ownerInvitesOnly` flag the test can flip at any point.
function makeManagerWithFlag() {
  let flags = { ownerInvitesOnly: false };
  return { flags, ...makeManager({ ownerInvitesOnly: () => flags.ownerInvitesOnly }) };
}

const BUILD: CollaboratorAccess = { role: "build" };
function only(...gadgetIds: WorkpieceId[]): CollaboratorAccess {
  return { role: "use", gadgetIds };
}
function withViews(gadgetIds: WorkpieceId[], viewOnly: WorkpieceId[]): CollaboratorAccess {
  return { role: "use", gadgetIds, viewOnly };
}
function view(gadgetId: WorkpieceId): CollaboratorGrant {
  return { gadgetId, mode: "view" };
}

function profile(id: string): AiChatAuthorInfo {
  return { type: "user", id, name: id };
}

// A user edge. Legacy `use` edges without a gadget are seeded only for the version 7 migration.
function userEdge(sharer: string, role: CollaboratorRole = "build", gadgetId?: WorkpieceId)
    : PermissionEdge {
  return { type: "user", sharer, created: new Date(), role, ...(gadgetId !== undefined ? { gadgetId } : {}) };
}

function gadgetEdge(sharer: string, gadgetId: WorkpieceId, mode?: "view"): PermissionEdge {
  return { ...userEdge(sharer, "use", gadgetId), ...(mode ? { mode } : {}) };
}

function keyEdge(keyId: string, role: CollaboratorRole = "build", gadgetId?: WorkpieceId)
    : PermissionEdge {
  return { type: "shareKey", keyId, created: new Date(), role, ...(gadgetId !== undefined ? { gadgetId } : {}) };
}

// A link edge, as a link policy records it: the workspace, or one gadget.
function linkEdge(gadgetId?: WorkpieceId, mode?: "view"): PermissionEdge {
  return gadgetId === undefined ? { type: "link", created: new Date(), role: "build" }
      : { type: "link", created: new Date(), role: "use", gadgetId, ...(mode ? { mode } : {}) };
}

function seedCollaborator(storage: SharingStorage, id: string, addedBy: PermissionEdge[]) {
  storage.collaborators.put({ profile: profile(id), addedBy });
}

// Seed a share link. A link is stored as its first key, so `linkId` is that key's hash -- which is
// what `shareKey` edges reference.
function seedLink(
    storage: SharingStorage, linkId: string, createdBy: string,
    role: CollaboratorRole = "build", gadgetId?: WorkpieceId, mode?: "view") {
  storage.shareKeys.put({
    id: linkId, created: new Date(), createdBy, role,
    ...(gadgetId !== undefined ? { gadgetId } : {}), ...(mode ? { mode } : {}),
  });
}

// Seed a link to several gadgets, as frozen by migrateToFrozenGadgetGrants().
function seedLinkToGadgets(
    storage: SharingStorage, linkId: string, createdBy: string, gadgetIds: WorkpieceId[]) {
  storage.shareKeys.put({ id: linkId, created: new Date(), createdBy, role: "use", gadgetIds });
}

// Read back a link record, asserting that the id names a link rather than one of its aliases.
function link(storage: SharingStorage, linkId: string) {
  let record = storage.shareKeys.get(linkId)!;
  if (record.alias !== undefined) throw new Error(`${linkId} is an alias, not a link`);
  return record;
}

// For newShareLinkKey(): a deployment that allows view grants.
async function allowViews(): Promise<void> {}

const owner = { profileId: OWNER, isOwner: true };
function collab(id: string) {
  return { profileId: id, isOwner: false };
}
function caller(id: string) {
  return { profileId: id, isOwner: id === OWNER };
}

// A raw key redeeming link `linkId`, copied by `copier` (who must be allowed to copy it).
async function copyKey(mgr: SharingManager, linkId: string, copier = owner): Promise<string> {
  return (await mgr.newShareLinkKey({ caller: copier, linkId, requireViewSharing: allowViews })).key;
}

// The fixed key that domain-separates share key hashes, as in src/sharing.ts.
const SHARE_KEY_HMAC_KEY = new Uint8Array([
  0x09, 0x2a, 0x64, 0x37, 0xae, 0x8a, 0xce, 0x43,
  0x03, 0x81, 0x17, 0xed, 0x5b, 0x0c, 0x4a, 0xca,
  0x82, 0x23, 0x41, 0x11, 0x0b, 0x28, 0x48, 0x8f,
  0x57, 0x53, 0x25, 0x2a, 0xda, 0xa0, 0xbf, 0xd7,
]);

// The storage id of a raw share key, derived as src/sharing.ts derives it (its hashShareKey is
// not exported).
async function hashShareKey(rawKey: string): Promise<string> {
  let hmacKey = await crypto.subtle.importKey(
      "raw", SHARE_KEY_HMAC_KEY, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, Uint8Array.fromHex(rawKey)))
      .toHex();
}

let nextRawKey = 1;

// A raw share key no other link has.
function newRawKey(): string {
  return (nextRawKey++).toString(16).padStart(32, "0");
}

// Seed a share link as it was made: under the hash of its original key, the one minted with it,
// which is returned. Any other key of the link is a copy (see copyKey).
async function seedLinkWithKey(
    storage: SharingStorage, createdBy: string,
    role: CollaboratorRole = "build", gadgetId?: WorkpieceId, mode?: "view")
    : Promise<{ key: string; linkId: string }> {
  let key = newRawKey();
  let linkId = await hashShareKey(key);
  seedLink(storage, linkId, createdBy, role, gadgetId, mode);
  return { key, linkId };
}

// A share link `createdBy` made granting `grant`, and its original key. No link can be made
// anymore, so its record is seeded as one was made.
function shareLink(storage: SharingStorage, grant: CollaboratorGrant, createdBy = OWNER)
    : Promise<{ key: string; linkId: string }> {
  return grant === "workspace" ? seedLinkWithKey(storage, createdBy)
      : seedLinkWithKey(storage, createdBy, "use", grant.gadgetId, grant.mode);
}

// A redeemable link to several gadgets, as frozen by migrateToFrozenGadgetGrants(), and its
// original key.
async function linkToGadgets(storage: SharingStorage, gadgetIds: WorkpieceId[])
    : Promise<{ key: string; linkId: string }> {
  let key = newRawKey();
  let linkId = await hashShareKey(key);
  seedLinkToGadgets(storage, linkId, OWNER, gadgetIds);
  return { key, linkId };
}

function redeem(mgr: SharingManager, rawKey: string, id: string) {
  return mgr.redeemShareKey({ rawKey, profileId: id, fetchProfile: async () => profile(id) });
}

function ids(list: { profile: AiChatAuthorInfo }[]): string[] {
  return list.map(x => x.profile.id).toSorted();
}

function byId<T extends { profile: AiChatAuthorInfo }>(list: T[]): T[] {
  return list.toSorted((x, y) => x.profile.id.localeCompare(y.profile.id));
}

function edgesOf(storage: SharingStorage, id: string): PermissionEdge[] {
  return storage.collaborators.get(id)!.addedBy;
}

function invite(mgr: SharingManager, id: string, grant: CollaboratorGrant, by = owner) {
  return mgr.addCollaborator({ caller: by, profile: profile(id), grant });
}

// Have `id` open `target`'s link, as the Overseer does at each open by anyone but the owner.
function admit(
    mgr: SharingManager, id: string, target: ShareTarget,
    fetchProfile: () => Promise<AiChatAuthorInfo> = async () => profile(id)) {
  return mgr.recordLinkAdmission({ target, profileId: id, fetchProfile });
}

function setPolicy(
    mgr: SharingManager, target: ShareTarget, access: LinkAccess | null,
    keepUsers: string[] | "everyone" = [], by = owner): AffectedCollaborator[] {
  return mgr.setLinkPolicy({ caller: by, target, access, keepUsers });
}

function revoke(mgr: SharingManager, by: { profileId: string; isOwner: boolean }, linkId: string,
                keepUsers: string[] | "everyone" = []) {
  return mgr.revokeShareLink({ caller: by, linkId, keepUsers });
}

function changeAccess(mgr: SharingManager, by: { profileId: string; isOwner: boolean },
                      profileId: string, gadgetId: WorkpieceId, mode: "use" | "view") {
  return mgr.changeCollaboratorAccess({ caller: by, profileId, gadgetId, mode });
}

describe("authorization", () => {
  it("getEffectiveAccess returns build for the owner", () => {
    let { mgr } = makeManager();
    expect(mgr.getEffectiveAccess(OWNER)).toEqual(BUILD);
  });

  it("getEffectiveAccess returns undefined for non-collaborators", () => {
    let { mgr } = makeManager();
    expect(mgr.getEffectiveAccess("nobody")).toBeUndefined();
  });

  it("getEffectiveAccess reflects the granted access", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "builder", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "one", [gadgetEdge(OWNER, 2)]);
    expect(mgr.getEffectiveAccess("builder")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("one")).toEqual(only(2));
  });

  it("treats an edge with no role, from before roles existed, as build", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [{ type: "user", sharer: OWNER, created: new Date() }]);
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
  });
});

describe("accessIncludesGadget", () => {
  it("includes every id for build access, else only the listed ones", () => {
    expect(accessIncludesGadget(BUILD, 99)).toBe(true);
    expect(accessIncludesGadget(only(1, 3), 3)).toBe(true);
    expect(accessIncludesGadget(only(1, 3), 2)).toBe(false);
  });

  it("counts a view-only gadget as included but not live", () => {
    let access = withViews([1, 2], [2]);
    expect(accessIncludesGadget(access, 2)).toBe(true);
    expect(accessIncludesLiveGadget(access, 2)).toBe(false);
    expect(accessIncludesLiveGadget(access, 1)).toBe(true);
    expect(accessIncludesLiveGadget(BUILD, 7)).toBe(true);
  });
});

describe("redeemShareKey", () => {
  it("creates a new collaborator (fetching profile) when the key is valid", async () => {
    let { storage, mgr } = makeManager();
    let { key } = await shareLink(storage, "workspace");

    let fetched = 0;
    await mgr.redeemShareKey({
      rawKey: key,
      profileId: "newbie",
      fetchProfile: async () => { fetched++; return profile("newbie"); },
    });

    expect(fetched).toBe(1);
    expect(edgesOf(storage, "newbie"))
        .toEqual([expect.objectContaining({ type: "shareKey", role: "build" })]);
    expect(mgr.getEffectiveAccess("newbie")).toEqual(BUILD);
  });

  it("stamps a gadget link's edge with its gadget and grants exactly that gadget", async () => {
    let { storage, mgr } = makeManager();
    let { key, linkId } = await shareLink(storage, { gadgetId: 2 });

    await redeem(mgr, key, "a");

    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({ type: "shareKey", keyId: linkId, role: "use", gadgetId: 2 }),
    ]);
    let access = mgr.getEffectiveAccess("a")!;
    expect(access).toEqual(only(2));
    expect(accessIncludesGadget(access, 1)).toBe(false);
    expect(accessIncludesGadget(access, 3)).toBe(false);
  });

  it("adds a key edge to an existing collaborator without fetching the profile", async () => {
    let { storage, mgr } = makeManager();
    let { key } = await shareLink(storage, { gadgetId: 2 });
    seedCollaborator(storage, "a", [gadgetEdge(OWNER, 1)]);

    let fetched = 0;
    await mgr.redeemShareKey({
      rawKey: key, profileId: "a",
      fetchProfile: async () => { fetched++; return profile("a"); },
    });

    expect(fetched).toBe(0);
    expect(edgesOf(storage, "a")).toHaveLength(2);
    // The link's gadget joins the one already granted.
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
  });

  it("does not duplicate an edge for the same key", async () => {
    let { storage, mgr } = makeManager();
    let { key } = await shareLink(storage, "workspace");

    await redeem(mgr, key, "a");
    await redeem(mgr, key, "a");

    expect(edgesOf(storage, "a")).toHaveLength(1);
  });

  it("is a no-op for an unknown key", async () => {
    let { storage, mgr } = makeManager();
    // A syntactically-valid raw key (hex) that was never created.
    expect(await redeem(mgr, "00112233445566778899aabbccddeeff", "a")).toBe("unknown");
    expect(storage.collaborators.get("a")).toBeUndefined();
  });

  it("gives a newcomer one edge per shareable gadget of a link to several, and just those",
      async () => {
    let { storage, gadgets, mgr } = makeManager();
    // Gadget 9 was deleted after the link was frozen.
    let { key, linkId } = await linkToGadgets(storage, [1, 3, 9]);

    await redeem(mgr, key, "newbie");

    expect(edgesOf(storage, "newbie")).toEqual([
      expect.objectContaining({ type: "shareKey", keyId: linkId, role: "use", gadgetId: 1 }),
      expect.objectContaining({ type: "shareKey", keyId: linkId, role: "use", gadgetId: 3 }),
    ]);
    // A gadget published later is not among them.
    gadgets.add(42);
    expect(mgr.getEffectiveAccess("newbie")).toEqual(only(1, 3));
  });

  it("restores only the gadgets removed when a link to several is redeemed again", async () => {
    let { storage, mgr } = makeManager();
    let { key } = await linkToGadgets(storage, [1, 3]);

    await redeem(mgr, key, "a");
    mgr.removeCollaborator(owner, "a", [], 3);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));

    await redeem(mgr, key, "a");
    expect(edgesOf(storage, "a")).toHaveLength(2);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 3));
  });

  it("treats a link to a gadget that can no longer be shared as granting nothing", async () => {
    let { storage, gadgets, mgr } = makeManager();
    let { key, linkId } = await shareLink(storage, { gadgetId: 2 });
    seedCollaborator(storage, "a", [keyEdge(linkId, "use", 2)]);
    gadgets.delete(2);

    expect(await redeem(mgr, key, "b")).toBe("unshareable");

    expect(storage.collaborators.get("b")).toBeUndefined();
    // The existing recipient's grant confers nothing either, and its edge is not rewritten.
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
    expect(edgesOf(storage, "a")).toHaveLength(1);
  });

  it("keeps the edges another open of theirs wrote while their profile was fetched", async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 2 }, "use");
    let { key } = await shareLink(storage, { gadgetId: 1 });

    expect(await mgr.redeemShareKey({ rawKey: key, profileId: "a", fetchProfile: async () => {
      // A plain-link open of theirs completes during the fetch, making them a collaborator.
      expect(await admit(mgr, "a", { gadgetId: 2 })).toBe(true);
      return profile("a");
    } })).toBeUndefined();

    expect(edgesOf(storage, "a").map(edge => [edge.type, edge.gadgetId]))
        .toEqual([["link", 2], ["shareKey", 1]]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
  });
});

describe("addCollaborator", () => {
  it("adds a new collaborator with a user edge from the caller", () => {
    let { storage, mgr } = makeManager();
    let info = mgr.addCollaborator({ caller: owner, profile: profile("a"), grant: "workspace", note: "hi" });
    expect(info.addedBy).toEqual([
      expect.objectContaining({ type: "user", sharer: OWNER, role: "build", note: "hi" }),
    ]);
    expect(info.access).toEqual(BUILD);
    expect(storage.collaborators.get("a")).toBeDefined();
  });

  it("records a gadget grant as an edge to that one gadget", () => {
    let { mgr } = makeManager();
    let info = invite(mgr, "a", { gadgetId: 1 });
    expect(info.addedBy).toEqual([
      expect.objectContaining({ type: "user", sharer: OWNER, role: "use", gadgetId: 1 }),
    ]);
    expect(info.access).toEqual(only(1));
  });

  it("refuses to add the owner", () => {
    let { mgr } = makeManager();
    expect(() => invite(mgr, OWNER, "workspace")).toThrow(/owner/);
  });

  it("refuses a grant of a gadget that cannot be shared", () => {
    let { storage, mgr } = makeManager();
    expect(() => invite(mgr, "a", { gadgetId: 9 })).toThrow("No such gadget: 9");
    expect(storage.collaborators.get("a")).toBeUndefined();
  });

  it("forbids sharing by a caller without build, even a gadget they hold", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [gadgetEdge(OWNER, 1)]);
    for (let grant of ["workspace", { gadgetId: 1 }, { gadgetId: 2 }] as const) {
      expect(() => invite(mgr, "b", grant, collab("a")))
          .toThrow("You do not have permission to share this workspace.");
    }
    expect(storage.collaborators.get("b")).toBeUndefined();
  });

  it("adds a second edge from a different sharer but dedups the same grant from one sharer", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "b", "workspace");
    invite(mgr, "a", "workspace");
    invite(mgr, "a", "workspace", collab("b"));
    mgr.addCollaborator({ caller: owner, profile: profile("a"), grant: "workspace", note: "again" });
    expect(edgesOf(storage, "a")).toHaveLength(2);
    // Re-granting only updates the note.
    expect(edgesOf(storage, "a")).toContainEqual(
        expect.objectContaining({ sharer: OWNER, role: "build", note: "again" }));
  });

  it("keeps independent grants of different gadgets from one sharer, and unions them", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    let info = invite(mgr, "a", { gadgetId: 2 });
    expect(info.access).toEqual(only(1, 2));
    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({ sharer: OWNER, role: "use", gadgetId: 1 }),
      expect.objectContaining({ sharer: OWNER, role: "use", gadgetId: 2 }),
    ]);

    // A build grant from the same sharer covers them.
    invite(mgr, "a", "workspace");
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);

    // Re-granting a gadget that build covers narrows nothing.
    mgr.addCollaborator({ caller: owner, profile: profile("a"), grant: { gadgetId: 1 }, note: "n" });
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
  });

  it("never narrows a live gadget grant to a view, but widens a view grant in place", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    let info = mgr.addCollaborator({ caller: owner, profile: profile("a"), grant: view(1), note: "n" });
    expect(info.access).toEqual(only(1));
    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({ role: "use", gadgetId: 1, note: "n" }),
    ]);
    expect(edgesOf(storage, "a")[0]).not.toHaveProperty("mode");

    info = mgr.addCollaborator({ caller: owner, profile: profile("b"), grant: view(1), note: "s" });
    expect(info.access).toEqual(withViews([1], [1]));
    info = invite(mgr, "b", { gadgetId: 1 });
    expect(info.access).toEqual(only(1));
    expect(edgesOf(storage, "b")).toEqual([
      expect.objectContaining({ role: "use", gadgetId: 1, note: "s" }),
    ]);
    expect(edgesOf(storage, "b")[0]).not.toHaveProperty("mode");
  });

  it("adds a user edge beside a link edge, leaving the link edge alone", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [linkEdge(1, "view")]);
    invite(mgr, "a", { gadgetId: 1 });
    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({ type: "link", gadgetId: 1, mode: "view" }),
      expect.objectContaining({ type: "user", sharer: OWNER, gadgetId: 1 }),
    ]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });
});

describe("changeCollaboratorAccess", () => {
  it("lets the owner narrow every edge of the gadget to a view in place, keeping who gave each",
      () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    setPolicy(mgr, { gadgetId: 1 }, "use");
    seedLink(storage, "k1", OWNER, "use", 1);
    seedCollaborator(storage, "a", [
      gadgetEdge(OWNER, 1), gadgetEdge("builder", 1), keyEdge("k1", "use", 1), linkEdge(1),
      gadgetEdge(OWNER, 2),
    ]);

    expect(changeAccess(mgr, owner, "a", 1, "view")).toEqual([
      expect.objectContaining({ profile: profile("a"), oldAccess: only(1, 2), newAccess: withViews([1, 2], [1]) }),
    ]);
    expect(edgesOf(storage, "a").map(edge => [edge.type, edge.gadgetId, edge.mode])).toEqual([
      ["user", 1, "view"], ["user", 1, "view"], ["shareKey", 1, "view"], ["link", 1, "view"],
      ["user", 2, undefined],
    ]);
    expect(edgesOf(storage, "a").flatMap(edge => edge.type === "user" ? [edge.sharer] : []))
        .toEqual([OWNER, "builder", OWNER]);
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1, 2], [1]));
  });

  it("lets a non-owner narrow only their own user edges, refusing when they gave none", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    seedCollaborator(storage, "a", [gadgetEdge(OWNER, 1), gadgetEdge("builder", 1)]);
    seedCollaborator(storage, "c", [gadgetEdge(OWNER, 1), linkEdge(1)]);

    // The owner's live grant still stands, so nobody narrows.
    expect(changeAccess(mgr, collab("builder"), "a", 1, "view")).toEqual([]);
    expect(edgesOf(storage, "a").map(edge => edge.mode)).toEqual([undefined, "view"]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));

    expect(() => changeAccess(mgr, collab("builder"), "c", 1, "view")).toThrow();
    expect(edgesOf(storage, "c").map(edge => edge.mode)).toEqual([undefined, undefined]);
  });

  it("widens to live use with a user edge from the caller, keeping the narrower edges", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    invite(mgr, "a", view(1));

    expect(changeAccess(mgr, collab("builder"), "a", 1, "use")).toEqual([]);
    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({ type: "user", sharer: OWNER, gadgetId: 1, mode: "view" }),
      expect.objectContaining({ type: "user", sharer: "builder", gadgetId: 1 }),
    ]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));

    // The caller's own view edge is widened in place.
    expect(changeAccess(mgr, owner, "a", 1, "use")).toEqual([]);
    expect(edgesOf(storage, "a").filter(edge => edge.type === "user" && edge.sharer === OWNER))
        .toEqual([expect.not.objectContaining({ mode: "view" })]);
  });

  it("leaves grants of the workspace alone", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build"), linkEdge()]);
    expect(changeAccess(mgr, owner, "a", 1, "view")).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
  });

  it("refuses a non-collaborator, an unshareable gadget, callers without build, and non-owners " +
      "under ownerInvitesOnly", () => {
    let { flags, storage, mgr } = makeManagerWithFlag();
    invite(mgr, "builder", "workspace");
    invite(mgr, "user", { gadgetId: 1 });
    invite(mgr, "a", { gadgetId: 1 }, collab("builder"));
    expect(() => changeAccess(mgr, owner, "ghost", 1, "view")).toThrow();
    expect(() => changeAccess(mgr, owner, "a", 9, "use")).toThrow();
    expect(() => changeAccess(mgr, collab("user"), "a", 1, "use")).toThrow();
    flags.ownerInvitesOnly = true;
    expect(() => changeAccess(mgr, collab("builder"), "a", 1, "view")).toThrow();
    expect(edgesOf(storage, "a")).toEqual([expect.not.objectContaining({ mode: "view" })]);
  });
});

describe("computeEffectiveAccess", () => {
  it("propagates build along a chain", () => {
    let { storage, mgr } = makeManager();
    // owner -> a -> b
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [userEdge("a", "build")]);
    let access = mgr.computeEffectiveAccess();
    expect(access.get("a")).toEqual(BUILD);
    expect(access.get("b")).toEqual(BUILD);
  });

  it("does not support downstream grants from a holder of gadgets", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [gadgetEdge(OWNER, 1)]);
    seedCollaborator(storage, "builder", [userEdge("a", "build")]);
    seedCollaborator(storage, "viewer", [gadgetEdge("a", 1)]);
    seedLink(storage, "k1", "a", "use", 1);
    seedCollaborator(storage, "linked", [keyEdge("k1", "use", 1)]);
    expect(mgr.getEffectiveAccess("builder")).toBeUndefined();
    expect(mgr.getEffectiveAccess("viewer")).toBeUndefined();
    expect(mgr.getEffectiveAccess("linked")).toBeUndefined();
  });

  it("takes the union across multiple paths", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge(OWNER, 1), userEdge("a", "build")]);
    seedCollaborator(storage, "c", [gadgetEdge(OWNER, 3), gadgetEdge("a", 1)]);
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("c")).toEqual(only(1, 3));
  });

  it("confers nothing through a grant of a gadget that cannot be shared", () => {
    let { storage, gadgets, mgr } = makeManager();
    seedCollaborator(storage, "a", [gadgetEdge(OWNER, 9)]);
    seedCollaborator(storage, "b", [gadgetEdge(OWNER, 9), gadgetEdge(OWNER, 1)]);
    seedCollaborator(storage, "c", [linkEdge(9)]);
    // A policy for the gadget, as left behind once it could no longer be shared.
    storage.linkPolicies.put({ target: { gadgetId: 9 }, access: "use" });
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
    expect(mgr.getEffectiveAccess("c")).toBeUndefined();

    // Once the gadget can be shared, the grant counts; once deleted, it stops counting again.
    gadgets.add(9);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(9));
    expect(mgr.getEffectiveAccess("c")).toEqual(only(9));
    gadgets.delete(9);
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
  });

  it("grants nothing through a cycle unreachable from the owner", () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "kb", "b", "build");
    seedCollaborator(storage, "a", [userEdge("b", "build"), keyEdge("kb")]);
    seedCollaborator(storage, "b", [userEdge("a", "build"), gadgetEdge("a", 1)]);
    expect(mgr.computeEffectiveAccess().size).toBe(0);
    expect(mgr.listCollaborators()).toEqual([]);

    // Gadget access cannot activate a cycle of otherwise unsupported grants.
    storage.collaborators.put({ profile: profile("a"), addedBy: [
      ...edgesOf(storage, "a"), gadgetEdge(OWNER, 2)] });
    expect(mgr.getEffectiveAccess("a")).toEqual(only(2));
    expect(mgr.getEffectiveAccess("b")).toBeUndefined();

    invite(mgr, "a", "workspace");
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
  });

  it("roots the graph at link edges too, which need no sharer", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    setPolicy(mgr, { gadgetId: 2 }, "view");
    seedCollaborator(storage, "joined", [linkEdge()]);
    seedCollaborator(storage, "viewer", [linkEdge(2, "view")]);
    // Whom a link joiner shares with depends on them as on anyone else.
    seedCollaborator(storage, "b", [gadgetEdge("joined", 1)]);
    seedLink(storage, "kj", "joined", "use", 3);
    seedCollaborator(storage, "c", [keyEdge("kj", "use", 3), gadgetEdge("viewer", 1)]);
    expect(mgr.getEffectiveAccess("joined")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("viewer")).toEqual(withViews([2], [2]));
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
    // A viewer holds no build, so their grant supports nothing.
    expect(mgr.getEffectiveAccess("c")).toEqual(only(3));
  });

  it("drops a severed user and their sole dependents", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    seedCollaborator(storage, "b", [userEdge("a")]);
    let access = mgr.computeEffectiveAccess({ severed: target => target === "a" });
    expect(access.has("a")).toBe(false);
    expect(access.has("b")).toBe(false);
  });

  it("cascades share-link revocation through dependent users", () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "k1", OWNER);
    seedCollaborator(storage, "a", [keyEdge("k1")]);
    seedCollaborator(storage, "b", [userEdge("a")]);
    let access = mgr.computeEffectiveAccess({ revokedLinkId: "k1" });
    expect(access.has("a")).toBe(false);
    expect(access.has("b")).toBe(false);
  });

  it("grants at most what the link does, through its creator, whatever the edge claims", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "creator", [userEdge(OWNER, "build")]);
    seedLink(storage, "k1", "creator", "use", 1);
    seedLinkToGadgets(storage, "k2", "creator", [1, 2]);
    // A forged edge claiming build through a gadget link grants only what the link does.
    seedCollaborator(storage, "a", [keyEdge("k1", "build")]);
    // Each edge of a link to several gadgets grants its own gadget, if the link grants it.
    seedCollaborator(storage, "b", [keyEdge("k2", "use", 2), keyEdge("k2", "use", 3)]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
    expect(mgr.getEffectiveAccess("b")).toEqual(only(2));
  });
});

describe("previewRemoveCollaborator", () => {
  it("reports a transitively-removed dependent", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    seedCollaborator(storage, "b", [userEdge("a")]);
    let affected = mgr.previewRemoveCollaborator(owner, "a");
    expect(ids(affected)).toEqual(["a", "b"]);
    expect(affected.find(x => x.profile.id === "b")!.newAccess).toBe(null);
  });

  it("reports a narrowing rather than a removal", () => {
    let { storage, mgr } = makeManager();
    // b has build via a, but also gadget 1 directly from the owner.
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge(OWNER, 1), userEdge("a", "build")]);
    let b = mgr.previewRemoveCollaborator(owner, "a").find(x => x.profile.id === "b")!;
    expect(b.oldAccess).toEqual(BUILD);
    expect(b.newAccess).toEqual(only(1));
  });

  it("previews removing one gadget without changing storage", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "b", [gadgetEdge(OWNER, 1), gadgetEdge(OWNER, 2)]);
    expect(mgr.previewRemoveCollaborator(owner, "b", 1)).toEqual([
      expect.objectContaining({ profile: profile("b"), oldAccess: only(1, 2), newAccess: only(2) }),
    ]);
    expect(edgesOf(storage, "b")).toHaveLength(2);
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1, 2));
  });
});

describe("removeCollaborator", () => {
  it("severs the target's access and lets dependents go dark, but retains records", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    seedCollaborator(storage, "b", [userEdge("a")]);

    let affected = mgr.removeCollaborator(owner, "a", []);
    expect(ids(affected)).toEqual(["a", "b"]);
    // Records are NOT deleted under the lazy model.
    expect(storage.collaborators.get("a")).toBeDefined();
    expect(storage.collaborators.get("b")).toBeDefined();
    // But neither has access anymore.
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
    expect(mgr.getEffectiveAccess("b")).toBeUndefined();
  });

  it("owner severs ALL incoming edges to the target, link edges included", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    // t is reachable via the owner, a and a link, for the workspace and individual gadgets.
    seedCollaborator(storage, "t", [userEdge(OWNER), userEdge("a"), gadgetEdge(OWNER, 1), linkEdge()]);

    mgr.removeCollaborator(owner, "t", []);
    expect(edgesOf(storage, "t")).toEqual([]);
    expect(mgr.getEffectiveAccess("t")).toBeUndefined();
  });

  it("restores downstream invitations only when re-added with build access", async () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "bob", "workspace");
    invite(mgr, "carol", "workspace", collab("bob"));
    invite(mgr, "carol", { gadgetId: 2 });
    let { key } = await shareLink(storage, { gadgetId: 1 }, "bob");
    await redeem(mgr, key, "dave");
    expect(mgr.getEffectiveAccess("carol")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("dave")).toEqual(only(1));

    mgr.removeCollaborator(owner, "bob", []);
    expect(mgr.getEffectiveAccess("bob")).toBeUndefined();
    expect(mgr.getEffectiveAccess("carol")).toEqual(only(2));
    expect(mgr.getEffectiveAccess("dave")).toBeUndefined();

    invite(mgr, "bob", { gadgetId: 1 });
    expect(mgr.getEffectiveAccess("bob")).toEqual(only(1));
    expect(mgr.getEffectiveAccess("carol")).toEqual(only(2));
    expect(mgr.getEffectiveAccess("dave")).toBeUndefined();
    expect(ids(mgr.listCollaborators())).toEqual(["bob", "carol"]);

    invite(mgr, "bob", "workspace");
    expect(mgr.getEffectiveAccess("bob")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("carol")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("dave")).toEqual(only(1));
  });

  it("re-roots a kept dependent under the caller", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    seedCollaborator(storage, "b", [userEdge("a")]);

    let affected = mgr.removeCollaborator(owner, "a", ["b"]);
    expect(ids(affected)).toEqual(["a"]);  // b is kept, so not reported
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
    // b gained a fresh edge from the caller.
    expect(edgesOf(storage, "b"))
        .toContainEqual(expect.objectContaining({ type: "user", sharer: OWNER, role: "build" }));
  });

  it("keeps a narrowed user at their prior access when kept", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge(OWNER, 1), userEdge("a", "build")]);

    let affected = mgr.removeCollaborator(owner, "a", ["b"]);
    expect(ids(affected)).toEqual(["a"]);
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
  });

  it("restores exactly the lost gadgets to a kept user, never more", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge("a", 1), gadgetEdge("a", 2), gadgetEdge(OWNER, 3)]);

    mgr.removeCollaborator(owner, "a", ["b"]);

    expect(mgr.getEffectiveAccess("b")).toEqual(only(1, 2, 3));
    let ownerEdges = edgesOf(storage, "b").filter(e => e.type === "user" && e.sharer === OWNER);
    expect(ownerEdges).toHaveLength(3);
    expect(ownerEdges.map(e => [e.role, e.gadgetId])).toEqual(
        expect.arrayContaining([["use", 3], ["use", 1], ["use", 2]]));
  });

  it("narrows a non-kept user instead of removing them", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge(OWNER, 1), userEdge("a", "build")]);

    let affected = mgr.removeCollaborator(owner, "a", []);
    expect(ids(affected)).toEqual(["a", "b"]);
    expect(affected.find(x => x.profile.id === "b")!.newAccess).toEqual(only(1));
    // b retains gadget 1; its (now-inert) edge from a is left untouched (lazy).
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
    expect(edgesOf(storage, "b")).toHaveLength(2);
  });

  it("does not prune now-inert edges from surviving collaborators (lazy)", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    // c is supported by the owner directly, but also carries an edge from a.
    seedCollaborator(storage, "c", [userEdge(OWNER), userEdge("a")]);

    mgr.removeCollaborator(owner, "a", []);
    // c keeps full access; the inert edge from a remains in storage.
    expect(mgr.getEffectiveAccess("c")).toEqual(BUILD);
    expect(edgesOf(storage, "c")).toHaveLength(2);
  });

  it("lets a non-owner remove only their own edge, sparing the target if others remain", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    seedCollaborator(storage, "t", [userEdge(OWNER), userEdge("a"), linkEdge()]);

    let affected = mgr.removeCollaborator(collab("a"), "t", []);
    expect(affected).toEqual([]);
    expect(edgesOf(storage, "t")).toEqual([
      expect.objectContaining({ type: "user", sharer: OWNER }),
      expect.objectContaining({ type: "link" }),
    ]);
  });

  it("forbids a non-owner from removing a user they didn't add, even one who joined by link", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    seedCollaborator(storage, "t", [userEdge(OWNER)]);
    seedCollaborator(storage, "joined", [linkEdge()]);
    expect(() => mgr.removeCollaborator(collab("a"), "t", [])).toThrow(/only remove users/);
    expect(() => mgr.removeCollaborator(collab("a"), "joined", [])).toThrow(/only remove users/);
    expect(mgr.getEffectiveAccess("joined")).toEqual(BUILD);
  });

  it("throws when the target is not a collaborator", () => {
    let { mgr } = makeManager();
    expect(() => mgr.removeCollaborator(owner, "ghost", [])).toThrow(/not a collaborator/);
  });

  it("lets the owner remove one gadget, keeping the others and reporting the change", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [
      gadgetEdge(OWNER, 1), gadgetEdge(OWNER, 2), gadgetEdge("a", 1), linkEdge(1),
    ]);

    let affected = mgr.removeCollaborator(owner, "b", [], 1);

    expect(affected).toEqual([
      expect.objectContaining({ profile: profile("b"), oldAccess: only(1, 2), newAccess: only(2) }),
    ]);
    // Every edge granting gadget 1 is severed, whoever gave it; the gadget 2 grant survives.
    expect(edgesOf(storage, "b")).toEqual([expect.objectContaining({ sharer: OWNER, gadgetId: 2 })]);
    expect(mgr.getEffectiveAccess("b")).toEqual(only(2));
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
  });

  it("removes one gadget of a link to several, but never a build edge", () => {
    let { storage, mgr } = makeManager();
    seedLinkToGadgets(storage, "k1", OWNER, [1, 2]);
    seedCollaborator(storage, "b", [userEdge(OWNER, "build"), gadgetEdge(OWNER, 1)]);
    seedCollaborator(storage, "c", [keyEdge("k1", "use", 1), keyEdge("k1", "use", 2)]);

    expect(mgr.removeCollaborator(owner, "b", [], 1)).toEqual([]);
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);

    expect(mgr.removeCollaborator(owner, "c", [], 1)).toEqual([
      expect.objectContaining({ profile: profile("c"), oldAccess: only(1, 2), newAccess: only(2) }),
    ]);
    expect(edgesOf(storage, "c")).toEqual([expect.objectContaining({ keyId: "k1", gadgetId: 2 })]);
  });

  it("lets a non-owner remove their own grant of one gadget", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge("a", 1), gadgetEdge("a", 2), gadgetEdge(OWNER, 1)]);
    seedCollaborator(storage, "c", [gadgetEdge("a", 1)]);

    let affected = mgr.removeCollaborator(collab("a"), "b", [], 2);

    expect(affected).toEqual([
      expect.objectContaining({ profile: profile("b"), oldAccess: only(1, 2), newAccess: only(1) }),
    ]);
    expect(edgesOf(storage, "b")).toHaveLength(2);
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));

    // a gave c no gadget 2, so there's nothing of a's to remove.
    expect(() => mgr.removeCollaborator(collab("a"), "c", [], 2)).toThrow(/only remove users/);
    expect(mgr.getEffectiveAccess("c")).toEqual(only(1));
  });
});

describe("revokeShareLink", () => {
  it("soft-revokes the link and cuts off users supported only by it", () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "k1", OWNER);
    seedCollaborator(storage, "a", [keyEdge("k1")]);
    seedCollaborator(storage, "b", [userEdge("a")]);

    let affected = revoke(mgr, owner, "k1");
    expect(ids(affected)).toEqual(["a", "b"]);
    // The link record and the edges naming it are retained, the link marked revoked.
    expect(link(storage, "k1").revoked).toBe(true);
    expect(edgesOf(storage, "a")).toEqual([expect.objectContaining({ type: "shareKey", keyId: "k1" })]);
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
    expect(mgr.getEffectiveAccess("b")).toBeUndefined();
  });

  it("does not cascade-revoke links created by cut-off users (lazy)", () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "k1", OWNER);
    seedCollaborator(storage, "a", [keyEdge("k1")]);
    seedLink(storage, "k2", "a");  // link created by a
    seedCollaborator(storage, "b", [keyEdge("k2")]);

    revoke(mgr, owner, "k1");
    // k2 is left untouched, but b is unreachable because a (k2's creator) is unreachable.
    expect(link(storage, "k2").revoked).toBeFalsy();
    expect(mgr.getEffectiveAccess("b")).toBeUndefined();

    // Undo: re-add a, and b regains access through k2.
    invite(mgr, "a", "workspace");
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
  });

  it("revoking a gadget link removes only what depended on it", () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "k1", OWNER, "use", 1);
    seedCollaborator(storage, "a", [keyEdge("k1", "use", 1), gadgetEdge(OWNER, 2)]);
    seedCollaborator(storage, "b", [keyEdge("k1", "use", 1)]);
    seedCollaborator(storage, "c", [gadgetEdge(OWNER, 1)]);

    expect(mgr.previewRevokeShareLink(owner, "k1")).toEqual([
      expect.objectContaining({ profile: profile("a"), oldAccess: only(1, 2), newAccess: only(2) }),
      expect.objectContaining({ profile: profile("b"), oldAccess: only(1), newAccess: null }),
    ]);
    let affected = revoke(mgr, owner, "k1");
    expect(ids(affected)).toEqual(["a", "b"]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(2));
    expect(mgr.getEffectiveAccess("b")).toBeUndefined();
    expect(mgr.getEffectiveAccess("c")).toEqual(only(1));
  });

  it("re-roots a kept gadget link recipient with just that gadget", () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "k1", OWNER, "use", 1);
    seedCollaborator(storage, "a", [keyEdge("k1", "use", 1)]);

    expect(revoke(mgr, owner, "k1", ["a"])).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
    expect(edgesOf(storage, "a")).toContainEqual(
        expect.objectContaining({ type: "user", sharer: OWNER, role: "use", gadgetId: 1 }));
  });

  it("revokes a link to several gadgets, keeping recipients only on request", () => {
    let { storage, mgr } = makeManager();
    seedLinkToGadgets(storage, "k1", OWNER, [1, 2]);
    let linkEdges = [keyEdge("k1", "use", 1), keyEdge("k1", "use", 2)];
    seedCollaborator(storage, "a", linkEdges);
    seedCollaborator(storage, "b", [...linkEdges, gadgetEdge(OWNER, 3)]);

    let affected = revoke(mgr, owner, "k1", ["b"]);
    expect(affected).toEqual([
      expect.objectContaining({ profile: profile("a"), oldAccess: only(1, 2), newAccess: null }),
    ]);
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
    // b keeps the link's gadgets beside their own.
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1, 2, 3));
  });

  it("a revoked link's original key can no longer be redeemed", async () => {
    let { storage, mgr } = makeManager();
    let { key, linkId } = await shareLink(storage, { gadgetId: 1 });

    revoke(mgr, owner, linkId);

    expect(await redeem(mgr, key, "a")).toBe("revoked");
    expect(storage.collaborators.get("a")).toBeUndefined();
  });

  it("keeps everyone, including whoever joined since the preview, when asked to", async () => {
    let { storage, mgr } = makeManager();
    let { key, linkId } = await shareLink(storage, { gadgetId: 1 });
    await redeem(mgr, key, "a");
    seedCollaborator(storage, "c", [gadgetEdge(OWNER, 2)]);
    expect(ids(mgr.previewRevokeShareLink(owner, linkId))).toEqual(["a"]);
    // Between the preview and the revocation, someone else joins through the link.
    await redeem(mgr, key, "b");

    expect(revoke(mgr, owner, linkId, "everyone")).toEqual([]);
    for (let id of ["a", "b"]) {
      expect(mgr.getEffectiveAccess(id)).toEqual(only(1));
      expect(edgesOf(storage, id)).toContainEqual(
          expect.objectContaining({ type: "user", sharer: OWNER, role: "use", gadgetId: 1 }));
    }
    // Nobody gains what they did not have through the link.
    expect(mgr.getEffectiveAccess("c")).toEqual(only(2));
  });

  it("lets only a link's creator or the owner preview or revoke it", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    seedCollaborator(storage, "b", [userEdge(OWNER)]);
    seedLink(storage, "ka", "a");
    seedLink(storage, "ko", OWNER);
    seedCollaborator(storage, "c", [keyEdge("ka")]);

    expect(() => mgr.previewRevokeShareLink(collab("b"), "ka")).toThrow(/only revoke/);
    expect(() => revoke(mgr, collab("b"), "ka")).toThrow(/only revoke/);
    expect(() => revoke(mgr, collab("a"), "ko")).toThrow(/only revoke/);
    expect(link(storage, "ka").revoked).toBeFalsy();

    expect(ids(mgr.previewRevokeShareLink(collab("a"), "ka"))).toEqual(["c"]);
    expect(ids(revoke(mgr, collab("a"), "ka"))).toEqual(["c"]);
    expect(link(storage, "ka").revoked).toBe(true);
    expect(ids(revoke(mgr, owner, "ko"))).toEqual([]);
  });
});

describe("newShareLinkKey", () => {
  it("mints a new key for the same link that redeems to one grant", async () => {
    let { storage, mgr } = makeManager();
    storage.shareKeys.put({
      id: "k1", note: "team", created: new Date(), createdBy: OWNER, role: "use", gadgetId: 1,
    });

    let key1 = await copyKey(mgr, "k1");
    let key2 = await copyKey(mgr, "k1");
    expect(key2).not.toBe(key1);

    // Three records, one logical link: listing still shows a single entry, with the link's note
    // and grant.
    expect([...storage.shareKeys.list()]).toHaveLength(3);
    let listed = mgr.listShareLinks();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ link: { id: "k1", note: "team" }, gives: only(1) });

    // Both keys redeem, and a user redeeming both gets a single (deduplicated) edge.
    await redeem(mgr, key1, "a");
    await redeem(mgr, key2, "a");
    expect(edgesOf(storage, "a")).toHaveLength(1);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });

  it("revoking a link revokes every key minted for it", async () => {
    let { storage, mgr } = makeManager();
    let { key: key1, linkId } = await shareLink(storage, "workspace");
    let key2 = await copyKey(mgr, linkId);

    revoke(mgr, owner, linkId);
    expect(link(storage, linkId).revoked).toBe(true);
    // The copies are reclaimed; the link row stays, since edges point at it.
    expect([...storage.shareKeys.list()].map(r => r.id)).toEqual([linkId]);

    // Neither the link's original key nor its copy can be redeemed anymore.
    for (let rawKey of [key1, key2]) await redeem(mgr, rawKey, "a");
    expect(storage.collaborators.get("a")).toBeUndefined();
  });

  it("copies a link to several gadgets to a key that redeems to the same gadgets", async () => {
    let { storage, mgr } = makeManager();
    let { linkId } = await linkToGadgets(storage, [1, 3]);

    await redeem(mgr, await copyKey(mgr, linkId), "a");

    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({ type: "shareKey", keyId: linkId, gadgetId: 1 }),
      expect.objectContaining({ type: "shareKey", keyId: linkId, gadgetId: 3 }),
    ]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 3));
  });

  it("refuses to copy a revoked link or one to a gadget that can no longer be shared", async () => {
    let { storage, gadgets, mgr } = makeManager();
    seedLink(storage, "k1", OWNER, "use", 2);
    storage.shareKeys.put({ id: "k2", created: new Date(), createdBy: OWNER, revoked: true });
    gadgets.delete(2);
    let keys = [...storage.shareKeys.list()];
    await expect(copyKey(mgr, "k1")).rejects.toThrow(/not found/);
    await expect(copyKey(mgr, "k2")).rejects.toThrow(/not found/);
    expect([...storage.shareKeys.list()]).toEqual(keys);
  });

  it("forbids a non-owner from copying a link they didn't create", async () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "k1", OWNER);
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    await expect(copyKey(mgr, "k1", collab("a"))).rejects.toThrow(/only copy/);
  });

  it("forbids copying a link once its creator no longer holds build", async () => {
    let { storage, mgr } = makeManager();
    // "a" created a build link and a gadget 1 link, then was narrowed to gadget 1.
    seedLink(storage, "k1", "a", "build");
    seedLink(storage, "k2", "a", "use", 1);
    seedCollaborator(storage, "a", [gadgetEdge(OWNER, 1)]);
    for (let linkId of ["k1", "k2"]) {
      await expect(copyKey(mgr, linkId, collab("a")))
          .rejects.toThrow("You do not have permission to share this workspace.");
    }
  });

  it("asks whether views are allowed only for a view link the caller may copy", async () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "view", OWNER, "use", 1, "view");
    seedLink(storage, "live", OWNER, "use", 1);
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    let refuseViews = vi.fn(async () => { throw new Error("views forbidden"); });

    await expect(mgr.newShareLinkKey(
        { caller: collab("a"), linkId: "view", requireViewSharing: refuseViews }))
        .rejects.toThrow(/only copy/);
    await mgr.newShareLinkKey({ caller: owner, linkId: "live", requireViewSharing: refuseViews });
    expect(refuseViews).not.toHaveBeenCalled();

    let keys = [...storage.shareKeys.list()];
    await expect(mgr.newShareLinkKey(
        { caller: owner, linkId: "view", requireViewSharing: refuseViews }))
        .rejects.toThrow("views forbidden");
    expect([...storage.shareKeys.list()]).toEqual(keys);
  });

  it("cannot manage a link through the id of one of its copies", async () => {
    let { storage, mgr } = makeManager();
    let { linkId } = await shareLink(storage, "workspace");
    await copyKey(mgr, linkId);

    // A copy has its own hash in the same table. Mistaking one for a link would make revocation a
    // silent no-op: redemption resolves the copy through to the link, which would go untouched.
    let aliasId = [...storage.shareKeys.list()].find(r => r.alias !== undefined)!.id;
    expect(mgr.listShareLinks().map(({ link }) => link.id)).toEqual([linkId]);
    await expect(copyKey(mgr, aliasId)).rejects.toThrow(/not found/);
    expect(() => revoke(mgr, owner, aliasId)).toThrow(/not found/);
  });
});

describe("pre-copy share keys", () => {
  it("reads a key written before link copies or roles existed as a build link", async () => {
    let { storage, mgr } = makeManager();
    // A key written before copies existed already has the shape of a link, and its edges already
    // point at the hash, so it reads back as a link with no migration. No role means build.
    storage.shareKeys.put({
      id: "hash1", note: "team", created: new Date("2025-01-01"), createdBy: OWNER,
    });
    seedCollaborator(storage, "a", [{ type: "shareKey", keyId: "hash1", created: new Date() }]);

    expect(mgr.listShareLinks()).toMatchObject([
      { link: { id: "hash1", note: "team", createdBy: OWNER }, gives: BUILD },
    ]);
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);

    // Such a link can also be copied, and the copy grants the same access.
    await redeem(mgr, await copyKey(mgr, "hash1"), "b");
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
  });
});

describe("listCollaborators", () => {
  it("lists each collaborator's edges and effective access", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "view");
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "c", [gadgetEdge(OWNER, 3), linkEdge(1, "view")]);
    expect(byId(mgr.listCollaborators())).toEqual([
      { profile: profile("a"), addedBy: edgesOf(storage, "a"), access: BUILD },
      { profile: profile("c"), addedBy: edgesOf(storage, "c"), access: withViews([1, 3], [1]) },
    ]);
  });

  it("omits collaborators who linger in storage but are unreachable", () => {
    let { storage, mgr } = makeManager();
    seedCollaborator(storage, "a", [userEdge(OWNER)]);
    seedCollaborator(storage, "dead", []);  // record with no incoming edges
    seedCollaborator(storage, "deleted", [gadgetEdge(OWNER, 9)]);  // grant of a missing gadget
    expect(ids(mgr.listCollaborators())).toEqual(["a"]);
  });
});

describe("listShareLinks", () => {
  it("lists each live link with what it grants now, omitting revoked links and those granting nothing",
      () => {
    let { storage, mgr } = makeManager();
    seedLink(storage, "k1", OWNER);
    storage.shareKeys.put({ id: "k2", created: new Date(), createdBy: OWNER, revoked: true });
    seedLink(storage, "k3", OWNER, "use", 9);
    seedLinkToGadgets(storage, "k4", OWNER, [1, 9]);
    seedLink(storage, "k5", "a", "use", 2, "view");
    expect(Object.fromEntries(mgr.listShareLinks().map(({ link, gives }) => [link.id, gives])))
        .toEqual({ k1: BUILD, k4: only(1), k5: withViews([2], [2]) });
  });
});

describe("recordLinkAdmission", () => {
  it("records what the opened target's policy gives as a link edge, which needs no sharer",
      async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    setPolicy(mgr, { gadgetId: 3 }, "view");
    setPolicy(mgr, "workspace", "join");

    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(true);
    expect(edgesOf(storage, "a")).toEqual([
      { type: "link", created: expect.any(Date), role: "use", gadgetId: 1 },
    ]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
    expect(mgr.listCollaborators()).toEqual([
      { profile: profile("a"), addedBy: edgesOf(storage, "a"), access: only(1) },
    ]);

    expect(await admit(mgr, "b", { gadgetId: 3 })).toBe(true);
    expect(edgesOf(storage, "b")).toEqual([
      { type: "link", created: expect.any(Date), role: "use", gadgetId: 3, mode: "view" },
    ]);
    expect(mgr.getEffectiveAccess("b")).toEqual(withViews([3], [3]));

    expect(await admit(mgr, "c", "workspace")).toBe(true);
    expect(edgesOf(storage, "c")).toEqual([
      { type: "link", created: expect.any(Date), role: "build" },
    ]);
    expect(mgr.getEffectiveAccess("c")).toEqual(BUILD);
  });

  it("writes nothing unless the opened target's own policy is on", async () => {
    let { storage, mgr } = makeManager();
    let fetchProfile = vi.fn(async () => profile("stranger"));
    expect(await admit(mgr, "stranger", "workspace", fetchProfile)).toBe(false);

    // No other target's policy counts: the workspace's URL opens no gadget by the gadget's.
    setPolicy(mgr, { gadgetId: 1 }, "use");
    expect(await admit(mgr, "stranger", "workspace", fetchProfile)).toBe(false);
    expect(await admit(mgr, "stranger", { gadgetId: 2 }, fetchProfile)).toBe(false);
    setPolicy(mgr, { gadgetId: 1 }, null);
    setPolicy(mgr, "workspace", "join");
    expect(await admit(mgr, "stranger", { gadgetId: 1 }, fetchProfile)).toBe(false);

    expect(fetchProfile).not.toHaveBeenCalled();
    expect(storage.collaborators.get("stranger")).toBeUndefined();
  });

  it("writes nothing by a policy naming a gadget that cannot be shared", async () => {
    let { gadgets, storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 3 }, "use");
    gadgets.delete(3);
    expect(await admit(mgr, "stranger", { gadgetId: 3 })).toBe(false);
    expect(storage.collaborators.get("stranger")).toBeUndefined();
    expect(mgr.listLinkPolicies()).toEqual([]);
  });

  it("writes nothing once ownerInvitesOnly is set", async () => {
    let { flags, storage, mgr } = makeManagerWithFlag();
    setPolicy(mgr, "workspace", "join");
    flags.ownerInvitesOnly = true;
    expect(await admit(mgr, "stranger", "workspace")).toBe(false);
    expect(storage.collaborators.get("stranger")).toBeUndefined();
    expect(mgr.listLinkPolicies()).toEqual([]);
  });

  it("writes nothing for the owner, or for someone whose access covers what the policy gives",
      async () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    setPolicy(mgr, { gadgetId: 1 }, "view");
    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(false);
    setPolicy(mgr, { gadgetId: 1 }, "use");
    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(false);
    expect(edgesOf(storage, "a")).toEqual([expect.objectContaining({ type: "user" })]);

    expect(await admit(mgr, OWNER, { gadgetId: 1 })).toBe(false);
    expect(storage.collaborators.get(OWNER)).toBeUndefined();
  });

  it("adds what the policy gives beyond the access someone holds", async () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", view(2));
    setPolicy(mgr, { gadgetId: 1 }, "view");
    setPolicy(mgr, { gadgetId: 2 }, "use");

    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(false);
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1, 2], [2]));
    expect(await admit(mgr, "a", { gadgetId: 2 })).toBe(true);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
    expect(edgesOf(storage, "a")).toContainEqual(
        expect.objectContaining({ type: "link", role: "use", gadgetId: 2 }));
  });

  it("fetches the profile only of someone with no collaborator record", async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    // Someone removed keeps their record, with no access.
    invite(mgr, "removed", { gadgetId: 1 });
    mgr.removeCollaborator(owner, "removed", []);
    let fetchProfile = vi.fn(async () => ({ ...profile("newbie"), name: "Fetched" }));

    expect(await admit(mgr, "removed", "workspace", fetchProfile)).toBe(true);
    expect(fetchProfile).not.toHaveBeenCalled();
    expect(mgr.getEffectiveAccess("removed")).toEqual(BUILD);

    expect(await admit(mgr, "newbie", "workspace", fetchProfile)).toBe(true);
    expect(fetchProfile).toHaveBeenCalledTimes(1);
    expect(storage.collaborators.get("newbie")!.profile.name).toBe("Fetched");
    expect(mgr.getEffectiveAccess("newbie")).toEqual(BUILD);
  });

  it("reads the policy again after the profile fetch, writing what it gives by then", async () => {
    let { flags, storage, mgr } = makeManagerWithFlag();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    setPolicy(mgr, { gadgetId: 2 }, "use");
    setPolicy(mgr, "workspace", "join");

    // Turned off during the fetch.
    expect(await admit(mgr, "a", { gadgetId: 1 }, async () => {
      setPolicy(mgr, { gadgetId: 1 }, null);
      return profile("a");
    })).toBe(false);
    expect(storage.collaborators.get("a")).toBeUndefined();

    // Narrowed during the fetch.
    expect(await admit(mgr, "b", { gadgetId: 2 }, async () => {
      setPolicy(mgr, { gadgetId: 2 }, "view");
      return profile("b");
    })).toBe(true);
    expect(edgesOf(storage, "b")).toEqual([
      expect.objectContaining({ type: "link", gadgetId: 2, mode: "view" }),
    ]);

    // ownerInvitesOnly set during the fetch.
    expect(await admit(mgr, "c", "workspace", async () => {
      flags.ownerInvitesOnly = true;
      return profile("c");
    })).toBe(false);
    expect(storage.collaborators.get("c")).toBeUndefined();
  });

  it("replaces a held link edge on reopen after the policy widened, keeping one per target",
      async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "view");
    setPolicy(mgr, { gadgetId: 2 }, "use");
    await admit(mgr, "a", { gadgetId: 1 });
    await admit(mgr, "a", { gadgetId: 2 });

    // An edge recorded as a view stays one when its policy widens, until its holder reopens.
    expect(setPolicy(mgr, { gadgetId: 1 }, "use")).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1, 2], [1]));
    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(true);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
    let edges = edgesOf(storage, "a").map(edge => [edge.type, edge.gadgetId, edge.mode]);
    expect(edges).toHaveLength(2);
    expect(edges).toEqual(
        expect.arrayContaining([["link", 1, undefined], ["link", 2, undefined]]));
  });

  it("leaves a share key's grant of a gadget standing until its link is revoked", async () => {
    let { storage, mgr } = makeManager();
    let { key, linkId } = await shareLink(storage, view(1));
    expect(await redeem(mgr, key, "a")).toBeUndefined();
    setPolicy(mgr, { gadgetId: 1 }, "use");

    // Every open of theirs keeps the view they were sent, as do the keyless reopens after it.
    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(false);
    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(false);
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1], [1]));
    expect(edgesOf(storage, "a")).toEqual([expect.objectContaining({ type: "shareKey" })]);

    // Another gadget's policy admits them as anyone else.
    setPolicy(mgr, { gadgetId: 2 }, "use");
    expect(await admit(mgr, "a", { gadgetId: 2 })).toBe(true);

    // A revoked key confers nothing, so it no longer holds the policy back.
    revoke(mgr, owner, linkId);
    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(true);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
  });

  it("admits by the policy someone whose share key's creator no longer holds build",
      async () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "sharer", "workspace");
    let { key } = await shareLink(storage, view(1), "sharer");
    await redeem(mgr, key, "a");
    setPolicy(mgr, { gadgetId: 1 }, "use");
    mgr.removeCollaborator(owner, "sharer", []);

    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(true);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });
});

describe("setLinkPolicy", () => {
  it("turns a policy on, narrowing nobody", () => {
    let { mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    expect(setPolicy(mgr, { gadgetId: 1 }, "use", [], collab("builder"))).toEqual([]);
    expect(mgr.listLinkPolicies()).toEqual([{ target: { gadgetId: 1 }, access: "use" }]);
  });

  it("refuses mismatched access, unshareable gadgets and callers without build", () => {
    let { gadgets, storage, mgr } = makeManager();
    gadgets.delete(3);
    invite(mgr, "user", { gadgetId: 1 });
    expect(() => setPolicy(mgr, "workspace", "use")).toThrow();
    expect(() => setPolicy(mgr, { gadgetId: 1 }, "join")).toThrow();
    expect(() => setPolicy(mgr, { gadgetId: 3 }, "use")).toThrow();
    expect(() => setPolicy(mgr, { gadgetId: 1 }, "use", [], collab("user"))).toThrow();
    expect(() => mgr.previewSetLinkPolicy(collab("user"), { gadgetId: 1 }, null)).toThrow();
    expect([...storage.linkPolicies.list()]).toEqual([]);
  });

  it("refuses, changing nothing, to turn off a link the caller's own build depends on",
      async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    await admit(mgr, "joiner", "workspace");
    invite(mgr, "guest", "workspace", collab("joiner"));
    let before = structuredClone([...storage.collaborators.list()]);

    // Kept people are re-rooted as the caller's, so neither could keep anyone, themselves included.
    for (let id of ["joiner", "guest"]) {
      expect(() => mgr.previewSetLinkPolicy(collab(id), "workspace", null)).toThrow();
      expect(() => setPolicy(mgr, "workspace", null, "everyone", collab(id))).toThrow();
    }
    expect(mgr.listLinkPolicies()).toEqual([{ target: "workspace", access: "join" }]);
    expect([...storage.collaborators.list()]).toEqual(before);

    // Once the joiner's build no longer depends on the link, they may, and keep who they invited.
    invite(mgr, "joiner", "workspace");
    expect(setPolicy(mgr, "workspace", null, "everyone", collab("joiner"))).toEqual([]);
    expect(mgr.listLinkPolicies()).toEqual([]);
    expect(mgr.getEffectiveAccess("guest")).toEqual({ role: "build" });
  });

  it("turned off, deletes the link edges it recorded, so on again it admits only who reopens",
      async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    setPolicy(mgr, { gadgetId: 2 }, "use");
    await admit(mgr, "a", { gadgetId: 1 });
    await admit(mgr, "b", { gadgetId: 1 });
    await admit(mgr, "b", { gadgetId: 2 });
    invite(mgr, "b", { gadgetId: 3 });
    invite(mgr, "c", { gadgetId: 1 });

    expect(byId(setPolicy(mgr, { gadgetId: 1 }, null))).toEqual([
      expect.objectContaining({ profile: profile("a"), oldAccess: only(1), newAccess: null }),
      expect.objectContaining({ profile: profile("b"), oldAccess: only(1, 2, 3), newAccess: only(2, 3) }),
    ]);
    // Only that target's link edges go.
    expect(edgesOf(storage, "a")).toEqual([]);
    expect(edgesOf(storage, "b").map(edge => [edge.type, edge.gadgetId]).toSorted())
        .toEqual([["link", 2], ["user", 3]]);
    expect(mgr.getEffectiveAccess("c")).toEqual(only(1));
    expect(ids(mgr.listCollaborators())).toEqual(["b", "c"]);
    expect(mgr.listLinkPolicies()).toEqual([{ target: { gadgetId: 2 }, access: "use" }]);

    // On again, it restores nobody until they reopen the link.
    expect(setPolicy(mgr, { gadgetId: 1 }, "use")).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
    expect(mgr.getEffectiveAccess("b")).toEqual(only(2, 3));
    expect(await admit(mgr, "a", { gadgetId: 1 })).toBe(true);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });

  it("narrowed to a view, narrows what its link edges confer without rewriting them", async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    await admit(mgr, "a", { gadgetId: 1 });
    invite(mgr, "b", { gadgetId: 1 });

    expect(setPolicy(mgr, { gadgetId: 1 }, "view")).toEqual([
      expect.objectContaining({ profile: profile("a"), oldAccess: only(1), newAccess: withViews([1], [1]) }),
    ]);
    expect(edgesOf(storage, "a")).toEqual([
      { type: "link", created: expect.any(Date), role: "use", gadgetId: 1 },
    ]);
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1], [1]));
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));

    // Widened again, it gives back the live use their edge records.
    expect(setPolicy(mgr, { gadgetId: 1 }, "use")).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });

  it("keeps a link joiner after whoever turned the policy on is removed", async () => {
    let { mgr } = makeManager();
    invite(mgr, "x", "workspace");
    setPolicy(mgr, "workspace", "join", [], collab("x"));
    await admit(mgr, "a", "workspace");
    invite(mgr, "b", { gadgetId: 1 }, collab("a"));

    expect(ids(mgr.removeCollaborator(owner, "x", []))).toEqual(["x"]);
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
  });

  it("turning the workspace link off cuts off whom its joiners shared with, reversibly",
      async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    await admit(mgr, "a", "workspace");
    invite(mgr, "b", { gadgetId: 1 }, collab("a"));
    invite(mgr, "c", "workspace", collab("a"));
    invite(mgr, "c", { gadgetId: 2 });
    seedLink(storage, "ka", "a", "use", 3);
    seedCollaborator(storage, "d", [keyEdge("ka", "use", 3)]);

    expect(ids(mgr.previewSetLinkPolicy(owner, "workspace", null))).toEqual(["a", "b", "c", "d"]);
    expect(byId(setPolicy(mgr, "workspace", null))).toEqual([
      expect.objectContaining({ profile: profile("a"), oldAccess: BUILD, newAccess: null }),
      expect.objectContaining({ profile: profile("b"), oldAccess: only(1), newAccess: null }),
      expect.objectContaining({ profile: profile("c"), oldAccess: BUILD, newAccess: only(2) }),
      expect.objectContaining({ profile: profile("d"), oldAccess: only(3), newAccess: null }),
    ]);
    // What a shared is left as it was, so adding them back restores it.
    expect(edgesOf(storage, "b")).toHaveLength(1);
    invite(mgr, "a", "workspace");
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
    expect(mgr.getEffectiveAccess("c")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("d")).toEqual(only(3));
  });

  it("keeps the listed people's lost access as edges from the caller", async () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    setPolicy(mgr, "workspace", "join");
    setPolicy(mgr, { gadgetId: 1 }, "use");
    await admit(mgr, "a", "workspace");
    await admit(mgr, "c", { gadgetId: 1 });
    invite(mgr, "b", { gadgetId: 2 }, collab("a"));

    // Keeping a joiner re-roots them, and so everyone they shared with.
    expect(setPolicy(mgr, "workspace", null, ["a"], collab("builder"))).toEqual([]);
    expect(edgesOf(storage, "a")).toContainEqual(
        expect.objectContaining({ type: "user", sharer: "builder", role: "build" }));
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("b")).toEqual(only(2));

    // Keeping someone only they shared with gives just what that person lost.
    mgr.removeCollaborator(owner, "a", ["b"]);
    expect(edgesOf(storage, "b")).toContainEqual(
        expect.objectContaining({ type: "user", sharer: OWNER, role: "use", gadgetId: 2 }));

    expect(ids(setPolicy(mgr, { gadgetId: 1 }, null, ["nobody"]))).toEqual(["c"]);
    expect(mgr.getEffectiveAccess("c")).toBeUndefined();
  });

  it("keeps a listed user's live access when narrowing", async () => {
    let { mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    await admit(mgr, "a", { gadgetId: 1 });
    expect(setPolicy(mgr, { gadgetId: 1 }, "view", ["a"])).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });

  it("keeps everyone with \"everyone\", including whoever was admitted since the preview",
      async () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    await admit(mgr, "a", "workspace");
    expect(ids(mgr.previewSetLinkPolicy(owner, "workspace", null))).toEqual(["a"]);
    await admit(mgr, "b", "workspace");

    expect(setPolicy(mgr, "workspace", null, "everyone")).toEqual([]);
    for (let id of ["a", "b"]) {
      expect(mgr.getEffectiveAccess(id)).toEqual(BUILD);
      expect(edgesOf(storage, id)).toContainEqual(
          expect.objectContaining({ type: "user", sharer: OWNER, role: "build" }));
    }
  });

  it("keeps whoever the preview it was given did not show, as nobody asked about them",
      async () => {
    let { mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    await admit(mgr, "a", "workspace");
    let previewed = ids(mgr.previewSetLinkPolicy(owner, "workspace", null));
    expect(previewed).toEqual(["a"]);
    await admit(mgr, "b", "workspace");

    expect(ids(mgr.setLinkPolicy(
        { caller: owner, target: "workspace", access: null, keepUsers: [], previewed })))
        .toEqual(["a"]);
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
  });

  it("refuses anything but off once ownerInvitesOnly is set, as does its preview", () => {
    let { flags, storage, mgr } = makeManagerWithFlag();
    storage.linkPolicies.put({ target: { gadgetId: 1 }, access: "use" });
    flags.ownerInvitesOnly = true;
    expect(() => setPolicy(mgr, "workspace", "join")).toThrow();
    expect(() => setPolicy(mgr, { gadgetId: 2 }, "view")).toThrow();
    expect(() => mgr.previewSetLinkPolicy(owner, "workspace", "join")).toThrow();
    expect(() => mgr.previewSetLinkPolicy(owner, { gadgetId: 2 }, "view")).toThrow();
    expect(mgr.previewSetLinkPolicy(owner, { gadgetId: 1 }, null)).toEqual([]);
    expect(setPolicy(mgr, { gadgetId: 1 }, null)).toEqual([]);
    expect([...storage.linkPolicies.list()]).toEqual([]);
  });
});

describe("previewSetLinkPolicy", () => {
  // Collaborators holding link edges and user edges of gadget 1 under a policy giving `from`, and
  // someone a workspace joiner shared with.
  async function seeded(from: "use" | "view") {
    let made = makeManager();
    let { mgr } = made;
    setPolicy(mgr, { gadgetId: 1 }, from);
    setPolicy(mgr, "workspace", "join");
    await admit(mgr, "linked", { gadgetId: 1 });
    await admit(mgr, "both", { gadgetId: 1 });
    invite(mgr, "both", { gadgetId: 2 });
    invite(mgr, "invited", { gadgetId: 1 });
    await admit(mgr, "joined", "workspace");
    invite(mgr, "downstream", { gadgetId: 2 }, collab("joined"));
    return made;
  }

  it("reports exactly what setLinkPolicy then narrows, changing nothing itself", async () => {
    let cases: [ShareTarget, "use" | "view", LinkAccess | null][] = [
      [{ gadgetId: 1 }, "use", null], [{ gadgetId: 1 }, "use", "view"],
      [{ gadgetId: 1 }, "use", "use"], [{ gadgetId: 1 }, "view", "use"],
      [{ gadgetId: 1 }, "view", null], ["workspace", "use", null], ["workspace", "use", "join"],
    ];
    for (let [target, from, to] of cases) {
      let { storage, mgr } = await seeded(from);
      let rows = () => ({
        policies: [...storage.linkPolicies.list()],
        collaborators: [...storage.collaborators.list()],
      });
      let before = rows();
      let access = mgr.computeEffectiveAccess();
      let preview = mgr.previewSetLinkPolicy(owner, target, to);
      expect(rows()).toEqual(before);
      expect(mgr.computeEffectiveAccess()).toEqual(access);
      // Each reports a person's edges as they stand when it runs.
      expect(reported(setPolicy(mgr, target, to))).toEqual(reported(preview));
    }
  });
});

describe("ownerInvitesOnly", () => {
  it("refuses to copy share links, with no open-workspace code", async () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    seedLink(storage, "k1", OWNER);
    flags.ownerInvitesOnly = true;

    let error = await copyKey(mgr, "k1").catch(e => e);
    expect(error.message).toMatch(/Share links are disabled/);
    // Link management isn't an open() failure, so it carries no open-workspace code.
    expect(getOpenWorkspaceErrorCode(error)).toBeUndefined();
    expect([...storage.shareKeys.list()].map(r => r.id)).toEqual(["k1"]);
  });

  it("persists nothing when the flag flips while a key is being minted", async () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    seedLink(storage, "k1", OWNER);

    // The copy parks in hashing its key, and checks the flag only once that resolves.
    let copied = copyKey(mgr, "k1");
    flags.ownerInvitesOnly = true;

    await expect(copied).rejects.toThrow(/Share links are disabled/);
    expect([...storage.shareKeys.list()].map(r => r.id)).toEqual(["k1"]);
  });

  it("refuses a new user redeeming a link created before ownerInvitesOnly", async () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    let { key } = await shareLink(storage, "workspace");
    flags.ownerInvitesOnly = true;

    let fetched = 0;
    await expect(mgr.redeemShareKey({
      rawKey: key, profileId: "newbie",
      fetchProfile: async () => { fetched++; return profile("newbie"); },
    })).rejects.toMatchObject({
      code: OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled,
      message: expect.stringMatching(/Share links are disabled/),
    });

    // Refused before the profile RPC.
    expect(fetched).toBe(0);
    expect(storage.collaborators.get("newbie")).toBeUndefined();
  });

  it("persists nothing when the flag flips during the profile fetch", async () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    let { key } = await shareLink(storage, { gadgetId: 1 });

    await expect(mgr.redeemShareKey({
      rawKey: key, profileId: "newbie",
      fetchProfile: async () => { flags.ownerInvitesOnly = true; return profile("newbie"); },
    })).rejects.toMatchObject({ code: OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled });
    expect(storage.collaborators.get("newbie")).toBeUndefined();
  });

  it("lets a direct collaborator reopen a link without adding an edge", async () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    let { key } = await shareLink(storage, "workspace");
    seedCollaborator(storage, "a", [gadgetEdge(OWNER, 1)]);
    flags.ownerInvitesOnly = true;

    await redeem(mgr, key, "a");

    // No new grant: still just the owner's edge, granting its original gadget.
    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({ type: "user", sharer: OWNER }),
    ]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });

  it("refuses an existing collaborator the owner did not add directly", async () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    let { key, linkId } = await shareLink(storage, "workspace");
    seedCollaborator(storage, "a", [keyEdge(linkId)]);
    flags.ownerInvitesOnly = true;

    await expect(redeem(mgr, key, "a"))
        .rejects.toMatchObject({ code: OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled });
    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({ type: "shareKey", keyId: linkId }),
    ]);
  });

  it("still ignores an unknown key", async () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    flags.ownerInvitesOnly = true;
    await redeem(mgr, "00112233445566778899aabbccddeeff", "a");
    expect(storage.collaborators.get("a")).toBeUndefined();
  });

  it("lets only the owner add collaborators", () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    flags.ownerInvitesOnly = true;

    expect(() => invite(mgr, "b", { gadgetId: 1 }, collab("a"))).toThrow(/Only the workspace owner/);
    expect(storage.collaborators.get("b")).toBeUndefined();

    invite(mgr, "b", { gadgetId: 1 });
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
  });

  it("keeps link management available to the owner", () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    seedLink(storage, "k1", OWNER);
    seedCollaborator(storage, "a", [keyEdge("k1"), gadgetEdge(OWNER, 1)]);
    flags.ownerInvitesOnly = true;

    expect(mgr.listShareLinks().map(({ link }) => link.id)).toEqual(["k1"]);
    // The link already grants nothing, so revoking it changes nobody's access.
    expect(revoke(mgr, owner, "k1")).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
    expect(ids(mgr.removeCollaborator(owner, "a", []))).toEqual(["a"]);
  });

  it("counts only direct owner grants, skipping share link and link policy edges", () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    setPolicy(mgr, "workspace", "join");
    seedLink(storage, "k1", OWNER);
    seedCollaborator(storage, "direct", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "linked", [keyEdge("k1")]);
    seedCollaborator(storage, "joined", [linkEdge()]);
    seedCollaborator(storage, "transitive", [userEdge("direct", "build")]);
    let baseline = mgr.computeEffectiveAccess();
    expect(ids(mgr.listCollaborators())).toEqual(["direct", "joined", "linked", "transitive"]);

    flags.ownerInvitesOnly = true;

    expect(mgr.getEffectiveAccess("direct")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("linked")).toBeUndefined();
    expect(mgr.getEffectiveAccess("joined")).toBeUndefined();
    expect(mgr.getEffectiveAccess("transitive")).toBeUndefined();
    expect(ids(mgr.listCollaborators())).toEqual(["direct"]);
    expect(byId(mgr.computeAffectedByOwnerInvitesOnly(baseline))).toEqual([
      expect.objectContaining({ profile: profile("joined"), oldAccess: BUILD, newAccess: null }),
      expect.objectContaining({ profile: profile("linked"), oldAccess: BUILD, newAccess: null }),
      expect.objectContaining({ profile: profile("transitive"), oldAccess: BUILD, newAccess: null }),
    ]);
  });

  it("counts a direct owner grant of one gadget only for that gadget", () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    seedLink(storage, "k3", OWNER, "use", 3);
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    // b holds gadget 1 from the owner, gadget 2 through a, and gadget 3 through a link.
    seedCollaborator(storage, "b", [gadgetEdge(OWNER, 1), gadgetEdge("a", 2), keyEdge("k3", "use", 3)]);
    let baseline = mgr.computeEffectiveAccess();
    expect(baseline.get("b")).toEqual(only(1, 2, 3));

    flags.ownerInvitesOnly = true;

    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
    expect(mgr.computeAffectedByOwnerInvitesOnly(baseline)).toEqual([
      expect.objectContaining({ profile: profile("b"), oldAccess: only(1, 2, 3), newAccess: only(1) }),
    ]);
  });

  it("counts a user the owner kept during a removal as direct", () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge("a", 1)]);

    // Removing a while keeping b re-roots b on an edge from the owner.
    mgr.removeCollaborator(owner, "a", ["b"]);
    flags.ownerInvitesOnly = true;

    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
  });

  it("narrows a collaborator to what their owner edges grant", () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge(OWNER, 1), userEdge("a", "build")]);
    let baseline = mgr.computeEffectiveAccess();
    expect(baseline.get("b")).toEqual(BUILD);

    flags.ownerInvitesOnly = true;

    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
    expect(mgr.computeAffectedByOwnerInvitesOnly(baseline)).toEqual([
      expect.objectContaining({ profile: profile("b"), oldAccess: BUILD, newAccess: only(1) }),
    ]);
  });

  it("re-adding an intermediary restores nobody else", () => {
    let { storage, flags, mgr } = makeManagerWithFlag();
    seedCollaborator(storage, "a", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "b", [gadgetEdge("a", 1)]);

    mgr.removeCollaborator(owner, "a", []);
    expect(mgr.getEffectiveAccess("b")).toBeUndefined();
    flags.ownerInvitesOnly = true;

    // Without the flag, re-adding a would bring b back through a's untouched edge. Once it is set,
    // only the owner's direct grants count, so b stays out until the owner adds them directly.
    invite(mgr, "a", "workspace");
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("b")).toBeUndefined();

    invite(mgr, "b", { gadgetId: 1 });
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
  });

  it("leaves every policy and link edge stored, counting for nothing, and reports who lost",
      async () => {
    let { flags, storage, mgr } = makeManagerWithFlag();
    invite(mgr, "builder", "workspace");
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", { gadgetId: 2 }, collab("builder"));
    invite(mgr, "b", "workspace", collab("builder"));
    setPolicy(mgr, { gadgetId: 3 }, "use");
    setPolicy(mgr, "workspace", "join");
    await admit(mgr, "c", { gadgetId: 3 });
    await admit(mgr, "d", "workspace");
    invite(mgr, "d", { gadgetId: 1 });

    let baseline = mgr.computeEffectiveAccess();
    flags.ownerInvitesOnly = true;
    expect(byId(mgr.computeAffectedByOwnerInvitesOnly(baseline))).toEqual([
      expect.objectContaining({ profile: profile("a"), oldAccess: only(1, 2), newAccess: only(1) }),
      expect.objectContaining({ profile: profile("b"), oldAccess: BUILD, newAccess: null }),
      expect.objectContaining({ profile: profile("c"), oldAccess: only(3), newAccess: null }),
      expect.objectContaining({ profile: profile("d"), oldAccess: BUILD, newAccess: only(1) }),
    ]);
    expect(mgr.getEffectiveAccess("builder")).toEqual(BUILD);
    // Nothing is deleted: policies and link edges stay, counting for nothing.
    expect(mgr.listLinkPolicies()).toEqual([]);
    expect([...storage.linkPolicies.list()]).toHaveLength(2);
    expect(edgesOf(storage, "c")).toEqual([expect.objectContaining({ type: "link", gadgetId: 3 })]);
    expect(edgesOf(storage, "d")).toContainEqual(expect.objectContaining({ type: "link" }));
    expect(ids(mgr.listCollaborators())).toEqual(["a", "builder", "d"]);

    // Clearing the flag brings back everything that was skipped.
    flags.ownerInvitesOnly = false;
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("c")).toEqual(only(3));
    expect(mgr.getEffectiveAccess("d")).toEqual(BUILD);
    expect(mgr.listLinkPolicies()).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------------------------
// Property: the sharing graph under the actions the Share dialog offers. fast-check generates a
// sequence of steps by the owner and four other people -- invite someone by name, copy a share
// link, open one, revoke one, remove someone, turn a target's link policy on, off or narrower, and
// open a target's link -- and replays it against a SharingManager. Share links can no longer be
// made, so the workspace starts with some, made before the steps by the owner and two
// collaborators. Each invite and share link grants the workspace, or one gadget live or as a
// view. Removal, revocation and policy changes go through the dialog's flow: preview, then confirm
// with some of the previewed people kept. After every step each person's access is checked
// against a model.
//
// The model keeps only the grants: what each person granted whom (all of it, since a repeat
// invite from the same person never narrows what they granted), which share links each person
// opened, which are revoked, which link policies are on, and what each person's opening of each
// target's link recorded for them. Access follows the rule the module documents: a grant counts
// only while its sharer (a share link's creator) holds "build"; the owner holds "build"; and what
// opening a target's link recorded counts on its own, as if the owner had granted it, for what
// that target's policy gives now. So "build" is reachability from the owner over grants of the
// workspace, and anyone else may use each gadget a "build" holder granted them, live if any such
// grant of it is live. Removal, revocation and policy changes never touch other people's grants;
// downstream people just stop being reachable, and come back when a path does. A policy turned
// off forgets whom it admitted, who come back only by reopening its link once it is on again; one
// narrowed to a view gives them a view until it is widened again; and someone it admitted to a
// view keeps a view until they reopen its link. Keeping someone gives them fresh grants from the
// actor of what they lost.
//
// Steps only take actions the Workshop offers the acting person: only someone with "build" can
// share (a "use" session is refused every sharing call), so someone who lost it cannot act at
// all; a collaborator removes only people they invited and revokes or copies only links they
// created; and the dialog lists only people who currently have access and live links. Anyone may
// open any share link they were sent, live or revoked, with or without access, and any target's
// link, whether or not its policy is on. Scenarios a seed might miss are pinned as `examples`.

const PEOPLE = [OWNER, "ana", "ben", "cy", "dot"];
// The gadgets the steps share; makeManager's workspace has them all.
const SHARED_GADGETS: WorkpieceId[] = [1, 2];

// The share links the workspace starts with, as [creator, grant]: ana and ben are given "build"
// by the owner before the steps, so theirs confer something until one of them loses it.
const INITIAL_LINKS: [string, CollaboratorGrant][] = [
  [OWNER, "workspace"], [OWNER, { gadgetId: 1 }], [OWNER, { gadgetId: 2, mode: "view" }],
  ["ana", "workspace"], ["ben", { gadgetId: 1 }],
];

// `person` and `target` are indices into PEOPLE (0 is the owner). Every other number picks, modulo
// the count, from what is on offer when the step runs: `actor` among the people who can share
// (the owner, then the rest in PEOPLE order); `choice` among the dialog's (actor, link) or (actor,
// person) pairs, by actor and then by link or PEOPLE order; `link` and `key` among the share links
// and that link's keys. `keep` is a bitmask over PEOPLE indices choosing which previewed people to
// keep.
type PolicyTarget = "workspace" | WorkpieceId;
type PolicyLevel = "on" | "view" | "off";
type Step =
  | { kind: "invite"; actor: number; target: number; grant: CollaboratorGrant }
  | { kind: "copyLink"; choice: number }
  | { kind: "open"; person: number; link: number; key: number }
  | { kind: "revoke"; choice: number; keep: number }
  | { kind: "remove"; choice: number; keep: number }
  | { kind: "setPolicy"; actor: number; target: PolicyTarget; level: PolicyLevel; keep: number }
  | { kind: "openTarget"; person: number; target: PolicyTarget };

// One grant in the model: "build" of the workspace, or use of one gadget, live or as a view.
type ModelGrant = "build" | `${"use" | "view"}:${WorkpieceId}`;

function modelGrant(grant: CollaboratorGrant): ModelGrant {
  return grant === "workspace" ? "build" : `${grant.mode ?? "use"}:${grant.gadgetId}`;
}

function describeGrant(grant: CollaboratorGrant): string {
  return grant === "workspace" ? "the workspace"
      : `gadget ${grant.gadgetId}${grant.mode === "view" ? " as a view" : ""}`;
}

// Whether going from `before` to `after` (undefined: no access) narrows what someone may do.
function narrows(before: CollaboratorAccess, after: CollaboratorAccess | undefined): boolean {
  if (!after) return true;
  if (before.role === "build") return after.role !== "build";
  return SHARED_GADGETS.some(id =>
      (accessIncludesGadget(before, id) && !accessIncludesGadget(after, id)) ||
      (accessIncludesLiveGadget(before, id) && !accessIncludesLiveGadget(after, id)));
}

// Whether `access` already gives everything `grant` does.
function coversGrant(access: CollaboratorAccess | undefined, grant: ModelGrant): boolean {
  if (!access) return false;
  if (grant === "build") return access.role === "build";
  let [mode, id] = grant.split(":");
  return mode === "use" ? accessIncludesLiveGadget(access, Number(id))
      : accessIncludesGadget(access, Number(id));
}

// The grants restoring what someone with `prior` access lost on dropping to `now`.
function lostGrants(prior: CollaboratorAccess, now: CollaboratorAccess | undefined): ModelGrant[] {
  if (prior.role === "build") return ["build"];
  return SHARED_GADGETS.flatMap((id): ModelGrant[] =>
      accessIncludesLiveGadget(prior, id) && !(now && accessIncludesLiveGadget(now, id)) ? [`use:${id}`]
      : accessIncludesGadget(prior, id) && !(now && accessIncludesGadget(now, id)) ? [`view:${id}`]
      : []);
}

type ModelLink = { id: string; creator: string; grant: ModelGrant; revoked: boolean; keys: string[] };

class SharingModel {
  /** target -> inviter -> everything that inviter granted them. */
  invites = new Map<string, Map<string, Set<ModelGrant>>>();
  /** person -> ids of the share links they opened. */
  opened = new Map<string, Set<string>>();
  links: ModelLink[] = [];
  /** Each policy that is on, by target: "join", or a gadget's "use" or "view". */
  policies = new Map<PolicyTarget, LinkAccess>();
  /** person -> target -> what opening the target's link recorded for them. */
  admitted = new Map<string, Map<PolicyTarget, ModelGrant>>();

  invite(target: string, inviter: string, grant: ModelGrant) {
    let inviters = this.invites.get(target) ?? new Map<string, Set<ModelGrant>>();
    inviters.set(inviter, (inviters.get(inviter) ?? new Set()).add(grant));
    this.invites.set(target, inviters);
  }

  open(person: string, linkId: string) {
    this.opened.set(person, (this.opened.get(person) ?? new Set()).add(linkId));
  }

  /** Everyone but the owner who has access, with that access. */
  accesses(): Map<string, CollaboratorAccess> {
    let edges: { from: string; to: string; grant: ModelGrant }[] = [];
    for (let [to, inviters] of this.invites) {
      for (let [from, grants] of inviters) {
        for (let grant of grants) edges.push({ from, to, grant });
      }
    }
    for (let [to, linkIds] of this.opened) {
      for (let shareLink of this.links) {
        if (linkIds.has(shareLink.id) && !shareLink.revoked) {
          edges.push({ from: shareLink.creator, to, grant: shareLink.grant });
        }
      }
    }
    // What opening a target's link recorded needs no sharer: it counts as the owner's would, for
    // what the target's policy gives now.
    for (let [to, recorded] of this.admitted) {
      for (let [target, grant] of recorded) {
        let access = this.policies.get(target);
        if (!access) continue;
        edges.push({ from: OWNER, to, grant: access === "view" ? `view:${target as WorkpieceId}` : grant });
      }
    }
    let builders = new Set([OWNER]);
    for (let grew = true; grew;) {
      grew = false;
      for (let edge of edges) {
        if (edge.grant === "build" && builders.has(edge.from) && !builders.has(edge.to)) {
          builders.add(edge.to);
          grew = true;
        }
      }
    }
    // person -> gadget -> whether any grant of it is live.
    let users = new Map<string, Map<WorkpieceId, boolean>>();
    for (let edge of edges) {
      if (edge.grant !== "build" && builders.has(edge.from) && !builders.has(edge.to)) {
        let [mode, id] = edge.grant.split(":");
        let gadgets = users.get(edge.to) ?? new Map<WorkpieceId, boolean>();
        gadgets.set(Number(id), gadgets.get(Number(id)) === true || mode === "use");
        users.set(edge.to, gadgets);
      }
    }
    builders.delete(OWNER);
    let result = new Map<string, CollaboratorAccess>();
    for (let id of builders) result.set(id, BUILD);
    for (let [id, gadgets] of users) {
      let gadgetIds = [...gadgets.keys()].toSorted((a, b) => a - b);
      let viewOnly = gadgetIds.filter(gadgetId => !gadgets.get(gadgetId));
      result.set(id, viewOnly.length > 0 ? withViews(gadgetIds, viewOnly) : only(...gadgetIds));
    }
    return result;
  }

  access(id: string): CollaboratorAccess | undefined {
    return id === OWNER ? BUILD : this.accesses().get(id);
  }

  /**
   * Whether `person` holds gadget `id` through the share links they opened alone, as
   * SharingManager.recordLinkAdmission() asks: with every other grant to them cut.
   */
  keyGives(person: string, id: WorkpieceId): boolean {
    let { invites, admitted } = this;
    this.invites = new Map([...invites].filter(([to]) => to !== person));
    this.admitted = new Map([...admitted].filter(([to]) => to !== person));
    try {
      let access = this.accesses().get(person);
      return access !== undefined && accessIncludesGadget(access, id);
    } finally {
      this.invites = invites;
      this.admitted = admitted;
    }
  }
}

type Change = { id: string; oldAccess: CollaboratorAccess; newAccess: CollaboratorAccess | null };

// The people whose access narrowed going from `before` to `after`. (Nothing reports whom a step
// widens, as turning a policy on may.)
function changes(before: Map<string, CollaboratorAccess>, after: Map<string, CollaboratorAccess>): Change[] {
  let result: Change[] = [];
  for (let [id, oldAccess] of before) {
    let newAccess = after.get(id);
    if (narrows(oldAccess, newAccess)) result.push({ id, oldAccess, newAccess: newAccess ?? null });
  }
  return result.toSorted((a, b) => a.id.localeCompare(b.id));
}

function reported(list: AffectedCollaborator[]): Change[] {
  return list.map(x => ({ id: x.profile.id, oldAccess: x.oldAccess, newAccess: x.newAccess }))
      .toSorted((a, b) => a.id.localeCompare(b.id));
}

function pick<T>(list: T[], index: number): T | undefined {
  return list.length === 0 ? undefined : list[index % list.length];
}

function shareTarget(target: PolicyTarget): ShareTarget {
  return target === "workspace" ? "workspace" : { gadgetId: target };
}

async function replaySharing(steps: Step[]) {
  let { storage, mgr } = makeManager();
  let model = new SharingModel();
  for (let id of ["ana", "ben"]) {
    invite(mgr, id, "workspace");
    model.invite(id, OWNER, "build");
  }
  for (let [creator, grant] of INITIAL_LINKS) {
    let { key, linkId } = await shareLink(storage, grant, creator);
    model.links.push({ id: linkId, creator, grant: modelGrant(grant), revoked: false, keys: [key] });
  }

  let sharers = () => PEOPLE.filter(id => model.access(id)?.role === "build");
  // The live links each sharer may revoke or copy: any, for the owner; their own, for anyone else.
  let linkActions = () => sharers().flatMap(actor => model.links
      .filter(shareLink => !shareLink.revoked && (actor === OWNER || shareLink.creator === actor))
      .map(shareLink => ({ actor, shareLink })));
  // The people each sharer may remove: anyone with access, for the owner; people they invited who
  // still have access, for anyone else.
  let removals = () => {
    let accesses = model.accesses();
    return sharers().flatMap(actor => PEOPLE
        .filter(target => accesses.has(target) && target !== actor
            && (actor === OWNER || model.invites.get(target)?.has(actor)))
        .map(target => ({ actor, target })));
  };

  // Confirm a previewed removal, revocation or policy change, keeping the previewed people `keep`
  // selects (never the person being removed, whom the dialog does not offer). The preview must
  // name exactly who the model says loses access or some of it; the confirmation, the same minus
  // whoever the kept people's fresh grants restore. An actor the change left without "build"
  // keeps no one, since their grants would count for nothing.
  let confirm = (opts: {
    label: string; actor: string; keep: number; before: Map<string, CollaboratorAccess>;
    preview: Change[]; target?: string; commit: (keepUsers: string[]) => Change[];
  }) => {
    let afterSever = model.accesses();
    expect(opts.preview, `${opts.label}: preview`).toEqual(changes(opts.before, afterSever));
    let keepUsers = opts.preview.map(x => x.id)
        .filter(id => id !== opts.target && (opts.keep & (1 << PEOPLE.indexOf(id))) !== 0);
    let actual = opts.commit(keepUsers);
    let keeps = model.access(opts.actor)?.role === "build";
    for (let id of keeps ? keepUsers : []) {
      for (let grant of lostGrants(opts.before.get(id)!, afterSever.get(id))) {
        model.invite(id, opts.actor, grant);
      }
    }
    expect(actual, `${opts.label} keeping [${keepUsers.join(", ")}]: people reported as losing access`)
        .toEqual(changes(opts.before, model.accesses()));
  };

  for (let [index, step] of steps.entries()) {
    let label = `step ${index}`;
    switch (step.kind) {
      case "invite": {
        let actor = pick(sharers(), step.actor)!, target = PEOPLE[step.target];
        if (actor === target) break;
        label += `: ${actor} invites ${target} to ${describeGrant(step.grant)}`;
        let info = invite(mgr, target, step.grant, caller(actor));
        model.invite(target, actor, modelGrant(step.grant));
        expect(info.access, `${label}: access reported for ${target}`).toEqual(model.access(target));
        break;
      }
      case "copyLink": {
        let chosen = pick(linkActions(), step.choice);
        if (!chosen) break;
        let { actor, shareLink } = chosen;
        label += `: ${actor} copies link ${model.links.indexOf(shareLink)}`;
        shareLink.keys.push(await copyKey(mgr, shareLink.id, caller(actor)));
        break;
      }
      case "open": {
        let person = PEOPLE[step.person], shareLink = pick(model.links, step.link)!;
        let keyIndex = step.key % shareLink.keys.length;
        label += `: ${person} opens link ${model.links.indexOf(shareLink)} with key ${keyIndex}`;
        await redeem(mgr, shareLink.keys[keyIndex], person);
        if (!shareLink.revoked) model.open(person, shareLink.id);
        break;
      }
      case "revoke": {
        let chosen = pick(linkActions(), step.choice);
        if (!chosen) break;
        let { actor, shareLink } = chosen;
        label += `: ${actor} revokes link ${model.links.indexOf(shareLink)}`;
        let before = model.accesses();
        let preview = reported(mgr.previewRevokeShareLink(caller(actor), shareLink.id));
        shareLink.revoked = true;
        confirm({
          label, actor, keep: step.keep, before, preview,
          commit: keepUsers => reported(revoke(mgr, caller(actor), shareLink.id, keepUsers)),
        });
        break;
      }
      case "remove": {
        let chosen = pick(removals(), step.choice);
        if (!chosen) break;
        let { actor, target } = chosen;
        label += `: ${actor} removes ${target}`;
        let before = model.accesses();
        let preview = reported(mgr.previewRemoveCollaborator(caller(actor), target));
        // The owner cuts every grant the target holds; anyone else, only their own invites.
        if (actor === OWNER) {
          model.invites.delete(target);
          model.opened.delete(target);
          model.admitted.delete(target);
        } else {
          model.invites.get(target)!.delete(actor);
        }
        confirm({
          label, actor, keep: step.keep, before, preview, target,
          commit: keepUsers => reported(mgr.removeCollaborator(caller(actor), target, keepUsers)),
        });
        break;
      }
      case "setPolicy": {
        let actor = pick(sharers(), step.actor)!;
        let access: LinkAccess | null = step.level === "off" ? null
            : step.target === "workspace" ? "join" : step.level === "on" ? "use" : "view";
        label += `: ${actor} sets the link policy of ${step.target} to ${access ?? "off"}`;
        let target = shareTarget(step.target);
        let before = model.accesses();
        let policies = model.policies;
        model.policies = new Map(policies);
        if (access === null) model.policies.delete(step.target);
        else model.policies.set(step.target, access);
        // A change that would leave the actor without "build" is refused, changing nothing.
        if (actor !== OWNER && model.access(actor)?.role !== "build") {
          model.policies = policies;
          expect(() => mgr.previewSetLinkPolicy(caller(actor), target, access),
              `${label}: preview`).toThrow();
          expect(() => setPolicy(mgr, target, access, "everyone", caller(actor)), label).toThrow();
          break;
        }
        let preview = reported(mgr.previewSetLinkPolicy(caller(actor), target, access));
        if (access === null) {
          for (let recorded of model.admitted.values()) recorded.delete(step.target);
        }
        confirm({
          label, actor, keep: step.keep, before, preview,
          commit: keepUsers => reported(setPolicy(mgr, target, access, keepUsers, caller(actor))),
        });
        break;
      }
      case "openTarget": {
        let person = PEOPLE[step.person], access = model.policies.get(step.target);
        let offered: ModelGrant | undefined = !access ? undefined
            : step.target === "workspace" ? "build"
            : `${access === "view" ? "view" : "use"}:${step.target}`;
        label += `: ${person} opens the link of ${step.target}`;
        // A share link of theirs that still gives the gadget stands: its policy adds nothing.
        let held = !offered || coversGrant(model.access(person), offered);
        let keyStands = !held && step.target !== "workspace" && model.keyGives(person, step.target);
        let covered = held || keyStands;
        let wrote = await admit(mgr, person, shareTarget(step.target));
        expect(wrote, `${label}: whether a link edge was written`).toBe(!covered);
        if (offered && !covered) {
          let recorded = model.admitted.get(person) ?? new Map<PolicyTarget, ModelGrant>();
          model.admitted.set(person, recorded.set(step.target, offered));
        }
        if (offered && !keyStands) {
          expect(coversGrant(mgr.getEffectiveAccess(person), offered),
              `${label}: whether ${person} holds what the policy gives`).toBe(true);
        }
        break;
      }
    }

    let expected = model.accesses();
    for (let id of PEOPLE.slice(1)) {
      expect(mgr.getEffectiveAccess(id), `${label}: ${id}'s access`).toEqual(expected.get(id));
    }
    expect(Object.fromEntries(mgr.listCollaborators().map(c => [c.profile.id, c.access])),
        `${label}: people with access`).toEqual(Object.fromEntries(expected));
    expect(mgr.listShareLinks().map(({ link }) => link.id).toSorted(), `${label}: live links`)
        .toEqual(model.links.filter(l => !l.revoked).map(l => l.id).toSorted());
    expect(mgr.listLinkPolicies().map(({ target, access }) =>
        [target === "workspace" ? "workspace" : target.gadgetId, access]).toSorted(),
        `${label}: policies`).toEqual([...model.policies].toSorted());
  }
}

describe("sharing graph property", () => {
  const grant = fc.oneof(
      fc.constant<CollaboratorGrant>("workspace"),
      fc.constantFrom(...SHARED_GADGETS).map((gadgetId): CollaboratorGrant => ({ gadgetId })),
      fc.constantFrom(...SHARED_GADGETS)
          .map((gadgetId): CollaboratorGrant => ({ gadgetId, mode: "view" })));
  const person = fc.integer({ min: 1, max: 4 });
  const choice = fc.nat({ max: 15 });
  const keep = fc.nat({ max: (1 << PEOPLE.length) - 1 });
  const target = fc.constantFrom<PolicyTarget>("workspace", ...SHARED_GADGETS);
  const level = fc.constantFrom<PolicyLevel>("on", "view", "off");
  // Grants outweigh removals, so people often hold several paths when one is cut.
  const step: fc.Arbitrary<Step> = fc.oneof(
    { arbitrary: fc.record({ kind: fc.constant("invite" as const), actor: choice, target: person, grant }), weight: 4 },
    { arbitrary: fc.record({ kind: fc.constant("copyLink" as const), choice }), weight: 1 },
    { arbitrary: fc.record({ kind: fc.constant("open" as const), person, link: choice, key: choice }), weight: 3 },
    { arbitrary: fc.record({ kind: fc.constant("revoke" as const), choice, keep }), weight: 1 },
    { arbitrary: fc.record({ kind: fc.constant("remove" as const), choice, keep }), weight: 1 },
    { arbitrary: fc.record({ kind: fc.constant("setPolicy" as const), actor: choice, target, level, keep }), weight: 2 },
    { arbitrary: fc.record({ kind: fc.constant("openTarget" as const), person, target }), weight: 3 },
  );

  // Indices into PEOPLE. The comments resolve each pick.
  const [ANA, , CY, DOT] = [1, 2, 3, 4];
  const examples: [Step[]][] = [
    // Removing a link's creator cuts off whoever joined through it. Re-adding them with one gadget
    // leaves those people cut off, since only "build" supports grants; re-adding them to the
    // workspace restores them.
    [[
      { kind: "open", person: CY, link: 3, key: 0 },  // ana's link to the workspace
      { kind: "remove", choice: 0, keep: 0 },  // owner removes ana
      { kind: "invite", actor: 0, target: ANA, grant: { gadgetId: 1 } },
      { kind: "invite", actor: 0, target: ANA, grant: "workspace" },
    ]],
    // A collaborator withdraws their own invite: dot keeps the owner's grant of gadget 1, and cy,
    // who joined through dot's invite, loses access, since dot no longer holds "build".
    [[
      { kind: "invite", actor: 0, target: DOT, grant: { gadgetId: 1 } },
      { kind: "invite", actor: 2, target: DOT, grant: "workspace" },  // ben
      { kind: "invite", actor: 3, target: CY, grant: "workspace" },  // dot
      { kind: "remove", choice: 4, keep: 0 },  // ben removes dot
    ]],
    // Revoking a link while keeping cy, who joined through it, also keeps dot, whom cy invited.
    [[
      { kind: "open", person: CY, link: 0, key: 0 },
      { kind: "invite", actor: 3, target: DOT, grant: { gadgetId: 1 } },  // cy
      { kind: "revoke", choice: 0, keep: 1 << CY },  // owner revokes link 0
    ]],
    // Neither a copied key nor the link's original key lets anyone in once the link is revoked.
    [[
      { kind: "copyLink", choice: 1 },
      { kind: "open", person: CY, link: 1, key: 1 },
      { kind: "revoke", choice: 1, keep: 0 },
      { kind: "open", person: DOT, link: 1, key: 1 },
      { kind: "open", person: CY, link: 1, key: 0 },
    ]],
    // Someone a link policy admitted keeps their access once whoever turned it on is removed, and
    // so does whom they shared with; turning it off cuts both, unless the first is kept. Turned
    // on and off again, it takes from whom its next joiner shared with only what that joiner gave.
    [[
      { kind: "setPolicy", actor: 1, target: "workspace", level: "on", keep: 0 },  // ana
      { kind: "openTarget", person: CY, target: "workspace" },
      { kind: "invite", actor: 3, target: DOT, grant: { gadgetId: 2 } },  // cy
      { kind: "remove", choice: 0, keep: 0 },  // owner removes ana
      { kind: "setPolicy", actor: 0, target: "workspace", level: "off", keep: 1 << CY },
      { kind: "setPolicy", actor: 0, target: "workspace", level: "on", keep: 0 },
      { kind: "openTarget", person: ANA, target: "workspace" },
      { kind: "invite", actor: 1, target: DOT, grant: { gadgetId: 1 } },  // ana
      { kind: "setPolicy", actor: 0, target: "workspace", level: "off", keep: 0 },
    ]],
    // A gadget's policy narrowed to a view narrows whom it admitted live, and widened again
    // restores them, but leaves at a view whoever it admitted to one until they reopen its link.
    // Turned off, it forgets them all: on again, only whoever reopens its link is back.
    [[
      { kind: "setPolicy", actor: 0, target: 1, level: "on", keep: 0 },
      { kind: "openTarget", person: CY, target: 1 },
      { kind: "setPolicy", actor: 0, target: 1, level: "view", keep: 0 },
      { kind: "openTarget", person: DOT, target: 1 },
      { kind: "setPolicy", actor: 0, target: 1, level: "on", keep: 0 },
      { kind: "openTarget", person: DOT, target: 1 },
      { kind: "setPolicy", actor: 0, target: 1, level: "off", keep: 0 },
      { kind: "openTarget", person: DOT, target: 1 },
      { kind: "setPolicy", actor: 0, target: 1, level: "on", keep: 0 },
      { kind: "openTarget", person: CY, target: 1 },
      { kind: "setPolicy", actor: 0, target: 1, level: "view", keep: 1 << CY },
    ]],
    // A view grant never narrows a live one, from the same sharer or another, and a live grant
    // takes over a view one: removing the live path leaves the view, and keeping someone
    // who lost only the live gadget restores it live.
    [[
      { kind: "invite", actor: 0, target: DOT, grant: { gadgetId: 1 } },
      { kind: "invite", actor: 0, target: DOT, grant: { gadgetId: 1, mode: "view" } },
      { kind: "invite", actor: 1, target: CY, grant: { gadgetId: 2, mode: "view" } },  // ana
      { kind: "invite", actor: 1, target: CY, grant: { gadgetId: 2 } },  // ana
      { kind: "open", person: CY, link: 2, key: 0 },  // the owner's view of gadget 2
      { kind: "remove", choice: 0, keep: 0 },  // owner removes ana: cy keeps the view
      { kind: "invite", actor: 0, target: ANA, grant: "workspace" },
      { kind: "remove", choice: 0, keep: 1 << CY },  // owner removes ana, keeping cy live
    ]],
  ];

  it("gives each person the access the grants still reachable from the owner allow", async () => {
    await fc.assert(
        fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 30, size: "medium" }), replaySharing),
        { ...PROPERTY_RUN_OPTIONS, numRuns: 200, examples });
  });
});

describe("migrateToFrozenGadgetGrants", () => {
  function makeMigrationManager(gadgetIds: WorkpieceId[]) {
    let raw = makeMockStorage();
    let storage = makeOverseerStorage(raw);
    storage.version.put(6);
    for (let id of gadgetIds) {
      storage.gadgets.put({
        type: "gadget", id, title: `Gadget ${id}`, created: new Date(), bindingName: `G${id}`,
        bindings: {},
      });
    }
    let gadgets = new Set(gadgetIds);
    let mgr = new SharingManager(storage, OWNER, () => false, id => gadgets.has(id));
    // Only storage, transactions and logging are used by this synchronous migration.
    let host = {
      storage, ctx: {storage: raw}, logger: createWorkshopLogger("test.sharing-migration"),
    } as OverseerMigrationHost;
    return {storage, gadgets, mgr, host};
  }

  it("splits each grant of every gadget into one edge per gadget, keeping who gave it", () => {
    let { storage, gadgets, mgr, host } = makeMigrationManager([2, 1]);
    let direct = { ...userEdge(OWNER, "use"), note: "trip" };
    seedCollaborator(storage, "builder", [userEdge(OWNER, "build")]);
    seedCollaborator(storage, "a", [direct, gadgetEdge(OWNER, 2)]);
    seedCollaborator(storage, "b", [userEdge("builder", "use")]);

    migrateToFrozenGadgetGrants(host);

    expect(edgesOf(storage, "a")).toEqual([
      { ...direct, gadgetId: 1 },
      { ...direct, gadgetId: 2 },
      expect.objectContaining({ sharer: OWNER, gadgetId: 2 }),
    ]);
    expect(edgesOf(storage, "b")).toEqual([
      expect.objectContaining({ sharer: "builder", role: "use", gadgetId: 1 }),
      expect.objectContaining({ sharer: "builder", role: "use", gadgetId: 2 }),
    ]);
    expect(edgesOf(storage, "builder")).toEqual([expect.objectContaining({ role: "build" })]);
    expect(storage.version.get()).toBe(7);
    // A gadget published afterwards is shared with no one.
    gadgets.add(3);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1, 2));
    expect(mgr.getEffectiveAccess("builder")).toEqual(BUILD);
  });

  it("freezes grants that confer nothing yet, so a sharer regaining build restores only those",
      () => {
    let { storage, gadgets, mgr, host } = makeMigrationManager([1, 2]);
    // a was narrowed from build to one gadget, leaving b's grant from a inert.
    seedCollaborator(storage, "a", [gadgetEdge(OWNER, 1)]);
    seedCollaborator(storage, "b", [userEdge("a", "use")]);
    seedLink(storage, "inactive-link", "a", "use");
    seedCollaborator(storage, "c", [keyEdge("inactive-link", "use")]);

    migrateToFrozenGadgetGrants(host);
    gadgets.add(3);
    invite(mgr, "a", "workspace");

    expect(mgr.getEffectiveAccess("b")).toEqual(only(1, 2));
    expect(link(storage, "inactive-link")).toMatchObject({gadgetIds: [1, 2]});
    expect(mgr.getEffectiveAccess("c")).toEqual(only(1, 2));
  });

  it("freezes a link to every gadget to those gadgets, and its keys still redeem", async () => {
    let { storage, gadgets, mgr, host } = makeMigrationManager([1, 2]);
    let { key, linkId } = await seedLinkWithKey(storage, OWNER);
    let copy = await copyKey(mgr, linkId);
    // As stored before schema version 7.
    let original = { ...link(storage, linkId), role: "use" as const, note: "trip" };
    storage.shareKeys.put(original);
    let edge = { ...keyEdge(linkId, "use"), note: "redeemed" };
    seedCollaborator(storage, "a", [edge]);

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, linkId)).toEqual({ ...original, gadgetIds: [1, 2] });
    expect(edgesOf(storage, "a")).toEqual([
      { ...edge, gadgetId: 1 },
      { ...edge, gadgetId: 2 },
    ]);
    gadgets.add(3);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
    for (let [rawKey, profileId] of [[key, "b"], [copy, "c"]]) {
      await redeem(mgr, rawKey, profileId);
      expect(mgr.getEffectiveAccess(profileId)).toEqual(only(1, 2));
    }
  });

  it("freezes a link to every gadget of a one-gadget workspace to an ordinary gadget link", () => {
    let { storage, host } = makeMigrationManager([5]);
    seedLink(storage, "k1", OWNER, "use");

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, "k1")).toMatchObject({ role: "use", gadgetId: 5 });
    expect(link(storage, "k1")).not.toHaveProperty("gadgetIds");
  });

  it("revokes a link to every gadget of a workspace with none, dropping its grants", async () => {
    let { storage, gadgets, mgr, host } = makeMigrationManager([]);
    let { key, linkId } = await seedLinkWithKey(storage, OWNER);
    let copy = await copyKey(mgr, linkId);
    storage.shareKeys.put({ ...link(storage, linkId), role: "use" });
    seedCollaborator(storage, "a", [keyEdge(linkId, "use"), userEdge(OWNER, "use")]);

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, linkId).revoked).toBe(true);
    expect([...storage.shareKeys.list()].map(r => r.id)).toEqual([linkId]);
    expect(edgesOf(storage, "a")).toEqual([]);
    gadgets.add(1);
    for (let rawKey of [key, copy]) await redeem(mgr, rawKey, "b");
    expect(storage.collaborators.get("b")).toBeUndefined();
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
  });

  it("leaves newer schemas unchanged, so later gadgets do not expand frozen grants", () => {
    let { storage, host } = makeMigrationManager([1]);
    seedLink(storage, "k1", OWNER, "use");
    migrateToFrozenGadgetGrants(host);
    storage.gadgets.put({
      type: "gadget", id: 2, title: "Later", created: new Date(), bindingName: "LATER", bindings: {},
    });

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, "k1")).toMatchObject({gadgetId: 1});
    expect(link(storage, "k1")).not.toHaveProperty("gadgetIds");
    expect(storage.version.get()).toBe(7);
  });

  it("does not touch an earlier or never-initialized schema", () => {
    for (let version of [0, 5]) {
      let { storage, host } = makeMigrationManager([1]);
      storage.version.put(version);
      seedLink(storage, "k1", OWNER, "use");
      let original = link(storage, "k1");

      migrateToFrozenGadgetGrants(host);

      expect(link(storage, "k1")).toEqual(original);
      expect(storage.version.get()).toBe(version);
    }
  });

  it("excludes provisional gadgets and worktrees", () => {
    let { storage, host } = makeMigrationManager([1, 2]);
    storage.gadgets.put({...storage.gadgets.get(2)!, pending: {chatId: 10}});
    storage.gadgets.put({
      type: "worktree", id: 3, title: "Worktree", created: new Date(), chatId: 10,
      baseCommit: "base", headCommit: "base", pinBase: "base",
    });
    seedLink(storage, "k1", OWNER, "use");
    seedCollaborator(storage, "a", [userEdge(OWNER, "use")]);

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, "k1")).toMatchObject({gadgetId: 1});
    expect(link(storage, "k1")).not.toHaveProperty("gadgetIds");
    expect(edgesOf(storage, "a")).toEqual([
      expect.objectContaining({gadgetId: 1}),
    ]);
  });

  it("rolls back converted links and edges if the version stamp fails, then retries atomically", () => {
    let { storage, host } = makeMigrationManager([1, 2]);
    seedLink(storage, "k1", OWNER, "use");
    seedCollaborator(storage, "a", [userEdge(OWNER, "use")]);
    let originalLink = link(storage, "k1");
    let originalEdges = edgesOf(storage, "a");
    let stamp = vi.spyOn(storage.version, "put").mockImplementationOnce(() => {
      throw new Error("interrupted migration");
    });

    expect(() => migrateToFrozenGadgetGrants(host)).toThrow("interrupted migration");

    expect(storage.version.get()).toBe(6);
    expect(link(storage, "k1")).toEqual(originalLink);
    expect(edgesOf(storage, "a")).toEqual(originalEdges);
    stamp.mockRestore();
    migrateToFrozenGadgetGrants(host);
    expect(storage.version.get()).toBe(7);
    expect(link(storage, "k1")).toEqual({...originalLink, gadgetIds: [1, 2]});
    expect(edgesOf(storage, "a")).toEqual([
      {...originalEdges[0], gadgetId: 1}, {...originalEdges[0], gadgetId: 2},
    ]);
  });

  it("lets each migrated gadget grant be removed independently", () => {
    let { storage, mgr, host } = makeMigrationManager([1, 2]);
    seedCollaborator(storage, "a", [userEdge(OWNER, "use")]);

    migrateToFrozenGadgetGrants(host);
    mgr.removeCollaborator(owner, "a", [], 1);

    expect(mgr.getEffectiveAccess("a")).toEqual(only(2));
    expect(edgesOf(storage, "a")).toEqual([expect.objectContaining({gadgetId: 2})]);
    mgr.removeCollaborator(owner, "a", [], 2);
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
  });
});
