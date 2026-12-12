// The Overseer Durable Object's storage migrations: one function per step of the `version`
// singleton (see makeOverseerStorage), each bringing a workspace up from the schema version
// before it.
//
// The Overseer's constructor runs them, in version order, before anything else can touch storage
// (see OverseerImpl's constructor for how they are sequenced around its own initialization). The
// synchronous ones check the stored version themselves and return immediately at any other, so
// they are called unconditionally; the git-storage migration is asynchronous, so the constructor
// checks the version itself in order to run it under blockConcurrencyWhile.
//
// A change to what a workspace has stored needs a new version, a migration here, and a matching
// bump of OVERSEER_STORAGE_VERSION.

import type {
  AgentSpawnerConfig, CollaboratorGrant, CollaboratorRole, CommitIdentity, GadgetUpstream,
  WorkpieceId,
} from "@gadgets/workshop-shared/api";
import type { Collection } from "@gadgets/typed-storage";
import {
  chatKeyPrefix, newGadgetUrlId, STAGING_KEY, type AgentSpawnerBindingProps, type BindingRecord,
  type CollaboratorRecord, type GadgetRecord, type GatekeeperRecord, type InvitedGrant,
  type LegacyAgentSpawnerConfig, type LegacyCollaboratorRecord, type LegacyPermissionEdge,
  type LinkGrant, type ShareLinkRecord,
  type OverseerStorage,
} from "./overseer-storage";
import { migrateCodeLogToGit } from "./overseer-git-migration";
import { retryOnDoReset } from "../do-retry";
import { commitIdentityForAuthor, type WorkspaceGitCache } from "../git-cache";
import type { createWorkshopLogger } from "../observability";
import type { UserDurableObject } from "../user";

/**
 * The current storage schema version: the one the last migration below stamps, and the one a
 * new workspace is born at (so it has nothing to migrate). The migrations themselves name
 * their versions literally, since each one's source and target are fixed for good.
 */
export const OVERSEER_STORAGE_VERSION = 14;

/**
 * The most chat messages that migrateToBlueprintUpstreams() reads, over all of a workspace's
 * chats. It runs in the constructor, so this bounds what a workspace's first wake waits on.
 */
export const UPSTREAM_BACKFILL_MESSAGE_LIMIT = 1000;

/**
 * What the migrations need from the Overseer. OverseerImpl satisfies this structurally and
 * passes itself; the interface exists so this module names exactly what it depends on, without
 * importing OverseerImpl.
 */
export interface OverseerMigrationHost {
  /** The Durable Object's state: storage transactions, its own id, and its loopback exports. */
  ctx: DurableObjectState;

  /** The workspace's storage. */
  storage: OverseerStorage;

  /** The workspace's git store, which receives the commits the git migration writes. */
  gitCache: WorkspaceGitCache;

  /** The Overseer's logger, so migration logs carry the workspace's id like all its others. */
  logger: ReturnType<typeof createWorkshopLogger>;

  /** The workspace owner's user DO id. Absent if the workspace was never initialized. */
  ownerId?: string;

  /** The workspace's default gadget, as cached by the Overseer. */
  defaultGadgetId?: WorkpieceId;

  /** A fresh stub to the owner's user DO. Throws if the workspace was never initialized. */
  ownerUserDo(): DurableObjectStub<UserDurableObject>;

  /** Allocates a workpiece id from the shared counter. */
  allocateWorkpieceId(): WorkpieceId;

  /**
   * Creates the workspace's default gadget, unless it already has one, and returns its id. The
   * Overseer owns this because it also updates the cached `defaultGadgetId`.
   */
  ensureDefaultGadget(commitId: string | undefined): WorkpieceId;

  /**
   * A unique, monotonic chat-message timestamp. The Overseer owns this because uniqueness spans
   * every message it writes, before and after the migrations.
   */
  getChatTimestamp(): Date;

  /**
   * Removes a connection and what depends on it (see OverseerImpl.removeGatekeeper), announcing
   * the change as a removal at run time does.
   */
  removeGatekeeper(id: WorkpieceId): void;
}

/**
 * Version 0 -> 1: the workspace predates multi-gadget support. Fully synchronous, so nothing
 * can observe pre-migration state.
 */
