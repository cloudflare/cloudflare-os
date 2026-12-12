// Kernel-owned observer requirements: the subresources observations report through
// ObservationDescription.subresources, and those connections that predate this ledger export
// through Gatekeeper.getHistoricalSubresources(). docs/observers.md §10 describes the behavior and
// plans/kernel-observer-tracking.md the reasons for it; this comment covers only what the code
// here must keep true:
//
// - Requirements live only in the action log: an observation that kept `subresources` is one,
//   attributed to a context by its caller (observerContextOf). A read must never commit without
//   its record, nor a record land without its check.
// - Every check fails closed, and no permission is cached between operations, but for one:
//   background reads (chat heads and unread previews) rely on each account choice's
//   ObserverAccountChoice.verifiedThroughActionId, so only requirements recorded since are
//   checked before one is published (requirementsSince(), OverseerImpl.mayReadChatState).
// - Each decision is confirmed synchronously before its caller publishes it: an observation's
//   audience before the audit record is written (authorizeObservation), and an admission's
//   scope before its account choices are (OverseerImpl.ensureObserver, via observerScope()).
// - A connection that predates this ledger holds history its gatekeeper recorded under the legacy
//   protocol until importHistory() commits it (GatekeeperRecord.observerHistoryPending):
//   admission waits for that import rather than verify anyone against part of the history. Reads
//   never wait for it.

import { WorkerEntrypoint } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { GLOBAL_SUBRESOURCE_ID } from "@gadgets/gatekeeper-kit/subresource-ids";
import type { AiChatMetadata, WorkpieceId } from "@gadgets/workshop-shared/api";
import type {
  Gatekeeper, GatekeeperUserVerifier, ObservationDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  observerContextOf, observerRequirementKey, observerRequirementPrefix,
  observerRequirementSubresource, observerVerifierSource, type GatekeeperCaller,
  type GatekeeperRecord, type ObserverContext, type ObserverRecord, type OverseerStorage,
} from "./storage-schema/overseer-storage";
import { retryOnDoReset } from "./do-retry";
import { accessIncludesLiveGadget, type SharingManager } from "./sharing";
import type { UserDurableObject } from "./user";
import type { WorkshopLogger } from "./observability";

/**
 * Most subresource IDs one observation or one `verifyObserverAccess()` call may carry; a
 * connection's accumulated requirements have no count cap, so admission checks them in batches of
 * this size.
 */
const MAX_SUBRESOURCES = 10_000;

/** Longest subresource ID accepted. */
const MAX_SUBRESOURCE_LENGTH = 2048;

/**
 * Most UTF-16 code units one observation's subresource IDs may total, so its audit record stays
 * well inside Durable Object storage's 2 MB value limit (at most two bytes per code unit).
 */
const MAX_SUBRESOURCES_TOTAL_LENGTH = 500_000;

/**
 * Most observers sent to `verifyObserverAccess()` in one call, bounding the verifier fan-out each
 * call asks of the gatekeeper.
 */
const CHECK_OBSERVER_BATCH_SIZE = 10;

/** How many action records requirementsSince() lists at a time. */
const BACKGROUND_PAGE_SIZE = 500;

/** How many pages of action records one requirementsSince() call reads at most. */
const MAX_BACKGROUND_PAGES = 4;

/**
 * How many times an admission or an observation re-runs its checks because what it must verify
 * changed while they were in flight, before it gives up with a retryable error.
 */
export const MAX_VERIFICATION_PASSES = 3;

/** Why a read was refused when a collaborator's access to it could not be confirmed. */
const OBSERVATION_REFUSED =
    "This was blocked because it contains data that a current collaborator could not be " +
    "confirmed to have access to.";

// A gatekeeper whose observations report subresources promises verifyObserverAccess(), and one
// that predates this ledger getHistoricalSubresources() (see Gatekeeper). RPC stubs can't report
// method presence, and their typing makes an optional method uncallable, hence this narrowed
// view; calling one the gatekeeper lacks throws.
type LedgerGatekeeper = Fetcher<Gatekeeper<any> &
    Required<Pick<Gatekeeper<any>, "verifyObserverAccess" | "getHistoricalSubresources">>>;

