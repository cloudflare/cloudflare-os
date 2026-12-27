import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import { CF_CONNECTIONS, OBSERVABILITY_SCOPE, type ConnectionType } from "./metadata/routes";

const DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
const ACCOUNT_ID_PATTERN = /^[a-f\d]{32}$/i;
// How assertCloudflareAccountId spells an account ID, the only spelling a subresource ID may use.
const CANONICAL_ACCOUNT_ID_PATTERN = /^[a-f\d]{32}$/;
const ACCOUNT_FRAGMENT = "account";

function supportedResource(id: keyof typeof CF_CONNECTIONS): SupportedResource {
  const { title, description, urlPattern } = CF_CONNECTIONS[id];
  return { id, urlPattern, title, description, grantable: true };
}

export const ACCOUNT_OBSERVABILITY_RESOURCE = supportedResource("account-observability");
export const WORKER_OBSERVABILITY_RESOURCE = supportedResource("worker-observability");

export const OBSERVABILITY_RESOURCES = [
  ACCOUNT_OBSERVABILITY_RESOURCE,
  WORKER_OBSERVABILITY_RESOURCE,
];

const SCOPES_BY_PATTERN = new Map(
  Object.values<ConnectionType>(CF_CONNECTIONS).map(type => [type.urlPattern, type.scopes]),
);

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

export function observabilityScopesForResources(
  resourceUrlPatterns: string[] = [...SCOPES_BY_PATTERN.keys()],
): string[] {
  return [...new Set(resourceUrlPatterns.flatMap(pattern => {
    const scopes = SCOPES_BY_PATTERN.get(pattern);
    if (!scopes) throw new Error("Unsupported Cloudflare resource type.");
    return scopes;
  }))];
}

export function grantedObservabilityResourcePatterns(scopes: string[]): string[] {
  // Legacy grants still cover account observability; the other types need every scope.
  return [...SCOPES_BY_PATTERN]
    .filter(([pattern, needed]) => (pattern === ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern
      ? [OBSERVABILITY_SCOPE] : needed).every(scope => scopes.includes(scope)))
    .map(([pattern]) => pattern);
}