export function migrateToMultiGadget(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 0) return;
  if (host.ownerId === undefined) {
    // Brand-new (or never-initialized) DO: there is nothing to migrate. We deliberately avoid
    // writing anything here, so that probing a nonexistent DO leaves no storage behind; the
    // version singleton is set when the workspace is first initialized (see
    // OverseerDurableObject.open()).
    return;
  }

  // Run the whole migration in one transaction so that a mid-migration error can't leave the
  // workspace half-migrated.
  let startedAt = Date.now();
  host.ctx.storage.transactionSync(() => {
    // If the workspace has any gadget content (code beyond the initial empty snapshot, or named
    // bindings), register that content as the workspace's single gadget and record it as the
    // default gadget; binding names and blueprint annotations move from the gatekeeper records
    // onto the gadget's binding edges. (The stale originals are left on the gatekeeper records;
    // see GatekeeperRecord.) A workspace with no gadget content migrates to zero gadgets.
    let hasCode = [...host.storage.code.list({limit: 1, start: 2})].length > 0;
    let allGatekeepers = [...host.storage.gatekeepers.list()];
    let namedGatekeepers = allGatekeepers.filter(gk => gk.bindingName !== undefined);

    // The legacy flat env's named entries: each named gatekeeper, plus `GADGET -> the legacy
    // gadget` when one is created below. Used to resolve spawner allowlists further down.
    // (The workspace default binding list itself needs no migration step: it is derived on
    // demand from the gadget record created below, whose bindingName and binding edges yield
    // exactly this map -- so chats in old workspaces keep seeing `env.GADGET` and the same
    // named bindings they always did.)
    let legacyEnv: Record<string, WorkpieceId> = {};
    for (let gk of namedGatekeepers) {
      legacyEnv[gk.bindingName!] = gk.id;
    }

    if (hasCode || namedGatekeepers.length > 0) {
      let id = host.allocateWorkpieceId();
      // Set defaultGadgetId before putting the record, so that workpiece subscribers never see
      // the gadget without its legacy names (see the `defaultGadgetId` singleton).
      host.storage.defaultGadgetId.put(id);
      let bindings: Record<string, BindingRecord> = {};
      for (let gk of namedGatekeepers) {
        bindings[gk.bindingName!] = {
          target: gk.id,
          ...(gk.blueprintAnnotation ? {blueprintAnnotation: gk.blueprintAnnotation} : {}),
        };
      }
      host.storage.gadgets.put({
        type: "gadget",
        id,
        urlId: newGadgetUrlId(),
        title: host.storage.title.get(),
        created: new Date(),
        bindingName: "GADGET",
        bindings,
      });
      legacyEnv["GADGET"] = id;
    }

    // Rewrite each agent-spawner gatekeeper's config from the old `env?: string[]` binding-name
    // allowlist to the new `env: Record<name, WorkpieceId>` form (see AgentSpawnerConfig). The
    // config lives in two places and both must be updated: the record's `creationSpec`, and the
    // props baked into the record's `class` stub. Props can't be edited in place, so the stub
    // is recreated the same way newAgentSpawnerGatekeeper() creates it -- except that
    // `creatorUserId` isn't recoverable from the record, so it is omitted, relying on the
    // documented legacy fallback to the workspace owner.
    for (let gk of allGatekeepers) {
      if (gk.creationSpec?.type !== "agentSpawner") continue;
      // The stored (pre-migration) shape differs from the real type only in `env`; the
      // conflicting `env` types force the cast through `unknown`.
      let {env: legacyAllowlist, ...restConfig} =
          gk.creationSpec.config as unknown as LegacyAgentSpawnerConfig;
      let env: Record<string, WorkpieceId>;
      if (legacyAllowlist !== undefined) {
        // Resolve each allowlisted name against the gatekeepers' binding names, dropping any
        // that no longer resolve.
        env = {};
        for (let name of legacyAllowlist) {
          if (Object.hasOwn(legacyEnv, name)) env[name] = legacyEnv[name];
        }
      } else {
        // An absent allowlist historically meant "unrestricted": the spawned agent saw every
        // named binding plus GADGET -- exactly the legacy env map built above.
        env = {...legacyEnv};
      }
      let config: AgentSpawnerConfig = {...restConfig, env};
      gk.creationSpec = {...gk.creationSpec, config};
      let props: AgentSpawnerBindingProps = {config};
      gk.class = host.ctx.exports.AgentSpawnerGatekeeper({props});
      host.storage.gatekeepers.put(gk);
    }

    host.storage.version.put(1);
  });

  host.logger.info("migrated workspace storage", {
    event: "storage.migration.completed", durationMs: Date.now() - startedAt,
  });
}

