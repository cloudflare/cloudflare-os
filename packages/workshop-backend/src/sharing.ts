// Collaborator authorization, sharing, and permission-graph logic for a workspace's Overseer.
//
// This module owns all manipulation of the `collaborators`, `linkPolicies` and `shareKeys` storage
// collections and the permission graph that links them. It deliberately performs no RPC: anything
// that requires talking to a User DO (resolving a profile from a username, fetching the owner's
// profile, notifying a user that a workspace was opened, etc.) stays in the Overseer, which passes
// resolved values (or, where laziness matters, a callback) into this module.
//
// ACCESS: A collaborator holds "build" access to the whole workspace, or "use" access to some of
// its gadgets, each live or only as a static snapshot ("view"; see CollaboratorAccess). Each
// permission edge or share link confers its own grant only while its sharer (a link's creator)
// holds "build". A collaborator holds the union over all their valid edges, in which a live grant
// of a gadget covers a view of it; "use" access supports no grants.
//
// LINK POLICIES: each target -- the workspace, or one gadget -- has at most one link policy, saying
// what opening its link gives anyone (see LinkPolicyRecord). The link is the target's own URL, so
// a policy admits whoever opens that URL: the open records a `link` edge for them
// (`recordLinkAdmission`), as redeeming a share key records a `shareKey` edge, before it verifies
// anything. Only the opened target's policy counts: knowing the workspace's URL opens no gadget
// by the gadget's policy. Nobody owns a policy, so a `link` edge has no sharer: it is a root of
// the graph, as the owner is, conferring what its policy gives now, or only a view if the edge
// was recorded as one, so widening a policy widens nobody until they reopen the link. Turning a
// policy off deletes its `link` edges, so turning it on again admits only whoever reopens the
// link. Whoever a link edge's holder shared with depends on it as on any other edge.
//
// SHARE LINKS: what sharing made before link policies. None can be made anymore; those already
// shared keep working, and can be copied (another key) or revoked.
//
// LAZY REVOCATION MODEL: Access is determined by reachability from the owner (or a link policy) in
// the permission graph, recomputed live at every open() (see `getEffectiveAccess`). Revocation is
// therefore lazy: removing a collaborator only severs the edges granting *them* access, and
// revoking a share link only flags the link revoked. Nothing cascades, no records are deleted, and
// downstream edges are never touched -- users who lose their only path to a root simply become
// unreachable and are denied at open() time. Because the graph is never destructively pruned,
// revocation is reversible: re-adding a removed collaborator with "build" restores their downstream
// grants (unless `ownerInvitesOnly` is set, when only the owner's direct grants count). The one
// exception is a link policy: turning it off deletes its `link` edges.
// (Records and revoked keys accumulate in storage; a future GC could reclaim long-dead entries.)
//
// NOTE: The sensitive-data (`containsRestrictedData`) policy intentionally does NOT live here; the
// Overseer enforces it. This module only answers questions about the sharing graph. The one
// exception is the `ownerInvitesOnly` flag, which the Overseer supplies as a hook: once it is set,
// only direct grants from the owner count, so it narrows which edges `computeEffectiveAccess`
// follows and must be checked synchronously with each grant's storage write.

import {
  createOpenWorkspaceError, OPEN_WORKSPACE_ERROR_CODES, type AiChatAuthorInfo, type CollaboratorInfo,
  type PermissionEdge, type CollaboratorRole, type CollaboratorAccess, type CollaboratorGrant,
  type AffectedCollaborator, type LinkAccess, type LinkPolicyInfo, type ShareTarget,
  type WorkpieceId,
} from "@gadgets/workshop-shared/api";
import type { Collection, NonUniqueIndex, TypedStorage } from "@gadgets/typed-storage";
import {
  linkPolicyKey, type CollaboratorRecord, type LinkPolicyRecord, type ShareKeyRecord,
  type ShareLinkRecord,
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

// What `prior` grants that `now` does not cover (see accessCovers), as access to restore.
function lostAccess(prior: CollaboratorAccess, now: CollaboratorAccess | undefined)
    : CollaboratorAccess {
  if (!now || now.role === "build" || prior.role === "build") return prior;
  let lost = prior.gadgetIds.filter(id => !accessCovers(now, narrowAccess(prior, id)!));
  return useAccess(lost, lost.filter(id => !accessIncludesLiveGadget(prior, id)));
}

// What `access` grants of gadget `gadgetId` alone, if anything.
function narrowAccess(access: CollaboratorAccess, gadgetId: WorkpieceId)
    : CollaboratorAccess | undefined {
  if (!accessIncludesGadget(access, gadgetId)) return undefined;
  return useAccess([gadgetId], accessIncludesLiveGadget(access, gadgetId) ? [] : [gadgetId]);
}

// The fields of a permission edge or share link that say what it grants. Only a link names
// several gadgets.
type GrantFields = {
  role?: CollaboratorRole; gadgetId?: WorkpieceId; gadgetIds?: WorkpieceId[]; mode?: "view";
};

type UserEdge = Extract<PermissionEdge, {type: "user"}>;

// What `record` confers at most: its role (absent on records from before roles, meaning "build"),
// narrowed to the gadgets it names, as snapshots only for a view grant. A "use" grant naming
// none confers nothing.
function ceilingOf(record: GrantFields): CollaboratorAccess {
  if ((record.role ?? "build") === "build") return BUILD;
  let gadgetIds = record.gadgetIds ?? (record.gadgetId === undefined ? [] : [record.gadgetId]);
  return useAccess(gadgetIds, record.mode === "view" ? gadgetIds : []);
}

// The edges conferring `access`: one per gadget, since an edge names at most one.
function grantFieldsFor(access: CollaboratorAccess): GrantFields[] {
  if (access.role === "build") return [{role: "build"}];
  return access.gadgetIds.map(gadgetId => accessIncludesLiveGadget(access, gadgetId)
      ? {role: "use", gadgetId} : {role: "use", gadgetId, mode: "view"});
}

// The edge fields recording `grant`.
function fieldsOf(grant: CollaboratorGrant): GrantFields {
  if (grant === "workspace") return {role: "build"};
  let {gadgetId, mode} = grant;
  return mode ? {role: "use", gadgetId, mode} : {role: "use", gadgetId};
}

// Identifies what an edge or link grants, so what each grant confers is computed once.
function grantKey(record: GrantFields): string {
  if ((record.role ?? "build") === "build") return "build";
  return `${record.mode ?? "use"}:${record.gadgetIds?.join(",") ?? record.gadgetId}`;
}

// The linkPolicies key of the policy a `link` edge came from: the workspace's, or its one gadget's.
function edgePolicyKey(record: GrantFields): string {
  return (record.role ?? "build") === "build" ? linkPolicyKey("workspace")
      : linkPolicyKey({gadgetId: record.gadgetId!});
}

// What a policy gives anyone who opens its target's link.
function policyGrant({target, access}: LinkPolicyRecord): CollaboratorGrant {
  if (target === "workspace") return "workspace";
  return access === "view" ? {gadgetId: target.gadgetId, mode: "view"} : {gadgetId: target.gadgetId};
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
    /** A link's copies, keyed by the link they alias. */
    byAlias: NonUniqueIndex<ShareKeyRecord, string>;
  };
}

