// Collaborator authorization and sharing logic for a workspace's Overseer.
//
// This module owns all manipulation of the `collaborators` and `linkPolicies` storage collections.
// It deliberately performs no RPC: anything that requires talking to a User DO (resolving a
// profile from a username, fetching the owner's profile, notifying a user that a workspace was
// opened, etc.) stays in the Overseer, which passes resolved values into this module.
//
// ACCESS: A collaborator holds "build" access to the whole workspace, or "use" access to some of
// its gadgets, each live or only as a static snapshot ("view"; see CollaboratorAccess). What they
// hold is the union of their grants (see CollaboratorRecord): invitations, which a sharer gave
// them, and link grants, which a target's link policy recorded when it admitted them. A live grant
// of a gadget covers a view of it. Nothing is transitive: a grant counts however its sharer's own
// access changes later.
//
// LINK POLICIES: each target -- the workspace, or one gadget -- has at most one link policy, saying
// what opening its link gives anyone (see LinkPolicyRecord). The link is the target's own URL, so
// a policy admits whoever opens it: `getAdmissibleAccess` adds what the policies give to what is
// stored, and the Overseer records a link grant (`recordLinkAdmission`) only once an admission it
// allowed has succeeded. Policy changes apply to stored link grants at once: turning a policy off
// deletes them and narrowing it narrows them, while widening it widens nobody until they reopen
// the link.
//
// SHARE LINKS: what sharing made before link policies. Each is a random key (only its hash is
// stored) giving whoever redeems it a grant of the workspace or of some gadgets, which they keep as
// link grants naming the link until it is deleted. None can be made anymore; those already shared
// keep working, and can be copied (another key) or deleted. A link admits nobody while its creator
// is neither the owner nor a "build" collaborator.
//
// NOTE: The sensitive-data (`containsRestrictedData`) policy intentionally does NOT live here; the
// Overseer enforces it. The one exception is the `ownerInvitesOnly` flag, which the Overseer
// supplies as a hook: once it is set, only the owner's invitations count and no policy admits
// anyone, so it narrows what `computeEffectiveAccess` counts and must be checked synchronously
// with each grant's storage write.

import {
  createOpenWorkspaceError, OPEN_WORKSPACE_ERROR_CODES, type AiChatAuthorInfo, type CollaboratorInfo,
  type CollaboratorGrantInfo, type CollaboratorAccess, type CollaboratorGrant,
  type AffectedCollaborator, type LinkAccess, type LinkPolicyInfo, type ShareTarget,
  type WorkpieceId,
} from "@gadgets/workshop-shared/api";
import type { Collection, NonUniqueIndex, TypedStorage } from "@gadgets/typed-storage";
import {
  linkPolicyKey, type CollaboratorRecord, type InvitedGrant, type LinkGrant, type LinkPolicyRecord,
  type ShareKeyRecord, type ShareLinkRecord,
} from "./storage-schema/overseer-storage";

/**
 * Why a share key granted nothing (see SharingManager.redeemShareKey): no key has its hash, its
 * link is revoked, or none of the gadgets its link grants can still be shared.
 */
export type UnredeemedShareKey = "unknown" | "revoked" | "unshareable";

const BUILD: CollaboratorAccess = {role: "build"};

/**
 * Whether `access` lets its holder open gadget `gadgetId`, live or only as a snapshot. Says
 * nothing about whether that gadget exists: a grant naming a gadget that doesn't confers nothing
 * (see SharingManager), but "build" includes every id.
 */
export function accessIncludesGadget(access: CollaboratorAccess, gadgetId: WorkpieceId): boolean {
  return access.role === "build" || access.gadgetIds.includes(gadgetId);
}

/** Whether `access` lets its holder open gadget `gadgetId` live (see accessIncludesGadget). */
export function accessIncludesLiveGadget(access: CollaboratorAccess, gadgetId: WorkpieceId)
    : boolean {
  return access.role === "build" ||
      (access.gadgetIds.includes(gadgetId) && !access.viewOnly?.includes(gadgetId));
}

// "use" of `gadgetIds`, those of them in `viewOnly` only as snapshots, omitting the field when
// there are none.
function useAccess(gadgetIds: WorkpieceId[], viewOnly: WorkpieceId[] = []): CollaboratorAccess {
  return viewOnly.length > 0 ? {role: "use", gadgetIds, viewOnly} : {role: "use", gadgetIds};
}

// Whether `a` grants everything `b` does. A live grant of a gadget covers a view of it.
function accessCovers(a: CollaboratorAccess, b: CollaboratorAccess): boolean {
  if (a.role === "build") return true;
  if (b.role === "build") return false;
  return b.gadgetIds.every(id => accessIncludesGadget(a, id) &&
      (!accessIncludesLiveGadget(b, id) || accessIncludesLiveGadget(a, id)));
}