/**
 * Version 1 -> 2: runs the git-storage migration (see overseer-git-migration.ts) and stamps
 * schema version 2. The version stamp is written last: storage writes persist in order, so a
 * crash mid-migration leaves the version at 1 and the next construction redoes the whole
 * (re-runnable) migration.
 *
 * Unlike the others this awaits and does not check the stored version: the caller does, since
 * it must run this under blockConcurrencyWhile.
 */
export async function migrateToGitStorage(host: OverseerMigrationHost): Promise<void> {
  let startedAt = Date.now();
  let { commits } = await migrateCodeLogToGit({
    storage: host.storage,
    gitCache: host.gitCache,
    ownerIdentity: await ownerCommitIdentity(host),
    defaultGadgetId: host.defaultGadgetId,
    createDefaultGadget: () => host.ensureDefaultGadget(undefined),
    getChatTimestamp: () => host.getChatTimestamp(),
  });
  host.storage.version.put(2);
  host.logger.info("migrated workspace code to git storage", {
    event: "storage.migration.git.completed",
    durationMs: Date.now() - startedAt, commitCount: commits,
  });
}

// The workspace owner's commit identity, for commits synthesized by the git-storage migration.
// A transient user-DO reset is retried once (pure read on a fresh-stub helper); anything past
// that degrades to a placeholder rather than failing: identity on synthesized history is
// cosmetic, and blocking the migration on the owner's User DO would leave the workspace
// unusable for as long as that DO is unreachable (or its account gone).
async function ownerCommitIdentity(host: OverseerMigrationHost): Promise<CommitIdentity> {
  try {
    if (host.ownerId !== undefined) {
      let profile = await retryOnDoReset(
          () => host.ownerUserDo().whoamiIfExists(), host.logger);
      if (profile) return commitIdentityForAuthor(profile);
    }
  } catch (err) {
    host.logger.warn("failed to resolve owner identity for history import", {
      event: "storage.migration.git.owner-identity.failed", error: err,
    });
  }
  return { name: "Workspace owner", email: "owner@localhost" };
}

/**
 * Version 2 -> 3: backfill the actions indexes. Indexes are only maintained at write time, so
 * over records that predate their declaration they start empty -- and updating a pre-existing
 * action would then throw on the index update. Synchronous (and chained after the git-storage
 * migration when that one is still pending), so nothing can observe pre-migration state;
 * transactionSync makes rebuilds-plus-stamp atomic, so a crash mid-rebuild retries whole. The
 * `!== 2` guard keeps never-initialized DOs write-free (they stamp the current version at first
 * initialization).
 */
export function migrateToActionIndexes(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 2) return;
  host.ctx.storage.transactionSync(() => {
    host.storage.actions.pendingByGatekeeper.rebuild();
    host.storage.actions.byHistoryFilter.rebuild();
    host.storage.actions.byLastChanged.rebuild();
    host.storage.version.put(3);
  });
  host.logger.info("backfilled the action-log indexes", {
    event: "storage.migration.action-indexes.completed",
  });
}

/**
 * Version 3 -> 4: stamp every pre-existing `gadgets` row with the WorkpieceRecord `type`
 * discriminant (all such rows are gadgets; worktrees postdate this version). Required rather
 * than an absent-means-gadget default, so consumers dispatch on `type` without carrying
 * undefined-handling forever. Synchronous, and chained after migrateToActionIndexes on both of
 * the constructor's paths so a v1 workspace runs 1→2, 2→3, 3→4 in one wake; transactionSync
 * makes rewrite-plus-stamp atomic, so a crash mid-rewrite retries whole; and the `!== 3` guard
 * keeps never-initialized DOs write-free. No byBindingName rebuild is needed: every
 * pre-existing row carries a bindingName, so the keys the index already holds are exactly what
 * its `?? null` function computes for them.
 */
export function migrateToWorkpieceTypes(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 3) return;
  host.ctx.storage.transactionSync(() => {
    for (let record of Array.from(host.storage.gadgets.list())) {
      // Pre-v4 rows lack the discriminant at runtime (whatever the type says), and all of
      // them are gadgets.
      host.storage.gadgets.put({...(record as GadgetRecord), type: "gadget"});
    }
    host.storage.version.put(4);
  });
  host.logger.info("stamped workpiece record types", {
    event: "storage.migration.workpiece-types.completed",
  });
}

