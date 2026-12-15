/**
 * Read helpers, pinned-identity verification, and response-projection utilities
 * for `CloudflareWorkerScriptGatekeeper`.
 */

import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import {
  createCloudflareClient,
  orNullOnNotFound,
  scopeTo,
  type AccessTokenOptions,
  type CloudflareClientMode,
  type CloudflareTokenProvider,
} from "./cloudflare-client.js";
import type { WorkersVersionItemFull, WorkersVersionItemShort } from "./openapi/index.d.js";
import { CF_SLICES } from "./metadata/generated/cf-catalog.js";
import type { WorkerJsonValue } from "./worker-script-types.js";

/** Compiled slice metadata for Worker script operations. */
export const WORKER_SLICE = CF_SLICES["worker-script"]!;

/** Default page size for `listVersions`. */
export const DEFAULT_LIST_VERSIONS_PER_PAGE = 20;
/** Maximum deployable Worker versions returned by Cloudflare in one request. */
export const MAX_DEPLOYABLE_VERSIONS = 100;

const FULL_VERSION_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const AUTO_CARRY_RUNTIME_FIELDS = new Set<string>([
  "compatibility_date", "compatibility_flags", "usage_model", "cache_options", "limits", "placement",
]);

const IGNORED_READ_FIELDS = new Set<string>([
  "id", "number", "created_on", "updated_on", "source", "author_email", "author_id",
  "startup_time_ms", "resources", "modules", "bindings", "handlers", "etag", "script",
  "metadata", "assets", "observability", "logpush", "tail_consumers", "tags", "migrations",
]);

/** Normalized subdomain status returned by Cloudflare. */
export interface WorkerSubdomainSnapshot {
  readonly enabled: boolean;
  readonly previewsEnabled: boolean | null;
  readonly previewsEnabledIndeterminate?: boolean;
  readonly url?: string;
  readonly previewUrlSuffix?: string;
}

/** Pinned modern Cloudflare Worker identity returned by `GET /workers/workers/{worker_id}`. */
export interface PinnedWorkerIdentity {
  readonly id?: string;
  readonly name?: string;
  readonly created_on?: string;
  readonly updated_on?: string;
  readonly subdomain?: {
    readonly enabled?: boolean;
    readonly previews_enabled?: boolean;
    readonly url?: string;
    readonly preview_url_suffix?: string;
  };
  readonly observability?: { readonly enabled?: boolean; readonly logs?: { readonly enabled?: boolean } | null };
  readonly logpush?: boolean;
}

/** Resolves effective preview URL state: `null` when unknown/indeterminate, otherwise boolean. */
export function resolveEffectivePreviewsEnabled(
  sub: WorkerSubdomainSnapshot | undefined,
): boolean | null {
  if (!sub || sub.previewsEnabledIndeterminate) return null;
  if (typeof sub.previewsEnabled === "boolean") return sub.previewsEnabled;
  return null;
}


/** Host capabilities provided by `CloudflareWorkerScriptGatekeeper` to Worker read helpers. */
export interface WorkerActionHost {
  readonly accountId: string | undefined;
  readonly scriptName: string;
  readonly workerId?: string;
  getToken(options?: AccessTokenOptions): Promise<string>;
}

/** Bound Worker host guaranteed to have an `accountId`. */
export interface BoundWorkerActionHost extends WorkerActionHost {
  readonly accountId: string;
}

/** Worker version list entry returned by Cloudflare. */
export type LiveWorkerVersionListItem = WorkersVersionItemShort;

/** Asserts that the Worker gatekeeper is already bound to an account before running reads. */
export function requireBoundHost(host: WorkerActionHost): BoundWorkerActionHost {
  if (!host.accountId) {
    throw new ActionApplyError(
      `Worker "${host.scriptName}" has not been created yet; approve creation before running Worker operations.`,
    );
  }
  return host as BoundWorkerActionHost;
}

/** Validates a canonical Worker version UUID (rejects shorthand prefixes and `"latest"`). */
export function validateTargetVersionId(rawId: unknown, emptyMessage?: string): string {
  const versionId = typeof rawId === "string" ? rawId.trim() : "";
  if (versionId.length === 0) {
    throw new Error(emptyMessage ?? "Target versionId must be a non-empty Worker version UUID.");
  }
  if (!FULL_VERSION_UUID_PATTERN.test(versionId)) {
    throw new Error(
      `Invalid target version ID "${versionId}": Cloudflare deployments require a full version UUID. Call listVersions to find the full UUID.`,
    );
  }
  return versionId.toLowerCase();
}