// Narrow a key record to a link, or undefined if it's an alias.
function asLink(record: ShareKeyRecord | undefined): ShareLinkRecord | undefined {
  return record !== undefined && record.alias === undefined ? record : undefined;
}

/**
 * Per-session caller identity. Mirrors the fields the OverseerClientInterface holds for the
 * connected client.
 */
export interface SharingCaller {
  /** The caller's profile.id (username/email). */
  profileId: string;
  /**
   * True if the caller is the workspace owner. The owner can manage anyone's collaborator edges
   * and share keys; non-owners are restricted to edges/keys they created themselves.
   */
  isOwner: boolean;
}

// A hypothetical change to the graph, for previews (see computeEffectiveAccess).
type GraphChange = {
  /** Edges treated as removed: `target` is the collaborator holding `edge`. */
  severed?: (target: string, edge: PermissionEdge) => boolean;
  /** A link treated as revoked. */
  revokedLinkId?: string;
  /** `target`'s link policy treated as giving `access` (null: off). */
  policy?: {target: ShareTarget; access: LinkAccess | null};
};

export class SharingManager {
  /**
   * `ownerProfileId` is stable for the lifetime of a workspace, so it's supplied once at
   * construction rather than per call.
   *
   * `ownerInvitesOnly` reports the Overseer's `ownerInvitesOnly` flag (see
   * `ObservationDescription.ownerInvitesOnly`). `computeEffectiveAccess` reads it to count only
   * direct owner grants once it is set. Grants call it after their last await, right before the
   * storage write, so an observation that sets the flag mid-call cannot slip a grant through.
   *
   * `gadgetExists` reports whether a gadget can be shared: it exists and is no longer provisional
   * to a chat. A grant or policy naming a gadget that doesn't confers nothing, and none can be made.
   */
  constructor(
      private storage: SharingStorage,
      private ownerProfileId: string,
      private ownerInvitesOnly: () => boolean,
      private gadgetExists: (gadgetId: WorkpieceId) => boolean) {}