/** The observer identity and selected account reached by one observation. */
type ObservationRecipient = Pick<ObserverRecord, "profileId" | "observerId"> & {
  /** Null for the admin connection, which has no provider account (see ObserverAccountChoice). */
  accountId: number | null;

  /** Identifies this recipient's check: a changed account choice must be checked again. */
  key: string;
};

/** One observer to check, with the verifier for the account they chose for the connection. */
type ObserverVerifier = {id: string, verifier: Fetcher<GatekeeperUserVerifier>};

/** What a collaborator holding some grant is verified against (see ObserverLedger.observerScope). */
export type ObserverScope = {
  gatekeepers: GatekeeperRecord[];
  requirements: Map<WorkpieceId, string[]>;
};

/**
 * Whether a verification pass over `verified` still answers for `current`: the same connections
 * and the same requirements. A requirement the pass did not check may be unmet, and one no longer
 * required (a gadget stopped reaching another, say) may be the one it failed on.
 */
export function sameObserverScope(verified: ObserverScope, current: ObserverScope): boolean {
  let verifiedIds = new Set(verified.gatekeepers.map(gk => gk.id));
  if (current.gatekeepers.length !== verifiedIds.size ||
      !current.gatekeepers.every(gk => verifiedIds.has(gk.id))) {
    return false;
  }
  return current.requirements.size === verified.requirements.size &&
      Array.from(current.requirements).every(([id, subresources]) => {
        let checked = new Set(verified.requirements.get(id));
        return subresources.length === checked.size &&
            subresources.every(subresource => checked.has(subresource));
      });
}

/**
 * What the ledger needs from the Overseer, which satisfies this structurally and passes itself
 * (as with OverseerMigrationHost).
 */
export interface ObserverLedgerHost {
  ctx: {exports: Cloudflare.Exports};
  storage: OverseerStorage;
  logger: WorkshopLogger;
  users: DurableObjectNamespace<UserDurableObject>;
  getSharingManager(): Promise<SharingManager>;
  getGatekeeperFacet(id: number): Promise<Fetcher<Gatekeeper<any>>>;
  creationPending(id: WorkpieceId): boolean;

  /** Wraps a user DO stub so a loop-limit rejection of a call through it restarts the workspace. */
  wrapUserDo(stub: DurableObjectStub<UserDurableObject>): DurableObjectStub<UserDurableObject>;

  /** Throws (retryably) while the connection is held back pending a restart. */
  assertGatekeeperUsable(id: number): void;

  /** Whether `executionId` is the executeCode invocation still running for `chatId`. */
  isLiveExecution(chatId: number, executionId: string): boolean;

  /**
   * The gadgets whose holders can read what gadget `gadgetId` reads: itself, if it can be opened,
   * and any gadget that reaches it through an agent spawner.
   */
  gadgetsReaching(gadgetId: WorkpieceId): WorkpieceId[];

  /**
   * The collaborators holding a live session, by profile id: a client interface, a capability
   * minted into one, or an admission in flight. Each maps to what their sessions can open.
   */
  liveCollaborators(): Map<string, LiveSessionScope>;
}

/**
 * What a collaborator's live sessions can open: "all" if one is a "build" session or a "use"
 * collaborator's workspace shell, which can get any gadget their access includes; else the
 * gadgets their "use" sessions hold.
 */
export type LiveSessionScope = "all" | WorkpieceId[];

/** Props of a KernelObserverVerifier. */
export type KernelObserverVerifierProps = {
  /** The observer's profile id: the name their User DO and isDeploymentAdmin() know them by. */
  userId: string;
};

/**
 * The verifier the Workshop mints for a collaborator observing through a built-in connection that
 * verifies who they are rather than an account of theirs (observerVerifierSource() is "kernel").
 * It stands for the collaborator alone: a built-in connection is the Workshop's own code, so it
 * may trust what this says.
 */
@validateRpc()
export class KernelObserverVerifier extends WorkerEntrypoint<Cloudflare.Env, KernelObserverVerifierProps>
    implements GatekeeperUserVerifier {
  /** The profile id of the collaborator this verifier stands for. */
  async userId(): Promise<string> {
    return this.ctx.props.userId;
  }
}

