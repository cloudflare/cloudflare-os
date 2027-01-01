import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import { WORKERS_RESOURCES } from "./workers/resources.js";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";

const OBSERVABILITY_SCOPE = "workers-observability.read";
// Includes the script analytics permission used by per-Worker IAM, without script source access.
const WORKERS_METADATA_READ_SCOPE = "workers-scripts.metadata_read";
// Reads a Worker's code, uploads versions and deploys them. No narrower scope can deploy, so it is
// asked for only with a Workers type, never for observability alone.
const WORKERS_EDIT_SCOPE = "workers-scripts.edit";
const DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
const ACCOUNT_ID_PATTERN = /^[a-f\d]{32}$/i;
// How assertCloudflareAccountId spells an account ID, the only spelling a subresource ID may use.
const CANONICAL_ACCOUNT_ID_PATTERN = /^[a-f\d]{32}$/;
const ACCOUNT_FRAGMENT = "account";

export const ACCOUNT_OBSERVABILITY_RESOURCE: SupportedResource = {
  id: "account-observability",
  urlPattern: `${DASHBOARD_ORIGIN}/:accountId/workers-and-pages/observability`,
  title: "Cloudflare account observability",
  description: "Query logs, metrics, invocations, and traces across an account's Workers.",
  grantable: true,
};

export const WORKER_OBSERVABILITY_RESOURCE: SupportedResource = {
  id: "worker-observability",
  urlPattern:
    `${DASHBOARD_ORIGIN}/:accountId/workers/services/view/:workerName/production/observability`,
  title: "Cloudflare Worker observability",
  description: "Query logs, metrics, invocations, and traces for one Worker.",
  grantable: true,
};

export const OBSERVABILITY_RESOURCES = [
  ACCOUNT_OBSERVABILITY_RESOURCE,
  WORKER_OBSERVABILITY_RESOURCE,
];

/** Every resource type a Cloudflare account can grant. */
export const RESOURCES = [...OBSERVABILITY_RESOURCES, ...WORKERS_RESOURCES];

const patternsOf = (resources: SupportedResource[]) => resources.map(({ urlPattern }) => urlPattern);
const OBSERVABILITY_PATTERNS = patternsOf(OBSERVABILITY_RESOURCES);
const WORKERS_PATTERNS = patternsOf(WORKERS_RESOURCES);

/** Validate and normalize a Cloudflare account ID at an external input boundary. */
export function assertCloudflareAccountId(accountId: string): string {
  if (!ACCOUNT_ID_PATTERN.test(accountId)) throw new Error("Invalid Cloudflare account ID.");
  return accountId.toLowerCase();
}

export function accountObservabilityUrl(accountId: string): string {
  return `${DASHBOARD_ORIGIN}/${assertCloudflareAccountId(accountId)}/workers-and-pages/observability`;
}

/**
 * The subresource ID every read reports, through an account or a Worker binding alike: the account
 * whose telemetry it queried, `account/<accountId>`.
 */
export function observabilitySubresourceId(accountId: string): string {
  return formatSubresourceId({
    fragments: [{ name: ACCOUNT_FRAGMENT, id: assertCloudflareAccountId(accountId) }],
  });
}

/**
 * The account ID an ID from observabilitySubresourceId names. Throws for any other ID, another
 * spelling of the same account's included.
 */
export function parseObservabilitySubresourceId(id: string): string {
  const { namespace, fragments: [account, ...rest] } = parseSubresourceId(id);
  if (namespace === undefined && rest.length === 0 && account?.name === ACCOUNT_FRAGMENT &&
      CANONICAL_ACCOUNT_ID_PATTERN.test(account.id)) {
    return account.id;
  }
  throw new Error("Not a Cloudflare Workers Observability subresource.");
}

export function workerObservabilityUrl(accountId: string, workerName: string): string {
  return `${DASHBOARD_ORIGIN}/${assertCloudflareAccountId(accountId)}/workers/services/view/` +
    `${encodeURIComponent(workerName)}/production/observability`;
}

export function parseObservabilityResourceUrl(url: string): {
  accountId: string;
  workerName?: string;
} {
  try {
    const parsed = new URL(url);
    if (parsed.origin !== DASHBOARD_ORIGIN) throw new Error();
    const segments = parsed.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const accountId = assertCloudflareAccountId(segments[0] ?? "");
    if (segments.length === 3 && segments[1] === "workers-and-pages" &&
        segments[2] === "observability") {
      return { accountId };
    }
    if (segments.length === 7 && segments[1] === "workers" && segments[2] === "services" &&
        segments[3] === "view" && segments[4] && segments[5] === "production" &&
        segments[6] === "observability") {
      return { accountId, workerName: segments[4] };
    }
  } catch {
    // Normalize URL, percent-decoding, and account-ID failures to the public resource error.
  }
  throw new Error(`Unsupported Cloudflare observability URL: ${url}`);
}

/**
 * With no resource picked, as when a user connects during onboarding, this leaves out the scope that
 * can change Workers. It is asked for once they pick a resource that needs it.
 */
export function scopesForResources(
  resourceUrlPatterns: string[] = OBSERVABILITY_PATTERNS,
): string[] {
  const known = new Set(patternsOf(RESOURCES));
  if (resourceUrlPatterns.some(pattern => !known.has(pattern))) {
    throw new Error("Unsupported Cloudflare resource type.");
  }
  if (resourceUrlPatterns.length === 0) return [];
  const canEdit = resourceUrlPatterns.some(pattern => WORKERS_PATTERNS.includes(pattern));
  return [
    OBSERVABILITY_SCOPE,
    WORKERS_METADATA_READ_SCOPE,
    ...(canEdit ? [WORKERS_EDIT_SCOPE] : []),
  ];
}

export function grantedResourcePatterns(scopes: string[]): string[] {
  if (!scopes.includes(OBSERVABILITY_SCOPE)) return [];
  // Legacy grants still cover account observability; Worker bindings need fresh consent.
  if (!scopes.includes(WORKERS_METADATA_READ_SCOPE)) {
    return [ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern];
  }
  return scopes.includes(WORKERS_EDIT_SCOPE)
    ? [...OBSERVABILITY_PATTERNS, ...WORKERS_PATTERNS]
    : OBSERVABILITY_PATTERNS;
}
