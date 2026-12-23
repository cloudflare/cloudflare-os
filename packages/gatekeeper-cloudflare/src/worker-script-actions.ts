/** Action declarations, payload validators, approval-card builders, and 3-outcome apply handlers for `CloudflareWorkerScriptGatekeeper` (kept free of `cloudflare:workers` imports for fast Node + workerd tests). */
import { ActionApplyError, ActionOutcomeUnknownError, defineActions, type ActionContext, type ActionDefinition, type ActionFence, type ActionSetOptions, type TaggedAction } from "@gadgets/gatekeeper-kit/actions";
import { ActionDescriptionBuilder, buildDescription, sanitizeTitle } from "@gadgets/gatekeeper-kit/action-description";
import type { ActionFileReference, ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import type { GatekeeperBlobDownloadSpec, GatekeeperMultipartUploadSpec } from "@gadgets/gatekeeper-kit/policy";
import { extractFullReplaceSettings, projectFullReplaceSettings } from "@gadgets/gatekeeper-kit/policy-l1";
import type { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import { base64ToUint8Array, computeUploadPreviewAllowance, inferContentTypeFromFilename, inferPreviewSyntaxFromFilename, isBinaryBlobPart, normalizeMediaType, uint8ArrayToBase64, validateUploadBlobPartFilename } from "@gadgets/gatekeeper-kit/transport-policy";
import type { ActionKind } from "@gadgets/workshop-shared/gatekeeper";
import { CloudflareResponseBodyReadError, createCloudflareClient, isConfirmedNotFound, isEligibleFor401ErrorRefresh, orNullOnNotFound, scopeTo, type AccessTokenOptions, type CloudflareClientMode, type CloudflareTokenProvider, type CompactBase64Options } from "./cloudflare-client.js";
import { cfPolicyResolver, isStaticAssetRuleModule, isStaticAssetRuleModuleName } from "./metadata/evaluators.js";
import { CF_OPERATIONS, CF_SLICES } from "./metadata/generated/cf-catalog.js";
import { CLOUDFLARE_ROUTING_FAILURE_CODES, CloudflareUpstreamError } from "./metadata/remediation.js";
import type { WorkersDeploymentInput, WorkersVersion, WorkersVersionInput, WorkersVersionItemFull, WorkersVersionItemShort } from "./openapi/index.d.ts";
import { ALLOWED_WORKER_MAIN_MODULE_MEDIA_TYPES, ALLOWED_WORKER_UPLOAD_MODULE_MEDIA_TYPES, buildWorkerVersionUploadBody, cfApiFetch, classifyCloudflarePreDispatchError, CloudflareAuthUnavailableError, fetchPaginatedPageWithBackoff, runCloudflareMutation } from "./platform-api.js";
import type { BaselineVersionReads } from "./worker-reads.js";
import { CANONICAL_VERSION_UUID_RE, CREATABLE_WORKER_SCRIPT_NAME_PATTERN, hasWorkerEditorScopes, WORKER_CREATION_SCOPES, WORKER_READ_ONLY_SLICE, WORKER_SCRIPT_SCOPES, type WorkerScriptAccessLevel } from "./resources.js";
import { VENDOR_ID } from "./vendor.js";
import { makeSecretActionDefs, type NormalizedDeleteSecretPayload } from "./worker-secrets.js";
import type { DeployWorkerVersionInput, RollbackWorkerInput, SetWorkerSubdomainInput, UploadWorkerVersionInput, WorkerBindingInput, WorkerBindingSummary, WorkerJsonValue, WorkerModuleContentType, WorkerVersionDetail, WorkerVersionSummary } from "./worker-script-types.js";

/** 1. Compiled Policy & Upload Constants */
export const WORKER_SLICE = CF_SLICES["worker-script"];
export const UPLOAD_VERSION_OPERATION = CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
export const CREATE_WORKER_VERSION_OPERATION = CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
export const CREATE_WORKER_OPERATION = CF_OPERATIONS["POST /accounts/{account_id}/workers/workers"];
export const WORKER_UPLOAD_FULL_REPLACE_SPEC = UPLOAD_VERSION_OPERATION.stateMapping!.fullReplaceProjection!;
export const WORKER_UPLOAD_LEGACY_FALLBACK_FULL_REPLACE_SPEC = UPLOAD_VERSION_OPERATION.stateMapping!.fallbackFullReplaceProjections![0]!;
export const DEPLOY_VERSION_OPERATION = CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/deployments"];
export const SET_SUBDOMAIN_OPERATION = CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain"];
export const DELETE_SCRIPT_OPERATION = CF_OPERATIONS["DELETE /accounts/{account_id}/workers/scripts/{script_name}"];
export const UPLOAD_MULTIPART_SPEC: GatekeeperMultipartUploadSpec = UPLOAD_VERSION_OPERATION.blobTransport!.upload!;
export const DOWNLOAD_BLOB_SPEC: GatekeeperBlobDownloadSpec = CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}"].blobTransport!.download!;
export const MAX_UPLOAD_MODULES = UPLOAD_MULTIPART_SPEC.maxParts;
export const MAX_UPLOAD_TOTAL_BYTES = UPLOAD_VERSION_OPERATION.blobTransport!.maxBytes;
export const MAX_STORED_MODULE_TOTAL_BYTES = UPLOAD_MULTIPART_SPEC.maxStoredTotalBytes;
export const FILE_SWEEP_GRACE_MS = UPLOAD_MULTIPART_SPEC.fileSweepGraceMs;
export const DEFAULT_LIST_VERSIONS_PER_PAGE = 20;
export const DEFAULT_WORKER_COMPATIBILITY_DATE = "2024-09-23";
export const DEDICATED_UPLOAD_SETTING_FIELDS: Readonly<Record<string, string>> = { compatibility_date: "compatibilityDate", compatibility_flags: "compatibilityFlags", usage_model: "usageModel" };
export const ALLOWED_OUTGOING_RUNTIME_SETTINGS_KEYS = new Set<string>(WORKER_UPLOAD_FULL_REPLACE_SPEC.autoCarryFields ?? ["cache_options", "compatibility_date", "compatibility_flags", "limits", "placement", "usage_model"]);
export const ALLOWED_UPLOAD_SETTINGS_KEYS = new Set<string>(Array.from(ALLOWED_OUTGOING_RUNTIME_SETTINGS_KEYS).filter((k) => !(k in DEDICATED_UPLOAD_SETTING_FIELDS)));
export const WORKER_VERSION_EXTRA_IGNORED_READ_FIELDS = new Set<string>(["metadata", "updated_on", "resources", "env", "handlers", "etag", "script"]);
const MERGEABLE_OBJECT_SETTING_KEYS = new Set<string>(["limits", "cache_options"]);
const PLACEMENT_LOCATOR_KEYS = ["region", "hostname", "host"] as const;
const PLACEMENT_ALLOWED_KEYS = new Set<string>(["mode", "target", ...PLACEMENT_LOCATOR_KEYS]);

export const pickAllowedRuntimeSettings = (raw: Record<string, WorkerJsonValue> | undefined, allowedKeys: ReadonlySet<string>): Record<string, WorkerJsonValue> => raw ? Object.fromEntries(Object.entries(raw).filter(([k, v]) => allowedKeys.has(k) && v !== undefined)) : {};

export const COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
export const PREVIEW_ALIAS_PATTERN = /^[a-z][a-z0-9-]{0,62}$/;
export const MAX_PREVIEW_URL_LABEL_LENGTH = 63;
export const MAX_PREVIEW_WORKER_NAME_LENGTH = 54;
export const MAX_VERSION_TAG_BYTES = 100;
export const MAX_WORKERS_MESSAGE_BYTES = 1_000;
export const MAX_DEPLOYMENT_VERSION_SPLITS = 2;
export const FULL_VERSION_UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const MAX_JSON_DEPTH = 16;
export const MAX_DEPLOYABLE_VERSIONS = 100;
export const PROVISIONAL_VERSION_ID_PREFIX = UPLOAD_VERSION_OPERATION.stateMapping?.provisionalId?.prefix ?? "prov:ver:";
const PROVISIONAL_VERSION_ID_PATTERN = new RegExp(`^${PROVISIONAL_VERSION_ID_PREFIX.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`, "i");
export const isProvisionalVersionId = (id: string): boolean => PROVISIONAL_VERSION_ID_PATTERN.test(id);
export const allocateProvisionalVersionId = (versionIds: ProvisionalIds<string>): string => { const token = crypto.randomUUID().toLowerCase(); return versionIds.allocate(() => `${PROVISIONAL_VERSION_ID_PREFIX}${token}`, { kind: "version" }); };
export const DELETE_WORKER_FORBIDDEN_MESSAGE = "Deleting a Cloudflare Worker requires Workers Admin permission (workers-scripts.admin) on the Cloudflare account and OAuth connection.";
const compiledActionCeiling = (tag: string) => { const base = cfPolicyResolver.getCompiledActionPolicy(tag); return { kind: { tag: base.tag, label: base.label }, autoApprovable: base.autoApprovable, delivery: base.delivery, policyHints: base.policyHints }; };
export const UPLOAD_VERSION_POLICY = compiledActionCeiling("worker.version.upload");
export const UPLOAD_VERSION_CONFIG_POLICY = compiledActionCeiling("worker.version.upload_config");
export const CREATE_WORKER_VERSION_POLICY = compiledActionCeiling("worker.resource.version.create");
export const CREATE_WORKER_VERSION_CONFIG_POLICY = compiledActionCeiling("worker.resource.version.create_config");
export const DEPLOY_VERSION_POLICY = cfPolicyResolver.resolveActionPolicy("worker.deployment.deploy");
export const ROLLBACK_DEPLOYMENT_POLICY = cfPolicyResolver.resolveActionPolicy("worker.deployment.rollback");
export const SET_SUBDOMAIN_POLICY = cfPolicyResolver.resolveActionPolicy("worker.subdomain.update");
export const DELETE_SCRIPT_POLICY = cfPolicyResolver.resolveActionPolicy("worker.script.delete");

/** 2. Payload & Host Types */
export interface StoredWorkerModule { readonly filename: string; readonly contentType: WorkerModuleContentType; readonly file: ActionFileReference; readonly preview?: string; }
export interface ValidatedUploadModule { readonly filename: string; readonly contentType: WorkerModuleContentType; readonly bytes: Uint8Array; readonly preview?: string; }
export interface ValidatedUploadVersionInput {
  readonly mainModule: string; readonly modules: readonly ValidatedUploadModule[]; readonly totalBytes: number;
  readonly message?: string; readonly tag?: string; readonly alias?: string;
  readonly bindings?: readonly WorkerBindingInput[]; readonly keepBindings: boolean; readonly removeBindings?: readonly string[];
  readonly compatibilityDate?: string; readonly compatibilityFlags?: readonly string[];
  readonly usageModel?: "standard" | "bundled" | "unbound"; readonly settings?: Record<string, WorkerJsonValue>;
}
export interface WorkerLiveBaseline {
  readonly latestVersionId?: string | null; readonly latestVersionStatus?: "version" | "empty" | "unknown";
  readonly activeDeploymentId?: string | null; readonly activeDeploymentStatus?: "verified" | "unknown"; readonly activeDeploymentVersionIds?: readonly string[];
  readonly subdomainEnabled?: boolean | null; readonly previewsEnabled?: boolean | null; readonly secretNames?: readonly string[] | null;
  readonly settingsFingerprint?: string | null; readonly settingsStatus?: "verified" | "unknown";
}
export interface NormalizedUploadVersionPayload {
  readonly mainModule: string; readonly modules: readonly StoredWorkerModule[]; readonly totalBytes: number;
  readonly message?: string; readonly tag?: string; readonly alias?: string;
  readonly bindings?: readonly WorkerBindingInput[]; readonly keepBindings: boolean; readonly removeBindings?: readonly string[]; readonly keepAssets?: boolean;
  readonly inheritedBindings?: ReadonlyArray<{ readonly name?: string; readonly type?: string }>;
  readonly carriedContainers?: ReadonlyArray<Record<string, WorkerJsonValue>>; readonly carriedExports?: Readonly<Record<string, Readonly<Record<string, WorkerJsonValue>>>>; readonly compatibilityDate?: string;
  readonly compatibilityFlags?: readonly string[]; readonly usageModel?: "standard" | "bundled" | "unbound";
  readonly settings?: Record<string, WorkerJsonValue>; readonly outgoingSettings?: Record<string, WorkerJsonValue>;
  readonly unmodeledDroppedKeys?: readonly string[];
  readonly isZeroVersion?: boolean; readonly provisionalVersionId?: string; readonly displacedRollbackVersion?: string; readonly displacedRetentionVersion?: string; readonly requiresAdminScope?: boolean; readonly autoApproved?: boolean; readonly baseline?: WorkerLiveBaseline; readonly sourceSubresources?: readonly string[];
}
export interface NormalizedDeployVersionPayload { readonly versions: readonly { readonly versionId: string; readonly percentage: number }[]; readonly message?: string; readonly baseline?: WorkerLiveBaseline; }
export interface NormalizedRollbackDeploymentPayload { readonly versionId: string; readonly message?: string; readonly baseline?: WorkerLiveBaseline; }
export interface NormalizedSetSubdomainPayload { readonly enabled: boolean; readonly previewsEnabled?: boolean; readonly effectivePreviewsEnabled?: boolean; readonly baseline?: WorkerLiveBaseline; }
export interface NormalizedDeleteScriptPayload { readonly baseline?: WorkerLiveBaseline; }
export type WorkerActionMap = {
  uploadVersion: NormalizedUploadVersionPayload;
  uploadVersionConfig: NormalizedUploadVersionPayload;
  uploadVersionAwaitDecision: NormalizedUploadVersionPayload;
  createVersionConfig: NormalizedUploadVersionPayload;
  createVersionAwaitDecision: NormalizedUploadVersionPayload;
  deployVersion: NormalizedDeployVersionPayload; rollbackDeployment: NormalizedRollbackDeploymentPayload; setSubdomain: NormalizedSetSubdomainPayload; deleteScript: NormalizedDeleteScriptPayload; deleteSecret: NormalizedDeleteSecretPayload;
  reconcileUnknownOutcome: { readonly expectedFenceId: string; readonly expectedOwnerKey: string }; clearUnknownOutcomeFence: { readonly expectedFenceId: string; readonly expectedOwnerKey: string }; reconcileStagedSubmission: { readonly stagedActionIds: readonly number[]; readonly stagedActionKinds: readonly string[] };
};
export type WorkerTaggedAction = TaggedAction<WorkerActionMap>;
export interface WorkerSubdomainSnapshot { readonly enabled: boolean | null; readonly enabledIndeterminate?: true; readonly previewsEnabled: boolean | null; readonly previewsEnabledIndeterminate?: true; readonly url?: string; readonly previewUrlSuffix?: string; readonly legacyRouteMissing?: boolean; }
export interface PinnedWorkerIdentity { readonly id: string; readonly name: string; readonly created_on?: string; readonly updated_on?: string; readonly deployed_on?: string | null; readonly preview_url_suffix?: string; readonly subdomain?: { readonly enabled?: boolean; readonly previews_enabled?: boolean; readonly url?: string; readonly preview_url_suffix?: string }; readonly logpush?: boolean; readonly observability?: { readonly enabled?: boolean; readonly logs?: { readonly enabled?: boolean } | null; readonly [key: string]: unknown }; readonly tags?: readonly string[]; readonly tail_consumers?: readonly unknown[]; }
export const resolveEffectivePreviewsEnabled = (sub: Pick<WorkerSubdomainSnapshot, "enabled" | "previewsEnabled" | "previewsEnabledIndeterminate">): boolean | null => (sub.previewsEnabledIndeterminate ? null : sub.previewsEnabled);
export interface CreatedWorkerReceipt { readonly userObjectId: string; readonly accountId: string; readonly scriptName: string; readonly authorityId: string; readonly creationFence: string; readonly workerId?: string; readonly access?: WorkerScriptAccessLevel; readonly createdAt: string; }
export interface WorkerActionHost {
  readonly accountId: string | undefined; readonly scriptName: string; readonly workerId?: string; readonly files: ActionFileStore; readonly versionIds?: ProvisionalIds<string>; readonly markUploadedVersion?: (versionId: string) => void; readonly isUploadedVersion?: (versionId: string) => boolean;
  getToken(options?: AccessTokenOptions): Promise<string>; getEditorToken?: (options?: AccessTokenOptions) => Promise<string>; getAdminToken?: (options?: AccessTokenOptions) => Promise<string>; getEditorGrant?: (options?: AccessTokenOptions) => Promise<{ readonly token: string; readonly authority: string }>; getAdminGrant?: (options?: AccessTokenOptions) => Promise<{ readonly token: string; readonly authority: string }>;
  getAuthority: () => Promise<string>; resolveApprovedAuthority?: (approvedFence: string) => string; getGrantedScopes: () => Promise<readonly string[]>;
  withExclusiveWorkerMutationLock?: <T>(fn: (markDispatched: () => Promise<void>) => Promise<T>, opts?: { readonly actionId?: number; readonly actionLabel?: string; readonly requireAdmin?: boolean }) => Promise<T>;
  readUnknownOutcomeFence?: () => Promise<{ readonly fenceId: string; readonly ownerKey: string; readonly actionLabel: string; readonly message: string; readonly requiresAdmin?: boolean } | null>;
  readLocalDeleteRecovery?: () => { readonly fenceId: string; readonly ownerKey: string } | null;
  readonly reconcileUnknownOutcome?: (expectedFenceId: string, approvedFence: ActionFence | undefined, actionId?: number, allowIndeterminate?: boolean) => Promise<boolean>; readonly reconcileStagedSubmission?: (stagedActionIds: readonly number[], approvedFence?: ActionFence) => Promise<number> | number;
  readonly failOrphanedProvisionalDependents?: () => void;
}
export interface BoundWorkerActionHost extends WorkerActionHost { readonly accountId: string; }
export type WorkerVersionListItem = WorkersVersionItemShort;

/** 3. Validation & Normalization Helpers */
export const nonEmptyString = (value: unknown): string | undefined => (typeof value === "string" && value.length > 0 ? value : undefined);
export function requireBoundHost(host: WorkerActionHost): BoundWorkerActionHost {
  if (!host.accountId) throw new ActionApplyError(`Worker "${host.scriptName}" has not been created yet; approve creation before running Worker operations.`);
  return host as BoundWorkerActionHost;
}
export function validateCreatedWorkerReceiptReplay(receipt: CreatedWorkerReceipt, approverUserObjectId: string, accountId: string, scriptName?: string, requestedAccess?: WorkerScriptAccessLevel): CreatedWorkerReceipt {
  if (receipt.userObjectId !== approverUserObjectId) throw new Error(`Cloudflare Worker "${receipt.scriptName}" was already created under another Cloudflare connection. Ask that connection owner to approve it.`);
  if (receipt.accountId !== accountId) throw new Error(`Cloudflare Worker "${receipt.scriptName}" was already created in Cloudflare account ${receipt.accountId}, not ${accountId}.`);
  if (scriptName !== undefined && receipt.scriptName !== scriptName) throw new Error(`Cloudflare Worker "${receipt.scriptName}" does not match target Worker "${scriptName}".`);
  const receiptAccess = receipt.access ?? "edit";
  if (requestedAccess !== undefined && requestedAccess !== receiptAccess) throw new Error(`Cloudflare Worker "${receipt.scriptName}" was already created with "${receiptAccess}" access, not "${requestedAccess}".`);
  return receipt;
}
export const resolveCreatedWorkerActionFence = ({ currentAuthority, recordFenceGeneration, receipt, userObjectId, accountId }: { readonly currentAuthority: string; readonly recordFenceGeneration: string | undefined; readonly receipt: CreatedWorkerReceipt | undefined; readonly userObjectId: string; readonly accountId: string }): string =>
  receipt && recordFenceGeneration === receipt.creationFence && receipt.userObjectId === userObjectId && receipt.accountId === accountId && receipt.authorityId === currentAuthority ? receipt.creationFence : currentAuthority;

export function inferModuleContentType(mod: { readonly filename: string; readonly contentType?: string }): WorkerModuleContentType {
  if (mod.contentType) {
    const normalized = normalizeMediaType(mod.contentType) as WorkerModuleContentType;
    if (!ALLOWED_WORKER_UPLOAD_MODULE_MEDIA_TYPES.has(normalized)) throw new Error(`Unsupported Cloudflare Worker module content type "${normalized}" for "${mod.filename}".`);
    if (isStaticAssetRuleModuleName(mod.filename) && normalized !== "text/plain") throw new Error(`Static-asset rule module "${mod.filename}" must use content type "text/plain".`);
    return normalized;
  }
  const inferred = inferContentTypeFromFilename(mod.filename) as WorkerModuleContentType;
  return isStaticAssetRuleModuleName(mod.filename) ? "text/plain" : ALLOWED_WORKER_UPLOAD_MODULE_MEDIA_TYPES.has(inferred) ? inferred : "application/octet-stream";
}
export function normalizeWorkersMessage(raw: unknown, label = "Message"): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") throw new Error(`${label} must be a string.`);
  const trimmed = raw.trim();
  if (trimmed.length === 0) return undefined;
  const byteLength = new TextEncoder().encode(trimmed).byteLength;
  if (byteLength > MAX_WORKERS_MESSAGE_BYTES) throw new Error(`${label} is ${byteLength} UTF-8 bytes, exceeding Cloudflare's ${MAX_WORKERS_MESSAGE_BYTES}-byte limit.`);
  return trimmed;
}
export function validateTargetVersionId(rawId: unknown, emptyMessage?: string, opts?: { readonly allowProvisional?: boolean }): string {
  const versionId = typeof rawId === "string" ? rawId.trim() : "";
  if (versionId.length === 0) throw new Error(emptyMessage ?? "Target versionId must be a non-empty Worker version UUID.");
  if (opts?.allowProvisional && isProvisionalVersionId(versionId)) return versionId.toLowerCase();
  if (!FULL_VERSION_UUID_PATTERN.test(versionId)) throw new Error(`Invalid target version ID "${versionId}": Cloudflare deployments require a full version UUID. Call listVersions to find the full UUID.`);
  return versionId.toLowerCase();
}
export function computeModuleTextPreview(filename: string, contentType: string, bytes: Uint8Array, previewedBytesSoFar: number): string | undefined {
  if (isBinaryBlobPart(filename, contentType, DOWNLOAD_BLOB_SPEC) || !computeUploadPreviewAllowance(bytes.byteLength, previewedBytesSoFar, UPLOAD_MULTIPART_SPEC)) return undefined;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return undefined; }
}
export function validateWorkerJsonValue(value: unknown, label: string, depth = 0): WorkerJsonValue {
  if (depth > MAX_JSON_DEPTH) throw new Error(`${label} exceeds maximum JSON nesting depth (${MAX_JSON_DEPTH}).`);
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") { if (!Number.isFinite(value)) throw new Error(`${label} must be a finite JSON number.`); return value; }
  if (Array.isArray(value)) return value.map((item, i) => validateWorkerJsonValue(item, `${label}[${i}]`, depth + 1));
  if (typeof value === "object") {
    const out: Record<string, WorkerJsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") throw new Error(`${label} contains forbidden property key "${k}".`);
      if (v !== undefined) out[k] = validateWorkerJsonValue(v, `${label}.${k}`, depth + 1);
    }
    return out;
  }
  throw new Error(`${label} requires a valid JSON value (found ${typeof value}).`);
}