/**
 * The verifier for `accountId` in `user`'s own User DO. Throws if the account is gone, with the
 * reason the user sees, or belongs to another vendor (getVerifier's own error).
 */
async function requireVerifier(user: DurableObjectStub<UserDurableObject>,
                               accountId: number, vendorId: string) {
  let verifier = await user.getVerifier(accountId, vendorId);
  if (!verifier) throw new Error("This account is no longer connected.");
  return verifier;
}

/**
 * Throws unless `id` is a subresource ID (see ObservationDescription.subresources). Each must be
 * well-formed Unicode: requirement keys hold them, and storage would replace a lone surrogate,
 * merging distinct IDs and checking a different one at admission.
 */
function assertSubresourceId(id: unknown): asserts id is string {
  if (typeof id !== "string" || id.length === 0 || id.length > MAX_SUBRESOURCE_LENGTH) {
    throw new Error(
        `Subresource IDs must be strings 1 to ${MAX_SUBRESOURCE_LENGTH} characters long.`);
  }
  if (!id.isWellFormed()) throw new Error("Subresource IDs must be well-formed Unicode.");
}

/**
 * Validates one observation's reported subresource IDs (the RPC layer has checked they form a
 * string array), and deduplicates them without interpreting them.
 */
export function normalizeSubresources(ids: string[]): string[] {
  if (ids.length > MAX_SUBRESOURCES) {
    throw new Error(`An observation may report at most ${MAX_SUBRESOURCES} subresources.`);
  }
  let totalLength = 0;
  for (let id of ids) {
    assertSubresourceId(id);
    totalLength += id.length;
  }
  if (totalLength > MAX_SUBRESOURCES_TOTAL_LENGTH) {
    throw new Error(
        `An observation's subresource IDs may total at most ${MAX_SUBRESOURCES_TOTAL_LENGTH} ` +
        "characters.");
  }
  return [...new Set<string>(ids)];
}

/**
 * Splits valid subresource IDs into lists within one observation's limits, so that each record
 * importing them is bounded like an observed one.
 */
