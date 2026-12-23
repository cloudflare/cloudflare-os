// Resource URL patterns, strict parsers, subresource ID helpers, and auth requirements
// for every capability-scoped resource offered by the Cloudflare Gatekeeper.

import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import type { SliceMetadataSpec, SliceRemediationMetadata } from "@gadgets/gatekeeper-kit/policy";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { CF_SLICES } from "./metadata/generated/cf-catalog.js";
import {
  buildParentCreationUrlFromSpec,
  buildResourceUrlFromSpec,
  computeGrantedResourcePatterns,
  computeOAuthScopesForResourcePatterns,
  evaluateIncrementalGrantStatus,
  parseParentCreationUrlFromSpec,
  parseResourceUrlFromSpec,
} from "@gadgets/gatekeeper-kit/resource-lifecycle";

export {
  computeGrantedResourcePatterns,
  computeOAuthScopesForResourcePatterns,
  evaluateIncrementalGrantStatus,
};

const ACCT_OBS_LIFECYCLE = CF_SLICES["account-observability"].lifecycle!;
const WORKER_OBS_LIFECYCLE = CF_SLICES["worker-observability"].lifecycle!;
const WORKER_SCRIPT_LIFECYCLE = CF_SLICES["worker-script"].lifecycle!;

export const OBSERVABILITY_SCOPE =
  ACCT_OBS_LIFECYCLE.baselineOAuthScopes[0] ?? "workers-observability.read";
/** Includes `com.cloudflare.edge.worker.script.analytics.read` used by per-Worker IAM without script source access. */
export const WORKERS_METADATA_READ_SCOPE =
  WORKER_OBS_LIFECYCLE.baselineOAuthScopes.find((s) => s !== OBSERVABILITY_SCOPE) ??
  "workers-scripts.metadata_read";
export const OBSERVABILITY_SCOPES: readonly string[] = [
  ...new Set([OBSERVABILITY_SCOPE, WORKERS_METADATA_READ_SCOPE]),
];
/** Read-only source/content scope covering every Workers GET endpoint in the read-only slice. */
export const WORKERS_CONTENT_READ_SCOPE = "workers-scripts.content_read";
export const WORKER_SCRIPT_SCOPES: readonly string[] = [
  WORKERS_METADATA_READ_SCOPE,
  WORKERS_CONTENT_READ_SCOPE,
];
const WORKER_SCRIPT_REMEDIATION = CF_SLICES["worker-script"].remediation!;
const WORKER_READ_ONLY_REMEDIATION: SliceRemediationMetadata = {
  ...WORKER_SCRIPT_REMEDIATION,
  requiredPermissions: [
    `Workers Metadata Read (${WORKERS_METADATA_READ_SCOPE})`,
    `Workers Content Read (${WORKERS_CONTENT_READ_SCOPE})`,
  ],
  enablementSummary:
    "Workers must be initialized on the account (workers.dev subdomain / Workers plan) and the token must have Workers Metadata Read and Workers Content Read permissions.",
  enablementSteps: [
    "Open Workers & Pages in the Cloudflare Dashboard for this account.",
    "Confirm Workers is initialized on this account.",
    `Reconnect Cloudflare with Workers Metadata Read (${WORKERS_METADATA_READ_SCOPE}) and Workers Content Read (${WORKERS_CONTENT_READ_SCOPE}) permissions.`,
  ],
  errorCodes: {
    ...WORKER_SCRIPT_REMEDIATION.errorCodes,
    "10023": {
      kind: "missing_permission",
      action: "reconnect_token",
      summary:
        "Cloudflare rejected the Worker read request because the credential is not authorized for this action (code 10023).",
      steps: [
        `Reconnect Cloudflare to grant Workers Metadata Read (${WORKERS_METADATA_READ_SCOPE}) and Workers Content Read (${WORKERS_CONTENT_READ_SCOPE}) permissions.`,
        "Verify your Cloudflare user role has permission to read this Worker on the account.",
      ],
    },
  },
};
const WORKER_READ_ONLY_LIFECYCLE = {
  ...WORKER_SCRIPT_LIFECYCLE,
  baselineOAuthScopes: WORKER_SCRIPT_SCOPES,
};
export const WORKER_READ_ONLY_SLICE: SliceMetadataSpec = {
  ...CF_SLICES["worker-script"],
  lifecycle: WORKER_READ_ONLY_LIFECYCLE,
  remediation: WORKER_READ_ONLY_REMEDIATION,
};
const READ_ONLY_CF_SLICES = {
  ...CF_SLICES,
  "worker-script": WORKER_READ_ONLY_SLICE,
};
export const WORKER_ADMIN_SCOPE =
  WORKER_SCRIPT_LIFECYCLE.incrementalGrant?.scopes.find(
    (s) => !WORKER_SCRIPT_LIFECYCLE.baselineOAuthScopes.includes(s),
  ) ?? "workers-scripts.admin";