const CROSS_RESOURCE_BINDING_TYPES = new Set([
  "kv_namespace", "d1", "r2_bucket", "service", "durable_object_namespace", "queue", "ai", "images", "browser",
  "vectorize", "hyperdrive", "analytics_engine", "workflow", "send_email", "secrets_store_secret",
  "mtls_certificate", "pipelines", "dispatch_namespace", "ratelimit",
]);
export function validateWorkerBindingInputs(rawBindings: unknown): readonly WorkerBindingInput[] | undefined {
  if (rawBindings === undefined) return undefined;
  if (!Array.isArray(rawBindings)) throw new Error("bindings must be an array of WorkerBindingInput entries.");
  const seen = new Set<string>(), out: WorkerBindingInput[] = [];
  for (const raw of rawBindings) {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("Every Worker binding must be an object with 'name' and 'type'.");
    const rec = raw as Record<string, unknown>, name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
    if (!name) throw new Error("Every Worker binding must specify a non-empty 'name'.");
    if (seen.has(name)) throw new Error(`Duplicate Worker binding name "${name}".`);
    seen.add(name);
    const type = typeof rec["type"] === "string" ? rec["type"].trim() : "";
    if (type === "secret_text" || type === "secret_key") throw new Error(`Binding "${name}" uses type "${type}", which is rejected in uploadVersion. Secret bindings must never be passed in version uploads.`);
    if (CROSS_RESOURCE_BINDING_TYPES.has(type)) {
      throw new Error(`Binding "${name}" uses cross-resource binding type "${type}", which cannot be attached or retargeted via uploadVersion because it requires an explicit destination grant; existing bindings are preserved unchanged with keepBindings: true or removed via removeBindings.`);
    }
    if (type === "plain_text") {
      if (typeof rec["text"] !== "string") throw new Error(`Binding "${name}" of type "plain_text" requires a string "text" field.`);
      out.push({ name, type: "plain_text", text: rec["text"] });
    } else if (type === "json") {
      if (!("json" in rec) || rec["json"] === undefined) throw new Error(`Binding "${name}" of type "json" requires a "json" field.`);
      out.push({ name, type: "json", json: validateWorkerJsonValue(rec["json"], `Binding "${name}".json`) });
    } else if (type === "version_metadata" || type === "assets") {
      out.push({ name, type });
    } else {
      throw new Error(`Unsupported Worker binding type "${type}" on binding "${name}".`);
    }
  }
  return out;
}

export const serializeWorkerBindingsForCloudflare = (bindings: readonly WorkerBindingInput[]): Record<string, unknown>[] => bindings.map((b) => ({ ...b }));

function requireTrimmedLocator(rec: Record<string, unknown>, key: string, prefix: string): Record<string, string> {
  const raw = rec[key];
  if (typeof raw !== "string" || raw.trim().length === 0) throw new Error(`${prefix}.${key} must be a non-empty string.`);
  return { [key]: raw.trim() };
}
function validatePlacementTarget(entry: unknown, idx: number): Record<string, string> {
  if (typeof entry !== "object" || entry === null || Array.isArray(entry)) throw new Error(`settings.placement.target[${idx}] must be an object.`);
  const rec = entry as Record<string, unknown>, keys = Object.keys(rec);
  if (keys.length !== 1 || !PLACEMENT_LOCATOR_KEYS.includes(keys[0] as (typeof PLACEMENT_LOCATOR_KEYS)[number]))
    throw new Error(`settings.placement.target[${idx}] must specify exactly one of region, hostname, or host.`);
  return requireTrimmedLocator(rec, keys[0]!, `settings.placement.target[${idx}]`);
}
function validatePlacementSetting(value: WorkerJsonValue): WorkerJsonValue {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("settings.placement must be a plain object or null.");
  const rec = value as Record<string, unknown>, keys = Object.keys(rec);
  if (keys.length === 0) throw new Error("settings.placement cannot be empty; pass null to clear placement.");
  for (const k of keys) if (!PLACEMENT_ALLOWED_KEYS.has(k)) throw new Error(`settings.placement does not allow subkey "${k}".`);
  const locators = PLACEMENT_LOCATOR_KEYS.filter((k) => Object.hasOwn(rec, k)), hasTarget = Object.hasOwn(rec, "target"), mode = rec["mode"];
  if (mode === "smart") {
    if (locators.length > 0 || hasTarget) throw new Error('settings.placement with mode "smart" cannot specify region, hostname, host, or target.');
    return { mode: "smart" };
  }
  if (mode === "targeted") {
    if (hasTarget) {
      if (locators.length > 0) throw new Error('settings.placement with mode "targeted" cannot combine target with region, hostname, or host.');
      if (!Array.isArray(rec["target"]) || rec["target"].length !== 1) throw new Error("settings.placement.target must contain exactly one target.");
      return { mode: "targeted", target: [validatePlacementTarget(rec["target"][0], 0)] };
    }
    if (locators.length !== 1) throw new Error('settings.placement with mode "targeted" must specify target or exactly one of region, hostname, or host.');
    return { mode: "targeted", ...requireTrimmedLocator(rec, locators[0]!, "settings.placement") };
  }
  if (mode !== undefined) throw new Error('settings.placement.mode must be "smart" or "targeted".');
  if (hasTarget) throw new Error('settings.placement.target requires mode: "targeted".');
  if (locators.length !== 1) throw new Error("settings.placement without mode must specify exactly one of region, hostname, or host.");
  return requireTrimmedLocator(rec, locators[0]!, "settings.placement");
}
function validateTypedObjectSetting(value: WorkerJsonValue, field: string, allowed: readonly string[], isValid: (v: WorkerJsonValue) => boolean, desc: string): WorkerJsonValue {
  if (value === null) return null;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error(`settings.${field} must be a plain object or null.`);
  const rec = value as Record<string, WorkerJsonValue>, keys = Object.keys(rec), out: Record<string, WorkerJsonValue> = {};
  if (keys.length === 0) throw new Error(`settings.${field} cannot be empty; pass null to clear ${field}.`);
  for (const k of keys) {
    if (!allowed.includes(k)) throw new Error(`settings.${field} does not allow subkey "${k}".`);
    const v = rec[k]!;
    if (v !== null && !isValid(v)) throw new Error(`settings.${field}.${k} must be a ${desc} or null.`);
    out[k] = v;
  }
  return out;
}

export function validateUploadVersionInput(input: UploadWorkerVersionInput, scriptName?: string): ValidatedUploadVersionInput {
  if (!Array.isArray(input.modules) || input.modules.length === 0) throw new Error("Upload must include at least one module in 'modules'.");
  if (input.modules.length > MAX_UPLOAD_MODULES) throw new Error(`Upload exceeds maximum module count (${MAX_UPLOAD_MODULES}).`);
  const mainModule = validateUploadBlobPartFilename(input.mainModule, UPLOAD_MULTIPART_SPEC);
  const encoder = new TextEncoder(), seen = new Set<string>(), modules: ValidatedUploadModule[] = [];
  let totalBytes = 0, previewedBytes = 0, mainModuleContentType: WorkerModuleContentType | undefined;
  for (const rawMod of input.modules) {
    const filename = validateUploadBlobPartFilename(rawMod.filename, UPLOAD_MULTIPART_SPEC);
    if (seen.has(filename)) throw new Error(`Duplicate module filename "${filename}".`);
    seen.add(filename);
    const hasContent = "content" in rawMod && rawMod.content !== undefined, hasBase64 = "contentBase64" in rawMod && rawMod.contentBase64 !== undefined;
    if (Number(hasContent) + Number(hasBase64) !== 1) throw new Error(`Module "${filename}" must specify exactly one of "content" or "contentBase64".`);
    const explicitContentType = rawMod.contentType !== undefined ? normalizeMediaType(rawMod.contentType) : undefined;
    if (rawMod.contentType !== undefined && !explicitContentType) throw new Error(`Module "${filename}" contentType must be a non-empty MIME type.`);
    let bytes: Uint8Array;
    if (hasBase64) {
      const b64 = (rawMod as { contentBase64: unknown }).contentBase64;
      if (typeof b64 !== "string") throw new Error(`Module "${filename}" contentBase64 must be a string.`);
      if (totalBytes + Math.floor((b64.replace(/\s+/g, "").length * 3) / 4) > MAX_UPLOAD_TOTAL_BYTES + 3) throw new Error(`Total module payload exceeds ${Math.floor(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MiB limit.`);
      try { bytes = base64ToUint8Array(b64); } catch { throw new Error(`Module "${filename}" has invalid base64 contentBase64.`); }
    } else {
      const content = (rawMod as { content: unknown }).content;
      if (typeof content !== "string") throw new Error(`Module "${filename}" content must be a string.`);
      bytes = encoder.encode(content);
    }
    const resolvedContentType = inferModuleContentType({ filename, contentType: explicitContentType });
    if (filename === mainModule) mainModuleContentType = resolvedContentType;
    const preview = computeModuleTextPreview(filename, resolvedContentType, bytes, previewedBytes);
    if (totalBytes + bytes.byteLength > MAX_UPLOAD_TOTAL_BYTES) throw new Error(`Total module payload exceeds ${Math.floor(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MiB limit.`);
    if (preview !== undefined) previewedBytes += bytes.byteLength;
    totalBytes += bytes.byteLength;
    modules.push({ filename, contentType: resolvedContentType, bytes, ...(preview !== undefined ? { preview } : {}) });
  }
  if (mainModuleContentType === undefined) throw new Error(`MainModule "${mainModule}" was not found in modules.`);
  if (!ALLOWED_WORKER_MAIN_MODULE_MEDIA_TYPES.has(mainModuleContentType)) throw new Error(`MainModule "${mainModule}" must use an ES module contentType (${[...ALLOWED_WORKER_MAIN_MODULE_MEDIA_TYPES].join(" or ")}), got "${mainModuleContentType}".`);
  const message = normalizeWorkersMessage(input.message, "Version message");
  const tag = input.tag !== undefined ? input.tag.trim() : undefined;
  if (tag !== undefined && encoder.encode(tag).byteLength > MAX_VERSION_TAG_BYTES) throw new Error(`Version tag must be <= ${MAX_VERSION_TAG_BYTES} UTF-8 bytes.`);
  const alias = input.alias !== undefined ? input.alias.trim() : undefined;
  if (alias !== undefined && alias.length > 0 && !PREVIEW_ALIAS_PATTERN.test(alias)) throw new Error(`Invalid version alias "${alias}": must start with a lowercase ASCII letter, contain only lowercase ASCII letters, digits, and hyphens (max ${MAX_PREVIEW_URL_LABEL_LENGTH} chars).`);
  if (alias && scriptName && alias.length + 1 + scriptName.length > MAX_PREVIEW_URL_LABEL_LENGTH) throw new Error(`Version alias "${alias}" combined with Worker name "${scriptName}" exceeds Cloudflare's ${MAX_PREVIEW_URL_LABEL_LENGTH}-character DNS label limit for preview URLs.`);
  const compatibilityDate = input.compatibilityDate !== undefined ? input.compatibilityDate.trim() : undefined;
  if (compatibilityDate !== undefined && !COMPATIBILITY_DATE_PATTERN.test(compatibilityDate)) throw new Error(`compatibilityDate must use YYYY-MM-DD format (got "${compatibilityDate}").`);
  let compatibilityFlags: readonly string[] | undefined;
  if (input.compatibilityFlags !== undefined) {
    if (!Array.isArray(input.compatibilityFlags) || input.compatibilityFlags.some((f) => typeof f !== "string" || f.trim().length === 0)) throw new Error("compatibilityFlags must be an array of non-empty strings.");
    compatibilityFlags = input.compatibilityFlags.map((f) => f.trim());
  }
  if (input.usageModel !== undefined && input.usageModel !== "standard" && input.usageModel !== "bundled" && input.usageModel !== "unbound") throw new Error(`Invalid usageModel "${String(input.usageModel)}".`);
  if (input.keepBindings !== undefined && typeof input.keepBindings !== "boolean") throw new Error("keepBindings must be a boolean."); const keepBindings = input.keepBindings ?? true;
  const bindings = validateWorkerBindingInputs(input.bindings);
  let removeBindings: readonly string[] | undefined;
  if (input.removeBindings !== undefined) {
    if (!Array.isArray(input.removeBindings)) throw new Error("removeBindings must be an array of non-empty binding names.");
    const seenRemove = new Set<string>(), declaredNames = new Set((bindings ?? []).map((b) => b.name)), list: string[] = [];
    for (const raw of input.removeBindings) {
      if (typeof raw !== "string" || raw.trim().length === 0) throw new Error("removeBindings must be an array of non-empty binding names.");
      const name = raw.trim();
      if (seenRemove.has(name)) throw new Error(`Duplicate binding name "${name}" in removeBindings.`);
      if (declaredNames.has(name)) throw new Error(`Binding "${name}" cannot appear in both bindings and removeBindings.`);
      seenRemove.add(name); list.push(name);
    }
    if (list.length > 0 && !keepBindings) throw new Error("removeBindings cannot be combined with keepBindings: false; omit keepBindings (or set it to true) to selectively remove bindings.");
    if (list.length > 0) removeBindings = list;
  }
  let settings: Record<string, WorkerJsonValue> | undefined;
  if (input.settings !== undefined) {
    if (typeof input.settings !== "object" || input.settings === null || Array.isArray(input.settings)) throw new Error("settings must be a plain JSON object.");
    settings = {};
    for (const [k, v] of Object.entries(input.settings)) {
      if (k === "__proto__" || k === "constructor" || k === "prototype") throw new Error(`settings contains forbidden property key "${k}".`);
      if (v === undefined) continue;
      const dedicated = DEDICATED_UPLOAD_SETTING_FIELDS[k];
      if (dedicated) throw new Error(`settings.${k} is not allowed; pass top-level "${dedicated}" instead.`);
      if (!ALLOWED_UPLOAD_SETTINGS_KEYS.has(k)) throw new Error(`Unsupported settings key "${k}". Allowed runtime settings overrides: ${Array.from(ALLOWED_UPLOAD_SETTINGS_KEYS).toSorted().join(", ")}.`);
      const validatedValue = validateWorkerJsonValue(v, `settings.${k}`);
      settings[k] = k === "placement" ? validatePlacementSetting(validatedValue)
        : k === "limits" ? validateTypedObjectSetting(validatedValue, "limits", ["cpu_ms", "subrequests"], (x) => typeof x === "number" && Number.isInteger(x) && x >= 1, "positive integer")
        : k === "cache_options" ? validateTypedObjectSetting(validatedValue, "cache_options", ["enabled", "cross_version_cache"], (x) => typeof x === "boolean", "boolean") : validatedValue;
    }
  }
  const validated: ValidatedUploadVersionInput = {
    mainModule, modules, totalBytes, keepBindings, ...(removeBindings ? { removeBindings } : {}),
    ...(message !== undefined ? { message } : {}), ...(tag !== undefined && tag.length > 0 ? { tag } : {}), ...(alias !== undefined && alias.length > 0 ? { alias } : {}),
    ...(bindings !== undefined ? { bindings } : {}), ...(compatibilityDate !== undefined ? { compatibilityDate } : {}),
    ...(compatibilityFlags !== undefined ? { compatibilityFlags } : {}), ...(input.usageModel !== undefined ? { usageModel: input.usageModel } : {}),
    ...(settings !== undefined && Object.keys(settings).length > 0 ? { settings } : {}),
  };
  assertWorkerUploadPayloadSize(buildWorkerUploadMetadata({ ...validated, settings: undefined }), totalBytes);
  return validated;
}

