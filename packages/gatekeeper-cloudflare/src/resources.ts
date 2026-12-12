// Resource URL patterns, strict parsers, subresource ID helpers, and auth requirements
// for every capability-scoped resource offered by the Cloudflare Gatekeeper.

import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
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
} from "./resource-lifecycle.js";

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
export const WORKER_SCRIPT_SCOPES = WORKER_SCRIPT_LIFECYCLE.baselineOAuthScopes;
export const WORKER_ADMIN_SCOPE =
  WORKER_SCRIPT_LIFECYCLE.incrementalGrant?.scopes.find((s) => !WORKER_SCRIPT_SCOPES.includes(s)) ??
  "workers-scripts.admin";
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
export const WORKER_SCRIPT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
/** Canonical Worker subresource reference (immutable Worker UUID/ID or script name). */
export const CANONICAL_WORKER_REF_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
/** Stricter lowercase Worker name pattern accepted when creating a brand-new Worker via `POST /workers/workers`. */
export const CREATABLE_WORKER_SCRIPT_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/;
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
    "Upload versions, deploy traffic splits, inspect settings/deployments, and manage secrets for a single Worker script.",
  grantable: true,
  creatable: true,
  creationConfigurator: true,
  creationConfigurationDescription:
    "a Cloudflare Dashboard account URL (e.g. https://dash.cloudflare.com/<accountId>/workers-and-pages)",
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

/** Validates an immutable Worker ID or Worker script name used in a subresource ID. */
export function assertWorkerSubresourceRef(workerRef: string): string {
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

export function workerScriptSubresourceId(accountId: string, workerRef: string): string {
  return formatSubresourceId({
    fragments: [
      { name: ACCOUNT_FRAGMENT, id: assertCloudflareAccountId(accountId) },
      { name: "worker", id: assertWorkerSubresourceRef(workerRef) },
    ],
  });
}

export function workerContentSubresourceId(accountId: string, workerRef: string): string {
  return formatSubresourceId({
    fragments: [
      { name: ACCOUNT_FRAGMENT, id: assertCloudflareAccountId(accountId) },
      { name: "worker-content", id: assertWorkerSubresourceRef(workerRef) },
    ],
  });
}

/** Whether `id` names a Worker metadata subresource (`account/<accountId>/worker/<workerRef>`). */
export function isWorkerScriptSubresourceId(id: string): boolean {
  const { namespace, fragments } = parseSubresourceId(id);
  return namespace === undefined && fragments.length === 2 && fragments[1]?.name === "worker";
}

/** Whether `id` names a Worker source-content subresource (`account/<accountId>/worker-content/<workerRef>`). */
export function isWorkerContentSubresourceId(id: string): boolean {
  const { namespace, fragments } = parseSubresourceId(id);
  return (
    namespace === undefined && fragments.length === 2 && fragments[1]?.name === "worker-content"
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
  try {
    const parsed = new URL(url);
    if (parsed.origin !== DASHBOARD_ORIGIN) {
      throw new Error("Unsupported Cloudflare observability URL");
    }
    const segments = parsed.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const accountId = assertCloudflareAccountId(segments[0] ?? "");
    if (
      segments.length === 3 &&
      segments[1] === "workers-and-pages" &&
      segments[2] === "observability"
    ) {
      return { accountId };
    }
    if (
      segments.length === 7 &&
      segments[1] === "workers" &&
      segments[2] === "services" &&
      segments[3] === "view" &&
      segments[4] &&
      segments[5] === "production" &&
      segments[6] === "observability"
    ) {
      return { accountId, workerName: segments[4] };
    }
  } catch {
    // Normalize parse/URI/ID errors into the documented error string below.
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
  const segments = parsed.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const accountId = assertCloudflareAccountId(segments[0] ?? "");

  // 1. Account observability
  if (
    segments.length === 3 &&
    segments[1] === "workers-and-pages" &&
    segments[2] === "observability"
  ) {
    return { kind: "account-observability", accountId };
  }
  // 2. Worker observability (must check 7-segment before 5-segment worker-script)
  if (
    segments.length === 7 &&
    segments[1] === "workers" &&
    segments[2] === "services" &&
    segments[3] === "view" &&
    segments[4] &&
    segments[5] === "production" &&
    segments[6] === "observability"
  ) {
    return { kind: "worker-observability", accountId, workerName: segments[4] };
  }
  // 3. Worker script: /:accountId/workers/services/view/:scriptName
  if (
    segments.length === 5 &&
    segments[1] === "workers" &&
    segments[2] === "services" &&
    segments[3] === "view" &&
    segments[4]
  ) {
    return { kind: "worker-script", accountId, scriptName: assertWorkerScriptName(segments[4]) };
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
  const scopes = computeOAuthScopesForResourcePatterns(CF_SLICES, effectivePatterns, {
    includePrivateGrants: true,
  });
  // Fresh consent for either observability granularity requests both scopes so
  // per-Worker IAM users work immediately and binding a Worker later needs no second consent.
  if (effectivePatterns.some((pattern) => OBSERVABILITY_PATTERNS.has(pattern))) {
    return [...new Set([...OBSERVABILITY_SCOPES, ...scopes])];
  }
  return scopes;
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
  return computeGrantedResourcePatterns(
    {
      "account-observability": CF_SLICES["account-observability"],
      "worker-observability": CF_SLICES["worker-observability"],
      "worker-script": {
        ...CF_SLICES["worker-script"],
        lifecycle: {
          ...WORKER_SCRIPT_LIFECYCLE,
          incrementalGrant: undefined,
        },
      },
    },
    scopes,
  );
}

/**
 * Public resource URL patterns plus any private incremental grants (`WORKER_ADMIN_GRANT`)
 * held by the given OAuth scopes. Used internally by `ensureResources` so private
 * elevation grants are neither re-prompted nor dropped on subsequent expansions.
 */
export function grantedCloudflarePatternsWithPrivateGrants(scopes: string[]): string[] {
  return computeGrantedResourcePatterns(CF_SLICES, scopes);
}
