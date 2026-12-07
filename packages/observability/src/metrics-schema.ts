// The column layout of the Gadgets metrics dataset. Deliberately import-free (not even
// `cloudflare:workers`), so dashboards-as-code can resolve column names from this file rather
// than hardcoding `blobN`/`doubleN`.

/** Name of the Workers Analytics Engine dataset every Gadgets metric point is written to. */
export const METRIC_DATASET = "gadgets_metrics_v1";

type SlotNumber =
    1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 15 | 16 | 17 | 18 | 19 | 20;

/** A Workers Analytics Engine string column. */
export type BlobSlot = `blob${SlotNumber}`;

/** A Workers Analytics Engine numeric column. */
export type DoubleSlot = `double${SlotNumber}`;

/**
 * Columns shared by every metric family. blob1 discriminates the family and its version, so
 * families can share one dataset and still be decoded unambiguously.
 */
export const COMMON_SLOTS = {
  discriminator: "blob1",
  eventType: "blob2",
  scope: "blob3",
  actorId: "blob4",
  ownerId: "blob5",
  workspaceId: "blob6",
  outcome: "blob7",
  durationMs: "double1",
  present: "double2",
} as const satisfies Record<string, BlobSlot | DoubleSlot>;

/** Family-specific columns of `activity/v1`, after the common ones. blob10..20 are reserved. */
export const ACTIVITY_V1_SLOTS = {
  detail: "blob8",
  gadgetRef: "blob9",
} as const satisfies Record<string, BlobSlot>;

/** The blob1 value of every `activity/v1` point. */
export const ACTIVITY_V1_DISCRIMINATOR = "activity/v1";

/** Every event type an `activity/v1` point can carry in its `eventType` column. */
export const ACTIVITY_EVENT_TYPES = [
  "account.created",
  "user.authenticated",
  "workspace.created",
  "workspace.opened",
  "workspace.deleted",
  "workspace.interaction",
  "gadget.created",
  "gadget.proposed",
  "connection.created",
  "connection.removed",
  "blueprint.created",
  "blueprint.imported",
] as const;

/** A product activity event recorded as `activity/v1`. */
export type ActivityEventType = (typeof ACTIVITY_EVENT_TYPES)[number];

/**
 * The entities an event is copied to, one point each. The actor copy is canonical: every event
 * has exactly one, so count events there. The owner and workspace copies exist only so
 * per-entity queries (one workspace's history) read their own index.
 */
export const METRIC_SCOPES = ["actor", "owner", "workspace"] as const;

/** The entity a metric point is indexed under. */
export type MetricScope = (typeof METRIC_SCOPES)[number];

/**
 * The actor ref of an event no user performed, so that it still has its canonical actor copy.
 * Exclude it from distinct-user counts.
 */
export const UNATTRIBUTED_ACTOR = "sys_unattributed";

/**
 * The index of an `activity/v1` point: `activity|<scope>|<entityRef>`. Omit `entityRef` to get
 * the prefix shared by a scope's points.
 */
export function activityIndex(scope: MetricScope, entityRef?: string): string {
  return entityRef === undefined ? `activity|${scope}` : `activity|${scope}|${entityRef}`;
}

/**
 * Family-specific columns of `subservice/v1`, after the common ones: the calls a deployment makes
 * to the services behind it. Every string column holds a closed word, never anything of a user's.
 */
export const SUBSERVICE_V1_SLOTS = {
  /** The recording logger's `component`. */
  source: "blob8",
  /** The service called, from a closed set. */
  service: "blob9",
  /** What was asked of it, a literal. */
  operation: "blob10",
  /** A closed word for why it did not succeed, or `""`. */
  reason: "blob11",
  /** An operation's own qualifier, or `""`. */
  detail: "blob12",
  /** 0 when there is none. */
  httpStatus: "double3",
  /** The service's numeric error code, 0 when there is none. */
  providerCode: "double4",
  /** How many identical calls the point stands for. */
  calls: "double5",
  /** Payload bytes sent, summed over `calls`. */
  bytes: "double6",
} as const satisfies Record<string, BlobSlot | DoubleSlot>;