export function buildWorkerUploadMetadata(p: Pick<NormalizedUploadVersionPayload, "mainModule" | "message" | "tag" | "alias" | "outgoingSettings" | "settings" | "compatibilityDate" | "compatibilityFlags" | "usageModel" | "bindings" | "keepBindings" | "removeBindings" | "inheritedBindings" | "keepAssets" | "carriedContainers" | "carriedExports">): Record<string, unknown> {
  const annotations: Record<string, string> = { ...(p.message ? { "workers/message": p.message } : {}), ...(p.tag ? { "workers/tag": p.tag } : {}), ...(p.alias ? { "workers/alias": p.alias } : {}) };
  const selectiveRemove = Boolean(p.removeBindings?.length);
  const serializedBindings = [...(p.bindings ? serializeWorkerBindingsForCloudflare(p.bindings) : []), ...(selectiveRemove ? (p.inheritedBindings ?? []).filter((b): b is { readonly name: string; readonly type?: string } => typeof b.name === "string" && b.name.length > 0).map((b) => ({ name: b.name, type: b.type === "assets" ? "assets" : "inherit" })) : [])];
  return {
    ...pickAllowedRuntimeSettings(p.outgoingSettings ?? p.settings, ALLOWED_OUTGOING_RUNTIME_SETTINGS_KEYS), main_module: p.mainModule,
    ...(p.compatibilityDate ? { compatibility_date: p.compatibilityDate } : {}),
    ...(p.outgoingSettings === undefined && p.compatibilityFlags !== undefined ? { compatibility_flags: p.compatibilityFlags } : {}),
    ...(p.usageModel ? { usage_model: p.usageModel } : {}), ...(p.bindings || selectiveRemove ? { bindings: serializedBindings } : {}),
    ...(p.keepBindings && !selectiveRemove ? { keep_bindings: Array.from(new Set<string>(["secret_text", "secret_key", "plain_text", "json", ...(p.inheritedBindings ?? []).map((b) => b.type).filter((t): t is string => typeof t === "string" && t.length > 0)])) } : {}),
    ...(p.keepAssets === true ? { keep_assets: true } : {}), ...(p.carriedContainers?.length ? { containers: p.carriedContainers } : {}), ...(p.carriedExports ? { exports: p.carriedExports } : {}), ...(Object.keys(annotations).length > 0 ? { annotations } : {}),
  };
}
export function assertWorkerUploadPayloadSize(metadata: Record<string, unknown>, moduleTotalBytes: number): void {
  const totalBytes = new TextEncoder().encode(JSON.stringify(metadata)).byteLength + moduleTotalBytes;
  if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) throw new Error(`Worker version upload (metadata + modules) exceeds ${MAX_UPLOAD_TOTAL_BYTES}-byte limit (${totalBytes} bytes).`);
}

export function assertWorkersDevEligibleScriptName(scriptName: string, opts: { readonly enabled: boolean; readonly previewsEnabled: boolean }): void {
  if (!opts.enabled && !opts.previewsEnabled) return;
  if (!CREATABLE_WORKER_SCRIPT_NAME_PATTERN.test(scriptName)) {
    throw new Error(`Worker name "${scriptName}" cannot serve on workers.dev: Cloudflare requires a lowercase alphanumeric-and-hyphen DNS label of 1 to ${MAX_PREVIEW_URL_LABEL_LENGTH} characters (starting and ending with a letter or digit).`);
  }
  if (opts.previewsEnabled && scriptName.length > MAX_PREVIEW_WORKER_NAME_LENGTH) {
    throw new Error(`Worker name "${scriptName}" is ${scriptName.length} characters; Cloudflare preview URLs require Worker names of ${MAX_PREVIEW_WORKER_NAME_LENGTH} characters or fewer. Pass previewsEnabled: false to update workers.dev subdomain without enabling preview URLs.`);
  }
}

export function normalizeSetSubdomainInput(input: SetWorkerSubdomainInput, scriptName?: string): { readonly enabled: boolean; readonly previewsEnabled?: boolean } {
  if (typeof input.enabled !== "boolean") throw new Error("setSubdomain requires a boolean 'enabled' field.");
  if (input.previewsEnabled !== undefined && typeof input.previewsEnabled !== "boolean") throw new Error("previewsEnabled must be a boolean when provided.");
  if (scriptName) assertWorkersDevEligibleScriptName(scriptName, { enabled: input.enabled, previewsEnabled: input.previewsEnabled === true });
  return { enabled: input.enabled, ...(input.previewsEnabled !== undefined ? { previewsEnabled: input.previewsEnabled } : {}) };
}
export function normalizeDeployVersionInput(input: DeployWorkerVersionInput, opts?: { readonly allowProvisional?: boolean }): NormalizedDeployVersionPayload {
  if (!Array.isArray(input.versions) || input.versions.length === 0) throw new Error("deployVersion requires at least one target version split.");
  if (input.versions.length > MAX_DEPLOYMENT_VERSION_SPLITS) throw new Error(`Cloudflare deployments support at most ${MAX_DEPLOYMENT_VERSION_SPLITS} version splits (got ${input.versions.length}).`);
  const seen = new Set<string>(), versions: { versionId: string; percentage: number }[] = []; let total = 0;
  for (const split of input.versions) {
    const versionId = validateTargetVersionId(split.versionId, "Every deployment split must specify a non-empty versionId.", opts);
    if (seen.has(versionId)) throw new Error(`Duplicate versionId "${versionId}" in deployment split.`);
    seen.add(versionId);
    const pct = split.percentage;
    if (typeof pct !== "number" || !Number.isFinite(pct) || pct < 0 || pct > 100 || (pct > 0 && pct < 0.01)) throw new Error(`Deployment percentage for version "${versionId}" must be 0 or a finite number between 0.01 and 100.`);
    total += pct; versions.push({ versionId, percentage: pct === 0 ? 0 : pct });
  }
  if (Math.abs(total - 100) > 1e-6) throw new Error(`Deployment version percentages must sum to 100 (got ${total}).`);
  const message = normalizeWorkersMessage(input.message, "Deployment message");
  return { versions, ...(message !== undefined ? { message } : {}) };
}
export function normalizeRollbackDeploymentInput(input: RollbackWorkerInput, opts?: { readonly allowProvisional?: boolean }): NormalizedRollbackDeploymentPayload {
  const versionId = validateTargetVersionId(input.versionId, "Rollback deployment requires a non-empty target versionId.", opts), message = normalizeWorkersMessage(input.message, "Rollback message");
  return { versionId, ...(message !== undefined ? { message } : {}) };
}

export const fileHandlesForAction = (action: WorkerTaggedAction): readonly ActionFileReference[] => (action.kind === "uploadVersion" || action.kind === "uploadVersionConfig" || action.kind === "uploadVersionAwaitDecision" || action.kind === "createVersionConfig" || action.kind === "createVersionAwaitDecision" ? action.payload.modules.map((m) => m.file) : []);
export const releaseUploadModules = (payload: NormalizedUploadVersionPayload, host: WorkerActionHost): void => { for (const mod of payload.modules) host.files.delete(mod.file); };

/** 4. Cloudflare API Client & Live State Helpers */
export const boundValues = (host: BoundWorkerActionHost): Readonly<Record<string, string>> => ({ account_id: host.accountId, script_name: host.scriptName, worker_id: host.workerId ?? host.scriptName });

