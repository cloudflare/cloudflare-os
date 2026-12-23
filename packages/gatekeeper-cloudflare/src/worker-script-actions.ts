/**
 * Read helpers, pinned-identity verification, and runtime-setting extraction
 * for `CloudflareWorkerScriptGatekeeper`.
 */

import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import {
  createCloudflareClient,
  orNullOnNotFound,
  scopeTo,
  type AccessTokenOptions,
  type CloudflareTokenProvider,
} from "./cloudflare-client.js";
import type { WorkersVersionItemFull, WorkersVersionItemShort } from "./openapi/index.d.js";
import { WORKER_READ_ONLY_SLICE } from "./resources.js";
import type { WorkerJsonValue } from "./worker-script-types.js";

export const WORKER_SLICE = WORKER_READ_ONLY_SLICE;
export const DEFAULT_LIST_VERSIONS_PER_PAGE = 20;
export const FULL_VERSION_UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const AUTO_CARRY_RUNTIME_FIELDS = new Set<string>([
  "compatibility_date",
  "compatibility_flags",
  "usage_model",
  "cache_options",
  "limits",
  "placement",
]);

/** Pinned Modern Cloudflare Worker identity returned by `GET /workers/workers/{worker_id}`. */
export interface PinnedWorkerIdentity {
  readonly id: string;
  readonly name: string;
  readonly created_on?: string;
  readonly updated_on?: string;
  readonly subdomain?: {
    readonly enabled?: boolean;
    readonly previews_enabled?: boolean;
    readonly url?: string;
    readonly preview_url_suffix?: string;
  };
  readonly observability?: {
    readonly enabled?: boolean;
    readonly logs?: { readonly enabled?: boolean } | null;
  };
}

/** Normalized `workers.dev` subdomain state for a Worker. */
export interface WorkerSubdomainSnapshot {
  readonly enabled: boolean | null;
  readonly enabledIndeterminate?: true;
  readonly previewsEnabled: boolean | null;
  readonly previewsEnabledIndeterminate?: true;
  readonly url?: string;
  readonly previewUrlSuffix?: string;
}

/** Resolves effective preview URL state: `null` when unknown/indeterminate, otherwise boolean. */
export function resolveEffectivePreviewsEnabled(
  sub: Pick<WorkerSubdomainSnapshot, "enabled" | "previewsEnabled" | "previewsEnabledIndeterminate">,
): boolean | null {
  return sub.previewsEnabledIndeterminate ? null : sub.previewsEnabled;
}

export interface WorkerActionHost {
  readonly accountId: string | undefined;
  readonly scriptName: string;
  readonly workerId?: string;
  getToken(options?: AccessTokenOptions): Promise<string>;
}

export interface BoundWorkerActionHost extends WorkerActionHost {
  readonly accountId: string;
}

export type WorkerVersionListItem = WorkersVersionItemShort;

export function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Asserts that the Worker gatekeeper is already bound to an account before running a read. */
export function requireBoundHost(host: WorkerActionHost): BoundWorkerActionHost {
  if (!host.accountId) throw new Error("Cloudflare Worker has not been created yet.");
  return host as BoundWorkerActionHost;
}