/**
 * Version 4 -> 5: record where each gadget came from (see GadgetRecord.upstream), for gadgets
 * created before that was recorded, as far as the chat log still tells:
 *
 * - A gadget an agent created from a blueprint names that blueprint. Its `createGadget` call
 *   names both. The release the gadget took is not recovered, so `upstream` is left without a
 *   `commitId`: the blueprint is the one offered for the gadget's updates, and the first of
 *   them is merged as into a gadget that follows nothing.
 * - A gadget created from scratch names none. That is one an agent's `createGadget` call
 *   created from no blueprint, or one a user created in a chat, which no blueprint could be
 *   named for.
 *
 * Every other gadget is left with no `upstream`, its origin unknown: one instantiated from a
 * blueprint outside any chat, which left no record of which, and one whose record in the log
 * is gone or out of the scan's reach.
 *
 * The scan is skipped where no gadget lacks an `upstream`. Otherwise it is best-effort and
 * bounded by UPSTREAM_BACKFILL_MESSAGE_LIMIT, spent on the start of each chat, which is where
 * gadgets mostly are created. Synchronous and atomic, like migrateToWorkpieceTypes, which it is
 * chained after; the `!== 4` guard keeps never-initialized DOs write-free.
 */
export function migrateToBlueprintUpstreams(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 4) return;
  host.ctx.storage.transactionSync(() => {
    // Many workspaces have no gadget at all, only chats that work on external resources, and
    // their chats are not read. Nor are those of one whose gadgets all have an upstream.
    let unknown = Array.from(host.storage.gadgets.list())
        .some(record => record.type === "gadget" && record.upstream === undefined);

    // No more chats than the budget, so that every chat listed gets at least one message.
    let chats = unknown
        ? Array.from(host.storage.chatMeta.list({limit: UPSTREAM_BACKFILL_MESSAGE_LIMIT})) : [];
    let budget = UPSTREAM_BACKFILL_MESSAGE_LIMIT;
    let upstreams = new Map<WorkpieceId, GadgetUpstream>();
    chats.forEach((chat, index) => {
      // An even share of what is left, so that what a short chat does not use goes to the
      // chats after it.
      let share = Math.ceil(budget / (chats.length - index));
      for (let msg of host.storage.chats.list({prefix: chatKeyPrefix(chat.id), limit: share})) {
        budget--;
        if (msg.type === "message") {
          for (let call of msg.toolCalls ?? []) {
            // A call that failed recorded no output, whether or not it left a gadget behind.
            if (call.toolName !== "createGadget" || call.output === undefined) continue;
            let {blueprintId} = call.input;
            upstreams.set(call.output.gadgetId, blueprintId === undefined ? {} : {blueprintId});
          }
        } else if (msg.type === "changes" && msg.author.type === "user" &&
                   !msg.conversionBoundary) {
          // A creation recorded in the user's name is the user's own, from the workspace UI.
          // The agent's are recorded in its name, with or without a blueprint, and are told
          // apart by its calls, above. The message that converted a chat from the storage
          // before git is in the owner's name whoever made the gadgets it lists again.
          for (let {gadgetId} of msg.createdGadgets ?? []) {
            if (!upstreams.has(gadgetId)) upstreams.set(gadgetId, {});
          }
        }
      }
    });

    // Written once the scan is done, so that nothing is written under its cursor.
    for (let [gadgetId, upstream] of upstreams) {
      let record = host.storage.gadgets.get(gadgetId);
      // The record is gone if the creation was reverted, or the gadget deleted since.
      if (record?.type !== "gadget" || record.upstream !== undefined) continue;
      host.storage.gadgets.put({...record, upstream});
    }
    host.storage.version.put(5);
  });
  host.logger.info("recorded where gadgets came from", {
    event: "storage.migration.blueprint-upstreams.completed",
  });
}

/**
 * Version 5 -> 6: agent spawners' bindings became editable, so they moved from the spawner's
 * `creationSpec.config.env` into GatekeeperRecord.bindings, as permanent edges. Entries whose
 * targets are gone are dropped: spawns always skipped them, and as edges they would hold their
 * names for good. Synchronous and atomic, like migrateToWorkpieceTypes.
 */
export function migrateToSpawnerBindings(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 5) return;
  host.ctx.storage.transactionSync(() => {
    for (let record of Array.from(host.storage.gatekeepers.list())) {
      if (record.creationSpec?.type !== "agentSpawner") continue;
      // The stored config still has the `env` the current type omits (see AgentSpawnerConfig).
      let stored: Omit<AgentSpawnerConfig, "env"> & {env?: Record<string, WorkpieceId>} =
          record.creationSpec.config;
      let {env = {}, ...config} = stored;
      record.bindings = Object.fromEntries(Object.entries(env)
          .filter(([, target]) => host.storage.gadgets.get(target)?.type === "gadget" ||
                                  host.storage.gatekeepers.get(target))
          .map(([name, target]) => [name, {target}]));
      record.creationSpec = {...record.creationSpec, config};
      host.storage.gatekeepers.put(record);
    }
    host.storage.version.put(6);
  });
  host.logger.info("moved agent spawners' bindings", {
    event: "storage.migration.spawner-bindings.completed",
  });
}