export function workerClient(host: BoundWorkerActionHost, opts?: { readonly mode?: CloudflareClientMode; readonly suppressNotFoundWarn?: boolean; readonly maxResponseBytes?: number; readonly compactBase64?: CompactBase64Options; readonly timeoutMs?: number; readonly token?: CloudflareTokenProvider }) {
  return scopeTo(createCloudflareClient(opts?.token ?? host.getToken, { slice: opts?.mode === "write" ? WORKER_SLICE : WORKER_READ_ONLY_SLICE, boundValues: boundValues(host) }, {
    mode: opts?.mode ?? "read", suppressNotFoundWarn: opts?.suppressNotFoundWarn ?? true,
    ...(opts?.maxResponseBytes !== undefined ? { maxResponseBytes: opts.maxResponseBytes } : {}),
    ...(opts?.compactBase64 ? { compactBase64: opts.compactBase64 } : {}),
    ...(opts?.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
  }), {
    "/accounts/{account_id}/workers/scripts/{script_name}": { account_id: host.accountId, script_name: host.scriptName },
    "/accounts/{account_id}/workers/workers/{worker_id}": { account_id: host.accountId, worker_id: host.workerId ?? host.scriptName },
  });
}

export async function verifyPinnedWorkerIdentity(host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider): Promise<PinnedWorkerIdentity | null> {
  if (!host.workerId) return null;
  const rawResp = await orNullOnNotFound(() => workerClient(host, { token: tokenOverride }).get("/accounts/{account_id}/workers/workers/{worker_id}"));
  const worker = (rawResp?.result as PinnedWorkerIdentity | undefined) ?? null;
  if (!worker) throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" no longer exists.`);
  if (!nonEmptyString(worker.id) || !nonEmptyString(worker.name) || worker.id !== host.workerId || worker.name !== host.scriptName)
    throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" (${host.workerId}) no longer matches its pinned identity.`);
  return worker;
}

export async function readLegacyBoundToPinnedWorker<T>(host: BoundWorkerActionHost, read: () => Promise<T>, tokenOverride?: CloudflareTokenProvider): Promise<{ readonly worker: PinnedWorkerIdentity | null; readonly value: T }> {
  if (!host.workerId) return { worker: null, value: await read() };
  const before = await verifyPinnedWorkerIdentity(host, tokenOverride);
  const value = await read();
  const after = await verifyPinnedWorkerIdentity(host, tokenOverride);
  if (before && after && (before.id !== after.id || before.name !== after.name || before.created_on !== after.created_on || before.updated_on !== after.updated_on || before.deployed_on !== after.deployed_on))
    throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" changed while reading its live state; retry the read.`);
  return { worker: after ?? before, value };
}

export async function fetchWorkerSubdomainSnapshot(host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider, opts?: { readonly allowUnavailableLegacy?: boolean }): Promise<WorkerSubdomainSnapshot> {
  const rawWorker = await verifyPinnedWorkerIdentity(host, tokenOverride);
  let rawSub = rawWorker?.subdomain, enabledConflict = false, previewsConflict = false;
  const hasCompleteModern = typeof rawSub?.enabled === "boolean" && typeof rawSub?.previews_enabled === "boolean";
  const legacy = await readLegacyBoundToPinnedWorker(host, async () => {
    try { return await orNullOnNotFound(() => workerClient(host, { token: tokenOverride }).get("/accounts/{account_id}/workers/scripts/{script_name}/subdomain")); } catch (err) {
      if (!opts?.allowUnavailableLegacy || !hasCompleteModern || err instanceof CloudflareAuthUnavailableError || err instanceof ActionApplyError || (err instanceof CloudflareUpstreamError && (err.classification.kind === "authentication_failed" || err.classification.kind === "missing_permission"))) throw err;
      return undefined;
    }
  }, tokenOverride);
  const res = legacy.value?.result;
  if (res) {
    enabledConflict = typeof rawSub?.enabled === "boolean" && typeof res.enabled === "boolean" && rawSub.enabled !== res.enabled;
    previewsConflict = typeof rawSub?.previews_enabled === "boolean" && typeof res.previews_enabled === "boolean" && rawSub.previews_enabled !== res.previews_enabled;
    rawSub = { ...rawSub, ...(typeof rawSub?.enabled !== "boolean" && typeof res.enabled === "boolean" ? { enabled: res.enabled } : {}), ...(typeof rawSub?.previews_enabled !== "boolean" && typeof res.previews_enabled === "boolean" ? { previews_enabled: res.previews_enabled } : {}) };
  } else if (!rawSub && !rawWorker) return { enabled: false, enabledIndeterminate: true, previewsEnabled: null, previewsEnabledIndeterminate: true, ...(legacy.value === null ? { legacyRouteMissing: true } : {}) };
  const hasEnabled = !enabledConflict && typeof rawSub?.enabled === "boolean", hasPreviews = !previewsConflict && typeof rawSub?.previews_enabled === "boolean";
  const url = nonEmptyString(rawSub?.url), previewUrlSuffix = nonEmptyString(rawSub?.preview_url_suffix) ?? nonEmptyString(rawWorker?.preview_url_suffix);
  return { enabled: hasEnabled ? rawSub!.enabled! : null, ...(!hasEnabled ? { enabledIndeterminate: true } : {}), previewsEnabled: hasPreviews ? rawSub!.previews_enabled! : null, ...(!hasPreviews ? { previewsEnabledIndeterminate: true } : {}), ...(url ? { url } : {}), ...(previewUrlSuffix ? { previewUrlSuffix } : {}), ...(legacy.value === null ? { legacyRouteMissing: true } : {}) };
}

const isPlainObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasDroppedPkgDeps = (raw: Record<string, unknown> | null | undefined): boolean => { const v = raw?.["package_dependencies"]; return Array.isArray(v) ? v.length > 0 : v != null; };
export function extractLiveRuntimeSettings(raw: Record<string, unknown> | null | undefined, source: "modern" | "legacy" = "modern"): { readonly settings: Record<string, WorkerJsonValue>; readonly unmodeledKeys: readonly string[] } {
  const { settings, unmodeledKeys } = extractFullReplaceSettings(raw, source === "legacy" ? WORKER_UPLOAD_LEGACY_FALLBACK_FULL_REPLACE_SPEC : WORKER_UPLOAD_FULL_REPLACE_SPEC, WORKER_VERSION_EXTRA_IGNORED_READ_FIELDS);
  return { settings: settings as Record<string, WorkerJsonValue>, unmodeledKeys: source === "modern" && hasDroppedPkgDeps(raw) ? [...unmodeledKeys, "package_dependencies"].toSorted() : unmodeledKeys };
}
export function extractLiveContainers(raw: Record<string, unknown> | null | undefined): ReadonlyArray<Record<string, WorkerJsonValue>> | undefined {
  const rawContainers = raw?.["containers"];
  if (rawContainers == null) return undefined;
  if (!Array.isArray(rawContainers)) throw new Error("Cannot safely upload a Worker version because the pinned version reports an unsupported containers configuration.");
  return rawContainers.length === 0 ? undefined : rawContainers.map((item, i) => {
    if (!isPlainObj(item) || typeof item["class_name"] !== "string" || !item["class_name"]) throw new Error(`Cannot safely upload a Worker version because pinned containers[${i}] is missing a valid class_name.`);
    return validateWorkerJsonValue(item, `containers[${i}]`) as Record<string, WorkerJsonValue>;
  });
}
export function extractLiveWorkerExports(raw: Record<string, unknown> | null | undefined): Readonly<Record<string, Readonly<Record<string, WorkerJsonValue>>>> | undefined {
  if (raw?.["exports"] == null) return undefined;
  if (!isPlainObj(raw["exports"])) throw new Error("Cannot safely upload a Worker version because the live version reports an unsupported exports configuration.");
  const entries = Object.entries(raw["exports"]), out: Record<string, Record<string, WorkerJsonValue>> = {};
  if (entries.length === 0) return undefined;
  for (const [name, entry] of entries) {
    const rec = isPlainObj(entry) ? entry : null, cache = rec?.["cache"], cacheOk = cache === undefined || (isPlainObj(cache) && Object.keys(cache).every((k) => k === "enabled") && typeof cache["enabled"] === "boolean");
    if (!rec || rec["type"] !== "worker" || (rec["state"] !== undefined && rec["state"] !== "created") || Object.keys(rec).some((k) => k !== "type" && k !== "state" && k !== "cache") || !cacheOk) throw new Error(`Cannot safely upload a Worker version because live exports["${name}"] cannot be preserved safely.`);
    Object.defineProperty(out, name, { value: { type: "worker", ...(rec["state"] !== undefined ? { state: "created" } : {}), ...(cache !== undefined ? { cache: { enabled: (cache as Record<string, boolean>)["enabled"] } } : {}) }, enumerable: true, writable: true, configurable: true });
  }
  return out;
}
export function mergeLiveRuntimeSource(liveSettingsRaw: Record<string, unknown> | null, modernVersionRaw: Record<string, unknown> | null, opts?: { readonly settingsMatchesLatest?: boolean; readonly legacyVersionRaw?: Record<string, unknown> | null }): { readonly merged: Record<string, unknown> | null; readonly unreconciledKeys: readonly string[]; readonly exportsConflict?: boolean } {
  const lRes = opts?.legacyVersionRaw?.["resources"], lRt = isPlainObj(lRes) ? lRes["script_runtime"] : null, hasVer = modernVersionRaw !== null || isPlainObj(lRt);
  if (!liveSettingsRaw && !hasVer) return { merged: null, unreconciledKeys: [] };
  const merged: Record<string, unknown> = modernVersionRaw ? { ...modernVersionRaw } : {};
  const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(",")}]` : v && typeof v === "object" ? `{${Object.entries(v as Record<string, unknown>).filter(([ek, ev]) => ev !== undefined && !(ek === "state" && (v as Record<string, unknown>)["type"] === "worker" && ev === "created")).toSorted(([a], [b]) => a.localeCompare(b)).map(([ek, ev]) => `${JSON.stringify(ek)}:${canon(ev)}`).join(",")}}` : JSON.stringify(v);
  if (isPlainObj(lRt)) {
    const lLim = lRt["limits"], mLim = merged["limits"], mFlagsRaw = merged["compatibility_flags"], lFlagsRaw = lRt["compatibility_flags"], lExpRaw = lRt["exports"];
    if (isPlainObj(lLim)) { const lim: Record<string, unknown> = isPlainObj(mLim) ? { ...mLim } : {}; for (const [k, v] of Object.entries(lLim)) if (v !== undefined) { if (lim[k] !== undefined && lim[k] !== v) throw new Error(`Cannot safely upload a Worker version because modern and legacy version responses disagree on runtime limits.${k}.`); if (v !== null) lim[k] = v; } if (Object.keys(lim).length > 0) merged["limits"] = lim; }
    for (const k of ["compatibility_date", "usage_model"] as const) { const lv = typeof lRt[k] === "string" && lRt[k].trim() ? lRt[k].trim() : undefined, mv = typeof merged[k] === "string" && (merged[k] as string).trim() ? (merged[k] as string).trim() : undefined; if (lv !== undefined) { if (mv !== undefined && mv !== lv) throw new Error(`Cannot safely upload a Worker version because modern and legacy version responses disagree on runtime ${k}.`); if (mv === undefined) merged[k] = lv; } }
    if ((mFlagsRaw != null && !Array.isArray(mFlagsRaw)) || (lFlagsRaw != null && !Array.isArray(lFlagsRaw))) throw new Error("Cannot safely upload a Worker version because the live version reports an unsupported compatibility_flags configuration.");
    if (modernVersionRaw !== null) { if (JSON.stringify([...new Set((Array.isArray(mFlagsRaw) ? mFlagsRaw : []).map(String))].toSorted()) !== JSON.stringify([...new Set((Array.isArray(lFlagsRaw) ? lFlagsRaw : []).map(String))].toSorted())) throw new Error("Cannot safely upload a Worker version because modern and legacy version responses disagree on runtime compatibility_flags."); } else if (lFlagsRaw != null) merged["compatibility_flags"] = lFlagsRaw;
    if (lExpRaw != null) { if (!isPlainObj(lExpRaw) || (merged["exports"] != null && !isPlainObj(merged["exports"]))) throw new Error("Cannot safely upload a Worker version because the live version reports an unsupported exports configuration."); if (merged["exports"] == null) merged["exports"] = lExpRaw; else if (canon(merged["exports"]) !== canon(lExpRaw)) throw new Error("Cannot safely upload a Worker version because modern and legacy version responses disagree on runtime exports."); }
  }
  if (hasVer && merged["compatibility_flags"] == null) merged["compatibility_flags"] = [];
  const unreconciledKeys: string[] = [], hasVal = (v: unknown): boolean => v != null && (typeof v !== "string" || v.trim().length > 0) && (!isPlainObj(v) || Object.values(v).some((x) => x != null)); let exportsConflict = false;
  if (liveSettingsRaw) {
    const sExt = extractFullReplaceSettings(liveSettingsRaw, WORKER_UPLOAD_FULL_REPLACE_SPEC, WORKER_VERSION_EXTRA_IGNORED_READ_FIELDS), mExt = extractFullReplaceSettings(merged, WORKER_UPLOAD_FULL_REPLACE_SPEC, WORKER_VERSION_EXTRA_IGNORED_READ_FIELDS), sExp = liveSettingsRaw["exports"], sCont = liveSettingsRaw["containers"], sExpNonEmpty = sExp != null && (!isPlainObj(sExp) || Object.keys(sExp).length > 0);
    for (const k of WORKER_UPLOAD_FULL_REPLACE_SPEC.autoCarryFields) {
      const sv = sExt.settings[k], mv = mExt.settings[k], rawS = liveSettingsRaw[k], sObj = isPlainObj(rawS) ? rawS : sv, hasUnmodeled = sExt.unmodeledKeys.some((u) => u === k || u.startsWith(`${k}.`));
      if (WORKER_UPLOAD_FULL_REPLACE_SPEC.fieldRules[k]?.isSetArray) { if (!hasVer && rawS != null && (!Array.isArray(rawS) || rawS.length > 0)) { if (opts?.settingsMatchesLatest) merged[k] = rawS; else unreconciledKeys.push(k); } continue; }
      if (!hasVal(sv) && !hasUnmodeled) continue;
      if (MERGEABLE_OBJECT_SETTING_KEYS.has(k) && isPlainObj(sObj) && isPlainObj(mv)) { const missing = Object.entries(sObj).filter(([sk, skv]) => skv != null && (!Object.hasOwn(mv, sk) || mv[sk] == null)); if (missing.length > 0) { if (opts?.settingsMatchesLatest && Object.entries(mv).every(([sk, mkv]) => mkv == null || !Object.hasOwn(sObj, sk) || sObj[sk] == null || sObj[sk] === mkv)) merged[k] = { ...mv, ...Object.fromEntries(missing) }; else unreconciledKeys.push(...missing.map(([sk]) => `${k}.${sk}`)); } }
        else if (!hasVal(mv)) { if (opts?.settingsMatchesLatest) merged[k] = hasUnmodeled ? rawS : typeof sv === "string" ? sv.trim() : sv; else { const subKeys = MERGEABLE_OBJECT_SETTING_KEYS.has(k) && isPlainObj(sObj) ? Object.entries(sObj).filter(([, skv]) => skv != null).map(([sk]) => `${k}.${sk}`) : []; unreconciledKeys.push(...(subKeys.length > 0 ? subKeys : [k])); } }
    }
    if (sExp != null && merged["exports"] == null && !sExpNonEmpty) { if (opts?.settingsMatchesLatest) merged["exports"] = sExp; }
    else if (sExpNonEmpty) { if (merged["exports"] == null) { if (opts?.settingsMatchesLatest) { if (!isPlainObj(sExp)) throw new Error("Cannot safely upload a Worker version because the live /settings response reports an unsupported exports configuration."); merged["exports"] = sExp; } else unreconciledKeys.push("exports"); } else if (!isPlainObj(sExp) || !isPlainObj(merged["exports"]) || canon(merged["exports"]) !== canon(sExp)) { if (opts?.settingsMatchesLatest) throw new Error("Cannot safely upload a Worker version because version and /settings responses disagree on runtime exports."); exportsConflict = true; } }
    if (modernVersionRaw === null && merged["containers"] == null && sCont != null && (!Array.isArray(sCont) || sCont.length > 0)) { if (opts?.settingsMatchesLatest) merged["containers"] = sCont; else unreconciledKeys.push("containers"); }
  }
  return { merged, unreconciledKeys: unreconciledKeys.toSorted(), ...(exportsConflict ? { exportsConflict: true } : {}) };
}
export function projectUploadRuntimeSettings(liveSettingsRaw: Record<string, unknown> | null, validated: ValidatedUploadVersionInput, opts?: { readonly source?: "modern" | "legacy" }): { readonly liveSettings: Record<string, WorkerJsonValue>; readonly outgoingSettings: Record<string, WorkerJsonValue>; readonly runtimeChangedKeys: readonly string[]; readonly clearedRuntimeKeys: readonly string[]; readonly unmodeledDroppedKeys: readonly string[] } {
  const overrides: Record<string, unknown> = { ...validated.settings, ...(validated.compatibilityDate !== undefined ? { compatibility_date: validated.compatibilityDate } : {}), ...(validated.compatibilityFlags !== undefined ? { compatibility_flags: validated.compatibilityFlags } : {}), ...(validated.usageModel !== undefined ? { usage_model: validated.usageModel } : {}) };
  const projected = projectFullReplaceSettings({ liveRaw: liveSettingsRaw ?? null, overrides, spec: opts?.source === "legacy" ? WORKER_UPLOAD_LEGACY_FALLBACK_FULL_REPLACE_SPEC : WORKER_UPLOAD_FULL_REPLACE_SPEC, mergeableKeys: MERGEABLE_OBJECT_SETTING_KEYS, emptySetEqualsOmittedKeys: new Set(["compatibility_flags"]), extraIgnoredFields: WORKER_VERSION_EXTRA_IGNORED_READ_FIELDS });
  return { liveSettings: projected.liveSettings as Record<string, WorkerJsonValue>, outgoingSettings: projected.outgoing as Record<string, WorkerJsonValue>, runtimeChangedKeys: projected.changedKeys, clearedRuntimeKeys: projected.clearedKeys, unmodeledDroppedKeys: (opts?.source ?? "modern") === "modern" && hasDroppedPkgDeps(liveSettingsRaw) ? [...projected.unmodeledDroppedKeys, "package_dependencies"].toSorted() : projected.unmodeledDroppedKeys };
}
async function fetchLiveWorkerVersionsPageInfo(host: BoundWorkerActionHost, opts?: { readonly deployable?: boolean; readonly page?: number; readonly perPage?: number; readonly tokenOverride?: CloudflareTokenProvider; readonly requireItemsArray?: boolean }) {
  const query = { ...(opts?.deployable !== undefined ? { deployable: opts.deployable } : {}), ...(opts?.page !== undefined ? { page: opts.page } : {}), ...(opts?.perPage !== undefined ? { per_page: opts.perPage } : {}) };
  const { value: resp } = await readLegacyBoundToPinnedWorker(host, () => orNullOnNotFound(() => workerClient(host, { token: opts?.tokenOverride }).get("/accounts/{account_id}/workers/scripts/{script_name}/versions", { query })), opts?.tokenOverride), result = resp?.result as { readonly items?: unknown } | null | undefined;
  const items = result && typeof result === "object" && !Array.isArray(result) ? (Array.isArray(result.items) ? (result.items as readonly WorkerVersionListItem[]) : !opts?.requireItemsArray && result.items === undefined ? [] : null) : null;
  if (items === null) return null;
  const info = (resp as { readonly result_info?: { readonly total_pages?: number; readonly total_count?: number; readonly per_page?: number } } | undefined)?.result_info;
  return { items, totalPages: typeof info?.total_pages === "number" ? info.total_pages : undefined, totalCount: typeof info?.total_count === "number" ? info.total_count : undefined, perPage: typeof info?.per_page === "number" && info.per_page > 0 ? info.per_page : undefined };
}
export async function fetchLiveWorkerVersionsPage(host: BoundWorkerActionHost, opts?: { readonly deployable?: boolean; readonly page?: number; readonly perPage?: number; readonly tokenOverride?: CloudflareTokenProvider; readonly requireItemsArray?: boolean }): Promise<readonly WorkerVersionListItem[] | null> { return fetchPaginatedPageWithBackoff((page, perPage) => fetchLiveWorkerVersionsPageInfo(host, { ...opts, page, perPage }), { page: opts?.page, perPage: opts?.perPage, getId: (item) => normalizeUsableVersionId(item.id) }); }
async function fetchModernWorkerVersionsPageInfo(host: BoundWorkerActionHost, opts?: { readonly page?: number; readonly perPage?: number; readonly tokenOverride?: CloudflareTokenProvider }) {
  if (!host.workerId) return null;
  const query = { ...(opts?.page !== undefined ? { page: opts.page } : {}), ...(opts?.perPage !== undefined ? { per_page: opts.perPage } : {}) }, resp = await orNullOnNotFound(() => workerClient(host, { token: opts?.tokenOverride }).get("/accounts/{account_id}/workers/workers/{worker_id}/versions", { query }));
  if (!Array.isArray(resp?.result)) return null;
  const info = resp.result_info as { readonly total_pages?: number; readonly total_count?: number; readonly per_page?: number } | undefined;
  return { items: resp.result as readonly WorkersVersion[], totalPages: typeof info?.total_pages === "number" ? info.total_pages : undefined, totalCount: typeof info?.total_count === "number" ? info.total_count : undefined, perPage: typeof info?.per_page === "number" && info.per_page > 0 ? info.per_page : undefined };
}
export async function fetchModernWorkerVersionsPage(host: BoundWorkerActionHost, opts?: { readonly page?: number; readonly perPage?: number; readonly tokenOverride?: CloudflareTokenProvider }): Promise<readonly WorkersVersion[] | null> { return fetchPaginatedPageWithBackoff((page, perPage) => fetchModernWorkerVersionsPageInfo(host, { ...opts, page, perPage }), { page: opts?.page, perPage: opts?.perPage, getId: (item) => normalizeUsableVersionId(item.id) }); }
export async function fetchLatestWorkerVersionState(host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider): Promise<{ readonly status: "version"; readonly versionId: string; readonly proof: "modern" | "legacy" | "both" } | { readonly status: "empty" } | { readonly status: "unknown" }> {
  const [modernLatestResp, legacyItems] = await Promise.all([host.workerId ? orNullOnNotFound(() => workerClient(host, { token: tokenOverride }).get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", { path: { version_id: "latest" } })) : Promise.resolve(null), fetchLiveWorkerVersionsPage(host, { page: 1, perPage: 1, tokenOverride, requireItemsArray: true })]);
  const legacyFirstId = legacyItems && legacyItems.length > 0 ? normalizeUsableVersionId(legacyItems[0]?.id) : undefined;
  if (modernLatestResp !== null) { const rec = modernLatestResp.result as unknown as Record<string, unknown> | null | undefined, modernId = rec && typeof rec === "object" && !Array.isArray(rec) ? normalizeUsableVersionId(rec["id"]) : undefined; return modernId && (!legacyItems || (legacyItems.length > 0 && legacyFirstId === modernId)) ? { status: "version", versionId: modernId, proof: legacyItems ? "both" : "modern" } : { status: "unknown" }; }
  const modernItems = host.workerId ? await fetchModernWorkerVersionsPage(host, { page: 1, perPage: 1, tokenOverride }) : null;
  if (modernItems !== null) return modernItems.length === 0 && (!legacyItems || legacyItems.length === 0) ? { status: "empty" } : { status: "unknown" };
  return legacyItems && legacyItems.length > 0 ? (legacyFirstId ? { status: "version", versionId: legacyFirstId, proof: "legacy" } : { status: "unknown" }) : !host.workerId && legacyItems !== null ? { status: "empty" } : { status: "unknown" };
}
export async function fetchModernWorkerVersion(host: BoundWorkerActionHost, versionId: string, tokenOverride?: CloudflareTokenProvider): Promise<Record<string, unknown> | null> {
  if (!host.workerId) return null;
  const rec = (await orNullOnNotFound(() => workerClient(host, { token: tokenOverride }).get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", { path: { version_id: versionId } })))?.result as unknown as Record<string, unknown> | null | undefined;
  return rec && typeof rec === "object" && !Array.isArray(rec) && typeof rec["id"] === "string" && rec["id"].trim().toLowerCase() === versionId.trim().toLowerCase() ? rec : null;
}
export async function fetchLegacyWorkerVersion(host: BoundWorkerActionHost, versionId: string, tokenOverride?: CloudflareTokenProvider): Promise<Record<string, unknown> | null> {
  const { value: resp } = await readLegacyBoundToPinnedWorker(host, () => orNullOnNotFound(() => workerClient(host, { token: tokenOverride }).get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", { path: { version_id: versionId } })), tokenOverride), rec = resp?.result as unknown as Record<string, unknown> | null | undefined;
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) return null;
  assertMatchingVersionId(rec["id"], versionId.trim().toLowerCase(), "legacy version"); return rec;
}
export async function isModernWorkerVersionsListEmpty(host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider): Promise<boolean> { const items = await fetchModernWorkerVersionsPage(host, { page: 1, perPage: 1, tokenOverride }); return items !== null && items.length === 0; }
async function collectVersionsWindow(
  fetchPage: (page: number, perPage: number) => Promise<{ readonly items: readonly WorkersVersionItemShort[]; readonly totalPages: number | undefined; readonly totalCount: number | undefined; readonly perPage: number | undefined } | null>,
  opts?: { readonly requireValidId?: boolean; readonly unpaginatedDefault?: boolean; readonly verifyBeforeCollect?: () => Promise<boolean> },
): Promise<readonly WorkersVersionItemShort[] | null> {
  const items: WorkersVersionItemShort[] = [], seen = new Set<string>();
  let perPage = MAX_DEPLOYABLE_VERSIONS, lastCap = perPage, page = 1, verified = !opts?.verifyBeforeCollect, expectedCount: number | undefined, expectedPages: number | undefined;
  for (let requests = 0; requests < MAX_DEPLOYABLE_VERSIONS + 16; requests += 1) {
    let p: Awaited<ReturnType<typeof fetchPage>>;
    try { p = await fetchPage(page, perPage); } catch (err) {
      if (err instanceof CloudflareResponseBodyReadError && err.failureKind === "body_too_large" && perPage > 1) {
        perPage = Math.max(1, Math.floor(Math.min(perPage, lastCap) / 2)); lastCap = perPage;
        page = 1; items.length = 0; seen.clear(); expectedCount = undefined; expectedPages = undefined;
        continue;
      }
      throw err;
    }
    if (p === null) return null;
    if (p.perPage !== undefined && p.perPage > 0 && p.perPage < lastCap) lastCap = p.perPage;
    else if (p.perPage === undefined && p.items.length > 0 && p.items.length < lastCap) lastCap = p.items.length;
    if (p.totalCount !== undefined) expectedCount = p.totalCount;
    if (p.totalPages !== undefined) expectedPages = p.totalPages;
    const reqCount = expectedCount ?? 0;
    const isShort = () => (expectedPages !== undefined && expectedPages > 1 && page <= expectedPages) || (reqCount > 0 && items.length < Math.min(MAX_DEPLOYABLE_VERSIONS, reqCount));
    if (p.items.length === 0) return isShort() ? null : items;
    if (!verified) { if (!(await opts!.verifyBeforeCollect!())) return null; verified = true; }
    let added = 0;
    for (const item of p.items) { const id = normalizeUsableVersionId(item.id); if (opts?.requireValidId && !id) return null; if (id) { if (seen.has(id)) continue; seen.add(id); } items.push(item); added += 1; if (items.length >= MAX_DEPLOYABLE_VERSIONS) return items; }
    if (added === 0) return null;
    if ((expectedPages !== undefined && page >= expectedPages) || (expectedCount !== undefined && items.length >= expectedCount)) return reqCount > 0 && items.length < Math.min(MAX_DEPLOYABLE_VERSIONS, reqCount) ? null : items;
    const effPerPage = p.perPage !== undefined && p.perPage > 0 ? p.perPage : perPage;
    if (opts?.unpaginatedDefault && perPage === MAX_DEPLOYABLE_VERSIONS && expectedPages === undefined && reqCount === 0 && p.items.length < effPerPage) return items;
    page += 1;
  }
  return null;
}
export async function fetchFirstRolloutModernVersions(host: BoundWorkerActionHost, opts?: { readonly baseline?: WorkerLiveBaseline; readonly tokenOverride?: CloudflareTokenProvider }): Promise<readonly WorkersVersionItemShort[] | null> {
  if (!host.workerId || (opts?.baseline && (opts.baseline.activeDeploymentStatus !== "verified" || opts.baseline.activeDeploymentId !== null))) return null;
  return collectVersionsWindow((page, perPage) => fetchModernWorkerVersionsPageInfo(host, { page, perPage, tokenOverride: opts?.tokenOverride }), { requireValidId: true, ...(opts?.baseline ? {} : { verifyBeforeCollect: async () => { const b = await captureLiveBaseline(host, { includeActiveDeployment: true }, opts?.tokenOverride); return b.activeDeploymentStatus === "verified" && b.activeDeploymentId === null; } }) });
}
const fetchLiveVersionsWindow = (host: BoundWorkerActionHost, opts?: { readonly deployable?: boolean; readonly tokenOverride?: CloudflareTokenProvider }) => collectVersionsWindow((page, perPage) => fetchLiveWorkerVersionsPageInfo(host, { ...(opts?.deployable ? { deployable: true } : {}), page, perPage, tokenOverride: opts?.tokenOverride, requireItemsArray: true }), { requireValidId: true, ...(opts?.deployable ? { unpaginatedDefault: true } : {}) });
export const fetchDeployableLiveVersions = (host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider) => fetchLiveVersionsWindow(host, { deployable: true, tokenOverride });
export function resolveDisplacedRollbackVersion(deployable: readonly WorkersVersionItemShort[] | null, unfiltered: readonly WorkersVersionItemShort[] | null = deployable): string | undefined {
  if (deployable === null || unfiltered === null) return "unknown";
  if (deployable.length === 0) return undefined;
  const deployableIds = new Set<string>();
  for (const item of deployable) { const id = normalizeUsableVersionId(item.id); if (!id) return "unknown"; deployableIds.add(id); }
  const unfilteredWindow = unfiltered.slice(0, MAX_DEPLOYABLE_VERSIONS);
  if (unfilteredWindow.some((item) => !normalizeUsableVersionId(item.id)) || unfilteredWindow.length < deployableIds.size) return "unknown";
  if (unfilteredWindow.length < MAX_DEPLOYABLE_VERSIONS) return undefined;
  const hundredthId = normalizeUsableVersionId(unfilteredWindow[MAX_DEPLOYABLE_VERSIONS - 1]?.id)!;
  return deployableIds.has(hundredthId) ? hundredthId : undefined;
}
export function resolveDisplacedRetentionVersion(unfiltered: readonly WorkersVersionItemShort[] | null): string | undefined {
  if (unfiltered === null) return "unknown";
  const unfilteredWindow = unfiltered.slice(0, MAX_DEPLOYABLE_VERSIONS);
  if (unfilteredWindow.some((item) => !normalizeUsableVersionId(item.id))) return "unknown";
  return unfilteredWindow.length < MAX_DEPLOYABLE_VERSIONS ? undefined : normalizeUsableVersionId(unfilteredWindow[MAX_DEPLOYABLE_VERSIONS - 1]?.id) ?? "unknown";
}
export async function fetchUploadVersionWindowImpact(host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider): Promise<{ readonly displacedRollbackVersion: string | undefined; readonly displacedRetentionVersion: string | undefined }> {
  const [deployable, unfiltered] = await Promise.all([fetchLiveVersionsWindow(host, { deployable: true, tokenOverride }), fetchLiveVersionsWindow(host, { tokenOverride })]);
  return { displacedRollbackVersion: resolveDisplacedRollbackVersion(deployable, unfiltered), displacedRetentionVersion: resolveDisplacedRetentionVersion(unfiltered) };
}
async function fetchLiveDeploymentsPage(host: BoundWorkerActionHost, page: number, tokenOverride?: CloudflareTokenProvider) {
  const { worker, value: resp } = await readLegacyBoundToPinnedWorker(host, () => orNullOnNotFound(() => workerClient(host, { token: tokenOverride }).get("/accounts/{account_id}/workers/scripts/{script_name}/deployments", { query: { page, per_page: MAX_DEPLOYABLE_VERSIONS } })), tokenOverride);
  if (resp === null) return { worker, deployments: null, totalPages: undefined, totalCount: undefined, perPage: MAX_DEPLOYABLE_VERSIONS };
  if (!Array.isArray(resp.result?.deployments)) throw new ActionApplyError(`Cannot verify deployments for Worker "${host.scriptName}": Cloudflare deployments response omitted a deployments array.`);
  const info = resp.result_info as { readonly total_pages?: number; readonly total_count?: number; readonly per_page?: number } | undefined;
  return { worker, deployments: resp.result.deployments, totalPages: typeof info?.total_pages === "number" ? info.total_pages : undefined, totalCount: typeof info?.total_count === "number" ? info.total_count : undefined, perPage: typeof info?.per_page === "number" && info.per_page > 0 ? info.per_page : MAX_DEPLOYABLE_VERSIONS };
}
export const fetchLiveDeployments = async (host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider) => (await fetchLiveDeploymentsPage(host, 1, tokenOverride)).deployments;
function extractActiveDeploymentId(host: BoundWorkerActionHost, deployments: Awaited<ReturnType<typeof fetchLiveDeployments>>): string | null {
  if (deployments === null || deployments.length === 0) return null;
  const id = typeof deployments[0]?.id === "string" ? deployments[0].id.trim() : "";
  if (!id) throw new ActionApplyError(`Cannot verify active deployment for Worker "${host.scriptName}": deployments list is non-empty but missing a valid active deployment ID.`);
  return id;
}
export const fetchActiveDeploymentId = async (host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider): Promise<string | null> => extractActiveDeploymentId(host, await fetchLiveDeployments(host, tokenOverride));
export async function verifyReconcileLiveState(host: BoundWorkerActionHost, actionLabel: string, token: CloudflareTokenProvider): Promise<"proven" | "indeterminate"> {
  const errPrefix = `Cannot verify live Cloudflare state for Worker "${host.scriptName}" before reconciling unknown outcome`;
  try {
    if (actionLabel === "deployVersion" || actionLabel === "rollbackDeployment") {
      const deployments = await fetchLiveDeployments(host, token);
      if (deployments && deployments.length > 0 && (!deployments[0]?.id?.trim() || !Array.isArray(deployments[0]?.versions))) throw new ActionApplyError(`${errPrefix}: invalid deployment allocation.`);
      return "indeterminate";
    }
    if (actionLabel === "setSubdomain") { const sub = await fetchWorkerSubdomainSnapshot(host, token); if (sub.enabled === null || sub.previewsEnabledIndeterminate) throw new Error(`${errPrefix}: indeterminate subdomain state.`); return "indeterminate"; }
    if (actionLabel === "deleteScript") {
      if (host.workerId) {
        const resp = await orNullOnNotFound(() => workerClient(host, { token }).get("/accounts/{account_id}/workers/workers/{worker_id}")), worker = (resp?.result as PinnedWorkerIdentity | undefined) ?? null;
        if (!resp) return "proven";
        if (!worker || worker.id !== host.workerId || worker.name !== host.scriptName) throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" (${host.workerId}) no longer matches its pinned identity.`);
        return "indeterminate";
      }
      return (await orNullOnNotFound(() => workerClient(host, { token }).get("/accounts/{account_id}/workers/scripts/{script_name}/versions", { query: { page: 1, per_page: 1 } }))) === null ? "proven" : "indeterminate";
    }
    if (actionLabel === "uploadVersion") { const ver = await fetchLatestWorkerVersionState(host, token); if (ver.status === "unknown") throw new Error(`${errPrefix}.`); return "indeterminate"; }
    const [ver] = await Promise.all([fetchLatestWorkerVersionState(host, token), fetchActiveDeploymentId(host, token)]); if (ver.status === "unknown") throw new Error(`${errPrefix}.`); return "indeterminate";
  } catch (err) { if (err instanceof ActionApplyError || err instanceof CloudflareAuthUnavailableError) throw err; throw classifyCloudflarePreDispatchError(err); }
}
export async function verifyWorkerAccessForFenceClear(host: BoundWorkerActionHost, token: CloudflareTokenProvider): Promise<void> {
  try {
    if (host.workerId) await verifyPinnedWorkerIdentity(host, token);
    else if (!(await orNullOnNotFound(() => workerClient(host, { token }).get("/accounts/{account_id}/workers/scripts/{script_name}/versions", { query: { page: 1, per_page: 1 } })))) throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" no longer exists.`);
  } catch (err) { if (err instanceof ActionApplyError || err instanceof CloudflareAuthUnavailableError) throw err; throw classifyCloudflarePreDispatchError(err); }
}
export async function fetchLiveWorkerSettings(host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider): Promise<{ readonly worker: PinnedWorkerIdentity | null; readonly value: WorkersVersionItemFull | null }> {
  const { worker, value: resp } = await readLegacyBoundToPinnedWorker(host, () => orNullOnNotFound(() => workerClient(host, { token: tokenOverride }).get("/accounts/{account_id}/workers/scripts/{script_name}/settings")), tokenOverride);
  return { worker, value: (resp?.result as unknown as WorkersVersionItemFull | undefined) ?? null };
}
export async function fetchLiveWorkerSecretNames(host: BoundWorkerActionHost, tokenOverride?: CloudflareTokenProvider): Promise<readonly string[] | null> {
  const { value: resp } = await readLegacyBoundToPinnedWorker(host, () => orNullOnNotFound(() => workerClient(host, { token: tokenOverride }).get("/accounts/{account_id}/workers/scripts/{script_name}/secrets")), tokenOverride);
  if (!Array.isArray(resp?.result)) return null;
  const names = new Set<string>();
  for (const item of resp.result) { const name = typeof item === "object" && item !== null ? (item as { name?: unknown }).name : undefined; if (typeof name !== "string" || name.length === 0) return null; names.add(name); }
  return Array.from(names).toSorted();
}
export const extractLegacyVersionResources = (legacyRaw: Record<string, unknown> | null | undefined, versionId: string | null | undefined): Record<string, unknown> | null => { const id = typeof versionId === "string" ? versionId.trim().toLowerCase() : "", res = legacyRaw && typeof legacyRaw["resources"] === "object" && legacyRaw["resources"] !== null && !Array.isArray(legacyRaw["resources"]) ? (legacyRaw["resources"] as Record<string, unknown>) : null; return id.length > 0 && legacyRaw && typeof legacyRaw["id"] === "string" && legacyRaw["id"].trim().toLowerCase() === id && res && Array.isArray(res["bindings"]) ? res : null; };
export const selectVersionBindingsRaw = (modernRaw: Record<string, unknown> | null | undefined, legacyRaw: Record<string, unknown> | null | undefined, versionId: string | null | undefined): Record<string, unknown> | null => modernRaw && modernRaw["bindings"] !== undefined ? modernRaw : extractLegacyVersionResources(legacyRaw, versionId);
export function extractVerifiedBindings(raw: Record<string, unknown> | null | undefined): ReadonlyArray<{ readonly name: string; readonly type: string }> | null {
  const list = raw?.["bindings"]; if (!Array.isArray(list)) return null;
  const out: Array<{ name: string; type: string }> = [];
  for (const b of list) { if (typeof b !== "object" || b === null || Array.isArray(b)) return null; const rec = b as { name?: unknown; type?: unknown }; if (typeof rec.name !== "string" || rec.name.trim().length === 0 || typeof rec.type !== "string" || rec.type.trim().length === 0) return null; out.push({ name: rec.name, type: rec.type }); }
  return out;
}
export function collectLiveSecretNames(secretNames: readonly string[] | null, settingsRaw: Record<string, unknown> | null, modernVersionRaw: Record<string, unknown> | null): readonly string[] | null {
  const modernBindings = extractVerifiedBindings(modernVersionRaw), settingsBindings = settingsRaw?.["bindings"] === undefined ? [] : extractVerifiedBindings(settingsRaw);
  if (secretNames === null || modernBindings === null || settingsBindings === null) return null;
  const names = new Set<string>(secretNames);
  for (const b of [...settingsBindings, ...modernBindings]) if (b.type === "secret_text" || b.type === "secret_key" || b.type === "secrets_store_secret") names.add(b.name);
  return Array.from(names).toSorted();
}
const REDACTED_SETTING_KEY_RE = /secret|token|jwt|password|key_base64|key_jwk/i;
const canonicalizeRedactedSetting = (v: unknown, key?: string): unknown => key === "bindings" && Array.isArray(v) ? v.map((b) => isPlainObj(b) ? (b["type"] === "secret_text" || b["type"] === "secret_key" || b["type"] === "secrets_store_secret" ? { name: typeof b["name"] === "string" ? b["name"] : null, type: b["type"] } : canonicalizeRedactedSetting(b)) : null).toSorted((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : Array.isArray(v) ? v.map((i) => canonicalizeRedactedSetting(i)) : isPlainObj(v) ? Object.fromEntries(Object.keys(v).toSorted().filter((k) => !REDACTED_SETTING_KEY_RE.test(k) && v[k] !== undefined).map((k) => [k, canonicalizeRedactedSetting(v[k], k)])) : v;
export async function fingerprintRedactedSettings(raw: Record<string, unknown>): Promise<string> { return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonicalizeRedactedSetting(raw))))), (b) => b.toString(16).padStart(2, "0")).join(""); }
export async function captureLiveBaseline(host: BoundWorkerActionHost, opts: { readonly includeLatestVersion?: boolean; readonly includeActiveDeployment?: boolean; readonly includeSubdomain?: boolean; readonly includeSecrets?: boolean; readonly includeSettings?: boolean; readonly onVersionReads?: (reads: BaselineVersionReads) => void }, tokenOverride?: CloudflareTokenProvider): Promise<WorkerLiveBaseline> {
  const needsLatest = Boolean(opts.includeLatestVersion || opts.includeSecrets || opts.includeSettings), needsIdentityOnly = Boolean(host.workerId) && !needsLatest && !opts.includeActiveDeployment && !opts.includeSubdomain;
  const [initialLatest, liveDeploymentsPage, sub, rawSecrets, initialSettingsRead] = await Promise.all([
    needsLatest ? fetchLatestWorkerVersionState(host, tokenOverride).catch((err: unknown): never => { opts.onVersionReads?.({ latest: { status: "unknown" }, modernDetail: false, legacyDetail: false }); throw err; }) : Promise.resolve(undefined), opts.includeActiveDeployment ? fetchLiveDeploymentsPage(host, 1, tokenOverride) : Promise.resolve(undefined),
    opts.includeSubdomain ? fetchWorkerSubdomainSnapshot(host, tokenOverride) : Promise.resolve(undefined), opts.includeSecrets ? fetchLiveWorkerSecretNames(host, tokenOverride) : Promise.resolve(undefined),
    opts.includeSettings ? fetchLiveWorkerSettings(host, tokenOverride) : Promise.resolve(undefined), needsIdentityOnly ? verifyPinnedWorkerIdentity(host, tokenOverride) : Promise.resolve(undefined),
  ]);
  const liveDeployments = liveDeploymentsPage?.deployments, pinnedWorker = liveDeploymentsPage?.worker ?? initialSettingsRead?.worker ?? (opts.includeActiveDeployment && liveDeployments === null && host.workerId ? await verifyPinnedWorkerIdentity(host, tokenOverride) : null);
  const latest = initialLatest ?? (opts.includeActiveDeployment && liveDeployments === null && pinnedWorker?.deployed_on === undefined ? await fetchLatestWorkerVersionState(host, tokenOverride) : undefined); if (latest) opts.onVersionReads?.({ latest, modernDetail: true, legacyDetail: false });
  const [settingsRead, modernVer] = opts.includeSecrets && latest?.status === "version" ? await Promise.all([initialSettingsRead !== undefined ? Promise.resolve(initialSettingsRead) : fetchLiveWorkerSettings(host, tokenOverride), fetchModernWorkerVersion(host, latest.versionId, tokenOverride)]) : [initialSettingsRead ?? null, null];
  if (latest) opts.onVersionReads?.({ latest, modernDetail: modernVer !== null, legacyDetail: modernVer?.["bindings"] === undefined }); const legacyVer = opts.includeSecrets && latest?.status === "version" && modernVer?.["bindings"] === undefined ? await fetchLegacyWorkerVersion(host, latest.versionId, tokenOverride) : null;
  const versionBindingsRaw = opts.includeSecrets && latest?.status === "version" ? selectVersionBindingsRaw(modernVer, legacyVer, latest.versionId) : null; if (latest) opts.onVersionReads?.({ latest, modernDetail: modernVer !== null, legacyDetail: legacyVer !== null });
  const secretNames = opts.includeSecrets ? collectLiveSecretNames(rawSecrets ?? null, (settingsRead?.value ?? null) as Record<string, unknown> | null, versionBindingsRaw) : undefined;
  const activeDeploymentId = opts.includeActiveDeployment ? extractActiveDeploymentId(host, liveDeployments ?? null) : undefined;
  const emptyDeploymentsConflict = Array.isArray(liveDeployments) && liveDeployments.length === 0 && (pinnedWorker?.deployed_on != null || (liveDeploymentsPage?.totalCount ?? 0) > 0 || (liveDeploymentsPage?.totalPages ?? 0) > 1);
  const activeDeploymentStatus = opts.includeActiveDeployment ? (!emptyDeploymentsConflict && (liveDeployments != null || pinnedWorker?.deployed_on === null || (latest?.status === "empty" && pinnedWorker?.deployed_on === undefined)) ? "verified" as const : "unknown" as const) : undefined;
  const activeDeploymentVersionIds = opts.includeActiveDeployment && liveDeployments?.length ? depVersionIds(liveDeployments[0]) : undefined;
  const workerSettings = opts.includeSettings && settingsRead?.worker ? Object.fromEntries((["logpush", "observability", "tags", "tail_consumers"] as const).filter((k) => settingsRead.worker![k] !== undefined).map((k) => [k, settingsRead.worker![k]])) : null;
  const neverDeployedSettingsOk = !emptyDeploymentsConflict && !(liveDeployments && liveDeployments.length > 0) && ((latest?.status === "empty" && (settingsRead?.worker?.deployed_on ?? null) === null) || (latest?.status === "version" && settingsRead?.worker?.deployed_on === null));
  const settingsRaw = settingsRead?.value ? { ...workerSettings, ...(settingsRead.value as Record<string, unknown>) } : neverDeployedSettingsOk && workerSettings && Object.keys(workerSettings).length > 0 ? workerSettings : null;
  const settingsStatus = opts.includeSettings ? (settingsRead?.value != null || neverDeployedSettingsOk ? "verified" as const : "unknown" as const) : undefined;
  const settingsFingerprint = opts.includeSettings ? (settingsRaw ? await fingerprintRedactedSettings(settingsRaw) : null) : undefined;
  return {
    ...(opts.includeLatestVersion && latest !== undefined ? { latestVersionId: latest.status === "version" ? latest.versionId : null, latestVersionStatus: latest.status } : {}),
    ...(activeDeploymentId !== undefined ? { activeDeploymentId, activeDeploymentStatus, ...(activeDeploymentVersionIds?.length ? { activeDeploymentVersionIds } : {}) } : {}),
    ...(sub !== undefined ? { subdomainEnabled: sub.enabled, previewsEnabled: resolveEffectivePreviewsEnabled(sub) } : {}),
    ...(secretNames !== undefined && secretNames !== null ? { secretNames } : {}),
    ...(settingsStatus !== undefined ? { settingsFingerprint, settingsStatus } : {}),
  };
}
/** Fails closed with `ActionApplyError` if live Worker state drifted after approval (Cloudflare has no atomic CAS; intra-gatekeeper mutations serialize via `withWorkerMutationLock`). */
export async function verifyLiveBaselineUnchanged(host: BoundWorkerActionHost, expected: WorkerLiveBaseline | undefined, actionLabel: string, tokenOverride?: CloudflareTokenProvider): Promise<WorkerLiveBaseline | undefined> {
  if (!expected) { if (host.workerId) try { await verifyPinnedWorkerIdentity(host, tokenOverride); } catch (err) { throw classifyCloudflarePreDispatchError(err); } return undefined; }
  const checkLatest = expected.latestVersionId !== undefined || expected.latestVersionStatus !== undefined, checkActiveDeployment = expected.activeDeploymentId !== undefined || expected.activeDeploymentStatus !== undefined, checkSettings = expected.settingsFingerprint !== undefined || expected.settingsStatus !== undefined;
  let current: WorkerLiveBaseline;
  try { current = await captureLiveBaseline(host, { includeLatestVersion: checkLatest, includeActiveDeployment: checkActiveDeployment, includeSubdomain: actionLabel === "setSubdomain" || expected.subdomainEnabled !== undefined || expected.previewsEnabled !== undefined, includeSecrets: expected.secretNames !== undefined, includeSettings: checkSettings }, tokenOverride); } catch (err) { throw classifyCloudflarePreDispatchError(err); }
  if (checkLatest) { const expStatus = expected.latestVersionStatus ?? (expected.latestVersionId != null ? "version" : "empty"), curStatus = current.latestVersionStatus ?? "unknown"; if (expStatus === "unknown" || curStatus === "unknown") throw new ActionApplyError(`Worker "${host.scriptName}" latest version could not be verified. Re-stage ${actionLabel} once the Worker's version state is verifiable.`); if (curStatus !== expStatus || (expStatus === "version" && current.latestVersionId !== expected.latestVersionId)) throw new ActionApplyError(`Worker "${host.scriptName}" latest version changed after approval. Re-stage ${actionLabel} against the current Worker state.`); }
  if (checkActiveDeployment) { if (expected.activeDeploymentStatus === "unknown" || current.activeDeploymentStatus === "unknown") throw new ActionApplyError(`Worker "${host.scriptName}" active deployment could not be verified. Re-stage ${actionLabel} once the Worker's deployment state is verifiable.`); if ((expected.activeDeploymentId !== undefined && current.activeDeploymentId !== expected.activeDeploymentId) || (expected.activeDeploymentVersionIds !== undefined && JSON.stringify(current.activeDeploymentVersionIds ?? []) !== JSON.stringify(expected.activeDeploymentVersionIds))) throw new ActionApplyError(`Worker "${host.scriptName}" active deployment changed after approval. Re-stage ${actionLabel} against the current Worker state.`); }
  if (actionLabel === "setSubdomain" && (expected.subdomainEnabled == null || current.subdomainEnabled == null || expected.previewsEnabled == null || current.previewsEnabled == null)) throw new ActionApplyError(`Worker "${host.scriptName}" subdomain state could not be verified. Re-stage ${actionLabel} once the Worker's subdomain state is verifiable.`);
  if ((expected.subdomainEnabled !== undefined && current.subdomainEnabled !== expected.subdomainEnabled) || (expected.previewsEnabled !== undefined && current.previewsEnabled !== expected.previewsEnabled)) throw new ActionApplyError(`Worker "${host.scriptName}" subdomain settings changed after approval. Re-stage ${actionLabel} against the current Worker state.`);
  if (checkSettings) { if (expected.settingsStatus === "unknown" || current.settingsStatus === "unknown") throw new ActionApplyError(`Worker "${host.scriptName}" settings could not be verified. Re-stage ${actionLabel} once the Worker's settings are verifiable.`); if (expected.settingsFingerprint !== undefined && current.settingsFingerprint !== expected.settingsFingerprint) throw new ActionApplyError(`Worker "${host.scriptName}" settings changed after approval. Re-stage ${actionLabel} against the current Worker state.`); }
  if (expected.secretNames !== undefined && JSON.stringify(current.secretNames) !== JSON.stringify(expected.secretNames)) throw new ActionApplyError(`Worker "${host.scriptName}" secrets changed after approval. Re-stage ${actionLabel} against the current Worker state.`);
  return current;
}

