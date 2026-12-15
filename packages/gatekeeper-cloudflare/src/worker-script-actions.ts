/**
 * Action declarations, payload validators, approval-card builders, and 3-outcome
 * apply handlers for `CloudflareWorkerScriptGatekeeper`.
 *
 * Kept free of `cloudflare:workers` runtime imports so the action table,
 * approval-card rendering, and 3-outcome error classification run directly in
 * fast Node unit tests as well as the `workerd` integration suite.
 */

import {
  ActionApplyError,
  ActionOutcomeUnknownError,
  defineActions,
  type ActionDefinition,
  type ActionSetOptions,
  type TaggedAction,
} from "@gadgets/gatekeeper-kit/actions";
import type { ActionFileReference, ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import { buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import { resolveCreationActionFence, validateCreationReceiptReplay } from "./resource-lifecycle.js";
import { WORKER_CREATION_SCOPES } from "./resources.js";
import {
  base64ToUint8Array,
  computeUploadPreviewAllowance,
  formatWriteOnlyRedactionLength,
  inferContentTypeFromFilename,
  inferPreviewSyntaxFromFilename,
  isBinaryBlobPart,
  normalizeMediaType,
  redactWriteOnlyPayload,
  validateUploadBlobPartFilename,
} from "./transport-policy.js";
import {
  CloudflareAuthUnavailableError,
  createCloudflareClient,
  isEligibleFor401ErrorRefresh,
  orNullOnNotFound,
  scopeTo,
  type AccessTokenOptions,
  type CloudflareClientMode,
  type CloudflareTokenProvider,
} from "./cloudflare-client.js";
import { CloudflareUpstreamError } from "./metadata/remediation.js";
import {
  cfApiFetch,
  classifyCloudflarePreDispatchError,
  runCloudflareMutation,
  uint8ArrayToBase64,
} from "./platform-api.js";
import type {
  WorkersBindingItem,
  WorkersDeploymentInput,
  WorkersSecret,
  WorkersVersionInput,
  WorkersVersionItemFull,
  WorkersVersionItemShort,
} from "./openapi/index.d.ts";
import { CF_OPERATIONS, CF_SLICES } from "./metadata/generated/cf-catalog.js";
import { resolveActionPolicy } from "./metadata/evaluators.js";
import { VENDOR_ID } from "./vendor.js";
import type {
  DeployWorkerVersionInput,
  RollbackWorkerInput,
  SetWorkerSubdomainInput,
  UploadWorkerVersionInput,
  WorkerBindingInput,
  WorkerJsonValue,
  WorkerModuleContentType,
} from "./worker-script-types.d.ts";

// ============================================================================
// 1. Compiled Policy & Upload Constants
// ============================================================================

/** Compiled slice metadata for Worker script operations. */
export const WORKER_SLICE = CF_SLICES["worker-script"]!;
/** Compiled Forge operation metadata for multipart Worker version uploads. */
export const UPLOAD_VERSION_OPERATION =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!;
/** Compiled Forge operation metadata for modern JSON Worker version creation (0-version Workers). */
export const CREATE_WORKER_VERSION_OPERATION =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"]!;
/** Compiled full-replace runtime-settings projection spec for `uploadVersion`. */
export const WORKER_UPLOAD_FULL_REPLACE_SPEC =
  UPLOAD_VERSION_OPERATION.stateMapping?.fullReplaceProjection;
const DEPLOY_VERSION_OPERATION =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/deployments"]!;
const SET_SUBDOMAIN_OPERATION =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain"]!;
const PUT_SECRET_OPERATION =
  CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"]!;
const DELETE_SECRET_OPERATION =
  CF_OPERATIONS[
    "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}"
  ]!;
const DELETE_SCRIPT_OPERATION =
  CF_OPERATIONS["DELETE /accounts/{account_id}/workers/scripts/{script_name}"]!;

const UPLOAD_MULTIPART_SPEC = UPLOAD_VERSION_OPERATION.blobTransport!.upload!;
const DOWNLOAD_BLOB_SPEC =
  CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}"]!.blobTransport!
    .download!;
const PUT_SECRET_REDACTION = PUT_SECRET_OPERATION.writeOnlyRedaction!;

/** Placeholder label used on approval cards before a Worker is created. */
export const PENDING_ACCOUNT_LABEL = "(selected on Worker creation approval)";
/** Default compatibility date when uploading a first version without an explicit override. */
export const DEFAULT_WORKER_COMPATIBILITY_DATE = "2024-09-23";
/** Default Worker usage model when none is set. */
export const DEFAULT_WORKER_USAGE_MODEL = "standard" as const;
/** Compiled Forge multipart upload module count cap. */
export const MAX_UPLOAD_MODULES = UPLOAD_MULTIPART_SPEC.maxParts;
/** Compiled Forge total upload payload limit in bytes. */
export const MAX_UPLOAD_TOTAL_BYTES = UPLOAD_VERSION_OPERATION.blobTransport!.maxBytes;
/** Compiled Forge total stored module byte cap per gatekeeper facet. */
export const MAX_STORED_MODULE_TOTAL_BYTES = UPLOAD_MULTIPART_SPEC.maxStoredTotalBytes;
/** Grace window before sweeping unreferenced stored module files and key leases. */
export const FILE_SWEEP_GRACE_MS = UPLOAD_MULTIPART_SPEC.fileSweepGraceMs;
/** Default page size for `listVersions()`. */
export const DEFAULT_LIST_VERSIONS_PER_PAGE = 10;
/** Default binding types preserved when `keepBindings` is true. */
export const DEFAULT_KEEP_BINDING_TYPES = [
  "secret_text",
  "secret_key",
  "plain_text",
  "json",
] as const;

const DEDICATED_UPLOAD_SETTING_FIELDS: Readonly<Record<string, string>> = {
  compatibility_date: "compatibilityDate",
  compatibility_flags: "compatibilityFlags",
  usage_model: "usageModel",
};
const ALLOWED_OUTGOING_RUNTIME_SETTINGS_KEYS = new Set<string>(
  WORKER_UPLOAD_FULL_REPLACE_SPEC?.autoCarryFields ?? [
    "cache_options",
    "compatibility_date",
    "compatibility_flags",
    "limits",
    "placement",
    "usage_model",
  ],
);
const ALLOWED_UPLOAD_SETTINGS_KEYS = new Set<string>(
  Array.from(ALLOWED_OUTGOING_RUNTIME_SETTINGS_KEYS).filter(
    (key) => !(key in DEDICATED_UPLOAD_SETTING_FIELDS),
  ),
);

function pickAllowedRuntimeSettings(
  raw: Record<string, WorkerJsonValue> | undefined,
  allowedKeys: ReadonlySet<string>,
): Record<string, WorkerJsonValue> {
  if (!raw) return {};
  const filtered: Record<string, WorkerJsonValue> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (allowedKeys.has(key) && value !== undefined) {
      filtered[key] = value;
    }
  }
  return filtered;
}

const COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const PREVIEW_ALIAS_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
const MAX_PREVIEW_URL_LABEL_LENGTH = 63;
/** Maximum Worker script name length compatible with Cloudflare preview URL labels. */
export const MAX_PREVIEW_WORKER_NAME_LENGTH = 54;
const MAX_VERSION_TAG_BYTES = 100;
const MAX_WORKERS_MESSAGE_BYTES = 1_000;
export const MAX_SECRET_VALUE_BYTES = 5 * 1024;
const MAX_DEPLOYMENT_VERSION_SPLITS = 2;
const FULL_VERSION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROVISIONAL_VERSION_ID_PATTERN =
  /^prov:ver:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_JSON_DEPTH = 16;
const MAX_DEPLOYABLE_VERSIONS = 100;

/** Returns true when `id` is a provisional version handle issued by `uploadVersion()`. */
export function isProvisionalVersionId(id: string): boolean {
  return PROVISIONAL_VERSION_ID_PATTERN.test(id);
}

/** Allocates a globally unique opaque provisional upload handle scoped to this facet's `ProvisionalIds` store. */
export function allocateProvisionalVersionId(versionIds: ProvisionalIds<string>): string {
  const token = crypto.randomUUID().toLowerCase();
  return versionIds.allocate(() => `prov:ver:${token}`, { kind: "version" });
}

/** Remediation error shown when Worker deletion returns HTTP 403. */
export const DELETE_WORKER_FORBIDDEN_MESSAGE =
  "Deleting a Cloudflare Worker requires Workers Admin permission (workers-scripts.admin) on the Cloudflare account and OAuth connection.";
const SECRET_FORBIDDEN_MESSAGE =
  "Cloudflare rejected the Worker secret update with HTTP 403. Ensure Workers Admin permission (workers-scripts.admin) is granted on the Cloudflare connection.";

const UPLOAD_VERSION_POLICY = resolveActionPolicy("worker.version.upload");
const UPLOAD_VERSION_CONFIG_POLICY = resolveActionPolicy("worker.version.upload_config");
const CREATE_WORKER_VERSION_POLICY = resolveActionPolicy("worker.resource.version.create");
const DEPLOY_VERSION_POLICY = resolveActionPolicy("worker.deployment.deploy");
const ROLLBACK_DEPLOYMENT_POLICY = resolveActionPolicy("worker.deployment.rollback");
const SET_SUBDOMAIN_POLICY = resolveActionPolicy("worker.subdomain.update");
const PUT_SECRET_POLICY = resolveActionPolicy("worker.secret.put");
const DELETE_SECRET_POLICY = resolveActionPolicy("worker.secret.delete");
const DELETE_SCRIPT_POLICY = resolveActionPolicy("worker.script.delete");
const DELETE_WORKER_RESOURCE_POLICY = resolveActionPolicy("worker.resource.delete");

// ============================================================================
// 2. Types
// ============================================================================

/** One uploaded Worker module stored in `ActionFileStore`. */
export interface StoredWorkerModule {
  readonly filename: string;
  readonly contentType: WorkerModuleContentType;
  readonly file: ActionFileReference;
  readonly preview?: string;
}

/** Validated in-memory module before persisting to `ActionFileStore`. */
export interface ValidatedUploadModule {
  readonly filename: string;
  readonly contentType: WorkerModuleContentType;
  readonly bytes: Uint8Array;
  readonly preview?: string;
}

/** Validated result of `validateUploadVersionInput`. */
export interface ValidatedUploadVersionInput {
  readonly mainModule: string;
  readonly modules: readonly ValidatedUploadModule[];
  readonly totalBytes: number;
  readonly message?: string;
  readonly tag?: string;
  readonly alias?: string;
  readonly bindings?: readonly WorkerBindingInput[];
  readonly keepBindings: boolean;
  readonly compatibilityDate?: string;
  readonly compatibilityFlags?: readonly string[];
  readonly usageModel?: "standard" | "bundled" | "unbound";
  readonly settings?: Readonly<Record<string, WorkerJsonValue>>;
}

/** Classification of the live Worker's latest version state. */
export type LatestWorkerVersionState =
  | { readonly status: "version"; readonly versionId: string }
  | { readonly status: "empty" }
  | { readonly status: "unknown" };

/** Lightweight live baseline captured at staging and verified before applying a mutation. */
export interface WorkerLiveBaseline {
  readonly latestVersionId?: string | null;
  readonly latestVersionStatus?: "version" | "empty" | "unknown";
  readonly activeDeploymentId?: string | null;
  readonly subdomainEnabled?: boolean;
  readonly previewsEnabled?: boolean | null;
  readonly secretNames?: readonly string[] | null;
}

/** Journal payload for `uploadVersion`, `uploadVersionConfig`, and `uploadVersionAwaitDecision`. */
export interface NormalizedUploadVersionPayload {
  readonly mainModule: string;
  readonly modules: readonly StoredWorkerModule[];
  readonly totalBytes: number;
  readonly message?: string;
  readonly tag?: string;
  readonly alias?: string;
  readonly bindings?: readonly WorkerBindingInput[];
  readonly keepBindings: boolean;
  readonly inheritedBindingTypes?: readonly string[];
  readonly keepAssets?: boolean;
  readonly compatibilityDate?: string;
  readonly compatibilityFlags?: readonly string[];
  readonly usageModel?: "standard" | "bundled" | "unbound";
  readonly settings?: Readonly<Record<string, WorkerJsonValue>>;
  /** Merged full-replace runtime settings (carried forward from live settings + explicit overrides). */
  readonly outgoingSettings?: Readonly<Record<string, WorkerJsonValue>>;
  /** True when staging verified this upload targets a 0-version Worker. */
  readonly isZeroVersion?: boolean;
  /** Provisional version handle bound to the provider UUID once the upload succeeds. */
  readonly provisionalVersionId?: string;
  /** True when this upload drops or overrides a live Worker secret and requires Workers Admin on dispatch. */
  readonly requiresAdminScope?: boolean;
  readonly autoApproved: boolean;
  readonly baseline?: WorkerLiveBaseline;
}