export const WORKER_CREATION_SCOPES = [
  ...new Set([
    ...WORKER_SCRIPT_SCOPES,
    ...(WORKER_SCRIPT_LIFECYCLE.incrementalGrant?.scopes ?? [WORKER_ADMIN_SCOPE]),
  ]),
];
export const DASHBOARD_ORIGIN = WORKER_SCRIPT_LIFECYCLE.urlOrigin;

/**
 * Private incremental OAuth grant URL requested via `ensureResources` when
 * creating a brand-new Worker (or elevating to `workers-scripts.admin`).
 * Never advertised in `getSupportedResources()` or `UserAccount.describe()`,
 * so connecting an existing Worker stays scoped to `Workers Editor`.
 */
export const WORKER_ADMIN_GRANT =
  WORKER_SCRIPT_LIFECYCLE.incrementalGrant?.grantPattern ??
  `${DASHBOARD_ORIGIN}/workers-and-pages/admin`;
export function isPrivateCloudflareGrant(pattern: string): boolean {
  return pattern === WORKER_ADMIN_GRANT;
}


/** Canonical format validators for Cloudflare resource identifiers. */
export const ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/i;
export const CANONICAL_ACCOUNT_ID_PATTERN = /^[a-f0-9]{32}$/;
/** Existing Cloudflare Worker name pattern matching OpenAPI `workers_script_name` (`^[a-z0-9_][a-z0-9-_]*$`, up to 255 chars). */
export const WORKER_SCRIPT_NAME_PATTERN = /^[a-z0-9_][a-z0-9_-]{0,254}$/i;
/** Canonical Worker subresource reference (immutable Worker UUID/ID or existing script name). */
export const CANONICAL_WORKER_REF_PATTERN = /^[a-z0-9_][a-z0-9_-]{0,254}$/i;
/** Stricter lowercase Worker name pattern accepted when creating a brand-new Worker via `POST /workers/workers`. */
export const CREATABLE_WORKER_SCRIPT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
// ---------------------------------------------------------------------------
// SupportedResource definitions
// Existing `id` values (`account-observability`, `worker-observability`,
// `worker-script`) are stable and must never be renamed.
// ---------------------------------------------------------------------------

export const ACCOUNT_OBSERVABILITY_RESOURCE: SupportedResource = {
  id: "account-observability",
  urlPattern: `${DASHBOARD_ORIGIN}/:accountId/workers-and-pages/observability`,
  title: "Cloudflare Account observability",
  description: "Query logs, invocations, metrics, and traces across every Worker in an account.",
  grantable: true,
};

export const WORKER_OBSERVABILITY_RESOURCE: SupportedResource = {
  id: "worker-observability",
  urlPattern: `${DASHBOARD_ORIGIN}/:accountId/workers/services/view/:workerName/production/observability`,
  title: "Cloudflare Worker observability",
  description: "Query logs, invocations, metrics, and traces for one Worker.",
  grantable: true,
};

export const WORKER_SCRIPT_RESOURCE: SupportedResource = {
  id: "worker-script",
  urlPattern: `${DASHBOARD_ORIGIN}/:accountId/workers/services/view/:scriptName`,
  title: "Cloudflare Worker Script",
  description:
    "Inspect settings, versions, deployments, and source modules for a single Worker script.",
  grantable: true,
  creatable: false,
};

export const OBSERVABILITY_RESOURCES: SupportedResource[] = [
  ACCOUNT_OBSERVABILITY_RESOURCE,
  WORKER_OBSERVABILITY_RESOURCE,
];

export const WORKER_SCRIPT_RESOURCES: SupportedResource[] = [WORKER_SCRIPT_RESOURCE];