// A pre-v7 grant of every gadget, before use grants named individual gadgets.
function isWorkspaceWide(grant: {
  role?: CollaboratorRole; gadgetId?: WorkpieceId; gadgetIds?: WorkpieceId[];
}): boolean {
  return grant.role === "use" && grant.gadgetId === undefined && grant.gadgetIds === undefined;
}

/**
 * Version 6 -> 7: each grant of every gadget, made before gadgets were shared individually, is
 * frozen to the gadgets that can be shared now, so that a gadget created later is shared only on
 * purpose. An edge keeps its source, timestamp and note; a link keeps its keys, creator and note.
 * Inactive grants are frozen too, since they can confer access again when their sharer regains
 * build. Like every migration this runs before anything reads the sharing graph. Synchronous and
 * atomic, like migrateToWorkpieceTypes.
 */
export function migrateToFrozenGadgetGrants(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 6) return;
  host.ctx.storage.transactionSync(() => {
    // The gadgets that can be shared: permanent ones, not those still provisional to a chat.
    let gadgetIds = Array.from(host.storage.gadgets.list())
        .filter(record => record.type === "gadget" && !record.pending)
        .map(record => record.id)
        .toSorted((a, b) => a - b);
    // Listed up front, so that nothing below writes while a listing is open.
    for (let link of Array.from(host.storage.shareKeys.list())) {
      if (link.alias !== undefined || !isWorkspaceWide(link)) continue;
      if (gadgetIds.length === 0) {
        link.revoked = true;
        host.storage.shareKeys.byAlias.delete(link.id);
      } else if (gadgetIds.length === 1) {
        link.gadgetId = gadgetIds[0];
      } else {
        link.gadgetIds = gadgetIds;
      }
      host.storage.shareKeys.put(link);
    }

    let collaborators = legacyCollaborators(host);
    for (let record of Array.from(collaborators.list())) {
      if (!record.addedBy.some(isWorkspaceWide)) continue;
      record.addedBy = record.addedBy.flatMap(edge =>
          isWorkspaceWide(edge) ? gadgetIds.map(gadgetId => ({...edge, gadgetId})) : [edge]);
      collaborators.put(record);
    }
    host.storage.version.put(7);
  });
  host.logger.info("froze grants of every gadget", {
    event: "storage.migration.gadget-grants.completed",
  });
}

/**
 * Version 7 -> 8: backfill the chatMeta byListing index, which Overseer.listChats() pages, and
 * the users each chat asked for a decision, and convert the observers' account choices, without
 * reading any chat's transcript, since the migration blocks the workspace's start:
 * - chatMeta's byListing is rebuilt, as migrateToActionIndexes rebuilds the action indexes;
 * - each live chat's `nextChatSequences.askedUsers` gets the recipient of every
 *   permissionRequested notification it holds, so its working or waiting changes reach them;
 * - each ObserverRecord.accountChoices entry, a bare account id before, becomes
 *   `{accountId}`: a choice with no `verifiedThroughActionId`, withheld background reads until a
 *   workspace admission verifies it (the caller tells each collaborator an open is required).
 * - each live chat that may wait on a decision (a pending action or a permissionRequested
 *   notification) is journaled in dirtyChats as a head change, since version 7 stored no
 *   `waiting`: the Overseer records what it waits on at startup and sends it (see
 *   OverseerImpl.#headStateChanged()), after a restart too.
 * The backfills, the conversion and the stamp are one transaction, so a crash midway retries
 * whole, and nothing can update a record before its index exists.
 */