/** Journal payload for `deployVersion`. */
export interface NormalizedDeployVersionPayload {
  readonly versions: readonly { readonly versionId: string; readonly percentage: number }[];
  readonly message?: string;
  readonly baseline?: WorkerLiveBaseline;
}

/** Journal payload for `rollbackDeployment`. */
export interface NormalizedRollbackDeploymentPayload {
  readonly versionId: string;
  readonly message?: string;
  readonly baseline?: WorkerLiveBaseline;
}

/** Journal payload for `setSubdomain`. */
export interface NormalizedSetSubdomainPayload {
  readonly enabled: boolean;
  readonly previewsEnabled?: boolean;
  readonly effectivePreviewsEnabled?: boolean | null;
  readonly baseline?: WorkerLiveBaseline;
}

/** Journal payload for `putSecret`. */
export interface NormalizedPutSecretPayload {
  readonly name: string;
  readonly secretHandle: string;
  readonly secretLength: number;
  readonly baseline?: WorkerLiveBaseline;
}

/** Journal payload for `deleteSecret`. */
export interface NormalizedDeleteSecretPayload {
  readonly name: string;
  readonly baseline?: WorkerLiveBaseline;
}

/** Journal payload for `deleteScript`. */
export interface NormalizedDeleteScriptPayload {
  readonly baseline?: WorkerLiveBaseline;
}

/** Map of all action kinds handled by `CloudflareWorkerScriptGatekeeper`. */
export type WorkerActionMap = {
  uploadVersion: NormalizedUploadVersionPayload;
  uploadVersionConfig: NormalizedUploadVersionPayload;
  uploadVersionAwaitDecision: NormalizedUploadVersionPayload;
  deployVersion: NormalizedDeployVersionPayload;
  rollbackDeployment: NormalizedRollbackDeploymentPayload;
  setSubdomain: NormalizedSetSubdomainPayload;
  putSecret: NormalizedPutSecretPayload;
  deleteSecret: NormalizedDeleteSecretPayload;
  deleteScript: NormalizedDeleteScriptPayload | undefined;
};

/** Tagged action union stored in `ActionJournal`. */
export type WorkerTaggedAction = TaggedAction<WorkerActionMap>;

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

/** Durable creation receipt written once `applyCreation()` succeeds. */
export interface CreatedWorkerReceipt {
  readonly userObjectId: string;
  readonly accountId: string;
  readonly scriptName: string;
  readonly authorityId: string;
  readonly creationFence: string;
  readonly workerId?: string;
}

/** Host capabilities provided by `CloudflareWorkerScriptGatekeeper` to action handlers. */
export interface WorkerActionHost {
  readonly accountId: string | undefined;
  readonly scriptName: string;
  readonly workerId?: string | undefined;
  readonly files: ActionFileStore;
  readonly getToken: (opts?: AccessTokenOptions) => Promise<string>;
  /** Resolves a Cloudflare access token and atomically verifies `WORKER_CREATION_SCOPES` (Workers Admin). */
  readonly getAdminToken?: (opts?: AccessTokenOptions) => Promise<string>;
  readonly getAuthority: () => Promise<string>;
  readonly getGrantedScopes: () => Promise<readonly string[]>;
  /** Serializes baseline verification + mutation dispatch across all gatekeeper facets for the same Worker. */
  readonly withExclusiveWorkerMutationLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  /** Durable provisional-ID mapping for uploaded Worker version handles. */
  readonly versionIds?: ProvisionalIds<string>;
  readonly storePendingSecret?: (handle: string, value: string) => Promise<void>;
  readonly readPendingSecret?: (handle: string) => Promise<string | undefined>;

  readonly deletePendingSecret?: (handle: string) => Promise<void>;
}

/** Bound Worker host guaranteed to have an `accountId`. */
export interface BoundWorkerActionHost extends WorkerActionHost {
  readonly accountId: string;
}

/** Normalized Worker version list entry returned by Cloudflare. */
export type LiveWorkerVersionListItem = WorkersVersionItemShort;

// ============================================================================
// 3. Validation & Normalization Helpers
// ============================================================================

/** Ensures the Worker gatekeeper is bound to an account before running actions or reads. */
export function requireBoundHost(host: WorkerActionHost): BoundWorkerActionHost {
  if (!host.accountId) {
    throw new ActionApplyError(
      `Worker "${host.scriptName}" has not been created yet; approve creation before running Worker operations.`,
    );
  }
  return host as BoundWorkerActionHost;
}

/** Validates whether a persisted `CreatedWorkerReceipt` can be idempotently replayed. */
export function validateCreatedWorkerReceiptReplay(
  receipt: CreatedWorkerReceipt,
  approverUserObjectId: string,
  accountId: string,
  scriptName?: string,
): CreatedWorkerReceipt {
  const verdict = validateCreationReceiptReplay(
    {
      userObjectId: receipt.userObjectId,
      accountId: receipt.accountId,
      resourceKind: "worker-script",
      resourceId: receipt.scriptName,
      authorityId: receipt.authorityId,
      creationFence: receipt.creationFence,
      createdAt: "",
    },
    approverUserObjectId,
    accountId,
    scriptName,
  );
  if (!verdict.valid) {
    if (verdict.reason === "cross_owner_replay_rejected") {
      throw new Error(
        `Cloudflare Worker "${receipt.scriptName}" was already created under another Cloudflare connection. Ask that connection owner to approve it.`,
      );
    }
    if (verdict.reason === "cross_account_replay_rejected") {
      throw new Error(
        `Cloudflare Worker "${receipt.scriptName}" was already created in Cloudflare account ${receipt.accountId}, not ${accountId}.`,
      );
    }
    throw new Error(
      `Cloudflare Worker "${receipt.scriptName}" does not match target Worker "${scriptName}".`,
    );
  }
  return receipt;
}

/** Resolves the authority fence generation used when applying an action across creation. */
export function resolveCreatedWorkerActionFence(params: {
  readonly currentAuthority: string;
  readonly recordFenceGeneration: string | undefined;
  readonly receipt: CreatedWorkerReceipt | undefined;
  readonly userObjectId: string | undefined;
  readonly accountId: string | undefined;
}): string {
  return resolveCreationActionFence(params);
}

const ALLOWED_MODULE_CONTENT_TYPES = new Set<WorkerModuleContentType>([
  "application/javascript+module", "application/javascript", "text/javascript",
  "application/source-map", "text/plain", "application/wasm", "application/octet-stream",
]);

/** Infers a valid Worker module MIME type from an explicit type or filename extension. */
export function inferModuleContentType(mod: {
  readonly filename: string;
  readonly contentType?: string;
}): WorkerModuleContentType {
  if (mod.contentType) return normalizeMediaType(mod.contentType) as WorkerModuleContentType;
  const inferred = inferContentTypeFromFilename(mod.filename) as WorkerModuleContentType;
  return ALLOWED_MODULE_CONTENT_TYPES.has(inferred) ? inferred : "application/octet-stream";
}

/** Validates a Worker module filename using the compiled Forge upload blob spec. */
export function validateModuleFilename(raw: string): string {
  return validateUploadBlobPartFilename(raw, UPLOAD_MULTIPART_SPEC);
}

/** Validates and trims an optional Cloudflare Workers version/deployment message. */
export function normalizeWorkersMessage(raw: unknown, label = "Message"): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new Error(`${label} must be a string.`);
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const byteLength = new TextEncoder().encode(trimmed).byteLength;
  if (byteLength > MAX_WORKERS_MESSAGE_BYTES) {
    throw new Error(
      `${label} is ${byteLength} UTF-8 bytes, exceeding Cloudflare's ${MAX_WORKERS_MESSAGE_BYTES}-byte limit.`,
    );
  }
  return trimmed;
}

/**
 * Validates that a Worker secret value is well-formed UTF-16 (no unpaired surrogates that
 * UTF-8 encoding would silently replace with U+FFFD) and fits within Cloudflare's 5 KB UTF-8
 * limit, without ever echoing the value.
 */
export function assertSecretValueWithinLimit(secretValue: string): number {
  if (secretValue.length === 0) throw new Error("Secret value must be non-empty.");
  if (!secretValue.isWellFormed()) {
    throw new Error(
      "Secret value must be a well-formed UTF-16 string without unpaired surrogates.",
    );
  }
  const byteLength = new TextEncoder().encode(secretValue).byteLength;
  if (byteLength > MAX_SECRET_VALUE_BYTES) {
    throw new Error(
      `Secret value is ${byteLength} UTF-8 bytes, exceeding Cloudflare's ${MAX_SECRET_VALUE_BYTES}-byte (5 KB) secret size limit.`,
    );
  }
  return byteLength;
}

/**
 * Rejects secret names that echo or embed the secret value before any name-bearing error,
 * journal entry, or approval card is written, without echoing either input.
 */
export function assertSecretNameDoesNotLeakValue(secretName: string, secretValue: string): void {
  if (secretValue.length === 0) return;
  const escaped = JSON.stringify(secretValue).slice(1, -1);
  if (
    secretName.includes(secretValue) ||
    (escaped !== secretValue && secretName.includes(escaped))
  ) {
    throw new Error("Worker secret name cannot contain the secret value.");
  }
}

/** Validates a canonical Worker version UUID (or provisional upload handle when allowed). */
export function validateTargetVersionId(
  rawId: unknown,
  emptyMessage?: string,
  opts?: { readonly allowProvisional?: boolean },
): string {
  const versionId = typeof rawId === "string" ? rawId.trim() : "";
  if (versionId.length === 0) {
    throw new Error(emptyMessage ?? "Target versionId must be a non-empty Worker version UUID.");
  }
  if (opts?.allowProvisional && isProvisionalVersionId(versionId)) {
    return versionId.toLowerCase();
  }
  if (!FULL_VERSION_UUID_PATTERN.test(versionId)) {
    throw new Error(
      `Invalid target version ID "${versionId}": Cloudflare deployments require a full version UUID. Call listVersions to find the full UUID.`,
    );
  }
  return versionId.toLowerCase();
}

/** Computes a bounded UTF-8 text preview for a non-binary module if it fits within budget. */
export function computeModuleTextPreview(
  filename: string,
  contentType: string,
  bytes: Uint8Array,
  previewedBytesSoFar: number,
): string | undefined {
  if (isBinaryBlobPart(filename, contentType, DOWNLOAD_BLOB_SPEC)) return undefined;
  if (
    !computeUploadPreviewAllowance(bytes.byteLength, previewedBytesSoFar, UPLOAD_MULTIPART_SPEC)
  ) {
    return undefined;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Validates a JSON value recursively for Worker settings and `json` bindings. */
export function validateWorkerJsonValue(value: unknown, label: string, depth = 0): WorkerJsonValue {
  if (depth > MAX_JSON_DEPTH) {
    throw new Error(`${label} exceeds maximum JSON nesting depth (${MAX_JSON_DEPTH}).`);
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error(`${label} contains a non-finite number.`);
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) => validateWorkerJsonValue(item, `${label}[${idx}]`, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, WorkerJsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        throw new Error(`${label} contains forbidden property key "${k}".`);
      }
      if (v !== undefined) out[k] = validateWorkerJsonValue(v, `${label}.${k}`, depth + 1);
    }
    return out;
  }
  throw new Error(`${label} requires a valid JSON value (found ${typeof value}).`);
}

const SIMPLE_BINDING_SPECS: Readonly<
  Record<string, { readonly req?: readonly string[]; readonly opt?: readonly string[] }>