export async function runWith401AuthRetry<T>(fetchToken: (tokenOpts?: AccessTokenOptions) => Promise<string>, fn: (attemptToken: string) => Promise<T>): Promise<T> {
  const grab = async (msg: string, tokenOpts?: AccessTokenOptions): Promise<string> => {
    try { return await fetchToken(tokenOpts); } catch (err) {
      if (err instanceof ActionApplyError || err instanceof CloudflareAuthUnavailableError) throw err;
      throw new CloudflareAuthUnavailableError(msg, { cause: err });
    }
  };
  const token = await grab("Cloudflare access token is unavailable before write.");
  try { return await fn(token); } catch (err) {
    const rawErr = err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError ? err.cause : err;
    if (!isEligibleFor401ErrorRefresh(rawErr)) throw err;
    return await fn(await grab("Cloudflare access token refresh failed.", { forceRefresh: true, staleToken: token }));
  }
}

export async function runGuardedWriteWithAuthRetry<T>(host: BoundWorkerActionHost, fn: (attemptToken: string, markDispatched: () => Promise<void>) => Promise<T>, opts: { readonly approvedFence: ActionFence | undefined; readonly requireAdmin?: boolean; readonly actionId?: number; readonly actionLabel?: string }): Promise<T> {
  const rawFence = opts.approvedFence?.generation;
  if (!rawFence) throw new ActionApplyError("Cloudflare action is missing its approved authority fence; reject it and propose it again.");
  const expectedAuthority = host.resolveApprovedAuthority ? host.resolveApprovedAuthority(rawFence) : rawFence;
  const fetchGrant = async (tokenOpts?: AccessTokenOptions): Promise<{ readonly token: string; readonly authority: string }> => {
    if (opts.requireAdmin && host.getAdminGrant) return await host.getAdminGrant(tokenOpts);
    if (!opts.requireAdmin && host.getEditorGrant) return await host.getEditorGrant(tokenOpts);
    let token: string;
    if (opts.requireAdmin && host.getAdminToken) token = await host.getAdminToken(tokenOpts);
    else if (!opts.requireAdmin && host.getEditorToken) token = await host.getEditorToken(tokenOpts);
    else {
      if (host.getGrantedScopes) { const scopes = await host.getGrantedScopes(); if (opts.requireAdmin ? !WORKER_CREATION_SCOPES.every((s) => scopes.includes(s)) : !hasWorkerEditorScopes(scopes)) throw new ActionApplyError(opts.requireAdmin ? `Operation on Worker "${host.scriptName}" requires Workers Admin permission (${WORKER_CREATION_SCOPES.join(", ")}). Grant Workers Admin on your Cloudflare connection and retry.` : `Operation on Worker "${host.scriptName}" requires Workers Editor permission (${WORKER_SCRIPT_SCOPES.join(", ")}). Grant Worker script access and retry.`); }
      token = await host.getToken(tokenOpts);
    }
    return { token, authority: await host.getAuthority().catch((err) => { throw new CloudflareAuthUnavailableError("Cloudflare account authority is unavailable before dispatch.", { cause: err }); }) };
  };
  const grabGrant = async (msg: string, tokenOpts?: AccessTokenOptions) => { try { const grant = await fetchGrant(tokenOpts); if (grant.authority !== expectedAuthority) throw new ActionApplyError(`Cloudflare action was approved under a different connection authority (expected ${expectedAuthority}, got ${grant.authority}). Reject it and propose it again.`); return grant; } catch (err) { if (err instanceof ActionApplyError || err instanceof CloudflareAuthUnavailableError) throw err; throw new CloudflareAuthUnavailableError(msg, { cause: err }); } };
  class GrantChangedBeforeDispatchError extends Error {}
  const checkGrant = async (expectedToken: string) => { const live = await grabGrant("Cloudflare access token is unavailable before dispatch."); if (live.token !== expectedToken) throw new GrantChangedBeforeDispatchError(); };
  const runAttempt = (grant: { readonly token: string; readonly authority: string }, markDispatched: () => Promise<void>): Promise<T> => fn(grant.token, async () => { await checkGrant(grant.token); await markDispatched(); await checkGrant(grant.token); });
  const attempt = async (markDispatched: () => Promise<void>): Promise<T> => {
    const grant = await grabGrant("Cloudflare access token is unavailable before write.");
    try { return await runAttempt(grant, markDispatched); } catch (err) {
      if (!isEligibleFor401ErrorRefresh(err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError ? err.cause : err)) throw err;
      return runAttempt(await grabGrant("Cloudflare access token refresh failed.", { forceRefresh: true, staleToken: grant.token }), markDispatched);
    }
  };
  for (let restarts = 0; ; restarts++) {
    try { return host.withExclusiveWorkerMutationLock ? await host.withExclusiveWorkerMutationLock(attempt, { actionId: opts.actionId, actionLabel: opts.actionLabel, requireAdmin: opts.requireAdmin }) : await attempt(async () => {}); }
    catch (err) { if (!(err instanceof GrantChangedBeforeDispatchError)) throw err; if (restarts >= 2) throw new CloudflareAuthUnavailableError("Cloudflare OAuth grant changed repeatedly before dispatch; retry the action."); }
  }
}