/** Bound route parameters for `cfApiFetch` and telemetry redaction. */
export function boundValues(host: BoundWorkerActionHost): Readonly<Record<string, string>> {
  return {
    account_id: host.accountId,
    script_name: host.scriptName,
    worker_id: host.workerId ?? host.scriptName,
  };
}

/** Creates a typed, scoped Cloudflare API client for a bound Worker host. */
export function workerClient(
  host: BoundWorkerActionHost,
  options?: {
    readonly mode?: CloudflareClientMode;
    readonly suppressNotFoundWarn?: boolean;
    readonly maxResponseBytes?: number;
    readonly token?: CloudflareTokenProvider;
  },
) {
  return scopeTo(
    createCloudflareClient(
      options?.token ?? host.getToken,
      { slice: WORKER_SLICE, boundValues: boundValues(host) },
      {
        mode: options?.mode ?? "read",
        suppressNotFoundWarn: options?.suppressNotFoundWarn ?? true,
        ...(options?.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
      },
    ),
    {
      "/accounts/{account_id}/workers/scripts/{script_name}": {
        account_id: host.accountId,
        script_name: host.scriptName,
      },
      "/accounts/{account_id}/workers/workers/{worker_id}": {
        account_id: host.accountId,
        worker_id: host.workerId ?? host.scriptName,
      },
    },
  );
}

/**
 * Verifies the bound Worker's immutable modern `workerId` still matches `scriptName`.
 * Fails closed with `ActionApplyError` if the Worker was deleted or replaced by a
 * different Worker reusing the same name.
 */
export async function verifyPinnedWorkerIdentity(
  bound: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<PinnedWorkerIdentity | null> {
  if (!bound.workerId) return null;
  const client = workerClient(bound, { suppressNotFoundWarn: true, token: tokenOverride });
  const rawResp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/workers/{worker_id}"),
  );
  const worker = (rawResp?.result as PinnedWorkerIdentity | undefined) ?? null;
  if (!worker) {
    throw new ActionApplyError(
      `Cloudflare Worker "${bound.scriptName}" (${bound.workerId}) no longer exists.`,
    );
  }
  if (
    typeof worker.id !== "string" ||
    worker.id.length === 0 ||
    typeof worker.name !== "string" ||
    worker.name.length === 0 ||
    worker.id !== bound.workerId ||
    worker.name !== bound.scriptName
  ) {
    throw new ActionApplyError(
      `Cloudflare Worker "${bound.scriptName}" (${bound.workerId}) no longer matches its pinned identity.`,
    );
  }
  return worker;
}

/**
 * Brackets a legacy name-addressed `/workers/scripts/{script_name}/...` read with
 * before-and-after immutable `workerId` checks so a mid-flight rename/swap cannot
 * attribute another Worker's data to the pinned Worker.
 */
export async function readLegacyBoundToPinnedWorker<T>(
  bound: BoundWorkerActionHost,
  read: () => Promise<T>,
  tokenOverride?: CloudflareTokenProvider,
): Promise<{ readonly worker: PinnedWorkerIdentity | null; readonly value: T }> {
  if (!bound.workerId) {
    return { worker: null, value: await read() };
  }
  const before = await verifyPinnedWorkerIdentity(bound, tokenOverride);
  const value = await read();
  const after = await verifyPinnedWorkerIdentity(bound, tokenOverride);
  if (
    before &&
    after &&
    (before.id !== after.id ||
      before.name !== after.name ||
      before.created_on !== after.created_on ||
      before.updated_on !== after.updated_on)
  ) {
    throw new ActionApplyError(
      `Cloudflare Worker "${bound.scriptName}" (${bound.workerId}) changed while reading its live state; retry the read.`,
    );
  }
  return { worker: after, value };
}

/** Fetches the Worker's live `workers.dev` subdomain state, checking modern worker metadata + pinned legacy fallback. */
export async function fetchWorkerSubdomainSnapshot(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<WorkerSubdomainSnapshot> {
  const client = workerClient(host, { suppressNotFoundWarn: true, token: tokenOverride });
  const rawWorker = await verifyPinnedWorkerIdentity(host, tokenOverride);
  let rawSubdomain:
    | {
        enabled?: boolean;
        previews_enabled?: boolean;
        url?: string;
        preview_url_suffix?: string;
      }
    | undefined = rawWorker?.subdomain;

  // Fall back to legacy `/scripts/{script_name}/subdomain` whenever either field is absent.
  if (
    typeof rawSubdomain?.enabled !== "boolean" ||
    typeof rawSubdomain?.previews_enabled !== "boolean"
  ) {
    const legacy = await readLegacyBoundToPinnedWorker(
      host,
      () =>
        orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/scripts/{script_name}/subdomain"),
        ),
      tokenOverride,
    );
    const legacyResult = legacy.value?.result;
    if (legacyResult) {
      rawSubdomain = {
        ...rawSubdomain,
        ...(typeof legacyResult.enabled === "boolean" ? { enabled: legacyResult.enabled } : {}),
        ...(typeof legacyResult.previews_enabled === "boolean"
          ? { previews_enabled: legacyResult.previews_enabled }
          : {}),
      };
    } else if (!rawSubdomain && !rawWorker) {
      return { enabled: false, previewsEnabled: null, previewsEnabledIndeterminate: true };
    }
  }

  const enabled = typeof rawSubdomain?.enabled === "boolean" ? rawSubdomain.enabled : false;
  // Cloudflare only guarantees previews_enabled === false when explicitly reported false;
  // an omitted previews_enabled on the modern summary alone stays indeterminate (fail-closed).
  const hasExplicitPreviews = typeof rawSubdomain?.previews_enabled === "boolean";
  const previewsEnabled = hasExplicitPreviews ? rawSubdomain!.previews_enabled! : null;
  const url =
    typeof rawSubdomain?.url === "string" && rawSubdomain.url.length > 0
      ? rawSubdomain.url
      : undefined;
  const previewUrlSuffix =
    typeof rawSubdomain?.preview_url_suffix === "string" &&
    rawSubdomain.preview_url_suffix.length > 0
      ? rawSubdomain.preview_url_suffix
      : undefined;
  return {
    enabled,
    previewsEnabled,
    ...(!hasExplicitPreviews ? { previewsEnabledIndeterminate: true } : {}),
    ...(url ? { url } : {}),
    ...(previewUrlSuffix ? { previewUrlSuffix } : {}),
  };
}

/** Extracts live auto-carry runtime settings and any unmodeled live fields from a raw Cloudflare settings/version object. */
export function extractLiveRuntimeSettings(raw: Record<string, unknown> | null | undefined): {
  readonly settings: Record<string, WorkerJsonValue>;
  readonly unmodeledKeys: readonly string[];
} {
  const settings: Record<string, WorkerJsonValue> = {};
  const unmodeledKeys: string[] = [];
  if (!raw) return { settings, unmodeledKeys };

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined || value === null) continue;
    if (AUTO_CARRY_RUNTIME_FIELDS.has(key)) settings[key] = value as WorkerJsonValue;
    else if (!IGNORED_READ_FIELDS.has(key)) unmodeledKeys.push(key);
  }
  return { settings, unmodeledKeys: unmodeledKeys.toSorted() };
}