> = {
  kv_namespace: { req: ["namespace_id"] },
  d1: { req: ["id"] },
  r2_bucket: { req: ["bucket_name"], opt: ["jurisdiction"] },
  service: { req: ["service"], opt: ["entrypoint", "environment"] },
  queue: { req: ["queue_name"] },
  ai: {},
  images: {},
  browser: {},
  version_metadata: {},
  assets: {},
  vectorize: { req: ["index_name"] },
  hyperdrive: { req: ["id"] },
  analytics_engine: { req: ["dataset"] },
  workflow: { req: ["workflow_name"], opt: ["class_name", "script_name"] },
  secrets_store_secret: { req: ["store_id", "secret_name"] },
  mtls_certificate: { req: ["certificate_id"] },
  pipelines: { req: ["pipeline"] },
  dispatch_namespace: { req: ["namespace"] },
};
const VALID_R2_JURISDICTIONS = new Set(["eu", "fedramp", "fedramp-high", "us"]);

function pickNonEmptyString(
  rec: Record<string, unknown>,
  bName: string,
  key: string,
  required: boolean,
): string | undefined {
  const val = rec[key];
  if (val === undefined) {
    if (required) throw new Error(`Binding "${bName}" requires a non-empty string "${key}".`);
    return undefined;
  }
  if (typeof val !== "string" || val.trim().length === 0) {
    throw new Error(`Binding "${bName}" field "${key}" must be a non-empty string.`);
  }
  return val.trim();
}

/** Validates non-secret Worker binding declarations (rejects secret bindings). */
export function validateWorkerBindingInputs(
  rawBindings: readonly WorkerBindingInput[] | undefined,
): WorkerBindingInput[] | undefined {
  if (rawBindings === undefined) return undefined;
  if (!Array.isArray(rawBindings)) {
    throw new Error("bindings must be an array of WorkerBindingInput entries.");
  }
  const seen = new Set<string>();
  const out: WorkerBindingInput[] = [];
  for (const raw of rawBindings) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("Every Worker binding must be an object with 'name' and 'type'.");
    }
    const rec = raw as Record<string, unknown>;
    const name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
    if (!name) throw new Error("Every Worker binding must specify a non-empty 'name'.");
    if (seen.has(name)) throw new Error(`Duplicate Worker binding name "${name}".`);
    seen.add(name);
    const type = typeof rec["type"] === "string" ? rec["type"].trim() : "";
    if (type === "secret_text" || type === "secret_key") {
      throw new Error(
        `Binding "${name}" has secret type "${type}". Secret values must never be passed to uploadVersion; use putSecret({ name, text }) instead.`,
      );
    }

    const simple = SIMPLE_BINDING_SPECS[type];
    if (simple) {
      const normalized: Record<string, unknown> = { name, type };
      for (const k of simple.req ?? []) normalized[k] = pickNonEmptyString(rec, name, k, true);
      for (const k of simple.opt ?? []) {
        const v = pickNonEmptyString(rec, name, k, false);
        if (v !== undefined) normalized[k] = v;
      }
      if (
        type === "r2_bucket" &&
        normalized["jurisdiction"] &&
        !VALID_R2_JURISDICTIONS.has(String(normalized["jurisdiction"]))
      ) {
        throw new Error(
          `Binding "${name}" R2 jurisdiction must be "eu", "fedramp", "fedramp-high", or "us".`,
        );
      }
      out.push(normalized as unknown as WorkerBindingInput);
    } else if (type === "plain_text") {
      if (typeof rec["text"] !== "string") {
        throw new Error(`Binding "${name}" of type "plain_text" requires a string "text" field.`);
      }
      out.push({ name, type: "plain_text", text: rec["text"] });
    } else if (type === "json") {
      if (!("json" in rec) || rec["json"] === undefined) {
        throw new Error(`Binding "${name}" of type "json" requires a "json" field.`);
      }
      out.push({
        name,
        type: "json",
        json: validateWorkerJsonValue(rec["json"], `Binding "${name}".json`),
      });
    } else if (type === "durable_object_namespace") {
      const class_name = pickNonEmptyString(rec, name, "class_name", false);
      const namespace_id = pickNonEmptyString(rec, name, "namespace_id", false);
      const script_name = pickNonEmptyString(rec, name, "script_name", false);
      const environment = pickNonEmptyString(rec, name, "environment", false);
      if (!class_name && !namespace_id) {
        throw new Error(
          `Binding "${name}" of type "durable_object_namespace" requires "class_name" or "namespace_id".`,
        );
      }
      out.push({
        name,
        type: "durable_object_namespace",
        ...(class_name ? { class_name } : {}),
        ...(namespace_id ? { namespace_id } : {}),
        ...(script_name ? { script_name } : {}),
        ...(environment ? { environment } : {}),
      });
    } else if (type === "send_email") {
      const destination_address = pickNonEmptyString(rec, name, "destination_address", false);
      const pickArr = (key: string): string[] | undefined => {
        const v = rec[key];
        if (v === undefined) return undefined;
        if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || x.trim().length === 0)) {
          throw new Error(
            `Binding "${name}" field "${key}" must be an array of non-empty strings.`,
          );
        }
        return v.map((x) => x.trim());
      };
      const allowed_destination_addresses = pickArr("allowed_destination_addresses");
      const allowed_sender_addresses = pickArr("allowed_sender_addresses");
      out.push({
        name,
        type: "send_email",
        ...(destination_address ? { destination_address } : {}),
        ...(allowed_destination_addresses ? { allowed_destination_addresses } : {}),
        ...(allowed_sender_addresses ? { allowed_sender_addresses } : {}),
      });
    } else if (type === "ratelimit") {
      const namespace_id = pickNonEmptyString(rec, name, "namespace_id", true)!;
      if (!/^[1-9]\d*$/.test(namespace_id)) {
        throw new Error(
          `Binding "${name}" of type "ratelimit" requires "namespace_id" to be a positive integer string.`,
        );
      }
      const simpleCfg = rec["simple"] as Record<string, unknown> | undefined;
      const limit = simpleCfg?.["limit"];
      const period = simpleCfg?.["period"];
      if (
        typeof limit !== "number" ||
        !Number.isFinite(limit) ||
        limit <= 0 ||
        (period !== 10 && period !== 60)
      ) {
        throw new Error(
          `Binding "${name}" of type "ratelimit" requires "simple.limit" > 0 and "simple.period" of 10 or 60.`,
        );
      }
      out.push({ name, type: "ratelimit", namespace_id, simple: { limit, period } });
    } else {
      throw new Error(`Unsupported Worker binding type "${type || "(empty)"}" for "${name}".`);
    }
  }
  return out;
}

/** Serializes agent-facing bindings into Cloudflare's upload schema. */
export function serializeWorkerBindingsForCloudflare(
  bindings: readonly WorkerBindingInput[],
): WorkersBindingItem[] {
  return bindings.map((binding) =>
    binding.type === "d1"
      ? ({ name: binding.name, type: "d1", database_id: binding.id } as WorkersBindingItem)
      : (binding as unknown as WorkersBindingItem),
  );
}