// What either `a` or `b` grants.
function unionAccess(a: CollaboratorAccess, b: CollaboratorAccess): CollaboratorAccess {
  if (a.role === "build" || b.role === "build") return BUILD;
  let gadgetIds = [...new Set([...a.gadgetIds, ...b.gadgetIds])].toSorted((x, y) => x - y);
  return useAccess(gadgetIds, gadgetIds.filter(
      id => !accessIncludesLiveGadget(a, id) && !accessIncludesLiveGadget(b, id)));
}

// The grants giving what `prior` gives that `now` does not cover (see accessCovers).
function lostGrants(prior: CollaboratorAccess, now: CollaboratorAccess | undefined)
    : CollaboratorGrant[] {
  if (prior.role === "build") return now?.role === "build" ? [] : ["workspace"];
  return prior.gadgetIds.flatMap((gadgetId): CollaboratorGrant[] => {
    let live = accessIncludesLiveGadget(prior, gadgetId);
    if (now && (live ? accessIncludesLiveGadget(now, gadgetId) : accessIncludesGadget(now, gadgetId))) {
      return [];
    }
    return [live ? {gadgetId} : {gadgetId, mode: "view"}];
  });
}

// What `grant` gives, as access.
function grantAccess(grant: CollaboratorGrant): CollaboratorAccess {
  if (grant === "workspace") return BUILD;
  return useAccess([grant.gadgetId], grant.mode === "view" ? [grant.gadgetId] : []);
}

// What `grant` applies to.
function grantTarget(grant: CollaboratorGrant): ShareTarget {
  return grant === "workspace" ? "workspace" : {gadgetId: grant.gadgetId};
}

// Whether grants `a` and `b` apply to the same target.
function sameTarget(a: CollaboratorGrant, b: CollaboratorGrant): boolean {
  return linkPolicyKey(grantTarget(a)) === linkPolicyKey(grantTarget(b));
}

// The grant a policy gives anyone who opens its target's link.
function policyGrant(policy: Pick<LinkPolicyRecord, "target" | "access">): CollaboratorGrant {
  let {target, access} = policy;
  if (target === "workspace") return "workspace";
  return access === "view" ? {gadgetId: target.gadgetId, mode: "view"} : {gadgetId: target.gadgetId};
}

// What `grant` gives that `policy`, for the same target, also gives: a gadget's view if either
// gives only that.
function narrowToPolicy(grant: CollaboratorGrant, policy: CollaboratorGrant): CollaboratorGrant {
  if (grant === "workspace" || policy === "workspace") return grant;
  return grant.mode === "view" || policy.mode === "view"
      ? {gadgetId: grant.gadgetId, mode: "view"} : {gadgetId: grant.gadgetId};
}

// Fixed 256-bit key used to domain-separate share key hashes from other hashes in the system.
// Not secret -- it only provides personalization.
const SHARE_KEY_HMAC_KEY = new Uint8Array([
  0x09, 0x2a, 0x64, 0x37, 0xae, 0x8a, 0xce, 0x43,
  0x03, 0x81, 0x17, 0xed, 0x5b, 0x0c, 0x4a, 0xca,
  0x82, 0x23, 0x41, 0x11, 0x0b, 0x28, 0x48, 0x8f,
  0x57, 0x53, 0x25, 0x2a, 0xda, 0xa0, 0xbf, 0xd7,
]);

// Compute the storage ID (HMAC-SHA-256 hex) for a raw share key. The raw key is never stored
// server-side; only this hash is.
async function hashShareKey(rawKey: string): Promise<string> {
  let hmacKey = await crypto.subtle.importKey(
      "raw", SHARE_KEY_HMAC_KEY, { name: "HMAC", hash: "SHA-256" },
      false, ["sign"]);
  let sig = new Uint8Array(await crypto.subtle.sign(
      "HMAC", hmacKey, Uint8Array.fromHex(rawKey)));
  return sig.toHex();
}

/**
 * The slice of Overseer storage this module operates on. Satisfied by the real OverseerStorage
 * and easily constructed over a Map-backed mock DurableObjectStorage in tests.
 */
export interface SharingStorage extends TypedStorage {
  collaborators: Collection<CollaboratorRecord>;
  linkPolicies: Collection<LinkPolicyRecord>;
  shareKeys: Collection<ShareKeyRecord> & {
    /** A link's other keys, keyed by the link they are keys for. */
    byAlias: NonUniqueIndex<ShareKeyRecord, string>;
  };
}

/**
 * Per-session caller identity. Mirrors the fields the OverseerClientInterface holds for the
 * connected client.
 */
export interface SharingCaller {
  /** The caller's profile.id (username/email). */
  profileId: string;
  /** True if the caller is the workspace owner. */
  isOwner: boolean;
}

/**
 * Everyone's effective access at one moment, with the profiles to name them by, for diffing
 * against a later moment (see SharingManager.affectedSince()).
 */