/** All capability-scoped resources exposed by the Cloudflare Gatekeeper. */
export const ALL_CLOUDFLARE_RESOURCES: SupportedResource[] = [
  ...OBSERVABILITY_RESOURCES,
  ...WORKER_SCRIPT_RESOURCES,
];

const OBSERVABILITY_PATTERNS = new Set(OBSERVABILITY_RESOURCES.map((r) => r.urlPattern));
const WORKER_SCRIPT_PATTERNS = new Set(WORKER_SCRIPT_RESOURCES.map((r) => r.urlPattern));

/** Returns true when a resource URL pattern is a Workers Observability resource. */
export function isObservabilityPattern(urlPattern: string): boolean {
  return OBSERVABILITY_PATTERNS.has(urlPattern);
}

// ---------------------------------------------------------------------------
// Identifier validators
// ---------------------------------------------------------------------------

/** Validates and normalizes a Cloudflare account ID at an external input boundary. */
export function assertCloudflareAccountId(accountId: string): string {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new Error("Invalid Cloudflare account ID");
  return accountId.toLowerCase();
}

/** Validates a Cloudflare Worker script name. */
export function assertWorkerScriptName(scriptName: string): string {
  if (!WORKER_SCRIPT_NAME_PATTERN.test(scriptName)) {
    throw new Error(`Invalid Cloudflare Worker script name "${scriptName}"`);
  }
  return scriptName;
}

/** Validates a Cloudflare Worker subresource reference (immutable Worker ID or script name). */
export function assertWorkerRef(workerRef: string): string {
  const trimmed = workerRef.trim();
  if (!CANONICAL_WORKER_REF_PATTERN.test(trimmed)) {
    throw new Error(`Invalid Cloudflare Worker identifier "${workerRef}"`);
  }
  return trimmed;
}

/** Validates a brand-new Cloudflare Worker script name passed to `createResource`. */
export function assertCreatableWorkerScriptName(title: string): string {
  const trimmed = title.trim();
  if (!CREATABLE_WORKER_SCRIPT_NAME_PATTERN.test(trimmed)) {
    throw new Error(
      `Invalid Cloudflare Worker name "${title}". Worker names must be 1 to 63 lowercase ASCII letters, digits, hyphens, or underscores, starting with a letter or digit (e.g. "my-worker").`,
    );
  }
  return trimmed;
}
// ---------------------------------------------------------------------------
// Canonical Dashboard URL builders
// ---------------------------------------------------------------------------

export function accountObservabilityUrl(accountId: string): string {
  return buildResourceUrlFromSpec(ACCT_OBS_LIFECYCLE, {
    accountId: assertCloudflareAccountId(accountId),
  });
}

export function workerObservabilityUrl(accountId: string, workerName: string): string {
  return buildResourceUrlFromSpec(WORKER_OBS_LIFECYCLE, {
    accountId: assertCloudflareAccountId(accountId),
    workerName,
  });
}

export function workerScriptUrl(accountId: string, scriptName: string): string {
  return buildResourceUrlFromSpec(WORKER_SCRIPT_LIFECYCLE, {
    accountId: assertCloudflareAccountId(accountId),
    scriptName: assertWorkerScriptName(scriptName),
  });
}

export function workerAccountUrl(accountId: string): string {
  return buildParentCreationUrlFromSpec(WORKER_SCRIPT_LIFECYCLE, {
    accountId: assertCloudflareAccountId(accountId),
  });
}
// ---------------------------------------------------------------------------
// Canonical subresource ID formatters & parsers
// ---------------------------------------------------------------------------

const ACCOUNT_FRAGMENT = "account";

export function observabilitySubresourceId(accountId: string): string {
  return formatSubresourceId({
    fragments: [{ name: ACCOUNT_FRAGMENT, id: assertCloudflareAccountId(accountId) }],
  });
}

export function parseObservabilitySubresourceId(id: string): string {
  const {
    namespace,
    fragments: [account, ...rest],
  } = parseSubresourceId(id);
  if (
    namespace === undefined &&
    rest.length === 0 &&
    account?.name === ACCOUNT_FRAGMENT &&
    CANONICAL_ACCOUNT_ID_PATTERN.test(account.id)
  ) {
    return account.id;
  }
  throw new Error("Not a Cloudflare Workers Observability subresource");
}