function observationSizedChunks(ids: string[]): string[][] {
  let chunks: string[][] = [];
  let chunk: string[] = [];
  let length = 0;
  for (let id of ids) {
    if (chunk.length === MAX_SUBRESOURCES || length + id.length > MAX_SUBRESOURCES_TOTAL_LENGTH) {
      chunks.push(chunk);
      chunk = [];
      length = 0;
    }
    chunk.push(id);
    length += id.length;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

/**
 * The Overseer's observer requirements: the subresources observations reported and those
 * imported from connections' legacy history, checked against each read's audience before it
 * commits and against each collaborator at admission.
 */
export class ObserverLedger {
  constructor(private host: ObserverLedgerHost) {}

  // In-flight legacy history imports, one per connection (see importHistory()).
  #importing = new Map<WorkpieceId, Promise<void>>();

  get #storage() { return this.host.storage; }

  // ---------------------------------------------------------------------------------------
  // Legacy history

  /**
   * Starts importing the legacy history of every connection still holding it (see
   * importHistory()), in the background, as the Overseer wakes. A pending creation is left until
   * it is approved: there is no real resource to export from before then. A failure is logged and
   * retried by the next admission that needs the history, or the next wake.
   */
  importPendingHistory(): void {
    // Listed up front: each import reads storage, which would end this listing.
    for (let record of Array.from(this.#storage.gatekeepers.list())) {
      if (!record.observerHistoryPending || this.host.creationPending(record.id)) continue;
      this.importHistory(record.id).catch(() => {});  // #import() logs the failure
    }
  }

  /**
   * Imports what a connection's gatekeeper recorded under the legacy observer protocol, before the
   * Workshop tracked every observation itself: its getHistoricalSubresources() export, written to
   * the action log as requirements on the workspace context, since the export can't say which
   * chat or gadget read what. Single-flight per connection; resolves at once when nothing is
   * pending. The records commit with the cleared `observerHistoryPending`, so a failure commits
   * nothing and the next admission (or wake) exports again, and once committed the export is never
   * asked for again. A gatekeeper with no such method fails like any other that cannot export.
   * Observations through the connection carry on meanwhile, recording their own requirements, so
   * the import only adds to them.
   */
  importHistory(gatekeeperId: WorkpieceId): Promise<void> {
    if (!this.#storage.gatekeepers.get(gatekeeperId)?.observerHistoryPending) {
      return Promise.resolve();
    }
    let pending = this.#importing.get(gatekeeperId);
    if (pending === undefined) {
      pending = this.#import(gatekeeperId).finally(() => this.#importing.delete(gatekeeperId));
      this.#importing.set(gatekeeperId, pending);
    }
    return pending;
  }

  async #import(gatekeeperId: WorkpieceId): Promise<void> {
    let subresources: string[];
    try {
      let facet = await this.host.getGatekeeperFacet(gatekeeperId) as LedgerGatekeeper;
      // Unlike an observation, the export has no count cap, and nothing validated it.
      let exported: unknown = await facet.getHistoricalSubresources();
      if (!Array.isArray(exported)) throw new Error("This service returned an invalid history.");
      // for...of visits a sparse array's holes as undefined, so they are invalid too.
      for (let id of exported) assertSubresourceId(id);
      subresources = [...new Set<string>(exported)];
    } catch (error) {
      this.host.logger.warn("failed to import a connection's legacy observer history", {
        event: "observer.ledger.import.failed", gatekeeperId, error,
      });
      let title = this.#storage.gatekeepers.get(gatekeeperId)?.resourceTitle;
      throw new Error(
          `This workspace couldn't load what it read earlier through ${title ?? "a connection"}, ` +
          "so it can't verify you yet. Please try again.", {cause: error});
    }

    // A connection removed meanwhile takes its requirements with it.
    let record = this.#storage.gatekeepers.get(gatekeeperId);
    if (!record?.observerHistoryPending) return;
    let {observerHistoryPending: _, ...imported} = record;
    this.#storage.transaction(() => {
      for (let chunk of observationSizedChunks(subresources)) {
        let id = this.#storage.nextActionId.get();
        this.#storage.nextActionId.put(id + 1);
        this.#storage.actions.put({
          id,
          gatekeeperId,
          // A user outside any chat, so the workspace context, which every grant reaches.
          caller: {from: "user"},
          resourceTitle: record.resourceTitle,
          resourceUrl: record.resourceUrl,
          createdAt: new Date(),
          state: "approved",
          type: "observation",
          description: {
            title: "Imported earlier reads",
            description: "What this connection read before the Workshop recorded its reads " +
                "itself.",
            subresources: chunk,
          },
        });
      }
      this.#storage.gatekeepers.put(imported);
    });
    this.host.logger.info("imported a connection's legacy observer history", {
      event: "observer.ledger.import.completed", gatekeeperId, size: subresources.length,
    });
  }

  /**
   * The verifier `connection` is handed for observer `profileId`: for a built-in connection that
   * verifies who they are (observerVerifierSource() is "kernel"), a KernelObserverVerifier for
   * them; otherwise the verifier of `accountId`, their choice for the connection, from `user`,
   * their own User DO. Throws for a connection that verifies nobody, and as requireVerifier() does.
   */
  async verifierFor(connection: GatekeeperRecord, user: DurableObjectStub<UserDurableObject>,
                    profileId: string, accountId: number | null)
      : Promise<Fetcher<GatekeeperUserVerifier>> {
    let source = observerVerifierSource(connection);
    if (source === "kernel") {
      return this.host.ctx.exports.KernelObserverVerifier({props: {userId: profileId}});
    }
    if (source === undefined || accountId === null) {
      throw new Error("An observer account was requested for a non-gatekeeper binding.");
    }
    return await requireVerifier(user, accountId, source.vendorId);
  }

  // ---------------------------------------------------------------------------------------
  // Observation

  /**
   * The ledger half of Overseer.authorizeObservation(). Every observation through a removed
   * connection, or one held back pending a restart, is refused. One made while its resource's
   * creation is pending (so simulated) is otherwise checked by nothing here: it commits with
   * undefined, recording no requirement. Otherwise this attributes the read to
   * its caller's context and checks the reported IDs for everyone that context reaches, then
   * recomputes that audience after the awaits and, if it gained anyone (through sharing changes,
   * newly published observers, or changed account choices), checks the whole audience again.
   * Calls `commit` synchronously with the validated IDs at the final decision, so no admission
   * can publish between the audience check and the audit write; resolving a promise first would
   * let one publish before the caller writes the requirement. The callback must not await.
   */
  async authorizeObservation(
      gatekeeperId: WorkpieceId, description: ObservationDescription,
      caller: GatekeeperCaller, executionId: string | undefined,
      commit: (subresources: string[] | undefined) => undefined): Promise<void> {
    this.#assertUsable(gatekeeperId);
    if (this.host.creationPending(gatekeeperId)) return commit(undefined);

    // Attributed to the trusted binding authorizer's caller, not its holder or a gatekeeper-
    // supplied ID: passing that capability elsewhere does not change its context. A hook firing
    // is attributed to the gadget its record says it wakes.
    let context = observerContextOf(caller);
    if (context === undefined) {
      throw new Error("This observation has no attributable chat or gadget.");
    }
    let subresources = normalizeSubresources(description.subresources);
    if (subresources.length === 0) {
      this.#assertLive(gatekeeperId, caller, executionId);
      return commit(subresources);
    }

    let connection = this.#storage.gatekeepers.get(gatekeeperId)!;
    let sharing = await this.host.getSharingManager();
    // Who the previous pass checked: an audience still within it is confirmed.
    let checked = new Set<string>();
    for (let pass = 0; ; pass++) {
      this.#assertLive(gatekeeperId, caller, executionId);
      let audience = this.#audience(sharing, context, gatekeeperId);
      if (audience.every(observer => checked.has(observer.key))) return commit(subresources);
      if (pass > MAX_VERIFICATION_PASSES) {
        throw new Error(
            "Collaborators' access kept changing while this was being checked. Please retry.");
      }
      let denied: string[];
      try {
        // Looked up for every observer even when one would do: a disconnected account is refused.
        // The lookup only reads, so one a deploy cut off is made once more, through a fresh stub.
        let observers = await Promise.all(audience.map(async observer => {
          let verifier = await retryOnDoReset(() => this.verifierFor(connection,
              this.host.wrapUserDo(
                  this.host.users.get(this.host.users.idFromName(observer.profileId))),
              observer.profileId, observer.accountId),
              this.host.logger.with({gatekeeperId, observerId: observer.observerId}));
          return {id: observer.observerId, verifier};
        }));
        denied = await this.#deniedObservers(connection, observers, subresources);
      } catch (error) {
        this.host.logger.warn("observer check refused an observation", {
          event: "observer.ledger.observation.refused", gatekeeperId, error,
        });
        throw new Error(OBSERVATION_REFUSED, {cause: error});
      }
      if (denied.length > 0) {
        for (let observerId of denied) {
          this.host.logger.warn("observer check refused an observation", {
            event: "observer.ledger.observation.refused", gatekeeperId, observerId,
          });
        }
        throw new Error(OBSERVATION_REFUSED);
      }
      checked = new Set(audience.map(observer => observer.key));
    }
  }

  // Refuses authorization through a removed connection, or one held back.
  #assertUsable(gatekeeperId: WorkpieceId): void {
    if (!this.#storage.gatekeepers.get(gatekeeperId)) {
      throw new Error("This connection has been removed from the workspace.");
    }
    this.host.assertGatekeeperUsable(gatekeeperId);
  }

  // #assertUsable(), and refuses an agent session whose executeCode invocation has ended.
  #assertLive(gatekeeperId: WorkpieceId, caller: GatekeeperCaller,
              executionId: string | undefined): void {
    this.#assertUsable(gatekeeperId);
    if (caller.from === "agent" &&
        (executionId === undefined || !this.host.isLiveExecution(caller.chatId, executionId))) {
      throw new Error(
          "This observation was blocked: the code execution its session belongs to has ended.");
    }
  }

  // Everyone who can see what `context` reads right now, counting only collaborators who hold a
  // live session, whatever their role (see LiveSessionScope): a "build" collaborator whose
  // sessions can open everything sees any read; anyone else, a workspace read (which every chat
  // and gadget includes) if they can open a live gadget, and a gadget's read if they can open a
  // gadget that reaches it. One without a session is checked against every requirement this read
  // records when they next open, so an offline collaborator's lapsed account cannot block the
  // read; what can reach them before then is listed under Known limitations in
  // docs/observers.md. An admission counts as a session from before it verifies, so a read either
  // checks it or commits before it rescopes.
  //
  // Observers without a choice for this connection have had no session holding anything whose
  // verification scope it entered since (every widening restarts the sessions holding what
  // widened), and their next admission checks everything. A collaborator whose gadgets don't
  // reach the connection usually has no choice and goes unchecked, as under the legacy protocol;
  // a choice left from an earlier binding, or another gadget, is still checked, which can only
  // refuse more.
  #audience(sharing: SharingManager, context: ObserverContext,
            gatekeeperId: WorkpieceId): ObservationRecipient[] {
    let live = this.host.liveCollaborators();
    if (live.size === 0) return [];
    let effective = sharing.computeEffectiveAccess();
    // Who can read a gadget's state is needed only for a "use" observer of a gadget's read, and
    // finding out walks every gadget's reach, so it is resolved at most once, on demand.
    let readers: WorkpieceId[] | undefined;
    let audience: ObservationRecipient[] = [];
    for (let [profileId, held] of live) {
      let access = effective.get(profileId);
      let observer = this.#storage.observers.get(profileId);
      let accountId = observer?.accountChoices[gatekeeperId]?.accountId;
      if (access === undefined || observer === undefined || accountId === undefined) continue;
      // The gadgets their sessions can open; null = everything.
      let scope = typeof held !== "string" ? held
          : access.role === "build" ? null : access.gadgetIds;
      if (scope !== null) {
        if (context.type === "chat") continue;
        // A snapshot sees no read. A gadget's read reaches whoever opens a gadget reaching it,
        // which also means they open a live one, as a workspace read asks.
        let reached = context.type === "workspace"
            ? scope.some(gadgetId => accessIncludesLiveGadget(access, gadgetId))
            : (readers ??= this.host.gadgetsReaching(context.gadgetId)).some(gadgetId =>
                scope.includes(gadgetId) && accessIncludesLiveGadget(access, gadgetId));
        if (!reached) continue;
      }
      let {observerId} = observer;
      audience.push({
        profileId, observerId, accountId,
        key: JSON.stringify([profileId, observerId, accountId]),
      });
    }
    return audience;
  }

  // ---------------------------------------------------------------------------------------
  // Admission

  /**
   * Everything a collaborator is verified against: `gatekeepers`, their verification scope, and
   * the deduplicated subresources recorded through each of them in the contexts `reach` names: a
   * "build" collaborator reaches every context; one opening a gadget, the workspace and the
   * gadgets it reaches (see OverseerImpl.#gadgetReach). Reads only the distinct requirement keys,
   * never the observations recorded under them. `gatekeepers` are live records, so nothing through
   * a connection since removed is read. The admin connection, which the Workshop verifies itself
   * (observerVerifierSource() is "kernel"), always requires the one ID its every read reports, so
   * only deployment admins are admitted to what reaches it, before it has read anything too.
   * Other connections with no requirements are left out of `requirements`.
   */
  observerScope(reach: "build" | Iterable<WorkpieceId>,
                gatekeepers: GatekeeperRecord[]): ObserverScope {
    let index = this.#storage.actions.byObserverRequirement;
    let contexts: (ObserverContext | ObserverContext["type"])[] = reach === "build"
        ? ["workspace", "chat", "gadget"]
        : ["workspace", ...Array.from(reach, gadgetId => ({type: "gadget" as const, gadgetId}))];
    let requirements = new Map<WorkpieceId, string[]>();
    for (let connection of gatekeepers) {
      let ids = new Set<string>(
          observerVerifierSource(connection) === "kernel" ? [GLOBAL_SUBRESOURCE_ID] : []);
      for (let context of contexts) {
        let prefix = observerRequirementPrefix(connection.id, context);
        for (let key of index.listKeys({prefix})) ids.add(observerRequirementSubresource(key));
      }
      if (ids.size > 0) requirements.set(connection.id, [...ids]);
    }
    return {gatekeepers, requirements};
  }

  /** The existing chats that recorded requirements through `gatekeeperId`. */
  chatsUsing(gatekeeperId: WorkpieceId): Pick<AiChatMetadata, "id" | "title">[] {
    let index = this.#storage.actions.byObserverRequirement;
    let recorded = (chatId: number) => {
      let prefix = observerRequirementPrefix(gatekeeperId, {type: "chat", chatId});
      for (let _ of index.listKeys({prefix, limit: 1})) return true;
      return false;
    };
    // Listed up front: each probe lists the index, which would end this listing.
    return Array.from(this.#storage.chatMeta.list())
        .filter(({id}) => recorded(id))
        .map(({id, title}) => ({id, title}));
  }

  /**
   * The connections through which any of `gadgetIds` recorded requirements. A gadget's state may
   * hold what it read through one whether or not it still binds it, so whoever opens it is
   * verified against these too. `onProducer`, if given, hears every (gadget, connection) pair
   * found, at the cost of probing every gadget rather than stopping at a connection's first.
   */
  gadgetProducers(gadgetIds: Iterable<WorkpieceId>,
                  onProducer?: (gadgetId: WorkpieceId, gatekeeperId: WorkpieceId) => void)
      : WorkpieceId[] {
    let index = this.#storage.actions.byObserverRequirement;
    let contexts = Array.from(gadgetIds, gadgetId => ({type: "gadget" as const, gadgetId}));
    let recorded = (prefix: string) => {
      for (let _ of index.listKeys({prefix, limit: 1})) return true;
      return false;
    };
    // Listed up front: each probe lists the index, which would end this listing.
    return Array.from(this.#storage.gatekeepers.list())
        .filter(connection => {
          if (!onProducer) {
            return contexts.some(
                context => recorded(observerRequirementPrefix(connection.id, context)));
          }
          let found = false;
          for (let context of contexts) {
            if (!recorded(observerRequirementPrefix(connection.id, context))) continue;
            onProducer(context.gadgetId, connection.id);
            found = true;
          }
          return found;
        })
        .map(connection => connection.id);
  }

  // ---------------------------------------------------------------------------------------
  // Background reads

  /**
   * The subresources recorded through `gatekeeperId` after action `verifiedThrough`, up to action
   * `target`, that admission has not checked: those of each observation with `subresources`
   * through it, but for a requirement key also recorded at or before `verifiedThrough`. Reads
   * action records BACKGROUND_PAGE_SIZE at a time until it holds MAX_SUBRESOURCES or more (one
   * observation can add up to as many again) or has read MAX_BACKGROUND_PAGES pages, or
   * `maxPages` if fewer, returning in `through` the last id it read when that stops it short of
   * `target`, to call again from there, and in `pages` how many it read.
   */
  requirementsSince(gatekeeperId: WorkpieceId, verifiedThrough: number, target: number,
                    maxPages: number)
      : {subresources: string[], through: number, pages: number} {
    maxPages = Math.min(maxPages, MAX_BACKGROUND_PAGES);
    let index = this.#storage.actions.byObserverRequirement;
    let subresources = new Set<string>();
    // Requirement keys found recorded at or before the watermark, each looked up once.
    let checked = new Set<string>();
    let readThrough = verifiedThrough;
    let pages = 0;
    for (; readThrough < target; pages++) {
      if (pages >= maxPages) return {subresources: [...subresources], through: readThrough, pages};
      // Keys listed up front, as each probe of the index would end the listing; records read one
      // at a time, as one can hold up to 500,000 characters of IDs.
      let page = Array.from(this.#storage.actions.listKeys(
          {start: readThrough + 1, end: target + 1, limit: BACKGROUND_PAGE_SIZE}));
      for (let key of page) {
        // Stopped short before this record, which the next call reads first.
        if (subresources.size >= MAX_SUBRESOURCES) {
          return {subresources: [...subresources], through: readThrough, pages: pages + 1};
        }
        // listKeys() gives the stored form, which get() takes for a numeric key (see Collection).
        let record = this.#storage.actions.get(key as never);
        if (!record) continue;
        readThrough = record.id;
        if (record.type !== "observation" || record.gatekeeperId !== gatekeeperId) continue;
        let context = observerContextOf(record.caller);
        if (!record.description.subresources || !context) continue;
        for (let id of record.description.subresources) {
          if (subresources.has(id)) continue;
          let key = observerRequirementKey(gatekeeperId, context, id);
          if (checked.has(key)) continue;
          // The index's primary keys alone: reading the record could load 10,000 IDs per key.
          let earlier = index.listPrimaryKeys(key, {end: verifiedThrough + 1, limit: 1});
          if ([...earlier].length > 0) {
            checked.add(key);
            continue;
          }
          subresources.add(id);
        }
      }
      if (page.length < BACKGROUND_PAGE_SIZE) readThrough = target;
    }
    return {subresources: [...subresources], through: target, pages};
  }

  /**
   * Whether the account `verifier` stands for can read `subresources` through `connection`, asking
   * the connection about observer `observerId`. Throws, deciding nothing, if the connection fails
   * to answer or answers malformed, or has no verifyObserverAccess().
   */
  async allowsAccess(verifier: Fetcher<GatekeeperUserVerifier>, observerId: string,
                     connection: GatekeeperRecord, subresources: string[]): Promise<boolean> {
    let denied = await this.#deniedObservers(
        connection, [{id: observerId, verifier}], subresources);
    return denied.length === 0;
  }

  // Asks the connection's verifyObserverAccess() about `subresources` for `observers`, one call at
  // a time, each carrying at most CHECK_OBSERVER_BATCH_SIZE observers and MAX_SUBRESOURCES IDs.
  // Returns the IDs of the observers denied by the first call that denies anyone. Throws if the
  // gatekeeper fails to answer or answers malformed. The check only reads, so a call whose
  // connection was lost (the facet reset by a deploy, say) is made once more, on a fresh facet that
  // the remaining calls then use.
  async #deniedObservers(connection: GatekeeperRecord, observers: ObserverVerifier[],
                         subresources: string[]): Promise<string[]> {
    let log = this.host.logger.with({gatekeeperId: connection.id});
    let facet = await this.host.getGatekeeperFacet(connection.id) as LedgerGatekeeper;
    for (let i = 0; i < subresources.length; i += MAX_SUBRESOURCES) {
      let batch = subresources.slice(i, i + MAX_SUBRESOURCES);
      for (let j = 0; j < observers.length; j += CHECK_OBSERVER_BATCH_SIZE) {
        let asked = observers.slice(j, j + CHECK_OBSERVER_BATCH_SIZE);
        let attempts = 0;
        let denied = await retryOnDoReset(async () => {
          if (attempts++ > 0) {
            facet = await this.host.getGatekeeperFacet(connection.id) as LedgerGatekeeper;
          }
          return askGatekeeper(facet, asked, batch);
        }, log, {
          message: "recovered from a lost connection to check observer access",
          event: "gatekeeper.observer.verify_access.recovered",
        });
        if (denied.length > 0) return denied;
      }
    }
    return [];
  }
}

// One verifyObserverAccess() call, returning the IDs of the observers it denied: every one its
// answer omits. A failed call or malformed answer throws, which denies every observer in it.
async function askGatekeeper(facet: LedgerGatekeeper, observers: ObserverVerifier[],
                             subresources: string[]): Promise<string[]> {
  let result: unknown = await facet.verifyObserverAccess(observers, subresources);
  let allowed = typeof result === "object" && result !== null && "allowedObserverIds" in result
      ? result.allowedObserverIds : undefined;
  if (!Array.isArray(allowed)) throw new Error("This service returned an invalid access check.");
  let asked = new Set(observers.map(observer => observer.id));
  let granted = new Set<string>();
  // for...of visits a sparse array's holes as undefined, so they are malformed too.
  for (let id of allowed) {
    if (typeof id !== "string" || !asked.has(id)) {
      throw new Error("This service returned an invalid access check.");
    }
    granted.add(id);
  }
  return [...asked].filter(id => !granted.has(id));
}
