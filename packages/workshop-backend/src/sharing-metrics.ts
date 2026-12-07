// A workspace's `sharing/v1` metrics (see @gadgets/observability/metrics): how collaborators fare
// opening what is shared with them, and the reads sharing holds back. The Overseer reports each
// open's progress through SharingOpen as it goes; everything its points say -- the reason for a
// refusal, the counts, the failed connections -- is worked out here once the open ends. Recording
// is best-effort: nothing here can change how an open ends.

import {
  recordSharing, type SharingCaller, type SharingCause, type SharingGrant, type SharingMetricInput,
  type SharingReason, type SharingSource, type SharingStage,
} from "@gadgets/observability/metrics";
import {
  ACCESS_CONFIRMATION_ERROR_CODES, OPEN_WORKSPACE_ERROR_CODES, SNAPSHOT_SHARING_ERROR_CODES,
  getAccessConfirmationErrorCode, getOpenWorkspaceErrorCode, getSnapshotSharingErrorCode,
} from "@gadgets/workshop-shared/api";
import type { ObserverScope } from "./observer-ledger";
import { createWorkshopLogger } from "./observability";
import type { UnredeemedShareKey } from "./sharing";
import {
  connectionVendorId, type GatekeeperRecord, type OverseerStorage,
} from "./storage-schema/overseer-storage";

const logger = createWorkshopLogger("workshop.sharing-metrics");

// Most `connection.failed` points one open writes, after its `open` point: Analytics Engine takes
// 250 points per invocation, shared with everything else the invocation records.
const MAX_FAILURE_POINTS = 32;

/** What SharingMetrics reads of its workspace (OverseerImpl). */
export interface SharingMetricsHost {
  readonly ctx: {readonly id: {toString(): string}};
  readonly ownerId?: string;
  readonly storage: {readonly gatekeepers: Pick<OverseerStorage["gatekeepers"], "get">};
  readonly users: Pick<DurableObjectNamespace, "idFromName">;
}

type SharingEvent = Omit<SharingMetricInput, "ownerId" | "workspaceId">;

/** The step of observer verification at which a connection failed. */
export type VerificationFailureCause = Extract<SharingCause, "account_gone" | "account_invalid" |
    "add_observer_threw" | "requirements_denied" | "requirements_check_failed">;

/** What withheld a collaborator's background reads. */
export type WithheldCause = Extract<SharingCause, "background_check" | "admission" | "unreached">;

/** Records a workspace's `sharing/v1` events. */
export class SharingMetrics {
  constructor(private host: SharingMetricsHost) {}

  /**
   * Begins an open of `grant` by user `actorId` (a hex User DO id), recorded once it ends (see
   * SharingOpen.track()) unless `actorId` turns out to be the workspace's owner.
   */
  open(actorId: string, grant: SharingGrant,
       details: {source?: SharingSource, gadgetId?: number} = {}): SharingOpen {
    return new SharingOpen(this, actorId, grant, details);
  }

  /** Records that background reads through connection `gatekeeperId` were withheld. */
  withheld(profileId: string, gatekeeperId: number, cause: WithheldCause): void {
    bestEffort(() => {
      let connection = this.host.storage.gatekeepers.get(gatekeeperId);
      this.record({
        eventType: "background.withheld", cause, actorId: this.actorOf(profileId),
        ...(connection && connectionFields(connection)),
      });
    });
  }

  /** Records that `connection` refused a read by `caller`, `deniedObservers` of its audience denied. */
  observationRefused(caller: SharingCaller, connection: GatekeeperRecord, deniedObservers: number,
                     cause: Extract<SharingCause, "denied" | "check_error">): void {
    bestEffort(() => this.record({
      eventType: "observation.refused", cause, caller, deniedObservers,
      ...connectionFields(connection),
    }));
  }

  /** The hex User DO id of `profileId`. */
  actorOf(profileId: string): string {
    return this.host.users.idFromName(profileId).toString();
  }

  get ownerId(): string | undefined {
    return this.host.ownerId;
  }

  record(event: SharingEvent): void {
    recordSharing({...event, ownerId: this.host.ownerId, workspaceId: this.host.ctx.id.toString()});
  }
}

// Runs `collect`, logging rather than throwing what it throws.
function bestEffort(collect: () => void): void {
  try {
    collect();
  } catch (error) {
    logger.warn("failed to record a sharing metric", {event: "sharing.metrics.failed", error});
  }
}

type ConnectionFailure = {connection: GatekeeperRecord, cause: VerificationFailureCause};

/**
 * One open in progress: of a workspace, a gadget or a snapshot. Its steps report what they reach
 * (`stage`, `grant`, refuse(), and for observer verification scoping(), scoped(), prompted() and
 * failedPass()); track() records it when it ends.
 */
export class SharingOpen {
  /** How far the open has got. */
  stage: SharingStage;
  #startedAt = Date.now();
  #reason?: SharingReason;
  #scope?: ObserverScope;
  #prompts = 0;
  // Each verification pass the open acted on that had failures, in order; all but the last were
  // put to the collaborator again (see prompted()).
  #failedPasses: ConnectionFailure[][] = [];
  // Whether the last failed pass was put to the collaborator again.
  #reprompted = false;

  constructor(private metrics: SharingMetrics, private actorId: string, public grant: SharingGrant,
              private details: {source?: SharingSource, gadgetId?: number}) {
    this.stage = grant === "workspace" ? "lookup" : "access";
  }