export type AccessSnapshot = {
  access: Map<string, CollaboratorAccess>;
  profiles: Map<string, AiChatAuthorInfo>;
};

// A hypothetical change, for previews (see computeEffectiveAccess): `target`'s policy treated as
// `policy` (null: off), or share link `shareLink` treated as deleted.
type AccessChange =
    {target: ShareTarget; policy: Pick<LinkPolicyRecord, "target" | "access"> | null} |
    {shareLink: string};

export class SharingManager {
  /**
   * `ownerProfileId` is stable for the lifetime of a workspace, so it's supplied once at
   * construction rather than per call.
   *
   * `ownerInvitesOnly` reports the Overseer's `ownerInvitesOnly` flag (see
   * `ObservationDescription.ownerInvitesOnly`). `computeEffectiveAccess` reads it to count only the
   * owner's invitations once it is set, and `getAdmissibleAccess` to admit nobody by a policy.
   * Grants call it right before the storage write, so an observation that sets the flag mid-call
   * cannot slip a grant through.
   *
   * `gadgetExists` reports whether a gadget can be shared: it exists and is no longer provisional
   * to a chat. A grant or policy naming a gadget that doesn't confers nothing, and none can be made.
   */
  constructor(
      private storage: SharingStorage,
      private ownerProfileId: string,
      private ownerInvitesOnly: () => boolean,
      private gadgetExists: (gadgetId: WorkpieceId) => boolean) {}

  // ---------------------------------------------------------------------------------------
  // Authorization

  /**
   * The effective access `profileId` holds through their stored grants (see
   * computeEffectiveAccess), or undefined if none. The owner always has "build".
   */
  getEffectiveAccess(profileId: string): CollaboratorAccess | undefined {
    if (profileId === this.ownerProfileId) return BUILD;
    let record = this.storage.collaborators.get(profileId);
    return record && this.#recordAccess(record);
  }

  /**
   * The access `profileId` may be admitted with when they open the workspace's link: their stored
   * access (see getEffectiveAccess), widened by what every link policy gives anyone (none, once
   * `ownerInvitesOnly` is set). Only an open may use this: anything acting for them without
   * their opening a link, such as a resumed agent turn, holds them to their stored access.
   */
  getAdmissibleAccess(profileId: string): CollaboratorAccess | undefined {
    let stored = this.getEffectiveAccess(profileId);
    let linked = this.#policyAccess();
    if (!stored || !linked) return stored ?? linked;
    return unionAccess(stored, linked);
  }

  /**
   * What `target`'s link policy gives anyone who opens it, or undefined if it gives nothing: its
   * policy is off, names a gadget that can't be shared, or `ownerInvitesOnly` is set.
   */
  linkGrantFor(target: ShareTarget): CollaboratorGrant | undefined {
    let key = linkPolicyKey(target);
    let policy = this.listLinkPolicies().find(record => linkPolicyKey(record.target) === key);
    return policy && policyGrant(policy);
  }

  /**
   * Record that the link policy of `grant`'s target admitted `profile` to what `grant` gives, as a
   * link grant they keep while the policy stays on. Call only once their admission has succeeded,
   * after its last await: this re-checks, in the same step as the write, that the policy still
   * gives `grant`, and throws if it no longer does (it was turned off or narrowed, or
   * `ownerInvitesOnly` was set, while they were being admitted). Writes nothing if their stored
   * access already covers `grant`; a link grant they hold is widened to `grant`, as on a reopen
   * after the policy widened.
   */
  recordLinkAdmission(profile: AiChatAuthorInfo, grant: CollaboratorGrant): void {
    if (profile.id === this.ownerProfileId) return;
    let offered = this.linkGrantFor(grantTarget(grant));
    if (!offered || !accessCovers(grantAccess(offered), grantAccess(grant))) {
      throw new Error(
          "Your access to this workspace changed while you were being verified. Please try again.");
    }
    let stored = this.getEffectiveAccess(profile.id);
    if (stored && accessCovers(stored, grantAccess(grant))) return;
    let record = this.storage.collaborators.get(profile.id) ?? {profile, invited: [], link: []};
    record.profile = profile;
    record.link = [...record.link.filter(
        entry => entry.shareLink !== undefined || !sameTarget(entry.grant, grant)),
      {grant, at: new Date()}];
    this.storage.collaborators.put(record);
  }

  // ---------------------------------------------------------------------------------------
  // Collaborator management