  // Throw if share links are disabled by `ownerInvitesOnly`. Redemption refusals surface
  // from open(), so they carry the `shareLinksDisabled` open-workspace code; link management throws
  // the same message uncoded.
  #requireShareLinksAllowed(opts?: { redeeming: boolean }): void {
    if (this.ownerInvitesOnly()) {
      let error = createOpenWorkspaceError(OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled);
      throw opts?.redeeming ? error : new Error(error.message);
    }
  }

  // Every share link, revoked or not. Aliases are skipped.
  *#listLinks(): Generator<ShareLinkRecord> {
    for (let record of this.storage.shareKeys.list()) {
      let link = asLink(record);
      if (link) yield link;
    }
  }

  // What `record` confers now (see ceilingOf): only the gadgets it names that can still be shared,
  // and nothing if none can.
  #existingCeiling(record: GrantFields): CollaboratorAccess | undefined {
    let ceiling = ceilingOf(record);
    if (ceiling.role === "build") return ceiling;
    let gadgetIds = ceiling.gadgetIds.filter(id => this.gadgetExists(id));
    return gadgetIds.length > 0 ? ceilingOf({...record, gadgetIds}) : undefined;
  }

  // The edge fields recording `grant`, throwing if it names a gadget that can't be shared.
  #grantFields(grant: CollaboratorGrant): GrantFields {
    if (grant !== "workspace" && !this.gadgetExists(grant.gadgetId)) {
      throw new Error(`No such gadget: ${grant.gadgetId}`);
    }
    return fieldsOf(grant);
  }

  // Throw unless `caller` holds "build": only then do the grants they make confer anything (see
  // computeEffectiveAccess).
  #requireCanShare(caller: SharingCaller): void {
    if (!caller.isOwner &&
        this.computeEffectiveAccess().get(caller.profileId)?.role !== "build") {
      throw new Error("You do not have permission to share this workspace.");
    }
  }

  // Throw once `ownerInvitesOnly` is set unless `caller` is the owner, since only the owner's
  // direct grants count then.
  #requireMayInvite(caller: SharingCaller): void {
    if (this.ownerInvitesOnly() && !caller.isOwner) {
      throw new Error(
          "Only the workspace owner can add people to a workspace that contains sensitive data.");
    }
  }

  /**
   * The edge fields recording `grant` from `caller`, as addCollaborator() shares it and
   * preflightShare() checks it: refused once `ownerInvitesOnly` is set unless the caller is the
   * owner, for a gadget that can't be shared, and unless the caller holds "build" (see
   * #requireCanShare).
   */
  sharedGrantFields(caller: SharingCaller, grant: CollaboratorGrant): GrantFields {
    this.#requireMayInvite(caller);
    let fields = this.#grantFields(grant);
    this.#requireCanShare(caller);
    return fields;
  }

  // ---------------------------------------------------------------------------------------
  // Authorization (used by Overseer.open())

  /**
   * The effective access of `profileId` -- everything reachable from the owner or a link policy
   * through valid permission edges -- or undefined if the user has no access. The owner always has
   * "build".
   */
  getEffectiveAccess(profileId: string): CollaboratorAccess | undefined {
    if (profileId === this.ownerProfileId) return BUILD;
    return this.computeEffectiveAccess().get(profileId);
  }

  // What `target`'s link policy gives anyone who opens its link, or undefined if it gives nothing:
  // it is off, names a gadget that can't be shared, or `ownerInvitesOnly` is set.
  #linkGrant(target: ShareTarget): CollaboratorGrant | undefined {
    if (this.ownerInvitesOnly()) return undefined;
    if (target !== "workspace" && !this.gadgetExists(target.gadgetId)) return undefined;
    let policy = this.storage.linkPolicies.get(linkPolicyKey(target));
    return policy && policyGrant(policy);
  }

  /**
   * Record that `profileId` opened `target`'s link: if its policy gives more than their effective
   * access covers, they get a `link` edge to it, in place of one they hold to that target (as on a
   * reopen after the policy widened), creating their collaborator record if they're new. As for
   * redeemShareKey(), `fetchProfile` is invoked only for a new collaborator. Returns whether it
   * wrote an edge.
   *
   * Nothing is added for a gadget the person holds through a share key that still confers it (see
   * computeEffectiveAccess): the grant they were sent stands, so a view key stays a view though
   * the gadget's policy gives "use", on every open of theirs, with the key or without. Once the
   * key's link is revoked, or stops conferring anything, the policy admits them as anyone else.
   *
   * TODO: The edge is written before the open's observer verification runs, so a person whose
   * verification fails lingers in listCollaborators until removed or the policy is turned off.
   */
  async recordLinkAdmission(opts: {
    target: ShareTarget;
    profileId: string;
    fetchProfile: () => Promise<AiChatAuthorInfo>;
  }): Promise<boolean> {
    if (opts.profileId === this.ownerProfileId) return false;

    // The edge fields of what the policy gives, if their access doesn't cover it and no share key
    // of theirs gives them the target.
    let missing = (): GrantFields | undefined => {
      let offered = this.#linkGrant(opts.target);
      if (!offered) return undefined;
      let fields = fieldsOf(offered);
      let held = this.getEffectiveAccess(opts.profileId);
      if (held && accessCovers(held, ceilingOf(fields))) return undefined;
      return offered !== "workspace" && this.#keyGivesGadget(opts.profileId, offered.gadgetId)
          ? undefined : fields;
    };
    let fields = missing();
    if (!fields) return false;

    let record = this.storage.collaborators.get(opts.profileId);
    if (!record) {
      // New collaborator -- need full profile from their user DO. The RPC may race a policy
      // change, an observation setting ownerInvitesOnly, or another open of theirs, so read
      // everything again right before the write.
      let profile = await opts.fetchProfile();
      fields = missing();
      if (!fields) return false;
      record = this.storage.collaborators.get(opts.profileId) ?? {profile, addedBy: []};
    }
    let key = linkPolicyKey(opts.target);
    record.addedBy = [
      ...record.addedBy.filter(edge => edge.type !== "link" || edgePolicyKey(edge) !== key),
      {type: "link", created: new Date(), ...fields},
    ];
    this.storage.collaborators.put(record);
    return true;
  }

  // Whether `profileId` holds gadget `gadgetId` through a share key that still confers it: what
  // their `shareKey` edges alone give them (see computeEffectiveAccess) includes it.
  #keyGivesGadget(profileId: string, gadgetId: WorkpieceId): boolean {
    let record = this.storage.collaborators.get(profileId);
    if (!record?.addedBy.some(edge => edge.type === "shareKey")) return false;
    let viaKeys = this.computeEffectiveAccess(
        {severed: (id, edge) => id === profileId && edge.type !== "shareKey"}).get(profileId);
    return viaKeys !== undefined && accessIncludesGadget(viaKeys, gadgetId);
  }

  /**
   * Redeem a raw share key on behalf of a user opening the workspace. If the key exists, ensures
   * the user is a collaborator with the `shareKey` edges for its link -- one for the workspace, or
   * one per gadget it grants -- adding those missing, or creating the collaborator record if
   * they're new. Does nothing if the key is unknown.
   *
   * The raw key is hashed internally; the plaintext is never stored. `fetchProfile` is invoked
   * (an RPC, in production) only when a brand-new collaborator must be created, so existing
   * collaborators are redeemed without any RPC.
   *
   * A key whose link is revoked behaves like an unknown key (it cannot be redeemed), as does one
   * whose link grants only gadgets that can no longer be shared. A link to several gadgets grants
   * those of them that still can be. Returns why a key granted nothing (see UnredeemedShareKey),
   * or undefined once its edges are held. Held edges are not effective access: they confer
   * nothing while the link's creator lacks "build" access (see computeEffectiveAccess()).
   *
   * If the workspace has `ownerInvitesOnly` set, a valid key adds nothing: a collaborator the
   * owner added directly is left as they are (so reopening an old link doesn't fail), and anyone
   * else -- including someone who joined through a link before the flag was set -- is refused with
   * a `shareLinksDisabled` exception.
   *
   * TODO: The edge is written before the redeeming open()'s observer verification runs, so a
   * recipient whose verification fails lingers in listCollaborators until removed or the link is
   * revoked.
   */
  async redeemShareKey(opts: {
    rawKey: string;
    profileId: string;
    fetchProfile: () => Promise<AiChatAuthorInfo>;
  }): Promise<UnredeemedShareKey | undefined> {
    let hash = await hashShareKey(opts.rawKey);
    let keyRecord = this.storage.shareKeys.get(hash);
    if (!keyRecord) return "unknown";

    // Edges point at the link, not the individual key, so a link's keys collapse to one grant.
    // A copy of a link is an alias; follow it to the link that owns the metadata.
    let link = keyRecord.alias === undefined
        ? keyRecord : asLink(this.storage.shareKeys.get(keyRecord.alias));
    if (!link || link.revoked) return "revoked";
    let linkId = link.id;

    if (this.ownerInvitesOnly()) {
      // Only direct owner grants count (see computeEffectiveAccess), so the link can grant nothing.
      // Let someone who already has access through the owner re-open with it; refuse anyone else.
      if (!this.getEffectiveAccess(opts.profileId)) {
        this.#requireShareLinksAllowed({ redeeming: true });
      }
      return undefined;
    }

    let ceiling = this.#existingCeiling(link);
    if (!ceiling) return "unshareable";

    // One edge per gadget, as direct grants have, so that removing the recipient from one gadget
    // of a link to several leaves them the others.
    let created = new Date();
    let edges: PermissionEdge[] = grantFieldsFor(ceiling).map(fields =>
        ({type: "shareKey", keyId: linkId, created, ...fields}));
    let record = this.storage.collaborators.get(opts.profileId);
    if (!record) {
      // New collaborator -- need full profile from their user DO. The RPC may race an observation
      // setting ownerInvitesOnly, or another open of theirs writing their record (a link
      // admission, or another redemption), so check and read it again right before the write.
      let profile = await opts.fetchProfile();
      this.#requireShareLinksAllowed({ redeeming: true });
      record = this.storage.collaborators.get(opts.profileId) ?? {profile, addedBy: []};
    }
    // Only add the edges they don't already have for this link (redeeming a second key of the same
    // link is a no-op).
    let held = record.addedBy;
    let missing = edges.filter(edge => !held.some(
        e => e.type === "shareKey" && e.keyId === linkId && e.gadgetId === edge.gadgetId));
    if (missing.length > 0) {
      held.push(...missing);
      this.storage.collaborators.put(record);
    }
  }

  // ---------------------------------------------------------------------------------------
  // Collaborator management

  /**
   * List currently-active collaborators -- those with a live path from a root. Under the lazy
   * revocation model, removed collaborators linger in storage with no reachable access; they are
   * omitted here (they reappear if re-added).
   */
  listCollaborators(): CollaboratorInfo[] {
    let accesses = this.computeEffectiveAccess();
    let result: CollaboratorInfo[] = [];
    for (let record of this.storage.collaborators.list()) {
      let access = accesses.get(record.profile.id);
      if (!access) continue;  // not currently reachable from a root
      result.push({
        profile: record.profile,
        addedBy: record.addedBy,
        access,
      });
    }
    return result;
  }

  /**
   * Grant `profile` access with a `user` edge from the caller, adding them as a collaborator if
   * they aren't one. The caller is responsible for resolving `profile` (via RPC) and for any policy
   * checks. The caller must hold "build" (see computeEffectiveAccess). Once `ownerInvitesOnly` is
   * set, only the owner may call this.
   */
  addCollaborator(opts: {
    caller: SharingCaller;
    profile: AiChatAuthorInfo;
    grant: CollaboratorGrant;
    note?: string;
  }): CollaboratorInfo {
    // Don't add the owner as a collaborator.
    if (opts.profile.id === this.ownerProfileId) {
      throw new Error("Cannot add the workspace owner as a collaborator.");
    }

    let fields = this.sharedGrantFields(opts.caller, opts.grant);

    let record = this.storage.collaborators.get(opts.profile.id) ??
        {profile: opts.profile, addedBy: []};
    this.#grantEdge(record, opts.caller.profileId, fields, opts.note);
    this.storage.collaborators.put(record);
    return {
      profile: record.profile,
      addedBy: record.addedBy,
      access: this.computeEffectiveAccess().get(record.profile.id) ?? ceilingOf(fields),
    };
  }

  /**
   * Change whether collaborator `profileId` may use gadget `gadgetId` live or only view it (see
   * Overseer.changeCollaboratorAccess()), keeping who gave them what. "view" turns their edges to
   * the gadget into views: every such edge for the owner, only the caller's own `user` edges
   * otherwise. "use" gives them a `user` edge from the caller to it, as addCollaborator() would.
   * Returns the collaborators whose access narrowed.
   */
  changeCollaboratorAccess(opts: {
    caller: SharingCaller;
    profileId: string;
    gadgetId: WorkpieceId;
    mode: "use" | "view";
  }): AffectedCollaborator[] {
    let record = this.storage.collaborators.get(opts.profileId);
    if (!record) throw new Error("User is not a collaborator.");
    let grant: CollaboratorGrant = opts.mode === "view"
        ? {gadgetId: opts.gadgetId, mode: "view"} : {gadgetId: opts.gadgetId};
    let fields = this.sharedGrantFields(opts.caller, grant);

    let baseline = this.computeEffectiveAccess();
    if (opts.mode === "use") {
      this.#grantEdge(record, opts.caller.profileId, fields);
    } else {
      let narrowed = (edge: PermissionEdge) => edge.role === "use" &&
          edge.gadgetId === opts.gadgetId && edge.mode !== "view" &&
          (opts.caller.isOwner || (edge.type === "user" && edge.sharer === opts.caller.profileId));
      if (!opts.caller.isOwner && !record.addedBy.some(narrowed)) {
        throw new Error("You can only change access that you gave.");
      }
      record.addedBy = record.addedBy.map(edge => narrowed(edge) ? {...edge, mode: "view"} : edge);
    }
    this.storage.collaborators.put(record);
    return this.#computeAffected(baseline, this.computeEffectiveAccess());
  }

  // Give `record` a user edge from `sharer` conferring `fields`, keeping that sharer's edges to it
  // minimal. "build" covers every gadget, so anything else from the same sharer would only repeat
  // it: the one way a sharer holds several edges to one person is several individual gadgets. A
  // grant one of their edges already covers only updates that edge's note -- granting less never
  // narrows anyone. A wider grant takes over the first edge it covers (keeping its note unless
  // given one) and drops the rest.
  #grantEdge(record: CollaboratorRecord, sharer: string, fields: GrantFields, note?: string): void {
    let granted = ceilingOf(fields);
    let own = record.addedBy.filter(
        (edge): edge is UserEdge => edge.type === "user" && edge.sharer === sharer);
    let covering = own.find(edge => accessCovers(ceilingOf(edge), granted));
    if (covering) {
      if (note !== undefined) covering.note = note;
      return;
    }
    let [kept, ...dropped] = own.filter(edge => accessCovers(granted, ceilingOf(edge)));
    if (!kept) {
      record.addedBy.push({type: "user", sharer, created: new Date(), ...fields, note});
      return;
    }
    kept.role = fields.role;
    if (fields.gadgetId === undefined) delete kept.gadgetId;
    else kept.gadgetId = fields.gadgetId;
    if (fields.mode === undefined) delete kept.mode;
    else kept.mode = fields.mode;
    if (note !== undefined) kept.note = note;
    let droppedEdges = new Set<PermissionEdge>(dropped);
    record.addedBy = record.addedBy.filter(edge => !droppedEdges.has(edge));
  }

  // The edges a removal by `caller` severs: every edge granting `profileId` access (for the owner)
  // or the caller's own user edges to them, narrowed to grants of `gadgetId` when given.
  #severs(caller: SharingCaller, profileId: string, gadgetId?: WorkpieceId)
      : (target: string, edge: PermissionEdge) => boolean {
    return (target, edge) => target === profileId &&
        (caller.isOwner || (edge.type === "user" && edge.sharer === caller.profileId)) &&
        (gadgetId === undefined || (edge.role === "use" && edge.gadgetId === gadgetId));
  }

  previewRemoveCollaborator(caller: SharingCaller, profileId: string, gadgetId?: WorkpieceId)
      : AffectedCollaborator[] {
    if (!this.storage.collaborators.get(profileId)) return [];
    return this.#computeAffected(this.computeEffectiveAccess(),
        this.computeEffectiveAccess({severed: this.#severs(caller, profileId, gadgetId)}));
  }

  /**
   * Remove a collaborator by severing the edges that grant them access -- with `gadgetId`, only
   * those granting that gadget. This is a *lazy* removal: nothing cascades and no records are
   * deleted. The target's record (and crucially, any edges where the target is the *sharer* of
   * access to others) is left intact, and dependents who lose their only path to a root simply
   * become unreachable -- they are denied at open() time, not pruned here. This makes the removal
   * trivially reversible: re-adding the target with "build" (see addCollaborator) restores their
   * downstream grants. Re-adding only gadget access leaves those grants inactive.
   *
   *   - The owner severs *all* incoming edges to the target (owner-removal means "gone now"),
   *     their `link` edges included, so a policy still on admits them again only if they reopen
   *     its link.
   *   - A non-owner severs only their own `user` edges to the target; if the target retains other
   *     edges, they keep the access those grant.
   *
   * `keepUsers` is optional re-root sugar: any listed dependent whose access would otherwise narrow
   * is granted fresh edges from the caller restoring what they lost (see `#reRootKeptUsers`).
   * Returns the collaborators whose access actually narrowed, excluding kept users.
   */
  removeCollaborator(caller: SharingCaller, profileId: string, keepUsers: string[],
                     gadgetId?: WorkpieceId): AffectedCollaborator[] {
    let target = this.storage.collaborators.get(profileId);
    if (!target) {
      throw new Error("User is not a collaborator.");
    }

    // Permission check: owner can remove anyone; collaborators can only remove users
    // they themselves added.
    let severed = this.#severs(caller, profileId, gadgetId);
    if (!caller.isOwner && !target.addedBy.some(edge => severed(profileId, edge))) {
      throw new Error("You can only remove users that you added.");
    }

    let baseline = this.computeEffectiveAccess();

    // Sever the edges that grant the target access. The record is retained even if it becomes
    // empty, so the target's own outgoing grants survive and the removal can be undone.
    target.addedBy = target.addedBy.filter(edge => !severed(profileId, edge));
    this.storage.collaborators.put(target);

    this.#reRootKeptUsers(caller, baseline, new Set(keepUsers));

    return this.#computeAffected(baseline, this.computeEffectiveAccess());
  }

  // ---------------------------------------------------------------------------------------
  // Link policies

  /**
   * The link policies that are on, for targets that can still be shared: none once
   * `ownerInvitesOnly` is set.
   */
  listLinkPolicies(): LinkPolicyInfo[] {
    if (this.ownerInvitesOnly()) return [];
    return Array.from(this.storage.linkPolicies.list())
        .filter(({target}) => target === "workspace" || this.gadgetExists(target.gadgetId))
        .map(({target, access}) => ({target, access}));
  }

  /** What setLinkPolicy() would narrow, with the same `target` and `access`. */
  previewSetLinkPolicy(caller: SharingCaller, target: ShareTarget, access: LinkAccess | null)
      : AffectedCollaborator[] {
    this.#requireCanShare(caller);
    this.#requireLinkAccess(target, access);
    return this.#computeAffected(this.computeEffectiveAccess(),
        this.#accessUnderPolicy(caller, target, access));
  }

  // Everyone's effective access were `target`'s link policy to give `access` (null: off). Throws
  // if `caller` would no longer hold "build": they could then keep nobody, themselves included
  // (see #reRootKeptUsers), so someone whose access does not depend on the link must change it.
  #accessUnderPolicy(caller: SharingCaller, target: ShareTarget, access: LinkAccess | null)
      : Map<string, CollaboratorAccess> {
    let after = this.computeEffectiveAccess({policy: {target, access}});
    if (!caller.isOwner && after.get(caller.profileId)?.role !== "build") {
      throw new Error(
          "Your own access depends on this link, so you can't turn it off. Ask the workspace " +
          "owner, or a member who was invited, to turn it off.");
    }
    return after;
  }

  /**
   * Turn `target`'s link policy on, giving `access`, or off, with null (see
   * Overseer.setLinkPolicy()). Turned off, the `link` edges it recorded are deleted; otherwise
   * they stay, conferring what it gives from now on (see computeEffectiveAccess). Each person in
   * `keepUsers` (everyone, for `"everyone"`) whose access narrows is given fresh edges from the
   * caller restoring what they lost (see `#reRootKeptUsers`), which is why a change that would
   * take away the caller's own "build" is refused. Given `previewed`, the profile.ids the
   * caller's previewSetLinkPolicy() returned, anyone else whose access narrows is kept too, as
   * nobody asked about them. Returns the collaborators whose access narrowed, kept people
   * excluded.
   */
  setLinkPolicy(opts: {
    caller: SharingCaller;
    target: ShareTarget;
    access: LinkAccess | null;
    keepUsers: string[] | "everyone";
    previewed?: string[];
  }): AffectedCollaborator[] {
    this.#requireCanShare(opts.caller);
    this.#requireLinkAccess(opts.target, opts.access);
    this.#accessUnderPolicy(opts.caller, opts.target, opts.access);

    let baseline = this.computeEffectiveAccess();
    let key = linkPolicyKey(opts.target);
    if (opts.access) {
      this.storage.linkPolicies.put({target: opts.target, access: opts.access});
    } else {
      this.storage.linkPolicies.delete(key);
      // Its `link` edges confer nothing now (see computeEffectiveAccess). Delete them, so that
      // turning the policy on again admits only whoever reopens the link.
      for (let record of Array.from(this.storage.collaborators.list())) {
        let kept = record.addedBy.filter(
            edge => edge.type !== "link" || edgePolicyKey(edge) !== key);
        if (kept.length < record.addedBy.length) {
          record.addedBy = kept;
          this.storage.collaborators.put(record);
        }
      }
    }

    let keepSet = new Set(opts.keepUsers === "everyone" ? baseline.keys() : opts.keepUsers);
    if (opts.previewed) {
      let previewed = new Set(opts.previewed);
      for (let id of baseline.keys()) if (!previewed.has(id)) keepSet.add(id);
    }
    this.#reRootKeptUsers(opts.caller, baseline, keepSet);
    return this.#computeAffected(baseline, this.computeEffectiveAccess());
  }

  // Throw unless `target`'s link policy can give `access` ("join" is the workspace's; "use" and
  // "view" a gadget's, which must be one that can be shared) and no `ownerInvitesOnly` keeps link
  // sharing off. Off (null) always can be set.
  #requireLinkAccess(target: ShareTarget, access: LinkAccess | null): void {
    if (access === null) return;
    if ((target === "workspace") !== (access === "join")) {
      throw new Error(target === "workspace"
          ? "A workspace's link can only let people join it."
          : "A gadget's link can only let people use or view it.");
    }
    if (target !== "workspace" && !this.gadgetExists(target.gadgetId)) {
      throw new Error(`No such gadget: ${target.gadgetId}`);
    }
    if (this.ownerInvitesOnly()) {
      throw new Error(
          "Link sharing is off for this workspace because it contains sensitive data. " +
          "The owner must add each person directly.");
    }
  }

  // ---------------------------------------------------------------------------------------
  // Share link management

  // Enforce that `caller` may manage `link`: the owner can manage any link; a collaborator only
  // the links they created. `action` is the user-facing verb (e.g. "revoke", "copy").
  #requireLinkManager(caller: SharingCaller, link: ShareLinkRecord, action: string): void {
    if (!caller.isOwner && link.createdBy !== caller.profileId) {
      throw new Error(`You can only ${action} share links that you created.`);
    }
  }

  // Look up a link by id, throwing the caller-facing error if the id is unknown or names an alias.
  #requireLink(linkId: string): ShareLinkRecord {
    let link = asLink(this.storage.shareKeys.get(linkId));
    if (!link) {
      throw new Error("Share link not found.");
    }
    return link;
  }

  /**
   * Mints another key for an existing link. `requireViewSharing` throws unless the deployment
   * allows view grants; it is awaited for a view link once the caller may copy it.
   */
  async newShareLinkKey(opts: {
    caller: SharingCaller;
    linkId: string;
    requireViewSharing: () => Promise<void>;
  }): Promise<{ key: string }> {
    let link = this.#requireLink(opts.linkId);
    let ceiling = this.#existingCeiling(link);
    if (link.revoked || !ceiling) {
      throw new Error("Share link not found.");
    }
    this.#requireLinkManager(opts.caller, link, "copy");

    // The caller may have lost "build" since creating the link, which left it conferring nothing
    // (see computeEffectiveAccess): a fresh key must not hand it out.
    this.#requireCanShare(opts.caller);
    if (link.mode === "view") await opts.requireViewSharing();

    let rawBytes = new Uint8Array(16);
    crypto.getRandomValues(rawBytes);
    let key = rawBytes.toHex();
    let hash = await hashShareKey(key);
    this.#requireShareLinksAllowed();
    this.storage.shareKeys.put({ id: hash, alias: link.id });
    return { key };
  }

  /**
   * The share links that are not revoked (see Overseer.listShareLinks()), each with what it gives
   * now: the workspace, or those of its gadgets that can still be shared. A link that gives
   * nothing is left out. The Overseer maps each `createdBy` profile.id to a display profile (which
   * may require RPC) to produce `ShareLinkInfo`s; see `getCreatorProfile`.
   */
  listShareLinks(): {link: ShareLinkRecord; gives: CollaboratorAccess}[] {
    // Listed up front, so that nothing below reads storage while a listing is open.
    return Array.from(this.#listLinks()).flatMap(link => {
      let gives = link.revoked ? undefined : this.#existingCeiling(link);
      return gives ? [{link, gives}] : [];
    });
  }

  /**
   * Resolve the display profile for a share link's creator using only locally-available data
   * (the collaborator table). Returns undefined if the creator is neither a current collaborator
   * nor matched here (e.g. the owner), in which case the Overseer resolves it via RPC. The final
   * fallback (a bare profile from the id) is also the Overseer's responsibility.
   */
  getCreatorProfile(createdBy: string): AiChatAuthorInfo | undefined {
    return this.storage.collaborators.get(createdBy)?.profile;
  }

  previewRevokeShareLink(caller: SharingCaller, linkId: string): AffectedCollaborator[] {
    let link = asLink(this.storage.shareKeys.get(linkId));
    if (!link) return [];
    this.#requireLinkManager(caller, link, "revoke");
    if (link.revoked) return [];

    return this.#computeAffected(this.computeEffectiveAccess(),
        this.computeEffectiveAccess({ revokedLinkId: linkId }));
  }

  /**
   * Revoke a share link by soft-revoking it (setting the `revoked` flag) rather than deleting it.
   * This is the lazy counterpart to removeCollaborator: the link record and every `shareKey` edge
   * referencing it stay intact (no dangling references), but the link contributes nothing to the
   * permission graph and its keys can no longer be redeemed. Its copies are deleted outright,
   * since no edge ever names an alias. Users who relied solely on it become unreachable and
   * are denied at open() time.
   *
   * `keepUsers` is optional re-root sugar, identical to removeCollaborator; `"everyone"` keeps
   * every collaborator whose access narrows, as of this synchronous step, so no one who joined
   * since the caller last looked is missed. Returns the collaborators whose access actually
   * narrowed, excluding kept users.
   */
  revokeShareLink(opts: {
    caller: SharingCaller;
    linkId: string;
    keepUsers: string[] | "everyone";
  }): AffectedCollaborator[] {
    let link = this.#requireLink(opts.linkId);
    this.#requireLinkManager(opts.caller, link, "revoke");
    let baseline = this.computeEffectiveAccess();

    link.revoked = true;
    this.storage.shareKeys.put(link);

    // Revoking makes the copies useless, and nothing references them, so delete them.
    this.storage.shareKeys.byAlias.delete(link.id);

    this.#reRootKeptUsers(opts.caller, baseline,
        new Set(opts.keepUsers === "everyone" ? baseline.keys() : opts.keepUsers));

    return this.#computeAffected(baseline, this.computeEffectiveAccess());
  }

  // ---------------------------------------------------------------------------------------
  // Permission-graph engine

  /**
   * Compute the effective access of every collaborator -- everything reachable from the owner or
   * a link policy through valid permission edges. A collaborator absent from the returned map has
   * no access.
   *
   * The owner is the implicit root with "build". Each edge confers its grant only while its
   * sharer holds "build", and a collaborator holds the union of what their valid edges grant:
   *   - A "user" edge's sharer is the owner or another collaborator.
   *   - A "shareKey" edge's "sharer" is the link's creator, and what it confers is the link's,
   *     narrowed to the one gadget the edge names, if any, and to a view if the edge says so.
   *   - A "link" edge has no sharer: it confers what its target's link policy gives now -- nothing
   *     while the policy is off -- or only a view if the edge says so.
   * A grant naming a gadget that can no longer be shared confers nothing (see `gadgetExists`).
   * The computation is a least fixed point: access only grows across passes, so it converges,
   * and a cycle of grants unreachable from a root supports nothing.
   *
   * `change` models a hypothetical change, used by the preview methods.
   *
   * Once `ownerInvitesOnly` is set, only direct grants from the owner count: every `shareKey` and
   * `link` edge (even for a link the owner created) and every `user` edge from anyone but the
   * owner is skipped. People who reached the workspace any other way lose access, and a
   * collaborator whose owner edges grant less than they reached transitively keeps only what those
   * grant.
   */
  computeEffectiveAccess(change: GraphChange = {}): Map<string, CollaboratorAccess> {
    let ownerGrantsOnly = this.ownerInvitesOnly();

    // Listed up front, so that nothing below reads storage while a listing is open.
    let collaborators = [...this.storage.collaborators.list()];
    let links = [...this.#listLinks()].filter(
        link => !link.revoked && link.id !== change.revokedLinkId);

    // A grant's ceiling depends only on the grant, so each is computed once.
    let ceilings = new Map<string, CollaboratorAccess | undefined>();
    let ceiling = (record: GrantFields): CollaboratorAccess | undefined => {
      let key = grantKey(record);
      if (!ceilings.has(key)) ceilings.set(key, this.#existingCeiling(record));
      return ceilings.get(key);
    };

    // Map linkId → what redeeming it grants and who supports it, excluding revoked links (the
    // persisted `revoked` flag, and the hypothetical `revokedLinkId` used by preview).
    let linkInfo = new Map<string, { creator: string; ceiling: CollaboratorAccess }>();
    for (let link of links) {
      let linkCeiling = ceiling(link);
      if (linkCeiling) linkInfo.set(link.id, { creator: link.createdBy, ceiling: linkCeiling });
    }

    // What each link policy gives, by its key: nothing once `ownerInvitesOnly` is set, and what
    // the hypothetical `change.policy` gives in place of its target's.
    let policies = new Map<string, GrantFields>();
    if (!ownerGrantsOnly) {
      for (let policy of this.storage.linkPolicies.list()) {
        policies.set(linkPolicyKey(policy.target), fieldsOf(policyGrant(policy)));
      }
      if (change.policy) {
        let {target, access} = change.policy;
        if (access) policies.set(linkPolicyKey(target), fieldsOf(policyGrant({target, access})));
        else policies.delete(linkPolicyKey(target));
      }
    }

    // Access known so far.
    let eff = new Map<string, CollaboratorAccess>();

    // Fixed-point iteration. Access only grows, so this converges.
    let changed = true;
    while (changed) {
      changed = false;
      for (let record of collaborators) {
        let id = record.profile.id;
        let known = eff.get(id);
        let best = known;
        for (let edge of record.addedBy) {
          if (change.severed?.(id, edge)) continue;
          let granted: CollaboratorAccess | undefined;
          if (edge.type === "link") {
            let offered = policies.get(edgePolicyKey(edge));
            if (!offered) continue;  // policy off
            granted = ceiling(edge.mode === "view" ? edge : offered);
          } else {
            let source: string;
            let conferred: CollaboratorAccess | undefined;
            if (edge.type === "shareKey") {
              if (ownerGrantsOnly) continue;
              let info = linkInfo.get(edge.keyId);
              if (!info) continue;  // link revoked or no longer exists
              source = info.creator;
              // A link to several gadgets gives one edge per gadget, each conferring its own.
              conferred = edge.gadgetId === undefined ? info.ceiling
                  : narrowAccess(info.ceiling, edge.gadgetId);
              // An edge narrowed to a view (see changeCollaboratorAccess()) confers only that.
              if (conferred && edge.mode === "view" && edge.gadgetId !== undefined) {
                conferred = useAccess([edge.gadgetId], [edge.gadgetId]);
              }
            } else {
              if (ownerGrantsOnly && edge.sharer !== this.ownerProfileId) continue;
              source = edge.sharer;
              conferred = ceiling(edge);
            }
            let upstream = source === this.ownerProfileId ? BUILD : eff.get(source);
            granted = upstream?.role === "build" ? conferred : undefined;
          }
          if (granted) best = best ? unionAccess(best, granted) : granted;
        }
        if (best && !(known && accessCovers(known, best))) {
          eff.set(id, best);
          changed = true;
        }
      }
    }

    return eff;
  }

  /**
   * The collaborators whose access narrowed when `ownerInvitesOnly` was set, given `baseline`,
   * the effective access computed just before the flag was set.
   */
  computeAffectedByOwnerInvitesOnly(
      baseline: Map<string, CollaboratorAccess>): AffectedCollaborator[] {
    return this.#computeAffected(baseline, this.computeEffectiveAccess());
  }

  // Diff two effective-access maps, returning the collaborators whose access narrowed. A user is
  // affected if they had access in `baseline` and `modified` grants them less: nothing at all
  // (newAccess null), or not everything they had. Profiles/edges are read from current storage.
  #computeAffected(
      baseline: Map<string, CollaboratorAccess>,
      modified: Map<string, CollaboratorAccess>): AffectedCollaborator[] {
    let result: AffectedCollaborator[] = [];
    for (let [id, oldAccess] of baseline) {
      let newAccess = modified.get(id) ?? null;
      if (newAccess && accessCovers(newAccess, oldAccess)) {
        continue;  // unchanged or (shouldn't happen) widened
      }
      let record = this.storage.collaborators.get(id);
      if (!record) continue;
      result.push({
        profile: record.profile,
        addedBy: record.addedBy,
        oldAccess,
        newAccess,
      });
    }
    return result;
  }

  // Optional re-root sugar for removeCollaborator/revokeShareLink/setLinkPolicy. Must be called
  // *after* the edge/key/policy has already been changed in storage. `baseline` is the
  // effective-access map from before the change. Each kept user whose access narrowed is given
  // fresh `user` edges from the caller restoring what they lost, so they retain it independently
  // of the severed path; a caller without "build" keeps no one, since their edges would confer
  // nothing.
  #reRootKeptUsers(
      caller: SharingCaller, baseline: Map<string, CollaboratorAccess>,
      keepSet: Set<string>): void {
    if (keepSet.size === 0) return;

    let afterSever = this.computeEffectiveAccess();
    if (!caller.isOwner && afterSever.get(caller.profileId)?.role !== "build") return;

    for (let id of keepSet) {
      let prior = baseline.get(id);
      if (!prior) continue;  // had no access to begin with -- nothing to keep

      let now = afterSever.get(id);
      if (now && accessCovers(now, prior)) continue;  // nothing lost -- no edge needed

      let record = this.storage.collaborators.get(id);
      if (!record) continue;

      for (let fields of grantFieldsFor(lostAccess(prior, now))) {
        this.#grantEdge(record, caller.profileId, fields);
      }
      this.storage.collaborators.put(record);
    }
  }
}