export function migrateToChatIndexes(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 7) return;
  let {storage} = host;
  let candidates = new Set<number>();
  host.ctx.storage.transactionSync(() => {
    storage.chatMeta.byListing.rebuild();
    let asked = new Map<number, Set<string>>();
    for (let event of storage.chatNotifications.list()) {
      if (event.kind !== "permissionRequested") continue;
      let users = asked.get(event.chatId) ?? new Set();
      asked.set(event.chatId, users.add(event.userId));
    }
    for (let record of storage.actions.byHistoryFilter.get("pending")) {
      if (record.caller.from !== "hook" && record.caller.chatId !== undefined) {
        candidates.add(record.caller.chatId);
      }
    }
    for (let [chatId, users] of asked) {
      candidates.add(chatId);
      let counter = storage.nextChatSequences.get(chatId);
      if (!counter || !storage.chatMeta.get(chatId)) continue;
      storage.nextChatSequences.put({...counter,
        askedUsers: [...new Set([...counter.askedUsers ?? [], ...users])]});
    }
    for (let record of Array.from(storage.observers.list())) {
      // Bare account ids at runtime, whatever the type says.
      let stored = record.accountChoices as unknown as V7AccountChoices;
      storage.observers.put({...record, accountChoices: Object.fromEntries(
          Object.entries(stored).map(([id, accountId]) => [id, {accountId}]))});
    }
    for (let chatId of candidates) {
      if (!storage.chatMeta.get(chatId)) continue;
      storage.dirtyChats.put({...storage.dirtyChats.get(chatId), chatId, headState: true});
    }
    // Tell each collaborator an open is required, durably with the conversion, so a restart before
    // delivery still sends it (see OverseerImpl.#chatAccessRequired()).
    let dirty = storage.listingDirty.get();
    if ([...storage.observers.list({limit: 1})].length && !dirty.includes("chatAccess")) {
      storage.listingDirty.put([...dirty, "chatAccess"]);
    }
    storage.version.put(8);
  });
  host.logger.info("backfilled the chat indexes", {
    event: "storage.migration.chat-indexes.completed",
  });
}

/** ObserverRecord.accountChoices as stored before version 8: a bare account id per gatekeeper. */
type V7AccountChoices = {[gatekeeperId: number]: number};

/**
 * Version 8 -> 9: backfill the actions `pendingByBranch` index, for the same reason as
 * migrateToActionIndexes and in the same way.
 */
export function migrateToBranchIndex(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 8) return;
  host.ctx.storage.transactionSync(() => {
    host.storage.actions.pendingByBranch.rebuild();
    host.storage.version.put(9);
  });
  host.logger.info("backfilled the pending-actions-by-branch index", {
    event: "storage.migration.branch-index.completed",
  });
}

/**
 * Version 9 -> 10: marks rejected the pending actions left on connections removed before removing
 * one did so itself (see OverseerImpl.removeGatekeeper). Nothing can apply or reject them, since
 * their facet is gone, and accepting the chat or staging they are on would stop at them. Their
 * pending-push marks went with the removal.
 */
export function migrateToRejectedOrphans(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 9) return;
  host.ctx.storage.transactionSync(() => {
    // Materialized first: rejecting one changes the index.
    for (let record of Array.from(host.storage.actions.byHistoryFilter.get("pending"))) {
      if (record.type !== "action" || host.storage.gatekeepers.get(record.gatekeeperId)) continue;
      host.storage.actions.put({...record, state: "rejected", appliedAt: new Date()});
    }
    host.storage.version.put(10);
  });
  host.logger.info("rejected the pending actions of removed connections", {
    event: "storage.migration.orphan-rejection.completed",
  });
}

/**
 * Version 10 -> 11: marks each staged action still pending ActionRecord.heldForReview. Before
 * staging applied actions at once, such an action was waiting for a user's review, so it is held
 * for one rather than applied, unreviewed, by the next apply on its connection.
 *
 * For the same reason, every chat is put in Review (see AiChatMetadata.mode): until now its user
 * accepted its changes themselves, so no turn in it, one the upgrade interrupted included, ends
 * by accepting them before the user chooses Auto.
 */
export function migrateToHeldStaging(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 10) return;
  host.ctx.storage.transactionSync(() => {
    for (let record of Array.from(host.storage.actions.pendingByBranch.get(STAGING_KEY))) {
      if (record.type === "action") host.storage.actions.put({...record, heldForReview: true});
    }
    for (let meta of Array.from(host.storage.chatMeta.list())) {
      host.storage.chatMeta.put({...meta, mode: "review"});
    }
    host.storage.version.put(11);
  });
  host.logger.info("held the staged actions pending from before staging applied at once", {
    event: "storage.migration.staging-hold.completed",
  });
}

/**
 * Version 11 -> 12: removes every connection with no `creationSpec`, each one made before
 * connections recorded one (2026-03-03, during early alpha testing), so that every connection
 * has one from here on. Each goes through OverseerMigrationHost.removeGatekeeper(), as a removal
 * by nobody would, so the constructor runs this last: once it has recorded the applies the
 * restart interrupted, which the rejections keep as unknown outcomes, and installed the tracking
 * that tells User DOs and chat heads what the removals change. Nothing else runs in between, so
 * nothing can see these connections first. An interrupted run removes the rest on the next.
 */