export function accountSubresourceId(accountId: string): string {
  return formatSubresourceId({
    fragments: [{ name: ACCOUNT_FRAGMENT, id: assertCloudflareAccountId(accountId) }],
  });
}

type WorkerSubresourceKind =
  | "worker"
  | "worker-version"
  | "worker-content"
  | "worker-legacy-content";

export const CANONICAL_VERSION_UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function assertVersionSubresourceId(versionId: string): string {
  const trimmed = versionId.trim().toLowerCase();
  if (!CANONICAL_VERSION_UUID_RE.test(trimmed)) {
    throw new Error(`Invalid Cloudflare Worker version subresource ID "${versionId}"`);
  }
  return trimmed;
}

function formatWorkerSubresourceId(
  accountId: string,
  kind: WorkerSubresourceKind,
  workerRef: string,
  extra?: { readonly name: "legacy-version"; readonly id: string },
): string {
  return formatSubresourceId({
    fragments: [
      { name: ACCOUNT_FRAGMENT, id: assertCloudflareAccountId(accountId) },
      { name: kind, id: assertWorkerRef(workerRef) },
      ...(extra ? [extra] : []),
    ],
  });
}

/** Canonical subresource ID for Worker metadata reads (`account/<accountId>/worker/<workerRef>`). */
export function workerScriptSubresourceId(accountId: string, workerRef: string): string {
  return formatWorkerSubresourceId(accountId, "worker", workerRef);
}

/** Canonical subresource ID for modern Worker version-detail reads (`account/<accountId>/worker-version/<workerRef>`). */
export function workerVersionSubresourceId(accountId: string, workerRef: string): string {
  return formatWorkerSubresourceId(accountId, "worker-version", workerRef);
}

/** Canonical subresource ID for legacy Worker version-detail reads (`account/<accountId>/worker/<workerRef>/legacy-version/<versionId>`). */
export function workerLegacyVersionSubresourceId(
  accountId: string,
  workerRef: string,
  versionId: string,
): string {
  return formatWorkerSubresourceId(accountId, "worker", workerRef, {
    name: "legacy-version",
    id: assertVersionSubresourceId(versionId),
  });
}

/** Canonical subresource ID for modern Worker source-content reads (`account/<accountId>/worker-content/<workerRef>`). */
export function workerContentSubresourceId(accountId: string, workerRef: string): string {
  return formatWorkerSubresourceId(accountId, "worker-content", workerRef);
}

/** Canonical subresource ID for legacy Worker version-source reads (`account/<accountId>/worker-content/<workerRef>/legacy-version/<versionId>`). */
export function workerLegacyVersionContentSubresourceId(
  accountId: string,
  workerRef: string,
  versionId: string,
): string {
  return formatWorkerSubresourceId(accountId, "worker-content", workerRef, {
    name: "legacy-version",
    id: assertVersionSubresourceId(versionId),
  });
}

/** Canonical subresource ID for legacy raw script download reads (`account/<accountId>/worker-legacy-content/<workerRef>`). */
export function workerLegacyContentSubresourceId(accountId: string, workerRef: string): string {
  return formatWorkerSubresourceId(accountId, "worker-legacy-content", workerRef);
}

/** Whether `id` names a Worker metadata subresource (`account/<accountId>/worker/<workerId>`). */
export function isWorkerScriptSubresourceId(id: string): boolean {
  const { namespace, fragments } = parseSubresourceId(id);
  return namespace === undefined && fragments.length === 2 && fragments[1]?.name === "worker";
}

/** Whether `id` names a Worker source-content subresource (`worker-content`, `worker-content/.../legacy-version/...`, or `worker-legacy-content`). */
export function isWorkerContentSubresourceId(id: string): boolean {
  const { namespace, fragments } = parseSubresourceId(id);
  if (namespace !== undefined || fragments[0]?.name !== "account") {
    return false;
  }
  if (fragments.length === 2) {
    return (
      fragments[1]?.name === "worker-content" ||
      fragments[1]?.name === "worker-legacy-content"
    );
  }
  return (
    fragments.length === 3 &&
    fragments[1]?.name === "worker-content" &&
    fragments[2]?.name === "legacy-version"
  );
}


