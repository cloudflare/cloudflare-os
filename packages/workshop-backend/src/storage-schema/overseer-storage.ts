// The Overseer Durable Object's storage schema: `makeOverseerStorage()` and the record types it
// stores.
//
// Everything a workspace persists in its Overseer is declared in this one file, so that a change
// to the stored shape of a workspace shows up as a change here. Declare new collections,
// singletons, and record types here even when the code operating on them lives in another module
// (git-cache.ts, sharing.ts, agent.ts, ...). The exception is types that are also
// part of the wire API (e.g. BlueprintMetadata): those are defined in workshop-shared and stored
// as-is. Where old records still hold something the wire type has since dropped, the stored
// shape is declared here as a `Stored*` type extending it (or a `Legacy*` type, for a shape no
// longer written at all), so that readers of old data need no ad-hoc casts.
//
// This file has no runtime dependency on any other backend module, so any of them may import it
// without creating a cycle.

import type { RpcTarget } from "capnweb";
import type { RpcStub as NativeRpcStub } from "cloudflare:workers";
import type {
  AssistantMessage, TextContent, ThinkingContent, ToolCall,
} from "@earendil-works/pi-ai";
import { createTypedStorage, collection, singleton, keyString } from "@gadgets/typed-storage";
import {
  ADMIN_CONNECTION_ID, actionChangeTime, isAgentRun,
  type ActionState, type AdminAccessGrant, type AgentSpawnerConfig, type AiChatAuthorInfo,
  type AiChatMessage,
  type AlwaysAvailableResource,
  type AiChatMetadata, type BlueprintBindingAnnotation, type BlueprintMetadata,
  type BlueprintOutput, type ChatGadgetPinRecord, type ChatTimelineHead, type CollaboratorRole, type GadgetLook,
  type GadgetUpstream, type GatekeeperCreationSpec, type PermissionEdge, type WorkpieceId, type WorkspaceLook,
} from "@gadgets/workshop-shared/api";
import type { CodeChange } from "@gadgets/workshop-shared/code-change";
import type {
  ActionDescription, ActionKind, BranchId, Gatekeeper, GitObjectType, GitOid, HookController,
  HookDescription, ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import type { SpawnCallableOptions } from "../agent-spawner-binding";
import type { ListingPart } from "../workspace-listing";

// =======================================================================================
// Workpieces

export type GatekeeperClass = DurableObjectClass<Gatekeeper<any>>;

/**
 * A gatekeeper (connection) workpiece. IDs are allocated from the shared workpiece counter (see
 * the `nextGatekeeperId` singleton), so they never collide with gadget IDs.
 */
export type GatekeeperRecord = {
  id: WorkpieceId;
  resourceTitle?: string,   // denormalized to avoid gatekeeper query
  resourceUrl?: string;     // denormalized to avoid gatekeeper query
  hasSlashCommands?: true;  // denormalized from ResourceDescription
  class: GatekeeperClass,
  hook?: string,  // export name to which the gatekeeper's hook is connected

  /**
   * Records how this gatekeeper was originally created, enabling blueprint metadata derivation
   * and naming what verifies collaborators who observe through it (see "Authorization model" in
   * docs/sharing.md for since when every connection has one).
   */
  creationSpec: GatekeeperCreationSpec;

  /**
   * Set the first time the gatekeeper is found to implement Gatekeeper.applyActions(): the
   * highest action ID recorded by then. The connection's pending actions up to it are its
   * leftovers, recorded on no branch of the gatekeeper's: each is visible in every view and
   * applied ahead of the rest, by name (see OverseerImpl.adoptsBranches). Absent while the
   * gatekeeper applies one action at a time, so that every pending action is visible in every
   * view. TODO: Remove once no leftover is pending.
   */
  leftoversThrough?: number;

  /**
   * Who created the connection: the member whose session made it, or the initiator of the agent
   * turn that created its resource. Absent on an ambient capsule, which no person creates, and on
   * a record whose creator was not recorded: one written before creators were recorded, or a
   * resource created in a turn that has no record.
   */
  createdBy?: AiChatAuthorInfo;

  /**
   * Hex DO ID of the user whose account created this gatekeeper (for external resources and agent
   * spawners). Used to guard `GatekeeperClient.getCreatedAccountId()` so a user's private account
   * ID is never exposed to collaborators, and as the authoritative model-owning user for an agent
   * spawner after an in-place edit changes its model.
   */
  creatorUserId?: string;

  /**
   * Connected account ID (in `creatorUserId`'s User DO) used to create this external-resource
   * gatekeeper. Absent on vendorless connections and records created before this was recorded.
   */
  createdAccountId?: number;

  /**
   * Present on agent spawners only: the bindings given to each agent the spawner starts, keyed
   * by binding name. Seeded from the AgentSpawnerConfig.env the spawner was created with, then
   * edited like a gadget's (see GadgetRecord.bindings), and read when an agent is spawned.
   */
  bindings?: Record<string, BindingRecord>;

  /**
   * OBSOLETE: Before we had support for multiple gadgets per workspace, the binding name and
   * blueprint annotation information lived on the GatekeeperRecord. These properties continue
   * to be declared only to support migrating them away. The version 0 -> 1 migration copies
   * these into `GadgetRecord.bindings` for the default gadget. (A later migration may delete the
   * originals, or they may just be left around, but if so they are stale.)
   */
  bindingName?: string;
  blueprintAnnotation?: StoredBlueprintBindingAnnotation;
};

/**
 * The vendor a connection belongs to, as its creationSpec names it (case preserved, as account
 * selection and the User DO's getVerifier() expect it). Undefined for vendorless records
 * (aiModel/agentSpawner).
 */
export function connectionVendorId(record: GatekeeperRecord | undefined): string | undefined {
  let spec = record?.creationSpec;
  return spec && "vendorId" in spec ? spec.vendorId : undefined;
}

/**
 * The vendor a connection is known by where it needs one (an observer's need, a hook's firing):
 * its vendor's id, or ADMIN_CONNECTION_ID for the built-in admin connection, which has no vendor
 * of its own. Undefined for a connection that has neither (aiModel, agentSpawner).
 */
export function connectionOrAdminVendorId(record: GatekeeperRecord | undefined)
    : string | undefined {
  return record?.creationSpec.type === "admin" ? ADMIN_CONNECTION_ID : connectionVendorId(record);
}

/**
 * What verifies a collaborator who observes through a connection: an account of the connection's
 * vendor, which the collaborator chooses; "kernel" for a built-in connection that verifies who the
 * collaborator is, with a verifier the Workshop mints and no account chosen (see
 * KernelObserverVerifier); undefined for a connection that verifies nobody (aiModel/agentSpawner).
 */
export function observerVerifierSource(record: GatekeeperRecord | undefined)
    : {vendorId: string} | "kernel" | undefined {
  if (record?.creationSpec.type === "admin") return "kernel";
  let vendorId = connectionVendorId(record);
  return vendorId === undefined ? undefined : {vendorId};
}

/**
 * A stored blueprint annotation. Those written while the UI still offered an exclusion control
 * may carry `included: false`, which keeps the binding out of blueprints. Nothing writes the
 * flag anymore, but old binding edges still hold it and collectBindingMetadata honors it.
 */
export type StoredBlueprintBindingAnnotation = BlueprintBindingAnnotation & {included?: boolean};

/**
 * The props of an agent-spawner gatekeeper's `GatekeeperRecord.class` stub. They are baked into
 * the stored stub, so this is a stored shape like any other record here: they cannot be edited
 * in place, only replaced by minting a new stub (as the version 0 -> 1 migration does).
 */
export type AgentSpawnerBindingProps = {
  /**
   * OBSOLETE: ID of the overseer under which this agent should run. Present on stubs minted
   * before version 6, but nothing reads it anymore: a spawn now finds its overseer through the
   * gatekeeper session (see AgentSpawnerQueueImpl). Declared only so the name is not reused.
   */
  overseerId?: string,

  config: Omit<AgentSpawnerConfig, "env"> & {
    /**
     * OBSOLETE: The spawner's bindings as of its creation, baked into stubs minted before
     * version 6. A spawner's bindings now live in `GatekeeperRecord.bindings`, which is what a
     * spawn reads, so this copy is stale. Declared only so the name is not reused.
     */
    env?: AgentSpawnerConfig["env"],
  },

  /**
   * DO ID of the user who created this binding. When agents are spawned, the model is
   * resolved from this user's account. Falls back to the gadget owner for bindings
   * created before collaborator support was added.
   */
  creatorUserId?: string,
};

/**
 * An agent-spawner config as stored before `env` became a name -> workpiece map (see
 * AgentSpawnerConfig.env): `env` was a binding-name allowlist, and its absence meant
 * "unrestricted". The version 0 -> 1 migration rewrote the configs held by gatekeeper records
 * (their `creationSpec` and AgentSpawnerBindingProps), but not the copies frozen into chats that
 * had already been spawned (see AiChatAgentContext.spawnerConfig).
 */
export type LegacyAgentSpawnerConfig = Omit<AgentSpawnerConfig, "env"> & {env?: string[]};

/**
 * A binding edge from a gadget or agent spawner to a target workpiece, stored in
 * GadgetRecord.bindings or GatekeeperRecord.bindings keyed by binding name. A gadget's targets
 * are gatekeepers; a spawner's may also be gadgets.
 */
export type BindingRecord = {
  target: WorkpieceId;

  /**
   * User-provided metadata for how this binding should appear in blueprints. Absence means not
   * yet configured. This lives on the edge, not on the gatekeeper: two gadgets binding the same
   * gatekeeper can annotate it differently for their respective blueprints.
   */
  blueprintAnnotation?: StoredBlueprintBindingAnnotation;

  /**
   * Present while the binding edge is provisional: it was added within the given chat and
   * follows that chat's accept/reject lifecycle exactly like code changes and gadget creations
   * (see GadgetRecord.pending, whose stamping and crash-recovery mechanics this mirrors
   * edge-for-edge via the "changes" message's `addedBindings`). A pending edge is real in the
   * registry so the originating chat's own preview/test runs see it, but for *reads* everything
   * else (mainline loads, other chats, blueprints, "use"-role sharing) treats it as nonexistent.
   * A spawner's pending edge reaches no agent at all, since spawned agents run in chats of
   * their own. For *writes* it still occupies its name: another chat attempting to add the same
   * name fails with an explicit error until this chat's changes are accepted or reverted.
   */
  pending?: {chatId: number, sequence?: number};
};

/**
 * A gadget workpiece (one variant of WorkpieceRecord, below). IDs are allocated from the shared
 * workpiece counter (see the `nextGatekeeperId` singleton), so they never collide with
 * gatekeeper or worktree IDs -- in particular the facet names `gadget${id}` and
 * `gatekeeper${id}` can never collide either.
 */
export type GadgetRecord = {
  type: "gadget";
  id: WorkpieceId;
  /** The gadget's id in links to it: GadgetSummary.urlId, made by newUrlId() (url-ids-kv.ts). */
  urlId: string;
  title: string;
  created: Date;

  /**
   * The output format this gadget was built as, copied from the blueprint it was instantiated
   * from (see BlueprintMetadata.output). Absent for a gadget built from scratch, which displays as
   * a generic app. Purely descriptive: it names and draws the gadget, and confers nothing.
   */
  output?: BlueprintOutput;

  /**
   * How to draw the gadget's icon (GadgetSummary.look): as the agent that created it guessed, or
   * as someone set it since. Purely descriptive, like `output`.
   */
  look?: GadgetLook;

  /**
   * Name of the gadget to use in the workspace's default binding list for new chats. That is, when
   * a new (normal, non-spawner) chat is started, this gadget will be available in its `env` under
   * this name from the start. The name is typically chosen at creation time (an argument to the
   * agent's createGadget tool). Gadgets which are still pending (`pending` is present) are
   * omitted from the default binding list, but still have `bindindName` set so that they claim the
   * name in the unique index, preventing awkward conflicts if two chats were to try to create the
   * same-named gadget provisionally at the same time.
   */
  bindingName: string;

  /**
   * The gadget's head commit (40-hex oid) in the workspace's git object store -- its committed
   * mainline code (see git-cache.ts and the `gitObjects` collection). This field is the gadget's
   * "ref": the store itself has no ref layer. It advances only in mergeChanges(), which requires
   * the accepting chat to have already merged this commit (accepts are fast-forward only), and is
   * surfaced to clients as WorkpieceSummary.commitId.
   *
   * Invariant: **every permanent gadget has a head**; `commitId` is absent only while the gadget
   * is `pending` (its files exist only in the creating chat's proposed changes, and only that
   * chat can promote it). A gadget with no code gets an *empty-tree* initial commit -- at
   * permanent creation (createGadget with no chatId, blueprint instantiation) or synthesized by
   * the git migration -- so there is always a commit for a chat's first edit to pin, and
   * "rooted at nothing" is representable as an ordinary pin at the empty tree rather than as
   * unpinned doc content, which nothing could safely reconcile once another chat's accept moved
   * the head. Accepting a covered creation likewise always writes a first commit (an empty tree
   * when the gadget has no files yet), so promotion establishes the invariant too.
   */
  commitId?: string;

  /**
   * The blueprint this gadget follows and the release of it the gadget most recently merged.
   * Set when the gadget is instantiated from a blueprint, and by each accept of a proposal to
   * merge one into it (see AiChatMessageBody.blueprintMerges). A gadget created from scratch
   * is born with one that names no blueprint, which is how it says so.
   *
   * Absent if where the gadget came from is not known. That is so of a gadget an agent is
   * creating from a blueprint, until the creation is accepted. Otherwise it is so only of a
   * gadget made before this was recorded, and not of all of those: where the chat log still
   * told, migrateToBlueprintUpstreams() marked the ones made from scratch, and named the
   * blueprint, with no release, of the ones an agent created from one.
   *
   * The record has to name the blueprint because the release commit in the gadget's history
   * does not: a blueprint id is a share link, and release commits travel on into the packs of
   * blueprints derived from them.
   */
  upstream?: GadgetUpstream;

  /**
   * This gadget's bindings: binding name (as it appears in the gadget worker's `env`) -> binding
   * edge. Expected to stay small, so it's a map on the record rather than a separate collection.
   */
  bindings: Record<string, BindingRecord>;

  /**
   * Present while the gadget is provisional: it was created within the given chat and follows
   * that chat's accept/reject lifecycle exactly like code changes (see mergeChanges() /
   * revertChanges()). `sequence` is the chat-log sequence of the "changes" message whose
   * `createdGadgets` records the creation; it is stamped in the same transaction that persists
   * the message (the step's barrier), so the log and the registry can never disagree. An
   * unstamped record means the creating step hasn't reached its barrier yet: normally that step
   * is still running, but after a mid-step crash the record may linger -- backed by nothing,
   * since the step's message is by construction lost -- and is reaped (see
   * reconcilePendingGadgets()). The chat log is the source of truth; this record materializes
   * it so the gadget is fully functional (bindings, facet, env) before acceptance.
   */
  pending?: {chatId: number, sequence?: number};
};

/**
 * A worktree workpiece (the other variant of WorkpieceRecord): a file tree rooted at a git
 * commit, created by an agent's createWorktree tool and private to the chat that created it.
 * The agent reads and edits its files with the regular file tools -- its edits ride the chat's
 * ordinary change stream, pinned on first modification like a gadget's (see `pinBase`) -- but
 * it has no output, no bindings, no facet, and never executes. Clients see it as a
 * WorktreeSummary on build-role workpiece subscriptions (see subscribeToWorkpieces) and read its
 * content lazily, by commit and path (see listTree / readFilesAtCommit); its change-stream
 * entries and pins are delivered like a gadget's.
 */
export type WorktreeRecord = {
  type: "worktree";
  id: WorkpieceId;
  title: string;
  created: Date;

  /**
   * The chat this worktree belongs to. Permanent (never cleared): this is what keeps the
   * worktree chat-private for its whole life, independent of the `pending` lifecycle below --
   * acceptance makes the *record* permanent, not the worktree visible elsewhere. The worktree is
   * deleted with its chat.
   */
  chatId: number;

  /**
   * The commit the worktree was created at. Immutable. (Unrelated to a chat pin's
   * `baseCommit`; see `pinBase`.)
   */
  baseCommit: string;

  /**
   * The last *explicit* commit (initially baseCommit): what the worktree API reports as HEAD and
   * what explicit commits parent on. Not advanced in this change -- the Worktree binding API's
   * commit() lands separately -- but stored from birth so the record shape is final.
   */
  headCommit: string;

  /**
   * The accepted commit (initially baseCommit): the worktree's content as of the chat's last
   * accept, and the worktree analog of a gadget's head. An unpinned worktree reads as this
   * commit's tree; the epoch's first modification -- a write, or a commit() -- pins the worktree
   * in the chat at exactly this commit, and the epoch's OT rows compose on it. An agent step can
   * then re-root the pin at a hidden commit holding the step's result (see
   * WorktreeTurnAccess.reRoot in agent.ts), after which later rows compose on that commit
   * instead. Either way the chat pin's `mergedCommit` is this commit, the one the chat's changes
   * are reviewed against; its `baseCommit` (not this record's `baseCommit`, the creation commit)
   * equals it until a re-root. Advanced only by epoch resets, to the accept's auto-commit of the
   * chat's content, which parents on this commit (never by explicit commits or re-roots --
   * either would accept the chat's changes without review). Published as
   * WorktreeSummary.pinBase: the commit the UI reads an unpinned worktree from, and the base a
   * client's pin declaration must name.
   */
  pinBase: string;

  /**
   * Never set: a worktree has no workspace-level binding name -- the name it was created under
   * lives only in its chat's binding map, so two chats can each have a worktree named `REPO`.
   * Declared (as optional-and-undefined) so the unified byBindingName index function can read
   * `record.bindingName ?? null` across the union, which also keeps the index keys of pre-v4
   * rows -- whose `type` discriminant is not yet stamped -- correct during the migration window.
   */
  bindingName?: undefined;

  /**
   * Set only between creation and the "changes" message that records it (via
   * `createdWorktrees`), which clears it in the same write: an unstamped record whose chat has
   * no active turn is a crash orphan, reaped by reconcilePendingGadgets like an unstamped
   * gadget. Unlike GadgetRecord.pending, it is never stamped for a later accept or revert to
   * decide on, because creating a worktree proposes nothing (see proposedChangeWorkpieceIds):
   * once recorded, the worktree lives as long as its chat, and a revert covering the creation
   * rolls back its content and head but never deletes it. `sequence` appears only on records
   * written before this was so; reconcilePendingGadgets promotes those.
   */
  pending?: {chatId: number, sequence?: number};
};

/**
 * The unified workpiece registry record: the `gadgets` collection (named before worktrees
 * existed) stores both variants, discriminated by `type`. One table so a WorkpieceId resolves
 * in one lookup and content-handling code can be shared; rows written before schema version 4
 * lack the discriminant on disk and are stamped `type: "gadget"` by migrateToWorkpieceTypes.
 */
export type WorkpieceRecord = GadgetRecord | WorktreeRecord;

// =======================================================================================
// Git object store

/**
 * One object of the workspace git store, in one of two forms. Content-addressed by `oid` (the
 * 40-hex SHA-1 of the whole object, as git names it) in both, hence immutable and idempotent to
 * rewrite. Tell the forms apart with `isChunkedBlobRecord()` (git-chunked-blob.ts).
 */
export type GitObjectRecord = GitInlineObjectRecord | GitChunkedBlobRecord;

/**
 * Any object, stored whole: `data` is the zlib-deflated loose object exactly as git would store
 * it under `.git/objects/xx/yyyy...`. Every object of up to CHUNK_MAX_SIZE (1 MiB) is written in
 * this form, and so were all objects before chunking existed, up to 8 MB.
 */
export interface GitInlineObjectRecord {
  oid: string;
  data: Uint8Array;
}

/**
 * A blob over CHUNK_MAX_SIZE, stored as an index of chunks (see git-chunked-blob.ts). Each chunk
 * is an ordinary inline blob row of the same collection; the concatenation of the chunks'
 * payloads, in order, is this blob's payload. `oid` is the SHA-1 of the whole blob (never of the
 * chunk list), so the chunking is invisible outside the store. Chunks are written before the
 * index row, so an index row's presence implies its chunks'. Only blobs are ever chunked, so this
 * form has no `type`.
 *
 * An index entry serializes to about 70 bytes, so at the 256 KiB average chunk size an 8 MiB
 * index row would describe a blob of over 25 GB, beyond a Durable Object's whole storage: one
 * level of index always suffices.
 */
export interface GitChunkedBlobRecord {
  oid: string;
  /** Total payload byte length. */
  size: number;
  /** Total number of `\n` bytes in the payload. */
  newlines: number;
  /** In payload order; non-empty; offsets strictly increasing, the first 0. */
  chunks: GitBlobChunk[];
}

/**
 * One entry of a chunked blob's index. The chunk's own size and newline count are derived from
 * the next entry's `offset` and `line` (or the record's `size` and `newlines`, for the last), so
 * neither is stored.
 */
export interface GitBlobChunk {
  /** The chunk's blob oid. */
  oid: string;
  /** Byte offset in the whole payload of the chunk's first byte. */
  offset: number;
  /**
   * The number of `\n` bytes in all preceding chunks: equivalently, the 0-based number of the
   * line containing this chunk's first byte.
   */
  line: number;
}

/**
 * Per-oid metadata relating a git object to gatekeepers' remotes. One row per oid with source
 * *arrays* (rather than one row per pair, the idiomatic typed-storage shape); a row may exist
 * for an object the store does not hold.
 */
export interface GitObjectMetadataRecord {
  oid: GitOid;

  /**
   * The object's type. Always known at write time: *measured* from hash-verified bytes
   * (put/consumePack), or *asserted* by the referencing context
   * that introduced the oid (a tree entry's mode, a commit's tree/parent headers, an
   * advertisement) -- which is how it can exist for objects never fetched. The two grades are
   * distinguished by `size`: measured writers always record both together, so `size !==
   * undefined` iff the type is proof-grade. Conflicting claims (always a forged object or a
   * gatekeeper bug) are reconciled by `#metaFor`: measured wins unconditionally, an assertion
   * never overrides a measured type, and among assertions "commit" wins, otherwise first claim
   * kept. Readers must never hard-reject an operation based on an assertion-grade type --
   * decode local bytes or pull first; asserted types only shape advisory pull hints.
   */
  type: GitObjectType;

  /**
   * The payload byte size. Recorded ONLY from bytes actually measured: a stored put() or pack
   * entry. (Rows from before every size was stored may also carry the size of an object that
   * was measured but declined for its size; such an object is pulled like any other.) Never
   * inferred from an object's *absence* -- an omitted blob's size is unknowable, and an
   * absence-based record would durably trust gatekeeper behavior as if it were a measurement.
   * Doubles as `type`'s evidentiary grade (see its doc).
   */
  size?: number;

  /**
   * Gatekeepers whose remote *provably* possesses this object: entered only by a hash-verified
   * put() from that gatekeeper or by a successfully applied push to it. This is what the scoped
   * read view serves, what push ancestry verification terminates on, and what the marking walk
   * skips.
   */
  onRemote: WorkpieceId[];

  /**
   * Unproven pull-routing hints: gatekeepers that advertised this commit, or that are recorded
   * as a source, proven or not, of a stored object referencing this one. Used to route pulls
   * and to bound the marking walk; grants no reads. A wrong claim only misroutes a pull (the
   * next recorded source is tried).
   */
  pullableFrom: WorkpieceId[];

  /**
   * Queued pushes that include this object, written by the marking walk at submitAction and
   * keyed to the action (via the `byPendingPushAction` index) for cleanup. This is the read
   * grant that lets the destination gatekeeper simulate a queued push as if it had already
   * landed.
   */
  pendingPush: { gatekeeperId: WorkpieceId, actionId: number }[];
}

// =======================================================================================
// Actions and hooks

export type GatekeeperCaller = {
  from: "agent";
  chatId: number;
} | {
  from: "gadget";
  chatId?: number;

  /**
   * Which gadget made the call. Optional for backward compatibility: callers embedded in
   * ActionRecords persisted before multi-gadget support have no gadgetId. `defaultGadgetId`
   * should be assumed when `gadgetId` is absent -- except by observer tracking, which refuses
   * such a caller (see observerContextOf): the default gadget can change, and attribution must
   * not. May name a connection instead, which is drawing itself as a gadget (see
   * GatekeeperClient.connectToGadget()).
   */
  gadgetId?: WorkpieceId;
} | {
  from: "user";
  chatId?: number;
} | {
  from: "hook";

  /**
   * The gadget the firing hook wakes: its BoundHookRecord's `gadgetId`, or the `defaultGadgetId`
   * that resolved to when it fired. Observer tracking attributes the firing's observations to it
   * (see observerContextOf). Absent when neither names a gadget, and on records written before
   * firings carried it.
   */
  gadgetId?: WorkpieceId;
};

/**
 * A stored action description. Records written before the wire type required `autoApprovable` may
 * lack it, and so may a creation card from a stale GatekeeperVendor.createResource(), whose reply
 * is not validated; readers treat absence as `false`.
 */
export type StoredActionDescription =
    Omit<ActionDescription, "autoApprovable"> & {autoApprovable?: boolean};

/** Why an action failed to apply (see ActionLogEntry.applyError). */
export type ApplyError = {message: string, retryable: boolean, outcomeUnknown?: true};

export type ActionRecord = {
  id: number,
  gatekeeperId: WorkpieceId;
  caller: GatekeeperCaller;
  resourceTitle?: string;   // denormalized to avoid gatekeeper query
  resourceUrl?: string;     // denormalized to avoid gatekeeper query
  createdAt: Date;

  /**
   * When the record last changed state: an action's approval/rejection, a failure to apply it or
   * its accept on an unsaved resource (see `accepted`), a hook's enable/disable toggle or
   * deletion. Absent while nothing has happened since creation (and on legacy records from before
   * it was tracked).
   */
  appliedAt?: Date;

  state: ActionState;

  /**
   * OBSOLETE: May still be present in records written when there was only one gadget per
   * workspace. Ignore; use `resourceTitle` for display instead.
   */
  bindingName?: string;
} & ({
  type: "action";
  /**
   * Action key assigned by the gatekeeper, passed back on apply/reject/revert; or "create" for the
   * creation queued by createExternalResource, which applies via Gatekeeper.applyCreation().
   */
  action: number | "create";
  description: StoredActionDescription;
  resolvedBy?: AiChatAuthorInfo;  // set when resolved (approved/rejected); absent while pending (or legacy)
  autoApproved?: boolean;         // set when applied automatically rather than by a human
  applyError?: ApplyError;  // see ActionLogEntry.applyError

  /**
   * The reconciliation mark: set on each action a Gatekeeper.applyActions() call names, before
   * the call, and cleared once the call's result is recorded for it. Found already set when a
   * call begins, it means an earlier call that named the action lost its result, so the action
   * may have been applied then (see OverseerImpl.applyActionList).
   */
  applying?: true;

  /**
   * Set on a staged action that waits for a user's review instead of applying at once: one a
   * gadget submitted while a "use" collaborator was using it, or had just been (see
   * OverseerImpl.submitAction), and, by the version 11 migration, each one pending from before
   * staging applied actions at once. Staging holds it, and what follows it on its connection,
   * until a user decides it (see OverseerImpl.#stagedRun), or, with "unlessRule", which marks one
   * a rule covered when it was submitted, only while no rule covers it. Meaningless once it is
   * decided or accepted (ActionRecord.accepted).
   */
  heldForReview?: true | "unlessRule";

  /**
   * Set when a user accepted the action on a connection whose resource was unsaved, its creation
   * pending (see OverseerImpl.acceptBranch): who accepted it, when, and whether automatically.
   * From then on staging holds it, whatever its caller (see actionBranch), until the resource is
   * saved, which applies it as approved by `by`.
   */
  accepted?: {by: AiChatAuthorInfo, at: Date, autoApproved: boolean};

  /**
   * The move mark: set with `accepted` on each of a branch's actions that an accept is moving to
   * staging, before its gatekeeper is told (Gatekeeper.stageActions()), and cleared once that call
   * has returned. Until then the action stays on its branch, and the gatekeeper is told again
   * before anything else happens on the connection (see OverseerImpl.settleMoves).
   */
  moving?: true;
} | {
  type: "observation";

  /**
   * `subresources` is kept only on an observation the Workshop verified them for: it writes the
   * validated list, and strips the field from a pending creation's simulated read. Kept, it makes
   * the record an observer requirement, attributed by `caller` (see observerContextOf and
   * ObserverLedger.observerScope). Nothing else stores requirements, which is why the
   * action log is append-only: deleting such a record would silently drop checks while its
   * connection still exists.
   */
  description: ObservationDescription;
} | {
  type: "bindHook";

  /** Denormalized so that the log is coherent even after the hook itself has been deleted. */
  description: HookDescription;

  /**
   * Binding a hook is treated as an action in the log for the purpose of logging that the hook
   * was created, but hooks are also independently long-lived entities that live in their own
   * table. `hookId` is a reference into the bound hooks table.
   *
   * This becomes `undefined` if the hook was later deleted.
   */
  hookId?: number;

  /** Denormalized for display purposes. */
  enabled: boolean;
});

/**
 * Key of the actions `byLastChanged` index: last state-change time, id-disambiguated because the
 * frozen clock makes same-instant records routine. Every mutation path stamps appliedAt (apply,
 * reject, stampBindHookAction); one that doesn't would be missed by the resume replay.
 */
export function actionLastChangedKey(record: ActionRecord): string {
  return `${keyString(actionChangeTime(record).valueOf())}.${keyString(record.id)}`;
}

export type BoundHookRecord = {
  id: number;
  actionId: number;
  gatekeeperId: WorkpieceId;

  /**
   * The gadget whose code this hook wakes: shown as the hook's gadget, deleted with it, and
   * trusted for its "use" scope and the attribution of its firings (see GatekeeperCaller).
   * Operationally the `callback` encapsulates its own OverseerRestoreParams, which an agent-bound
   * hook's inferred gadgetId (see OverseerImpl.bindHook) can rarely mismatch; that is accepted.
   * If omitted, use `defaultGadgetId`.
   */
  gadgetId?: WorkpieceId;

  vendorId?: string;
  controller: Fetcher<HookController<RpcTarget>>;
  callback: NativeRpcStub<RpcTarget>;
  description: HookDescription;
  enabled: boolean;

  /**
   * A random identity given when the hook is bound, which the initiator its service fires it
   * through carries (see OverseerDurableObject.startHook()). An id is not enough to name a hook
   * for good: a rollback gives the ids of the hooks it discards out again. Absent on a hook
   * bound before hooks had one.
   */
  binding?: string;

  /**
   * When the hook was turned on and off, in milliseconds, oldest first: the last is when it took
   * its present state (`enabled`), and each one before it the other state. A rollback reads from
   * them whether the hook was on at the instant it restores, which the present state alone does
   * not say. Kept for as long as the platform keeps what a rollback restores from. Absent on a
   * hook not turned on or off since they were kept: its action says when it last changed.
   */
  toggledAt?: number[];
};

/** A user opt-in to auto-approve actions carrying a given `actionKind` on a given gatekeeper, in
 * chats in Review (see ChatMode). */
export type AutoApproveTagRecord = {
  gatekeeperId: WorkpieceId;
  /**
   * The action kind (stable tag + display label, from ActionDescription.actionKind), captured when
   * the rule was enabled so the rule can be listed without showing the raw machine tag.
   */
  actionKind: ActionKind;
  /** Who turned this rule on. */
  enabledBy: AiChatAuthorInfo;
};

// =======================================================================================
// Chats and agents

/**
 * Primary key of a record in a chat-scoped collection: the chat's id, then the integer
 * component(s) that identify the record within the chat, e.g. `chatKey(chatId, sequence)` for a
 * message in `chats`. Each collection keyed this way names its components where it is declared
 * in makeOverseerStorage. Keys order by each component in turn, so one also serves as a
 * `start`, `startAfter` or `end` bound when listing.
 */
export function chatKey(chatId: number, ...rest: [number, ...number[]]): string {
  return [chatId, ...rest].map(keyString).join(".");
}

/**
 * `list()` prefix selecting one chat's records in a chat-scoped collection -- or, given leading
 * key components too, the chat's records that share them, e.g. `chatKeyPrefix(chatId,
 * generation)` for one generation of `chatChanges`.
 */
export function chatKeyPrefix(chatId: number, ...leading: number[]): string {
  return [chatId, ...leading].map(keyString).join(".") + ".";
}

/**
 * A stored chat metadata row. Rows written before proposed-ness became derived (see
 * Overseer.proposedChangeWorkpieceIds) carried a cached `hasProposedChanges` flag; nothing
 * writes or reads it anymore, but old rows still hold stale values, so the stored shape admits
 * it and chatMetaForClient strips it from deliveries.
 */
export type StoredChatMetadata = AiChatMetadata & {hasProposedChanges?: boolean};

/** The key the chatMeta collection's byListing index lists an agent spawner's runs under. */
export function chatListingSpawnerKey(spawnerId: WorkpieceId): string {
  return `spawner:${spawnerId}`;
}

/**
 * A stored "changes" message. Those written before git-backed code storage carry the retired
 * Yjs (V2) `update` payload, which is gone from the wire type but kept on disk as rollback
 * insurance. The git-storage migration's conversion is the only reader that applies it; agent
 * replay only tests its presence, and hydrateChatMessageForClient strips it from deliveries.
 */
type StoredChangesMessage = Extract<AiChatMessage, {type: "changes"}> & {update?: Uint8Array};

/**
 * A stored chat message: the wire type plus server-only fields, which are removed before the
 * message is sent to clients. "changes" messages may also be legacy ones (see
 * StoredChangesMessage).
 */
export type StoredChatMessage =
    (Exclude<AiChatMessage, {type: "changes"}> | StoredChangesMessage) & {
      /**
       * For unread counts: how many visible messages (text or attachments; see
       * `isCountableChatMessage()` in overseer.ts) the chat has up to and including this record,
       * counting only from when unread tracking began. Every new record gets this, visible or not,
       * so any read position can be turned into a count of visible messages by looking up a single
       * record. Absent on records written before unread tracking existed.
       */
      visibleThroughSequence?: number;
    };

/** Human messages and slash commands count as participation; automated activity does not. */
export function isChatParticipation(message: StoredChatMessage): boolean {
  return message.author.type === "user" &&
    (message.type === "slashCommand" ||
      (message.type === "message" && message.generatedBySlashCommandSequence === undefined));
}

/** Additional per-chat-thread info needed by the AI agent but not by the client. */
export type AiChatAgentContext = {
  /** Chat ID, corresponds to `chatMeta`. */
  chatId: number;

  /**
   * If present, this chat was spawned using a spawner, and this was the spawner config at the
   * time. It is frozen, so a chat spawned before the structured env still holds the legacy
   * form, which is resolved when the chat's bindings are seeded.
   */
  spawnerConfig?: AgentSpawnerConfig | LegacyAgentSpawnerConfig;

  /**
   * If present, this chat was spawned with `spawnCallable()`, and these are the TypeScript
   * declarations of the interface the agent implements, frozen at spawn time like
   * `spawnerConfig`. Kept here rather than in the chat log so the system-prompt builder can read
   * them without a log scan and they don't render in the chat.
   */
  spawnerTypes?: SpawnCallableOptions;

  /**
   * Initial `env` binding set gathered when this chat was started, typically including all gadgets
   * and all gatekeepers which those gadgets bind to, but the contents may be different depending
   * on how the chat thread was started (e.g. agent spawners initialize env in a specific way).
   *
   * This map is fixed after the chat starts, except that a chat not spawned takes in each ambient
   * gatekeeper the workspace gains later (see `alwaysAvailableCapsuleIds`). "changes" messages in
   * the chat log may introduce new bindings, but they aren't added here; instead, the chat log must
   * be replayed to find out the current binding set.
   *
   * This is absent for chats created before named chat bindings existed; such chats are seeded
   * lazily at their next turn start.
   *
   * If any workpieces referenced here are deleted, this will be detected when the env is
   * materialized for a particular execution, and the corresponding bindings will be dropped.
   */
  bindings?: Record<string, WorkpieceId>;

  /**
   * Gatekeeper IDs for ambient capsules instantiated into this chat: those the workspace had when
   * the chat started, then, for a chat not spawned, each one it gained later, in that order.
   * This array predates the creation of per-chat named bindings; back then, ambient gatekeepers
   * were delivered as numbered "capsules", occupying the lowest numbers in the capsules array, and
   * this array specified their order. But with the advent of per-chat named bindings, these are now
   * folded into `bindings`, above. This array continues to exist to support migrations from old
   * chats (`bindings` will be initialized on next use), and as a record of which bindings came
   * from ambient gatekeepers (though arguably some other data structure might make more sense for
   * that).
   */
  alwaysAvailableCapsuleIds?: WorkpieceId[];

  /** Chat-private Git worktree for uploads, plans, and other agent working files. */
  scratch?: {worktreeId: WorkpieceId, bindingName: string};

  /** Legacy originals have been published as blobs and projected into this chat's scratch worktree. */
  attachmentsMigrated?: true;

  /**
   * Attachments (`ChatAttachmentRef.id`) a model provider refused a request for, which replay
   * names by workspace path instead of sending inline again.
   */
  refusedInlineAttachments?: string[];

  /**
   * The part of the agent's system prompt that lists the workspace's gadgets, each with its files
   * and bindings, saved when the chat's first turn built it.
   *
   * Later turns reuse the saved text instead of listing the gadgets again. Otherwise the system
   * prompt would change whenever the agent created a gadget or added a file, and so would the
   * start of every later request: the model provider could no longer reuse its cached copy of the
   * conversation, and would charge to process all of it again. The agent doesn't need the list
   * updated for changes made in this chat: it knows what it changed from its own tool calls, and
   * the user's code edits reach it as observeUserChanges results. Changes made elsewhere (a gadget
   * created, renamed or deleted outside this chat, or a binding merged from another chat) show only
   * after the next compaction or in a new chat; tool calls still see the current state. Output
   * formats and vendors to connect are still listed afresh each turn: nothing the chat does
   * changes them, so they cost a cache miss only when someone outside the chat changes them.
   *
   * Compaction replaces the older history anyway, so each compaction lists the gadgets afresh and
   * saves that list in its CompactionCheckpoint, for the turns after it. The list saved here is
   * for the turns before the first compaction, so each part of the chat's history keeps the list
   * it was sent with.
   */
  workspacePrompt?: string;

  /**
   * The always-available resources (see `alwaysAvailableCapsuleIds`) as the system prompt lists
   * them, with their catalogs, saved by the first turn that finds this unset. Turns use the active
   * CompactionCheckpoint's list instead when it has one.
   *
   * Like `workspacePrompt`, this keeps the system prompt the same when a catalog changes, e.g. when
   * someone adds a skill to the Context Library, or when the chat gains a resource, e.g. when the
   * owner turns on Web Search. Neither happens from inside the chat, so the agent is told instead:
   * before each model request it compares the current resources with the ones it last saw, and
   * records a "catalogChange" message for those that are new or whose catalog differs. A catalog
   * that failed to load is not a change. A resource the chat can no longer reach drops out of the
   * list.
   */
  alwaysAvailableResources?: AlwaysAvailableResource[];
};

/**
 * One entry of the chat's binding map: what a name in the agent's executeCode `env` resolves to.
 * Either a workpiece (a gadget or gatekeeper -- the overseer distinguishes at env-build time) or
 * the value arguments of an agent callback.
 */
export type ChatBindingEntry =
  | { type: "workpiece"; id: WorkpieceId }
  | { type: "value"; messageSequence: number };

/**
 * Stores replay state for one compacted chat prefix. A chat keeps every checkpoint it has
 * published, so reading history or reverting can select the newest checkpoint below any sequence.
 * The summary never changes; a revert reaching below the boundary refolds the code state (`pins`,
 * `epoch`, `proposedChange`) from the log.
 */
export type CompactionCheckpoint = {
  /** Chat this checkpoint belongs to. */
  chatId: number;

  /** First sequence replay starts at. Messages before this are represented by the checkpoint. */
  compactedTo: number;

  /** The summary the model wrote. We send it as one user message before the retained messages. */
  summary: string;

  /**
   * The `compaction` block Anthropic returned when it wrote `summary`, as JSON (see
   * anthropic-compaction.ts). Turns on a model that can read it send it unchanged in place of the
   * summary message; other models get the summary text.
   */
  anthropicCompactionBlock?: string;

  /**
   * The list of the workspace's gadgets that the system prompt shows after this checkpoint, built
   * when the chat compacted (see AiChatAgentContext.workspacePrompt). Absent on checkpoints of
   * spawned agents, whose prompt has no such list, and on checkpoints written before this field
   * existed; turns after those list the gadgets afresh.
   */
  workspacePrompt?: string;

  /**
   * The always-available resources the system prompt lists after this checkpoint (see
   * AiChatAgentContext.alwaysAvailableResources): the list before it, updated by the
   * "catalogChange" messages it summarizes. Absent on checkpoints written before this field
   * existed; turns after those use the chat's own list.
   */
  alwaysAvailableResources?: AlwaysAvailableResource[];

  /**
   * The chat's named bindings. Retained messages and the summary refer to these names as
   * `env.NAME`.
   */
  chatBindings: [string, ChatBindingEntry][];

  /** The next change ID for replayed tool results. Change IDs remain sequential across boundaries. */
  nextChangeId: number;

  /**
   * Historical (pre-git-storage): the workspace-wide code version the chat's retired Yjs replay
   * base was anchored to. Survives only as stored data on checkpoints written before the
   * git-storage conversion (the migration's conversion anchor reads it); new checkpoints never
   * record it, and replay ignores it (pre-conversion reads are elided).
   */
  observedCodeVersion?: number;

  /**
   * The pins active at the boundary: each gadget's last surviving declaration before it (see
   * ChatGadgetPinRecord). Replay establishes their base trees before applying `proposedChange`.
   */
  pins?: ChatGadgetPinRecord[];

  /**
   * Sequence of the message that opened the epoch the boundary lies in, mirroring
   * ChatCodeBase.epoch; absent when the boundary is in the chat's first epoch.
   */
  epoch?: number;

  /**
   * Historical (pre-git-storage): still-proposed and accepted Yjs updates from before the
   * boundary. Survive only as stored data on pre-conversion checkpoints, read by the migration's
   * conversion; new checkpoints record `proposedChange` instead.
   */
  acceptedChanges?: Uint8Array;
  proposedChanges?: Uint8Array;

  /**
   * Still-proposed code changes from before the boundary, composed into one change over `pins`
   * (bounded by content size, not edit history). Individual batches remain addressable through
   * the chat log, so reverting to a point before the boundary is still possible.
   *
   * This is content and nothing else: what replay applies over the pins' trees. It is absent
   * when the composition leaves nothing, which says nothing about whether the prefix proposes
   * anything. A pin can be the whole of a proposal (a merge commit, see ChatGadgetPinRecord), and
   * provisional gadget creations and binding additions are recorded by the registry rows they
   * created (`GadgetRecord.pending`, `BindingRecord.pending`), untouched by compaction. What a
   * chat proposes is read from that state, never from this (see mergeChanges).
   */
  proposedChange?: CodeChange;
};

/**
 * Server-only record describing an in-progress agent turn, enabling resumption after a server
 * restart. Keyed by chatId. `chatMeta.activeAgent` identifies runnable records; a paused turn
 * retains its record (and original authority) until its logged decisions are ready. No separate
 * wait state is stored: the chat log already contains the requests and their outcomes.
 *
 * Note we deliberately do NOT store the resolved `AiModelConfig` here, because it contains a secret
 * API token. Instead we store enough to re-fetch it from the initiator's user DO on resume.
 */
export type ActiveAgentRecord = {
  chatId: number;
  /**
   * Hex durable object ID of the initiator's user DO, used to re-resolve the model config and for
   * billing.
   */
  initiatorUserId: string;
  /** Model ID, used to re-resolve the model config (matches `chatMeta.activeAgent.id`). */
  modelId: string;
  /** Who initiated this turn (a user, or a gadget for spawner/callback turns). */
  initiator: AiChatAuthorInfo;
  /** Whether this turn was initiated by a gadget callback (vs. a chat message). */
  callbackInitiated: boolean;
  /** Resume attempts since the turn last persisted a step, bounded across DO resets. */
  resumeAttempts?: number;
  /**
   * When the turn began, in milliseconds, which nothing done to its chat since moves: a turn
   * that began before the workspace was last rolled back came back with what was restored, and
   * is not resumed (see OverseerImpl.restoredUpTo()). Absent on a record from before turns kept
   * it, and on one made for a turn that paused before they did.
   */
  startedAt?: number;
};

/**
 * A tool-call block as persisted in a StoredAssistantMessage: everything pi produced except the
 * arguments, which the step's AiToolCall record already stores (as `input`) and which replay
 * rehydrates by id (see rehydrateStoredAssistantMessage). Tool arguments are the one genuinely
 * large duplicate (writeFile/executeCode payloads are whole files); everything else is kept.
 */
export type StoredToolCall = Omit<ToolCall, "arguments">;

/**
 * The AssistantMessage for one agent step, persisted exactly as pi produced it (except for
 * StoredToolCall's deliberate subtraction) so later turns can replay the step verbatim. This is
 * what preserves reasoning across turns and restarts: thinking blocks keep their provider
 * signatures (including encrypted/redacted payloads), and the message keeps its true
 * api/provider/model provenance, so pi's transformMessages can reflect same-model reasoning back
 * to the provider and apply its cross-model conversions when the user switches models. The
 * snapshot is subtractive on purpose -- copy everything, delete only what's provably redundant --
 * so fields pi adds in the future are retained by default (dropping them would silently reduce
 * fidelity and break prompt caching). Stored server-side only (see `chatModelData`
 * below); clients never receive these.
 */
export type StoredAssistantMessage = Omit<AssistantMessage, "content"> & {
  content: (TextContent | ThinkingContent | StoredToolCall)[];
};

// One agent step's model-facing snapshot (see StoredAssistantMessage), keyed by the
// chatId.sequence of the step's "message" record.
type ChatModelDataRecord = {
  chatId: number;
  sequence: number;
  message: StoredAssistantMessage;
};

// A call made on a callable agent (the `self` object or a spawnCallable() stub) that has not yet
// been appended to its chat log. See the `pendingAgentCalls` collection.
type PendingAgentCallRecord = {
  chatId: number;
  callId: number;             // from the nextAgentCallId singleton; the key is chatId.callId
  methodName: string;
  args: unknown[];            // must be storable: any RPC stubs among them are persistent stubs
  argsSummary: string;        // depth-limited summary string (see summarizeArgs)
  initiatorUserId: string;    // hex durable object ID of user DO
  initiatorModelId: string | null;  // null when the spawner has no model (see spawnAgent)
  // When the call was made, in milliseconds: one made before the workspace was last rolled back
  // came back with what was restored, and starts no turn by itself (see
  // OverseerImpl.restoredUpTo()). Absent on a call made before calls kept it.
  at?: number;
};

type ChatAttachmentContentRecord = {
  fileId: string;
  data: Uint8Array;
  state: {
    type: "staged";
    uploadedAt: number;
    mimeType: string;
    name?: string;
  };
} | {
  fileId: string;
  /** Retained for inline image previews and legacy attachments committed before Git ingress. */
  data?: Uint8Array;
  state: {
    type: "committed";
    chatId: number;
    /** Original upload blob; new uploads keep no separate attachment byte copy. */
    oid?: string;
    /** Path in the chat's scratch worktree, independent of the uploaded file's format. */
    workspacePath?: string;
    /** Legacy immutable Git source commit for replay and download. */
    workspaceCommitId?: string;
  };
};

// =======================================================================================
// Chat code changes

/**
 * One accepted row of a chat's code-change stream: the uncommitted-changes representation (see
 * ChatCodeBase in the API). Every producer's change -- a user submitCodeChange(), an agent tool
 * edit -- becomes one row, numbered by a per-generation revision counter and broadcast to
 * subscribers as `changeApplied`. Rows are periodically
 * *materialized* into a durable "changes" message (see materializeChatChanges): the message's
 * `change` re-records their composition and its `watermark` names the rows it absorbed.
 */
export type ChatChangeRecord = {
  chatId: number;

  /**
   * The generation of the chat's change stream this row belongs to (see ChatCodeBase.generation).
   */
  generation: number;

  /** 1-based revision within `generation`; rows are contiguous by construction. */
  revision: number;

  timestamp: Date;
  author: AiChatAuthorInfo;
  change: CodeChange;

  /** The submission echo for user rows (see AiChatSubscriber.changeApplied); absent otherwise. */
  submission?: {clientId: string, seq: number};

  /**
   * Set when the row is no longer live: a "changes" message has materialized it (its change is part
   * of the message), or its generation was closed by a merge's epoch reset. Retired rows are
   * excluded from content folds and from subscribe-replay; they are retained briefly as a pure
   * transform window -- the grace buffer late submissions (including the straggler bridge)
   * transform across -- and expire lazily by age (see CHAT_CHANGE_RETIRED_TTL_MS).
   */
  retired?: true;
};

/**
 * Per (user, client editing session) submission-dedupe record (see Overseer.submitCodeChange): the
 * last accepted seq, where it landed, and a digest of the submission, updated in place at each
 * accept. Lives outside the rows so recognition survives materialization, epoch resets, and
 * destructive bumps; never pruned (an expired record would let a sufficiently delayed retry of
 * a session's first change re-apply as a fresh `seq: 1`), deleted only with the chat.
 */
type ChatChangeClientRecord = {
  chatId: number;

  /** The submitting user's User DO id: records are scoped to the authenticated user. */
  userId: string;

  /** The client-minted session token (validated against CHAT_CHANGE_CLIENT_ID_PATTERN). */
  clientId: string;

  /** The last accepted submission's seq. */
  seq: number;

  /** Where the last accepted submission landed. */
  generation: number;
  revision: number;

  /**
   * SHA-256 (64-hex) of the accepted submission's serialized content. A same-seq retry must
   * match it byte-for-byte: acknowledging different content as "already applied" would silently
   * strand a change the server never ran.
   */
  digest: string;
};

/**
 * Primary key of the dedupe record for one user's client session in a chat (see
 * ChatChangeClientRecord). It starts with chatKeyPrefix(chatId) like the other chat-scoped
 * keys, so a chat's records list under that prefix.
 */
export function chatChangeClientKey(chatId: number, userId: string, clientId: string): string {
  return `${chatKeyPrefix(chatId)}${userId}:${clientId}`;
}

/**
 * The straggler bridge's record of a chat's most recent content-preserving generation close (a
 * merge's epoch reset; see Overseer.submitCodeChange and ChatCodeBase.prior). Destructive bumps
 * delete it -- their closed stream is not bridgeable.
 */
export type ChatChangeBoundaryRecord = {
  chatId: number;

  /** The closed generation (equals ChatCodeBase.prior.generation while the bridge is open). */
  generation: number;

  /** The closed generation's terminal revision. */
  finalRevision: number;

  /**
   * Per-gadget boundary: the commit whose tree equals the gadget's chat content at the reset --
   * the merge's commit for a committed gadget, or head-at-reset for a pin that evaporated with
   * no net change while `mergedCommit` equaled head -- or null when the reset visibly changed
   * the gadget's content (bridge-ineligible; mirrored in ChatCodeBase.prior.discontinuousGadgets).
   * Bridged changes' pins derive from these commits, never from the client's declarations.
   */
  boundaries: {gadgetId: WorkpieceId, commitId: string | null}[];
};

// READ-ONLY LEGACY: one pre-git-storage live draft edit (a Yjs V2 update). Nothing writes or
// reads these anymore -- uncommitted changes are `chatChanges` rows -- but pre-conversion chats
// may still hold stored drafts, which the git-storage migration folds into each chat's conversion
// change and then deletes.
type ChatDraftUpdateRecord = {
  chatId: number;
  timestamp: Date;
  author: AiChatAuthorInfo;
  update: Uint8Array;
};

/**
 * One incremental update in the workspace-wide Yjs code log (the `code` and `snapshots`
 * collections). Formerly the public `CodeUpdate` wire type; the git-storage transition removed it
 * from the API along with `subscribeToCode()` (mainline code becomes commits; see git-cache.ts),
 * leaving it as the internal record type of the retired log, whose one remaining reader is the
 * git-storage migration's replay (overseer-git-migration.ts).
 */
type CodeUpdate = {
  /** Version number of the code AFTER this update has been applied. */
  version: number;

  /** Original timestamp of this update. */
  timestamp: Date;

  /** Yjs-encoded (V2) update blob. */
  update: Uint8Array;
};

// =======================================================================================
// Sharing and observers

/** Each gadget stores its collaborator list. */
export type CollaboratorRecord = {
  /** Denormalized profile snapshot for display without hitting the user's DO. */
  profile: AiChatAuthorInfo;

  /** How this collaborator got access. Multiple edges are possible. */
  addedBy: PermissionEdge[];
};

/**
 * A share link. This is what the management UI shows and operates on, and it owns all of a link's
 * metadata. A link may have one or more keys (see ShareKeyAliasRecord): creating a link mints its
 * first key, and copying it later mints another for the same link.
 */
export type ShareLinkRecord = {
  id: string;        // HMAC-SHA-256 hex of the raw key; also the link id

  /** Never set on a link; present only on aliases, which discriminates the union. */
  alias?: never;

  note?: string;
  created: Date;
  createdBy: string; // profile.id of the creator

  /**
   * The role granted to anyone who redeems the link. Absent on links created before roles were
   * introduced; treated as "build".
   */
  role?: CollaboratorRole;

  /**
   * The one gadget a "use" link grants (see PermissionEdge.gadgetId), unless it grants several
   * (see `gadgetIds`). A "use" link names one or the other.
   */
  gadgetId?: WorkpieceId;

  /**
   * The gadgets a "use" link to several gadgets grants: what a link to every gadget, made before
   * gadgets were shared individually, was frozen to by the schema version 7 migration (see
   * migrateToFrozenGadgetGrants() in overseer-migrations.ts). No such link is created anymore.
   */
  gadgetIds?: WorkpieceId[];

  /** Set on a "use" link that grants only a view of its gadget (see CollaboratorGrant). */
  mode?: "view";

  /**
   * Set on its creator's default link for its target, a gadget or the workspace (see
   * Overseer.createShareLink). Each creator has at most one non-revoked default link per target;
   * links created before default links existed have none.
   */
  default?: true;

  /**
   * Soft-revocation flag. Revoking a link sets this rather than deleting the record, so that the
   * permission graph keeps its `shareKey` edges intact (no dangling references) and access could
   * be restored in the future. A revoked link contributes nothing to the permission graph and its
   * keys can no longer be redeemed.
   */
  revoked?: boolean;
};

/**
 * Another key for an existing link, minted when the user copies it. Carries no metadata of its
 * own: redeeming it resolves to the link record, so all of a link's keys behave identically.
 */
export type ShareKeyAliasRecord = {
  id: string;        // HMAC-SHA-256 hex of the raw key
  alias: string;     // id of the link this key is a copy of
};

/**
 * A row of the share keys table: either a link or a copy of one. Because a link is itself a key
 * record, keys written before copies existed are already valid links -- no migration needed.
 */
export type ShareKeyRecord = ShareLinkRecord | ShareKeyAliasRecord;

/**
 * Storage record of a non-owner collaborator's observer identity and the gatekeeper accounts they
 * chose for it. Their first admission -- to the workspace, for a "build" collaborator, or to one
 * gadget -- reserves it with no choices before registering its observerId with any gatekeeper, so
 * concurrent admissions share the id and forward exclusion can always resolve it; each admission
 * then publishes the choices it verified. The record outlives a failed admission and is deleted
 * only when the collaborator loses access. This is distinct from the sharing table (which records
 * the owner's *intent* that a user have access): opening requires BOTH reachable access in the
 * sharing graph AND passing verification for what is opened, which this record only remembers
 * choices for. See observers-implementation-plan.md §3.
 */
export type ObserverRecord = {
  /** The sharing-table key for this user (their profile.id). Primary key of the collection. */
  profileId: string;

  /**
   * Random, opaque, stable-for-this-record handle passed to gatekeepers as `addObserver`'s `id`.
   * We deliberately do NOT use profileId here, to avoid tempting gatekeeper authors to parse
   * identity out of it -- identity is conveyed only via the verifier. The id need not survive
   * removal/re-add: a user who loses and regains access gets a fresh record and a fresh id.
   */
  observerId: string;

  /**
   * The account the user chose to satisfy each in-scope gatekeeper binding, published once an
   * admission verified it and remembered so they are not asked again; empty on a reservation.
   * Keyed by gatekeeper id (GatekeeperRecord.id). An entry records that choice and what was
   * checked against it -- it asserts nothing about whether the gatekeeper still admits them,
   * which every open re-checks. Stored as a bare account id before version 8.
   */
  accountChoices: { [gatekeeperId: number]: ObserverAccountChoice };
};

/** One gatekeeper's entry in ObserverRecord.accountChoices. */
export type ObserverAccountChoice = {
  /**
   * A ConnectedAccountRecord in THIS user's own User DO: their provider account, which the
   * provider checks them with. Null for the admin connection, which has no provider and so no
   * account: the Workshop checks the user itself (observerVerifierSource() is "kernel").
   */
  accountId: number | null;
  /**
   * The highest action id whose observer requirements were checked against `accountId`, so
   * background reads (chat heads and unread previews; see OverseerImpl.mayReadChatState)
   * check only what was recorded since. Missing means no workspace admission has verified the
   * choice (one stored before version 8, or published by a narrower admission): background reads
   * are withheld until one does. A workspace admission stamps it with the latest action; the
   * background check advances it page by page; another admission keeps it only while `accountId`
   * is unchanged.
   */
  verifiedThroughActionId?: number;
  /**
   * Names the workspace admission that last stamped verifiedThroughActionId, having verified
   * `accountId` against every requirement; the background check's progress keeps it. A refused
   * admission marks the choice denied only while this is as the admission read it, so a newer
   * admission's verification stands but incremental progress does not. Missing on choices no
   * workspace admission has published since it was introduced.
   */
  admissionId?: string;
  /**
   * Set when a check refused `accountId` for a requirement recorded after
   * verifiedThroughActionId: nothing that relies on this choice is admitted, and nothing asks
   * again, until an admission replaces the choice or re-verifies it and clears this.
   */
  denied?: true;
};

/**
 * What an observer requirement is attached to: the workspace (requirements with no
 * narrower trusted attribution, which every chat and gadget includes), one chat, or one gadget.
 */
export type ObserverContext =
  | {type: "workspace"}
  | {type: "chat", chatId: number}
  | {type: "gadget", gadgetId: WorkpieceId};

/**
 * The context an observation by `caller` is attributed to: its trusted binding authorizer's chat
 * or gadget, the gadget a firing hook wakes, or the workspace for a hook naming no gadget and a
 * user acting outside any chat. Undefined for gadget callers persisted without a gadgetId.
 *
 * The actions `byObserverRequirement` index stores this mapping's result when each record is
 * written, so changing an existing attributed mapping requires reindexing its observations keeping
 * `subresources`.
 */
export function observerContextOf(caller: GatekeeperCaller): ObserverContext | undefined {
  switch (caller.from) {
    case "agent": return {type: "chat", chatId: caller.chatId};
    case "user":
      return caller.chatId !== undefined ? {type: "chat", chatId: caller.chatId} : {type: "workspace"};
    case "gadget":
      return caller.gadgetId !== undefined ? {type: "gadget", gadgetId: caller.gadgetId} : undefined;
    case "hook":
      return caller.gadgetId !== undefined
          ? {type: "gadget", gadgetId: caller.gadgetId} : {type: "workspace"};
  }
}

/**
 * The branch `caller`'s actions join (see BranchView): its chat's, or null for a caller outside
 * any chat, whose actions are staged. Chat IDs are never reused, so a branch ID names one chat's
 * branch for good.
 */
export function branchOf(caller: GatekeeperCaller): BranchId | null {
  return caller.from !== "hook" && caller.chatId !== undefined ? `chat:${caller.chatId}` : null;
}

/**
 * The branch pending action `record` is on: its caller's (branchOf), or null, staging, once an
 * accept on an unsaved resource has moved it there (see ActionRecord.accepted).
 *
 * The actions `pendingByBranch` index stores this mapping's result when each record is written,
 * so changing it requires reindexing the pending records.
 */
export function actionBranch(record: ActionRecord): BranchId | null {
  return record.type === "action" && record.accepted && !record.moving
      ? null : branchOf(record.caller);
}

/** The `pendingByBranch` key of the pending records on no branch: staging. */
export const STAGING_KEY = "staging";

// Leads the part of an observer requirement key naming its context's type.
const OBSERVER_CONTEXT_TAGS = {workspace: "w", chat: "c", gadget: "g"} as const;

/**
 * `listKeys()` prefix selecting the actions `byObserverRequirement` keys through `gatekeeperId` on
 * `context`, or on every context of that type when given only a type.
 */
export function observerRequirementPrefix(
    gatekeeperId: WorkpieceId, context: ObserverContext | ObserverContext["type"]): string {
  if (typeof context === "string") {
    return `${keyString(gatekeeperId)}:${OBSERVER_CONTEXT_TAGS[context]}`;
  }
  let id = context.type === "chat" ? keyString(context.chatId)
      : context.type === "gadget" ? keyString(context.gadgetId) : "";
  return `${observerRequirementPrefix(gatekeeperId, context.type)}${id}:`;
}

/**
 * Key of the actions `byObserverRequirement` index: one per subresource of an observer
 * requirement, led by its connection and context (see observerRequirementPrefix()) and ending
 * with the subresource itself (see observerRequirementSubresource()). The connection and context
 * parts are colon-free and colon-terminated, so they never run into the subresource.
 */
export function observerRequirementKey(
    gatekeeperId: WorkpieceId, context: ObserverContext, subresource: string): string {
  return `${observerRequirementPrefix(gatekeeperId, context)}${subresource}`;
}

/** The subresource an observerRequirementKey() names: everything after its second colon. */
export function observerRequirementSubresource(key: string): string {
  return key.slice(key.indexOf(":", key.indexOf(":") + 1) + 1);
}

// =======================================================================================
// Blueprints

/** One published version of a blueprint's code (see blueprint-release.ts). */
export type BlueprintRelease = {
  /** The blueprint's version counter at this release (`BlueprintMetadata.version`). */
  version: number;

  /** The release commit, in the workspace's git object store. */
  releaseCommit: string;

  /** The commit of the source gadget whose tree the release took. */
  sourceCommit: string;
};

/** Blueprint record stored in the Overseer DO's `blueprints` collection. */
export type BlueprintGadgetRecord = {
  id: string;
  metadata: BlueprintMetadata;

  /** Which gadget this blueprint exports. If omitted, use `defaultGadgetId`. */
  gadgetId?: WorkpieceId;

  /**
   * The commit (in the workspace's git object store) whose tree was exported into this
   * blueprint: the source of its latest release. Every record written since git-backed code
   * storage carries it (a blueprint of a gadget with no committed code cannot be created);
   * absent only on records written before, which carry `codeVersion` instead until the
   * migration converts them.
   */
  commitId?: string;

  /**
   * The blueprint's releases, oldest first: one per published version of its code, and each
   * the first parent of the next. The last is what `metadata.commitId` names.
   *
   * Absent on a record last published before releases were commits. The release it published
   * is then the snapshot release of `commitId`'s files (see `buildSnapshotRelease()`), which
   * its first entry here will have as parent.
   */
  releases?: BlueprintRelease[];

  /**
   * Legacy (pre-git-storage): version of the workspace code (from the read-only `code`
   * collection) that was exported into this blueprint. Superseded by `commitId`; retained so
   * old records stay interpretable until the migration rewrites them.
   */
  codeVersion?: number;

  /**
   * What the public lookup (Workers KV) serves: the `commitId` and `metadata.bindings` the record
   * had when its last propagation wrote KV, recorded right after that write. Unpublished-change
   * flags compare the gadget against these, so they stay true to what is public while a later
   * propagation has failed and left the record `dirty`. Absent on a record not propagated since
   * this was recorded, until its next code or bindings update sets it from `commitId` and
   * `metadata.bindings` first; until then those stand in.
   */
  published?: {
    commitId?: string;
    bindings: BlueprintMetadata["bindings"];
  };

  /**
   * Set true before propagating to User DO / KV; cleared on success.
   * If persistently true, the UI should show a retry indicator.
   */
  dirty?: boolean;
};

// =======================================================================================
// Schema

/**
 * The Overseer's storage schema. Tests of the modules that operate on a slice of it (the git
 * store and cache, the git migration, the action log) also call this over mock storage, so they
 * exercise the real schema rather than a copy.
 */
export function makeOverseerStorage(storage: DurableObjectStorage) {
  return createTypedStorage(storage, {
    singletons: {
      // Initialized on first startup.
      ownerId: <string | undefined>undefined,
      // Set when the workspace starts being deleted. From then on it can't be opened. Its storage is
      // wiped only after every user who had it listed has confirmed removing it, along with their
      // unread state and queued notifications for it (see pendingUserUpdates).
      deleting: false,

      // Version of this DO's storage schema, gating lazy migrations. Used to trigger migrations
      // at construction time.
      //   0 = Workspace from before multi-gadget mode was introduced (unless `ownerId` is absent,
      //       in which case this is a brand-new DO). The workspace contains at most one gadget,
      //       which becomes `defaultGadgetId`. (If the workspace has no code or named bindings,
      //       treat as having zero gadgets.)
      //   1 = multi-gadget: the `gadgets` registry is the source of truth; binding names and
      //       blueprint annotations live on binding edges; boundHooks/blueprints records carry a
      //       gadgetId. Additionally (added before the 0 -> 1 migration was ever deployed, so no
      //       new version was minted): gadget records carry a `bindingName` (from which chat
      //       binding-map seeds are derived), and agent-spawner configs hold the new
      //       `env: Record<name, WorkpieceId>` form (old `env?: string[]` allowlists rewritten,
      //       in both the creationSpec and the class stub's baked-in props).
      //   2 = git-backed code: mainline code lives in `gitObjects` as commits synthesized from
      //       the legacy `code` log (see overseer-git-migration.ts); gadget records carry a
      //       `commitId`, blueprint records reference commits, historical merge messages carry
      //       `commits`, and every live chat was converted to the commit-pinned change stream (a
      //       `conversionBoundary` changes message plus a `codeBase`). The `code`/`snapshots`
      //       collections are dead stored data from this version on.
      //   3 = the actions collection's indexes (pendingByGatekeeper, byHistoryFilter,
      //       byLastChanged) exist and are backfilled.
      //   4 = unified workpiece records: every row of the `gadgets` collection carries the
      //       WorkpieceRecord `type` discriminant (pre-existing rows stamped "gadget"); worktree
      //       rows may exist from here on.
      //   5 = gadgets made before gadgets recorded where they came from say so as `upstream`,
      //       where the chat log still told: those an agent created from a blueprint name it,
      //       and those created from scratch name none. Every gadget created from here on has
      //       an `upstream` once it is permanent.
      //   6 = agent spawners' bindings are GatekeeperRecord.bindings edges; their creationSpec
      //       config no longer carries `env`.
      //   7 = no grant is of every gadget: each "use" edge names one gadget, and each "use" link
      //       names one (`gadgetId`) or several (`gadgetIds`), frozen to the gadgets the workspace
      //       held when it was migrated (see migrateToFrozenGadgetGrants() in overseer-migrations.ts).
      //   8 = the chatMeta collection's byListing index exists and is backfilled, and each
      //       ObserverRecord.accountChoices entry is an ObserverAccountChoice (see
      //       migrateToChatIndexes() in overseer-migrations.ts).
      //   9 = the actions collection's pendingByBranch index exists and is backfilled.
      //  10 = no pending action is on a connection the workspace no longer has.
      //  11 = staged actions pending from before staging applied at once are marked
      //       ActionRecord.heldForReview.
      //  12 = every connection has a creationSpec (see migrateToCreationSpecs() in
      //       overseer-migrations.ts).
      //  13 = the workspace has a `urlId`, and every gadget a GadgetRecord.urlId (see
      //       migrateToUrlIds() in overseer-migrations.ts).
      version: 0,

      // The workspace title. (Each chat, gatekeeper, and gadget has its own title, elsewhere.)
      title: "Untitled Workspace",

      // How to draw the workspace's icon (WorkspaceMetadata.look), as someone set it. Absent until
      // someone does.
      look: <WorkspaceLook | undefined>undefined,

      // The workspace's id in its address: WorkspaceMetadata.urlId, made by newUrlId()
      // (url-ids-kv.ts) when the workspace is, or by the version-13 migration. Empty before then.
      urlId: "",

      // The url ids URL_IDS has no entry for yet: `urlId` and gadgets' (GadgetRecord.urlId), each
      // put here in the write that makes it and taken out once its entry is written (see
      // OverseerImpl.publishUrlIds()), so that none is lost to a restart in between.
      unpublishedUrlIds: [] as string[],

      // The url ids of gadgets deleted, each with when, in milliseconds: its URL_IDS entry is
      // taken out then, and a rollback to before it brings the gadget back, so the rollback
      // writes the entry again (see OverseerImpl.scheduleRollback()). Kept for as long as the
      // platform keeps what a rollback restores from.
      retiredUrlIds: [] as {urlId: string; at: number}[],

      // When the first instance of this workspace after its last rollback started, with when
      // that rollback was recorded, both in milliseconds (see OverseerImpl.restoredSince()). A
      // restore puts back an older one or none, by which the next instance knows to write its
      // own.
      restoredSince: <{rolledBackAt: number; since: number} | null>null,

      // If present, this gadget was migrated from version zero, when a workspace had only one
      // gadget. Many stored records that normally contain a `gadgetId` might be missing it; they
      // should be treated as referring to this gadget ID.
      //
      // Additionally, the specified gadget ID is named specially in certain contexts:
      // - In the Yjs doc, the root name is the empty string, rather than the decimal
      //   stringification of the ID.
      // - The facet name is just "gadget", rather than "gadget<N>".
      //
      // `defaultGadgetId` is not present for new gadgets created in multi-gadget mode. It is also
      // not present for upgraded workspaces that did not have any relevant gadget content at the
      // time of upgrade.
      //
      // Aside from when it is set while auto-creating a workspace's first (only) gadget -- during
      // migration from version 0, or when instantiating a blueprint into a fresh workspace (see
      // ensureDefaultGadget) -- `defaultGadgetId` must NEVER be changed. Even if the gadget is
      // deleted, `defaultGadgetId` remains so that old records can be correctly interpreted (as
      // referring to a deleted gadget). Since it can't change after workspace initialization,
      // `defaultGadgetId` can be cached in memory after it is first read.
      defaultGadgetId: <WorkpieceId | undefined>undefined,

      codeVersion: 0,
      totalCost: 0,

      // Next workpiece ID. This is called `nextGatekeeperId` for historical reasons (it predates
      // the ability to have multiple gadgets per workspace), but it is actually used to allocate
      // workpiece IDs of any type.
      nextGatekeeperId: 0,

      nextActionId: 0,
      nextChatId: 0,
      nextHookId: 0,
      nextAgentCallId: 0,

      // OBSOLETE: deadWorktreeIds existed to facilitate hiding worktrees from clients, but we
      // no longer do that. Noted here since old workspaces may still have a singleton by this
      // name in storage.
      // deadWorktreeIds: <WorkpieceId[]>[],

      // True if any past observation was authorized that had the `containsRestrictedData` flag
      // set in its `ObservationDescription`. While set, web fetches reach only the hosts in
      // `AdminConfig.restrictedWebFetchHosts` or a URL a user approves (where
      // `AdminConfig.restrictedWebFetchApprovals` allows it), and every action pends for manual
      // approval (a chat in Auto reads as Review; see OverseerImpl.chatMode); the approver checks
      // the action text for restricted data. The key on disk predates the flag's rename.
      containsRestrictedData: singleton(false, {storageKey: "prohibitAllSharing"}),

      // True if any past observation was authorized that had the `ownerInvitesOnly` flag set in
      // its `ObservationDescription`. Share links stop working and only the owner can add
      // collaborators (enforced by SharingManager).
      ownerInvitesOnly: singleton(false),

      // The one grant this workspace's owner gave deployment admins to read its content: the
      // live one, or the last one until it is pruned or the next replaces it; null when none
      // was given. The owner's account-wide grant is kept in their account, never here.
      ownerAdminGrant: <AdminAccessGrant | null>null,

      // A random string, created on the workspace's first agent turn, that leads the
      // project-specific part of the agent's system prompt, so nobody without that prompt can
      // probe a shared prompt cache for it (see runAgentPass).
      promptCacheSalt: <string | undefined>undefined,

      // When the workspace was initialised; unset for one initialised before this was recorded,
      // until the directory feed backfills it from the owner's record (OverseerImpl.syncDirectory).
      createdAt: <Date | undefined>undefined,

      // The revision of the title the deployment directory is sent, bumped with every title
      // write and at initialisation. Time-based (at least the epoch ms of the bump), so a
      // workspace reinitialised under the same id outranks what its earlier life reported.
      titleRev: 0,

      // The highest titleRev the directory has acknowledged; -1 until it acknowledges one, and
      // again once the workspace leaves the directory (OverseerImpl.removeFromDirectory).
      directoryRev: -1,

      // The parts of the workspace listing marked as possibly changed since the last delivery pass
      // (OverseerImpl.markListingDirty()), written in the transaction of the change that marked
      // them. The pass turns them into what each recipient owes (see pendingUserUpdates).
      listingDirty: <ListingPart[]>[],

      // The hooks added, changed or removed since the last delivery pass (see
      // OverseerImpl.#queueDirtyListingParts()), marked like listingDirty: the pass turns them into
      // what each recipient owes (PendingUserUpdate.hookIds).
      listingDirtyHooks: <number[]>[],

      // The last-active time last marked in the owner's listing (see
      // OverseerImpl.bumpLastActive()), which the listing's `activity` sends. Absent until the
      // workspace is next active.
      lastActiveListed: <Date | undefined>undefined,

      // The listing revision: bumped once by every delivery pass (OverseerImpl.deliverUserUpdates()),
      // in the synchronous step that reads what the pass sends, and stamped on every listing it
      // sends. Time-based, like titleRev. A User DO takes no part from a revision no newer than one
      // it has taken, so a push that arrives late (one timed out but still in flight) cannot undo a
      // newer one, and from none read before a collaborator's admission.
      listingRev: 0,

      // Whether the owner has been queued every part of the listing (see OverseerImpl.open()):
      // once, since pendingUserUpdates delivers it, for workspaces from before the listing was
      // sent. New, so no version bump: every workspace starts unseeded.
      ownerListingSeeded: false,
    },

    collections: {
      // What still needs to be sent to a user's User DO: a new role (e.g. downgraded to use-only),
      // removal (`role: null`), which also clears their unread state and queued notifications for
      // this workspace, and the parts of the workspace listing and the hooks they are owed (see
      // markListingDirty() and resyncListingTo() in OverseerImpl). When the
      // workspace is deleted, every user gets a removal, which drops whatever else they were owed.
      // Retried from the alarm until each User DO confirms. Before each attempt, the user's current
      // access is checked again (via `profileId`), so an outdated role is updated or dropped, and
      // each owed part is read as it stands, scoped by that access. The owner's entries and deletion
      // entries have no `profileId`. `parts`, `hookIds` and `seq` are optional fields
      // added without a version bump: a row from before has none of them.
      pendingUserUpdates: collection<PendingUserUpdate>()({primaryKey: "userId"}),
      // Chats whose changes (new visible messages, new notifications, renames, deletion) haven't yet
      // reached enrolled owners/build collaborators, or a one-off approval recipient.
      // Written in the same transaction as the change itself, so the update isn't
      // lost if the DO restarts; the alarm retries it. There's at most one row per chat: later
      // changes merge into it. The row is deleted once every recipient has accepted the update (or
      // been skipped for lacking access). See docs/user-unread-state.md.
      dirtyChats: collection<ChatFanoutStart & {
        chatId: number;
        /**
         * Everyone has received the latest changes except `failedRecipients`, so only they need
         * another attempt.
         */
        retryOnly?: true;
        /**
         * Recipients whose last attempt failed, each with the earliest change they still haven't
         * received, or newly enrolled users awaiting their initial snapshot. A fully successful
         * delivery deletes the row.
         */
        failedRecipients?: (ChatFanoutStart & {userId: string})[];
        /**
         * Set while it is not yet known whether a restore brought this row back (see
         * OverseerImpl.restoreSettled()): from which sequence the chat's records were appended
         * since, which is all a restored row may still send. Each instance that starts with
         * the row waiting adds the chat's next sequence, with when it started, unless the last
         * one says the same; the instance that makes the row says 0. Which entry counts is
         * known with the restore: the first from an instance that started after the rollback
         * was recorded, since an earlier one came back with the row. Taken off once that is
         * known, and kept here so that it survives a restart before then.
         */
        appendedFrom?: {at: number; sequence: number}[];
      }>()({primaryKey: "chatId"}),
      // Notifications ("task completed" or "permission requested") to send to a user. They're
      // delivered to the user's User DO along with the chat's next unread update (see dirtyChats).
      // Each refers to the timeline position where its event happened, rather than copying any
      // message content. `userId` is the recipient's User DO ID. `id` is a stable notification ID,
      // reused if recovery records the same outcome again, so the user isn't notified twice.
      chatNotifications: collection<{
        id: string;
        chatId: number; sequence: number; userId: string;
        kind: "taskCompleted" | "permissionRequested";
      }>()({primaryKey: record => `${chatKey(record.chatId, record.sequence)}:${record.userId}:${record.kind}`}),
      // READ-ONLY LEGACY: the pre-git-storage incremental code log, tightly-packed from version 1
      // (there's no entry for version 0, the starting empty state). Nothing writes it anymore --
      // mainline code lives in `gitObjects` as commits -- and it is read only by the git-storage
      // migration (overseer-git-migration.ts), which collapses each pre-git chat's uncommitted
      // state into a conversion change; deletion is a later cleanup change. Workspaces initialized
      // after git storage never write it at all.
      code: collection<CodeUpdate>()({
        primaryKey: "version"
      }),

      // READ-ONLY LEGACY: "snapshots" of the code log, each an encoded update "from zero",
      // formerly a replay optimization. Nothing reads or writes them anymore (the migration's
      // single replay scans `code` itself); retained as dead stored data alongside `code` for
      // one release as rollback insurance, then deleted together.
      snapshots: collection<CodeUpdate>()({
        primaryKey: "version"
      }),

      // The workspace's git object store: real git loose objects (blobs, trees, commits) keyed
      // by 40-hex SHA-1 oid, except that a blob over 1 MiB is stored as an index of chunks, each
      // chunk itself an ordinary blob row (see GitObjectRecord). Mainline gadget code lives here as commits, with each
      // GadgetRecord.commitId pointing at its head (superseding the `code`/`snapshots` Yjs log).
      // There is deliberately no ref layer: gadget/blueprint records and chats' pinned commits
      // are the refs, and all gadgets' histories share this one content-addressed store. See
      // git-cache.ts.
      gitObjects: collection<GitObjectRecord>()({
        primaryKey: "oid",
      }),

      // Per-oid provenance and push-authorization metadata over `gitObjects`: which gatekeepers'
      // remotes provably hold each object, which claim to (pull routing), and which queued
      // actions plan to push it (indexed by action id, so apply/reject can convert or clean an
      // action's marks without re-walking the object graph). Kept separate from `gitObjects`
      // because reading an object row means reading its whole content, and because metadata
      // routinely exists for objects the store does not hold. See git-cache.ts.
      gitObjectMetadata: collection<GitObjectMetadataRecord>()({
        primaryKey: "oid",
        nonUniqueIndexes: {
          // The pending-push marks index: one entry per `pendingPush` element, keyed by action
          // id, so an action's lifecycle transitions (apply-converts, reject-cleans) iterate
          // exactly its marked oids without re-walking the object graph. Being derived from the
          // record at write time, it can never disagree with the `pendingPush` arrays.
          byPendingPushAction(record: GitObjectMetadataRecord) {
            return record.pendingPush.map(entry => entry.actionId);
          },
        },
      }),

      // Registry of gadget and worktree workpieces (named before worktrees existed; see
      // WorkpieceRecord).
      //
      // Note that this collection -- not the set of Y.Doc roots -- is the enumeration source of
      // truth for which gadgets exist: content can linger in (or even be resurrected into) the
      // files root of a deleted gadget, since Yjs roots can't be deleted and whole-doc sync can't
      // stop an old client or later-merged branch from writing there. Such content is inert --
      // never listed, loaded, executed, or rendered -- because it has no registry entry.
      gadgets: collection<WorkpieceRecord>()({
        primaryKey: "id",

        uniqueIndexes: {
          // Enforces workspace-wide uniqueness of gadget binding names (see
          // GadgetRecord.bindingName): a put() that would reuse another gadget's name throws.
          // Because pending gadgets' records are real, this makes a provisional gadget reserve its
          // name from the moment of creation, exactly like pending binding edges reserve theirs.
          // Worktree rows opt out (null, the pattern the gatekeepers index uses): they carry no
          // bindingName, so two chats can each have a worktree named REPO without conflict.
          byBindingName(record: WorkpieceRecord) {
            return record.bindingName ?? null;
          },
          // Finds the gadget a link names (see GadgetRecord.urlId). Worktrees have no link, and
          // gadgets stored before version 13 none until its migration gives them one.
          byUrlId(record: WorkpieceRecord) {
            return record.type === "gadget" ? record.urlId ?? null : null;
          }
        }
      }),

      // Facets holding static gadget snapshots (see Overseer.getGadgetSnapshot), recorded before
      // each is cloned. A snapshot lives no longer than the instance that made it, whose sessions
      // are its only users, so the next instance deletes every one still recorded.
      gadgetSnapshots: collection<{facetName: string; gadgetId: WorkpieceId}>()({
        primaryKey: "facetName",
      }),

      gatekeepers: collection<GatekeeperRecord>()({
        primaryKey: "id",

        // OBSOLETE: The `bindingName` property of `GatekeeperRecord` is now obsolete, but the
        // index still exists for now. This may be cleaned up in a later migration (but doing so
        // may require support from the typed-storage package).
        uniqueIndexes: {
          byBindingName(gatekeeper: GatekeeperRecord) {
            return gatekeeper.bindingName ?? null;
          }
        }
      }),

      actions: collection<ActionRecord>()({
        primaryKey: "id",

        // The first three indexes are backfilled by the version-3 migration and pendingByBranch
        // by the version-8 one; byObserverRequirement needs none: no gatekeeper reported
        // subresources before the Workshop enforced them, so no earlier observation is a
        // requirement.
        uniqueIndexes: {
          // Resume-replay index (see subscribeToActions): keyed by last state-change time so a
          // reconnect replays only the records changed during the gap.
          byLastChanged: actionLastChangedKey,
        },

        nonUniqueIndexes: {
          // Sparse index over just the pending records, keyed by gatekeeper, so the auto-approval
          // drain is O(pending on that gatekeeper) rather than a full-log scan.
          pendingByGatekeeper(record: ActionRecord) {
            return record.state === "pending" ? record.gatekeeperId : null;
          },

          // Keyed by the wire ActionHistoryFilter values, in lockstep with
          // matchesActionHistoryFilter (api.ts), so every listActions() filter is one ranged
          // read. The "all" filter has no key: it reads the collection itself.
          byHistoryFilter(record: ActionRecord) {
            return record.state === "pending" ? ["pending", record.type] : record.type;
          },

          // Sparse index over the observer requirements: one key per subresource of each
          // observation through a real connection that kept `subresources` (see ActionRecord),
          // led by the connection and the context its caller attributes it to. Admission lists
          // only the distinct keys (see ObserverLedger.observerScope), never the records
          // under them, so its cost follows distinct requirements, not repeated reads.
          byObserverRequirement(record: ActionRecord): string[] {
            let subresources = record.type === "observation" && record.gatekeeperId >= 0
                ? record.description.subresources : undefined;
            let context = subresources ? observerContextOf(record.caller) : undefined;
            if (!subresources || !context) return [];
            let keys = new Set<string>();
            for (let id of subresources) {
              keys.add(observerRequirementKey(record.gatekeeperId, context, id));
            }
            return [...keys];
          },

          // Sparse index over just the pending records, keyed by the branch they are on (see
          // actionBranch), or STAGING_KEY for those on none, so that one chat's pending actions,
          // or staging's, are one read in ID order.
          pendingByBranch(record: ActionRecord) {
            return record.state === "pending" ? actionBranch(record) ?? STAGING_KEY : null;
          },
        }
      }),

      boundHooks: collection<BoundHookRecord>()({
        primaryKey: "id",
      }),

      // User-enabled rules to auto-approve actions carrying a given action kind on a given
      // gatekeeper. Presence of a record -> the rule is enabled. Keyed by
      // `${gatekeeperId}:${actionKind.tag}`. A rule covers actions in chats in Review (see
      // ChatMode).
      autoApproveTags: collection<AutoApproveTagRecord>()({
        primaryKey: (r) => `${r.gatekeeperId}:${r.actionKind.tag}`,
      }),

      // The grants a super admin's approval gave deployment admins to read this workspace's
      // content (see AdminAccessGrant), live and ended, by id. The owner's own grant is
      // `ownerAdminGrant`. No member-facing path writes, deletes or returns a record here:
      // nothing a member can call may change because an approval gave a grant. The collection
      // needs no storage version: a workspace that never held a grant reads it as empty.
      adminGrants: collection<AdminAccessGrant>()({
        primaryKey: "id",
      }),

      chatMeta: collection<StoredChatMetadata>()({
        primaryKey: "id",

        // Allow quick lookup of chats with active agents.
        uniqueIndexes: {
          byLastActive(meta: StoredChatMetadata) { return meta.lastActive.valueOf(); }
        },

        // Keyed by what Overseer.listChats() filters on (ChatListOptions): every chat by its kind,
        // "runs" or "chats", and each run that names its spawner also by `spawner:<spawnerId>`,
        // so each filter is one ranged read in id order. Backfilled by the version-8 migration.
        nonUniqueIndexes: {
          byListing(meta: StoredChatMetadata): string[] {
            if (!isAgentRun(meta)) return ["chats"];
            return meta.spawnerId === undefined
                ? ["runs"] : ["runs", chatListingSpawnerKey(meta.spawnerId)];
          },
        },
      }),

      chatContext: collection<AiChatAgentContext>()({
        primaryKey: "chatId"
      }),

      // Compaction checkpoints, keyed by `chatId.compactedTo` so a chat's checkpoints sort by
      // boundary. A chat keeps every checkpoint it has published, not just the newest: history
      // pages back through them, and a revert across a boundary refolds from the one before it
      // (see refoldChatCompactions). Only deleting the chat removes any.
      chatCompactions: collection<CompactionCheckpoint>()({
        primaryKey: (checkpoint) => chatKey(checkpoint.chatId, checkpoint.compactedTo),
      }),

      // Tracks in-progress agent turns so they can be resumed after a server restart. See
      // `ActiveAgentRecord`.
      activeAgents: collection<ActiveAgentRecord>()({
        primaryKey: "chatId"
      }),

      chats: collection<StoredChatMessage>()({
        primaryKey: (msg: StoredChatMessage) => chatKey(msg.chatId, msg.sequence),
        uniqueIndexes: {
          byTimestamp(msg: StoredChatMessage) { return msg.timestamp.valueOf(); }
        }
      }),

      // READ-ONLY LEGACY: pre-git-storage live drafts. Retained only as migration input (the
      // conversion change folds them in and deletes them); nothing else reads or writes it, apart
      // from deleteChat's defensive sweep.
      chatDraftUpdates: collection<ChatDraftUpdateRecord>()({
        primaryKey: (record: ChatDraftUpdateRecord) =>
            chatKey(record.chatId, record.timestamp.valueOf()),
      }),

      // The chats' code-change streams (see ChatChangeRecord). Keyed so a generation's rows list in
      // revision order under one prefix.
      chatChanges: collection<ChatChangeRecord>()({
        primaryKey: (record: ChatChangeRecord) =>
            chatKey(record.chatId, record.generation, record.revision),
      }),

      // Per-(user, client session) submission dedupe records (see ChatChangeClientRecord). The
      // clientId's validated charset keeps the composed key unambiguous.
      chatChangeClients: collection<ChatChangeClientRecord>()({
        primaryKey: (record: ChatChangeClientRecord) =>
            chatChangeClientKey(record.chatId, record.userId, record.clientId),
      }),

      // Each chat's most recent content-preserving generation boundary, for the straggler
      // bridge (see ChatChangeBoundaryRecord). At most one per chat.
      chatChangeBoundaries: collection<ChatChangeBoundaryRecord>()({
        primaryKey: "chatId"
      }),

      nextChatSequences: collection<{
        chatId: number;
        nextSequence: number;
        /**
         * Users permanently enrolled for updates after opening, creating, participating in, or
         * setting a preference for this chat. Profile IDs, resolved to User DOs at dispatch.
         * Initialized empty for new chats; absent on legacy chats, which retain workspace fanout.
         */
        notificationParticipants?: string[];
        /**
         * Number of visible messages written to the chat since unread tracking began; older history
         * isn't counted. Equal to the `visibleThroughSequence` of the chat's latest record.
         */
        visibleThroughSequence?: number;
        /**
         * Sequence of the chat's latest visible message (since unread tracking began), so its
         * preview can be read directly without searching back through internal activity.
         */
        latestVisibleMessageSequence?: number;
        /**
         * Sequence of the first record written after unread tracking began. Earlier records have no
         * `visibleThroughSequence`; they count as read, and their notifications are never sent.
         */
        trackingStartSequence?: number;
        /**
         * When the chat's head last changed other than by a new message or `lastActive`: its
         * agent starting or stopping, or what it waits on (see
         * OverseerImpl.#headStateChanged()). Always later than the chat's `lastActive` when
         * written, so a head sent after it outranks one sent before (see ChatTimelineHead).
         */
        headStateAt?: Date;
        /**
         * What the chat waits on (ChatTimelineHead.waiting), recorded when its head state changes
         * so that sending a head reads no history. Absent while it waits on nothing.
         */
        waiting?: ChatTimelineHead["waiting"];
        /**
         * User DOs ever sent a permissionRequested notification in this chat, who are sent its
         * working or waiting state changes though not enrolled (backfilled by the version-8
         * migration). Absent on chats that asked nobody.
         */
        askedUsers?: string[];
      }>()({
        primaryKey: "chatId"
      }),

      // Storable version of agent callback arguments, stored separately from the chat
      // messages to avoid sending potentially large data (including Fetchers) to clients.
      // Keyed by chatId.sequence matching the agentCallback chat message.
      agentCallbackArgs: collection<{chatId: number, sequence: number, args: unknown[]}>()({
        primaryKey: (entry) => chatKey(entry.chatId, entry.sequence),
      }),

      // Calls delivered to a callable agent that have not yet been appended to its chat log.
      // Written synchronously by deliverAgentCallback so a call is durable the moment the
      // caller's RPC returns; drained into agentCallback messages (and agentCallbackArgs records)
      // by drainPendingAgentCalls at turn boundaries. Keyed by chatId.callId so a chat's calls
      // list in arrival order.
      pendingAgentCalls: collection<PendingAgentCallRecord>()({
        primaryKey: (entry) => chatKey(entry.chatId, entry.callId),
      }),

      // Model-facing snapshots of agent steps, replayed verbatim on later turns so reasoning
      // (including provider-opaque signatures) and true model provenance survive turn boundaries
      // and restarts. Stored separately from the chat messages so these payloads -- opaque and
      // potentially several KB per step -- are never sent to clients. Keyed by chatId.sequence
      // matching the step's "message" chat record.
      chatModelData: collection<ChatModelDataRecord>()({
        primaryKey: (entry: ChatModelDataRecord) => chatKey(entry.chatId, entry.sequence),
      }),

      collaborators: collection<CollaboratorRecord>()({
        primaryKey: record => record.profile.id
      }),

      // Share links and their copies; see ShareKeyRecord. The index groups a link's copies under
      // the link's id, so a GC can enumerate or drop them together (`byAlias.delete(linkId)`).
      shareKeys: collection<ShareKeyRecord>()({
        primaryKey: "id",
        nonUniqueIndexes: {
          byAlias(record: ShareKeyRecord) {
            return record.alias ?? null;
          }
        }
      }),

      blueprints: collection<BlueprintGadgetRecord>()({
        primaryKey: "id"
      }),

      // Chat-scoped attachment source metadata. New uploads point to immutable Git blobs;
      // legacy records can still hold staged or committed bytes.
      chatAttachmentContent: collection<ChatAttachmentContentRecord>()({
        primaryKey: "fileId",
        nonUniqueIndexes: {
          stagedByUploadedAt(record: ChatAttachmentContentRecord) {
            return record.state.type === "staged" ? record.state.uploadedAt : null;
          },
        },
      }),

      // The identity each workpiece and chat was allocated with: a random string beside the id
      // that names it, under "workpiece:<id>" or "chat:<id>", which every persistent handle to
      // it carries (see OverseerImpl.identityOf()). An id alone does not name a thing for good: a
      // rollback puts the counters back, so the ids of what it discards are given out again.
      // New, so no version bump: one allocated before has none, and neither do its handles.
      identities: collection<{key: string; identity: string}>()({
        primaryKey: "key",
      }),

      // Non-owner collaborators' observer identities, reserved at their first admission and kept,
      // with the account choices admissions verified, until they lose access. See
      // `ObserverRecord`. The secondary index lets the forward-exclusion path
      // (`authorizeObservation`) map an opaque observerId back to a profileId.
      observers: collection<ObserverRecord>()({
        primaryKey: "profileId",
        uniqueIndexes: {
          byObserverId(observer: ObserverRecord) {
            return observer.observerId;
          }
        }
      }),
    }
  });
}

/** What a user's User DO is still owed of a workspace (see `pendingUserUpdates`). */
export type PendingUserUpdate = {
  /** The recipient's User DO ID. */
  userId: string;
  /** The recipient's profile ID, by which their access is checked again; absent for the owner and
   * for deletion. */
  profileId?: string;
  /** Their new role to send, or `null` for removal. */
  role?: CollaboratorRole | null;
  /** The parts of the workspace listing they are owed, each sent as it stands when sent. */
  parts?: ListingPart[];
  /** The hooks they are owed (see WorkspaceListing.hooks), each sent as it stands when sent. */
  hookIds?: number[];
  /** They are owed every hook, replacing those they hold (see WorkspaceListing.hooksFull). */
  hooksFull?: true;
  /**
   * Bumped by every write that queues something here, so that a delivery deletes the row only if
   * nothing was queued during its send.
   */
  seq?: number;
};

/**
 * Where a chat's pending unread update starts: the earliest change that recipients haven't received
 * yet (see `dirtyChats`). It decides which notifications go with the update. For a user who has no
 * read state for the chat yet, it also sets their starting read position: everything before it
 * counts as read.
 */
export type ChatFanoutStart = {
  /**
   * Sequence of the earliest new message or notification in the pending update. Absent if only the
   * chat's details (e.g. its title) changed.
   */
  firstMessageSequence?: number;
  /** The `visibleThroughSequence` of the earliest new visible message in the pending update, if any. */
  firstVisibleSequence?: number;
  /** Human authors whose private participation latch must be set before this batch is ACKed. User DO IDs. */
  participatingUsers?: string[];
  /** First enrollment skips earlier alerts while retaining the chat's numbered unread history. */
  notificationBaseline?: number;
  /**
   * The chat's working or waiting state changed (see OverseerImpl.#headStateChanged()), which also
   * reaches users asked for a decision there who aren't enrolled.
   */
  headState?: true;
};

/** The Overseer's typed storage. See makeOverseerStorage. */
export type OverseerStorage = ReturnType<typeof makeOverseerStorage>;