  /** Currently-active collaborators, with the grants that count toward their access. */
  listCollaborators(): CollaboratorInfo[] {
    let result: CollaboratorInfo[] = [];
    for (let record of Array.from(this.storage.collaborators.list())) {
      let access = this.#recordAccess(record);
      if (!access) continue;
      result.push({profile: record.profile, grants: this.#countedGrants(record), access});
    }
    return result;
  }

  /**
   * A collaborator's display profile, from the collaborator table, or undefined if they have no
   * record (e.g. the owner).
   */
  getCollaboratorProfile(profileId: string): AiChatAuthorInfo | undefined {
    return this.storage.collaborators.get(profileId)?.profile;
  }

  /**
   * Invite `profile` to what `grant` gives, as `caller`, adding them as a collaborator if they
   * aren't one (see Overseer.addCollaborator()). The caller resolves `profile` (via RPC) and runs
   * any policy checks it owns, such as the deployment's snapshot-sharing switch.
   */
  addCollaborator(opts: {
    caller: SharingCaller;
    profile: AiChatAuthorInfo;
    grant: CollaboratorGrant;
  }): CollaboratorInfo {
    if (opts.profile.id === this.ownerProfileId) {
      throw new Error("Cannot add the workspace owner as a collaborator.");
    }
    this.#requireMayInvite(opts.caller);
    this.#requireGrantable(opts.grant);

    let record = this.storage.collaborators.get(opts.profile.id) ??
        {profile: opts.profile, invited: [], link: []};
    record.profile = opts.profile;
    this.#invite(record, opts.grant, opts.caller.profileId);
    this.storage.collaborators.put(record);
    return {
      profile: record.profile,
      grants: this.#countedGrants(record),
      access: this.#recordAccess(record) ?? grantAccess(opts.grant),
    };
  }

  /**
   * Set what collaborator `profileId` holds of gadget `gadgetId` to exactly `mode` (see
   * Overseer.changeCollaboratorAccess()). Returns the collaborators whose access narrowed.
   */
  changeCollaboratorAccess(opts: {
    caller: SharingCaller;
    profileId: string;
    gadgetId: WorkpieceId;
    mode: "use" | "view";
  }): AffectedCollaborator[] {
    this.#requireMayInvite(opts.caller);
    let grant: CollaboratorGrant = opts.mode === "view"
        ? {gadgetId: opts.gadgetId, mode: "view"} : {gadgetId: opts.gadgetId};
    this.#requireGrantable(grant);
    let record = this.#requireCollaborator(opts.profileId);

    let baseline = this.snapshotAccess();
    record.invited = [...record.invited.filter(entry => !sameTarget(entry.grant, grant)),
      {grant, by: opts.caller.profileId, at: new Date()}];
    record.link = record.link.filter(entry => !sameTarget(entry.grant, grant));
    this.storage.collaborators.put(record);
    return this.affectedSince(baseline);
  }

  /**
   * Delete every grant collaborator `profileId` holds, or with `gadgetId` only their grants of
   * that gadget (see Overseer.removeCollaborator()). A record left with no grants is deleted.
   * Returns the collaborators whose access narrowed.
   */
  removeCollaborator(caller: SharingCaller, profileId: string, gadgetId?: WorkpieceId)
      : AffectedCollaborator[] {
    this.#requireMayShare(caller);
    let record = this.#requireCollaborator(profileId);

    let baseline = this.snapshotAccess();
    let removed = (grant: CollaboratorGrant) =>
        gadgetId === undefined || (grant !== "workspace" && grant.gadgetId === gadgetId);
    record.invited = record.invited.filter(entry => !removed(entry.grant));
    record.link = record.link.filter(entry => !removed(entry.grant));
    this.#putOrDelete(record);
    return this.affectedSince(baseline);
  }

  // ---------------------------------------------------------------------------------------
  // Link policies

  /** The link policies that are on, for targets that can still be shared. */
  listLinkPolicies(): LinkPolicyInfo[] {
    if (this.ownerInvitesOnly()) return [];
    return Array.from(this.storage.linkPolicies.list())
        .filter(({target}) => target === "workspace" || this.gadgetExists(target.gadgetId))
        .map(({target, access, updated}) => ({target, access, updated}));
  }

  /** What setLinkPolicy() would narrow, with the same `target` and `access`. */
  previewSetLinkPolicy(caller: SharingCaller, target: ShareTarget, access: LinkAccess | null)
      : AffectedCollaborator[] {
    this.#requireMayShare(caller);
    let policy = this.#validPolicy(target, access);
    return this.#diff(this.snapshotAccess(), this.computeEffectiveAccess({target, policy}));
  }

  /**
   * Turn `target`'s link policy on, giving `access`, or off, with null (see
   * Overseer.setLinkPolicy()), applying it to the link grants it recorded in the same step: off
   * deletes them, and a narrower policy narrows them. Each person in `keepUsers` (everyone, for
   * `"everyone"`) whose access narrows is given invitations from the caller restoring what they
   * lost. Returns the collaborators whose access narrowed, kept people excluded.
   */
  setLinkPolicy(opts: {
    caller: SharingCaller;
    target: ShareTarget;
    access: LinkAccess | null;
    keepUsers: string[] | "everyone";
  }): AffectedCollaborator[] {
    this.#requireMayShare(opts.caller);
    let policy = this.#validPolicy(opts.target, opts.access);
    if (policy && this.ownerInvitesOnly()) {
      throw new Error(
          "Link sharing is off for this workspace because it contains sensitive data. " +
          "The owner must add each person directly.");
    }

    let baseline = this.snapshotAccess();
    let key = linkPolicyKey(opts.target);
    if (policy) {
      this.storage.linkPolicies.put({...policy, updated: new Date()});
    } else {
      this.storage.linkPolicies.delete(key);
    }

    // Apply the policy to the link grants it recorded: deleted when off, narrowed to it otherwise.
    let offered = policy && policyGrant(policy);
    let now = new Date();
    for (let record of Array.from(this.storage.collaborators.list())) {
      let changed = false;
      record.link = record.link.flatMap((entry): LinkGrant[] => {
        if (entry.shareLink !== undefined || linkPolicyKey(grantTarget(entry.grant)) !== key) {
          return [entry];
        }
        if (!offered) {
          changed = true;
          return [];
        }
        let narrowed = narrowToPolicy(entry.grant, offered);
        if (accessCovers(grantAccess(narrowed), grantAccess(entry.grant))) return [entry];
        changed = true;
        return [{grant: narrowed, at: now}];
      });
      if (changed) this.#putOrDelete(record);
    }

    this.#keepUsers(opts.caller, baseline, opts.keepUsers);
    return this.affectedSince(baseline);
  }

  // ---------------------------------------------------------------------------------------
  // Share links

  /**
   * Redeem a raw share key for `profileId`, who is opening the workspace with it: give them the
   * grants its link gives, as link grants naming the link, adding them as a collaborator if they
   * aren't one. `fetchProfile` is invoked (an RPC, in production) only for a new collaborator.
   * Returns why the key gave nothing (see UnredeemedShareKey), or undefined once its grants are
   * held. A key whose link was deleted, or whose link's creator is neither the owner nor a "build"
   * collaborator, gives nothing ("revoked"), as does one whose link gives only gadgets that can no
   * longer be shared ("unshareable"); a link to several gadgets gives those that still can be.
   *
   * If the workspace has `ownerInvitesOnly` set, a valid key gives nothing: someone the owner
   * invited is left as they are (so reopening an old link doesn't fail), and anyone else is refused
   * with a `shareLinksDisabled` exception.
   *
   * TODO: The grants are written before the redeeming open()'s observer verification runs, so a
   * recipient whose verification fails lingers in listCollaborators until removed or the link is
   * deleted.
   */
  async redeemShareKey(opts: {
    rawKey: string;
    profileId: string;
    fetchProfile: () => Promise<AiChatAuthorInfo>;
  }): Promise<UnredeemedShareKey | undefined> {
    if (opts.profileId === this.ownerProfileId) return undefined;
    let hash = await hashShareKey(opts.rawKey);
    let resolved = this.#redeemableLink(hash, opts.profileId);
    if (typeof resolved === "string") return resolved;
    if (!resolved) return undefined;

    let record = this.storage.collaborators.get(opts.profileId);
    if (!record) {
      let profile = await opts.fetchProfile();
      // Anything may have changed during the RPC: resolve the key again, in the same step as the
      // write.
      resolved = this.#redeemableLink(hash, opts.profileId);
      if (typeof resolved === "string") return resolved;
      if (!resolved) return undefined;
      record = this.storage.collaborators.get(opts.profileId) ?? {profile, invited: [], link: []};
    }
    let {link, grants} = resolved;
    let at = new Date();
    let missing = grants.filter(grant => !record.link.some(
        entry => entry.shareLink === link.id && sameTarget(entry.grant, grant)));
    if (missing.length === 0) return undefined;
    record.link = [...record.link, ...missing.map(grant => ({grant, at, shareLink: link.id}))];
    this.storage.collaborators.put(record);
    return undefined;
  }

  // The live link the key hashed to `hash` redeems, with the grants it gives now, why it gives
  // nothing, or undefined when `ownerInvitesOnly` is set and `profileId` already has access.
  // Throws a `shareLinksDisabled` error when `ownerInvitesOnly` is set and they have none.
  #redeemableLink(hash: string, profileId: string)
      : {link: ShareLinkRecord; grants: CollaboratorGrant[]} | UnredeemedShareKey | undefined {
    let key = this.storage.shareKeys.get(hash);
    if (!key) return "unknown";
    let link = this.#liveLink(key.alias ?? key.id);
    if (!link || !this.#linkAdmits(link)) return "revoked";
    if (this.ownerInvitesOnly()) {
      // No link counts then. Let someone the owner invited reopen with it; refuse anyone else.
      if (!this.getEffectiveAccess(profileId)) this.#requireShareLinksAllowed({redeeming: true});
      return undefined;
    }
    let grants = this.shareLinkGrants(link);
    return grants.length > 0 ? {link, grants} : "unshareable";
  }

  /**
   * The share links that still work (see Overseer.listShareLinks()), each with the grants it gives
   * now: those of its gadgets that can still be shared. A link that gives none is left out.
   */
  listShareLinks(): {link: ShareLinkRecord; grants: CollaboratorGrant[]}[] {
    let result: {link: ShareLinkRecord; grants: CollaboratorGrant[]}[] = [];
    for (let record of Array.from(this.storage.shareKeys.list())) {
      if (record.alias !== undefined || record.revoked) continue;
      let grants = this.shareLinkGrants(record);
      if (grants.length > 0) result.push({link: record, grants});
    }
    return result;
  }

  /** The grants share link `link` gives now: nothing of a gadget that can no longer be shared. */
  shareLinkGrants(link: ShareLinkRecord): CollaboratorGrant[] {
    if ((link.role ?? "build") === "build") return ["workspace"];
    let gadgetIds = link.gadgetIds ?? (link.gadgetId === undefined ? [] : [link.gadgetId]);
    return gadgetIds.filter(gadgetId => this.gadgetExists(gadgetId))
        .map(gadgetId => link.mode === "view" ? {gadgetId, mode: "view"} : {gadgetId});
  }

  /**
   * Mint another key for share link `linkId` (see Overseer.newShareLinkKey()).
   * `requireViewSharing` throws unless the deployment allows view grants; it is awaited for a view
   * link once the caller may copy it.
   */
  async newShareLinkKey(opts: {
    caller: SharingCaller;
    linkId: string;
    requireViewSharing: () => Promise<void>;
  }): Promise<{key: string}> {
    this.#requireMayShare(opts.caller);
    let link = this.#requireLink(opts.linkId);
    if (link.mode === "view") await opts.requireViewSharing();

    let rawBytes = new Uint8Array(16);
    crypto.getRandomValues(rawBytes);
    let key = rawBytes.toHex();
    let hash = await hashShareKey(key);
    // Check again after the awaits, in the same step as the write.
    this.#requireLink(opts.linkId);
    this.#requireShareLinksAllowed();
    this.storage.shareKeys.put({id: hash, alias: link.id});
    return {key};
  }

  /** What revokeShareLink() would narrow, for the same link. */
  previewRevokeShareLink(caller: SharingCaller, linkId: string): AffectedCollaborator[] {
    this.#requireMayShare(caller);
    this.#requireLink(linkId);
    return this.#diff(this.snapshotAccess(), this.computeEffectiveAccess({shareLink: linkId}));
  }

  /**
   * Delete share link `linkId`, its other keys and the link grants it gave (see
   * Overseer.revokeShareLink()). Each person in `keepUsers` (everyone, for `"everyone"`) whose
   * access narrows is given invitations from the caller restoring what they lost. Returns the
   * collaborators whose access narrowed, kept people excluded.
   */
  revokeShareLink(opts: {
    caller: SharingCaller;
    linkId: string;
    keepUsers: string[] | "everyone";
  }): AffectedCollaborator[] {
    this.#requireMayShare(opts.caller);
    let link = this.#requireLink(opts.linkId);

    let baseline = this.snapshotAccess();
    this.storage.shareKeys.byAlias.delete(link.id);
    this.storage.shareKeys.deleteRecord(link);
    for (let record of Array.from(this.storage.collaborators.list())) {
      let kept = record.link.filter(entry => entry.shareLink !== link.id);
      if (kept.length !== record.link.length) this.#putOrDelete({...record, link: kept});
    }
    this.#keepUsers(opts.caller, baseline, opts.keepUsers);
    return this.affectedSince(baseline);
  }

  // Throw if share links are disabled by `ownerInvitesOnly`. Redemption refusals surface from
  // open(), so they carry the `shareLinksDisabled` open-workspace code; copying throws the same
  // message uncoded.
  #requireShareLinksAllowed(opts?: {redeeming: boolean}): void {
    if (this.ownerInvitesOnly()) {
      let error = createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled);
      throw opts?.redeeming ? error : new Error(error.message);
    }
  }

  // Share link `linkId`, or undefined if there is none: it was deleted, or names a key.
  #liveLink(linkId: string): ShareLinkRecord | undefined {
    let record = this.storage.shareKeys.get(linkId);
    return record && record.alias === undefined && !record.revoked ? record : undefined;
  }

