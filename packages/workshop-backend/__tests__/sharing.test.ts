import { describe, it, expect, vi } from "vitest";
import { createTypedStorage, collection, type Collection } from "@gadgets/typed-storage";
import {
  SharingManager, SharingStorage, accessIncludesGadget, accessIncludesLiveGadget,
} from "../src/sharing.js";
import {
  linkPolicyKey, makeOverseerStorage, type CollaboratorRecord, type LegacyCollaboratorRecord,
  type LegacyPermissionEdge, type LinkPolicyRecord, type OverseerStorage,
} from "../src/storage-schema/overseer-storage.js";
import {
  migrateToFrozenGadgetGrants, migrateToLinkPolicies, type OverseerMigrationHost,
} from "../src/storage-schema/overseer-migrations.js";
import { createWorkshopLogger } from "../src/observability.js";
import type {
  AffectedCollaborator, AiChatAuthorInfo, CollaboratorRole, CollaboratorAccess, CollaboratorGrant,
  LinkAccess, ShareTarget, WorkpieceId,
} from "@gadgets/workshop-shared/api";
import { makeMockStorage } from "./mock-storage.js";

function makeStorage(): SharingStorage {
  return createTypedStorage(makeMockStorage(), {
    collections: {
      collaborators: collection<CollaboratorRecord>()({
        primaryKey: (record: CollaboratorRecord) => record.profile.id,
      }),
      linkPolicies: collection<LinkPolicyRecord>()({
        primaryKey: (record: LinkPolicyRecord) => linkPolicyKey(record.target),
      }),
    },
  });
}

const OWNER = "owner@example.com";

// `gadgets` is the set of shareable gadget ids; tests may add or delete ids to model a gadget
// being published or deleted.
function makeManager(opts: {
  ownerInvitesOnly?: () => boolean;
  gadgets?: Iterable<WorkpieceId>;
} = {}) {
  let storage = makeStorage();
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

function ids(list: { profile: AiChatAuthorInfo }[]): string[] {
  return list.map(x => x.profile.id).toSorted();
}

const owner = { profileId: OWNER, isOwner: true };
function collab(id: string) {
  return { profileId: id, isOwner: false };
}

function invite(mgr: SharingManager, id: string, grant: CollaboratorGrant, caller = owner) {
  return mgr.addCollaborator({ caller, profile: profile(id), grant });
}

// Admit `id` through the link policy of `grant`'s target, as the Overseer does once an open
// succeeds.
function admit(mgr: SharingManager, id: string, grant: CollaboratorGrant) {
  mgr.recordLinkAdmission(profile(id), grant);
}

function setPolicy(
    mgr: SharingManager, target: ShareTarget, access: LinkAccess | null,
    keepUsers: string[] | "everyone" = [], caller = owner): AffectedCollaborator[] {
  return mgr.setLinkPolicy({ caller, target, access, keepUsers });
}

function invitedOf(storage: SharingStorage, id: string) {
  return storage.collaborators.get(id)!.invited;
}

function linkOf(storage: SharingStorage, id: string) {
  return storage.collaborators.get(id)!.link;
}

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

describe("getEffectiveAccess and getAdmissibleAccess", () => {
  it("gives the owner build and a stranger nothing while no policy is on", () => {
    let { mgr } = makeManager();
    expect(mgr.getEffectiveAccess(OWNER)).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("nobody")).toBeUndefined();
    expect(mgr.getAdmissibleAccess("nobody")).toBeUndefined();
  });

  it("reflects a collaborator's invitations, the same with or without policies", () => {
    let { mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    invite(mgr, "one", { gadgetId: 2 });
    expect(mgr.getEffectiveAccess("builder")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("one")).toEqual(only(2));
    expect(mgr.getAdmissibleAccess("one")).toEqual(only(2));
  });

  it("admits anyone to what the policies that are on give, storing nothing", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    setPolicy(mgr, { gadgetId: 3 }, "view");
    expect(mgr.getAdmissibleAccess("stranger")).toEqual(withViews([1, 3], [3]));
    expect(mgr.getEffectiveAccess("stranger")).toBeUndefined();
    expect(storage.collaborators.get("stranger")).toBeUndefined();

    setPolicy(mgr, "workspace", "join");
    expect(mgr.getAdmissibleAccess("stranger")).toEqual(BUILD);
    setPolicy(mgr, "workspace", null);
    setPolicy(mgr, { gadgetId: 1 }, null);
    expect(mgr.getAdmissibleAccess("stranger")).toEqual(withViews([3], [3]));
  });

  it("widens stored access by the policies, live where either gives it live", () => {
    let { mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", view(2));
    setPolicy(mgr, { gadgetId: 1 }, "view");
    setPolicy(mgr, { gadgetId: 2 }, "use");
    expect(mgr.getAdmissibleAccess("a")).toEqual(only(1, 2));
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1, 2], [2]));
  });

  it("confers nothing through a grant or policy naming a gadget that cannot be shared", () => {
    let { gadgets, mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", { gadgetId: 2 });
    setPolicy(mgr, { gadgetId: 3 }, "use");
    gadgets.delete(2);
    gadgets.delete(3);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
    expect(mgr.getAdmissibleAccess("stranger")).toBeUndefined();
    expect(mgr.linkGrantFor({ gadgetId: 3 })).toBeUndefined();
    expect(mgr.listLinkPolicies()).toEqual([]);
  });

  it("admits nobody by a policy once ownerInvitesOnly is set", () => {
    let { flags, mgr } = makeManagerWithFlag();
    setPolicy(mgr, "workspace", "join");
    flags.ownerInvitesOnly = true;
    expect(mgr.getAdmissibleAccess("stranger")).toBeUndefined();
    expect(mgr.linkGrantFor("workspace")).toBeUndefined();
    expect(mgr.listLinkPolicies()).toEqual([]);
  });
});