/** Validates an `uploadVersion` input payload against compiled size, filename, binding, and metadata limits. */
export function validateUploadVersionInput(
  input: UploadWorkerVersionInput,
  scriptName?: string,
): ValidatedUploadVersionInput {
  if (!Array.isArray(input.modules) || input.modules.length === 0) {
    throw new Error("Upload must include at least one module in `modules`.");
  }
  if (input.modules.length > MAX_UPLOAD_MODULES) {
    throw new Error(`Upload exceeds maximum module count (${MAX_UPLOAD_MODULES}).`);
  }

  const mainModule = validateModuleFilename(input.mainModule);
  const encoder = new TextEncoder();
  const seen = new Set<string>();
  const modules: ValidatedUploadModule[] = [];
  let totalBytes = 0;
  let previewedBytes = 0;

  for (const rawMod of input.modules) {
    const filename = validateModuleFilename(rawMod.filename);
    if (seen.has(filename)) throw new Error(`Duplicate module filename "${filename}".`);
    seen.add(filename);

    const hasContent = "content" in rawMod && rawMod.content !== undefined;
    const hasBase64 = "contentBase64" in rawMod && rawMod.contentBase64 !== undefined;
    if (Number(hasContent) + Number(hasBase64) !== 1) {
      throw new Error(
        `Module "${filename}" must specify exactly one of "content" or "contentBase64".`,
      );
    }

    const explicitContentType =
      rawMod.contentType !== undefined ? normalizeMediaType(rawMod.contentType) : undefined;
    if (rawMod.contentType !== undefined && !explicitContentType) {
      throw new Error(`Module "${filename}" contentType must be a non-empty MIME type.`);
    }

    let bytes: Uint8Array;
    let preview: string | undefined;
    const resolvedContentType =
      (explicitContentType as WorkerModuleContentType | undefined) ??
      inferModuleContentType({ filename });

    if (hasBase64) {
      const contentBase64 = (rawMod as { contentBase64: unknown }).contentBase64;
      if (typeof contentBase64 !== "string") {
        throw new Error(`Module "${filename}" contentBase64 must be a string.`);
      }
      const estimatedBytes = Math.floor((contentBase64.replace(/\s+/g, "").length * 3) / 4);
      if (totalBytes + estimatedBytes > MAX_UPLOAD_TOTAL_BYTES + 3) {
        throw new Error(
          `Total module payload exceeds ${Math.floor(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MiB limit.`,
        );
      }
      try {
        bytes = base64ToUint8Array(contentBase64);
      } catch {
        // oxlint-disable-next-line eslint/preserve-caught-error -- avoid echoing raw base64 payload
        throw new Error(`Module "${filename}" has invalid base64 contentBase64.`);
      }
      preview = computeModuleTextPreview(filename, resolvedContentType, bytes, previewedBytes);
    } else {
      const content = (rawMod as { content: unknown }).content;
      if (typeof content !== "string") {
        throw new Error(`Module "${filename}" content must be a string.`);
      }
      bytes = encoder.encode(content);
      if (computeUploadPreviewAllowance(bytes.byteLength, previewedBytes, UPLOAD_MULTIPART_SPEC)) {
        preview = content;
      }
    }

    if (totalBytes + bytes.byteLength > MAX_UPLOAD_TOTAL_BYTES) {
      throw new Error(
        `Total module payload exceeds ${Math.floor(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MiB limit.`,
      );
    }
    if (preview !== undefined) previewedBytes += bytes.byteLength;
    totalBytes += bytes.byteLength;
    modules.push({
      filename,
      contentType: resolvedContentType,
      bytes,
      ...(preview !== undefined ? { preview } : {}),
    });
  }

  if (!seen.has(mainModule)) {
    throw new Error(`mainModule "${mainModule}" was not found in modules.`);
  }

  const message = normalizeWorkersMessage(input.message, "Version message");
  const tag = input.tag !== undefined ? input.tag.trim() || undefined : undefined;
  if (tag !== undefined && encoder.encode(tag).byteLength > MAX_VERSION_TAG_BYTES) {
    throw new Error(`Version tag must be ${MAX_VERSION_TAG_BYTES} UTF-8 bytes or fewer.`);
  }

  const alias = input.alias !== undefined ? input.alias.trim() || undefined : undefined;
  if (alias !== undefined) {
    if (!PREVIEW_ALIAS_PATTERN.test(alias)) {
      throw new Error(
        `Invalid version alias "${alias}": preview aliases must begin with a lowercase letter and contain only lowercase ASCII letters, digits, and dashes (max ${MAX_PREVIEW_URL_LABEL_LENGTH} chars).`,
      );
    }
    if (
      scriptName !== undefined &&
      alias.length + 1 + scriptName.length > MAX_PREVIEW_URL_LABEL_LENGTH
    ) {
      throw new Error(
        `Version alias "${alias}" combined with Worker name "${scriptName}" exceeds Cloudflare's ${MAX_PREVIEW_URL_LABEL_LENGTH}-character DNS label limit for preview URLs.`,
      );
    }
  }

  const compatibilityDate =
    input.compatibilityDate !== undefined ? input.compatibilityDate.trim() : undefined;
  if (compatibilityDate !== undefined && !COMPATIBILITY_DATE_PATTERN.test(compatibilityDate)) {
    throw new Error(`compatibilityDate must use YYYY-MM-DD format (got "${compatibilityDate}").`);
  }

  let compatibilityFlags: readonly string[] | undefined;
  if (input.compatibilityFlags !== undefined) {
    if (
      !Array.isArray(input.compatibilityFlags) ||
      input.compatibilityFlags.some((flag) => typeof flag !== "string" || flag.trim().length === 0)
    ) {
      throw new Error("compatibilityFlags must be an array of non-empty strings.");
    }
    compatibilityFlags = input.compatibilityFlags.map((flag) => flag.trim());
  }

  if (
    input.usageModel !== undefined &&
    input.usageModel !== "standard" &&
    input.usageModel !== "bundled" &&
    input.usageModel !== "unbound"
  ) {
    throw new Error(`Invalid usageModel "${String(input.usageModel)}".`);
  }

  const keepBindings = input.keepBindings !== undefined ? Boolean(input.keepBindings) : true;
  const bindings = validateWorkerBindingInputs(input.bindings);

  let settings: Record<string, WorkerJsonValue> | undefined;
  if (input.settings !== undefined) {
    if (
      typeof input.settings !== "object" ||
      input.settings === null ||
      Array.isArray(input.settings)
    ) {
      throw new Error("settings must be a plain JSON object.");
    }
    settings = {};
    for (const [k, v] of Object.entries(input.settings)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") {
        throw new Error(`settings contains forbidden property key "${k}".`);
      }
      if (v === undefined) continue;
      const dedicatedField = DEDICATED_UPLOAD_SETTING_FIELDS[k];
      if (dedicatedField !== undefined) {
        throw new Error(
          `settings.${k} is not allowed; pass top-level "${dedicatedField}" instead.`,
        );
      }
      if (!ALLOWED_UPLOAD_SETTINGS_KEYS.has(k)) {
        const allowed = Array.from(ALLOWED_UPLOAD_SETTINGS_KEYS).toSorted().join(", ");
        throw new Error(
          `Unsupported settings key "${k}". Allowed runtime settings overrides: ${allowed}.`,
        );
      }
      settings[k] = validateWorkerJsonValue(v, `settings.${k}`);
    }
  }

  return {
    mainModule,
    modules,
    totalBytes,
    ...(message !== undefined ? { message } : {}),
    ...(tag !== undefined ? { tag } : {}),
    ...(alias !== undefined ? { alias } : {}),
    ...(bindings !== undefined ? { bindings } : {}),
    keepBindings,
    ...(compatibilityDate !== undefined ? { compatibilityDate } : {}),
    ...(compatibilityFlags !== undefined ? { compatibilityFlags } : {}),
    ...(input.usageModel !== undefined ? { usageModel: input.usageModel } : {}),
    ...(settings !== undefined && Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

/** Validates and normalizes `setSubdomain` input. */
export function normalizeSetSubdomainInput(
  input: SetWorkerSubdomainInput,
  scriptName?: string,
): NormalizedSetSubdomainPayload {
  if (typeof input.enabled !== "boolean") {
    throw new Error("setSubdomain requires a boolean 'enabled' field.");
  }
  if (input.previewsEnabled !== undefined && typeof input.previewsEnabled !== "boolean") {
    throw new Error("setSubdomain 'previewsEnabled' must be a boolean when provided.");
  }
  if (
    input.previewsEnabled === true &&
    scriptName !== undefined &&
    scriptName.length > MAX_PREVIEW_WORKER_NAME_LENGTH
  ) {
    throw new Error(
      `Worker name "${scriptName}" is ${scriptName.length} characters; Cloudflare preview URLs require Worker names of ${MAX_PREVIEW_WORKER_NAME_LENGTH} characters or fewer.`,
    );
  }
  return {
    enabled: input.enabled,
    ...(input.previewsEnabled !== undefined ? { previewsEnabled: input.previewsEnabled } : {}),
  };
}

/** Validates and normalizes `deployVersion` input. */
export function normalizeDeployVersionInput(
  input: DeployWorkerVersionInput,
  opts?: { readonly allowProvisional?: boolean },
): NormalizedDeployVersionPayload {
  if (!Array.isArray(input.versions) || input.versions.length === 0) {
    throw new Error("deployVersion requires at least one target version split.");
  }
  if (input.versions.length > MAX_DEPLOYMENT_VERSION_SPLITS) {
    throw new Error(
      `Cloudflare deployments support at most ${MAX_DEPLOYMENT_VERSION_SPLITS} version splits (got ${input.versions.length}).`,
    );
  }
  const seen = new Set<string>();
  const versions: { versionId: string; percentage: number }[] = [];
  let total = 0;
  for (const split of input.versions) {
    const versionId = validateTargetVersionId(
      split.versionId,
      "Every deployment split must specify a non-empty versionId.",
      opts,
    );
    if (seen.has(versionId))
      throw new Error(`Duplicate versionId "${versionId}" in deployment split.`);
    seen.add(versionId);
    if (
      typeof split.percentage !== "number" ||
      !Number.isFinite(split.percentage) ||
      split.percentage < 0 ||
      split.percentage > 100
    ) {
      throw new Error(
        `Invalid percentage (${String(split.percentage)}) for version "${versionId}". Must be between 0 and 100 (inclusive).`,
      );
    }
    total += split.percentage;
    versions.push({ versionId, percentage: split.percentage });
  }
  if (Math.abs(total - 100) > 1e-6) {
    throw new Error(`Deployment version percentages must sum to 100 (got ${total}).`);
  }
  const message = normalizeWorkersMessage(input.message, "Deployment message");
  return { versions, ...(message !== undefined ? { message } : {}) };
}

/** Validates and normalizes `rollbackDeployment` input. */
export function normalizeRollbackDeploymentInput(
  input: RollbackWorkerInput,
  opts?: { readonly allowProvisional?: boolean },
): NormalizedRollbackDeploymentPayload {
  const versionId = validateTargetVersionId(
    input.versionId,
    "rollbackDeployment requires a non-empty target versionId.",
    opts,
  );
  const message = normalizeWorkersMessage(input.message, "Rollback message");
  return { versionId, ...(message !== undefined ? { message } : {}) };
}

/** Returns any `ActionFileStore` handles referenced by a journal action. */
export function fileHandlesForAction(action: WorkerTaggedAction): string[] {
  if (
    action.kind === "uploadVersion" ||
    action.kind === "uploadVersionConfig" ||
    action.kind === "uploadVersionAwaitDecision"
  ) {
    return action.payload.modules.map((mod) => mod.file.handle);
  }
  return [];
}

/** Best-effort deletion of stored upload module blobs from `ActionFileStore`. */
export function releaseUploadModules(
  payload: NormalizedUploadVersionPayload,
  host: WorkerActionHost,
): void {
  for (const mod of payload.modules) {
    host.files.delete(mod.file);
  }
}

// ============================================================================
// 4. Live Cloudflare API Helpers & Guarded Execution
// ============================================================================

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
    readonly timeoutMs?: number;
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
        ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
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

const UPLOAD_FIELD_RULES = WORKER_UPLOAD_FULL_REPLACE_SPEC?.fieldRules ?? {};
const MERGEABLE_OBJECT_SETTING_KEYS = new Set<string>(["limits", "cache_options"]);

function canonicalizeJsonValue(value: WorkerJsonValue): WorkerJsonValue {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, WorkerJsonValue> = {};
    for (const [k, v] of Object.entries(value).toSorted(([a], [b]) => a.localeCompare(b))) {
      out[k] = canonicalizeJsonValue(v);
    }
    return out;
  }
  return value;
}

/** Normalizes a runtime setting value using compiled `fieldRules` (set-arrays, allowed subkeys, omission rules). */
function normalizeRuntimeSettingValue(
  key: string,
  value: WorkerJsonValue | undefined,
): WorkerJsonValue | undefined {
  if (value === undefined || value === null) return undefined;
  const rule = UPLOAD_FIELD_RULES[key];
  if (rule?.isSetArray && Array.isArray(value)) {
    return Array.from(
      new Set(value.filter((item): item is string => typeof item === "string")),
    ).toSorted();
  }
  if (rule?.allowedSubkeys && typeof value === "object" && !Array.isArray(value)) {
    const allowed = new Set<string>(rule.allowedSubkeys);
    const projected: Record<string, WorkerJsonValue> = {};
    for (const [subKey, subVal] of Object.entries(value).toSorted(([a], [b]) =>
      a.localeCompare(b),
    )) {
      if (allowed.has(subKey) && subVal !== undefined && subVal !== null) {
        projected[subKey] = canonicalizeJsonValue(subVal);
      }
    }
    if (
      rule.requiredSubkeys &&
      rule.requiredSubkeys.some((reqKey) => projected[reqKey] === undefined)
    ) {
      return undefined;
    }
    if (rule.omitEmptyObject && Object.keys(projected).length === 0) return undefined;
    return projected;
  }
  if (rule?.omitEmptyString && value === "") return undefined;
  if (
    rule?.omitEmptyObject &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === 0
  ) {
    return undefined;
  }
  return canonicalizeJsonValue(value);
}

/** Extracts live auto-carry runtime settings and any unmodeled live fields from a raw Cloudflare settings/version object. */
export function extractLiveRuntimeSettings(raw: Record<string, unknown> | null | undefined): {
  readonly settings: Record<string, WorkerJsonValue>;
  readonly unmodeledKeys: readonly string[];
} {
  const settings: Record<string, WorkerJsonValue> = {};
  const unmodeledKeys: string[] = [];
  if (!raw) return { settings, unmodeledKeys };

  const autoCarry = new Set(
    WORKER_UPLOAD_FULL_REPLACE_SPEC?.autoCarryFields ?? [
      "compatibility_date",
      "compatibility_flags",
      "usage_model",
      "cache_options",
      "limits",
      "placement",
    ],
  );
  const ignored = new Set([
    ...(WORKER_UPLOAD_FULL_REPLACE_SPEC?.ignoredReadFields ?? []),
    ...(WORKER_UPLOAD_FULL_REPLACE_SPEC?.managedFields ?? []),
    "id",
    "number",
    "created_on",
    "updated_on",
    "source",
    "author_email",
    "author_id",
    "startup_time_ms",
    "resources",
    "modules",
    "bindings",
    "env",
    "handlers",
    "etag",
    "script",
    "metadata",
    "assets",
    "observability",
    "logpush",
    "tail_consumers",
    "tags",
    "migrations",
  ]);

  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (autoCarry.has(key)) {
      if (value !== null) {
        const rule = UPLOAD_FIELD_RULES[key];
        if (rule?.allowedSubkeys && typeof value === "object" && !Array.isArray(value)) {
          const allowed = new Set<string>(rule.allowedSubkeys);
          for (const [subKey, subVal] of Object.entries(value as Record<string, unknown>)) {
            if (!allowed.has(subKey) && subVal !== undefined && subVal !== null) {
              unmodeledKeys.push(`${key}.${subKey}`);
            }
          }
        }
        const normalized = normalizeRuntimeSettingValue(key, value as WorkerJsonValue);
        if (normalized !== undefined) {
          settings[key] = normalized;
        }
      }
    } else if (!ignored.has(key) && value !== null) {
      unmodeledKeys.push(key);
    }
  }
  return { settings, unmodeledKeys: unmodeledKeys.toSorted() };
}

/**
 * Merges live runtime settings from `/settings` and the pinned modern `WorkersVersion`.
 * Non-null fields from the pinned version take precedence so version-scoped settings
 * (such as `limits` or `placement`) omitted from `/settings` are carried forward.
 */
export function mergeLiveRuntimeSource(
  liveSettingsRaw: Record<string, unknown> | null,
  modernVersionRaw: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (!liveSettingsRaw && !modernVersionRaw) return null;
  if (!liveSettingsRaw) return modernVersionRaw;
  if (!modernVersionRaw) return liveSettingsRaw;
  const merged: Record<string, unknown> = { ...liveSettingsRaw };
  for (const [key, value] of Object.entries(modernVersionRaw)) {
    if (value !== undefined && value !== null) {
      merged[key] = value;
    }
  }
  return merged;
}

