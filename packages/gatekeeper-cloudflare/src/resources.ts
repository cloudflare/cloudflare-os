import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import { formatSubresourceId, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";

import { CF_CONNECTIONS, OBSERVABILITY_SCOPE, type ConnectionType } from "./metadata/routes";

const DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
const ACCOUNT_ID_PATTERN = /^[a-f\d]{32}$/i;
// How assertCloudflareAccountId spells an account ID, and Cloudflare a Worker's ID: the only
// spelling a subresource ID may use.
const CANONICAL_ID_PATTERN = /^[a-f\d]{32}$/;
const ACCOUNT_FRAGMENT = "account";

function supportedResource(id: keyof typeof CF_CONNECTIONS): SupportedResource {
  const { title, description, urlPattern } = CF_CONNECTIONS[id];
  return { id, urlPattern, title, description, grantable: true };
}

export const ACCOUNT_OBSERVABILITY_RESOURCE = supportedResource("account-observability");
export const WORKER_OBSERVABILITY_RESOURCE = supportedResource("worker-observability");
export const WORKER_SCRIPT_RESOURCE = supportedResource("worker-script");
export const WORKER_DEPLOY_RESOURCE = supportedResource("worker-script-deploy");

export const CLOUDFLARE_RESOURCES: SupportedResource[] = [
  ACCOUNT_OBSERVABILITY_RESOURCE,
  WORKER_OBSERVABILITY_RESOURCE,
  WORKER_SCRIPT_RESOURCE,
  WORKER_DEPLOY_RESOURCE,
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
      CANONICAL_ID_PATTERN.test(account.id)) {
    return account.id;
  }
  throw new Error("Not a Cloudflare Workers Observability subresource.");
}

/** A Worker version's full ID, the only kind that names one version for good. */
export const VERSION_ID_PATTERN = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;

/**
 * What a read of one Worker disclosed. Cloudflare grants these separately: a role can cover a
 * Worker without its versions' configuration, or both without the source. Listing versions or
 * deployments takes the same roles as reading the Worker, so those count as `worker`.
 */
export type WorkerDisclosure =
  | { kind: "worker" | "worker-version" }
  | { kind: "worker-source"; versionId: string };

/** The Worker a disclosure came from. */
export type WorkerSubresource = { accountId: string; workerId: string } & WorkerDisclosure;

/**
 * The subresource ID a Worker read reports: `account/<accountId>/<kind>/<workerId>`, and for source
 * `/version/<versionId>` after it.
 */
export function workerSubresourceId(worker: WorkerSubresource): string {
  return formatSubresourceId({
    fragments: [
      { name: ACCOUNT_FRAGMENT, id: worker.accountId },
      { name: worker.kind, id: worker.workerId },
      ...(worker.kind === "worker-source" ? [{ name: "version", id: worker.versionId }] : []),
    ],
  });
}

/** The inverse of workerSubresourceId. Throws for any ID it doesn't produce. */
export function parseWorkerSubresourceId(id: string): WorkerSubresource {
  const { namespace, fragments: [account, worker, version, ...rest] } = parseSubresourceId(id);
  if (namespace === undefined && rest.length === 0 &&
      account?.name === ACCOUNT_FRAGMENT && CANONICAL_ID_PATTERN.test(account.id) &&
      worker && CANONICAL_ID_PATTERN.test(worker.id)) {
    const ids = { accountId: account.id, workerId: worker.id };
    if ((worker.name === "worker" || worker.name === "worker-version") && !version) {
      return { ...ids, kind: worker.name };
    }
    if (worker.name === "worker-source" && version?.name === "version" &&
        VERSION_ID_PATTERN.test(version.id)) {
      return { ...ids, kind: worker.name, versionId: version.id };
    }
  }
  throw new Error("Not a Cloudflare Worker subresource.");
}

// The dashboard's page for a Worker, or its code editor.
const WORKER_PATH =
  /^\/([a-fA-F\d]{32})\/workers\/services\/(?:view\/(\w[\w-]{0,254})|edit\/(\w[\w-]{0,254})\/production)\/?$/;

export function workerScriptUrl(accountId: string, scriptName: string): string {
  return `${DASHBOARD_ORIGIN}/${assertCloudflareAccountId(accountId)}/workers/services/view/` +
    encodeURIComponent(scriptName);
}

/** The URL of a connection that can change the Worker as well as read it. */
export function workerDeployUrl(accountId: string, scriptName: string): string {
  return `${workerScriptUrl(accountId, scriptName).replace("/services/view/", "/services/edit/")}` +
    "/production";
}

/** The Worker a workerScriptUrl or workerDeployUrl names, or null for any other URL. */
export function parseWorkerScriptUrl(
  url: string,
): { accountId: string; scriptName: string; canDeploy: boolean } | null {
  if (!URL.canParse(url)) return null;
  // Only the path decides, as when the Workshop matches the URL to a type. An edit
  // path in the query or fragment of a read-only Worker's URL must not let the
  // connection deploy.
  const { origin, pathname } = new URL(url);
  const match = origin === DASHBOARD_ORIGIN ? WORKER_PATH.exec(pathname) : null;
  const scriptName = match?.[2] ?? match?.[3];
  if (!match?.[1] || scriptName === undefined) return null;
  return {
    accountId: assertCloudflareAccountId(match[1]),
    scriptName,
    canDeploy: match[3] !== undefined,
  };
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
 * The scopes to ask for so a grant covers these resource types, or telemetry when omitted.
 * Onboarding omits them, and nobody has chosen to share a Worker's source there. Picking a
 * Worker later asks for the scopes it adds.
 */
export function scopesForResources(resourceUrlPatterns?: string[]): string[] {
  const patterns = resourceUrlPatterns ??
    [ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern, WORKER_OBSERVABILITY_RESOURCE.urlPattern];
  return [...new Set(patterns.flatMap(pattern => {
    const scopes = SCOPES_BY_PATTERN.get(pattern);
    if (!scopes) throw new Error("Unsupported Cloudflare resource type.");
    return scopes;
  }))];
}

/** The resource types a grant covers. */
export function grantedResourcePatterns(scopes: string[]): string[] {
  // Legacy grants still cover account observability; the other types need every scope.
  return CLOUDFLARE_RESOURCES
    .map(resource => resource.urlPattern)
    .filter(pattern => (pattern === ACCOUNT_OBSERVABILITY_RESOURCE.urlPattern
      ? [OBSERVABILITY_SCOPE] : SCOPES_BY_PATTERN.get(pattern)!).every(scope => scopes.includes(scope)));
}