  // As #liveLink, throwing if there is none.
  #requireLink(linkId: string): ShareLinkRecord {
    let link = this.#liveLink(linkId);
    if (!link) throw new Error("Share link not found.");
    return link;
  }

  // Whether share link `link` admits anyone: its creator is the owner or holds "build".
  #linkAdmits(link: ShareLinkRecord): boolean {
    return link.createdBy === this.ownerProfileId ||
        this.getEffectiveAccess(link.createdBy)?.role === "build";
  }

  // Give each person in `keepUsers` (everyone, for `"everyone"`) whose access narrowed since
  // `baseline` invitations from `caller` restoring what they lost.
  #keepUsers(caller: SharingCaller, baseline: AccessSnapshot, keepUsers: string[] | "everyone")
      : void {
    let keep = new Set(keepUsers === "everyone" ? baseline.access.keys() : keepUsers);
    for (let [profileId, prior] of baseline.access) {
      if (!keep.has(profileId)) continue;
      let lost = lostGrants(prior, this.getEffectiveAccess(profileId));
      if (lost.length === 0) continue;
      let record = this.storage.collaborators.get(profileId) ??
          {profile: baseline.profiles.get(profileId)!, invited: [], link: []};
      for (let grant of lost) this.#invite(record, grant, caller.profileId);
      this.storage.collaborators.put(record);
    }
  }

  /**
   * Apply a just-set `ownerInvitesOnly` flag to storage: delete every link policy and link grant
   * (share links' included; the links themselves stay, admitting nobody while the flag is set),
   * and every invitation but the owner's, then delete records left with none. Call in the same
   * synchronous step as setting the flag, with `baseline` snapshotted before it. Returns the
   * collaborators whose access narrowed.
   */
  applyOwnerInvitesOnly(baseline: AccessSnapshot): AffectedCollaborator[] {
    for (let policy of Array.from(this.storage.linkPolicies.list())) {
      this.storage.linkPolicies.deleteRecord(policy);
    }
    for (let record of Array.from(this.storage.collaborators.list())) {
      let invited = record.invited.filter(entry => entry.by === this.ownerProfileId);
      if (invited.length === record.invited.length && record.link.length === 0) continue;
      this.#putOrDelete({...record, invited, link: []});
    }
    return this.affectedSince(baseline);
  }

  // ---------------------------------------------------------------------------------------
  // Access computation

  /**
   * Compute the effective access of every collaborator: the union of what their counted grants
   * give (see #countedGrants). A collaborator absent from the returned map has no access. A grant
   * naming a gadget that can no longer be shared confers nothing (see `gadgetExists`).
   *
   * `change` models a hypothetical change, for previews: each policy grant of a changed policy's
   * target counts only as far as the hypothetical policy gives (nothing, when off), as
   * setLinkPolicy() would leave it, and a deleted share link's grants count for nothing.
   */
  computeEffectiveAccess(change?: AccessChange): Map<string, CollaboratorAccess> {
    let result = new Map<string, CollaboratorAccess>();
    for (let record of Array.from(this.storage.collaborators.list())) {
      let access = this.#recordAccess(record, change);
      if (access) result.set(record.profile.id, access);
    }
    return result;
  }

  /** Everyone's effective access now, to diff a change against (see affectedSince()). */
  snapshotAccess(): AccessSnapshot {
    let access = new Map<string, CollaboratorAccess>();
    let profiles = new Map<string, AiChatAuthorInfo>();
    for (let record of Array.from(this.storage.collaborators.list())) {
      let held = this.#recordAccess(record);
      if (!held) continue;
      access.set(record.profile.id, held);
      profiles.set(record.profile.id, record.profile);
    }
    return {access, profiles};
  }

  /** The collaborators whose access narrowed since `baseline` was snapshotted. */
  affectedSince(baseline: AccessSnapshot): AffectedCollaborator[] {
    return this.#diff(baseline, this.computeEffectiveAccess());
  }

  // The collaborators who had access in `baseline` and get less in `modified`: nothing at all
  // (newAccess null), or not everything they had.
  #diff(baseline: AccessSnapshot, modified: Map<string, CollaboratorAccess>)
      : AffectedCollaborator[] {
    let result: AffectedCollaborator[] = [];
    for (let [id, oldAccess] of baseline.access) {
      let newAccess = modified.get(id) ?? null;
      if (newAccess && accessCovers(newAccess, oldAccess)) continue;
      result.push({profile: baseline.profiles.get(id)!, oldAccess, newAccess});
    }
    return result;
  }

  // What `record`'s counted grants give, or undefined if nothing.
  #recordAccess(record: CollaboratorRecord, change?: AccessChange): CollaboratorAccess | undefined {
    let result: CollaboratorAccess | undefined;
    for (let {grant} of this.#countedGrants(record, change)) {
      let access = this.#existingAccess(grant);
      if (access) result = result ? unionAccess(result, access) : access;
    }
    return result;
  }

  // The grants of `record` that count: every invitation, and every link grant, except that once
  // `ownerInvitesOnly` is set only the owner's invitations count. A policy grant counts only while
  // its target's policy is on (it is deleted when the policy is turned off), and a share link's
  // while the link lives; under a hypothetical `change`, only as far as it leaves them.
  #countedGrants(record: CollaboratorRecord, change?: AccessChange): CollaboratorGrantInfo[] {
    let ownerOnly = this.ownerInvitesOnly();
    let result: CollaboratorGrantInfo[] = [];
    for (let entry of record.invited) {
      if (ownerOnly && entry.by !== this.ownerProfileId) continue;
      result.push({grant: entry.grant, created: entry.at, via: "invite", invitedBy: entry.by});
    }
    if (ownerOnly) return result;
    let policyChange = change && "target" in change ? change : undefined;
    let changedKey = policyChange && linkPolicyKey(policyChange.target);
    for (let entry of record.link) {
      if (entry.shareLink !== undefined) {
        if (change && "shareLink" in change && change.shareLink === entry.shareLink) continue;
        result.push({grant: entry.grant, created: entry.at, via: "shareLink", linkId: entry.shareLink});
        continue;
      }
      let grant = entry.grant;
      if (linkPolicyKey(grantTarget(grant)) === changedKey) {
        if (!policyChange!.policy) continue;
        grant = narrowToPolicy(grant, policyGrant(policyChange!.policy));
      }
      result.push({grant, created: entry.at, via: "link"});
    }
    return result;
  }

  // What `grant` confers now: nothing for a gadget that can't be shared.
  #existingAccess(grant: CollaboratorGrant): CollaboratorAccess | undefined {
    if (grant !== "workspace" && !this.gadgetExists(grant.gadgetId)) return undefined;
    return grantAccess(grant);
  }

  // What every link policy gives anyone, together, or undefined if nothing.
  #policyAccess(): CollaboratorAccess | undefined {
    let result: CollaboratorAccess | undefined;
    for (let policy of this.listLinkPolicies()) {
      let access = grantAccess(policyGrant(policy));
      result = result ? unionAccess(result, access) : access;
    }
    return result;
  }

  // ---------------------------------------------------------------------------------------
  // Helpers

  // Give `record` an invitation from `by` to what `grant` gives, unless the invitations it holds
  // already cover it: sharing never narrows anyone. A wider grant replaces their invitation to the
  // same target.
  #invite(record: CollaboratorRecord, grant: CollaboratorGrant, by: string): void {
    let invited = record.invited
        .map(entry => grantAccess(entry.grant))
        .reduce<CollaboratorAccess | undefined>((a, b) => a ? unionAccess(a, b) : b, undefined);
    if (invited && accessCovers(invited, grantAccess(grant))) return;
    record.invited = [...record.invited.filter(entry => !sameTarget(entry.grant, grant)),
      {grant, by, at: new Date()} satisfies InvitedGrant];
  }

  // Store `record`, or delete it if it holds no grants.
  #putOrDelete(record: CollaboratorRecord): void {
    if (record.invited.length === 0 && record.link.length === 0) {
      this.storage.collaborators.deleteRecord(record);
    } else {
      this.storage.collaborators.put(record);
    }
  }

  #requireCollaborator(profileId: string): CollaboratorRecord {
    let record = this.storage.collaborators.get(profileId);
    if (!record) throw new Error("User is not a collaborator.");
    return record;
  }

  // Throw unless `caller` may manage sharing: the owner, or a collaborator holding "build".
  #requireMayShare(caller: SharingCaller): void {
    if (!caller.isOwner && this.getEffectiveAccess(caller.profileId)?.role !== "build") {
      throw new Error("You do not have permission to share this workspace.");
    }
  }

  // As #requireMayShare, and refused once `ownerInvitesOnly` is set unless the caller is the owner,
  // since only the owner's invitations count then.
  #requireMayInvite(caller: SharingCaller): void {
    if (this.ownerInvitesOnly() && !caller.isOwner) {
      throw new Error(
          "Only the workspace owner can add people to a workspace that contains sensitive data.");
    }
    this.#requireMayShare(caller);
  }

  // Throw if `grant` names a gadget that can't be shared.
  #requireGrantable(grant: CollaboratorGrant): void {
    if (grant !== "workspace" && !this.gadgetExists(grant.gadgetId)) {
      throw new Error(`No such gadget: ${grant.gadgetId}`);
    }
  }

  // The policy record `access` describes for `target`, null for off, throwing if they don't match
  // ("join" is the workspace's; "use" and "view" a gadget's) or the gadget can't be shared.
  #validPolicy(target: ShareTarget, access: LinkAccess | null)
      : Pick<LinkPolicyRecord, "target" | "access"> | null {
    if (access === null) return null;
    if ((target === "workspace") !== (access === "join")) {
      throw new Error(target === "workspace"
          ? "A workspace's link can only let people join it."
          : "A gadget's link can only let people use or view it.");
    }
    if (target !== "workspace" && !this.gadgetExists(target.gadgetId)) {
      throw new Error(`No such gadget: ${target.gadgetId}`);
    }
    return {target, access};
  }
}