/** Computes outgoing full-replace runtime settings + changed/cleared/dropped keys for `uploadVersion` policy evaluation. */
export function projectUploadRuntimeSettings(
  liveRaw: Record<string, unknown> | null,
  validated: ValidatedUploadVersionInput,
): {
  readonly outgoingSettings: Record<string, WorkerJsonValue>;
  readonly runtimeChangedKeys: readonly string[];
  readonly clearedRuntimeKeys: readonly string[];
  readonly unmodeledDroppedKeys: readonly string[];
} {
  const { settings: liveSettings, unmodeledKeys } = extractLiveRuntimeSettings(liveRaw);
  const outgoing: Record<string, WorkerJsonValue> = { ...liveSettings };
  const overrides: Record<string, WorkerJsonValue> = { ...validated.settings };
  if (validated.compatibilityDate !== undefined)
    overrides["compatibility_date"] = validated.compatibilityDate;
  if (validated.compatibilityFlags !== undefined)
    overrides["compatibility_flags"] = [...validated.compatibilityFlags];
  if (validated.usageModel !== undefined) overrides["usage_model"] = validated.usageModel;

  const runtimeChangedKeys: string[] = [];
  const clearedRuntimeKeys: string[] = [];

  for (const [key, val] of Object.entries(overrides).toSorted(([a], [b]) => a.localeCompare(b))) {
    const rule = UPLOAD_FIELD_RULES[key];
    const prev = liveSettings[key];
    let nextValue: WorkerJsonValue | undefined;
    let clearedSubkey = false;

    if (val === null) {
      nextValue = undefined;
    } else if (
      MERGEABLE_OBJECT_SETTING_KEYS.has(key) &&
      typeof val === "object" &&
      !Array.isArray(val)
    ) {
      const merged: Record<string, WorkerJsonValue> =
        prev !== undefined && prev !== null && typeof prev === "object" && !Array.isArray(prev)
          ? { ...(prev as Readonly<Record<string, WorkerJsonValue>>) }
          : {};
      for (const [subKey, subVal] of Object.entries(val)) {
        if (subVal === null) {
          if (subKey in merged) clearedSubkey = true;
          delete merged[subKey];
        } else if (subVal !== undefined) {
          merged[subKey] = subVal;
        }
      }
      if (rule?.requiredSubkeys && Object.keys(merged).length > 0) {
        const missing = rule.requiredSubkeys.filter((reqKey) => merged[reqKey] === undefined);
        if (missing.length > 0) {
          throw new Error(
            `Runtime setting "${key}" requires ${missing.map((m) => `"${m}"`).join(", ")} when setting ${Object.keys(merged).join(", ")}.`,
          );
        }
      }
      nextValue = normalizeRuntimeSettingValue(key, merged);
    } else {
      if (
        rule?.requiredSubkeys &&
        typeof val === "object" &&
        !Array.isArray(val) &&
        Object.keys(val).length > 0
      ) {
        const missing = rule.requiredSubkeys.filter((reqKey) => val[reqKey] === undefined);
        if (missing.length > 0) {
          throw new Error(
            `Runtime setting "${key}" requires ${missing.map((m) => `"${m}"`).join(", ")} when setting ${Object.keys(val).join(", ")}.`,
          );
        }
      }
      nextValue = normalizeRuntimeSettingValue(key, val);
    }

    if (nextValue === undefined) {
      delete outgoing[key];
    } else {
      outgoing[key] = nextValue;
    }

    // For set-arrays like `compatibility_flags`, an omitted field and `[]` represent the same empty set.
    const comparablePrev =
      rule?.isSetArray && prev === undefined ? ([] as WorkerJsonValue) : (prev ?? null);
    const comparableNext =
      rule?.isSetArray && nextValue === undefined ? ([] as WorkerJsonValue) : (nextValue ?? null);
    const prevWasNonEmpty =
      prev !== undefined &&
      !(Array.isArray(prev) && prev.length === 0) &&
      !(typeof prev === "object" && prev !== null && !Array.isArray(prev) && Object.keys(prev).length === 0);
    const nextIsEmpty =
      nextValue === undefined ||
      (Array.isArray(nextValue) && nextValue.length === 0) ||
      (typeof nextValue === "object" &&
        nextValue !== null &&
        !Array.isArray(nextValue) &&
        Object.keys(nextValue).length === 0);

    if (JSON.stringify(comparablePrev) !== JSON.stringify(comparableNext)) {
      runtimeChangedKeys.push(key);
      if ((nextIsEmpty && prevWasNonEmpty) || clearedSubkey) {
        clearedRuntimeKeys.push(key);
      }
    }
  }

  const unmodeledDroppedKeys = unmodeledKeys.filter((k) => !(k in overrides));
  return {
    outgoingSettings: outgoing,
    runtimeChangedKeys,
    clearedRuntimeKeys,
    unmodeledDroppedKeys,
  };
}

/** Fetches one page of live Worker versions from Cloudflare (pinned to `workerId` when bound). */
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
  const { value: resp } = await readLegacyBoundToPinnedWorker(
    host,
    () =>
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", { query }),
      ),
    tokenOverride,
  );
  return resp?.result?.items ?? null;
}

/**
 * Determines the latest live Worker version state, distinguishing a confirmed empty
 * pinned Worker (`status: "empty"`) from an unknown state (`status: "unknown"`, e.g.
 * a legacy version entry missing `id`, a legacy 404 without a confirmed empty modern
 * list, or an unbound legacy Worker).
 */
export async function fetchLatestWorkerVersionState(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<LatestWorkerVersionState> {
  const legacyItems = await fetchLiveWorkerVersionsPage(
    host,
    { page: 1, perPage: 1 },
    tokenOverride,
  );
  const legacyFirstId =
    legacyItems && legacyItems.length > 0 && typeof legacyItems[0]?.id === "string"
      ? legacyItems[0].id.trim()
      : "";
  if (legacyFirstId.length > 0) {
    return { status: "version", versionId: legacyFirstId };
  }
  if (!host.workerId) {
    return { status: "unknown" };
  }
  const client = workerClient(host, { token: tokenOverride });
  const resp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
      query: { page: 1, per_page: 1 },
    }),
  );
  if (Array.isArray(resp?.result)) {
    if (resp.result.length > 0) {
      const modernId = typeof resp.result[0]?.id === "string" ? resp.result[0].id.trim() : "";
      return modernId.length > 0
        ? { status: "version", versionId: modernId }
        : { status: "unknown" };
    }
    if (!legacyItems || legacyItems.length === 0) {
      return { status: "empty" };
    }
  }
  return { status: "unknown" };
}

/** Fetches a specific modern Worker version by ID using the immutable `workerId` route (or null if 404/unbound). */
export async function fetchModernWorkerVersion(
  host: BoundWorkerActionHost,
  versionId: string,
  tokenOverride?: CloudflareTokenProvider,
): Promise<Record<string, unknown> | null> {
  if (!host.workerId) return null;
  const client = workerClient(host, { token: tokenOverride });
  const resp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
      path: { version_id: versionId },
    }),
  );
  return (resp?.result as unknown as Record<string, unknown> | undefined) ?? null;
}

/** Confirms via the immutable modern `workerId` versions list that the Worker genuinely has zero uploaded versions. */
export async function isModernWorkerVersionsListEmpty(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<boolean> {
  if (!host.workerId) return false;
  const client = workerClient(host, { token: tokenOverride });
  const resp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
      query: { page: 1, per_page: 1 },
    }),
  );
  return Array.isArray(resp?.result) && resp.result.length === 0;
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
  const { value: resp } = await readLegacyBoundToPinnedWorker(
    host,
    () =>
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments"),
      ),
    tokenOverride,
  );
  return resp?.result?.deployments?.[0]?.id ?? null;
}

/** Fetches live settings for a Worker, or null if the Worker has no uploaded versions yet. */
export async function fetchLiveWorkerSettings(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<WorkersVersionItemFull | null> {
  const client = workerClient(host, { token: tokenOverride });
  const { value: resp } = await readLegacyBoundToPinnedWorker(
    host,
    () =>
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings"),
      ),
    tokenOverride,
  );
  return (resp?.result as unknown as WorkersVersionItemFull | undefined) ?? null;
}

/**
 * Fetches live secret names bound to a Worker (pinned to `workerId` when bound).
 * Returns `null` when the secret inventory is unavailable (404, omitted `result`,
 * or malformed entry) so callers never confuse an unknown inventory with an empty one.
 */
export async function fetchLiveWorkerSecretNames(
  host: BoundWorkerActionHost,
  tokenOverride?: CloudflareTokenProvider,
): Promise<readonly string[] | null> {
  const client = workerClient(host, { token: tokenOverride });
  const { value: resp } = await readLegacyBoundToPinnedWorker(
    host,
    () =>
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/secrets"),
      ),
    tokenOverride,
  );
  const rawList = resp?.result;
  if (!Array.isArray(rawList)) return null;
  const names = new Set<string>();
  for (const item of rawList) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof (item as { name?: unknown }).name !== "string" ||
      (item as { name: string }).name.length === 0
    ) {
      return null;
    }
    names.add((item as { name: string }).name);
  }
  return Array.from(names).toSorted();
}

/** Captures a lightweight live baseline snapshot for pre-apply drift verification. */
export async function captureLiveBaseline(
  host: BoundWorkerActionHost,
  opts: {
    readonly includeLatestVersion?: boolean;
    readonly includeActiveDeployment?: boolean;
    readonly includeSubdomain?: boolean;
    readonly includeSecrets?: boolean;
  },
  tokenOverride?: CloudflareTokenProvider,
): Promise<WorkerLiveBaseline> {
  // Legacy-path helpers (`includeActiveDeployment`, `includeSubdomain`, `includeSecrets`)
  // verify pinned Worker identity (`workerId` + `scriptName`) via `readLegacyBoundToPinnedWorker`;
  // `fetchLatestWorkerVersionId` hits the ID-addressed versions endpoint without checking rename.
  const needsStandaloneIdentityCheck =
    Boolean(host.workerId) &&
    !opts.includeActiveDeployment &&
    !opts.includeSubdomain &&
    !opts.includeSecrets;
  const [latestVersionState, activeDeploymentId, subdomain, secretNames] = await Promise.all([
    opts.includeLatestVersion
      ? fetchLatestWorkerVersionState(host, tokenOverride)
      : Promise.resolve(undefined),
    opts.includeActiveDeployment
      ? fetchActiveDeploymentId(host, tokenOverride)
      : Promise.resolve(undefined),
    opts.includeSubdomain
      ? fetchWorkerSubdomainSnapshot(host, tokenOverride)
      : Promise.resolve(undefined),
    opts.includeSecrets
      ? fetchLiveWorkerSecretNames(host, tokenOverride)
      : Promise.resolve(undefined),
    needsStandaloneIdentityCheck
      ? verifyPinnedWorkerIdentity(host, tokenOverride)
      : Promise.resolve(undefined),
  ]);
  return {
    ...(latestVersionState !== undefined
      ? {
          latestVersionId:
            latestVersionState.status === "version" ? latestVersionState.versionId : null,
          latestVersionStatus: latestVersionState.status,
        }
      : {}),
    ...(activeDeploymentId !== undefined ? { activeDeploymentId } : {}),
    ...(subdomain !== undefined
      ? { subdomainEnabled: subdomain.enabled, previewsEnabled: subdomain.previewsEnabled }
      : {}),
    ...(secretNames !== undefined ? { secretNames } : {}),
  };
}