describe("recordLinkAdmission", () => {
  it("records what the policy gave as a link grant", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    expect(mgr.linkGrantFor({ gadgetId: 1 })).toEqual({ gadgetId: 1 });
    admit(mgr, "a", { gadgetId: 1 });
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
    expect(invitedOf(storage, "a")).toEqual([]);
    expect(linkOf(storage, "a")).toEqual([{ grant: { gadgetId: 1 }, at: expect.any(Date) }]);
    expect(mgr.listCollaborators()).toEqual([{
      profile: profile("a"), access: only(1),
      grants: [{ grant: { gadgetId: 1 }, created: expect.any(Date), via: "link" }],
    }]);
  });

  it("refuses, writing nothing, once the policy no longer gives the grant", () => {
    let { flags, storage, mgr } = makeManagerWithFlag();
    setPolicy(mgr, { gadgetId: 1 }, "view");
    expect(() => admit(mgr, "a", { gadgetId: 1 })).toThrow(/access to this workspace changed/);
    setPolicy(mgr, { gadgetId: 1 }, null);
    expect(() => admit(mgr, "a", view(1))).toThrow(/access to this workspace changed/);
    setPolicy(mgr, "workspace", "join");
    flags.ownerInvitesOnly = true;
    expect(() => admit(mgr, "a", "workspace")).toThrow(/access to this workspace changed/);
    expect(storage.collaborators.get("a")).toBeUndefined();
  });

  it("writes nothing when stored access already covers the grant", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    setPolicy(mgr, { gadgetId: 1 }, "view");
    admit(mgr, "a", view(1));
    expect(linkOf(storage, "a")).toEqual([]);
    admit(mgr, OWNER, view(1));
    expect(storage.collaborators.get(OWNER)).toBeUndefined();
  });

  it("widens a held link grant on reopen after the policy widened, keeping one per target", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "view");
    admit(mgr, "a", view(1));
    expect(setPolicy(mgr, { gadgetId: 1 }, "use")).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1], [1]));
    admit(mgr, "a", { gadgetId: 1 });
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
    expect(linkOf(storage, "a")).toEqual([{ grant: { gadgetId: 1 }, at: expect.any(Date) }]);
  });
});

describe("addCollaborator", () => {
  it("invites a new collaborator as the caller", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    let info = invite(mgr, "a", { gadgetId: 2 }, collab("builder"));
    expect(info).toEqual({
      profile: profile("a"), access: only(2),
      grants: [{ grant: { gadgetId: 2 }, created: expect.any(Date), via: "invite", invitedBy: "builder" }],
    });
    expect(invitedOf(storage, "a")).toEqual([
      { grant: { gadgetId: 2 }, by: "builder", at: expect.any(Date) },
    ]);
  });

  it("refuses the owner, a gadget that cannot be shared, and callers without build", () => {
    let { gadgets, storage, mgr } = makeManager();
    gadgets.delete(3);
    expect(() => invite(mgr, OWNER, "workspace")).toThrow(/owner/);
    expect(() => invite(mgr, "a", { gadgetId: 3 })).toThrow(/No such gadget/);
    invite(mgr, "user", { gadgetId: 1 });
    expect(() => invite(mgr, "a", { gadgetId: 1 }, collab("user"))).toThrow(/permission/);
    expect(() => invite(mgr, "a", { gadgetId: 1 }, collab("stranger"))).toThrow(/permission/);
    expect(storage.collaborators.get("a")).toBeUndefined();
  });

  it("never narrows: a grant their invitations already cover changes nothing", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    invite(mgr, "a", "workspace");
    invite(mgr, "a", { gadgetId: 1 }, collab("builder"));
    expect(invitedOf(storage, "a")).toEqual([
      { grant: "workspace", by: OWNER, at: expect.any(Date) },
    ]);
    invite(mgr, "b", { gadgetId: 1 });
    invite(mgr, "b", view(1), collab("builder"));
    expect(invitedOf(storage, "b")).toEqual([
      { grant: { gadgetId: 1 }, by: OWNER, at: expect.any(Date) },
    ]);
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
  });

  it("replaces their invitation to the same target, keeping those to others", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    invite(mgr, "a", view(1));
    invite(mgr, "a", { gadgetId: 2 });
    invite(mgr, "a", { gadgetId: 1 }, collab("builder"));
    expect(invitedOf(storage, "a")).toEqual([
      { grant: { gadgetId: 2 }, by: OWNER, at: expect.any(Date) },
      { grant: { gadgetId: 1 }, by: "builder", at: expect.any(Date) },
    ]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
  });

  it("lets only the owner invite once ownerInvitesOnly is set", () => {
    let { flags, mgr } = makeManagerWithFlag();
    invite(mgr, "builder", "workspace");
    flags.ownerInvitesOnly = true;
    expect(() => invite(mgr, "a", { gadgetId: 1 }, collab("builder"))).toThrow(/Only the workspace owner/);
    expect(invite(mgr, "a", { gadgetId: 1 }).access).toEqual(only(1));
  });
});