export function formatBindingSummaryForApproval(binding: WorkerBindingInput): string {
  const detail = binding.type === "plain_text" ? `${binding.text.length} chars` : undefined;
  return `${binding.name} (${binding.type}${detail ? `: ${detail}` : ""})`;
}

const formatVersionTargetForApproval = (versionId: string): string => (isProvisionalVersionId(versionId) ? `${versionId} (substitutes the uploaded version ID on apply)` : versionId);

function resolveActionVersionId(versionId: string, host: WorkerActionHost): string {
  if (!isProvisionalVersionId(versionId)) return versionId;
  if (!host.versionIds) throw new ActionApplyError(`Pending Worker version "${versionId}" has not been uploaded yet; approve the upload action first.`);
  try { return host.versionIds.requireResolved(versionId); } catch (err) { throw new ActionApplyError(err instanceof Error ? err.message : String(err)); }
}

const hasDurableObjectExports = (ver: Record<string, unknown> | null | undefined): boolean => {
  const exp = ver?.["exports"], rec = ver?.["exports_reconciliation"];
  if (exp !== undefined && exp !== null && (typeof exp !== "object" || Array.isArray(exp) || Object.values(exp as Record<string, unknown>).some((v) => !v || typeof v !== "object" || Array.isArray(v) || (v as Record<string, unknown>)["type"] !== "worker" || ((v as Record<string, unknown>)["state"] !== undefined && (v as Record<string, unknown>)["state"] !== "created")))) return true;
  return rec !== undefined && rec !== null && (typeof rec !== "object" || Array.isArray(rec) || Object.values(rec as Record<string, unknown>).some((v) => (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== false)));
};
export const hasMigrationSpec = (ver: Record<string, unknown> | null | undefined): boolean => { const m = ver?.["migrations"]; return m !== undefined && m !== null && (typeof m !== "object" || Object.keys(m as Record<string, unknown>).length > 0); };
export const hasDurableObjectMigrations = (ver: Record<string, unknown> | null | undefined): boolean => hasMigrationSpec(ver) || hasDurableObjectExports(ver);
const readTag = (v: unknown): string | null => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const depVersionIds = (d?: { readonly versions?: readonly { readonly version_id?: string }[] }): string[] => (d?.versions ?? []).map((v) => normalizeUsableVersionId(v.version_id)).filter((id): id is string => id !== undefined);
export function alignDeploymentVersionOrder<T>(items: readonly T[], getId: (item: T) => string, activeIds: readonly string[] | undefined): T[] {
  if (!activeIds || activeIds.length < 2 || activeIds.length !== items.length) return [...items];
  const byId = new Map(items.map((item) => [getId(item), item]));
  return byId.size === activeIds.length && activeIds.every((id) => byId.has(id)) ? activeIds.map((id) => byId.get(id)!) : [...items];
}
export async function assertNoTargetVersionMigrations(host: BoundWorkerActionHost, targets: readonly { readonly callerId: string; readonly internalId: string }[], actionLabel: string, opts?: { readonly tokenOverride?: CloudflareTokenProvider; readonly asApplyError?: boolean; readonly expectedActiveDeploymentId?: string | null; readonly onReadModern?: (versionId: string) => void }): Promise<void> {
  const mkErr = (msg: string): Error => (opts?.asApplyError ? new ActionApplyError(msg) : new Error(msg)), checked = new Set<string>(), verCache = new Map<string, Record<string, unknown> | null>();
  const wrap = async <T>(fn: () => Promise<T>): Promise<T> => { try { return await fn(); } catch (err) { throw opts?.asApplyError ? classifyCloudflarePreDispatchError(err) : err; } };
  const getVer = async (id: string): Promise<Record<string, unknown> | null> => { if (verCache.has(id)) return verCache.get(id)!; const v = await wrap(() => fetchModernWorkerVersion(host, id, opts?.tokenOverride)); if (v !== null) opts?.onReadModern?.(id); verCache.set(id, v); return v; };
  const MAX_DEP_PAGES = 10, seenDepIds = new Set<string>(), depId = (d: { readonly id?: unknown }) => (typeof d.id === "string" ? d.id.trim() : "");
  let depPage1: Awaited<ReturnType<typeof fetchLiveDeploymentsPage>> | undefined, allDeps: NonNullable<Awaited<ReturnType<typeof fetchLiveDeployments>>> | null = null, historyComplete = false, nextDepPage = 2;
  const recordPage = (deps: NonNullable<Awaited<ReturnType<typeof fetchLiveDeployments>>>, p: Awaited<ReturnType<typeof fetchLiveDeploymentsPage>>, page: number): { prog: boolean; done: boolean } => {
    const fresh = deps.filter((d) => { const id = depId(d); if (!id) return true; if (seenDepIds.has(id)) return false; seenDepIds.add(id); return true; });
    allDeps = [...(allDeps ?? []), ...fresh];
    const hasMeta = p.totalPages !== undefined || p.totalCount !== undefined, hasMore = hasMeta ? ((p.totalPages !== undefined && page < p.totalPages) || (p.totalCount !== undefined && allDeps.length < p.totalCount)) : deps.length > 0;
    return { prog: fresh.length > 0, done: !hasMore && (deps.length === 0 || fresh.length > 0) };
  };
  const getDeployments = async () => { if (depPage1 === undefined) { depPage1 = await wrap(() => fetchLiveDeploymentsPage(host, 1, opts?.tokenOverride)); if (opts?.expectedActiveDeploymentId !== undefined && extractActiveDeploymentId(host, depPage1.deployments) !== opts.expectedActiveDeploymentId) throw mkErr(`Worker "${host.scriptName}" active deployment changed ${opts.asApplyError ? "after approval" : "while staging"}. Re-stage ${actionLabel} against the current Worker state.`);     if (depPage1.deployments !== null && !(depPage1.deployments.length === 0 && (depPage1.worker?.deployed_on != null || (depPage1.totalCount ?? 0) > 0 || (depPage1.totalPages ?? 0) > 1))) historyComplete = recordPage(depPage1.deployments, depPage1, 1).done; } return allDeps; };
  const findDeployedTarget = async (targetId: string): Promise<"found" | "not_found" | "truncated" | "unverified"> => {
    if (await getDeployments() === null) return "unverified";
    if (allDeps!.some((d) => depVersionIds(d).includes(targetId))) return "found";
    while (!historyComplete && nextDepPage <= MAX_DEP_PAGES) { const page = nextDepPage++, p = await wrap(() => fetchLiveDeploymentsPage(host, page, opts?.tokenOverride)); if (p.deployments === null) return "unverified"; const res = recordPage(p.deployments, p, page); historyComplete = res.done; if (p.deployments.some((d) => depVersionIds(d).includes(targetId))) return "found"; if (!res.prog) break; }
    return historyComplete ? "not_found" : "truncated";
  };
  const isApplied = async (targetId: string, ver: Record<string, unknown>): Promise<boolean> => {
    const deps = await getDeployments(); if (!deps?.length) return false;
    const activeIds = new Set(depVersionIds(deps[0])); if (activeIds.has(targetId)) return true;
    if (actionLabel !== "rollbackDeployment" || activeIds.size === 0 || hasDurableObjectExports(ver)) return false;
    const targetIdx = deps.findIndex((d) => depVersionIds(d).includes(targetId)), verTag = readTag(ver["migration_tag"]), specTag = typeof ver["migrations"] === "object" && ver["migrations"] !== null ? readTag((ver["migrations"] as Record<string, unknown>)["new_tag"]) : null, expectedTag = verTag ?? specTag;
    if ((verTag !== null && specTag !== null && verTag !== specTag) || (targetIdx <= 0 && verTag === null)) return false;
    for (const id of new Set([...activeIds, ...(targetIdx > 0 ? deps.slice(0, targetIdx).flatMap(depVersionIds) : [])])) {
      if (id === targetId) continue; const depVer = await getVer(id), depTag = readTag(depVer?.["migration_tag"]);
      if (!depVer || hasDurableObjectMigrations(depVer) || (activeIds.has(id) && ((expectedTag !== null && depTag !== null && depTag !== expectedTag) || (targetIdx <= 0 && depTag !== verTag)))) return false;
    }
    return true;
  };
  for (const t of targets) {
    if (isProvisionalVersionId(t.internalId) || checked.has(t.internalId)) continue;
    checked.add(t.internalId);
    const ver = await getVer(t.internalId);
    if (!ver && !host.isUploadedVersion?.(t.internalId)) throw mkErr(`Cannot verify Durable Object migrations for Worker "${host.scriptName}" version "${t.callerId}" (version details unavailable).`);
    if (ver && hasDurableObjectMigrations(ver) && !(await isApplied(t.internalId, ver))) throw mkErr(`Refusing ${actionLabel} for Worker "${host.scriptName}": target version "${t.callerId}" carries Durable Object migrations or exports, which are not supported.`);
    if (actionLabel === "rollbackDeployment") {
      const status = await findDeployedTarget(t.internalId);
      if (status === "unverified") throw mkErr(`Worker "${host.scriptName}" deployment history could not be verified. Confirm the Worker's current deployment state and retry rollbackDeployment.`);
      if (status === "truncated") throw mkErr(`Worker "${host.scriptName}" deployment history is truncated beyond ${allDeps!.length} inspected deployments and target rollback version "${t.callerId}" could not be verified as previously deployed. Use deployVersion() to roll out this version.`);
      if (status === "not_found") throw mkErr(`Target rollback version "${t.callerId}" has not been deployed for Worker "${host.scriptName}". Call listDeployments() to inspect previously deployed versions, or use deployVersion() to roll out a new version.`);
    }
  }
}
export const workerDesc = (summary: string, host: WorkerActionHost, maxBytes?: number) => (maxBytes !== undefined ? new ActionDescriptionBuilder(summary, { maxBytes }) : buildDescription(summary)).inline("Account ID", host.accountId ?? "(selected on Worker creation approval)").inline("Worker script", host.scriptName);
async function applyWorkerDeployment(host: WorkerActionHost, baseline: WorkerLiveBaseline | undefined, actionLabel: "deployVersion" | "rollbackDeployment", versions: readonly { readonly versionId: string; readonly percentage: number }[], message: string | undefined, ctx: ActionContext): Promise<void> {
  const bound = requireBoundHost(host), resolvedVersions: { version_id: string; percentage: number }[] = [], migrationTargets: { callerId: string; internalId: string }[] = [], seen = new Set<string>();
  for (const v of versions) { const resolvedId = resolveActionVersionId(v.versionId, bound); if (seen.has(resolvedId)) throw new ActionApplyError(`Duplicate resolved version ID "${v.versionId}" in deployment split.`); seen.add(resolvedId); resolvedVersions.push({ version_id: resolvedId, percentage: v.percentage }); migrationTargets.push({ callerId: v.versionId, internalId: resolvedId }); }
  await runGuardedWriteWithAuthRetry(bound, async (attemptToken, markDispatched) => {
    await assertNoTargetVersionMigrations(bound, migrationTargets, actionLabel, { tokenOverride: attemptToken, asApplyError: true, expectedActiveDeploymentId: baseline?.activeDeploymentId });
    const liveBaseline = await verifyLiveBaselineUnchanged(bound, baseline, actionLabel, attemptToken);
    const client = workerClient(bound, { mode: "write", token: attemptToken, timeoutMs: DEPLOY_VERSION_OPERATION.executionOutcome!.timeoutMs });
    const body: WorkersDeploymentInput = { strategy: "percentage", versions: alignDeploymentVersionOrder(resolvedVersions, (v) => v.version_id, liveBaseline?.activeDeploymentVersionIds ?? baseline?.activeDeploymentVersionIds), ...(message ? { annotations: { "workers/message": message } } : {}) };
    await markDispatched(); await runCloudflareMutation(() => client.post("/accounts/{account_id}/workers/scripts/{script_name}/deployments", { body }), { outcomeSpec: DEPLOY_VERSION_OPERATION.executionOutcome! });
  }, { approvedFence: ctx.fence, actionId: ctx.id, actionLabel });
}