/** Fails closed with `ActionApplyError` if live Worker state drifted after approval. */
async function verifyLiveBaselineUnchanged(
  host: BoundWorkerActionHost,
  expected: WorkerLiveBaseline | undefined,
  actionLabel: string,
  tokenOverride: string,
): Promise<void> {
  if (!expected) {
    if (host.workerId) {
      try {
        await verifyPinnedWorkerIdentity(host, tokenOverride);
      } catch (err) {
        throw classifyCloudflarePreDispatchError(err);
      }
    }
    return;
  }
  const checkLatestVersion =
    expected.latestVersionId !== undefined || expected.latestVersionStatus !== undefined;
  let current: WorkerLiveBaseline;
  try {
    current = await captureLiveBaseline(
      host,
      {
        includeLatestVersion: checkLatestVersion,
        includeActiveDeployment: expected.activeDeploymentId !== undefined,
        includeSubdomain:
          expected.subdomainEnabled !== undefined || expected.previewsEnabled !== undefined,
        includeSecrets: expected.secretNames !== undefined,
      },
      tokenOverride,
    );
  } catch (err) {
    throw classifyCloudflarePreDispatchError(err);
  }

  if (checkLatestVersion) {
    const expectedStatus =
      expected.latestVersionStatus ?? (expected.latestVersionId === null ? "empty" : "version");
    const currentStatus = current.latestVersionStatus ?? "unknown";
    if (
      currentStatus !== expectedStatus ||
      (expectedStatus === "version" && current.latestVersionId !== expected.latestVersionId)
    ) {
      throw new ActionApplyError(
        `Worker "${host.scriptName}" latest version changed after approval (expected ${expected.latestVersionId ?? expectedStatus}, live is ${current.latestVersionId ?? currentStatus}). Re-stage ${actionLabel} against the current Worker state.`,
      );
    }
  }
  if (
    expected.activeDeploymentId !== undefined &&
    current.activeDeploymentId !== expected.activeDeploymentId
  ) {
    throw new ActionApplyError(
      `Worker "${host.scriptName}" active deployment changed after approval (expected ${expected.activeDeploymentId ?? "none"}, live is ${current.activeDeploymentId ?? "none"}). Re-stage ${actionLabel} against the current Worker state.`,
    );
  }
  if (
    expected.subdomainEnabled !== undefined &&
    (current.subdomainEnabled !== expected.subdomainEnabled ||
      current.previewsEnabled !== expected.previewsEnabled)
  ) {
    throw new ActionApplyError(
      `Worker "${host.scriptName}" subdomain settings changed after approval. Re-stage ${actionLabel} against the current Worker state.`,
    );
  }
  if (
    expected.secretNames !== undefined &&
    (current.secretNames === undefined ||
      current.secretNames === null ||
      expected.secretNames === null ||
      JSON.stringify(current.secretNames) !== JSON.stringify(expected.secretNames))
  ) {
    throw new ActionApplyError(
      `Worker "${host.scriptName}" secrets changed after approval. Re-stage ${actionLabel} against the current Worker state.`,
    );
  }
}

/**
 * Runs a guarded Worker mutation with a pinned concrete access token per attempt,
 * serialized across all gatekeeper facets for the same Worker via the cross-facet lock.
 * On an eligible HTTP 401 authentication failure, refreshes the OAuth token once
 * (re-verifying Workers Admin scope when required) and re-runs the entire guarded callback.
 */
async function runGuardedWriteWithAuthRetry<T>(
  host: BoundWorkerActionHost,
  fn: (attemptToken: string) => Promise<T>,
  opts?: { readonly requireAdmin?: boolean },
): Promise<T> {
  const fetchToken = async (tokenOpts?: AccessTokenOptions): Promise<string> => {
    if (opts?.requireAdmin) {
      if (host.getAdminToken) {
        return await host.getAdminToken(tokenOpts);
      }
      const scopes = await host.getGrantedScopes();
      if (!WORKER_CREATION_SCOPES.every((scope) => scopes.includes(scope))) {
        throw new ActionApplyError(
          `Operation on Worker "${host.scriptName}" requires Workers Admin permission (${WORKER_CREATION_SCOPES.join(", ")}).`,
        );
      }
    }
    return await host.getToken(tokenOpts);
  };

  const execute = async (): Promise<T> => {

    let token: string;
    try {
      token = await fetchToken();
    } catch (err) {
      if (err instanceof ActionApplyError || err instanceof CloudflareAuthUnavailableError) {
        throw err;
      }
      throw new CloudflareAuthUnavailableError(
        "Cloudflare access token is unavailable before write.",
        {
          cause: err,
        },
      );
    }
    try {
      return await fn(token);
    } catch (err) {
      const rawErr =
        err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError ? err.cause : err;
      if (!isEligibleFor401ErrorRefresh(rawErr)) throw err;
      let refreshedToken: string;
      try {
        refreshedToken = await fetchToken({ forceRefresh: true, staleToken: token });
      } catch (refreshErr) {
        if (
          refreshErr instanceof ActionApplyError ||
          refreshErr instanceof CloudflareAuthUnavailableError
        ) {
          throw refreshErr;
        }
        throw new CloudflareAuthUnavailableError(
          "Cloudflare access token refresh failed after HTTP 401.",
          { cause: refreshErr },
        );
      }
      return await fn(refreshedToken);
    }
  };

  return host.withExclusiveWorkerMutationLock
    ? host.withExclusiveWorkerMutationLock(execute)
    : execute();
}

/** Formats a non-secret Worker binding with target details for approval cards (never exposes secrets). */
export function formatBindingSummaryForApproval(binding: WorkerBindingInput): string {
  const detail = ((): string | undefined => {
    switch (binding.type) {
      case "kv_namespace": return binding.namespace_id;
      case "d1":
      case "hyperdrive": return binding.id;
      case "r2_bucket": return `${binding.bucket_name}${binding.jurisdiction ? ` [${binding.jurisdiction}]` : ""}`;
      case "service": return `${binding.service}${binding.entrypoint ? `#${binding.entrypoint}` : ""}${binding.environment ? `@${binding.environment}` : ""}`;
      case "queue": return binding.queue_name;
      case "durable_object_namespace":
        return [
          binding.class_name,
          binding.namespace_id && `[${binding.namespace_id}]`,
          binding.script_name && `@ ${binding.script_name}`,
          binding.environment && `(${binding.environment})`,
        ].filter(Boolean).join(" ") || undefined;
      case "vectorize": return binding.index_name;
      case "analytics_engine": return binding.dataset;
      case "workflow": return `${binding.workflow_name}${binding.class_name ? `#${binding.class_name}` : ""}${binding.script_name ? ` @ ${binding.script_name}` : ""}`;
      case "secrets_store_secret": return `${binding.store_id}/${binding.secret_name}`;
      case "mtls_certificate": return binding.certificate_id;
      case "pipelines": return binding.pipeline;
      case "dispatch_namespace": return binding.namespace;
      case "send_email":
        return [
          binding.destination_address && `to=${binding.destination_address}`,
          binding.allowed_destination_addresses?.length && `allowed_to=${binding.allowed_destination_addresses.join(",")}`,
          binding.allowed_sender_addresses?.length && `allowed_from=${binding.allowed_sender_addresses.join(",")}`,
        ].filter(Boolean).join("; ") || undefined;
      case "ratelimit": return `${binding.namespace_id} ${binding.simple.limit}/${binding.simple.period}s`;
      case "plain_text": return `${binding.text.length} chars`;
      case "json":
      case "ai":
      case "images":
      case "browser":
      case "version_metadata":
      case "assets": return undefined;
    }
  })();
  return `${binding.name} (${binding.type}${detail ? `: ${detail}` : ""})`;
}

/** Formats a version target (full UUID or provisional upload handle) for approval card typed fields. */
function formatVersionTargetForApproval(versionId: string): string {
  return isProvisionalVersionId(versionId)
    ? `${versionId} (substitutes the uploaded version ID on apply)`
    : versionId;
}

async function applyWorkerDeployment(
  host: WorkerActionHost,
  baseline: WorkerLiveBaseline | undefined,
  actionLabel: "deployVersion" | "rollbackDeployment",
  versions: readonly { readonly versionId: string; readonly percentage: number }[],
  message: string | undefined,
): Promise<void> {
  const bound = requireBoundHost(host);
  await runGuardedWriteWithAuthRetry(bound, async (attemptToken) => {
    await verifyLiveBaselineUnchanged(bound, baseline, actionLabel, attemptToken);
    const resolvedVersions = versions.map((v) => ({
      version_id: resolveActionVersionId(v.versionId, bound),
      percentage: v.percentage,
    }));
    const seenResolved = new Set<string>();
    for (const v of resolvedVersions) {
      if (seenResolved.has(v.version_id)) {
        throw new ActionApplyError(
          `Duplicate resolved versionId "${v.version_id}" in deployment split.`,
        );
      }
      seenResolved.add(v.version_id);
    }
    const client = workerClient(bound, { mode: "write", token: attemptToken });
    const body: WorkersDeploymentInput = {
      strategy: "percentage",
      versions: resolvedVersions,
      ...(message ? { annotations: { "workers/message": message } } : {}),
    };
    await runCloudflareMutation(
      () =>
        client.post("/accounts/{account_id}/workers/scripts/{script_name}/deployments", {
          body,
        }),
      { outcomeSpec: DEPLOY_VERSION_OPERATION.executionOutcome! },
    );
  });
}

/** Resolves a provisional upload handle to its real Cloudflare version UUID at apply time. */
function resolveActionVersionId(versionId: string, host: BoundWorkerActionHost): string {
  if (!isProvisionalVersionId(versionId)) return versionId;
  const resolved = host.versionIds?.resolve(versionId);
  if (!resolved || isProvisionalVersionId(resolved)) {
    throw new ActionApplyError(
      `Pending Worker version "${versionId}" has not been uploaded yet; cannot proceed before uploadVersion succeeds.`,
    );
  }
  return resolved;
}

// ============================================================================
// 5. Upload Action Builder & Apply Logic
// ============================================================================

function describeUploadVersion(
  payload: NormalizedUploadVersionPayload,
  host: WorkerActionHost,
  requiresManualApproval: boolean,
) {
  const desc = buildDescription(
    requiresManualApproval
      ? "Uploads a new immutable Worker version with configuration or public-preview changes at 0% production traffic."
      : "Uploads a new immutable Worker version at 0% production traffic (no live traffic shift until deployVersion).",
  )
    .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
    .inline("Worker script", host.scriptName)
    .inline("Main module", payload.mainModule)
    .inline("Modules", `${payload.modules.length} (${payload.totalBytes} bytes)`)
    .inline("Keep inherited bindings", payload.keepBindings ? "true" : "false");

  if (payload.compatibilityDate) desc.inline("Compatibility date", payload.compatibilityDate);
  if (payload.compatibilityFlags) {
    desc.inline("Compatibility flags", payload.compatibilityFlags.join(", ") || "(cleared)");
  }
  if (payload.usageModel) desc.inline("Usage model", payload.usageModel);
  if (payload.alias) desc.inline("Preview alias", payload.alias);
  if (payload.tag) desc.inline("Version tag", payload.tag);
  if (payload.message) desc.inline("Message", payload.message);
  if (payload.bindings && payload.bindings.length > 0) {
    desc.list(
      "Explicit bindings",
      payload.bindings.map((b) => formatBindingSummaryForApproval(b)),
    );
    const uploadRedaction = UPLOAD_VERSION_OPERATION.writeOnlyRedaction;
    const redactedMetadata =
      uploadRedaction?.redactInApprovalCard && payload.bindings.length > 0
        ? (redactWriteOnlyPayload({ metadata: { bindings: payload.bindings } }, uploadRedaction)
            .redactedPayload["metadata"] as Record<string, unknown> | undefined)
        : undefined;
    const redactedBindings = redactedMetadata?.["bindings"] as
      | readonly Record<string, unknown>[]
      | undefined;
    for (const [idx, binding] of payload.bindings.entries()) {
      if (binding.type === "plain_text") {
        const displayText =
          typeof redactedBindings?.[idx]?.["text"] === "string"
            ? redactedBindings[idx]["text"]
            : binding.text;
        desc.inline(`Binding ${binding.name} (plain_text)`, displayText);
      } else if (binding.type === "json") {
        desc.json(`Binding ${binding.name} (json)`, binding.json);
      }
    }
  }
  const allowedSettings = pickAllowedRuntimeSettings(payload.settings, ALLOWED_UPLOAD_SETTINGS_KEYS);
  const settingEntries = Object.entries(allowedSettings).toSorted(([a], [b]) => a.localeCompare(b));
  for (const [key, value] of settingEntries) {
    desc.json(`Setting ${key}`, value);
  }
  if (requiresManualApproval) {
    desc.inline(
      "Approval note",
      "Manual approval required: review configuration changes and verify whether Worker preview URLs are enabled before approving.",
    );
  }

  for (const mod of payload.modules) {
    const mediaType = inferModuleContentType(mod);
    if (mod.preview !== undefined) {
      desc.verbatim(
        `${mod.filename} (${mediaType})`,
        mod.preview,
        inferPreviewSyntaxFromFilename(mod.filename),
      );
    } else {
      desc.file(mod.filename, {
        name: mod.filename,
        mediaType,
        size: mod.file.size,
        sha256: mod.file.digest,
        origin: "agent",
      });
    }
  }

  return {
    title: sanitizeTitle(
      requiresManualApproval
        ? `Upload Worker version (config change) for "${host.scriptName}"`
        : `Upload Worker version for "${host.scriptName}"`,
    ),
    ...desc.finish(),
    implementsRevert: false,
  };
}