describe("changeCollaboratorAccess", () => {
  it("narrows a live gadget to a view and back, as the caller's invitation", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", { gadgetId: 2 });

    let affected = mgr.changeCollaboratorAccess(
        { caller: collab("builder"), profileId: "a", gadgetId: 1, mode: "view" });
    expect(affected).toEqual([
      { profile: profile("a"), oldAccess: only(1, 2), newAccess: withViews([1, 2], [1]) },
    ]);
    expect(invitedOf(storage, "a")).toEqual([
      { grant: { gadgetId: 2 }, by: OWNER, at: expect.any(Date) },
      { grant: view(1), by: "builder", at: expect.any(Date) },
    ]);

    expect(mgr.changeCollaboratorAccess(
        { caller: owner, profileId: "a", gadgetId: 1, mode: "use" })).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1, 2));
  });

  it("deletes the link grant of that gadget only, so the policy gives it again on reopen", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    setPolicy(mgr, { gadgetId: 2 }, "use");
    admit(mgr, "a", { gadgetId: 1 });
    admit(mgr, "a", { gadgetId: 2 });

    let affected = mgr.changeCollaboratorAccess(
        { caller: owner, profileId: "a", gadgetId: 1, mode: "view" });
    expect(ids(affected)).toEqual(["a"]);
    expect(linkOf(storage, "a")).toEqual([{ grant: { gadgetId: 2 }, at: expect.any(Date) }]);
    expect(invitedOf(storage, "a")).toEqual([{ grant: view(1), by: OWNER, at: expect.any(Date) }]);
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1, 2], [1]));
    expect(mgr.getAdmissibleAccess("a")).toEqual(only(1, 2));
  });

  it("leaves grants of the workspace alone", () => {
    let { mgr } = makeManager();
    invite(mgr, "a", "workspace");
    expect(mgr.changeCollaboratorAccess(
        { caller: owner, profileId: "a", gadgetId: 1, mode: "view" })).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
  });

  it("refuses a non-collaborator, an unshareable gadget, and non-owners under ownerInvitesOnly", () => {
    let { flags, gadgets, mgr } = makeManagerWithFlag();
    invite(mgr, "builder", "workspace");
    invite(mgr, "a", { gadgetId: 1 });
    gadgets.delete(3);
    let change = (caller: { profileId: string; isOwner: boolean }, profileId: string,
                  gadgetId: WorkpieceId) =>
        mgr.changeCollaboratorAccess({ caller, profileId, gadgetId, mode: "view" });
    expect(() => change(owner, "stranger", 1)).toThrow(/not a collaborator/);
    expect(() => change(owner, "a", 3)).toThrow(/No such gadget/);
    expect(() => change(collab("a"), "a", 1)).toThrow(/permission/);
    flags.ownerInvitesOnly = true;
    expect(() => change(collab("builder"), "a", 1)).toThrow(/Only the workspace owner/);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });
});

describe("removeCollaborator", () => {
  it("removes every grant, deleting the record, and reports the loss", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 2 }, "use");
    invite(mgr, "a", { gadgetId: 1 });
    admit(mgr, "a", { gadgetId: 2 });
    expect(mgr.removeCollaborator(owner, "a")).toEqual([
      { profile: profile("a"), oldAccess: only(1, 2), newAccess: null },
    ]);
    expect(storage.collaborators.get("a")).toBeUndefined();
    // The policy still admits them again if they reopen its link.
    expect(mgr.getAdmissibleAccess("a")).toEqual(only(2));
  });

  it("removes one gadget's invitation and link grant, keeping the rest", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 2 }, "use");
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", view(2));
    admit(mgr, "a", { gadgetId: 2 });
    invite(mgr, "a", { gadgetId: 3 });

    expect(mgr.removeCollaborator(owner, "a", 2)).toEqual([
      { profile: profile("a"), oldAccess: only(1, 2, 3), newAccess: only(1, 3) },
    ]);
    expect(linkOf(storage, "a")).toEqual([]);
    expect(invitedOf(storage, "a").map(entry => entry.grant)).toEqual([{ gadgetId: 1 }, { gadgetId: 3 }]);
  });

  it("leaves a grant of the workspace when removing one gadget", () => {
    let { mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", "workspace");
    expect(mgr.removeCollaborator(owner, "a", 1)).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
  });

  it("takes nothing from the people they invited, nor the policies they set", () => {
    let { mgr } = makeManager();
    invite(mgr, "a", "workspace");
    invite(mgr, "b", "workspace", collab("a"));
    invite(mgr, "c", { gadgetId: 1 }, collab("a"));
    setPolicy(mgr, { gadgetId: 2 }, "use", [], collab("a"));

    expect(ids(mgr.removeCollaborator(owner, "a"))).toEqual(["a"]);
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("c")).toEqual(only(1));
    expect(mgr.listLinkPolicies()).toEqual([expect.objectContaining({ target: { gadgetId: 2 } })]);
  });

  it("lets any build collaborator remove anyone, but nobody else", () => {
    let { mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    invite(mgr, "user", { gadgetId: 1 });
    invite(mgr, "a", { gadgetId: 1 });
    expect(() => mgr.removeCollaborator(collab("user"), "a")).toThrow(/permission/);
    expect(() => mgr.removeCollaborator(owner, "stranger")).toThrow(/not a collaborator/);
    expect(ids(mgr.removeCollaborator(collab("builder"), "a"))).toEqual(["a"]);
  });
});