// 5. Upload Action Builder & Apply Logic
function describeUploadVersion(payload: NormalizedUploadVersionPayload, host: WorkerActionHost, requiresManualApproval: boolean) {
  const knownSecrets = payload.baseline?.secretNames ? new Set(payload.baseline.secretNames) : null, replacedSecrets = knownSecrets ? [...new Set((payload.bindings ?? []).map((b) => b.name).filter((n) => knownSecrets.has(n)))].toSorted() : [], replacedSet = new Set(replacedSecrets), removedSecrets = knownSecrets ? (!payload.keepBindings ? [...knownSecrets].filter((n) => !replacedSet.has(n)) : (payload.removeBindings ?? []).filter((n) => knownSecrets.has(n) && !replacedSet.has(n))).toSorted() : [], fmtSec = (names: readonly string[]) => names.length > 20 ? `${names.slice(0, 20).join(", ")} (+${names.length - 20} more)` : names.join(", "), secretParts = [...(replacedSecrets.length ? [`replaces existing Worker secret(s) with non-secret binding(s): ${fmtSec(replacedSecrets)}`] : []), ...(removedSecrets.length ? [`removes existing Worker secret(s): ${fmtSec(removedSecrets)}`] : [])], secretWarning = secretParts.length ? `${secretParts.join("; ")} (the new version will no longer have these secrets)` : payload.requiresAdminScope ? "existing Worker secrets could not be verified; this upload may remove or replace live Worker secrets" : null, secretSummary = replacedSecrets.length && removedSecrets.length ? " Replaces and removes existing Worker secrets." : replacedSecrets.length ? " Replaces existing Worker secrets with non-secret bindings." : removedSecrets.length ? " Removes existing Worker secrets." : payload.requiresAdminScope ? " Existing Worker secrets could not be verified; may remove or replace live secrets." : "", overwritesSecrets = Boolean(replacedSecrets.length || (!knownSecrets && payload.requiresAdminScope && payload.bindings?.length));
  const desc = workerDesc(`${requiresManualApproval ? "Uploads a new Worker version with configuration or public-preview changes." : "Uploads a new Worker version at 0% live traffic."}${secretSummary}`, host, UPLOAD_MULTIPART_SPEC.maxDescriptionBytes).inline("Main module", payload.mainModule).inline("Modules", `${payload.modules.length} (${payload.totalBytes} bytes)`).inline("Keep inherited bindings", payload.removeBindings?.length ? (overwritesSecrets ? "selective (all except removed; explicit bindings overwrite same-name secrets)" : "selective (all except removed)") : payload.keepBindings ? (overwritesSecrets ? "true (explicit bindings overwrite same-name secrets)" : "true") : "false");
  if (secretWarning) desc.inline("Secret impact", secretWarning);
  if (payload.provisionalVersionId) desc.inline("Upload handle", payload.provisionalVersionId);
  if (payload.displacedRollbackVersion) desc.inline("Rollback window", payload.displacedRollbackVersion === "unknown" ? "Could not verify the 100-version rollback window; uploading may displace the oldest deployable version." : `100-version rollback window is full; uploading will displace deployable version ${payload.displacedRollbackVersion}.`);
  if (payload.displacedRetentionVersion && payload.displacedRetentionVersion !== payload.displacedRollbackVersion) desc.inline("Version retention", payload.displacedRetentionVersion === "unknown" ? "Could not verify the 100-version retention window; uploading may make an older version eligible for deletion." : `100-version retention window is full; uploading makes older undeployed version ${payload.displacedRetentionVersion} eligible for deletion.`);
  if (payload.compatibilityDate) desc.inline("Compatibility date", payload.compatibilityDate);
  if (payload.compatibilityFlags) desc.inline("Compatibility flags", payload.compatibilityFlags.join(", ") || "(cleared)");
  if (payload.usageModel) desc.inline("Usage model", payload.usageModel);
  if (payload.alias) desc.inline("Preview alias", payload.alias);
  if (payload.tag) desc.inline("Version tag", payload.tag);
  if (payload.message) desc.inline("Message", payload.message);
  if (payload.bindings?.length) desc.list("Explicit bindings", payload.bindings.map(formatBindingSummaryForApproval));
  if (payload.removeBindings?.length) desc.list("Remove bindings", payload.removeBindings);
  const assetConfigMods = [...new Set(payload.modules.flatMap((m) => isStaticAssetRuleModule(m.filename, m.contentType) ? [m.filename] : []))].toSorted();
  if (payload.keepAssets || assetConfigMods.length > 0) desc.inline("Static assets", payload.keepAssets ? `keep_assets preserves the asset bundle and assets.config only; existing _headers/_redirects modules are not preserved unless included in this upload${assetConfigMods.length ? ` (uploading: ${assetConfigMods.join(", ")})` : ""}` : `Uploads static-asset rule module(s): ${assetConfigMods.join(", ")}`);
  desc.inline("Inherited configuration", "Preserves any existing container and Worker entrypoint export configuration");
  if (payload.unmodeledDroppedKeys?.length) desc.inline("Omitted live settings", "Some existing Worker settings cannot be carried forward by version upload and will be omitted");
  const cacheOpts = payload.settings?.cache_options, enablesCacheZone = typeof cacheOpts === "object" && cacheOpts !== null && !Array.isArray(cacheOpts) && cacheOpts.enabled === true;
  if (enablesCacheZone) desc.inline("CacheW zone", "Enabling cache_options can provision an account-level cloudflare.app zone on Cloudflare");
  if (payload.settings) for (const [k, v] of Object.entries(payload.settings).toSorted(([a], [b]) => a.localeCompare(b))) desc.json(`Setting ${k}`, v);
  if (requiresManualApproval) { const notes = [...(secretWarning ? [secretWarning] : []), ...(enablesCacheZone ? ["enabling cache_options can provision an account-level cloudflare.app zone"] : []), ...(payload.unmodeledDroppedKeys?.length ? ["this upload will omit existing live Worker configuration that cannot be carried forward"] : []), ...(payload.keepAssets ? ["keep_assets preserves only the asset bundle and assets.config, so existing static-asset _headers/_redirects modules will be dropped unless re-uploaded"] : []), ...(assetConfigMods.length ? [`uploads static-asset rule module(s) (${assetConfigMods.join(", ")})`] : [])]; desc.inline("Approval note", `Manual approval required: ${notes.length ? `${notes.join("; ")}; ` : ""}review configuration changes and verify whether Worker preview URLs are enabled before approving.`); }
  for (const mod of payload.modules) { const mediaType = inferModuleContentType(mod); if (mod.preview !== undefined) desc.verbatim(`${mod.filename} (${mediaType})`, mod.preview, inferPreviewSyntaxFromFilename(mod.filename)); else desc.file(mod.filename, { name: mod.filename, mediaType, size: mod.file.size, sha256: mod.file.digest, origin: "agent" }); }
  const { descriptionIsComplete, ...rendered } = desc.finish();
  const withholdsBindingValues = payload.bindings?.some((b) => b.type === "plain_text" || b.type === "json") ?? false;
  return { title: sanitizeTitle(requiresManualApproval ? `Upload Worker version (config change) for "${host.scriptName}"` : `Upload Worker version for "${host.scriptName}"`), ...rendered, ...(descriptionIsComplete && !withholdsBindingValues ? { descriptionIsComplete } : {}), implementsRevert: false };
}

async function applyUploadVersion(payload: NormalizedUploadVersionPayload, host: WorkerActionHost, ctx: ActionContext): Promise<void> {
  const bound = requireBoundHost(host);
  const moduleBlobs: { readonly filename: string; readonly contentType: WorkerModuleContentType; readonly bytes: Uint8Array }[] = [];
  for (const mod of payload.modules) {
    try { moduleBlobs.push({ filename: mod.filename, contentType: mod.contentType, bytes: await bound.files.read(mod.file) }); }
    catch (err) { throw new ActionApplyError(`Stored Worker module payload "${mod.filename}" is missing or corrupted; re-stage uploadVersion.`, { cause: err }); }
  }
  await runGuardedWriteWithAuthRetry(bound, async (attemptToken, markDispatched) => {
    const expLatestStatus = payload.baseline?.latestVersionStatus ?? (payload.baseline?.latestVersionId !== undefined ? (payload.baseline.latestVersionId !== null ? "version" : "empty") : undefined);
    if (expLatestStatus !== "empty" && !(expLatestStatus === "version" && typeof payload.baseline?.latestVersionId === "string" && payload.baseline.latestVersionId.length > 0))
      throw new ActionApplyError(`Worker "${bound.scriptName}" upload requires a verified latest version ID or confirmed empty Worker baseline. Re-stage uploadVersion against the current Worker state.`);
    const baselineConfirmsEmpty = expLatestStatus === "empty";
    if (!baselineConfirmsEmpty) {
      let liveImpact: { readonly displacedRollbackVersion: string | undefined; readonly displacedRetentionVersion: string | undefined };
      try { liveImpact = await fetchUploadVersionWindowImpact(bound, attemptToken); } catch (err) { throw classifyCloudflarePreDispatchError(err); }
      const { displacedRollbackVersion: liveDisplaced, displacedRetentionVersion: liveRetention } = liveImpact, expectedRetention = payload.displacedRetentionVersion ?? payload.displacedRollbackVersion;
      if (liveDisplaced !== undefined && (payload.autoApproved || liveDisplaced !== payload.displacedRollbackVersion)) throw new ActionApplyError(`Upload refused for Worker "${bound.scriptName}" because the 100-version rollback window would displace ${liveDisplaced === "unknown" ? "an unverified oldest deployable version" : payload.displacedRollbackVersion !== undefined ? "a different oldest deployable version than staged" : "the oldest deployable version"}; re-stage uploadVersion for manual approval.`);
      if (liveRetention !== undefined && (payload.autoApproved || liveRetention !== expectedRetention)) throw new ActionApplyError(`Upload refused for Worker "${bound.scriptName}" because the 100-version retention window would make ${liveRetention === "unknown" ? "an unverified oldest version" : expectedRetention !== undefined ? "a different oldest version than staged" : "the oldest version"} eligible for deletion; re-stage uploadVersion for manual approval.`);
    }
    if (payload.isZeroVersion === true && !baselineConfirmsEmpty) {
      let versionsEmpty: boolean;
      try { versionsEmpty = await isModernWorkerVersionsListEmpty(bound, attemptToken); } catch (err) { throw classifyCloudflarePreDispatchError(err); }
      if (!versionsEmpty) throw new ActionApplyError(`Zero-version upload refused for Worker "${bound.scriptName}" because the Worker is not confirmed empty. Re-stage uploadVersion against the current Worker state.`);
    }
    const verifyPreUploadGuards = async (): Promise<void> => {
      if (payload.autoApproved) {
        let liveSub: WorkerSubdomainSnapshot;
        try { liveSub = await fetchWorkerSubdomainSnapshot(bound, attemptToken); } catch (err) { throw classifyCloudflarePreDispatchError(err); }
        if (resolveEffectivePreviewsEnabled(liveSub) !== false) throw new ActionApplyError(`Auto-approved uploadVersion refused for "${bound.scriptName}" because workers.dev preview URLs are enabled or unknown; re-stage uploadVersion for manual approval.`);
      }
      await verifyLiveBaselineUnchanged(bound, payload.baseline, "uploadVersion", attemptToken);
    };
    await verifyPreUploadGuards();
    const inheritPreviousBindings = payload.keepBindings && !baselineConfirmsEmpty && payload.isZeroVersion !== true;
    const uploadBody = buildWorkerVersionUploadBody({ metadata: buildWorkerUploadMetadata(inheritPreviousBindings ? payload : { ...payload, keepBindings: false }), modules: moduleBlobs });
    const canFallBackToModernCreate = (payload.isZeroVersion === true || baselineConfirmsEmpty) && Boolean(bound.workerId);
    let uploadResult: { id?: string; number?: number } | null;
    try {
      await markDispatched();
      uploadResult = (await runCloudflareMutation(() => cfApiFetch<{ id?: string; number?: number }>(attemptToken, "POST", `/accounts/${encodeURIComponent(bound.accountId)}/workers/scripts/${encodeURIComponent(bound.scriptName)}/versions`, { slice: WORKER_SLICE, boundValues: boundValues(bound), body: uploadBody, ...(inheritPreviousBindings ? { bindingsInherit: "strict" as const } : {}) }), { outcomeSpec: UPLOAD_VERSION_OPERATION.executionOutcome! })) ?? null;
    } catch (err) {
      const rawErr = err instanceof ActionApplyError ? err.cause : err;
      const isMultipart404 = rawErr instanceof CloudflareUpstreamError && isConfirmedNotFound(rawErr.classification, rawErr.explicitEnvelopeFailure);
      if (!canFallBackToModernCreate || !isMultipart404) throw err;
      let versionsEmpty: boolean;
      try { versionsEmpty = await isModernWorkerVersionsListEmpty(bound, attemptToken); } catch (probeErr) { throw classifyCloudflarePreDispatchError(probeErr, CREATE_WORKER_VERSION_OPERATION.executionOutcome!); }
      if (!versionsEmpty) throw err;
      if (payload.alias) throw new ActionApplyError(`uploadVersion cannot set "alias" on the first upload for Worker "${bound.scriptName}" because Cloudflare's modern versions API does not support workers/alias annotations.`);
      await verifyPreUploadGuards();
      const modernAnnotations: Record<string, string> = { ...(payload.message ? { "workers/message": payload.message } : {}), ...(payload.tag ? { "workers/tag": payload.tag } : {}) };
      const modernRuntimeSettings = pickAllowedRuntimeSettings(payload.outgoingSettings ?? payload.settings, ALLOWED_OUTGOING_RUNTIME_SETTINGS_KEYS);
      const carriedCompatDate = typeof payload.outgoingSettings?.["compatibility_date"] === "string" ? (payload.outgoingSettings["compatibility_date"] as string) : undefined;
      const versionInput = {
        ...modernRuntimeSettings, main_module: payload.mainModule,
      compatibility_date: payload.compatibilityDate ?? carriedCompatDate ?? DEFAULT_WORKER_COMPATIBILITY_DATE,
      ...(payload.outgoingSettings === undefined && payload.compatibilityFlags !== undefined ? { compatibility_flags: payload.compatibilityFlags } : {}),
      ...(payload.usageModel ? { usage_model: payload.usageModel } : {}),
        modules: moduleBlobs.map((m) => ({ name: m.filename, content_type: m.contentType, content_base64: uint8ArrayToBase64(m.bytes) })),
        ...(payload.bindings !== undefined ? { bindings: serializeWorkerBindingsForCloudflare(payload.bindings) } : {}),
        ...(payload.carriedContainers?.length ? { containers: payload.carriedContainers } : {}), ...(payload.carriedExports ? { exports: payload.carriedExports } : {}),
        ...(Object.keys(modernAnnotations).length > 0 ? { annotations: modernAnnotations } : {}),
      } as unknown as WorkersVersionInput;
      const client = workerClient(bound, { mode: "write", token: attemptToken, timeoutMs: CREATE_WORKER_VERSION_OPERATION.executionOutcome!.timeoutMs });
      await markDispatched(); const modernResp = await runCloudflareMutation(() => client.post("/accounts/{account_id}/workers/workers/{worker_id}/versions", { body: versionInput }), { outcomeSpec: CREATE_WORKER_VERSION_OPERATION.executionOutcome! });
      uploadResult = (modernResp?.data?.result as { id?: string; number?: number } | undefined) ?? null;
    }
    if (!uploadResult || typeof uploadResult.id !== "string" || uploadResult.id.trim().length === 0)
      throw new ActionOutcomeUnknownError(`Cloudflare uploadVersion response for "${bound.scriptName}" did not include a version ID.`);
    const resolvedVersionId = uploadResult.id.trim().toLowerCase();
    try { if (payload.provisionalVersionId && bound.versionIds) bound.versionIds.bind(payload.provisionalVersionId, resolvedVersionId); bound.markUploadedVersion?.(resolvedVersionId); } catch (err) { throw new ActionOutcomeUnknownError(`Cloudflare uploadVersion for "${bound.scriptName}" succeeded with version ${resolvedVersionId}, but recording the version handle failed.`, { cause: err }); }
    }, { approvedFence: ctx.fence, requireAdmin: payload.requiresAdminScope === true, actionId: ctx.id, actionLabel: "uploadVersion" });
}

function makeUploadVersionActionDef(opts: { readonly kind: ActionKind; readonly autoApprovable: boolean; readonly delivery: "continue-with-simulation" | "await-decision"; readonly requiresManualApproval: boolean }): ActionDefinition<NormalizedUploadVersionPayload, WorkerActionHost> {
  return { kind: opts.kind, autoApprovable: opts.autoApprovable, delivery: opts.delivery, claimBeforeApply: UPLOAD_VERSION_OPERATION.executionOutcome!.claimBeforeApply, provides: (payload) => (payload.provisionalVersionId ? [payload.provisionalVersionId] : []), describe: (payload, host) => describeUploadVersion(payload, host, opts.requiresManualApproval), apply: (payload, host, ctx) => applyUploadVersion(payload, host, ctx), reject: async (payload, host) => { releaseUploadModules(payload, host); } };
}