export function migrateToCreationSpecs(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 11) return;
  for (let record of Array.from(host.storage.gatekeepers.list())) {
    // Read as stored: a record this old has no spec, whatever the type says.
    let stored: Partial<GatekeeperRecord> = record;
    if (stored.creationSpec !== undefined) continue;
    host.removeGatekeeper(record.id);
    host.logger.info("removed a connection with no creation spec", {
      event: "storage.migration.creation-spec.removed", gatekeeperId: record.id,
    });
  }
  host.storage.version.put(12);
}

/**
 * Version 12 -> 13: gives every gadget the id links to it name (GadgetRecord.urlId), in one
 * transaction with the stamp. One the version-0 migration just made gets a new one, which no
 * link can name yet.
 */
export function migrateToGadgetUrlIds(host: OverseerMigrationHost): void {
  if (host.storage.version.get() !== 12) return;
  let {storage} = host;
  host.ctx.storage.transactionSync(() => {
    for (let record of Array.from(storage.gadgets.list())) {
      if (record.type === "gadget") storage.gadgets.put({...record, urlId: newGadgetUrlId()});
    }
    storage.version.put(13);
  });
  host.logger.info("gave every gadget a link id", {
    event: "storage.migration.gadget-url-ids.completed",
  });
}

// The collaborators collection as stored before version 14: its rows have the legacy shape until
// migrateToLinkPolicies() rewrites them, whatever the collection's declared type says.
function legacyCollaborators(host: OverseerMigrationHost): Collection<LegacyCollaboratorRecord> {
  return host.storage.collaborators as unknown as Collection<LegacyCollaboratorRecord>;
}

/**
 * Version 13 -> 14: the permission graph (collaborators' permission edges) is replaced by
 * invitations, link policies and share link grants. Each collaborator keeps exactly the access the
 * graph gave them, one grant per target (the workspace, or each gadget they held) and source: an
 * invitation for what a sharer gave, and a share link grant for what each share link gave, which
 * deleting the link deletes. An invitation is the owner's when an owner edge gave its grant, so
 * that `ownerInvitesOnly` keeps it, and otherwise that of the sharer who gave it. Grants the graph
 * no longer counted (a removed or unreachable collaborator's, a revoked link's, a sharer's or a
 * link creator's without "build") are dropped, along with the collaborators left with none.
 * Revoked links and their keys are deleted; the rest keep working. No link policy is created.
 *
 * Asynchronous, since the graph is rooted at the owner's profile.id, which only the owner's
 * account knows: asked only of a workspace that has collaborators. The rewrite itself, with the
 * stamp, is one transaction.
 */
export async function migrateToLinkPolicies(host: OverseerMigrationHost): Promise<void> {
  if (host.storage.version.get() !== 13) return;
  let collaborators = legacyCollaborators(host);
  let hasGraph = [...collaborators.list({limit: 1})].length > 0;
  // A workspace never initialized (or being deleted) has no owner to ask, and nobody can open it.
  let ownerProfileId = hasGraph && host.ownerId !== undefined
      ? (await retryOnDoReset(() => host.ownerUserDo().whoami(), host.logger)).id : undefined;
  let frozen = ownerProfileId === undefined ? [] : frozenGrants(host, ownerProfileId);
  host.ctx.storage.transactionSync(() => {
    for (let key of Array.from(collaborators.listKeys())) collaborators.delete(key);
    for (let record of frozen) host.storage.collaborators.put(record);
    let {shareKeys} = host.storage;
    for (let record of Array.from(shareKeys.list())) {
      if (record.alias !== undefined || !record.revoked) continue;
      shareKeys.byAlias.delete(record.id);
      shareKeys.deleteRecord(record);
    }
    host.storage.version.put(14);
  });
  host.logger.info("replaced the permission graph with invitations", {
    event: "storage.migration.link-policies.completed", collaboratorCount: frozen.length,
  });
}

// One grant a valid legacy edge conferred, who gave it, when, and the share link it came from.
type ConferredGrant = {grant: CollaboratorGrant; source: string; at: Date; link?: string};