/** The blob1 value of every `subservice/v1` point. */
export const SUBSERVICE_V1_DISCRIMINATOR = "subservice/v1";

/** Every event type a `subservice/v1` point can carry in its `eventType` column. */
export const SUBSERVICE_EVENT_TYPES = ["call", "release"] as const;

/** What a `subservice/v1` point counts: a call made, or something a service held being let go. */
export type SubserviceEventType = (typeof SUBSERVICE_EVENT_TYPES)[number];

/** Every outcome of a `subservice/v1` point. `refused` is declined for rate or capacity. */
export const SUBSERVICE_OUTCOMES = ["success", "refused", "error"] as const;

/** How a call recorded as `subservice/v1` ended. */
export type SubserviceOutcome = (typeof SUBSERVICE_OUTCOMES)[number];

/**
 * The index of a `subservice/v1` point: `subservice|<service>|<operation>|<outcome>`, or as much
 * of it as is given, which is the prefix shared by those points. Analytics Engine samples rows
 * by index, so each kind of call has an index of its own: a rare kind (a PDF opened again) is
 * then not sampled away among a frequent one of the same service.
 */
export function subserviceIndex(service?: string, operation?: string, outcome?: string): string {
  let index = "subservice";
  for (const part of [service, operation, outcome]) {
    if (part === undefined) break;
    index += `|${part}`;
  }
  return index;
}

/**
 * Family-specific columns of `sharing/v1`, after the common ones: how collaborators fare opening
 * what is shared with them, and the reads sharing holds back. Every string column holds a closed
 * word, never anything of a user's; a column an event does not use is `""`, a count 0.
 */
export const SHARING_V1_SLOTS = {
  /** What an `open` was for, from `SHARING_GRANTS`. */
  grant: "blob8",
  /** How a workspace `open` came, from `SHARING_SOURCES`. */
  source: "blob9",
  /** How far an `open` got before it was admitted or refused, from `SHARING_STAGES`. */
  stage: "blob10",
  /** Why an `open` was refused, from `SHARING_REASONS`. */
  reason: "blob11",
  /** `ws_<workspace>/<gadget>` for the gadget an `open` was for. */
  gadgetRef: "blob12",
  /** The connection's vendor. */
  vendorId: "blob13",
  /**
   * The connection's vendor-scoped resource type (`SupportedResource.id`, e.g. `drive-folder`),
   * `ambient` for an auto-provided singleton, or `legacy` for a record that names no type.
   */
  resourceType: "blob14",
  /** Why a connection failed, background reads were withheld or a read refused: `SHARING_CAUSES`. */
  cause: "blob15",
  /** Which account prompt of its open a connection failed in: `SHARING_PASSES`. */
  pass: "blob16",
  /** What a connection's failure led to, from `SHARING_DISPOSITIONS`. */
  disposition: "blob17",
  /** What made a refused read, from `SHARING_CALLERS`. */
  caller: "blob18",
  /** The connections the open had to verify the collaborator against, not ambient ones. */
  connectionsInScope: "double3",
  /** The ambient connections the open had to verify the collaborator against. */
  ambientInScope: "double4",
  /** The subresource IDs earlier reads recorded through the connections in scope. */
  requirements: "double5",
  /** How many times the open asked the collaborator to choose accounts. */
  prompts: "double6",
  /** How many of those asked again about connections that had just failed. */
  reprompts: "double7",
  /** The connections that failed in the open's last verification pass. */
  failedConnections: "double8",
  /** The collaborators a refused read was refused for. */
  deniedObservers: "double9",
} as const satisfies Record<string, BlobSlot | DoubleSlot>;

/** The blob1 value of every `sharing/v1` point. */
export const SHARING_V1_DISCRIMINATOR = "sharing/v1";

/**
 * Every event type a `sharing/v1` point can carry in its `eventType` column:
 *
 * - `open`: one attempt by someone other than its owner to open a workspace, or a use
 *   collaborator's attempt to open one of its gadgets, admitted or refused.
 * - `connection.failed`: a connection whose verification failed in an open's pass.
 * - `background.withheld`: a collaborator's chat state withheld for a connection, until they open
 *   the workspace again.
 * - `observation.refused`: a read refused because a collaborator's access to it was not confirmed.
 */
