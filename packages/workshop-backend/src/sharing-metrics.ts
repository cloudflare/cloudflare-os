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
  /**
   * Its stored owner, not OverseerImpl.ownerId, which deletion clears while the owner may still
   * try to open it.
   */
  readonly storage: {readonly ownerId: {get(): string | undefined}};
}

/** The step of observer verification at which a connection failed. */
export type VerificationFailureCause = SharingCause;

type ConnectionFailure = {
  connection: GatekeeperRecord, cause: VerificationFailureCause, failing: boolean,
};

/**
 * One open in progress, by user `actorId` (a hex User DO id): of a workspace, a gadget or a
 * snapshot. Its steps report what they reach (`stage`, `grant`, refuse(), and for observer
 * verification scoping(), scoped() and verifiedPass()); track() records it when it ends, unless
 * `actorId` turns out to be the workspace's owner, with a `connection.failed` point for each
 * connection that failed one of its passes: `refused` if it still failed when the open was
 * refused, `repaired` if not.
 */
export class SharingOpen {
  /** How far the open has got. */
  stage: SharingStage;
  #startedAt = Date.now();
  #reason?: SharingReason;
  // The connections, not ambient ones, that observer verification last set out to verify.
  #connectionsInScope = 0;
  // Each connection that failed a verification pass the open acted on, by id: the cause of its
  // latest failure, and whether it failed the latest pass (see verifiedPass()).
  #failures = new Map<number, ConnectionFailure>();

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

  /**
   * A verification pass the open acted on ended, failing `failures` of `connections`, by
   * connection id: none if it passed.
   */
  verifiedPass(connections: readonly GatekeeperRecord[],
               failures: ReadonlyMap<number, {cause: VerificationFailureCause}>): void {
    for (let failure of this.#failures.values()) failure.failing = false;
    for (let connection of connections) {
      let failure = failures.get(connection.id);
      if (failure) {
        this.#failures.set(connection.id, {connection, cause: failure.cause, failing: true});
      }
    }
  }

  // Records the open, refused with `refusal` if given. Logs rather than throws what that throws.
  #end(refusal?: {error: unknown}): void {
    try {
      if (this.actorId === this.host.storage.ownerId.get()) return;
      let reason = refusal ? this.#reason ?? this.#refusalReason(refusal.error) : undefined;
      this.#record({
        eventType: "open", source: this.details.source, stage: this.stage,
        outcome: refusal ? "refused" : "admitted", reason,
        durationMs: Date.now() - this.#startedAt,
        connectionsInScope: this.#connectionsInScope,
      });
      // A connection still failing refused the open, unless something else the open could not
      // classify ended it first: then its failure is stale, and is left out. Those that refused
      // it come first, taking the cap's slots before the rest.
      let failures = [...this.#failures.values()]
          .filter(failure => !failure.failing || reason !== "error")
          .toSorted((a, b) => Number(b.failing) - Number(a.failing));
      for (let {connection, cause, failing} of failures.slice(0, MAX_FAILURE_POINTS)) {
        this.#record({
          eventType: "connection.failed", cause, disposition: failing ? "refused" : "repaired",
          ...connectionFields(connection),
        });
      }
    } catch (error) {
      logger.warn("failed to record a sharing metric", {event: "sharing.metrics.failed", error});
    }
  }

  #record(event: Omit<SharingMetricInput,
      "actorId" | "ownerId" | "workspaceId" | "grant" | "gadgetId">): void {
    recordSharing({
      ...event, actorId: this.actorId, ownerId: this.host.storage.ownerId.get(),
      workspaceId: this.host.ctx.id.toString(), grant: this.grant, gadgetId: this.details.gadgetId,
    });
  }

  // Why the open was refused with `error`: its code says, or else how far it got.
  #refusalReason(error: unknown): SharingReason {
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
    // Selecting what to verify fails only for a legacy connection (see #inScopeGatekeepers). A
    // refusal over failed verification is marked where it is thrown (see refuse()).
    if (this.stage === "scope") return "legacy_connection";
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