/** 6. Action Set Policy & Definitions */
export const WORKER_ACTION_POLICY: ActionSetOptions<WorkerActionHost, WorkerActionMap> = { fence: "authority", vendorId: VENDOR_ID, isResolvedReference: (host, ref) => host.versionIds?.isResolved(ref) ?? !isProvisionalVersionId(ref) };

export const WORKER_ACTION_DEFINITIONS: { [K in keyof WorkerActionMap]: ActionDefinition<WorkerActionMap[K], WorkerActionHost> } = {
  uploadVersion: makeUploadVersionActionDef({ kind: UPLOAD_VERSION_POLICY.kind, autoApprovable: UPLOAD_VERSION_POLICY.autoApprovable && CREATE_WORKER_VERSION_POLICY.autoApprovable, delivery: UPLOAD_VERSION_POLICY.delivery, requiresManualApproval: false }),
  uploadVersionConfig: makeUploadVersionActionDef({ kind: UPLOAD_VERSION_CONFIG_POLICY.kind, autoApprovable: UPLOAD_VERSION_CONFIG_POLICY.autoApprovable, delivery: UPLOAD_VERSION_CONFIG_POLICY.delivery, requiresManualApproval: true }),
  uploadVersionAwaitDecision: makeUploadVersionActionDef({ kind: UPLOAD_VERSION_CONFIG_POLICY.kind, autoApprovable: false, delivery: "await-decision", requiresManualApproval: true }),
  createVersionConfig: makeUploadVersionActionDef({ kind: CREATE_WORKER_VERSION_CONFIG_POLICY.kind, autoApprovable: CREATE_WORKER_VERSION_CONFIG_POLICY.autoApprovable, delivery: CREATE_WORKER_VERSION_CONFIG_POLICY.delivery, requiresManualApproval: true }),
  createVersionAwaitDecision: makeUploadVersionActionDef({ kind: CREATE_WORKER_VERSION_CONFIG_POLICY.kind, autoApprovable: false, delivery: "await-decision", requiresManualApproval: true }),
  deployVersion: { kind: DEPLOY_VERSION_POLICY.kind, autoApprovable: DEPLOY_VERSION_POLICY.autoApprovable, delivery: DEPLOY_VERSION_POLICY.delivery, claimBeforeApply: DEPLOY_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    dependsOn: (payload) => payload.versions.map((v) => v.versionId).filter((id) => isProvisionalVersionId(id)),
    describe: (payload, host) => {
      const desc = workerDesc("Creates a new live deployment shifting production traffic to the specified Worker version(s). Takes effect immediately upon approval.", host).inline("Traffic split", payload.versions.map((v) => `${formatVersionTargetForApproval(v.versionId)} (${v.percentage}%)`).join(", "));
      if (payload.versions.some((v) => v.percentage === 0)) desc.inline("0% split exposure", "A version at 0% receives no default traffic, but can still be reached through version overrides.");
      if (payload.message) desc.inline("Message", payload.message);
      return { title: sanitizeTitle(`Deploy Worker "${host.scriptName}"`), ...desc.finish(), implementsRevert: false };
    },
    apply: async (payload, host, ctx) => { await applyWorkerDeployment(host, payload.baseline, "deployVersion", payload.versions, payload.message, ctx); } },
  rollbackDeployment: { kind: ROLLBACK_DEPLOYMENT_POLICY.kind, autoApprovable: ROLLBACK_DEPLOYMENT_POLICY.autoApprovable, delivery: ROLLBACK_DEPLOYMENT_POLICY.delivery, claimBeforeApply: DEPLOY_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    dependsOn: (payload) => (isProvisionalVersionId(payload.versionId) ? [payload.versionId] : []),
    describe: (payload, host) => {
      const desc = workerDesc(`Rolls live production traffic 100% back to target Worker version ${formatVersionTargetForApproval(payload.versionId)}.`, host).inline("Target version", formatVersionTargetForApproval(payload.versionId));
      if (payload.message) desc.inline("Message", payload.message);
      return { title: sanitizeTitle(`Roll back Worker "${host.scriptName}" to version ${payload.versionId}`), ...desc.finish(), implementsRevert: false };
    },
    apply: async (payload, host, ctx) => { await applyWorkerDeployment(host, payload.baseline, "rollbackDeployment", [{ versionId: payload.versionId, percentage: 100 }], payload.message, ctx); } },
  setSubdomain: { kind: SET_SUBDOMAIN_POLICY.kind, autoApprovable: SET_SUBDOMAIN_POLICY.autoApprovable, delivery: SET_SUBDOMAIN_POLICY.delivery, claimBeforeApply: SET_SUBDOMAIN_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (payload, host) => {
      const rp = payload.previewsEnabled !== undefined ? payload.previewsEnabled : payload.effectivePreviewsEnabled, summary = payload.enabled ? (rp === true ? "Enables public workers.dev subdomain routing and public Version URLs for this Worker." : rp === false ? "Enables public workers.dev subdomain routing (with public Version URLs disabled) for this Worker." : "Enables public workers.dev subdomain routing for this Worker.") : rp === true ? "Disables public workers.dev subdomain routing while public Version URLs remain enabled." : "Disables public workers.dev subdomain routing and public Version URLs for this Worker.";
      const desc = workerDesc(summary, host).inline("Subdomain enabled", payload.enabled ? "true" : "false"); if (rp !== undefined) desc.inline("Preview URLs enabled", String(rp));
      return { title: sanitizeTitle(`${payload.enabled ? "Enable" : "Disable"} workers.dev subdomain for "${host.scriptName}"`), ...desc.finish(), implementsRevert: false };
    },
    apply: async (payload, host, ctx) => {
      const bound = requireBoundHost(host), rp = payload.previewsEnabled !== undefined ? payload.previewsEnabled : payload.effectivePreviewsEnabled;
      await runGuardedWriteWithAuthRetry(bound, async (attemptToken, markDispatched) => {
        await verifyLiveBaselineUnchanged(bound, payload.baseline, "setSubdomain", attemptToken);
        const client = workerClient(bound, { mode: "write", token: attemptToken, timeoutMs: SET_SUBDOMAIN_OPERATION.executionOutcome!.timeoutMs });
        try { await markDispatched(); await runCloudflareMutation(() => client.post("/accounts/{account_id}/workers/scripts/{script_name}/subdomain", { body: { enabled: payload.enabled, ...(rp !== undefined ? { previews_enabled: rp } : {}) } }), { outcomeSpec: SET_SUBDOMAIN_OPERATION.executionOutcome! }); } catch (err) {
          const rawErr = err instanceof ActionApplyError ? err.cause : err;
          if (payload.baseline?.latestVersionStatus === "empty" && rawErr instanceof CloudflareUpstreamError && rawErr.classification.httpStatus === 404 && isConfirmedNotFound(rawErr.classification, rawErr.explicitEnvelopeFailure))
            throw new ActionApplyError(`Worker "${bound.scriptName}" has no uploaded script version yet. Upload at least one version before configuring workers.dev subdomain routing.`, { cause: rawErr });
          throw err;
        }
      }, { approvedFence: ctx.fence, actionId: ctx.id, actionLabel: "setSubdomain" });
    } },
  deleteScript: { kind: DELETE_SCRIPT_POLICY.kind, autoApprovable: DELETE_SCRIPT_POLICY.autoApprovable, delivery: DELETE_SCRIPT_POLICY.delivery, claimBeforeApply: DELETE_SCRIPT_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (_payload, host) => ({ title: sanitizeTitle(`Delete Worker "${host.scriptName}"`), ...workerDesc("Permanently deletes the bound Cloudflare Worker, including all of its versions and deployments, as well as any Durable Object namespaces it owns and their stored data, from production. This operation is irreversible and leaves no version history to roll back to. Container applications attached to it may remain and keep billing until you delete them separately.", host).finish(), implementsRevert: false }),
    apply: async (payload, host, ctx) => { const bound = requireBoundHost(host); await runGuardedWriteWithAuthRetry(bound, async (attemptToken, markDispatched) => {
      await verifyLiveBaselineUnchanged(bound, payload.baseline, "deleteScript", attemptToken);
      const client = workerClient(bound, { mode: "write", token: attemptToken, timeoutMs: DELETE_SCRIPT_OPERATION.executionOutcome!.timeoutMs });
      await markDispatched(); await runCloudflareMutation(() => (bound.workerId ? client.delete("/accounts/{account_id}/workers/workers/{worker_id}") : client.delete("/accounts/{account_id}/workers/scripts/{script_name}")), { forbiddenMessage: DELETE_WORKER_FORBIDDEN_MESSAGE, outcomeSpec: DELETE_SCRIPT_OPERATION.executionOutcome! });
    }, { approvedFence: ctx.fence, requireAdmin: true, actionId: ctx.id, actionLabel: "deleteScript" }); } },
  ...makeSecretActionDefs(),
  reconcileUnknownOutcome: makeFenceActionDef({ tag: "worker.reconcile_unknown_outcome", label: "Reconcile Unknown Outcome", titlePrefix: "Reconcile unknown outcome for Worker", summary: "Verifies live Cloudflare Worker state proves the prior timed-out mutation took effect and clears the pending unknown-outcome lock so subsequent mutations can proceed.", allowIndeterminate: false }),
  clearUnknownOutcomeFence: makeFenceActionDef({ tag: "worker.clear_unknown_outcome_fence", label: "Clear Indeterminate Outcome Lock", titlePrefix: "Confirm clearing indeterminate mutation lock for Worker", summary: "Explicitly confirms clearing an indeterminate unknown-outcome mutation lock when live Cloudflare state has not proved that the prior timed-out mutation took effect. Verify in Cloudflare that no timed-out write is still in flight before proceeding.", allowIndeterminate: true }),
  reconcileStagedSubmission: { kind: { tag: "worker.reconcile_staged_submission", label: "Reconcile Staged Submission" }, autoApprovable: false, delivery: "await-decision", claimBeforeApply: false,
    describe: (payload, host) => ({ title: sanitizeTitle(`Clear unconfirmed staged submission for Worker "${host.scriptName}"`), ...workerDesc("Clears unconfirmed local staged mutation record(s) whose delivery to the approval queue was interrupted. Only approve if no earlier pending approval card exists for the listed action(s); if one exists, reject this request and decide that card instead.", host).inline("Staged action(s)", payload.stagedActionKinds.join(", ")).finish(), implementsRevert: false }),
    apply: async (payload, host, ctx) => { if (!host.reconcileStagedSubmission) throw new ActionApplyError(`Reconciling staged submission for Worker "${host.scriptName}" is unavailable.`); if (await host.reconcileStagedSubmission(payload.stagedActionIds, ctx.fence) === 0) throw new ActionApplyError(`Cloudflare Worker "${host.scriptName}" no longer has the expected unconfirmed staged submission(s); inspect current Worker state and retry.`); } },
};

function makeFenceActionDef(opts: { tag: string; label: string; titlePrefix: string; summary: string; allowIndeterminate: boolean }): ActionDefinition<{ readonly expectedFenceId: string; readonly expectedOwnerKey: string }, WorkerActionHost> { return {
  kind: { tag: opts.tag, label: opts.label }, autoApprovable: false, delivery: "await-decision", claimBeforeApply: false,
  describe: (_payload, host) => ({ title: sanitizeTitle(`${opts.titlePrefix} "${host.scriptName}"`), ...workerDesc(opts.summary, host).finish(), implementsRevert: false }),
  apply: async (payload, host, ctx) => { const bound = requireBoundHost(host); if (!bound.reconcileUnknownOutcome) throw new ActionApplyError(`Reconciling unknown outcome for Worker "${bound.scriptName}" is unavailable.`); if (!(await bound.reconcileUnknownOutcome(payload.expectedFenceId, ctx.fence, ctx.id, opts.allowIndeterminate))) throw new ActionApplyError(`Cloudflare Worker "${bound.scriptName}" unknown-outcome lock changed before reconciliation completed; inspect live Worker state and reconcile again.`); },
}; }
export const WORKER_ACTIONS = defineActions<WorkerActionHost, WorkerActionMap>(WORKER_ACTION_DEFINITIONS, WORKER_ACTION_POLICY);
export const firstBool = (...vals: unknown[]): boolean | undefined => vals.find((v): v is boolean => typeof v === "boolean");
export const isUploadActionKind = (kind: WorkerTaggedAction["kind"]): boolean => kind === "uploadVersion" || kind === "uploadVersionConfig" || kind === "uploadVersionAwaitDecision" || kind === "createVersionConfig" || kind === "createVersionAwaitDecision";
export function validateBoundedInt(value: number | undefined, fallback: number, min: number, max: number, label: string): number { if (value === undefined) return fallback; if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) throw new Error(`${label} must be an integer between ${min} and ${max}`); return value; }
export function validateOptionalTimestamp(value: string | undefined, label: string): string | undefined { if (value === undefined) return undefined; const trimmed = value.trim(); if (trimmed.length === 0 || Number.isNaN(Date.parse(trimmed))) throw new Error(`${label} must be a valid ISO-8601 timestamp.`); return trimmed; }
export const normalizeUsableVersionId = (raw: unknown): string | undefined => { const s = nonEmptyString(raw)?.trim(); return s && CANONICAL_VERSION_UUID_RE.test(s) ? s.toLowerCase() : undefined; };
function extractVersionAnnotations(record: unknown): { readonly message?: string; readonly tag?: string; readonly alias?: string } {
  const ann = record && typeof record === "object" ? (record as Record<string, unknown>)["annotations"] : undefined; if (!ann || typeof ann !== "object") return {};
  const a = ann as Record<string, unknown>, message = nonEmptyString(a["workers/message"]), tag = nonEmptyString(a["workers/tag"]), alias = nonEmptyString(a["workers/alias"]);
  return { ...(message ? { message } : {}), ...(tag ? { tag } : {}), ...(alias ? { alias } : {}) };
}
export const extractExtraRuntimeSettings = (settings: Record<string, WorkerJsonValue>): Record<string, WorkerJsonValue> => Object.fromEntries(Object.entries(settings).filter(([k]) => k !== "compatibility_date" && k !== "compatibility_flags" && k !== "usage_model"));
export function mapVersionSummary(ver: WorkersVersion | WorkersVersionItemFull | WorkersVersionItemShort, fallbackId?: string): WorkerVersionSummary {
  const rec = ver as Record<string, unknown>, meta = rec["metadata"] && typeof rec["metadata"] === "object" ? (rec["metadata"] as Record<string, unknown>) : rec;
  const createdOn = nonEmptyString(meta["created_on"]), source = nonEmptyString(meta["source"]), authorEmail = nonEmptyString(meta["author_email"]), hasPreview = typeof meta["hasPreview"] === "boolean" ? meta["hasPreview"] : typeof rec["hasPreview"] === "boolean" ? rec["hasPreview"] : undefined;
  return { id: normalizeUsableVersionId(ver.id) ?? fallbackId ?? "", ...(typeof ver.number === "number" ? { number: ver.number } : {}), ...(createdOn ? { createdOn } : {}), ...(source ? { source } : {}), ...(authorEmail ? { authorEmail } : {}), ...(hasPreview !== undefined ? { hasPreview } : {}), ...extractVersionAnnotations(rec) };
}
export const assertMatchingVersionId = (rawId: unknown, requestedId: string, label: string): void => { if (rawId !== undefined && rawId !== null && (typeof rawId !== "string" || rawId.trim().toLowerCase() !== requestedId)) throw new Error(`Cloudflare returned a mismatched ${label} ID.`); };
export const mapBindingSummaries = (raw: unknown): WorkerBindingSummary[] => (Array.isArray(raw) ? raw.flatMap((item) => { if (!item || typeof item !== "object" || Array.isArray(item)) return []; const b = item as Record<string, unknown>; return typeof b["name"] === "string" && typeof b["type"] === "string" ? [{ name: b["name"], type: b["type"] }] : []; }) : []);
export type PartialVersionDetail = Omit<WorkerVersionDetail, "compatibilityFlags"> & { readonly compatibilityFlags?: readonly string[] };
function mapVersionDetailFields(base: WorkerVersionSummary, rawConfig: Record<string, unknown>, opts: { bindings?: unknown; compatibilityDate?: string; compatibilityFlags?: readonly string[]; usageModel?: string; etag?: string; handlers?: readonly string[] }): PartialVersionDetail {
  const extraRuntime = extractExtraRuntimeSettings(extractLiveRuntimeSettings(rawConfig).settings);
  return { ...base, ...(opts.etag ? { etag: opts.etag } : {}), ...(opts.handlers ? { handlers: [...opts.handlers] } : {}), ...(opts.compatibilityDate ? { compatibilityDate: opts.compatibilityDate } : {}), ...(opts.compatibilityFlags ? { compatibilityFlags: [...opts.compatibilityFlags] } : {}), ...(opts.usageModel ? { usageModel: opts.usageModel } : {}), bindings: mapBindingSummaries(opts.bindings), ...(Object.keys(extraRuntime).length > 0 ? { runtimeSettings: extraRuntime } : {}) };
}
export const mapLegacyVersionDetail = (ver: WorkersVersionItemFull, fallbackId: string): PartialVersionDetail => { const rt = ver.resources?.script_runtime; return mapVersionDetailFields(mapVersionSummary(ver, fallbackId), rt && typeof rt === "object" ? (rt as Record<string, unknown>) : {}, { bindings: ver.resources?.bindings, compatibilityDate: rt?.compatibility_date, compatibilityFlags: Array.isArray(rt?.compatibility_flags) ? rt.compatibility_flags : undefined, usageModel: rt?.usage_model, etag: ver.resources?.script?.etag, handlers: ver.resources?.script?.handlers }); };
export const mapModernVersionDetail = (ver: WorkersVersion, fallbackId: string): PartialVersionDetail => mapVersionDetailFields(mapVersionSummary(ver, fallbackId), ver as unknown as Record<string, unknown>, { bindings: ver.bindings, compatibilityDate: ver.compatibility_date, compatibilityFlags: Array.isArray(ver.compatibility_flags) ? ver.compatibility_flags : undefined, usageModel: ver.usage_model });
const isConfirmedScriptsPermissionDenial = (err: unknown): boolean => err instanceof CloudflareUpstreamError && !err.classification.codes.some((c) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(c)) && (err.classification.kind === "missing_permission" || err.classification.kind === "authentication_failed") && err.explicitEnvelopeFailure && err.classification.codes.length > 0 && (err.classification.httpStatus === 401 || err.classification.httpStatus === 403 || err.classification.httpStatus === 404);
export type CapturedRead<T> = { readonly found: true; readonly data: T } | { readonly found: false; readonly error: unknown; readonly permissionDenied?: true };
export async function captureNotFound<T>(fn: () => Promise<T>, opts?: { allowPermissionDenial?: boolean }): Promise<CapturedRead<T>> { try { return { found: true, data: await fn() }; } catch (err) { if (err instanceof CloudflareUpstreamError && err.classification.httpStatus === 404 && isConfirmedNotFound(err.classification, err.explicitEnvelopeFailure)) return { found: false, error: err }; if (opts?.allowPermissionDenial && isConfirmedScriptsPermissionDenial(err)) return { found: false, error: err, permissionDenied: true }; throw err; } }