async function applyUploadVersion(
  payload: NormalizedUploadVersionPayload,
  host: WorkerActionHost,
): Promise<void> {
  const bound = requireBoundHost(host);
  const moduleBlobs: Array<{
    readonly filename: string;
    readonly contentType: WorkerModuleContentType;
    readonly bytes: Uint8Array;
    readonly blob: Blob;
  }> = [];

  for (const mod of payload.modules) {
    try {
      const bytes = await bound.files.read(mod.file);
      moduleBlobs.push({
        filename: mod.filename,
        contentType: mod.contentType,
        bytes,
        blob: new Blob([bytes], { type: mod.contentType }),
      });
    } catch (err) {
      releaseUploadModules(payload, host);
      throw new ActionApplyError(
        `Stored Worker module payload "${mod.filename}" is missing or corrupted; re-stage uploadVersion.`,
        { cause: err },
      );
    }
  }

  await runGuardedWriteWithAuthRetry(
    bound,
    async (attemptToken) => {
      // Fail-closed TOCTOU preview guard: an auto-approved upload must never
      // proceed if live workers.dev preview URLs were enabled or became unknown.
      if (payload.autoApproved) {
        let liveSubdomain: WorkerSubdomainSnapshot;
        try {
          liveSubdomain = await fetchWorkerSubdomainSnapshot(bound, attemptToken);
        } catch (err) {
          throw classifyCloudflarePreDispatchError(err);
        }
        if (liveSubdomain.previewsEnabled !== false) {
          throw new ActionApplyError(
            `Cannot auto-approve Worker "${bound.scriptName}" uploadVersion because live workers.dev preview URLs are enabled or unknown. Re-stage uploadVersion for manual approval.`,
          );
        }
      }

      await verifyLiveBaselineUnchanged(bound, payload.baseline, "uploadVersion", attemptToken);

      const baselineConfirmsEmpty =
        payload.baseline?.latestVersionStatus === "empty" ||
        (payload.baseline?.latestVersionStatus === undefined &&
          payload.baseline?.latestVersionId === null);
      if (payload.isZeroVersion === true && !baselineConfirmsEmpty) {
        let versionsEmpty: boolean;
        try {
          versionsEmpty = await isModernWorkerVersionsListEmpty(bound, attemptToken);
        } catch (err) {
          throw classifyCloudflarePreDispatchError(err);
        }
        if (!versionsEmpty) {
          throw new ActionApplyError(
            `Cannot apply first-version upload for Worker "${bound.scriptName}" because the pinned Worker versions list is not confirmed empty. Re-stage uploadVersion against the current Worker state.`,
          );
        }
      }

      const annotations: Record<string, string> = {};
      if (payload.message) annotations["workers/message"] = payload.message;
      if (payload.tag) annotations["workers/tag"] = payload.tag;
      if (payload.alias) annotations["workers/alias"] = payload.alias;

      const multipartRuntimeSettings = pickAllowedRuntimeSettings(
        payload.outgoingSettings ?? payload.settings,
        ALLOWED_OUTGOING_RUNTIME_SETTINGS_KEYS,
      );
      const metadata: Record<string, unknown> = {
        ...multipartRuntimeSettings,
        main_module: payload.mainModule,
        ...(payload.compatibilityDate ? { compatibility_date: payload.compatibilityDate } : {}),
        ...(payload.compatibilityFlags ? { compatibility_flags: payload.compatibilityFlags } : {}),
        ...(payload.usageModel ? { usage_model: payload.usageModel } : {}),
      };
      if (payload.bindings !== undefined) {
        metadata["bindings"] = serializeWorkerBindingsForCloudflare(payload.bindings);
      }
      if (payload.keepBindings) {
        const keepTypes = new Set<string>(DEFAULT_KEEP_BINDING_TYPES);
        for (const t of payload.inheritedBindingTypes ?? []) {
          if (t.length > 0) keepTypes.add(t);
        }
        metadata["keep_bindings"] = Array.from(keepTypes);
      }
      if (payload.keepAssets) {
        metadata["keep_assets"] = true;
      }
      if (Object.keys(annotations).length > 0) {
        metadata["annotations"] = annotations;
      }

      const formData = new FormData();
      formData.append(
        "metadata",
        new Blob([JSON.stringify(metadata)], { type: "application/json" }),
        "metadata.json",
      );
      for (const mod of moduleBlobs) {
        formData.append(mod.filename, mod.blob, mod.filename);
      }

      const canFallbackToModernCreate =
        payload.isZeroVersion === true &&
        (payload.baseline?.latestVersionStatus === "empty" ||
          (payload.baseline?.latestVersionStatus === undefined &&
            payload.baseline?.latestVersionId === null)) &&
        Boolean(bound.workerId);

      let uploadResult: { id?: string; number?: number } | undefined;
      try {
        uploadResult = await runCloudflareMutation(
          () =>
            cfApiFetch<{ id?: string; number?: number }>(
              attemptToken,
              "POST",
              `/accounts/${encodeURIComponent(bound.accountId)}/workers/scripts/${encodeURIComponent(bound.scriptName)}/versions`,
              {
                body: formData,
                slice: WORKER_SLICE,
                boundValues: boundValues(bound),
                ...(payload.keepBindings ? { bindingsInherit: "strict" as const } : {}),
              },
            ),
          { outcomeSpec: UPLOAD_VERSION_OPERATION.executionOutcome! },
        );
      } catch (err) {
        // Only fall back to the modern JSON `/workers/workers/{worker_id}/versions` endpoint
        // for confirmed 0-version Workers (never for existing Workers where a transient 404
        // would silently lose multipart `keep_bindings` / `keep_assets` semantics).
        const rawErr = err instanceof ActionApplyError ? err.cause : err;
        const isMultipart404 =
          canFallbackToModernCreate &&
          Boolean(bound.workerId) &&
          rawErr instanceof CloudflareUpstreamError &&
          rawErr.classification.httpStatus === 404;
        if (!isMultipart404) {
          throw err;
        }
        // Pre-dispatch 0-version confirmation: classify read failures as pre-dispatch so
        // transient 5xx/timeouts leave the upload retryable instead of ActionOutcomeUnknownError.
        let versionsEmpty: boolean;
        try {
          versionsEmpty = await isModernWorkerVersionsListEmpty(bound, attemptToken);
        } catch (probeErr) {
          throw classifyCloudflarePreDispatchError(
            probeErr,
            CREATE_WORKER_VERSION_OPERATION.executionOutcome!,
          );
        }
        if (!versionsEmpty) {
          throw err;
        }
        if (payload.alias) {
          throw new ActionApplyError(
            `uploadVersion cannot set "alias" on the first upload for Worker "${bound.scriptName}" because Cloudflare's modern versions API does not support workers/alias annotations.`,
          );
        }
        const modernAnnotations: Record<string, string> = {};
        if (payload.message) modernAnnotations["workers/message"] = payload.message;
        if (payload.tag) modernAnnotations["workers/tag"] = payload.tag;
        const modernRuntimeSettings = pickAllowedRuntimeSettings(
          payload.outgoingSettings ?? payload.settings,
          ALLOWED_UPLOAD_SETTINGS_KEYS,
        );
        const carriedCompatDate =
          typeof payload.outgoingSettings?.["compatibility_date"] === "string"
            ? payload.outgoingSettings["compatibility_date"]
            : undefined;
        const carriedUsageModel =
          payload.outgoingSettings?.["usage_model"] === "standard" ||
          payload.outgoingSettings?.["usage_model"] === "bundled" ||
          payload.outgoingSettings?.["usage_model"] === "unbound"
            ? payload.outgoingSettings["usage_model"]
            : undefined;
        const versionInput: WorkersVersionInput = {
          ...(modernRuntimeSettings as Partial<WorkersVersionInput>),
          main_module: payload.mainModule,
          compatibility_date:
            payload.compatibilityDate ?? carriedCompatDate ?? DEFAULT_WORKER_COMPATIBILITY_DATE,
          ...(payload.compatibilityFlags
            ? { compatibility_flags: [...payload.compatibilityFlags] }
            : {}),
          usage_model: payload.usageModel ?? carriedUsageModel ?? DEFAULT_WORKER_USAGE_MODEL,
          modules: moduleBlobs.map((m) => ({
            name: m.filename,
            content_type: m.contentType,
            content_base64: uint8ArrayToBase64(m.bytes),
          })),
          ...(payload.bindings !== undefined
            ? { bindings: serializeWorkerBindingsForCloudflare(payload.bindings) }
            : {}),
          ...(Object.keys(modernAnnotations).length > 0 ? { annotations: modernAnnotations } : {}),
        };
        const client = workerClient(bound, {
          mode: "write",
          token: attemptToken,
          timeoutMs: CREATE_WORKER_VERSION_OPERATION.executionOutcome!.timeoutMs,
        });
        const created = await runCloudflareMutation(
          () =>
            client.post("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
              body: versionInput,
            }),
          { outcomeSpec: CREATE_WORKER_VERSION_OPERATION.executionOutcome! },
        );
        uploadResult = created.data.result;
      }

      if (
        !uploadResult ||
        typeof uploadResult.id !== "string" ||
        uploadResult.id.trim().length === 0
      ) {
        throw new ActionOutcomeUnknownError(
          `Cloudflare uploadVersion response for "${bound.scriptName}" did not include a version ID.`,
        );
      }

      const resolvedVersionId = uploadResult.id.trim().toLowerCase();
      if (payload.provisionalVersionId && bound.versionIds) {
        bound.versionIds.bind(payload.provisionalVersionId, resolvedVersionId);
      }
    },
    { requireAdmin: payload.requiresAdminScope === true },
  );
}

function makeUploadVersionActionDef(opts: {
  readonly kind: ActionKind;
  readonly autoApprovable: boolean;
  readonly delivery: "continue-with-simulation" | "await-decision";
  readonly requiresManualApproval: boolean;
}): ActionDefinition<NormalizedUploadVersionPayload, WorkerActionHost> {
  return {
    kind: opts.kind,
    autoApprovable: opts.autoApprovable,
    delivery: opts.delivery,
    claimBeforeApply: UPLOAD_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    provides: (payload) => (payload.provisionalVersionId ? [payload.provisionalVersionId] : []),
    describe: (payload, host) => describeUploadVersion(payload, host, opts.requiresManualApproval),
    apply: applyUploadVersion,
    reject: async (payload, host) => {
      releaseUploadModules(payload, host);
    },
  };
}

// ============================================================================
// 6. Action Set Policy & Definitions
// ============================================================================

/** Action-set fencing and vendor metadata for `WORKER_ACTIONS`. */
export const WORKER_ACTION_POLICY: ActionSetOptions<WorkerActionHost, WorkerActionMap> = {
  fence: "authority",
  vendorId: VENDOR_ID,
  isResolvedReference: (host, ref) =>
    host.versionIds?.isResolved(ref) ?? !isProvisionalVersionId(ref),
};