export const SHARING_EVENT_TYPES = [
  "open",
  "connection.failed",
  "background.withheld",
  "observation.refused",
] as const;

/** A sharing event recorded as `sharing/v1`. */
export type SharingEventType = (typeof SHARING_EVENT_TYPES)[number];

/** How an `open` ended. */
export const SHARING_OUTCOMES = ["admitted", "refused"] as const;

/** How a `sharing/v1` `open` ended. */
export type SharingOutcome = (typeof SHARING_OUTCOMES)[number];

/**
 * What an `open` was for: the workspace, for a build collaborator or anyone refused before their
 * access was known; a use collaborator's `shell` of it, which verifies nothing; a live `gadget`;
 * or a gadget's `snapshot`, which verifies nothing either.
 */
export const SHARING_GRANTS = ["workspace", "shell", "gadget", "snapshot"] as const;

/** What a `sharing/v1` `open` was for. */
export type SharingGrant = (typeof SHARING_GRANTS)[number];

/** Whether a workspace `open` redeemed a share link's key. */
export const SHARING_SOURCES = ["share_key", "direct"] as const;

/** How a `sharing/v1` workspace `open` came. */
export type SharingSource = (typeof SHARING_SOURCES)[number];

/**
 * How far an `open` got: finding the workspace, redeeming a share key, resolving the opener's
 * access, selecting the connections to verify, and verifying them.
 */
export const SHARING_STAGES = ["lookup", "redeem", "access", "scope", "verify"] as const;

/** How far a `sharing/v1` `open` got. */
export type SharingStage = (typeof SHARING_STAGES)[number];

/** Why an `open` was refused. The observability README describes each. */
export const SHARING_REASONS = [
  "not_found",
  "share_links_disabled",
  "key_unknown",
  "link_revoked",
  "grant_gone",
  "access_denied",
  "no_gadget_access",
  "view_only",
  "snapshots_disabled",
  "legacy_connection",
  "not_asked",
  "cancelled",
  "disconnected",
  "verify_failed",
  "error",
] as const;

/** Why a `sharing/v1` `open` was refused. */
export type SharingReason = (typeof SHARING_REASONS)[number];

/** Why a connection failed, a background read was withheld, or a read was refused. */
export const SHARING_CAUSES = [
  "account_gone",
  "account_invalid",
  "add_observer_threw",
  "requirements_denied",
  "requirements_check_failed",
  "background_check",
  "admission",
  "unreached",
  "denied",
  "check_error",
] as const;

/** Why a `sharing/v1` connection failed, background read was withheld or read was refused. */
export type SharingCause = (typeof SHARING_CAUSES)[number];

/** Whether a connection failed before any repair, or after the open asked again. */
export const SHARING_PASSES = ["initial", "reprompt"] as const;

/** Which account prompt of its open a `sharing/v1` connection failure belongs to. */
export type SharingPass = (typeof SHARING_PASSES)[number];

/** Whether a connection's failure was put to the collaborator again, or refused the open. */
export const SHARING_DISPOSITIONS = ["reprompted", "refused"] as const;

/** What a `sharing/v1` `connection.failed` led to. */
export type SharingDisposition = (typeof SHARING_DISPOSITIONS)[number];

/** What made a refused read: `GatekeeperCaller.from`. */
export const SHARING_CALLERS = ["agent", "gadget", "user", "hook"] as const;

/** What made a `sharing/v1` `observation.refused` read. */
export type SharingCaller = (typeof SHARING_CALLERS)[number];

/**
 * The index of a `sharing/v1` point: `sharing|<eventType>|<actorRef>`, or as much of it as is
 * given, which is the prefix shared by those points. Each actor's events of each type have an
 * index of their own, so Analytics Engine's sampling leaves a rare event type close to exact.
 */
export function sharingIndex(eventType?: string, actorRef?: string): string {
  let index = "sharing";
  for (const part of [eventType, actorRef]) {
    if (part === undefined) break;
    index += `|${part}`;
  }
  return index;
}