// ---------------------------------------------------------------------------
// Strict URL parsers
// ---------------------------------------------------------------------------

/** Legacy observability-only parser preserved for backward compatibility and tests. */
export function parseObservabilityResourceUrl(url: string): {
  accountId: string;
  workerName?: string;
} {
  const acctObs = parseResourceUrlFromSpec(ACCT_OBS_LIFECYCLE, url);
  if (acctObs?.accountId) {
    return { accountId: acctObs.accountId };
  }
  const workerObs = parseResourceUrlFromSpec(WORKER_OBS_LIFECYCLE, url);
  if (workerObs?.accountId && workerObs.workerName) {
    return { accountId: workerObs.accountId, workerName: workerObs.workerName };
  }
  throw new Error("Unsupported Cloudflare observability URL");
}

export type ParsedCloudflareResource =
  | { kind: "account-observability"; accountId: string }
  | { kind: "worker-observability"; accountId: string; workerName: string }
  | { kind: "worker-script"; accountId: string; scriptName: string };

/** Parses any supported Cloudflare Gatekeeper Dashboard URL into its typed resource identity. */
export function parseCloudflareResourceUrl(url: string): ParsedCloudflareResource {
  const parsed = new URL(url);
  if (parsed.origin !== DASHBOARD_ORIGIN) {
    throw new Error("Invalid Cloudflare Dashboard URL origin");
  }
  // 1. Account observability
  const acctObs = parseResourceUrlFromSpec(ACCT_OBS_LIFECYCLE, url);
  if (acctObs?.accountId) {
    return { kind: "account-observability", accountId: acctObs.accountId };
  }
  // 2. Worker observability (must check 7-segment before 5-segment worker-script)
  const workerObs = parseResourceUrlFromSpec(WORKER_OBS_LIFECYCLE, url);
  if (workerObs?.accountId && workerObs.workerName) {
    return {
      kind: "worker-observability",
      accountId: workerObs.accountId,
      workerName: workerObs.workerName,
    };
  }
  // 3. Worker script: /:accountId/workers/services/view/:scriptName
  const workerScript = parseResourceUrlFromSpec(WORKER_SCRIPT_LIFECYCLE, url);
  if (workerScript?.accountId && workerScript.scriptName) {
    return {
      kind: "worker-script",
      accountId: workerScript.accountId,
      scriptName: workerScript.scriptName,
    };
  }
  throw new Error("Unsupported Cloudflare resource URL");
}

/**
 * Parses a Cloudflare account configuration URL for creating a new Worker.
 * Accepts canonical account URLs (`/:accountId`, `/:accountId/workers-and-pages`,
 * `/:accountId/workers-and-pages/observability`) and Worker URLs under that account.
 */
export function parseWorkerCreationConfiguration(url: string): { accountId: string } {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error("Invalid Cloudflare account URL");
  }
  if (parsedUrl.origin !== DASHBOARD_ORIGIN) {
    throw new Error("Invalid Cloudflare account URL");
  }
  const parsed = parseParentCreationUrlFromSpec(WORKER_SCRIPT_LIFECYCLE, url);
  if (parsed?.accountId) {
    return { accountId: assertCloudflareAccountId(parsed.accountId) };
  }
  const scriptParsed = parseResourceUrlFromSpec(WORKER_SCRIPT_LIFECYCLE, url);
  if (scriptParsed?.accountId) {
    return { accountId: assertCloudflareAccountId(scriptParsed.accountId) };
  }
  throw new Error("Unsupported Cloudflare account URL for Worker creation");
}
// ---------------------------------------------------------------------------
// OAuth scope mapping
// ---------------------------------------------------------------------------

/** OAuth scopes required for the requested Cloudflare capability resources. */
export function oauthScopesForResources(resourceUrlPatterns?: string[]): string[] {
  if (
    resourceUrlPatterns?.some(
      (pattern) =>
        !OBSERVABILITY_PATTERNS.has(pattern) &&
        !WORKER_SCRIPT_PATTERNS.has(pattern) &&
        !isPrivateCloudflareGrant(pattern),
    )
  ) {
    throw new Error("Unsupported Cloudflare resource type.");
  }
  const effectivePatterns =
    resourceUrlPatterns ?? ALL_CLOUDFLARE_RESOURCES.map((resource) => resource.urlPattern);
  const scopes = computeOAuthScopesForResourcePatterns(READ_ONLY_CF_SLICES, effectivePatterns, {
    includePrivateGrants: true,
  });
  // Fresh consent for either observability granularity requests both scopes so
  // per-Worker IAM users work immediately and binding a Worker later needs no second consent.
  if (effectivePatterns.some((pattern) => OBSERVABILITY_PATTERNS.has(pattern))) {
    return [...new Set([...OBSERVABILITY_SCOPES, ...scopes])];
  }
  return scopes;
}