  /**
   * Runs `body`, the open, then records how it ended: refused if it threw or called refuse(),
   * admitted otherwise.
   */
  async track<T>(body: () => Promise<T>): Promise<T> {
    let result: T;
    try {
      result = await body();
    } catch (error) {
      this.#end({error});
      throw error;
    }
    this.#end(this.#reason ? {error: undefined} : undefined);
    return result;
  }

  /** Marks the open refused for `reason`, as one that returns or throws an uncoded error. */
  refuse(reason: SharingReason): void {
    this.#reason = reason;
  }

  /** Marks the open refused for lacking access; `unredeemed` is why its share key granted none. */
  refuseAccess(unredeemed: UnredeemedShareKey | undefined): void {
    this.#reason = unredeemed === "unknown" ? "key_unknown"
        : unredeemed === "revoked" ? "link_revoked"
        : unredeemed === "unshareable" ? "grant_gone"
        : "access_denied";
  }

  /** Observer verification is selecting what to verify. */
  scoping(): void {
    this.stage = "scope";
  }

  /** Observer verification will verify `scope`. */
  scoped(scope: ObserverScope): void {
    this.stage = "verify";
    this.#scope = scope;
  }

  /** The collaborator was asked to choose accounts. */
  prompted(): void {
    this.#prompts++;
    if (this.#failedPasses.length > 0) this.#reprompted = true;
  }

  /** A pass the open acted on failed `failures` of `connections`, by connection id. */
  failedPass(connections: readonly GatekeeperRecord[],
             failures: ReadonlyMap<number, {cause: VerificationFailureCause}>): void {
    this.#failedPasses.push(connections.flatMap(connection => {
      let failure = failures.get(connection.id);
      return failure ? [{connection, cause: failure.cause}] : [];
    }));
    this.#reprompted = false;
  }

  #end(refusal?: {error: unknown}): void {
    bestEffort(() => {
      if (this.actorId === this.metrics.ownerId) return;
      let base = {actorId: this.actorId, grant: this.grant, gadgetId: this.details.gadgetId};
      let gatekeepers = this.#scope?.gatekeepers ?? [];
      let ambientInScope = gatekeepers.filter(gk => gk.creationSpec?.type === "ambient").length;
      let requirements = 0;
      for (let ids of this.#scope?.requirements.values() ?? []) requirements += ids.length;
      // The last failed pass, unless it was put to the collaborator again: the one that ended
      // verification. Every earlier one was put to them again.
      let terminal = this.#reprompted ? undefined : this.#failedPasses.at(-1);
      this.metrics.record({
        ...base, eventType: "open", source: this.details.source, stage: this.stage,
        outcome: refusal ? "refused" : "admitted",
        reason: refusal ? this.#reason ?? this.#refusalReason(refusal.error, !!terminal) : undefined,
        durationMs: Date.now() - this.#startedAt,
        connectionsInScope: gatekeepers.length - ambientInScope, ambientInScope, requirements,
        prompts: this.#prompts, reprompts: this.#failedPasses.length - (terminal ? 1 : 0),
        failedConnections: terminal?.length ?? 0,
      });

      let written = 0;
      for (let [index, pass] of this.#failedPasses.entries()) {
        for (let {connection, cause} of pass) {
          if (written++ >= MAX_FAILURE_POINTS) return;
          this.metrics.record({
            ...base, eventType: "connection.failed", cause,
            pass: index > 0 ? "reprompt" : "initial",
            disposition: pass === terminal ? "refused" : "reprompted",
            ...connectionFields(connection),
          });
        }
      }
    });
  }

  // Why the open was refused with `error`: its code says, or else how far it got. `failedLast` is
  // whether verification ended on a pass with failures.
  #refusalReason(error: unknown, failedLast: boolean): SharingReason {
    switch (getOpenWorkspaceErrorCode(error)) {
      case OPEN_WORKSPACE_ERROR_CODES.workspaceNotFound: return "not_found";
      case OPEN_WORKSPACE_ERROR_CODES.workspaceAccessDenied: return "access_denied";
      case OPEN_WORKSPACE_ERROR_CODES.shareLinksDisabled: return "share_links_disabled";
    }
    switch (getAccessConfirmationErrorCode(error)) {
      case ACCESS_CONFIRMATION_ERROR_CODES.cancelled: return "cancelled";
      case ACCESS_CONFIRMATION_ERROR_CODES.notAsked: return "not_asked";
      case ACCESS_CONFIRMATION_ERROR_CODES.disconnected: return "disconnected";
    }
    if (getSnapshotSharingErrorCode(error) === SNAPSHOT_SHARING_ERROR_CODES.disabled) {
      return "snapshots_disabled";
    }
    // Selecting what to verify fails only for a legacy connection (see #inScopeGatekeepers), and
    // a pass whose failures are not put to the collaborator again refuses the open.
    if (this.stage === "scope") return "legacy_connection";
    if (this.stage === "verify" && failedLast) return "verify_failed";
    return "error";
  }
}

/**
 * How a `sharing/v1` point names a connection: its vendor, and its resource type (the stable
 * vendor-scoped id, e.g. `drive-folder`), `ambient` for an auto-provided singleton, or `legacy`
 * for a record naming none.
 */
function connectionFields(record: GatekeeperRecord)
    : {vendorId: string | undefined, resourceType: string} {
  let spec = record.creationSpec;
  return {
    vendorId: connectionVendorId(record),
    resourceType: spec?.type === "gatekeeper" ? spec.resourceTypeId ?? "legacy"
        : spec?.type ?? "legacy",
  };
}