describe("setLinkPolicy", () => {
  it("turns a policy on, narrowing nobody", () => {
    let { mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    expect(setPolicy(mgr, { gadgetId: 1 }, "use", [], collab("builder"))).toEqual([]);
    expect(mgr.listLinkPolicies()).toEqual([
      { target: { gadgetId: 1 }, access: "use", updated: expect.any(Date) },
    ]);
  });

  it("refuses mismatched access, unshareable gadgets and callers without build", () => {
    let { gadgets, storage, mgr } = makeManager();
    gadgets.delete(3);
    invite(mgr, "user", { gadgetId: 1 });
    expect(() => setPolicy(mgr, "workspace", "use")).toThrow(/only let people join/);
    expect(() => setPolicy(mgr, { gadgetId: 1 }, "join")).toThrow(/only let people use or view/);
    expect(() => setPolicy(mgr, { gadgetId: 3 }, "use")).toThrow(/No such gadget/);
    expect(() => setPolicy(mgr, { gadgetId: 1 }, "use", [], collab("user"))).toThrow(/permission/);
    expect(() => mgr.previewSetLinkPolicy(collab("user"), { gadgetId: 1 }, null)).toThrow(/permission/);
    expect([...storage.linkPolicies.list()]).toEqual([]);
  });

  it("deletes the link grants it recorded when turned off, leaving invitations", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    admit(mgr, "a", { gadgetId: 1 });
    admit(mgr, "b", { gadgetId: 1 });
    invite(mgr, "b", { gadgetId: 2 });
    invite(mgr, "c", { gadgetId: 1 });

    let affected = setPolicy(mgr, { gadgetId: 1 }, null);
    expect(affected.toSorted((x, y) => x.profile.id.localeCompare(y.profile.id))).toEqual([
      { profile: profile("a"), oldAccess: only(1), newAccess: null },
      { profile: profile("b"), oldAccess: only(1, 2), newAccess: only(2) },
    ]);
    expect(storage.collaborators.get("a")).toBeUndefined();
    expect(linkOf(storage, "b")).toEqual([]);
    expect(mgr.getEffectiveAccess("c")).toEqual(only(1));
    expect(mgr.listLinkPolicies()).toEqual([]);
  });

  it("narrows the link grants it recorded from use to view", () => {
    let { storage, mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    admit(mgr, "a", { gadgetId: 1 });
    invite(mgr, "b", { gadgetId: 1 });

    expect(setPolicy(mgr, { gadgetId: 1 }, "view")).toEqual([
      { profile: profile("a"), oldAccess: only(1), newAccess: withViews([1], [1]) },
    ]);
    expect(linkOf(storage, "a")).toEqual([{ grant: view(1), at: expect.any(Date) }]);
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
  });

  it("widens nobody until they reopen the link", () => {
    let { mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "view");
    admit(mgr, "a", view(1));
    expect(setPolicy(mgr, { gadgetId: 1 }, "use")).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(withViews([1], [1]));
    expect(mgr.getAdmissibleAccess("a")).toEqual(only(1));
  });

  it("turning the workspace link off takes nothing from those its joiners invited", () => {
    let { mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    admit(mgr, "a", "workspace");
    invite(mgr, "b", { gadgetId: 1 }, collab("a"));
    expect(ids(setPolicy(mgr, "workspace", null))).toEqual(["a"]);
    expect(mgr.getEffectiveAccess("a")).toBeUndefined();
    expect(mgr.getEffectiveAccess("b")).toEqual(only(1));
  });

  it("keeps the listed users' lost access as invitations from the caller", () => {
    let { storage, mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    setPolicy(mgr, { gadgetId: 1 }, "use");
    admit(mgr, "a", { gadgetId: 1 });
    admit(mgr, "b", { gadgetId: 1 });

    expect(ids(setPolicy(mgr, { gadgetId: 1 }, null, ["a"], collab("builder")))).toEqual(["b"]);
    expect(storage.collaborators.get("a")).toEqual({
      profile: profile("a"), link: [],
      invited: [{ grant: { gadgetId: 1 }, by: "builder", at: expect.any(Date) }],
    });
    expect(storage.collaborators.get("b")).toBeUndefined();
  });

  it("keeps a listed user's live access when narrowing", () => {
    let { mgr } = makeManager();
    setPolicy(mgr, { gadgetId: 1 }, "use");
    admit(mgr, "a", { gadgetId: 1 });
    expect(setPolicy(mgr, { gadgetId: 1 }, "view", ["a"])).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(only(1));
  });

  it("keeps everyone with \"everyone\", including whoever was admitted since the preview", () => {
    let { mgr } = makeManager();
    setPolicy(mgr, "workspace", "join");
    admit(mgr, "a", "workspace");
    expect(ids(mgr.previewSetLinkPolicy(owner, "workspace", null))).toEqual(["a"]);
    admit(mgr, "b", "workspace");

    expect(setPolicy(mgr, "workspace", null, "everyone")).toEqual([]);
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
    expect(mgr.listCollaborators().flatMap(info => info.grants.map(grant => grant.via)))
        .toEqual(["invite", "invite"]);
  });

  it("refuses anything but off once ownerInvitesOnly is set", () => {
    let { flags, storage, mgr } = makeManagerWithFlag();
    storage.linkPolicies.put({ target: { gadgetId: 1 }, access: "use", updated: new Date() });
    flags.ownerInvitesOnly = true;
    expect(() => setPolicy(mgr, "workspace", "join")).toThrow(/sensitive data/);
    expect(() => setPolicy(mgr, { gadgetId: 2 }, "view")).toThrow(/sensitive data/);
    expect(setPolicy(mgr, { gadgetId: 1 }, null)).toEqual([]);
    expect([...storage.linkPolicies.list()]).toEqual([]);
  });
});

describe("previewSetLinkPolicy", () => {
  // Collaborators holding link grants and invitations of gadget 1 under a policy giving `from`.
  function seeded(from: "use" | "view") {
    let made = makeManager();
    let { mgr } = made;
    setPolicy(mgr, { gadgetId: 1 }, from);
    setPolicy(mgr, "workspace", "join");
    let grant: CollaboratorGrant = from === "use" ? { gadgetId: 1 } : view(1);
    admit(mgr, "linked", grant);
    admit(mgr, "both", grant);
    invite(mgr, "both", { gadgetId: 2 });
    invite(mgr, "invited", { gadgetId: 1 });
    admit(mgr, "joined", "workspace");
    return made;
  }

  it("reports exactly what setLinkPolicy then narrows, changing nothing itself", () => {
    let cases: [ShareTarget, "use" | "view", LinkAccess | null][] = [
      [{ gadgetId: 1 }, "use", null], [{ gadgetId: 1 }, "use", "view"],
      [{ gadgetId: 1 }, "use", "use"], [{ gadgetId: 1 }, "view", "use"],
      [{ gadgetId: 1 }, "view", null], ["workspace", "use", null], ["workspace", "use", "join"],
    ];
    for (let [target, from, to] of cases) {
      let { storage, mgr } = seeded(from);
      let before = mgr.listCollaborators();
      let preview = mgr.previewSetLinkPolicy(owner, target, to);
      expect(mgr.listCollaborators()).toEqual(before);
      expect([...storage.linkPolicies.list()]).toHaveLength(2);
      expect(setPolicy(mgr, target, to)).toEqual(preview);
    }
  });
});

describe("applyOwnerInvitesOnly", () => {
  it("deletes every policy, link grant and invitation but the owner's, reporting who lost", () => {
    let { flags, storage, mgr } = makeManagerWithFlag();
    invite(mgr, "builder", "workspace");
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", { gadgetId: 2 }, collab("builder"));
    invite(mgr, "b", "workspace", collab("builder"));
    setPolicy(mgr, { gadgetId: 3 }, "use");
    admit(mgr, "c", { gadgetId: 3 });

    let baseline = mgr.snapshotAccess();
    flags.ownerInvitesOnly = true;
    let affected = mgr.applyOwnerInvitesOnly(baseline);

    expect(affected.toSorted((x, y) => x.profile.id.localeCompare(y.profile.id))).toEqual([
      { profile: profile("a"), oldAccess: only(1, 2), newAccess: only(1) },
      { profile: profile("b"), oldAccess: BUILD, newAccess: null },
      { profile: profile("c"), oldAccess: only(3), newAccess: null },
    ]);
    expect([...storage.linkPolicies.list()]).toEqual([]);
    expect(storage.collaborators.get("b")).toBeUndefined();
    expect(storage.collaborators.get("c")).toBeUndefined();
    expect(invitedOf(storage, "a")).toEqual([{ grant: { gadgetId: 1 }, by: OWNER, at: expect.any(Date) }]);
    expect(mgr.getEffectiveAccess("builder")).toEqual(BUILD);
  });
});

describe("listCollaborators", () => {
  it("lists each collaborator's counted grants and effective access", () => {
    let { mgr } = makeManager();
    invite(mgr, "builder", "workspace");
    setPolicy(mgr, { gadgetId: 2 }, "view");
    invite(mgr, "a", { gadgetId: 1 }, collab("builder"));
    admit(mgr, "a", view(2));

    expect(mgr.listCollaborators()).toEqual([
      {
        profile: profile("builder"), access: BUILD,
        grants: [{ grant: "workspace", created: expect.any(Date), via: "invite", invitedBy: OWNER }],
      },
      {
        profile: profile("a"), access: withViews([1, 2], [2]),
        grants: [
          { grant: { gadgetId: 1 }, created: expect.any(Date), via: "invite", invitedBy: "builder" },
          { grant: view(2), created: expect.any(Date), via: "link" },
        ],
      },
    ].toSorted((x, y) => (x.profile.id < y.profile.id ? -1 : 1)));
  });

  it("omits collaborators whose grants confer nothing", () => {
    let { gadgets, mgr } = makeManager();
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "b", { gadgetId: 2 });
    gadgets.delete(2);
    expect(ids(mgr.listCollaborators())).toEqual(["a"]);
  });

  it("counts only the owner's invitations once ownerInvitesOnly is set", () => {
    let { flags, mgr } = makeManagerWithFlag();
    invite(mgr, "builder", "workspace");
    invite(mgr, "a", { gadgetId: 1 });
    invite(mgr, "a", { gadgetId: 2 }, collab("builder"));
    invite(mgr, "b", { gadgetId: 2 }, collab("builder"));
    setPolicy(mgr, { gadgetId: 3 }, "use");
    admit(mgr, "c", { gadgetId: 3 });
    flags.ownerInvitesOnly = true;

    let byId = new Map(mgr.listCollaborators().map(info => [info.profile.id, info]));
    expect([...byId.keys()].toSorted()).toEqual(["a", "builder"]);
    expect(byId.get("a")).toEqual({
      profile: profile("a"), access: only(1),
      grants: [{ grant: { gadgetId: 1 }, created: expect.any(Date), via: "invite", invitedBy: OWNER }],
    });
    expect(mgr.getEffectiveAccess("b")).toBeUndefined();
    expect(mgr.getEffectiveAccess("c")).toBeUndefined();
  });
});

// --- Migrations, over legacy (pre-version-12) permission graph shapes ---

// A user edge. Legacy `use` edges without a gadget are seeded only for the version 7 migration.
function userEdge(sharer: string, role: CollaboratorRole = "build", gadgetId?: WorkpieceId)
    : LegacyPermissionEdge {
  return { type: "user", sharer, created: new Date(), role, ...(gadgetId !== undefined ? { gadgetId } : {}) };
}

function gadgetEdge(sharer: string, gadgetId: WorkpieceId, mode?: "view"): LegacyPermissionEdge {
  return { ...userEdge(sharer, "use", gadgetId), ...(mode ? { mode } : {}) };
}

function keyEdge(keyId: string, role: CollaboratorRole = "build", gadgetId?: WorkpieceId)
    : LegacyPermissionEdge {
  return { type: "shareKey", keyId, created: new Date(), role, ...(gadgetId !== undefined ? { gadgetId } : {}) };
}

function legacyCollaborators(storage: OverseerStorage): Collection<LegacyCollaboratorRecord> {
  return storage.collaborators as unknown as Collection<LegacyCollaboratorRecord>;
}

function seedLegacy(storage: OverseerStorage, id: string, addedBy: LegacyPermissionEdge[]) {
  legacyCollaborators(storage).put({ profile: profile(id), addedBy });
}

function edgesOf(storage: OverseerStorage, id: string): LegacyPermissionEdge[] {
  return legacyCollaborators(storage).get(id)!.addedBy;
}

// Seed a share link. A link is stored as its first key, so `linkId` is that key's hash -- which is
// what `shareKey` edges reference.
function seedLink(
    storage: OverseerStorage, linkId: string, createdBy: string,
    role: CollaboratorRole = "build", fields: { gadgetId?: WorkpieceId; gadgetIds?: WorkpieceId[];
      mode?: "view"; revoked?: boolean } = {}) {
  storage.shareKeys.put({ id: linkId, created: new Date(), createdBy, role, ...fields });
}

function link(storage: OverseerStorage, linkId: string) {
  let record = storage.shareKeys.get(linkId)!;
  if (record.alias !== undefined) throw new Error(`${linkId} is an alias, not a link`);
  return record;
}

// A minimal OverseerMigrationHost at schema `version`, with `gadgetIds` as shareable gadgets.
function makeMigrationHost(version: number, gadgetIds: WorkpieceId[],
                           opts: { initialized?: boolean } = {}) {
  let raw = makeMockStorage();
  let storage = makeOverseerStorage(raw);
  storage.version.put(version);
  for (let id of gadgetIds) {
    storage.gadgets.put({
      type: "gadget", id, title: `Gadget ${id}`, created: new Date(), bindingName: `GADGET_${id}`,
      bindings: {},
    });
  }
  let whoami = vi.fn(async () => profile(OWNER));
  let host = {
    storage, ctx: { storage: raw }, logger: createWorkshopLogger("test.sharing-migration"),
    ownerId: opts.initialized === false ? undefined : "owner-user-do",
    ownerUserDo: () => ({ whoami }),
  } as unknown as OverseerMigrationHost;
  return { storage, host, whoami };
}

describe("migrateToFrozenGadgetGrants", () => {
  it("splits each grant of every gadget into one edge per gadget, keeping who gave it", () => {
    let { storage, host } = makeMigrationHost(6, [2, 1]);
    let direct = { ...userEdge(OWNER, "use"), note: "trip" };
    seedLegacy(storage, "builder", [userEdge(OWNER, "build")]);
    seedLegacy(storage, "a", [direct, gadgetEdge(OWNER, 2)]);
    seedLegacy(storage, "b", [userEdge("builder", "use")]);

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
  });

  it("freezes a link to every gadget to those gadgets, with its recipients' edges", () => {
    let { storage, host } = makeMigrationHost(6, [1, 2]);
    seedLink(storage, "k1", OWNER, "use");
    let original = { ...link(storage, "k1"), note: "trip" };
    storage.shareKeys.put(original);
    let edge = keyEdge("k1", "use");
    seedLegacy(storage, "a", [edge]);

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, "k1")).toEqual({ ...original, gadgetIds: [1, 2] });
    expect(edgesOf(storage, "a")).toEqual([{ ...edge, gadgetId: 1 }, { ...edge, gadgetId: 2 }]);
  });

  it("freezes a link to every gadget of a one-gadget workspace to an ordinary gadget link", () => {
    let { storage, host } = makeMigrationHost(6, [5]);
    seedLink(storage, "k1", OWNER, "use");

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, "k1")).toMatchObject({ role: "use", gadgetId: 5 });
    expect(link(storage, "k1")).not.toHaveProperty("gadgetIds");
  });

  it("revokes a link to every gadget of a workspace with none, dropping its grants", () => {
    let { storage, host } = makeMigrationHost(6, []);
    seedLink(storage, "k1", OWNER, "use");
    storage.shareKeys.put({ id: "k2", alias: "k1" });
    seedLegacy(storage, "a", [keyEdge("k1", "use"), userEdge(OWNER, "use")]);

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, "k1").revoked).toBe(true);
    expect([...storage.shareKeys.list()].map(r => r.id)).toEqual(["k1"]);
    expect(edgesOf(storage, "a")).toEqual([]);
  });

  it("leaves newer schemas unchanged, so later gadgets do not expand frozen grants", () => {
    let { storage, host } = makeMigrationHost(6, [1]);
    seedLink(storage, "k1", OWNER, "use");
    migrateToFrozenGadgetGrants(host);
    storage.gadgets.put({
      type: "gadget", id: 2, title: "Later", created: new Date(), bindingName: "LATER", bindings: {},
    });

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, "k1")).toMatchObject({ gadgetId: 1 });
    expect(link(storage, "k1")).not.toHaveProperty("gadgetIds");
    expect(storage.version.get()).toBe(7);
  });

  it("does not touch an earlier or never-initialized schema", () => {
    for (let version of [0, 5]) {
      let { storage, host } = makeMigrationHost(version, [1]);
      seedLink(storage, "k1", OWNER, "use");
      let original = link(storage, "k1");

      migrateToFrozenGadgetGrants(host);

      expect(link(storage, "k1")).toEqual(original);
      expect(storage.version.get()).toBe(version);
    }
  });

  it("excludes provisional gadgets and worktrees", () => {
    let { storage, host } = makeMigrationHost(6, [1, 2]);
    storage.gadgets.put({ ...storage.gadgets.get(2)!, pending: { chatId: 10 } });
    storage.gadgets.put({
      type: "worktree", id: 3, title: "Worktree", created: new Date(), chatId: 10,
      baseCommit: "base", headCommit: "base", pinBase: "base",
    });
    seedLink(storage, "k1", OWNER, "use");
    seedLegacy(storage, "a", [userEdge(OWNER, "use")]);

    migrateToFrozenGadgetGrants(host);

    expect(link(storage, "k1")).toMatchObject({ gadgetId: 1 });
    expect(link(storage, "k1")).not.toHaveProperty("gadgetIds");
    expect(edgesOf(storage, "a")).toEqual([expect.objectContaining({ gadgetId: 1 })]);
  });

  it("rolls back converted links and edges if the version stamp fails, then retries atomically", () => {
    let { storage, host } = makeMigrationHost(6, [1, 2]);
    seedLink(storage, "k1", OWNER, "use");
    seedLegacy(storage, "a", [userEdge(OWNER, "use")]);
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
    expect(link(storage, "k1")).toEqual({ ...originalLink, gadgetIds: [1, 2] });
    expect(edgesOf(storage, "a")).toEqual([
      { ...originalEdges[0], gadgetId: 1 }, { ...originalEdges[0], gadgetId: 2 },
    ]);
  });
});