/** Minimum OAuth scopes required to satisfy each requested resource URL pattern. */
export function requiredOAuthScopesForResources(resourceUrlPatterns: readonly string[]): string[] {
  return computeOAuthScopesForResourcePatterns(READ_ONLY_CF_SLICES, resourceUrlPatterns, {
    includePrivateGrants: true,
  });
}

/** OAuth scopes required for observability resources alone. */
export function observabilityScopesForResources(resourceUrlPatterns?: string[]): string[] {
  if (
    resourceUrlPatterns?.some(
      (pattern) =>
        !OBSERVABILITY_PATTERNS.has(pattern) &&
        !WORKER_SCRIPT_PATTERNS.has(pattern) &&
        !isPrivateCloudflareGrant(pattern),
    )
  ) {
    throw new Error("Unsupported Cloudflare resource type.");
  }
  if (
    resourceUrlPatterns === undefined ||
    resourceUrlPatterns.some((pattern) => OBSERVABILITY_PATTERNS.has(pattern))
  ) {
    return [...OBSERVABILITY_SCOPES];
  }
  return [];
}

/**
 * Whether a grant carries every OAuth scope needed for the account-wide observer
 * telemetry probe (`workers-observability.read` for live telemetry plus
 * `workers-scripts.metadata_read` for the account-level Workers IAM gate).
 */
export function hasAccountTelemetryProbeScopes(scopes: readonly string[]): boolean {
  return OBSERVABILITY_SCOPES.every((scope) => scopes.includes(scope));
}

/** Observability resource URL patterns granted by the given OAuth scopes. */
export function grantedObservabilityResourcePatterns(scopes: string[]): string[] {
  if (!scopes.includes(OBSERVABILITY_SCOPE)) return [];
  // Legacy `workers-observability.read`-only grants still cover account observability;
  // Worker bindings require `workers-scripts.metadata_read` as well for per-Worker IAM.
  return scopes.includes(WORKERS_METADATA_READ_SCOPE)
    ? OBSERVABILITY_RESOURCES.map((r) => r.urlPattern)
    : [ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern];
}

/** All Cloudflare resource URL patterns granted by the given OAuth scopes. */
export function grantedCloudflareResourcePatterns(scopes: string[]): string[] {
  const patterns = new Set(
    computeGrantedResourcePatterns(
      {
        "account-observability": CF_SLICES["account-observability"],
        "worker-observability": CF_SLICES["worker-observability"],
        "worker-script": {
          ...READ_ONLY_CF_SLICES["worker-script"],
          lifecycle: {
            ...WORKER_READ_ONLY_LIFECYCLE,
            incrementalGrant: undefined,
          },
        },
      },
      scopes,
    ),
  );
  if (WORKER_SCRIPT_LIFECYCLE.baselineOAuthScopes.every((s) => scopes.includes(s))) {
    patterns.add(WORKER_SCRIPT_RESOURCE.urlPattern);
  }
  return [...patterns];
}

/**
 * Public resource URL patterns plus any private incremental grants (`WORKER_ADMIN_GRANT`)
 * held by the given OAuth scopes. Used internally by `ensureResources` so private
 * elevation grants are neither re-prompted nor dropped on subsequent expansions.
 */
export function grantedCloudflarePatternsWithPrivateGrants(scopes: string[]): string[] {
  const patterns = new Set(grantedCloudflareResourcePatterns(scopes));
  for (const p of computeGrantedResourcePatterns(READ_ONLY_CF_SLICES, scopes)) {
    patterns.add(p);
  }
  for (const p of computeGrantedResourcePatterns(CF_SLICES, scopes)) {
    patterns.add(p);
  }
  return [...patterns];
}