/** Validates a canonical Worker version UUID (rejects shorthand prefixes and `"latest"`). */
export function validateTargetVersionId(rawId: unknown, emptyMessage?: string): string {
  const versionId = typeof rawId === "string" ? rawId.trim() : "";
  if (versionId.length === 0) throw new Error(emptyMessage ?? "Target versionId must be a non-empty Worker UUID.");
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

/** Scoped typed OpenAPI client for Worker script reads. */
export function workerClient(
  host: BoundWorkerActionHost,
  options?: {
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
        mode: "read",
        suppressNotFoundWarn: options?.suppressNotFoundWarn ?? true,
        ...(options?.maxResponseBytes !== undefined ? { maxResponseBytes: options.maxResponseBytes } : {}),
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

/** Verifies the bound Worker's immutable UUID still matches `host.scriptName`; fails closed with `ActionApplyError`. */
export async function verifyPinnedWorkerIdentity(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<PinnedWorkerIdentity | null> {
  if (!host.workerId) return null;
  const client = workerClient(host, { suppressNotFoundWarn: true, token: tokenOverride });
  const rawResp = await orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/workers/{worker_id}"));
  const worker = (rawResp?.result as PinnedWorkerIdentity | undefined) ?? null;
  if (!worker) throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" no longer exists.`);
  if (!nonEmptyString(worker.id) || !nonEmptyString(worker.name) || worker.id !== host.workerId || worker.name !== host.scriptName) {
    throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" (${host.workerId}) no longer matches its pinned identity.`);
  }
  return worker;
}

/** Brackets a legacy name-addressed `/workers/scripts/{script_name}` read with before-and-after pinned UUID verification. */
export async function readLegacyBoundToPinnedWorker<T>(
  host: BoundWorkerActionHost,
  read: () => Promise<T>,
  tokenOverride?: CloudflareTokenProvider,
): Promise<{ readonly worker: PinnedWorkerIdentity | null; readonly value: T }> {
  if (!host.workerId) return { worker: null, value: await read() };
  const before = await verifyPinnedWorkerIdentity(host, tokenOverride);
  const value = await read();
  const after = await verifyPinnedWorkerIdentity(host, tokenOverride);
  if (
    before &&
    after &&
    (before.id !== after.id ||
      before.name !== after.name ||
      before.created_on !== after.created_on ||
      before.updated_on !== after.updated_on)
  ) {
    throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" changed identity during read.`);
  }
  return { worker: after ?? before, value };
}

/** Fetches the Worker's live `workers.dev` subdomain state, checking Modern metadata + pinned legacy fallback. */
export async function fetchWorkerSubdomainSnapshot(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<WorkerSubdomainSnapshot> {
  const client = workerClient(host, { suppressNotFoundWarn: true, token: tokenOverride });
  const rawWorker = await verifyPinnedWorkerIdentity(host, tokenOverride);
  let rawSub = rawWorker?.subdomain;
  if (typeof rawSub?.enabled !== "boolean" || typeof rawSub?.previews_enabled !== "boolean") {
    const legacy = await readLegacyBoundToPinnedWorker(
      host,
      () => orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/scripts/{script_name}/subdomain")),
      tokenOverride,
    );
    const res = legacy.value?.result;
    if (res) {
      rawSub = {
        ...rawSub,
        ...(typeof res.enabled === "boolean" ? { enabled: res.enabled } : {}),
        ...(typeof res.previews_enabled === "boolean" ? { previews_enabled: res.previews_enabled } : {}),
      };
    }
  }
  const hasExplicitEnabled = typeof rawSub?.enabled === "boolean";
  const hasExplicitPreviews = typeof rawSub?.previews_enabled === "boolean";
  const url = nonEmptyString(rawSub?.url);
  const previewUrlSuffix = nonEmptyString(rawSub?.preview_url_suffix);
  return {
    enabled: hasExplicitEnabled ? rawSub!.enabled! : null,
    ...(!hasExplicitEnabled ? { enabledIndeterminate: true } : {}),
    previewsEnabled: hasExplicitPreviews ? rawSub!.previews_enabled! : null,
    ...(!hasExplicitPreviews ? { previewsEnabledIndeterminate: true } : {}),
    ...(url ? { url } : {}),
    ...(previewUrlSuffix ? { previewUrlSuffix } : {}),
  };
}

/** Extracts live runtime settings from a raw Cloudflare settings/version object. */
export function extractLiveRuntimeSettings(
  raw: Record<string, unknown> | null | undefined,
): Record<string, WorkerJsonValue> {
  const settings: Record<string, WorkerJsonValue> = {};
  if (!raw) return settings;
  for (const [key, value] of Object.entries(raw)) {
    if (value !== undefined && AUTO_CARRY_RUNTIME_FIELDS.has(key)) settings[key] = value as WorkerJsonValue;
  }
  return settings;
}

/** Fetches one page of live Worker versions from Cloudflare. */
export async function fetchLiveWorkerVersionsPage(
  host: BoundWorkerActionHost,
  opts?: { readonly deployable?: boolean; readonly page?: number; readonly perPage?: number; readonly tokenOverride?: CloudflareTokenProvider },
): Promise<readonly WorkerVersionListItem[] | null> {
  const client = workerClient(host, { suppressNotFoundWarn: true, token: opts?.tokenOverride });
  const query: { deployable?: boolean; page?: number; per_page?: number } = {
    ...(opts?.deployable !== undefined ? { deployable: opts.deployable } : {}),
    ...(opts?.page !== undefined ? { page: opts.page } : {}),
    ...(opts?.perPage !== undefined ? { per_page: opts.perPage } : {}),
  };
  const resp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", { query }),
  );
  if (resp === null) return null;
  const result = resp.result as { readonly items?: unknown } | null | undefined;
  if (!result || typeof result !== "object" || Array.isArray(result)) return null;
  if (result.items === undefined) return [];
  return Array.isArray(result.items) ? (result.items as readonly WorkerVersionListItem[]) : null;
}

/** Fetches live settings for a Worker, or null if the Worker has no uploaded versions yet. */
export async function fetchLiveWorkerSettings(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<WorkersVersionItemFull | null> {
  const client = workerClient(host, { suppressNotFoundWarn: true, token: tokenOverride });
  const resp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings"),
  );
  return (resp?.result as unknown as WorkersVersionItemFull | undefined) ?? null;
}