/** Fetches one page of live Worker versions from Cloudflare. */
export async function fetchLiveWorkerVersionsPage(
  host: BoundWorkerActionHost,
  opts?: { readonly deployable?: boolean; readonly page?: number; readonly perPage?: number },
  tokenOverride?: CloudflareTokenProvider,
): Promise<readonly LiveWorkerVersionListItem[] | null> {
  const client = workerClient(host, { token: tokenOverride });
  const query: { deployable?: boolean; page?: number; per_page?: number } = {};
  if (opts?.deployable !== undefined) query.deployable = opts.deployable;
  if (opts?.page !== undefined) query.page = opts.page;
  if (opts?.perPage !== undefined) query.per_page = opts.perPage;
  const resp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", { query }),
  );
  return resp?.result?.items ?? null;
}

/** Returns the latest live Worker version UUID, or null if the Worker has no versions yet. */
export async function fetchLatestWorkerVersionId(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<string | null> {
  const items = await fetchLiveWorkerVersionsPage(host, { page: 1, perPage: 1 }, tokenOverride);
  return items?.[0]?.id ?? null;
}

/** Fetches all deployable live Worker versions (up to Cloudflare's 100-version cap). */
export async function fetchDeployableLiveVersions(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<readonly LiveWorkerVersionListItem[] | null> {
  const items = await fetchLiveWorkerVersionsPage(
    host,
    { deployable: true, page: 1, perPage: MAX_DEPLOYABLE_VERSIONS },
    tokenOverride,
  );
  return items ? items.slice(0, MAX_DEPLOYABLE_VERSIONS) : null;
}

/** Fetches the active live deployment UUID, or null if the Worker has no deployments yet. */
export async function fetchActiveDeploymentId(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<string | null> {
  const client = workerClient(host, { token: tokenOverride });
  const resp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments"),
  );
  return resp?.result?.deployments?.[0]?.id ?? null;
}


/** Fetches live settings for a Worker, or null if the Worker has no uploaded versions yet. */
export async function fetchLiveWorkerSettings(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<WorkersVersionItemFull | null> {
  const client = workerClient(host, { token: tokenOverride });
  const resp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings"),
  );
  return (resp?.result as unknown as WorkersVersionItemFull | undefined) ?? null;
}