/** Declarative action definitions bound to Forge-compiled policy tiers. */
export const WORKER_ACTION_DEFINITIONS: {
  [K in keyof WorkerActionMap]: ActionDefinition<WorkerActionMap[K], WorkerActionHost>;
} = {
  uploadVersion: makeUploadVersionActionDef({
    kind: UPLOAD_VERSION_POLICY.kind,
    autoApprovable:
      UPLOAD_VERSION_POLICY.autoApprovable && CREATE_WORKER_VERSION_POLICY.autoApprovable,
    delivery: UPLOAD_VERSION_POLICY.delivery,
    requiresManualApproval: false,
  }),
  uploadVersionConfig: makeUploadVersionActionDef({
    kind: UPLOAD_VERSION_CONFIG_POLICY.kind,
    autoApprovable: UPLOAD_VERSION_CONFIG_POLICY.autoApprovable,
    delivery: UPLOAD_VERSION_CONFIG_POLICY.delivery,
    requiresManualApproval: true,
  }),
  uploadVersionAwaitDecision: makeUploadVersionActionDef({
    kind: UPLOAD_VERSION_CONFIG_POLICY.kind,
    autoApprovable: false,
    delivery: "await-decision",
    requiresManualApproval: true,
  }),

  deployVersion: {
    kind: DEPLOY_VERSION_POLICY.kind,
    autoApprovable: DEPLOY_VERSION_POLICY.autoApprovable,
    delivery: DEPLOY_VERSION_POLICY.delivery,
    claimBeforeApply: DEPLOY_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    dependsOn: (payload) =>
      payload.versions.map((v) => v.versionId).filter((id) => isProvisionalVersionId(id)),
    describe: (payload, host) => {
      const splitSummary = payload.versions
        .map((v) => `${formatVersionTargetForApproval(v.versionId)} (${v.percentage}%)`)
        .join(", ");
      const desc = buildDescription(
        "Creates a new live deployment shifting production traffic. Takes effect immediately on approval.",
      )
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName)
        .inline("Traffic split", splitSummary);
      if (payload.message) desc.inline("Message", payload.message);
      return {
        title: sanitizeTitle(`Deploy Worker "${host.scriptName}"`),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: (payload, host) =>
      applyWorkerDeployment(host, payload.baseline, "deployVersion", payload.versions, payload.message),
  },

  rollbackDeployment: {
    kind: ROLLBACK_DEPLOYMENT_POLICY.kind,
    autoApprovable: ROLLBACK_DEPLOYMENT_POLICY.autoApprovable,
    delivery: ROLLBACK_DEPLOYMENT_POLICY.delivery,
    claimBeforeApply: DEPLOY_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    dependsOn: (payload) => (isProvisionalVersionId(payload.versionId) ? [payload.versionId] : []),
    describe: (payload, host) => {
      const targetDisplay = formatVersionTargetForApproval(payload.versionId);
      const desc = buildDescription(
        `Rolls live production traffic 100% back to target Worker version ${targetDisplay}.`,
      )
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName)
        .inline("Target version", `${targetDisplay} (100%)`);
      if (payload.message) desc.inline("Message", payload.message);
      return {
        title: sanitizeTitle(`Rollback Worker "${host.scriptName}" to version ${payload.versionId}`),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: (payload, host) =>
      applyWorkerDeployment(
        host,
        payload.baseline,
        "rollbackDeployment",
        [{ versionId: payload.versionId, percentage: 100 }],
        payload.message,
      ),
  },

  setSubdomain: {
    kind: SET_SUBDOMAIN_POLICY.kind,
    autoApprovable: SET_SUBDOMAIN_POLICY.autoApprovable,
    delivery: SET_SUBDOMAIN_POLICY.delivery,
    claimBeforeApply: SET_SUBDOMAIN_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (payload, host) => {
      const resolvedPreviews =
        payload.previewsEnabled !== undefined
          ? payload.previewsEnabled
          : payload.effectivePreviewsEnabled;
      const previewsMayBeEnabled =
        resolvedPreviews === true ||
        (resolvedPreviews === undefined && payload.enabled) ||
        resolvedPreviews === null;
      const summary = payload.enabled
        ? previewsMayBeEnabled
          ? "Enables public workers.dev subdomain routing and public Version URLs for this Worker."
          : "Enables public workers.dev subdomain routing (with public Version URLs disabled) for this Worker."
        : previewsMayBeEnabled
          ? "Disables public workers.dev subdomain routing while public Version URLs remain enabled."
          : "Disables public workers.dev subdomain routing and public Version URLs for this Worker.";
      const desc = buildDescription(summary)
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName)
        .inline("Subdomain enabled", payload.enabled ? "true (public)" : "false (disabled)");
      if (resolvedPreviews !== undefined && resolvedPreviews !== null) {
        desc.inline("Preview URLs enabled", String(resolvedPreviews));
      }
      return {
        title: sanitizeTitle(
          payload.enabled
            ? `Enable workers.dev subdomain for "${host.scriptName}"`
            : `Disable workers.dev subdomain for "${host.scriptName}"`,
        ),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      const resolvedPreviews =
        payload.previewsEnabled !== undefined
          ? payload.previewsEnabled
          : payload.effectivePreviewsEnabled;
      await runGuardedWriteWithAuthRetry(bound, async (attemptToken) => {
        await verifyLiveBaselineUnchanged(bound, payload.baseline, "setSubdomain", attemptToken);
        const client = workerClient(bound, { mode: "write", token: attemptToken });
        await runCloudflareMutation(
          async () => {
            try {
              await client.post("/accounts/{account_id}/workers/scripts/{script_name}/subdomain", {
                body: {
                  enabled: payload.enabled,
                  ...(resolvedPreviews !== undefined && resolvedPreviews !== null
                    ? { previews_enabled: resolvedPreviews }
                    : {}),
                },
              });
            } catch (err) {
              if (err instanceof CloudflareUpstreamError && err.classification.httpStatus === 404) {
                throw new ActionApplyError(
                  `Worker "${bound.scriptName}" has no uploaded script version yet. Upload at least one version before configuring workers.dev subdomain routing.`,
                  { cause: err },
                );
              }
              throw err;
            }
          },
          { outcomeSpec: SET_SUBDOMAIN_OPERATION.executionOutcome! },
        );
      });
    },
  },

  putSecret: {
    kind: PUT_SECRET_POLICY.kind,
    autoApprovable: PUT_SECRET_POLICY.autoApprovable,
    delivery: PUT_SECRET_POLICY.delivery,
    claimBeforeApply: PUT_SECRET_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (payload, host) => {
      const redactedSecret = formatWriteOnlyRedactionLength(
        payload.secretLength,
        PUT_SECRET_REDACTION,
      );
      const desc = buildDescription(
        "Sets or rotates a secret binding on the bound Worker script, immediately creating and deploying a new live Worker version (100% traffic). The secret value is redacted.",
      )
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName)
        .inline("Secret name", payload.name)
        .inline("Secret value", redactedSecret);
      // Omit descriptionIsComplete to signal that the secret value is intentionally redacted.
      const { description, fields } = desc.finish();
      return {
        title: sanitizeTitle(`Set secret "${payload.name}" on Worker "${host.scriptName}"`),
        description,
        fields,
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      const secretText = await bound.readPendingSecret?.(payload.secretHandle);
      if (secretText === undefined) {
        throw new ActionApplyError(
          `Pending secret payload for "${payload.name}" is no longer available; re-stage putSecret.`,
        );
      }
      await runGuardedWriteWithAuthRetry(
        bound,
        async (attemptToken) => {
          await verifyLiveBaselineUnchanged(bound, payload.baseline, "putSecret", attemptToken);
          let settings: Record<string, unknown> | null;
          try {
            const verifiedSettings = await readLegacyBoundToPinnedWorker(
              bound,
              () => fetchLiveWorkerSettings(bound, attemptToken),
              attemptToken,
            );
            settings = verifiedSettings.value as Record<string, unknown> | null;
          } catch (err) {
            throw classifyCloudflarePreDispatchError(err);
          }
          const existingBindings = (
            settings as { bindings?: readonly { name?: string; type?: string }[] } | null
          )?.bindings;
          const conflict = existingBindings?.find(
            (b) => b.name === payload.name && b.type !== "secret_text",
          );
          if (conflict) {
            throw new ActionApplyError(
              `Cannot set secret "${payload.name}" on Worker "${bound.scriptName}": a binding of type "${conflict.type}" with the same name already exists.`,
            );
          }
          // Re-verify baseline and pinned Worker identity immediately before dispatching the
          // legacy name-addressed secret write so a concurrent secret rotation or Worker
          // replacement during `/settings` cannot be overwritten.
          await verifyLiveBaselineUnchanged(bound, payload.baseline, "putSecret", attemptToken);
          if (bound.workerId) {
            try {
              await verifyPinnedWorkerIdentity(bound, attemptToken);
            } catch (err) {
              throw classifyCloudflarePreDispatchError(err);
            }
          }
          const client = workerClient(bound, { mode: "write", token: attemptToken });
          await runCloudflareMutation(
            () =>
              client.put("/accounts/{account_id}/workers/scripts/{script_name}/secrets", {
                body: { name: payload.name, text: secretText, type: "secret_text" } as WorkersSecret,
              }),
            {
              forbiddenMessage: SECRET_FORBIDDEN_MESSAGE,
              outcomeSpec: PUT_SECRET_OPERATION.executionOutcome!,
            },
          );
        },
        { requireAdmin: true },
      );
    },
    reject: async (payload, host) => {
      await host.deletePendingSecret?.(payload.secretHandle);
    },
  },

  deleteSecret: {
    kind: DELETE_SECRET_POLICY.kind,
    autoApprovable: DELETE_SECRET_POLICY.autoApprovable,
    delivery: DELETE_SECRET_POLICY.delivery,
    claimBeforeApply: DELETE_SECRET_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (payload, host) => {
      const desc = buildDescription(
        "Deletes a secret binding from the bound Worker script, immediately creating and deploying a new live Worker version (100% traffic).",
      )
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName)
        .inline("Secret name", payload.name);
      return {
        title: sanitizeTitle(`Delete secret "${payload.name}" from Worker "${host.scriptName}"`),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      await runGuardedWriteWithAuthRetry(
        bound,
        async (attemptToken) => {
          await verifyLiveBaselineUnchanged(bound, payload.baseline, "deleteSecret", attemptToken);
          if (bound.workerId) {
            try {
              await verifyPinnedWorkerIdentity(bound, attemptToken);
            } catch (err) {
              throw classifyCloudflarePreDispatchError(err);
            }
          }
          const client = workerClient(bound, { mode: "write", token: attemptToken });
          await runCloudflareMutation(
            () =>
              client.delete(
                "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
                {
                  path: { secret_name: payload.name },
                  query: { url_encoded: true },
                },
              ),
            {
              forbiddenMessage: SECRET_FORBIDDEN_MESSAGE,
              outcomeSpec: DELETE_SECRET_OPERATION.executionOutcome!,
            },
          );
        },
        { requireAdmin: true },
      );
    },
  },

  deleteScript: {
    kind: DELETE_SCRIPT_POLICY.kind,
    autoApprovable:
      DELETE_SCRIPT_POLICY.autoApprovable && DELETE_WORKER_RESOURCE_POLICY.autoApprovable,
    delivery: DELETE_SCRIPT_POLICY.delivery,
    claimBeforeApply: DELETE_SCRIPT_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (_payload, host) => {
      const desc = buildDescription(
        "Permanently deletes the bound Cloudflare Worker script from production. This operation is irreversible.",
      )
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName);
      return {
        title: sanitizeTitle(`Delete Worker "${host.scriptName}"`),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      await runGuardedWriteWithAuthRetry(
        bound,
        async (attemptToken) => {
          await verifyLiveBaselineUnchanged(bound, payload?.baseline, "deleteScript", attemptToken);
          const client = workerClient(bound, { mode: "write", token: attemptToken });
          await runCloudflareMutation(
            async () => {
              if (bound.workerId) {
                // Pin irreversible deletion to the immutable Worker ID so a replacement
                // Worker reusing the same script name cannot be deleted after baseline check.
                await client.delete("/accounts/{account_id}/workers/workers/{worker_id}");
                return;
              }
              await client.delete("/accounts/{account_id}/workers/scripts/{script_name}");
            },
            {
              forbiddenMessage: DELETE_WORKER_FORBIDDEN_MESSAGE,
              outcomeSpec: DELETE_SCRIPT_OPERATION.executionOutcome!,
            },
          );
        },
        { requireAdmin: true },
      );
    },
  },
};

/** Bound action engine for `CloudflareWorkerScriptGatekeeper`. */
export const WORKER_ACTIONS = defineActions<WorkerActionHost, WorkerActionMap>(
  WORKER_ACTION_DEFINITIONS,
  WORKER_ACTION_POLICY,
);
