// The `sharing/v1` metrics of a workspace's opens (see @gadgets/observability/metrics): how
// collaborators fare opening what is shared with them. The Overseer reports each open's progress
// through SharingOpen as it goes; everything its points say -- the reason for a refusal, the
// counts, the failed connections -- is worked out here once the open ends. Recording is
// best-effort: nothing here can change how an open ends.

import {
  recordSharing, type SharingCause, type SharingGrant, type SharingMetricInput, type SharingReason,
  type SharingSource, type SharingStage,
} from "@gadgets/observability/metrics";
import {
  ACCESS_CONFIRMATION_ERROR_CODES, OPEN_WORKSPACE_ERROR_CODES, SNAPSHOT_SHARING_ERROR_CODES,
  getAccessConfirmationErrorCode, getOpenWorkspaceErrorCode, getSnapshotSharingErrorCode,
} from "@gadgets/workshop-shared/api";
import type { ObserverScope } from "./observer-ledger";
import { createWorkshopLogger } from "./observability";
import type { UnredeemedShareKey } from "./sharing";
import { connectionVendorId, type GatekeeperRecord } from "./storage-schema/overseer-storage";

const logger = createWorkshopLogger("workshop.sharing-metrics");

// Most `connection.failed` points one open writes, after its `open` point: Analytics Engine takes
// 250 points per invocation, shared with everything else the invocation records.
const MAX_FAILURE_POINTS = 32;

/** The workspace an open is of (OverseerImpl). */
export interface SharingOpenHost {
  readonly ctx: {readonly id: {toString(): string}};
  readonly ownerId?: string;
}

/** The step of observer verification at which a connection failed. */
export type VerificationFailureCause = SharingCause;

type ConnectionFailure = {connection: GatekeeperRecord, cause: VerificationFailureCause};

/**
 * One open in progress, by user `actorId` (a hex User DO id): of a workspace, a gadget or a
 * snapshot. Its steps report what they reach (`stage`, `grant`, refuse(), and for observer
 * verification scoping(), scoped(), prompted() and failedPass()); track() records it when it
 * ends, unless `actorId` turns out to be the workspace's owner.
 */
export class SharingOpen {
  /** How far the open has got. */
  stage: SharingStage;
  #startedAt = Date.now();
  #reason?: SharingReason;
  // The connections, not ambient ones, that observer verification last set out to verify.
  #connectionsInScope = 0;
  // Each verification pass the open acted on that had failures, in order; all but the last were
  // put to the collaborator again (see prompted()).
  #failedPasses: ConnectionFailure[][] = [];
  // Whether the last failed pass was put to the collaborator again.
  #reprompted = false;

  constructor(private host: SharingOpenHost, private actorId: string, public grant: SharingGrant,
              private details: {source?: SharingSource, gadgetId?: number} = {}) {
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
    this.#connectionsInScope =
        scope.gatekeepers.filter(gk => gk.creationSpec?.type !== "ambient").length;
  }

  /** The collaborator was asked to choose accounts. */
  prompted(): void {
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

  // Records the open, refused with `refusal` if given. Logs rather than throws what that throws.
  #end(refusal?: {error: unknown}): void {
    try {
      if (this.actorId === this.host.ownerId) return;
      // The last failed pass, unless it was put to the collaborator again: the one that ended
      // verification. Every earlier one was put to them again.
      let terminal = this.#reprompted ? undefined : this.#failedPasses.at(-1);
      this.#record({
        eventType: "open", source: this.details.source, stage: this.stage,
        outcome: refusal ? "refused" : "admitted",
        reason: refusal ? this.#reason ?? this.#refusalReason(refusal.error, !!terminal) : undefined,
        durationMs: Date.now() - this.#startedAt,
        connectionsInScope: this.#connectionsInScope,
        reprompts: this.#failedPasses.length - (terminal ? 1 : 0),
      });

      let written = 0;
      for (let [index, pass] of this.#failedPasses.entries()) {
        for (let {connection, cause} of pass) {
          if (written++ >= MAX_FAILURE_POINTS) return;
          this.#record({
            eventType: "connection.failed", cause, pass: index > 0 ? "reprompt" : "initial",
            disposition: pass === terminal ? "refused" : "reprompted",
            ...connectionFields(connection),
          });
        }
      }
    } catch (error) {
      logger.warn("failed to record a sharing metric", {event: "sharing.metrics.failed", error});
    }
  }

  #record(event: Omit<SharingMetricInput,
      "actorId" | "ownerId" | "workspaceId" | "grant" | "gadgetId">): void {
    recordSharing({
      ...event, actorId: this.actorId, ownerId: this.host.ownerId,
      workspaceId: this.host.ctx.id.toString(), grant: this.grant, gadgetId: this.details.gadgetId,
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