// The grants `edge` confers if its source holds "build", with that source: a link's grant comes
// from its creator. Grants of gadgets that can't be shared confer nothing.
function edgeGrants(edge: LegacyPermissionEdge, links: Map<string, ShareLinkRecord>,
                    shareable: Set<WorkpieceId>): ConferredGrant[] {
  let fields: {role?: CollaboratorRole; gadgetIds: WorkpieceId[]; mode?: "view"};
  let source: string;
  let link: string | undefined;
  if (edge.type === "user") {
    fields = {role: edge.role, gadgetIds: edge.gadgetId === undefined ? [] : [edge.gadgetId],
      mode: edge.mode};
    source = edge.sharer;
  } else {
    let record = links.get(edge.keyId);
    if (!record) return [];
    let gadgetIds = record.gadgetIds ?? (record.gadgetId === undefined ? [] : [record.gadgetId]);
    // A link to several gadgets gave one edge per gadget, each conferring its own.
    if (edge.gadgetId !== undefined) gadgetIds = gadgetIds.filter(id => id === edge.gadgetId);
    fields = {role: record.role, gadgetIds, mode: record.mode};
    source = record.createdBy;
    link = record.id;
  }
  let at = edge.created;
  if ((fields.role ?? "build") === "build") return [{grant: "workspace", source, at, link}];
  return fields.gadgetIds.filter(id => shareable.has(id)).map(gadgetId => ({
    grant: fields.mode === "view" ? {gadgetId, mode: "view"} : {gadgetId}, source, at, link,
  }));
}

// Whether `held` gives everything `grant`, for the same target, does: a live grant of a gadget
// covers a view of it.
function grantCovers(held: CollaboratorGrant, grant: CollaboratorGrant): boolean {
  return held === "workspace" || grant === "workspace" || held.mode !== "view" ||
      grant.mode === "view";
}

// Every collaborator's access under the legacy graph, frozen into invitations and share link
// grants (see migrateToLinkPolicies()). The graph's least fixed point: an edge counts only while
// its source is the owner or holds "build", and once `ownerInvitesOnly` is set only the owner's
// user edges count.
function frozenGrants(host: OverseerMigrationHost, ownerProfileId: string): CollaboratorRecord[] {
  let ownerOnly = host.storage.ownerInvitesOnly.get();
  let shareable = new Set(Array.from(host.storage.gadgets.list())
      .filter(record => record.type === "gadget" && !record.pending)
      .map(record => record.id));
  let links = new Map<string, ShareLinkRecord>();
  for (let record of Array.from(host.storage.shareKeys.list())) {
    if (record.alias === undefined && !record.revoked) links.set(record.id, record);
  }
  let records = Array.from(legacyCollaborators(host).list()).map(record => ({
    profile: record.profile,
    edges: record.addedBy.filter(edge => !ownerOnly ||
        (edge.type === "user" && edge.sharer === ownerProfileId))
        .flatMap(edge => edgeGrants(edge, links, shareable)),
  }));

  // Who holds "build", grown to a fixed point: each pass may let more edges count.
  let builders = new Set<string>([ownerProfileId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (let {profile, edges} of records) {
      if (!builders.has(profile.id) &&
          edges.some(({grant, source}) => grant === "workspace" && builders.has(source))) {
        builders.add(profile.id);
        grew = true;
      }
    }
  }

  let result: CollaboratorRecord[] = [];
  for (let {profile, edges} of records) {
    let valid = edges.filter(({source, grant}) => builders.has(source) &&
        // A builder's grants of single gadgets give nothing more.
        (grant === "workspace" || !builders.has(profile.id)));
    let invited = new Map<string, InvitedGrant>();
    // The owner's grant of a target first, so it is the one kept when another gives no more.
    for (let {grant, source, at} of valid.filter(({link}) => link === undefined).toSorted((a, b) =>
        Number(b.source === ownerProfileId) - Number(a.source === ownerProfileId))) {
      let key = grant === "workspace" ? "workspace" : String(grant.gadgetId);
      let held = invited.get(key)?.grant;
      if (!held || !grantCovers(held, grant)) invited.set(key, {grant, by: source, at});
    }
    // One grant per share link and target, unless an invitation already gives as much.
    let linked = new Map<string, LinkGrant>();
    for (let {grant, at, link} of valid) {
      if (link === undefined) continue;
      let target = grant === "workspace" ? "workspace" : String(grant.gadgetId);
      let byInvite = invited.get("workspace")?.grant ?? invited.get(target)?.grant;
      if (byInvite && grantCovers(byInvite, grant)) continue;
      let key = `${link} ${target}`;
      let held = linked.get(key)?.grant;
      if (!held || !grantCovers(held, grant)) linked.set(key, {grant, at, shareLink: link});
    }
    if (invited.size === 0 && linked.size === 0) continue;
    result.push({profile, invited: [...invited.values()], link: [...linked.values()]});
  }
  return result;
}