describe("migrateToLinkPolicies", () => {
  // A manager over the migrated storage, as the Overseer builds it.
  function managerOver(storage: OverseerStorage, gadgetIds: WorkpieceId[]) {
    let gadgets = new Set(gadgetIds);
    return new SharingManager(
        storage, OWNER, () => storage.ownerInvitesOnly.get(), id => gadgets.has(id));
  }

  function invited(storage: OverseerStorage, id: string) {
    let record = storage.collaborators.get(id);
    return record && { invited: record.invited.map(({ grant, by }) => ({ grant, by })), link: record.link };
  }

  it("freezes a transitive build chain into invitations, and link grants into share link grants",
      async () => {
    let { storage, host } = makeMigrationHost(13, [1, 2]);
    let joined = new Date("2025-03-04T05:06:07Z");
    seedLegacy(storage, "a", [{ ...userEdge(OWNER, "build"), created: joined }]);
    seedLegacy(storage, "b", [userEdge("a", "build")]);
    seedLegacy(storage, "c", [gadgetEdge("b", 1), gadgetEdge("b", 2, "view")]);
    seedLink(storage, "k-a", "a", "use", { gadgetId: 2 });
    storage.shareKeys.put({ id: "k-a-copy", alias: "k-a" });
    seedLegacy(storage, "d", [keyEdge("k-a", "use")]);
    // An edge from before roles existed gave build.
    seedLegacy(storage, "e", [{ type: "user", sharer: "b", created: new Date() }]);

    await migrateToLinkPolicies(host);

    expect(storage.collaborators.get("a")).toEqual({
      profile: profile("a"), invited: [{ grant: "workspace", by: OWNER, at: joined }], link: [],
    });
    expect(invited(storage, "b")).toEqual({ invited: [{ grant: "workspace", by: "a" }], link: [] });
    expect(invited(storage, "c")).toEqual({
      invited: [{ grant: { gadgetId: 1 }, by: "b" }, { grant: view(2), by: "b" }], link: [],
    });
    expect(invited(storage, "d")).toEqual({ invited: [],
      link: [{ grant: { gadgetId: 2 }, at: expect.any(Date), shareLink: "k-a" }] });
    expect(invited(storage, "e")).toEqual({ invited: [{ grant: "workspace", by: "b" }], link: [] });
    expect([...storage.shareKeys.list()].map(record => record.id).toSorted())
        .toEqual(["k-a", "k-a-copy"]);
    expect([...storage.linkPolicies.list()]).toEqual([]);
    expect(storage.version.get()).toBe(14);

    let mgr = managerOver(storage, [1, 2]);
    expect(mgr.getEffectiveAccess("b")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("c")).toEqual(withViews([1, 2], [2]));
    expect(mgr.getEffectiveAccess("d")).toEqual(only(2));
    expect(mgr.getAdmissibleAccess("stranger")).toBeUndefined();
  });

  it("prefers the owner's grant of a target unless another gives more", async () => {
    let { storage, host } = makeMigrationHost(13, [1, 2]);
    seedLegacy(storage, "builder", [userEdge(OWNER, "build")]);
    seedLegacy(storage, "a", [gadgetEdge("builder", 1), gadgetEdge(OWNER, 1)]);
    seedLegacy(storage, "b", [gadgetEdge(OWNER, 1, "view"), gadgetEdge("builder", 1)]);
    seedLegacy(storage, "c", [userEdge("builder", "build"), userEdge(OWNER, "build")]);
    // A builder's gadget grants are covered by their build.
    seedLegacy(storage, "d", [gadgetEdge(OWNER, 1), userEdge("builder", "build")]);

    await migrateToLinkPolicies(host);

    expect(invited(storage, "a")!.invited).toEqual([{ grant: { gadgetId: 1 }, by: OWNER }]);
    expect(invited(storage, "b")!.invited).toEqual([{ grant: { gadgetId: 1 }, by: "builder" }]);
    expect(invited(storage, "c")!.invited).toEqual([{ grant: "workspace", by: OWNER }]);
    expect(invited(storage, "d")!.invited).toEqual([{ grant: "workspace", by: "builder" }]);
  });

  it("drops grants the graph no longer counted, and collaborators left with none", async () => {
    let { storage, host } = makeMigrationHost(13, [1, 2]);
    seedLink(storage, "revoked", OWNER, "build", { revoked: true });
    seedLegacy(storage, "via-revoked", [keyEdge("revoked")]);
    seedLegacy(storage, "via-missing", [keyEdge("missing")]);
    // A use collaborator's link and grants confer nothing.
    seedLegacy(storage, "user", [gadgetEdge(OWNER, 1)]);
    seedLink(storage, "by-user", "user", "use", { gadgetId: 1 });
    seedLegacy(storage, "via-user-link", [keyEdge("by-user", "use")]);
    seedLegacy(storage, "via-user", [gadgetEdge("user", 2)]);
    // A removed sharer's grants, and a cycle unreachable from the owner, confer nothing.
    seedLegacy(storage, "via-removed", [userEdge("removed", "build")]);
    seedLegacy(storage, "x", [userEdge("y", "build")]);
    seedLegacy(storage, "y", [userEdge("x", "build")]);
    // A grant from a valid link survives beside a dropped one.
    seedLink(storage, "by-owner", OWNER, "use", { gadgetId: 2 });
    seedLegacy(storage, "mixed", [keyEdge("revoked"), keyEdge("by-owner", "use")]);

    await migrateToLinkPolicies(host);

    expect([...storage.collaborators.list()].map(r => r.profile.id).toSorted())
        .toEqual(["mixed", "user"]);
    expect(invited(storage, "mixed")).toEqual({ invited: [],
      link: [{ grant: { gadgetId: 2 }, at: expect.any(Date), shareLink: "by-owner" }] });
    // The revoked link is deleted; the others keep working.
    expect([...storage.shareKeys.list()].map(record => record.id).toSorted())
        .toEqual(["by-owner", "by-user"]);
  });

  it("keeps only the owner's user edges once ownerInvitesOnly is set", async () => {
    let { storage, host } = makeMigrationHost(13, [1, 2]);
    storage.ownerInvitesOnly.put(true);
    seedLegacy(storage, "a", [userEdge(OWNER, "build")]);
    seedLegacy(storage, "b", [userEdge("a", "build")]);
    seedLink(storage, "by-owner", OWNER, "build");
    seedLegacy(storage, "c", [keyEdge("by-owner")]);
    seedLegacy(storage, "d", [gadgetEdge(OWNER, 1), gadgetEdge("a", 2)]);

    await migrateToLinkPolicies(host);

    expect([...storage.collaborators.list()].map(r => r.profile.id).toSorted()).toEqual(["a", "d"]);
    expect(invited(storage, "d")!.invited).toEqual([{ grant: { gadgetId: 1 }, by: OWNER }]);
    let mgr = managerOver(storage, [1, 2]);
    expect(mgr.getEffectiveAccess("a")).toEqual(BUILD);
    expect(mgr.getEffectiveAccess("d")).toEqual(only(1));
  });

  it("drops grants of gadgets that cannot be shared", async () => {
    let { storage, host } = makeMigrationHost(13, [1, 2]);
    storage.gadgets.put({ ...storage.gadgets.get(2)!, pending: { chatId: 10 } });
    storage.gadgets.put({
      type: "worktree", id: 4, title: "Worktree", created: new Date(), chatId: 10,
      baseCommit: "base", headCommit: "base", pinBase: "base",
    });
    seedLegacy(storage, "a", [gadgetEdge(OWNER, 2), gadgetEdge(OWNER, 3), gadgetEdge(OWNER, 4)]);
    seedLegacy(storage, "b", [gadgetEdge(OWNER, 1), gadgetEdge(OWNER, 3)]);
    seedLink(storage, "multi", OWNER, "use", { gadgetIds: [1, 3] });
    seedLegacy(storage, "c", [keyEdge("multi", "use", 1), keyEdge("multi", "use", 3)]);

    await migrateToLinkPolicies(host);

    expect(storage.collaborators.get("a")).toBeUndefined();
    expect(invited(storage, "b")!.invited).toEqual([{ grant: { gadgetId: 1 }, by: OWNER }]);
    expect(invited(storage, "c")).toEqual({ invited: [],
      link: [{ grant: { gadgetId: 1 }, at: expect.any(Date), shareLink: "multi" }] });
  });

  it("does nothing at any version but 13", async () => {
    for (let version of [12, 14]) {
      let { storage, host, whoami } = makeMigrationHost(version, [1]);
      seedLegacy(storage, "a", [userEdge(OWNER, "build")]);
      seedLink(storage, "k1", OWNER);

      await migrateToLinkPolicies(host);

      expect(edgesOf(storage, "a")).toEqual([expect.objectContaining({ sharer: OWNER })]);
      expect(link(storage, "k1")).toMatchObject({ createdBy: OWNER });
      expect(storage.version.get()).toBe(version);
      expect(whoami).not.toHaveBeenCalled();
    }
  });

  it("asks the owner's account only for a graph, and wipes one of a never-initialized workspace",
      async () => {
    let empty = makeMigrationHost(13, [1]);
    await migrateToLinkPolicies(empty.host);
    expect(empty.whoami).not.toHaveBeenCalled();
    expect(empty.storage.version.get()).toBe(14);

    let orphan = makeMigrationHost(13, [1], { initialized: false });
    seedLegacy(orphan.storage, "a", [userEdge(OWNER, "build")]);
    seedLink(orphan.storage, "k1", OWNER);
    await migrateToLinkPolicies(orphan.host);
    expect(orphan.whoami).not.toHaveBeenCalled();
    expect([...orphan.storage.collaborators.list()]).toEqual([]);
    expect([...orphan.storage.shareKeys.list()].map(record => record.id)).toEqual(["k1"]);
    expect(orphan.storage.version.get()).toBe(14);
  });

  it("rolls back if the version stamp fails, then retries", async () => {
    let { storage, host } = makeMigrationHost(13, [1]);
    seedLegacy(storage, "a", [gadgetEdge(OWNER, 1)]);
    seedLink(storage, "k1", OWNER);
    let originalEdges = edgesOf(storage, "a");
    let stamp = vi.spyOn(storage.version, "put").mockImplementationOnce(() => {
      throw new Error("interrupted migration");
    });

    await expect(migrateToLinkPolicies(host)).rejects.toThrow("interrupted migration");

    expect(storage.version.get()).toBe(13);
    expect(edgesOf(storage, "a")).toEqual(originalEdges);
    expect(link(storage, "k1")).toMatchObject({ createdBy: OWNER });
    stamp.mockRestore();
    await migrateToLinkPolicies(host);
    expect(storage.version.get()).toBe(14);
    expect(invited(storage, "a")!.invited).toEqual([{ grant: { gadgetId: 1 }, by: OWNER }]);
  });
});
