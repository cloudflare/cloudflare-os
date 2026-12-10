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
import {
  ActionDescriptionBuilder,
  buildDescription,
  sanitizeTitle,
} from "@gadgets/gatekeeper-kit/action-description";
import { resolveCreationActionFence, validateCreationReceiptReplay } from "./resource-lifecycle.js";
import {
  appendStateDiffApprovalFields,
  areJsonValuesEqual,
  assertSnapshotDigestNotStale,
  canonicalizeJsonValue,
  formatVersionRefForDiff,
  isProvisionalVersionId,
  resolveProvisionalVersionId,
  toStagedActionStateDiff,
  type ProvisionalResolutionBaseRecord,
  type StagedActionStateDiff,
} from "./state-diff-core.js";
import {
  computeUploadPreviewAllowance,
  inferContentTypeFromFilename,
  inferPreviewSyntaxFromFilename,
  validateUploadBlobPartFilename,
} from "./transport-policy.js";
import {
  createCloudflareClient,
  orNullOnNotFound,
  scopeTo,
  type AccessTokenOptions,
  type CloudflareClientMode,
} from "./cloudflare-client.js";
import { CloudflareUpstreamError } from "./metadata/remediation.js";
import {
  cfApiFetch,
  classifyCloudflarePreDispatchError,
  runCloudflareMutation,
  uint8ArrayToBase64,
} from "./platform-api.js";
import { workerScriptSubresourceId } from "./resources.js";
import { VENDOR_ID } from "./vendor.js";
import type {
  WorkersBindingItem,
  WorkersDeploymentInput,
  WorkersSecret,
  WorkersVersion,
  WorkersVersionInput,
  WorkersVersionItemFull,
} from "./openapi/index.d.ts";
import {
  CF_OPERATIONS,
  CF_SLICES,
} from "./metadata/generated/cf-catalog.js";
import { resolveActionPolicy } from "./metadata/evaluators.js";
import {
  WORKER_UPLOAD_FULL_REPLACE_SPEC,
  computeSnapshotDigest,
  extractExtraRuntimeSettings,
  extractLiveFullReplaceSettings,
  isSecretBindingType,
  normalizePendingCreationSnapshot,
  projectAndDiffFullReplaceSettings,
  resolveEffectivePreviewsEnabled,
  type WorkerBindingSnapshot,
  type WorkerDeploymentSplitSnapshot,
  type WorkerLiveSnapshot,
  type WorkerMutationDiffPatch,
  type WorkerStagedVersionSnapshot,
  type WorkerSubdomainSnapshot,
} from "./state-diff.js";
export { toStagedActionStateDiff, type StagedActionStateDiff };
import type {
  DeployWorkerVersionInput,
  SetWorkerSubdomainInput,
  UploadWorkerVersionInput,
  WorkerBindingInput,
  WorkerDeploymentVersionSplit,
  WorkerJsonValue,
  WorkerModuleFile,
} from "./worker-script-types.js";
export const PENDING_ACCOUNT_LABEL = "(selected on Worker creation approval)";

export const UPLOAD_VERSION_OPERATION =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"];
const CREATE_WORKER_VERSION_OPERATION =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/workers/{worker_id}/versions"];
const UPLOAD_MULTIPART_SPEC = UPLOAD_VERSION_OPERATION.blobTransport!.upload!;
const DEPLOY_VERSION_OPERATION =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/deployments"];
const SET_SUBDOMAIN_OPERATION =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/subdomain"];
const PUT_SECRET_OPERATION =
  CF_OPERATIONS["PUT /accounts/{account_id}/workers/scripts/{script_name}/secrets"];
const DELETE_SECRET_OPERATION =
  CF_OPERATIONS[
    "DELETE /accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}"
  ];
const DELETE_SCRIPT_OPERATION =
  CF_OPERATIONS["DELETE /accounts/{account_id}/workers/scripts/{script_name}"];
const PUT_SECRET_REDACTION = PUT_SECRET_OPERATION.writeOnlyRedaction!;

export const MAX_UPLOAD_MODULES = UPLOAD_MULTIPART_SPEC.maxParts;
export const MAX_UPLOAD_TOTAL_BYTES = UPLOAD_VERSION_OPERATION.blobTransport!.maxBytes;
export const MAX_STORED_MODULE_TOTAL_BYTES = UPLOAD_MULTIPART_SPEC.maxStoredTotalBytes;
export const FILE_SWEEP_GRACE_MS = UPLOAD_MULTIPART_SPEC.fileSweepGraceMs;
export const MAX_MODULE_PREVIEW_BYTES = UPLOAD_MULTIPART_SPEC.maxPartPreviewBytes;
export const MAX_UPLOAD_PREVIEW_BYTES = UPLOAD_MULTIPART_SPEC.maxTotalPreviewBytes;
export const MAX_UPLOAD_DESCRIPTION_BYTES = UPLOAD_MULTIPART_SPEC.maxDescriptionBytes;
export const DEFAULT_WORKER_COMPATIBILITY_DATE = "2026-03-01";
const COMPATIBILITY_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_KEEP_BINDING_TYPES = ["secret_text", "secret_key", "plain_text", "json"] as const;
export const DELETE_WORKER_FORBIDDEN_MESSAGE =
  "Deleting a Cloudflare Worker requires Workers Admin permission (workers-scripts.admin) on the Cloudflare account and OAuth connection.";

export interface StoredWorkerModule {
  filename: string;
  contentType?: WorkerModuleFile["contentType"];
  file: ActionFileReference;
  /** Bounded inline preview stored only for small modules rendered verbatim on the approval card. */
  preview?: string;
}

export interface ValidatedUploadVersionInput {
  mainModule: string;
  modules: Array<{
    filename: string;
    bytes: Uint8Array;
    contentType?: WorkerModuleFile["contentType"];
    preview?: string;
  }>;
  bindings?: WorkerBindingInput[];
  keepBindings: boolean;
  message?: string;
  tag?: string;
  alias?: string;
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  usageModel?: "standard" | "bundled" | "unbound";
  settings?: Record<string, WorkerJsonValue>;
}

/** Durable lifecycle record for a staged `uploadVersion` provisional handle (`prov:ver:<uuid>`). */
export interface ProvisionalVersionRecord extends ProvisionalResolutionBaseRecord {
  readonly realDeploymentId?: string;
  readonly wasZeroVersionWorker?: boolean;
  readonly initialCompatibilityDate?: string;
  readonly initialCompatibilityFlags?: readonly string[];
  readonly initialUsageModel?: string;
  readonly initialBindings?: readonly WorkerBindingSnapshot[];
  readonly initialLiveSettings?: Record<string, unknown>;
  readonly resolvedBindings?: readonly WorkerBindingSnapshot[];
  readonly resolvedLiveSettings?: Record<string, unknown>;
}

export interface NormalizedUploadVersionPayload {
  mainModule: string;
  modules: StoredWorkerModule[];
  readonly bindings?: readonly WorkerBindingInput[];
  readonly provisionalVersionId?: string;
  readonly inheritedProvisionalVersionId?: string;
  readonly stagedVersionProjection?: WorkerStagedVersionSnapshot;
  readonly keepBindings: boolean;
  readonly message?: string;
  readonly tag?: string;
  readonly alias?: string;
  readonly compatibilityDate?: string;
  readonly compatibilityFlags?: readonly string[];
  readonly usageModel?: string;
  readonly settings?: Record<string, WorkerJsonValue>;
  readonly escalationReason?: string;
  readonly stateDiff?: StagedActionStateDiff;
}
export interface NormalizedDeployVersionPayload {
  readonly versions: readonly WorkerDeploymentVersionSplit[];
  readonly message?: string;
  readonly targetVersionConfig?: WorkerStagedVersionSnapshot;
  readonly stateDiff?: StagedActionStateDiff;
}

export interface NormalizedRollbackDeploymentPayload {
  readonly versionId: string;
  readonly message?: string;
  readonly targetVersionConfig?: WorkerStagedVersionSnapshot;
  readonly stateDiff?: StagedActionStateDiff;
}

export interface NormalizedSetSubdomainPayload {
  readonly enabled: boolean;
  readonly previewsEnabled?: boolean;
  readonly exposedDeployment?: readonly WorkerDeploymentSplitSnapshot[];
  readonly exposedLatestVersionId?: string;
  readonly stateDiff?: StagedActionStateDiff;
}

export interface NormalizedPutSecretPayload {
  readonly name: string;
  /** Opaque handle pointing to short-lived secret material in Durable Object KV outside the ActionJournal. */
  readonly secretHandle: string;
  /** Byte/character length of the secret value for redacted approval-card formatting. */
  readonly secretLength: number;
  readonly provisionalDeploymentId?: string;
  readonly stateDiff?: StagedActionStateDiff;
}
export interface NormalizedDeleteSecretPayload {
  readonly name: string;
  readonly provisionalDeploymentId?: string;
  readonly stateDiff?: StagedActionStateDiff;
}

export interface NormalizedDeleteScriptPayload {
  readonly stateDiff?: StagedActionStateDiff;
}

export interface WorkerActionHost {
  readonly accountId?: string;
  readonly scriptName: string;
  readonly workerId?: string;
  readonly files: ActionFileStore;
  readonly getToken?: (options?: AccessTokenOptions) => Promise<string>;
  readonly getAuthority: () => Promise<string>;
  readonly getGrantedScopes?: () => Promise<readonly string[]>;
  readonly recordProvisionalVersion?: (
    provisionalVersionId: string,
    record: ProvisionalVersionRecord,
  ) => void;
  readonly deletePendingProvisionalVersion?: (provisionalVersionId: string) => void;
  readonly getProvisionalVersion?: (
    provisionalVersionId: string,
  ) => ProvisionalVersionRecord | undefined;
  readonly listResolvedProvisionalVersions?: () => ReadonlyMap<string, string>;
  readonly storePendingSecret?: (handle: string, value: string) => void;
  readonly readPendingSecret?: (handle: string) => string | undefined;
  readonly deletePendingSecret?: (handle: string) => void;
  readonly prunePendingSecrets?: (
    referencedHandles: ReadonlySet<string>,
    createdBeforeMs?: number,
  ) => void;
}
export interface BoundWorkerActionHost {
  readonly accountId: string;
  readonly scriptName: string;
  readonly workerId?: string;
  readonly files: ActionFileStore;
  readonly getToken: (options?: AccessTokenOptions) => Promise<string>;
  readonly getAuthority: () => Promise<string>;
  readonly getGrantedScopes?: () => Promise<readonly string[]>;
  readonly recordProvisionalVersion?: (
    provisionalVersionId: string,
    record: ProvisionalVersionRecord,
  ) => void;
  readonly deletePendingProvisionalVersion?: (provisionalVersionId: string) => void;
  readonly getProvisionalVersion?: (
    provisionalVersionId: string,
  ) => ProvisionalVersionRecord | undefined;
  readonly listResolvedProvisionalVersions?: () => ReadonlyMap<string, string>;
  readonly storePendingSecret?: (handle: string, value: string) => void;
  readonly readPendingSecret?: (handle: string) => string | undefined;
  readonly deletePendingSecret?: (handle: string) => void;
  readonly prunePendingSecrets?: (
    referencedHandles: ReadonlySet<string>,
    createdBeforeMs?: number,
  ) => void;
}
export function requireBoundHost(host: WorkerActionHost): BoundWorkerActionHost {
  if (!host.accountId || !host.getToken || !host.getAuthority) {
    throw new Error(
      `Cloudflare Worker "${host.scriptName}" has not been created yet; this operation becomes available after Worker creation is approved.`,
    );
  }
  return {
    accountId: host.accountId,
    scriptName: host.scriptName,
    ...(host.workerId !== undefined ? { workerId: host.workerId } : {}),
    files: host.files,
    getToken: host.getToken,
    getAuthority: host.getAuthority,
    ...(host.getGrantedScopes ? { getGrantedScopes: host.getGrantedScopes } : {}),
    ...(host.recordProvisionalVersion
      ? { recordProvisionalVersion: host.recordProvisionalVersion }
      : {}),
    ...(host.deletePendingProvisionalVersion
      ? { deletePendingProvisionalVersion: host.deletePendingProvisionalVersion }
      : {}),
    ...(host.getProvisionalVersion ? { getProvisionalVersion: host.getProvisionalVersion } : {}),
    ...(host.listResolvedProvisionalVersions
      ? { listResolvedProvisionalVersions: host.listResolvedProvisionalVersions }
      : {}),
    ...(host.storePendingSecret ? { storePendingSecret: host.storePendingSecret } : {}),
    ...(host.readPendingSecret ? { readPendingSecret: host.readPendingSecret } : {}),
    ...(host.deletePendingSecret ? { deletePendingSecret: host.deletePendingSecret } : {}),
    ...(host.prunePendingSecrets ? { prunePendingSecrets: host.prunePendingSecrets } : {}),
  };
}

/**
 * Durable receipt written after `applyCreation` creates a Worker on Cloudflare
 * so retries remain idempotent and bind the originating authority/fence.
 */
export interface CreatedWorkerReceipt {
  readonly userObjectId: string;
  readonly accountId: string;
  readonly scriptName: string;
  readonly authorityId: string;
  readonly creationFence: string;
  readonly workerId?: string;
}
/**
 * Validates whether a persisted `CreatedWorkerReceipt` can be idempotently
 * replayed for an `applyCreation` retry. Fails closed when a different
 * connection owner or target Cloudflare account attempts to claim the receipt.
 */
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

/**
 * Resolves the authority fence generation used when applying a queued action:
 * actions staged before `applyCreation` carry `receipt.creationFence` and are
 * bridged only when the bound owner, account, and current OAuth authority still
 * match the creation receipt.
 */
export function resolveCreatedWorkerActionFence(params: {
  readonly currentAuthority: string;
  readonly recordFenceGeneration: string | undefined;
  readonly receipt: CreatedWorkerReceipt | undefined;
  readonly userObjectId: string | undefined;
  readonly accountId: string | undefined;
}): string {
  return resolveCreationActionFence(params);
}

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
export const WORKER_SLICE = CF_SLICES["worker-script"];

// The verdicts live in the overlay, which is JSON and cannot hold comments, so
// each `false` names its opt-out rule (write-gatekeeper skill) here.
const UPLOAD_VERSION_POLICY = resolveActionPolicy("worker.version.upload");
const CREATE_WORKER_VERSION_POLICY = resolveActionPolicy("worker.resource.version.create");
// Rule 7: bindings and runtime settings change what the Worker may reach.
const UPLOAD_VERSION_CONFIG_POLICY = resolveActionPolicy("worker.version.upload_config");
// Rule 5: a deployment shifts live traffic.
const DEPLOY_VERSION_POLICY = resolveActionPolicy("worker.deployment.deploy");
// Rule 5: a rollback is a deployment too.
const ROLLBACK_DEPLOYMENT_POLICY = resolveActionPolicy("worker.deployment.rollback");
// Rule 5: this publishes the Worker on its public workers.dev hostname.
const SET_SUBDOMAIN_POLICY = resolveActionPolicy("worker.subdomain.update");
// Rule 5: Cloudflare applies a secret to the live deployment at once.
const PUT_SECRET_POLICY = resolveActionPolicy("worker.secret.put");
// Rule 1: deletes a secret, which cannot be read back to restore it.
const DELETE_SECRET_POLICY = resolveActionPolicy("worker.secret.delete");
// Rule 1: deletes the Worker.
const DELETE_SCRIPT_POLICY = resolveActionPolicy("worker.script.delete");
const DELETE_WORKER_RESOURCE_POLICY = resolveActionPolicy("worker.resource.delete");

export function workerClient(
  bound: BoundWorkerActionHost,
  options?: {
    readonly mode?: CloudflareClientMode;
    readonly suppressNotFoundWarn?: boolean;
    readonly maxResponseBytes?: number;
  },
) {
  return scopeTo(
    createCloudflareClient(
      bound.getToken,
      {
        slice: WORKER_SLICE,
        boundValues: {
          account_id: bound.accountId,
          script_name: bound.scriptName,
          worker_id: bound.workerId ?? bound.scriptName,
        },
      },
      {
        mode: options?.mode ?? "read",
        suppressNotFoundWarn: options?.suppressNotFoundWarn === true,
        ...(options?.maxResponseBytes !== undefined
          ? { maxResponseBytes: options.maxResponseBytes }
          : {}),
      },
    ),
    {
      "/accounts/{account_id}/workers/scripts/{script_name}": {
        account_id: bound.accountId,
        script_name: bound.scriptName,
      },
      "/accounts/{account_id}/workers/workers/{worker_id}": {
        account_id: bound.accountId,
        worker_id: bound.workerId ?? bound.scriptName,
      },
    },
  );
}
export function inferModuleContentType(mod: { filename: string; contentType?: string }): string {
  if (mod.contentType) return mod.contentType;
  const inferred = inferContentTypeFromFilename(mod.filename);
  return inferred === "application/octet-stream" ? "application/javascript+module" : inferred;
}

export function validateModuleFilename(raw: string): string {
  return validateUploadBlobPartFilename(raw, UPLOAD_MULTIPART_SPEC);
}

export function validateUploadVersionInput(
  input: UploadWorkerVersionInput,
): ValidatedUploadVersionInput {
  const mainModule = validateModuleFilename(input.mainModule);
  if (!Array.isArray(input.modules) || input.modules.length === 0) {
    throw new Error("Upload must include at least one module in `modules`.");
  }
  if (input.modules.length > MAX_UPLOAD_MODULES) {
    throw new Error(`Upload exceeds maximum module count (${MAX_UPLOAD_MODULES}).`);
  }

  const encoder = new TextEncoder();
  const seen = new Set<string>();
  let totalBytes = 0;
  let previewedBytes = 0;
  const modules: ValidatedUploadVersionInput["modules"] = [];

  for (const mod of input.modules) {
    const filename = validateModuleFilename(mod.filename);
    if (seen.has(filename)) {
      throw new Error(`Duplicate module filename "${filename}".`);
    }
    seen.add(filename);
    if (typeof mod.content !== "string") {
      throw new Error(`Module "${filename}" content must be a string.`);
    }
    const bytes = encoder.encode(mod.content);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_UPLOAD_TOTAL_BYTES) {
      throw new Error(
        `Total module payload exceeds ${Math.floor(MAX_UPLOAD_TOTAL_BYTES / (1024 * 1024))} MiB limit.`,
      );
    }
    const includePreview = computeUploadPreviewAllowance(
      bytes.byteLength,
      previewedBytes,
      UPLOAD_MULTIPART_SPEC,
    );
    if (includePreview) {
      previewedBytes += bytes.byteLength;
    }
    modules.push({
      filename,
      bytes,
      ...(mod.contentType ? { contentType: mod.contentType } : {}),
      ...(includePreview ? { preview: mod.content } : {}),
    });
  }
  if (!seen.has(mainModule)) {
    throw new Error(`mainModule "${mainModule}" was not found in modules.`);
  }

  const message = input.message?.trim() || undefined;
  if (message && message.length > 1000) {
    throw new Error("Version message must be 1000 characters or fewer.");
  }
  const tag = input.tag?.trim() || undefined;
  if (tag && tag.length > 64) {
    throw new Error("Version tag must be 64 characters or fewer.");
  }
  const alias = input.alias?.trim() || undefined;
  if (alias && alias.length > 63) {
    throw new Error("Version alias must be 63 characters or fewer.");
  }

  const compatibilityDate = input.compatibilityDate?.trim() || undefined;
  if (compatibilityDate && !COMPATIBILITY_DATE_PATTERN.test(compatibilityDate)) {
    throw new Error(
      `Invalid compatibilityDate "${compatibilityDate}". Expected YYYY-MM-DD format.`,
    );
  }
  let compatibilityFlags: string[] | undefined;
  if (input.compatibilityFlags !== undefined) {
    if (!Array.isArray(input.compatibilityFlags)) {
      throw new Error("compatibilityFlags must be an array of strings.");
    }
    compatibilityFlags = input.compatibilityFlags.map((flag) => {
      const trimmed = typeof flag === "string" ? flag.trim() : "";
      if (!trimmed) throw new Error("Compatibility flags must be non-empty strings.");
      return trimmed;
    });
  }
  const settings = validateUploadVersionSettingsInput(input.settings);
  const bindings = validateWorkerBindingInputs(input.bindings);
  return {
    mainModule,
    modules,
    ...(bindings !== undefined ? { bindings } : {}),
    keepBindings: input.keepBindings ?? true,
    ...(message ? { message } : {}),
    ...(tag ? { tag } : {}),
    ...(alias ? { alias } : {}),
    ...(compatibilityDate ? { compatibilityDate } : {}),
    ...(compatibilityFlags !== undefined ? { compatibilityFlags } : {}),
    ...(input.usageModel ? { usageModel: input.usageModel } : {}),
    ...(settings !== undefined ? { settings } : {}),
  };
}

const CREDENTIAL_SETTING_KEY_PATTERN =
  /^(?:jwt|key_base64|key_jwk|secret_text|secret|token|password|private_key|api_key|credentials?)$/i;

function assertNoCredentialSettingKeys(value: unknown, path: string): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      assertNoCredentialSettingKeys(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = `${path}.${k}`;
      if (CREDENTIAL_SETTING_KEY_PATTERN.test(k)) {
        throw new Error(
          `uploadVersion settings field "${nextPath}" appears to contain a secret or credential and cannot be passed through generic settings; use dedicated secret APIs instead.`,
        );
      }
      assertNoCredentialSettingKeys(v, nextPath);
    }
  }
}

export function validateUploadVersionSettingsInput(
  settings: UploadWorkerVersionInput["settings"],
): Record<string, WorkerJsonValue> | undefined {
  if (settings === undefined) return undefined;
  if (typeof settings !== "object" || settings === null || Array.isArray(settings)) {
    throw new Error("uploadVersion settings must be a plain JSON object.");
  }
  const topLevelManaged = new Set([
    ...WORKER_UPLOAD_FULL_REPLACE_SPEC.managedFields,
    "compatibility_date",
    "compatibility_flags",
    "usage_model",
  ]);
  const ignoredSet = new Set(WORKER_UPLOAD_FULL_REPLACE_SPEC.ignoredReadFields);
  const unreadableWriteSet = new Set(WORKER_UPLOAD_FULL_REPLACE_SPEC.unreadableWriteFields);
  const allowedSettingsSet = new Set(
    WORKER_UPLOAD_FULL_REPLACE_SPEC.autoCarryFields.filter((field) => !topLevelManaged.has(field)),
  );
  const out: Record<string, WorkerJsonValue> = {};
  for (const rawKey of Object.keys(settings).toSorted()) {
    const key = rawKey.trim();
    if (!key) {
      throw new Error("uploadVersion settings keys must be non-empty strings.");
    }
    const val = settings[rawKey];
    if (val === undefined) continue;
    if (topLevelManaged.has(key)) {
      throw new Error(
        `uploadVersion settings cannot override "${key}"; use the dedicated uploadVersion parameter instead.`,
      );
    }
    if (ignoredSet.has(key)) {
      throw new Error(
        `uploadVersion settings field "${key}" is read-only or Worker-level (not writable on version upload).`,
      );
    }
    if (unreadableWriteSet.has(key)) {
      throw new Error(
        `uploadVersion settings field "${key}" is write-only or non-round-trippable and cannot be passed through generic uploadVersion settings.`,
      );
    }
    if (CREDENTIAL_SETTING_KEY_PATTERN.test(key)) {
      throw new Error(
        `uploadVersion settings field "${key}" appears to contain a secret or credential and cannot be passed through generic settings; use dedicated secret APIs instead.`,
      );
    }
    if (!allowedSettingsSet.has(key)) {
      throw new Error(
        `uploadVersion settings field "${key}" is not a modeled round-trippable version setting (allowed: ${[...allowedSettingsSet].toSorted().join(", ")}).`,
      );
    }
    assertNoCredentialSettingKeys(val, key);
    out[key] = canonicalizeJsonValue(val) as WorkerJsonValue;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function requireBindingString(
  value: unknown,
  bindingName: string,
  field: string,
  allowEmpty = false,
): string {
  if (typeof value !== "string") {
    throw new Error(`Binding "${bindingName}" requires a string "${field}".`);
  }
  const normalized = allowEmpty ? value : value.trim();
  if (!allowEmpty && normalized.length === 0) {
    throw new Error(`Binding "${bindingName}" requires a non-empty "${field}".`);
  }
  return normalized;
}

function optionalBindingString(
  value: unknown,
  bindingName: string,
  field: string,
): string | undefined {
  if (value === undefined) return undefined;
  return requireBindingString(value, bindingName, field);
}

function optionalBindingStringArray(
  value: unknown,
  bindingName: string,
  field: string,
): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new Error(`Binding "${bindingName}" field "${field}" must be an array of strings.`);
  }
  return value.map((item, idx) => requireBindingString(item, bindingName, `${field}[${idx}]`));
}

function validateWorkerJsonValue(value: unknown, bindingName: string, depth = 0): WorkerJsonValue {
  if (depth > 32) {
    throw new Error(`Binding "${bindingName}" JSON value exceeds maximum nesting depth (32).`);
  }
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Binding "${bindingName}" JSON value cannot contain NaN or Infinity.`);
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => validateWorkerJsonValue(item, bindingName, depth + 1));
  }
  if (typeof value === "object") {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`Binding "${bindingName}" JSON value must contain only plain JSON objects.`);
    }
    const out: Record<string, WorkerJsonValue> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = validateWorkerJsonValue(v, bindingName, depth + 1);
    }
    return out;
  }
  throw new Error(
    `Binding "${bindingName}" requires a valid JSON value in "json" (found ${typeof value}).`,
  );
}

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
    const record = raw as unknown as Record<string, unknown>;
    const name = typeof record["name"] === "string" ? record["name"].trim() : "";
    if (!name) {
      throw new Error("Every Worker binding must specify a non-empty 'name'.");
    }
    if (seen.has(name)) {
      throw new Error(`Duplicate Worker binding name "${name}".`);
    }
    seen.add(name);

    const type = typeof record["type"] === "string" ? record["type"].trim() : "";
    if (type === "secret_text" || type === "secret_key") {
      throw new Error(
        `Binding "${name}" has secret type "${type}". Secret values must never be passed to uploadVersion; use putSecret({ name: "${name}", text: "..." }) instead.`,
      );
    }
    switch (type) {
      case "plain_text":
        out.push({
          name,
          type: "plain_text",
          text: requireBindingString(record["text"], name, "text", true),
        });
        break;
      case "json":
        if (!("json" in record) || record["json"] === undefined) {
          throw new Error(`Binding "${name}" of type "json" requires a "json" field.`);
        }
        out.push({
          name,
          type: "json",
          json: validateWorkerJsonValue(record["json"], name),
        });
        break;
      case "kv_namespace":
        out.push({
          name,
          type: "kv_namespace",
          namespace_id: requireBindingString(record["namespace_id"], name, "namespace_id"),
        });
        break;
      case "d1":
        out.push({
          name,
          type: "d1",
          id: requireBindingString(record["id"], name, "id"),
        });
        break;
      case "r2_bucket": {
        const jurisdiction = optionalBindingString(record["jurisdiction"], name, "jurisdiction");
        if (
          jurisdiction !== undefined &&
          jurisdiction !== "eu" &&
          jurisdiction !== "fedramp" &&
          jurisdiction !== "fedramp-high"
        ) {
          throw new Error(
            `Binding "${name}" R2 jurisdiction must be "eu", "fedramp", or "fedramp-high".`,
          );
        }
        out.push({
          name,
          type: "r2_bucket",
          bucket_name: requireBindingString(record["bucket_name"], name, "bucket_name"),
          ...(jurisdiction ? { jurisdiction } : {}),
        });
        break;
      }
      case "service": {
        const entrypoint = optionalBindingString(record["entrypoint"], name, "entrypoint");
        const environment = optionalBindingString(record["environment"], name, "environment");
        out.push({
          name,
          type: "service",
          service: requireBindingString(record["service"], name, "service"),
          ...(entrypoint ? { entrypoint } : {}),
          ...(environment ? { environment } : {}),
        });
        break;
      }
      case "durable_object_namespace": {
        const class_name = optionalBindingString(record["class_name"], name, "class_name");
        const namespace_id = optionalBindingString(record["namespace_id"], name, "namespace_id");
        const script_name = optionalBindingString(record["script_name"], name, "script_name");
        const environment = optionalBindingString(record["environment"], name, "environment");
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
        break;
      }
      case "queue":
        out.push({
          name,
          type: "queue",
          queue_name: requireBindingString(record["queue_name"], name, "queue_name"),
        });
        break;
      case "ai":
      case "images":
      case "browser":
      case "version_metadata":
      case "assets":
        out.push({ name, type });
        break;
      case "vectorize":
        out.push({
          name,
          type: "vectorize",
          index_name: requireBindingString(record["index_name"], name, "index_name"),
        });
        break;
      case "hyperdrive":
        out.push({
          name,
          type: "hyperdrive",
          id: requireBindingString(record["id"], name, "id"),
        });
        break;
      case "analytics_engine": {
        const dataset = optionalBindingString(record["dataset"], name, "dataset");
        out.push({
          name,
          type: "analytics_engine",
          ...(dataset ? { dataset } : {}),
        });
        break;
      }
      case "workflow": {
        const class_name = optionalBindingString(record["class_name"], name, "class_name");
        const script_name = optionalBindingString(record["script_name"], name, "script_name");
        out.push({
          name,
          type: "workflow",
          workflow_name: requireBindingString(record["workflow_name"], name, "workflow_name"),
          ...(class_name ? { class_name } : {}),
          ...(script_name ? { script_name } : {}),
        });
        break;
      }
      case "send_email": {
        const destination_address = optionalBindingString(
          record["destination_address"],
          name,
          "destination_address",
        );
        const allowed_destination_addresses = optionalBindingStringArray(
          record["allowed_destination_addresses"],
          name,
          "allowed_destination_addresses",
        );
        const allowed_sender_addresses = optionalBindingStringArray(
          record["allowed_sender_addresses"],
          name,
          "allowed_sender_addresses",
        );
        out.push({
          name,
          type: "send_email",
          ...(destination_address ? { destination_address } : {}),
          ...(allowed_destination_addresses ? { allowed_destination_addresses } : {}),
          ...(allowed_sender_addresses ? { allowed_sender_addresses } : {}),
        });
        break;
      }
      case "secrets_store_secret":
        out.push({
          name,
          type: "secrets_store_secret",
          store_id: requireBindingString(record["store_id"], name, "store_id"),
          secret_name: requireBindingString(record["secret_name"], name, "secret_name"),
        });
        break;
      case "mtls_certificate":
        out.push({
          name,
          type: "mtls_certificate",
          certificate_id: requireBindingString(record["certificate_id"], name, "certificate_id"),
        });
        break;
      case "pipelines":
        out.push({
          name,
          type: "pipelines",
          pipeline: requireBindingString(record["pipeline"], name, "pipeline"),
        });
        break;
      case "dispatch_namespace":
        out.push({
          name,
          type: "dispatch_namespace",
          namespace: requireBindingString(record["namespace"], name, "namespace"),
        });
        break;
      case "ratelimit": {
        const simple = record["simple"] as Record<string, unknown> | undefined;
        const limit = simple?.["limit"];
        const period = simple?.["period"];
        if (
          typeof simple !== "object" ||
          simple === null ||
          typeof limit !== "number" ||
          !Number.isFinite(limit) ||
          limit <= 0 ||
          typeof period !== "number" ||
          !Number.isFinite(period) ||
          period <= 0
        ) {
          throw new Error(
            `Binding "${name}" of type "ratelimit" requires positive numeric "simple.limit" and "simple.period".`,
          );
        }
        out.push({
          name,
          type: "ratelimit",
          namespace_id: requireBindingString(record["namespace_id"], name, "namespace_id"),
          simple: { limit, period },
        });
        break;
      }
      default:
        throw new Error(`Unsupported Worker binding type "${type || "(empty)"}" for "${name}".`);
    }
  }
  return out;
}

export function normalizeSetSubdomainInput(
  input: SetWorkerSubdomainInput,
): NormalizedSetSubdomainPayload {
  if (typeof input?.enabled !== "boolean") {
    throw new Error("setSubdomain requires a boolean 'enabled' field.");
  }
  if (input.previewsEnabled !== undefined && typeof input.previewsEnabled !== "boolean") {
    throw new Error("setSubdomain 'previewsEnabled' must be a boolean when provided.");
  }
  return {
    enabled: input.enabled,
    ...(input.previewsEnabled !== undefined ? { previewsEnabled: input.previewsEnabled } : {}),
  };
}
export function normalizeDeployVersionInput(
  input: DeployWorkerVersionInput,
): NormalizedDeployVersionPayload {
  if (!Array.isArray(input.versions) || input.versions.length === 0) {
    throw new Error("deployVersion requires at least one target version split.");
  }
  const seen = new Set<string>();
  let total = 0;
  const versions: WorkerDeploymentVersionSplit[] = [];

  for (const split of input.versions) {
    const versionId = split.versionId?.trim();
    if (!versionId) {
      throw new Error("Every deployment split must specify a non-empty versionId.");
    }
    if (seen.has(versionId)) {
      throw new Error(`Duplicate versionId "${versionId}" in deployment split.`);
    }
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

  const message = input.message?.trim() || undefined;
  if (message && message.length > 1000) {
    throw new Error("Deployment message must be 1000 characters or fewer.");
  }

  return {
    versions,
    ...(message ? { message } : {}),
  };
}

const inferModulePreviewSyntax = inferPreviewSyntaxFromFilename;

export type WorkerTaggedAction = TaggedAction<WorkerActionMap>;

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
export function releaseUploadModules(
  payload: NormalizedUploadVersionPayload,
  host: WorkerActionHost,
): void {
  for (const mod of payload.modules) {
    host.files.delete(mod.file);
  }
}
/** Converts any queued `ActionJournal` mutation into a pure `WorkerMutationDiffPatch`. */
export function queuedActionToDiffPatch(action: WorkerTaggedAction): WorkerMutationDiffPatch {
  switch (action.kind) {
    case "uploadVersion":
    case "uploadVersionConfig":
    case "uploadVersionAwaitDecision":
      return {
        kind: "uploadVersion",
        keepBindings: action.payload.keepBindings,
        ...(action.payload.bindings !== undefined
          ? {
              bindings: action.payload.bindings.map((b) => ({
                name: b.name,
                type: b.type,
              })),
            }
          : {}),
        ...(action.payload.compatibilityDate !== undefined
          ? { compatibilityDate: action.payload.compatibilityDate }
          : {}),
        ...(action.payload.compatibilityFlags !== undefined
          ? { compatibilityFlags: action.payload.compatibilityFlags }
          : {}),
        ...(action.payload.usageModel !== undefined
          ? { usageModel: action.payload.usageModel }
          : {}),
        ...(action.payload.settings !== undefined ? { settings: action.payload.settings } : {}),
        mainModule: action.payload.mainModule,
        modules: action.payload.modules.map((m) => m.filename),
        ...(action.payload.provisionalVersionId
          ? { provisionalVersionId: action.payload.provisionalVersionId }
          : {}),
        ...(action.payload.stagedVersionProjection
          ? { stagedVersionProjection: action.payload.stagedVersionProjection }
          : {}),
        ...(action.payload.message ? { message: action.payload.message } : {}),
        ...(action.payload.tag ? { tag: action.payload.tag } : {}),
        ...(action.payload.alias ? { alias: action.payload.alias } : {}),
      };
    case "deployVersion":
      return {
        kind: "deployVersion",
        versions: action.payload.versions.map((v) => ({
          versionId: v.versionId,
          percentage: v.percentage,
        })),
        ...(action.payload.message !== undefined ? { message: action.payload.message } : {}),
        ...(action.payload.targetVersionConfig !== undefined
          ? { targetVersionConfig: action.payload.targetVersionConfig }
          : {}),
      };
    case "rollbackDeployment":
      return {
        kind: "rollbackDeployment",
        versionId: action.payload.versionId,
        ...(action.payload.message !== undefined ? { message: action.payload.message } : {}),
        ...(action.payload.targetVersionConfig !== undefined
          ? { targetVersionConfig: action.payload.targetVersionConfig }
          : {}),
      };
    case "setSubdomain":
      return {
        kind: "setSubdomain",
        enabled: action.payload.enabled,
        ...(action.payload.previewsEnabled !== undefined
          ? { previewsEnabled: action.payload.previewsEnabled }
          : {}),
      };
    case "putSecret":
      return {
        kind: "putSecret",
        name: action.payload.name,
        ...(action.payload.provisionalDeploymentId !== undefined
          ? { provisionalDeploymentId: action.payload.provisionalDeploymentId }
          : {}),
      };
    case "deleteSecret":
      return {
        kind: "deleteSecret",
        name: action.payload.name,
        ...(action.payload.provisionalDeploymentId !== undefined
          ? { provisionalDeploymentId: action.payload.provisionalDeploymentId }
          : {}),
      };
    case "deleteScript":
      return {
        kind: "deleteScript",
      };
  }
}

type ExistingWorkerSettings = WorkersVersionItemFull["resources"] & Record<string, unknown>;

/**
 * Fetches the live `workers.dev` subdomain & preview URL availability for the bound Worker,
 * combining `/workers/scripts/{script_name}/subdomain` with `/workers/workers/{worker_id}` so
 * 0-version Workers (which 404 on `/scripts/{script_name}/subdomain`) and public `url` /
 * `preview_url_suffix` fields are accurately reported.
 */
/**
 * Verifies the bound Worker still exists with its pinned immutable `workerId` and `scriptName`.
 * Fails closed with `ActionApplyError` when a pinned Worker was deleted or replaced by a
 * different Worker reusing the same name.
 */
export async function verifyPinnedWorkerIdentity(bound: BoundWorkerActionHost): Promise<{
  readonly id?: string;
  readonly name?: string;
  readonly subdomain?: {
    readonly enabled?: boolean;
    readonly previews_enabled?: boolean;
    readonly url?: string;
    readonly preview_url_suffix?: string;
  };
} | null> {
  const client = workerClient(bound, { suppressNotFoundWarn: true });
  const rawWorkerResp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/workers/{worker_id}"),
  );
  const rawWorker = rawWorkerResp?.result ?? null;
  if (bound.workerId) {
    if (!rawWorker) {
      throw new ActionApplyError(
        `Cloudflare Worker "${bound.scriptName}" (${bound.workerId}) no longer exists or was deleted.`,
      );
    }
    if (
      rawWorker.id !== bound.workerId ||
      (rawWorker.name !== undefined && rawWorker.name !== bound.scriptName)
    ) {
      throw new ActionApplyError(
        `Cloudflare Worker identity mismatch: expected "${bound.scriptName}" (${bound.workerId}), got "${String(rawWorker.name ?? "")}" (${String(rawWorker.id ?? "")}).`,
      );
    }
  }
  return rawWorker as {
    readonly id?: string;
    readonly name?: string;
    readonly subdomain?: {
      readonly enabled?: boolean;
      readonly previews_enabled?: boolean;
      readonly url?: string;
      readonly preview_url_suffix?: string;
    };
  } | null;
}

export async function fetchWorkerSubdomainSnapshot(
  bound: BoundWorkerActionHost,
  options?: { readonly allowNotFound?: boolean },
): Promise<WorkerSubdomainSnapshot> {
  const client = workerClient(bound, { suppressNotFoundWarn: true });
  const [rawSubdomainResp, rawWorker] = await Promise.all([
    orNullOnNotFound(() =>
      client.get("/accounts/{account_id}/workers/scripts/{script_name}/subdomain"),
    ),
    verifyPinnedWorkerIdentity(bound),
  ]);
  const rawSubdomain = rawSubdomainResp?.result ?? null;
  if (rawSubdomain === null && rawWorker === null && !options?.allowNotFound) {
    await workerClient(bound).get("/accounts/{account_id}/workers/workers/{worker_id}");
  }
  const workerSubdomain = rawWorker?.subdomain;
  const hasKnownSubdomainState = rawSubdomain !== null || workerSubdomain !== undefined;
  const enabled =
    rawSubdomain !== null
      ? Boolean(rawSubdomain.enabled)
      : Boolean(workerSubdomain?.enabled);
  const previewsEnabled =
    typeof rawSubdomain?.previews_enabled === "boolean"
      ? rawSubdomain.previews_enabled
      : typeof workerSubdomain?.previews_enabled === "boolean"
        ? workerSubdomain.previews_enabled
        : undefined;
  const url =
    typeof workerSubdomain?.url === "string" && workerSubdomain.url.length > 0
      ? workerSubdomain.url
      : undefined;
  const previewUrlSuffix =
    typeof workerSubdomain?.preview_url_suffix === "string" &&
    workerSubdomain.preview_url_suffix.length > 0
      ? workerSubdomain.preview_url_suffix
      : undefined;
  return {
    enabled,
    ...(previewsEnabled !== undefined ? { previewsEnabled } : {}),
    ...(!hasKnownSubdomainState ? { previewsEnabledIndeterminate: true } : {}),
    ...(url ? { url } : {}),
    ...(previewUrlSuffix ? { previewUrlSuffix } : {}),
  };
}

function parseTargetVersionMetadata(
  versionId: string,
  raw: WorkersVersion | WorkersVersionItemFull,
): WorkerStagedVersionSnapshot {
  // Shape A: WorkersVersion from GET /workers/workers/{worker_id}/versions/{version_id}
  if (!("resources" in raw)) {
    const ver = raw as WorkersVersion;
    const bindings: WorkerBindingSnapshot[] = Array.isArray(ver.bindings)
      ? ver.bindings.flatMap((b) =>
          typeof b?.name === "string"
            ? [{ name: b.name, type: typeof b.type === "string" ? b.type : "unknown" }]
            : [],
        )
      : [];
    // Project only the auto-carry configuration fields common to WorkersVersion and
    // /settings so version-only fields (id, number, created_on) and write-only fields
    // (assets, containers, env, exports, migrations) never leak into liveSettings or
    // unmodeledLiveFields.
    const projectedConfig: Record<string, unknown> = {};
    const rawVer = ver as unknown as Record<string, unknown>;
    for (const key of WORKER_UPLOAD_FULL_REPLACE_SPEC.autoCarryFields) {
      if (rawVer[key] !== undefined) {
        projectedConfig[key] = rawVer[key];
      }
    }
    const extracted = extractLiveFullReplaceSettings(
      projectedConfig,
      WORKER_UPLOAD_FULL_REPLACE_SPEC,
    );
    const compatibilityDate =
      typeof ver.compatibility_date === "string"
        ? ver.compatibility_date
        : typeof extracted.liveSettings.compatibility_date === "string"
          ? extracted.liveSettings.compatibility_date
          : undefined;
    const compatibilityFlags = Array.isArray(ver.compatibility_flags)
      ? ver.compatibility_flags.filter((f): f is string => typeof f === "string")
      : Array.isArray(extracted.liveSettings.compatibility_flags)
        ? (extracted.liveSettings.compatibility_flags as string[])
        : undefined;
    const usageModel =
      typeof ver.usage_model === "string"
        ? ver.usage_model
        : typeof extracted.liveSettings.usage_model === "string"
          ? extracted.liveSettings.usage_model
          : undefined;
    const settings: Record<string, unknown> = { ...extracted.liveSettings };
    if (compatibilityDate !== undefined) settings.compatibility_date = compatibilityDate;
    if (compatibilityFlags !== undefined) settings.compatibility_flags = compatibilityFlags;
    if (usageModel !== undefined) settings.usage_model = usageModel;
    const modules = Array.isArray(ver.modules)
      ? ver.modules
          .map((m) => (typeof m?.name === "string" ? m.name : undefined))
          .filter((n): n is string => n !== undefined)
      : undefined;
    return {
      versionId: typeof ver.id === "string" ? ver.id : versionId,
      number: typeof ver.number === "number" ? ver.number : 0,
      bindings,
      ...(compatibilityDate !== undefined ? { compatibilityDate } : {}),
      ...(compatibilityFlags !== undefined ? { compatibilityFlags } : {}),
      ...(usageModel !== undefined ? { usageModel } : {}),
      ...(Object.keys(settings).length > 0 ? { settings } : {}),
      ...(typeof ver.main_module === "string" ? { mainModule: ver.main_module } : {}),
      ...(modules && modules.length > 0 ? { modules } : {}),
    };
  }
  // Shape B: WorkersVersionItemFull from GET /workers/scripts/{script_name}/versions/{version_id}
  const full = raw as WorkersVersionItemFull;
  const res = full.resources;
  const bindings: WorkerBindingSnapshot[] = Array.isArray(res?.bindings)
    ? res.bindings.flatMap((b) =>
        typeof b?.name === "string"
          ? [{ name: b.name, type: typeof b.type === "string" ? b.type : "unknown" }]
          : [],
      )
    : [];
  const rt = res?.script_runtime;
  const compatibilityDate =
    typeof rt?.compatibility_date === "string" ? rt.compatibility_date : undefined;
  const compatibilityFlags = Array.isArray(rt?.compatibility_flags)
    ? rt.compatibility_flags.filter((f): f is string => typeof f === "string")
    : undefined;
  const usageModel = typeof rt?.usage_model === "string" ? rt.usage_model : undefined;
  const settings: Record<string, unknown> = {};
  if (compatibilityDate !== undefined) settings.compatibility_date = compatibilityDate;
  if (compatibilityFlags !== undefined) settings.compatibility_flags = compatibilityFlags;
  if (usageModel !== undefined) settings.usage_model = usageModel;
  if (rt?.limits && typeof rt.limits === "object") settings.limits = rt.limits;
  return {
    versionId: typeof full.id === "string" ? full.id : versionId,
    number: typeof full.number === "number" ? full.number : 0,
    bindings,
    ...(compatibilityDate !== undefined ? { compatibilityDate } : {}),
    ...(compatibilityFlags !== undefined ? { compatibilityFlags } : {}),
    ...(usageModel !== undefined ? { usageModel } : {}),
    ...(Object.keys(settings).length > 0 ? { settings } : {}),
  };
}

/**
 * Fetches safe metadata (bindings without secret values, compatibility settings, runtime
 * limits/placement) for a target Worker version so 100% deploy/rollback staging simulates
 * the target version's real configuration rather than keeping the previously active config.
 */
export async function fetchTargetVersionConfig(
  bound: BoundWorkerActionHost,
  versionId: string,
): Promise<WorkerStagedVersionSnapshot | undefined> {
  const client = workerClient(bound, { suppressNotFoundWarn: true });
  const modernResp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
      path: { version_id: versionId },
    }),
  );
  const modern = modernResp?.result ?? null;
  if (modern !== null) {
    return parseTargetVersionMetadata(versionId, modern);
  }
  const legacyResp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", {
      path: { version_id: versionId },
    }),
  );
  const legacy = legacyResp?.result ?? null;
  if (legacy !== null) {
    return parseTargetVersionMetadata(versionId, legacy);
  }
  return undefined;
}

/**
 * Fetches the live Worker snapshot (`/settings` + `/secrets`, plus `/deployments` when
 * `includeDeployments` is true and subdomain state when `includeSubdomain` is true) for
 * state-diff computation and pre-apply optimistic lock verification.
 * Gracefully handles newly created 0-version Workers whose legacy script endpoints return 404.
 * Secret values are NEVER fetched or included.
 */
function pickLatestVersionId(
  items: readonly { readonly id?: string; readonly number?: number }[],
): string | null {
  let bestId: string | null = null;
  let bestNumber = -1;
  for (const item of items) {
    if (typeof item?.id !== "string" || item.id.length === 0) continue;
    if (typeof item.number === "number") {
      if (item.number > bestNumber || bestId === null) {
        bestNumber = item.number;
        bestId = item.id;
      }
    } else if (bestId === null) {
      bestId = item.id;
    }
  }
  return bestId;
}

/**
 * Fetches the most recently created version ID for the bound Worker (`null` when confirmed
 * empty / 0-version Worker). Tries the legacy script versions list first and falls back to
 * the modern Worker versions list on 404. Never swallows non-404 errors.
 */
export async function fetchLatestWorkerVersionId(
  bound: BoundWorkerActionHost,
): Promise<string | null> {
  const client = workerClient(bound, { suppressNotFoundWarn: true });
  const legacyResp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", {
      query: { page: 1, per_page: 1 },
    }),
  );
  if (legacyResp !== null) {
    const items = Array.isArray(legacyResp.result?.items) ? legacyResp.result.items : [];
    return pickLatestVersionId(items);
  }
  const modernResp = await orNullOnNotFound(() =>
    client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
      query: { page: 1, per_page: 1 },
    }),
  );
  if (modernResp !== null) {
    const items = Array.isArray(modernResp.result) ? modernResp.result : [];
    return pickLatestVersionId(items);
  }
  return null;
}

export function buildResolvedProvisionalVersionSnapshot(
  versionId: string,
  rec: ProvisionalVersionRecord,
  options?: {
    readonly fallbackBindings?: readonly WorkerBindingSnapshot[];
    readonly extraSecrets?: Iterable<string>;
    readonly defaultUsageModel?: string;
    readonly fallbackUnmodeledLiveFields?: Record<string, unknown>;
  },
): WorkerStagedVersionSnapshot | undefined {
  if (
    rec.status !== "resolved" ||
    (rec.resolvedLiveSettings === undefined && rec.resolvedBindings === undefined)
  ) {
    return undefined;
  }
  const recBindings = rec.resolvedBindings ?? options?.fallbackBindings ?? [];
  const recSecrets = [
    ...new Set([
      ...recBindings.filter((b) => isSecretBindingType(b.type)).map((b) => b.name),
      ...(options?.extraSecrets ?? []),
    ]),
  ].toSorted((a, b) => a.localeCompare(b));
  const recExtracted = rec.resolvedLiveSettings
    ? extractLiveFullReplaceSettings(rec.resolvedLiveSettings, WORKER_UPLOAD_FULL_REPLACE_SPEC)
    : undefined;
  const recCompatDate =
    typeof recExtracted?.liveSettings.compatibility_date === "string"
      ? recExtracted.liveSettings.compatibility_date
      : rec.initialCompatibilityDate;
  const recCompatFlags = Array.isArray(recExtracted?.liveSettings.compatibility_flags)
    ? (recExtracted.liveSettings.compatibility_flags as string[])
    : rec.initialCompatibilityFlags;
  const recUsageModel =
    typeof recExtracted?.liveSettings.usage_model === "string"
      ? recExtracted.liveSettings.usage_model
      : (rec.initialUsageModel ?? options?.defaultUsageModel);
  const recSettings: Record<string, unknown> = {
    ...recExtracted?.liveSettings,
    ...(recUsageModel !== undefined && recExtracted?.liveSettings.usage_model === undefined
      ? { usage_model: recUsageModel }
      : {}),
  };
  const unmodeled =
    recExtracted && Object.keys(recExtracted.unmodeledLiveFields).length > 0
      ? recExtracted.unmodeledLiveFields
      : options?.fallbackUnmodeledLiveFields;
  return {
    versionId,
    number: 0,
    bindings: recBindings,
    secrets: recSecrets,
    ...(recCompatDate !== undefined ? { compatibilityDate: recCompatDate } : {}),
    ...(recCompatFlags !== undefined ? { compatibilityFlags: recCompatFlags } : {}),
    ...(recUsageModel !== undefined ? { usageModel: recUsageModel } : {}),
    ...(Object.keys(recSettings).length > 0 ? { settings: recSettings } : {}),
    ...(unmodeled && Object.keys(unmodeled).length > 0 ? { unmodeledLiveFields: unmodeled } : {}),
  };
}

export async function fetchWorkerLiveSnapshotWithSettings(
  bound: BoundWorkerActionHost,
  options?: {
    readonly includeDeployments?: boolean;
    readonly includeSubdomain?: boolean;
    readonly includeLatestVersion?: boolean;
    readonly includeLatestVersionConfig?: boolean;
    readonly authorizeLatestVersionConfigRead?: (versionId: string) => Promise<void>;
  },
): Promise<{
  readonly snapshot: WorkerLiveSnapshot;
  readonly rawSettings: ExistingWorkerSettings | null;
  readonly latestVersionConfigUnresolved?: boolean;
}> {
  const includeDeployments = options?.includeDeployments ?? true;
  const includeSubdomain = options?.includeSubdomain ?? false;
  const includeLatestVersion = options?.includeLatestVersion ?? false;
  const includeLatestVersionConfig = options?.includeLatestVersionConfig ?? false;
  const shouldFetchDeployments =
    includeDeployments || (includeLatestVersion && includeLatestVersionConfig);
  const client = workerClient(bound, { suppressNotFoundWarn: true });
  const [
    rawWorker,
    rawSettingsResp,
    rawSecretsResp,
    rawDeploymentsResp,
    subdomain,
    latestVersionId,
  ] = await Promise.all([
    bound.workerId ? verifyPinnedWorkerIdentity(bound) : Promise.resolve(null),
    orNullOnNotFound(() =>
      client.get("/accounts/{account_id}/workers/scripts/{script_name}/settings"),
    ),
    orNullOnNotFound(() =>
      client.get("/accounts/{account_id}/workers/scripts/{script_name}/secrets"),
    ),
    shouldFetchDeployments
      ? orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments"),
        )
      : Promise.resolve(null),
    includeSubdomain
      ? fetchWorkerSubdomainSnapshot(bound, { allowNotFound: true })
      : Promise.resolve(undefined),
    includeLatestVersion ? fetchLatestWorkerVersionId(bound) : Promise.resolve(undefined),
  ]);
  const rawSettings: ExistingWorkerSettings | null = rawSettingsResp?.result ?? null;
  const rawSecrets = rawSecretsResp?.result ?? null;
  const rawDeployments = rawDeploymentsResp?.result ?? null;
  const bindings: WorkerBindingSnapshot[] = Array.isArray(rawSettings?.bindings)
    ? rawSettings.bindings.flatMap((b) =>
        typeof b?.name === "string"
          ? [{ name: b.name, type: typeof b.type === "string" ? b.type : "unknown" }]
          : [],
      )
    : [];
  const rawSecretItems = Array.isArray(rawSecrets) ? rawSecrets : [];
  const secretSet = new Set<string>();
  for (const item of rawSecretItems) {
    if (typeof item?.name === "string" && item.name.length > 0) {
      secretSet.add(item.name);
    }
  }
  for (const binding of bindings) {
    if (isSecretBindingType(binding.type) && binding.name.length > 0) {
      secretSet.add(binding.name);
    }
  }

  const deploymentList = Array.isArray(rawDeployments?.deployments)
    ? rawDeployments.deployments
    : [];
  const latestDeployment = deploymentList[0];
  const activeDeploymentId =
    typeof latestDeployment?.id === "string" && latestDeployment.id.length > 0
      ? latestDeployment.id
      : undefined;
  const latestVersions = Array.isArray(latestDeployment?.versions) ? latestDeployment.versions : [];
  const activeDeployment: WorkerDeploymentSplitSnapshot[] = latestVersions
    .filter(
      (v): v is { version_id: string; percentage: number } =>
        typeof v?.version_id === "string" && typeof v?.percentage === "number",
    )
    .map((v) => ({ versionId: v.version_id, percentage: v.percentage }));

  const extractedFullReplace = extractLiveFullReplaceSettings(
    rawSettings,
    WORKER_UPLOAD_FULL_REPLACE_SPEC,
  );
  const constCompatibilityDate =
    typeof extractedFullReplace.liveSettings.compatibility_date === "string"
      ? extractedFullReplace.liveSettings.compatibility_date
      : typeof rawSettings?.compatibility_date === "string" &&
          rawSettings.compatibility_date.length > 0
        ? rawSettings.compatibility_date
        : undefined;
  const compatibilityFlags = Array.isArray(extractedFullReplace.liveSettings.compatibility_flags)
    ? (extractedFullReplace.liveSettings.compatibility_flags as string[])
    : Array.isArray(rawSettings?.compatibility_flags)
      ? rawSettings.compatibility_flags.filter(
          (f): f is string => typeof f === "string" && f.length > 0,
        )
      : undefined;
  const usageModel =
    typeof extractedFullReplace.liveSettings.usage_model === "string"
      ? extractedFullReplace.liveSettings.usage_model
      : typeof rawSettings?.usage_model === "string" && rawSettings.usage_model.length > 0
        ? rawSettings.usage_model
        : undefined;
  const resolvedWorkerId = rawWorker?.id ?? bound.workerId;
  const resolvedLatestRec = includeLatestVersion
    ? findResolvedLatestVersionRecord(bound, latestVersionId)
    : undefined;
  let latestResolvedVersion: WorkerStagedVersionSnapshot | undefined;
  let latestVersionConfigUnresolved = false;
  if (resolvedLatestRec && typeof latestVersionId === "string" && latestVersionId.length > 0) {
    latestResolvedVersion = buildResolvedProvisionalVersionSnapshot(
      latestVersionId,
      resolvedLatestRec,
      {
        fallbackBindings: bindings,
        extraSecrets: secretSet,
        ...(resolvedLatestRec.wasZeroVersionWorker && usageModel === "standard"
          ? { defaultUsageModel: "standard" }
          : {}),
        fallbackUnmodeledLiveFields: extractedFullReplace.unmodeledLiveFields,
      },
    );
  }
  if (
    includeLatestVersion &&
    includeLatestVersionConfig &&
    typeof latestVersionId === "string" &&
    latestVersionId.length > 0
  ) {
    // When latestVersionId is not confirmed to be the sole 100%-deployed version represented
    // by `/settings` (e.g. an out-of-band undeployed upload, split deployment, or 0-deployment
    // Worker), authorize version-content access before using or fetching its config so
    // uploadVersion never discloses undeployed version details to metadata-only observers.
    const latestIsSoleDeployedVersion =
      rawSettings !== null &&
      activeDeployment.length === 1 &&
      activeDeployment[0]!.versionId === latestVersionId &&
      activeDeployment[0]!.percentage === 100;
    if (!latestIsSoleDeployedVersion) {
      await options?.authorizeLatestVersionConfigRead?.(latestVersionId);
      if (!latestResolvedVersion) {
        const fetchedLatestConfig = await fetchTargetVersionConfig(bound, latestVersionId);
        if (fetchedLatestConfig) {
          latestResolvedVersion = fetchedLatestConfig;
        } else {
          latestVersionConfigUnresolved = true;
        }
      }
    }
  }
  const snapshot: WorkerLiveSnapshot = {
    accountId: bound.accountId,
    scriptName: bound.scriptName,
    ...(resolvedWorkerId !== undefined ? { workerId: resolvedWorkerId } : {}),
    resourceId: workerScriptSubresourceId(bound.accountId, resolvedWorkerId ?? bound.scriptName),
    bindings,
    secrets: [...secretSet].toSorted((a, b) => a.localeCompare(b)),
    ...(constCompatibilityDate !== undefined ? { compatibilityDate: constCompatibilityDate } : {}),
    ...(compatibilityFlags !== undefined ? { compatibilityFlags } : {}),
    ...(usageModel !== undefined ? { usageModel } : {}),
    ...(Object.keys(extractedFullReplace.liveSettings).length > 0
      ? { liveSettings: extractedFullReplace.liveSettings }
      : {}),
    ...(Object.keys(extractedFullReplace.unmodeledLiveFields).length > 0
      ? { unmodeledLiveFields: extractedFullReplace.unmodeledLiveFields }
      : {}),
    ...(includeDeployments && activeDeploymentId !== undefined ? { activeDeploymentId } : {}),
    ...(includeDeployments ? { activeDeployment } : {}),
    ...(includeLatestVersion ? { latestVersionId: latestVersionId ?? null } : {}),
    ...(latestResolvedVersion ? { latestResolvedVersion } : {}),
    ...(includeSubdomain && subdomain !== undefined ? { subdomain } : {}),
  };
  return {
    snapshot,
    rawSettings,
    ...(latestVersionConfigUnresolved ? { latestVersionConfigUnresolved: true } : {}),
  };
}

/**
 * Looks up the resolved provisional version record matching the provider's latest
 * version ID so staging, auto-approval, and apply all inherit from the same pinned config.
 */
function findResolvedLatestVersionRecord(
  bound: BoundWorkerActionHost,
  latestVersionId: string | null | undefined,
): ProvisionalVersionRecord | undefined {
  if (typeof latestVersionId !== "string" || latestVersionId.length === 0) return undefined;
  const resolvedMap = bound.listResolvedProvisionalVersions?.();
  if (!resolvedMap) return undefined;
  for (const [provId, realId] of resolvedMap.entries()) {
    if (realId === latestVersionId) {
      return bound.getProvisionalVersion?.(provId);
    }
  }
  return undefined;
}

/**
 * Builds equivalent live Worker snapshots accounting for provisional version IDs (`prov:ver:...`)
 * resolved earlier in the same approved batch (including 0-version Worker initial upload defaults
 * and post-secret deployment revisions).
 */
export function buildCloudflareResolvedEquivalentSnapshots(
  bound: BoundWorkerActionHost,
  liveSnapshot: WorkerLiveSnapshot,
): WorkerLiveSnapshot[] {
  const resolvedMap = bound.listResolvedProvisionalVersions?.();
  const reverseVersionMap = new Map<string, string>();
  const reverseDeploymentMap = new Map<string, string>();
  if (resolvedMap) {
    for (const [provId, realId] of resolvedMap.entries()) {
      reverseVersionMap.set(realId, provId);
      const rec = bound.getProvisionalVersion?.(provId);
      if (rec?.realDeploymentId) {
        reverseDeploymentMap.set(rec.realDeploymentId, provId);
      }
    }
  }
  const candidates: WorkerLiveSnapshot[] = [liveSnapshot];
  // Build per-split real/provisional combinations so deployments that mix an older real
  // version ID with a newly resolved provisional version ID match their staged snapshot.
  const baseSplits = liveSnapshot.activeDeployment;
  const splitVariants: (
    | readonly { readonly versionId: string; readonly percentage: number }[]
    | undefined
  )[] = [baseSplits];
  if (reverseVersionMap.size > 0 && baseSplits && baseSplits.length > 0) {
    const mappableIndices: number[] = [];
    for (let i = 0; i < baseSplits.length; i++) {
      const split = baseSplits[i]!;
      const mapped = reverseVersionMap.get(split.versionId);
      if (mapped !== undefined && mapped !== split.versionId) {
        mappableIndices.push(i);
      }
    }
    if (mappableIndices.length > 0 && mappableIndices.length <= 6) {
      const combos = 1 << mappableIndices.length;
      for (let mask = 1; mask < combos; mask++) {
        const nextSplits = baseSplits.map((split) => ({ ...split }));
        for (let bit = 0; bit < mappableIndices.length; bit++) {
          if ((mask & (1 << bit)) !== 0) {
            const idx = mappableIndices[bit]!;
            const orig = baseSplits[idx]!;
            const mapped = reverseVersionMap.get(orig.versionId)!;
            nextSplits[idx] = { ...orig, versionId: mapped };
          }
        }
        splitVariants.push(nextSplits);
      }
    }
  }
  const depIdVariants: (string | undefined)[] = [liveSnapshot.activeDeploymentId];
  if (reverseDeploymentMap.size > 0 && liveSnapshot.activeDeploymentId) {
    const mappedDepId = reverseDeploymentMap.get(liveSnapshot.activeDeploymentId);
    if (mappedDepId !== undefined && mappedDepId !== liveSnapshot.activeDeploymentId) {
      depIdVariants.push(mappedDepId);
    }
  }
  // Staged deployVersion/rollbackDeployment patches clear activeDeploymentId because
  // Cloudflare assigns the new deployment UUID only at apply time.
  if (liveSnapshot.activeDeploymentId !== undefined) {
    depIdVariants.push(undefined);
  }
  const latestVersionVariants: (string | null | undefined)[] = [liveSnapshot.latestVersionId];
  if (
    reverseVersionMap.size > 0 &&
    typeof liveSnapshot.latestVersionId === "string" &&
    reverseVersionMap.has(liveSnapshot.latestVersionId)
  ) {
    const mappedLatestId = reverseVersionMap.get(liveSnapshot.latestVersionId)!;
    if (mappedLatestId !== liveSnapshot.latestVersionId) {
      latestVersionVariants.push(mappedLatestId);
    }
  }
  for (const activeDeployment of splitVariants) {
    for (const activeDeploymentId of depIdVariants) {
      for (const latestVersionId of latestVersionVariants) {
        if (
          activeDeployment === liveSnapshot.activeDeployment &&
          activeDeploymentId === liveSnapshot.activeDeploymentId &&
          latestVersionId === liveSnapshot.latestVersionId
        ) {
          continue;
        }
        candidates.push({
          ...liveSnapshot,
          ...(activeDeployment !== undefined ? { activeDeployment } : {}),
          activeDeploymentId,
          ...(latestVersionId !== undefined ? { latestVersionId } : {}),
        });
      }
    }
  }
  // Keep the most-normalized variant for 0-version pre-first-upload checks below.
  const mappedLatestId =
    typeof liveSnapshot.latestVersionId === "string" &&
    reverseVersionMap.has(liveSnapshot.latestVersionId)
      ? reverseVersionMap.get(liveSnapshot.latestVersionId)
      : undefined;
  const depNormalized: WorkerLiveSnapshot = {
    ...liveSnapshot,
    ...(splitVariants.length > 1
      ? { activeDeployment: splitVariants[splitVariants.length - 1] }
      : {}),
    ...(liveSnapshot.activeDeploymentId !== undefined &&
    reverseDeploymentMap.has(liveSnapshot.activeDeploymentId)
      ? { activeDeploymentId: reverseDeploymentMap.get(liveSnapshot.activeDeploymentId) }
      : {}),
    ...(mappedLatestId !== undefined ? { latestVersionId: mappedLatestId } : {}),
  };
  const deploymentNormalized: WorkerLiveSnapshot = depNormalized;
  if (!resolvedMap || resolvedMap.size === 0) return candidates;
  let matchedZeroVersionPredecessor = false;
  for (const [provId, realId] of resolvedMap.entries()) {
    const rec = bound.getProvisionalVersion?.(provId);
    if (!rec?.wasZeroVersionWorker) continue;
    // Only normalize 0-version first-upload defaults when the live Worker's latest
    // version (or sole active deployment when latestVersionId was not fetched) is this
    // exact approved 0-version upload, so an out-of-band upload always trips the guard.
    if (liveSnapshot.latestVersionId !== undefined) {
      if (liveSnapshot.latestVersionId !== realId) continue;
    } else if (
      liveSnapshot.activeDeployment !== undefined &&
      liveSnapshot.activeDeployment.length > 0 &&
      !liveSnapshot.activeDeployment.every((split) => split.versionId === realId)
    ) {
      continue;
    }
    matchedZeroVersionPredecessor = true;
    const matchesCompatDate =
      (deploymentNormalized.compatibilityDate ?? undefined) ===
        (rec.initialCompatibilityDate ?? undefined) ||
      (rec.initialCompatibilityDate === undefined &&
        deploymentNormalized.compatibilityDate === DEFAULT_WORKER_COMPATIBILITY_DATE);
    const liveFlags = [...(deploymentNormalized.compatibilityFlags ?? [])].toSorted().join(",");
    const recFlags = [...(rec.initialCompatibilityFlags ?? [])].toSorted().join(",");
    const matchesUsageModel =
      (deploymentNormalized.usageModel ?? "standard") === (rec.initialUsageModel ?? "standard");
    const expectedExtraSettings = extractExtraRuntimeSettings(rec.initialLiveSettings);
    const liveExtraSettings = extractExtraRuntimeSettings(deploymentNormalized.liveSettings);
    const matchesExtraSettings = areJsonValuesEqual(liveExtraSettings, expectedExtraSettings);
    const expectedBindings = [...(rec.initialBindings ?? [])]
      .map((b) => `${b.name}:${b.type}`)
      .toSorted()
      .join(",");
    const actualBindings = [...deploymentNormalized.bindings]
      .filter((b) => !isSecretBindingType(b.type))
      .map((b) => `${b.name}:${b.type}`)
      .toSorted()
      .join(",");
    if (
      matchesCompatDate &&
      liveFlags === recFlags &&
      matchesUsageModel &&
      matchesExtraSettings &&
      actualBindings === expectedBindings
    ) {
      const preFirstUploadSnapshot: WorkerLiveSnapshot = {
        accountId: deploymentNormalized.accountId,
        scriptName: deploymentNormalized.scriptName,
        ...(deploymentNormalized.workerId !== undefined
          ? { workerId: deploymentNormalized.workerId }
          : {}),
        resourceId: deploymentNormalized.resourceId,
        bindings: [],
        secrets: deploymentNormalized.secrets,
        ...(deploymentNormalized.activeDeployment !== undefined
          ? { activeDeployment: deploymentNormalized.activeDeployment }
          : {}),
        ...(deploymentNormalized.latestVersionId !== undefined
          ? { latestVersionId: deploymentNormalized.latestVersionId }
          : {}),
        ...(deploymentNormalized.subdomain !== undefined
          ? { subdomain: deploymentNormalized.subdomain }
          : {}),
      };
      candidates.push(preFirstUploadSnapshot);
      break;
    }
  }

  if (matchedZeroVersionPredecessor) {
    const postFirstDeployCandidates: WorkerLiveSnapshot[] = [];
    if (deploymentNormalized.compatibilityDate === DEFAULT_WORKER_COMPATIBILITY_DATE) {
      postFirstDeployCandidates.push({ ...deploymentNormalized, compatibilityDate: undefined });
    }
    if (deploymentNormalized.usageModel === "standard") {
      postFirstDeployCandidates.push({ ...deploymentNormalized, usageModel: undefined });
    }
    if (
      deploymentNormalized.compatibilityDate === DEFAULT_WORKER_COMPATIBILITY_DATE &&
      deploymentNormalized.usageModel === "standard"
    ) {
      postFirstDeployCandidates.push({
        ...deploymentNormalized,
        compatibilityDate: undefined,
        usageModel: undefined,
      });
    }
    for (const candidate of postFirstDeployCandidates) {
      candidates.push(candidate);
      if (candidate.activeDeploymentId !== undefined) {
        candidates.push({ ...candidate, activeDeploymentId: undefined });
      }
    }
  }
  return candidates;
}

/**
 * Client-side pre-apply optimistic lock check: re-fetches live Worker state
 * before writing and aborts if it changed since the approval card was built.
 */
export async function verifyStaleDiffGuard(
  bound: BoundWorkerActionHost,
  stateDiff: StagedActionStateDiff | undefined,
  actionLabel: string,
  options?: {
    readonly includeDeployments?: boolean;
    readonly includeSubdomain?: boolean;
    readonly includeLatestVersion?: boolean;
    readonly includeLatestVersionConfig?: boolean;
  },
): Promise<
  | {
      readonly rawSettings: ExistingWorkerSettings | null;
      readonly snapshot: WorkerLiveSnapshot;
      readonly latestVersionConfigUnresolved?: boolean;
    }
  | undefined
> {
  if (!stateDiff?.beforeSnapshotDigest) {
    if (bound.workerId) {
      await verifyPinnedWorkerIdentity(bound);
    }
    return undefined;
  }
  let fetched: {
    readonly snapshot: WorkerLiveSnapshot;
    readonly rawSettings: ExistingWorkerSettings | null;
    readonly latestVersionConfigUnresolved?: boolean;
  };
  try {
    fetched = await fetchWorkerLiveSnapshotWithSettings(bound, options);
  } catch (err) {
    throw classifyCloudflarePreDispatchError(err);
  }
  assertSnapshotDigestNotStale({
    resourceLabel: `Worker "${bound.scriptName}"`,
    expectedDigest: stateDiff.beforeSnapshotDigest,
    ...(stateDiff.equivalentBeforeDigests
      ? { equivalentExpectedDigests: stateDiff.equivalentBeforeDigests }
      : {}),
    liveSnapshot: fetched.snapshot,
    computeDigest: computeSnapshotDigest,
    buildEquivalentCandidates: (live) => {
      const resolvedCandidates = buildCloudflareResolvedEquivalentSnapshots(bound, live);
      if (!stateDiff.pendingCreationBaseline) {
        return resolvedCandidates;
      }
      // Actions staged before createWorker ran could not know the accountId/workerId/resourceId;
      // normalize only those identity fields while preserving every live state field.
      return [
        ...resolvedCandidates,
        ...resolvedCandidates.map((candidate) => normalizePendingCreationSnapshot(candidate)),
      ];
    },
  });
  return fetched;
}

export function formatBindingForApproval(binding: WorkerBindingInput): string {
  switch (binding.type) {
    case "plain_text":
      return `${binding.name} (plain_text = ${JSON.stringify(binding.text)})`;
    case "json":
      return `${binding.name} (json = ${JSON.stringify(binding.json)})`;
    case "kv_namespace":
      return `${binding.name} (kv_namespace -> ${binding.namespace_id})`;
    case "d1":
      return `${binding.name} (d1 -> ${binding.id})`;
    case "r2_bucket":
      return `${binding.name} (r2_bucket -> ${binding.bucket_name}${binding.jurisdiction ? ` [${binding.jurisdiction}]` : ""})`;
    case "service":
      return `${binding.name} (service -> ${binding.service}${binding.environment ? `@${binding.environment}` : ""}${binding.entrypoint ? `#${binding.entrypoint}` : ""})`;
    case "durable_object_namespace": {
      const parts: string[] = [];
      if (binding.class_name) parts.push(`class=${binding.class_name}`);
      if (binding.script_name) parts.push(`script=${binding.script_name}`);
      if (binding.environment) parts.push(`env=${binding.environment}`);
      if (binding.namespace_id) parts.push(`namespace=${binding.namespace_id}`);
      return `${binding.name} (durable_object_namespace -> ${parts.length > 0 ? parts.join(", ") : "bound"})`;
    }
    case "queue":
      return `${binding.name} (queue -> ${binding.queue_name})`;
    case "vectorize":
      return `${binding.name} (vectorize -> ${binding.index_name})`;
    case "hyperdrive":
      return `${binding.name} (hyperdrive -> ${binding.id})`;
    case "analytics_engine":
      return `${binding.name} (analytics_engine${binding.dataset ? ` -> ${binding.dataset}` : ""})`;
    case "workflow": {
      const parts = [binding.workflow_name];
      if (binding.script_name) parts.push(`script=${binding.script_name}`);
      if (binding.class_name) parts.push(`class=${binding.class_name}`);
      return `${binding.name} (workflow -> ${parts.join(", ")})`;
    }
    case "send_email": {
      const parts: string[] = [];
      if (binding.destination_address) parts.push(`to=${binding.destination_address}`);
      if (binding.allowed_destination_addresses !== undefined) {
        parts.push(`allowed_to=[${binding.allowed_destination_addresses.join(", ")}]`);
      }
      if (binding.allowed_sender_addresses !== undefined) {
        parts.push(`allowed_from=[${binding.allowed_sender_addresses.join(", ")}]`);
      }
      return `${binding.name} (send_email -> ${parts.length > 0 ? parts.join("; ") : "unrestricted"})`;
    }
    case "secrets_store_secret":
      return `${binding.name} (secrets_store_secret -> ${binding.store_id}/${binding.secret_name})`;
    case "mtls_certificate":
      return `${binding.name} (mtls_certificate -> ${binding.certificate_id})`;
    case "pipelines":
      return `${binding.name} (pipelines -> ${binding.pipeline})`;
    case "dispatch_namespace":
      return `${binding.name} (dispatch_namespace -> ${binding.namespace})`;
    case "ratelimit":
      return `${binding.name} (ratelimit -> ${binding.namespace_id} [${binding.simple.limit}/${binding.simple.period}s])`;
    default:
      return `${binding.name} (${binding.type})`;
  }
}
function describeUploadVersion(
  payload: NormalizedUploadVersionPayload,
  host: WorkerActionHost,
  isConfigChange: boolean,
) {
  const moduleSizes = payload.modules.map((m) => m.file.size);
  const totalBytes = moduleSizes.reduce((sum, n) => sum + n, 0);
  const moduleList = payload.modules
    .map((m, idx) => `${m.filename} (${moduleSizes[idx]} B)`)
    .join(", ");

  const removedBindingCount = (payload.stateDiff?.summary ?? []).filter(
    (line) => line.startsWith("- ") && !line.includes(": ") && !line.startsWith("- module "),
  ).length;
  const declaredBindingCount = payload.bindings?.length ?? 0;
  const preserveBindingsLabel = payload.keepBindings
    ? "yes (keep existing bindings & secrets)"
    : removedBindingCount > 0
      ? declaredBindingCount > 0
        ? `NO (replaces ${removedBindingCount} inherited binding/secret entr${removedBindingCount === 1 ? "y" : "ies"} with ${declaredBindingCount} declared binding${declaredBindingCount === 1 ? "" : "s"}; see State diff)`
        : `NO (removes ${removedBindingCount} inherited binding/secret entr${removedBindingCount === 1 ? "y" : "ies"}; see State diff)`
      : declaredBindingCount > 0
        ? `NO (replaces binding table with ${declaredBindingCount} declared binding${declaredBindingCount === 1 ? "" : "s"}; 0 inherited entries removed)`
        : "NO (clears binding table; 0 inherited entries removed)";
  const desc = new ActionDescriptionBuilder(
    isConfigChange
      ? `${payload.escalationReason ?? "Runtime config or bindings changed."} Uploads an immutable version at 0% live traffic.`
      : "Uploads an immutable Worker version at 0% live traffic while preserving existing bindings. Live production traffic is NOT changed until deployVersion is approved.",
    { maxBytes: MAX_UPLOAD_DESCRIPTION_BYTES },
  )
    .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
    .inline("Worker script", host.scriptName)
    .inline("Main module", payload.mainModule)
    .inline("Modules", `${payload.modules.length} (${totalBytes} B total): ${moduleList}`)
    .inline("Preserve bindings", preserveBindingsLabel);

  if (payload.provisionalVersionId) {
    desc.inline("Staged version", payload.provisionalVersionId);
  }
  if (payload.bindings !== undefined) {
    desc.list(
      "Declared bindings",
      payload.bindings.length > 0
        ? payload.bindings.map((b) => formatBindingForApproval(b))
        : ["(none)"],
    );
  }
  appendStateDiffApprovalFields(desc, payload.stateDiff, {
    requiresManualApproval: isConfigChange || Boolean(payload.escalationReason),
    safeOrManualPosture: isConfigChange
      ? "MANUAL REVIEW - mutates Worker bindings or runtime config (0% live traffic until deployVersion)"
      : "AUTO-APPROVABLE - stages immutable 0%-traffic Worker version preserving existing bindings & runtime",
  });
  if (payload.compatibilityDate) {
    desc.inline("Compatibility date", payload.compatibilityDate);
  }
  if (payload.compatibilityFlags !== undefined) {
    const hasFlagDiff =
      payload.stateDiff === undefined ||
      payload.stateDiff.modifiedKeys.includes("compatibility_flags") ||
      payload.stateDiff.removedKeys.includes("compatibility_flags");
    desc.inline(
      "Compatibility flags",
      payload.compatibilityFlags.length > 0
        ? payload.compatibilityFlags.join(", ")
        : hasFlagDiff
          ? "(none -- clear existing flags)"
          : "(none)",
    );
  }
  if (payload.usageModel) {
    desc.inline("Usage model", payload.usageModel);
  }
  if (payload.settings && Object.keys(payload.settings).length > 0) {
    desc.list(
      "Runtime settings overrides",
      Object.keys(payload.settings)
        .toSorted()
        .map((k) => {
          if (payload.settings![k] === null) {
            const hadLiveValue =
              payload.stateDiff === undefined ||
              payload.stateDiff.removedKeys.includes(k) ||
              payload.stateDiff.modifiedKeys.includes(k);
            return hadLiveValue ? `${k}: <clear>` : `${k}: (already unset)`;
          }
          return `${k}: ${JSON.stringify(payload.settings![k])}`;
        }),
    );
  }
  if (payload.message) {
    desc.inline("Message", payload.message);
  }
  if (payload.tag) {
    desc.inline("Tag", payload.tag);
  }
  if (payload.alias) {
    desc.inline("Preview alias", payload.alias);
  }

  for (const mod of payload.modules) {
    if (mod.preview !== undefined) {
      desc.verbatim(mod.filename, mod.preview, inferModulePreviewSyntax(mod.filename));
    } else {
      desc.file(mod.filename, {
        name: mod.filename,
        mediaType: inferModuleContentType(mod),
        size: mod.file.size,
        sha256: mod.file.digest,
        origin: "agent",
      });
    }
  }

  return {
    title: sanitizeTitle(
      isConfigChange
        ? `Upload Worker version (config change) for ${host.scriptName}`
        : `Upload Worker version for ${host.scriptName}`,
    ),
    ...desc.finish(),
    implementsRevert: false,
  };
}

function failProvisionalUpload(
  payload: NormalizedUploadVersionPayload,
  host: WorkerActionHost,
  status: "failed" | "rejected",
  reason: string,
): void {
  if (payload.provisionalVersionId) {
    host.recordProvisionalVersion?.(payload.provisionalVersionId, { status, reason });
  }
}

async function applyUploadVersion(
  payload: NormalizedUploadVersionPayload,
  host: WorkerActionHost,
  isAutoApproved = false,
): Promise<void> {
  const bound = requireBoundHost(host);
  const moduleBlobs: Array<{
    filename: string;
    bytes: Uint8Array;
    contentType: string;
    blob: Blob;
  }> = [];
  try {
    for (const mod of payload.modules) {
      const bytes = await bound.files.read(mod.file);
      const contentType = inferModuleContentType(mod);
      moduleBlobs.push({
        filename: mod.filename,
        bytes,
        contentType,
        blob: new Blob([bytes], { type: contentType }),
      });
    }
  } catch (err) {
    const message =
      err instanceof Error ? err.message : "Stored Worker module payload is missing or corrupted.";
    releaseUploadModules(payload, host);
    failProvisionalUpload(payload, host, "failed", message);
    throw new ActionApplyError(message, { cause: err });
  }

  await bound.getToken({ forceRefresh: false });
  let existingSettings: ExistingWorkerSettings | null = null;
  let liveSnapshot: WorkerLiveSnapshot | undefined;
  let latestVersionConfigUnresolved = false;
  if (payload.stateDiff?.beforeSnapshotDigest) {
    try {
      const checked = await verifyStaleDiffGuard(bound, payload.stateDiff, "uploadVersion", {
        includeDeployments: false,
        includeSubdomain: true,
        includeLatestVersion: true,
        includeLatestVersionConfig: true,
      });
      existingSettings = checked?.rawSettings ?? null;
      liveSnapshot = checked?.snapshot;
      latestVersionConfigUnresolved = checked?.latestVersionConfigUnresolved === true;
    } catch (err) {
      if (err instanceof ActionApplyError) {
        releaseUploadModules(payload, host);
        failProvisionalUpload(payload, host, "failed", err.message);
      }
      throw err;
    }
  } else {
    try {
      const fetched = await fetchWorkerLiveSnapshotWithSettings(bound, {
        includeDeployments: false,
        includeSubdomain: isAutoApproved,
        includeLatestVersion: true,
        includeLatestVersionConfig: true,
      });
      existingSettings = fetched.rawSettings ?? null;
      liveSnapshot = fetched.snapshot;
      latestVersionConfigUnresolved = fetched.latestVersionConfigUnresolved === true;
    } catch (err) {
      const classified = classifyCloudflarePreDispatchError(err);
      if (classified instanceof ActionApplyError) {
        releaseUploadModules(payload, host);
        failProvisionalUpload(payload, host, "failed", classified.message);
      }
      throw classified;
    }
  }

  // Re-verify live preview URL exposure before dispatching an auto-approved upload so a
  // rejected or reverted subdomain change can never silently publish runnable code at a
  // public Version URL without manual review.
  if (isAutoApproved && resolveEffectivePreviewsEnabled(liveSnapshot?.subdomain) !== false) {
    const message = `Cannot auto-apply Worker "${bound.scriptName}" uploadVersion because live workers.dev preview URLs are enabled or unknown. Re-stage uploadVersion so manual approval can review the public preview URL.`;
    releaseUploadModules(payload, host);
    failProvisionalUpload(payload, host, "failed", message);
    throw new ActionApplyError(message);
  }

  // When inheriting bindings via keep_bindings on a Worker that already has live settings,
  // fail closed if the provider's latest version ID could not be identified.
  if (
    payload.keepBindings &&
    existingSettings !== null &&
    (typeof liveSnapshot?.latestVersionId !== "string" || liveSnapshot.latestVersionId.length === 0)
  ) {
    const message = `Cannot verify which previous version of Worker "${bound.scriptName}" will supply inherited bindings (keepBindings: true). Re-stage uploadVersion with explicit bindings or after the Worker's version history is readable.`;
    releaseUploadModules(payload, host);
    failProvisionalUpload(payload, host, "failed", message);
    throw new ActionApplyError(message);
  }

  const pinnedRec = payload.inheritedProvisionalVersionId
    ? bound.getProvisionalVersion?.(payload.inheritedProvisionalVersionId)
    : undefined;
  if (payload.inheritedProvisionalVersionId) {
    if (!pinnedRec || pinnedRec.status !== "resolved" || !pinnedRec.realVersionId) {
      const message = `Staged predecessor version "${payload.inheritedProvisionalVersionId}" for Worker "${bound.scriptName}" is not resolved; re-stage uploadVersion against the current Worker state.`;
      releaseUploadModules(payload, host);
      failProvisionalUpload(payload, host, "failed", message);
      throw new ActionApplyError(message);
    }
    if (
      typeof liveSnapshot?.latestVersionId === "string" &&
      liveSnapshot.latestVersionId.length > 0 &&
      pinnedRec.realVersionId !== liveSnapshot.latestVersionId
    ) {
      const message = `A newer version ("${liveSnapshot.latestVersionId}") was uploaded after staged predecessor "${pinnedRec.realVersionId}" for Worker "${bound.scriptName}". Re-stage uploadVersion against the current latest version.`;
      releaseUploadModules(payload, host);
      failProvisionalUpload(payload, host, "failed", message);
      throw new ActionApplyError(message);
    }
  }
  const latestRec =
    pinnedRec?.status === "resolved"
      ? pinnedRec
      : findResolvedLatestVersionRecord(bound, liveSnapshot?.latestVersionId);
  if (payload.keepBindings && latestVersionConfigUnresolved && !latestRec) {
    const message = `Cannot resolve metadata for Worker "${bound.scriptName}" latest version "${liveSnapshot?.latestVersionId ?? "unknown"}" to safely inherit bindings and runtime settings (keepBindings: true). Re-stage uploadVersion with explicit bindings or after the latest version metadata is readable.`;
    releaseUploadModules(payload, host);
    failProvisionalUpload(payload, host, "failed", message);
    throw new ActionApplyError(message);
  }
  const latestResolved = liveSnapshot?.latestResolvedVersion;
  const inheritanceLiveSettings =
    latestRec?.resolvedLiveSettings !== undefined
      ? latestRec.resolvedLiveSettings
      : latestResolved !== undefined
        ? (latestResolved.settings ?? {})
        : undefined;
  const inheritanceBindings =
    latestRec?.resolvedBindings !== undefined
      ? latestRec.resolvedBindings
      : latestResolved?.bindings;
  const extractedExisting = extractLiveFullReplaceSettings(
    inheritanceLiveSettings ?? existingSettings,
    WORKER_UPLOAD_FULL_REPLACE_SPEC,
  );
  const callerOverrides: Record<string, unknown> = {
    ...payload.settings,
  };
  if (payload.compatibilityDate !== undefined) {
    callerOverrides.compatibility_date = payload.compatibilityDate;
  }
  if (payload.compatibilityFlags !== undefined) {
    callerOverrides.compatibility_flags = [...payload.compatibilityFlags];
  }
  if (payload.usageModel !== undefined) {
    callerOverrides.usage_model = payload.usageModel;
  }
  const projectedSettings = projectAndDiffFullReplaceSettings({
    spec: WORKER_UPLOAD_FULL_REPLACE_SPEC,
    kind: "runtime",
    liveSettings: extractedExisting.liveSettings,
    unmodeledLiveFields: extractedExisting.unmodeledLiveFields,
    callerOverrides,
  });
  const outgoingSettings: Record<string, unknown> = {
    ...projectedSettings.outgoingSettings,
  };
  if (
    existingSettings === null &&
    !inheritanceLiveSettings &&
    outgoingSettings.compatibility_date === undefined &&
    callerOverrides.compatibility_date !== null
  ) {
    outgoingSettings.compatibility_date = DEFAULT_WORKER_COMPATIBILITY_DATE;
  }
  const metadata: Record<string, unknown> = {
    ...outgoingSettings,
    main_module: payload.mainModule,
  };
  if (payload.bindings !== undefined) {
    metadata["bindings"] = payload.bindings;
  }
  if (payload.keepBindings) {
    const keepTypes = new Set<string>(DEFAULT_KEEP_BINDING_TYPES);
    const sourceBindings =
      inheritanceBindings ??
      (Array.isArray(existingSettings?.bindings) ? existingSettings.bindings : []);
    for (const binding of sourceBindings) {
      if (binding && typeof binding.type === "string" && binding.type.length > 0) {
        keepTypes.add(binding.type);
      }
    }
    metadata["keep_bindings"] = Array.from(keepTypes);
  }

  const annotations: Record<string, string> = {};
  if (payload.message) annotations["workers/message"] = payload.message;
  if (payload.tag) annotations["workers/tag"] = payload.tag;
  if (payload.alias) annotations["workers/alias"] = payload.alias;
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

  try {
    const uploadResult = await runCloudflareMutation(
      async () => {
        try {
          return await cfApiFetch<{ id?: string; number?: number }>(
            bound.getToken,
            "POST",
            `/accounts/${bound.accountId}/workers/scripts/${encodeURIComponent(bound.scriptName)}/versions`,
            {
              body: formData,
              slice: WORKER_SLICE,
              boundValues: { account_id: bound.accountId, script_name: bound.scriptName },
            },
          );
        } catch (err) {
          if (err instanceof CloudflareUpstreamError && err.classification.httpStatus === 404) {
            // Newly created 0-version Workers (`POST /workers/workers`) have no `/workers/scripts`
            // entry yet (`10007`); create their initial version via the `/workers/workers` API.
            const versionInput: WorkersVersionInput = {
              ...(outgoingSettings as Partial<WorkersVersionInput>),
              main_module: payload.mainModule,
              modules: moduleBlobs.map((m) => ({
                name: m.filename,
                content_type: m.contentType,
                content_base64: uint8ArrayToBase64(m.bytes),
              })),
              ...(payload.bindings !== undefined
                ? { bindings: payload.bindings as WorkersBindingItem[] }
                : {}),
              ...(Object.keys(annotations).length > 0
                ? { annotations: annotations as WorkersVersionInput["annotations"] }
                : {}),
            };
            const client = workerClient(bound, { mode: "write" });
            const created = await client.post(
              "/accounts/{account_id}/workers/workers/{worker_id}/versions",
              {
                body: versionInput,
              },
            );
            return created.data.result;
          }
          throw err;
        }
      },
      {
        outcomeSpec: (CREATE_WORKER_VERSION_OPERATION.executionOutcome ??
          UPLOAD_VERSION_OPERATION.executionOutcome)!,
      },
    );
    if (payload.provisionalVersionId) {
      const realVersionId =
        typeof uploadResult?.id === "string" && uploadResult.id.trim().length > 0
          ? uploadResult.id.trim()
          : undefined;
      if (realVersionId) {
        const resolvedCompatDate =
          typeof outgoingSettings.compatibility_date === "string"
            ? outgoingSettings.compatibility_date
            : undefined;
        const resolvedCompatFlags = Array.isArray(outgoingSettings.compatibility_flags)
          ? (outgoingSettings.compatibility_flags as string[])
          : undefined;
        const resolvedUsageModel =
          typeof outgoingSettings.usage_model === "string"
            ? outgoingSettings.usage_model
            : undefined;
        const mergedResolvedBindings: WorkerBindingSnapshot[] = (() => {
          if (payload.keepBindings) {
            const merged = new Map<string, WorkerBindingSnapshot>();
            const baseBindings =
              inheritanceBindings ??
              (Array.isArray(existingSettings?.bindings)
                ? (existingSettings.bindings as readonly {
                    readonly name?: string;
                    readonly type?: string;
                  }[])
                : []);
            for (const b of baseBindings) {
              if (b && typeof b.name === "string" && typeof b.type === "string") {
                merged.set(b.name, { name: b.name, type: b.type });
              }
            }
            for (const b of payload.bindings ?? []) {
              merged.set(b.name, { name: b.name, type: b.type });
            }
            return [...merged.values()];
          }
          return (payload.bindings ?? []).map((b) => ({ name: b.name, type: b.type }));
        })();
        bound.recordProvisionalVersion?.(payload.provisionalVersionId, {
          status: "resolved",
          realVersionId,
          ...(existingSettings === null ? { wasZeroVersionWorker: true } : {}),
          ...(resolvedCompatDate ? { initialCompatibilityDate: resolvedCompatDate } : {}),
          ...(resolvedCompatFlags ? { initialCompatibilityFlags: resolvedCompatFlags } : {}),
          ...(resolvedUsageModel ? { initialUsageModel: resolvedUsageModel } : {}),
          ...(Object.keys(outgoingSettings).length > 0
            ? { initialLiveSettings: outgoingSettings, resolvedLiveSettings: outgoingSettings }
            : {}),
          initialBindings: (payload.bindings ?? []).map((b) => ({
            name: b.name,
            type: b.type,
          })),
          resolvedBindings: mergedResolvedBindings,
        });
      } else {
        // Cloudflare accepted the upload, so the version exists, but without
        // its ID no queued deployment can name it. Reporting the action as
        // applied would strand those deployments behind a handle that never
        // resolves; the catch below fails the handle and they fail with it.
        throw new ActionOutcomeUnknownError(
          "Cloudflare accepted the upload but returned no version ID. List the Worker's versions to find it before uploading again.",
        );
      }
    }
    releaseUploadModules(payload, host);
  } catch (err) {
    if (err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError) {
      releaseUploadModules(payload, host);
      failProvisionalUpload(payload, host, "failed", err.message);
    }
    throw err;
  }
}

function resolveDeployVersionSplits(
  versions: readonly WorkerDeploymentVersionSplit[],
  host: BoundWorkerActionHost,
): WorkerDeploymentVersionSplit[] {
  return versions.map((v) => ({
    versionId: resolveProvisionalVersionId({
      id: v.versionId,
      resourceLabel: `Worker "${host.scriptName}"`,
      getRecord: (id) => host.getProvisionalVersion?.(id),
    }),
    percentage: v.percentage,
  }));
}

async function reconcileSecretProvisionalRevision(
  bound: BoundWorkerActionHost,
  provisionalDeploymentId: string | undefined,
  preApplySnapshot: WorkerLiveSnapshot | undefined,
): Promise<void> {
  if (!provisionalDeploymentId || !preApplySnapshot) return;
  try {
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const resp = await orNullOnNotFound(() =>
      client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments"),
    );
    const rawDeployments = Array.isArray(resp?.result?.deployments) ? resp.result.deployments : [];
    const newest = rawDeployments[0];
    const preApplyDeploymentId = preApplySnapshot.activeDeploymentId;
    // Only reconcile when the deployments list proves `newest` is the exact single child of
    // `preApplyDeploymentId`; otherwise an out-of-band operator write may have intervened.
    const isExactSingleChild =
      preApplyDeploymentId === undefined
        ? rawDeployments.length === 1
        : rawDeployments.length >= 2 &&
          newest?.id !== preApplyDeploymentId &&
          rawDeployments[1]?.id === preApplyDeploymentId;
    if (!isExactSingleChild || !newest?.id) return;
    const versions = Array.isArray(newest.versions) ? newest.versions : [];
    const realVersionId =
      versions.length === 1 && typeof versions[0]?.version_id === "string"
        ? versions[0].version_id
        : undefined;
    bound.recordProvisionalVersion?.(provisionalDeploymentId, {
      status: "resolved",
      ...(realVersionId ? { realVersionId } : {}),
      realDeploymentId: newest.id,
    });
  } catch {
    // Best-effort post-apply reconciliation: never fail a committed secret write.
  }
}

export const WORKER_ACTION_POLICY: ActionSetOptions<WorkerActionHost, WorkerActionMap> = {
  fence: "authority",
  vendorId: VENDOR_ID,
  isResolvedReference: (host, ref) => {
    if (!isProvisionalVersionId(ref)) return true;
    const record = host.getProvisionalVersion?.(ref);
    return record?.status === "resolved" && typeof record.realVersionId === "string";
  },
};

export const WORKER_ACTION_DEFINITIONS: {
  [K in keyof WorkerActionMap]: ActionDefinition<WorkerActionMap[K], WorkerActionHost>;
} = {
  uploadVersion: {
    kind: UPLOAD_VERSION_POLICY.kind,
    autoApprovable:
      UPLOAD_VERSION_POLICY.autoApprovable && CREATE_WORKER_VERSION_POLICY.autoApprovable,
    delivery: UPLOAD_VERSION_POLICY.delivery,
    claimBeforeApply: UPLOAD_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    provides: (payload) => (payload.provisionalVersionId ? [payload.provisionalVersionId] : []),
    dependsOn: (payload) =>
      payload.inheritedProvisionalVersionId ? [payload.inheritedProvisionalVersionId] : [],
    describe: (payload, host) => describeUploadVersion(payload, host, false),
    apply: async (payload, host) => {
      await applyUploadVersion(payload, host, true);
    },
    reject: async (payload, host) => {
      releaseUploadModules(payload, host);
      failProvisionalUpload(payload, host, "rejected", "rejected before applying");
    },
  },
  uploadVersionConfig: {
    kind: UPLOAD_VERSION_CONFIG_POLICY.kind,
    autoApprovable: UPLOAD_VERSION_CONFIG_POLICY.autoApprovable,
    delivery: UPLOAD_VERSION_CONFIG_POLICY.delivery,
    claimBeforeApply: UPLOAD_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    provides: (payload) => (payload.provisionalVersionId ? [payload.provisionalVersionId] : []),
    dependsOn: (payload) =>
      payload.inheritedProvisionalVersionId ? [payload.inheritedProvisionalVersionId] : [],
    describe: (payload, host) => describeUploadVersion(payload, host, true),
    apply: async (payload, host) => {
      await applyUploadVersion(payload, host, false);
    },
    reject: async (payload, host) => {
      releaseUploadModules(payload, host);
      failProvisionalUpload(payload, host, "rejected", "rejected before applying");
    },
  },
  uploadVersionAwaitDecision: {
    kind: UPLOAD_VERSION_CONFIG_POLICY.kind,
    autoApprovable: false,
    delivery: "await-decision",
    claimBeforeApply: UPLOAD_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    provides: (payload) => (payload.provisionalVersionId ? [payload.provisionalVersionId] : []),
    dependsOn: (payload) =>
      payload.inheritedProvisionalVersionId ? [payload.inheritedProvisionalVersionId] : [],
    describe: (payload, host) => describeUploadVersion(payload, host, true),
    apply: async (payload, host) => {
      await applyUploadVersion(payload, host, false);
    },
    reject: async (payload, host) => {
      releaseUploadModules(payload, host);
      failProvisionalUpload(payload, host, "rejected", "rejected before applying");
    },
  },
  deployVersion: {
    kind: DEPLOY_VERSION_POLICY.kind,
    autoApprovable: DEPLOY_VERSION_POLICY.autoApprovable,
    delivery: DEPLOY_VERSION_POLICY.delivery,
    claimBeforeApply: DEPLOY_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    dependsOn: (payload) =>
      payload.versions.map((v) => v.versionId).filter((id) => isProvisionalVersionId(id)),
    describe: (payload, host) => {
      const splitSummary = payload.versions
        .map((v) => `${v.versionId} -> ${v.percentage}%`)
        .join(", ");
      const proseSplitSummary = payload.versions
        .map((v) => `${formatVersionRefForDiff(v.versionId)}@${v.percentage}%`)
        .join(", ");
      const chainedProvisionalRefs = payload.versions
        .map((v) => v.versionId)
        .filter((id) => isProvisionalVersionId(id))
        .map((ref) => {
          const rec = host.getProvisionalVersion?.(ref);
          return rec?.status === "resolved" && rec.realVersionId
            ? `${ref} -> ${rec.realVersionId}`
            : `${ref} (from staged uploadVersion)`;
        });
      const desc = buildDescription(
        `Creates a new live deployment shifting production traffic (${proseSplitSummary}). Takes effect immediately on approval.`,
      )
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName)
        .inline("Traffic split", splitSummary);
      appendStateDiffApprovalFields(desc, payload.stateDiff, {
        requiresManualApproval: !DEPLOY_VERSION_POLICY.autoApprovable,
        ...(chainedProvisionalRefs.length > 0 ? { chainedProvisionalRefs } : {}),
        safeOrManualPosture:
          "MANUAL REVIEW - shifts live production Worker traffic split immediately on approval",
      });
      if (payload.message) desc.inline("Message", payload.message);
      return {
        title: sanitizeTitle(`Deploy Worker ${host.scriptName}`),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      const resolvedVersions = resolveDeployVersionSplits(payload.versions, bound);
      await bound.getToken({ forceRefresh: false });
      await verifyStaleDiffGuard(bound, payload.stateDiff, "deployVersion", {
        includeDeployments: true,
      });
      const client = workerClient(bound, { mode: "write" });
      const body: WorkersDeploymentInput = {
        strategy: "percentage",
        versions: resolvedVersions.map((v) => ({
          version_id: v.versionId,
          percentage: v.percentage,
        })),
        ...(payload.message ? { annotations: { "workers/message": payload.message } } : {}),
      };
      await runCloudflareMutation(
        () =>
          client.post("/accounts/{account_id}/workers/scripts/{script_name}/deployments", {
            body,
          }),
        { outcomeSpec: DEPLOY_VERSION_OPERATION.executionOutcome! },
      );
    },
  },
  rollbackDeployment: {
    kind: ROLLBACK_DEPLOYMENT_POLICY.kind,
    autoApprovable: ROLLBACK_DEPLOYMENT_POLICY.autoApprovable,
    delivery: ROLLBACK_DEPLOYMENT_POLICY.delivery,
    claimBeforeApply: DEPLOY_VERSION_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (payload, host) => {
      const desc = buildDescription(
        `Creates a new 100% deployment rolling production traffic back to Worker version ${formatVersionRefForDiff(payload.versionId)}.`,
      )
        .inline("Worker script", host.scriptName)
        .inline("Target version ID", payload.versionId);
      appendStateDiffApprovalFields(desc, payload.stateDiff, {
        requiresManualApproval: !ROLLBACK_DEPLOYMENT_POLICY.autoApprovable,
        safeOrManualPosture:
          "MANUAL REVIEW - rolls live production Worker traffic back to target version (100%)",
      });
      if (payload.message) desc.inline("Message", payload.message);
      return {
        title: sanitizeTitle(
          `Rollback Worker "${host.scriptName}" to version ${payload.versionId.slice(0, 8)}`,
        ),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      if (isProvisionalVersionId(payload.versionId)) {
        throw new ActionApplyError(
          `rollbackDeployment targets an existing prior Worker version, not staged upload handle "${payload.versionId}".`,
        );
      }
      await bound.getToken({ forceRefresh: false });
      await verifyStaleDiffGuard(bound, payload.stateDiff, "rollbackDeployment", {
        includeDeployments: true,
      });
      const client = workerClient(bound, { mode: "write" });
      const body: WorkersDeploymentInput = {
        strategy: "percentage",
        versions: [{ version_id: payload.versionId, percentage: 100 }],
        ...(payload.message ? { annotations: { "workers/message": payload.message } } : {}),
      };
      await runCloudflareMutation(
        () =>
          client.post("/accounts/{account_id}/workers/scripts/{script_name}/deployments", {
            body,
          }),
        { outcomeSpec: DEPLOY_VERSION_OPERATION.executionOutcome! },
      );
    },
  },
  setSubdomain: {
    kind: SET_SUBDOMAIN_POLICY.kind,
    autoApprovable: SET_SUBDOMAIN_POLICY.autoApprovable,
    delivery: SET_SUBDOMAIN_POLICY.delivery,
    claimBeforeApply: SET_SUBDOMAIN_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (payload, host) => {
      const desc = buildDescription(
        payload.enabled
          ? "Enables public workers.dev subdomain routing for the bound Cloudflare Worker script."
          : "Disables public workers.dev subdomain routing for the bound Cloudflare Worker script.",
      )
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName)
        .inline("workers.dev enabled", payload.enabled ? "true (public)" : "false (disabled)");
      if (payload.previewsEnabled !== undefined) {
        desc.inline("Preview URLs enabled", String(payload.previewsEnabled));
      }
      if (payload.enabled && payload.exposedDeployment && payload.exposedDeployment.length > 0) {
        const exposedSummary = payload.exposedDeployment
          .map((split) => {
            const rec = isProvisionalVersionId(split.versionId)
              ? host.getProvisionalVersion?.(split.versionId)
              : undefined;
            const resolvedRef =
              rec?.status === "resolved" && rec.realVersionId
                ? `${formatVersionRefForDiff(split.versionId)} -> ${formatVersionRefForDiff(rec.realVersionId)}`
                : formatVersionRefForDiff(split.versionId);
            return `${resolvedRef}@${split.percentage}%`;
          })
          .join(", ");
        desc.inline("Exposed deployment", exposedSummary);
      }
      if (
        (payload.previewsEnabled === true ||
          (payload.enabled && payload.previewsEnabled === undefined)) &&
        payload.exposedLatestVersionId
      ) {
        const rec = isProvisionalVersionId(payload.exposedLatestVersionId)
          ? host.getProvisionalVersion?.(payload.exposedLatestVersionId)
          : undefined;
        const resolvedRef =
          rec?.status === "resolved" && rec.realVersionId
            ? `${formatVersionRefForDiff(rec.realVersionId)} (staged ${formatVersionRefForDiff(payload.exposedLatestVersionId)})`
            : formatVersionRefForDiff(payload.exposedLatestVersionId);
        desc.inline("Latest version exposed via previews", resolvedRef);
      }
      appendStateDiffApprovalFields(desc, payload.stateDiff, {
        requiresManualApproval: !SET_SUBDOMAIN_POLICY.autoApprovable,
        safeOrManualPosture: payload.enabled
          ? "MANUAL REVIEW - enables public Workers.dev routing for this Worker"
          : "DESTRUCTIVE - disables public Workers.dev routing for this Worker",
      });
      return {
        title: sanitizeTitle(
          `${payload.enabled ? "Enable" : "Disable"} Workers.dev subdomain for "${host.scriptName}"`,
        ),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      await bound.getToken({ forceRefresh: false });
      const checked = await verifyStaleDiffGuard(bound, payload.stateDiff, "setSubdomain", {
        includeDeployments: payload.enabled,
        includeSubdomain: true,
        includeLatestVersion: payload.enabled || payload.previewsEnabled === true,
      });
      const resolvedPreviewsEnabled =
        payload.previewsEnabled !== undefined
          ? payload.previewsEnabled
          : payload.enabled
            ? (checked?.snapshot.subdomain?.previewsEnabled ?? true)
            : undefined;
      const client = workerClient(bound, { mode: "write" });
      await runCloudflareMutation(
        async () => {
          try {
            await client.post("/accounts/{account_id}/workers/scripts/{script_name}/subdomain", {
              body: {
                enabled: payload.enabled,
                ...(resolvedPreviewsEnabled !== undefined
                  ? { previews_enabled: resolvedPreviewsEnabled }
                  : {}),
              },
            });
          } catch (err) {
            if (err instanceof CloudflareUpstreamError && err.classification.httpStatus === 404) {
              throw new ActionApplyError(
                `Worker "${bound.scriptName}" has no uploaded script version yet. Upload at least one Worker version (uploadVersion) before configuring Workers.dev subdomain routing.`,
              );
            }
            throw err;
          }
        },
        { outcomeSpec: SET_SUBDOMAIN_OPERATION.executionOutcome! },
      );
    },
  },
  putSecret: {
    kind: PUT_SECRET_POLICY.kind,
    autoApprovable: PUT_SECRET_POLICY.autoApprovable,
    delivery: PUT_SECRET_POLICY.delivery,
    claimBeforeApply: PUT_SECRET_OPERATION.executionOutcome!.claimBeforeApply,
    provides: (payload) =>
      payload.provisionalDeploymentId ? [payload.provisionalDeploymentId] : [],
    describe: (payload, host) => {
      const redactedSecret =
        PUT_SECRET_REDACTION.redactedFormat === "length-only"
          ? `[redacted, ${payload.secretLength} chars]`
          : "[redacted]";
      const desc = buildDescription(
        "Sets or rotates a secret binding on the bound Cloudflare Worker script. The secret value is redacted.",
      )
        .inline("Worker script", host.scriptName)
        .inline("Secret name", payload.name)
        .inline("Secret value", redactedSecret);
      appendStateDiffApprovalFields(desc, payload.stateDiff, {
        requiresManualApproval: !PUT_SECRET_POLICY.autoApprovable,
        safeOrManualPosture:
          "MANUAL REVIEW - writes or rotates encrypted Worker secret binding (value redacted)",
      });
      return {
        title: sanitizeTitle(`Set secret "${payload.name}" on Worker "${host.scriptName}"`),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      await bound.getToken({ forceRefresh: false });
      let preApplySnapshot: WorkerLiveSnapshot | undefined;
      try {
        const checked = await verifyStaleDiffGuard(
          bound,
          payload.stateDiff,
          `putSecret("${payload.name}")`,
          { includeDeployments: true, includeLatestVersion: true },
        );
        const secretText = bound.readPendingSecret?.(payload.secretHandle);
        if (secretText === undefined) {
          throw new ActionApplyError(
            `Queued secret material for "${payload.name}" is no longer available and cannot be replayed. Re-stage putSecret with the secret value.`,
          );
        }
        preApplySnapshot =
          checked?.snapshot ??
          (payload.provisionalDeploymentId
            ? (
                await fetchWorkerLiveSnapshotWithSettings(bound, {
                  includeDeployments: true,
                  includeSubdomain: false,
                  includeLatestVersion: true,
                })
              ).snapshot
            : undefined);
        const client = workerClient(bound, { mode: "write" });
        await runCloudflareMutation(
          () =>
            client.put("/accounts/{account_id}/workers/scripts/{script_name}/secrets", {
              body: {
                name: payload.name,
                text: secretText,
                type: "secret_text",
              } as WorkersSecret,
            }),
          { outcomeSpec: PUT_SECRET_OPERATION.executionOutcome! },
        );
        bound.deletePendingSecret?.(payload.secretHandle);
      } catch (err) {
        if (err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError) {
          bound.deletePendingSecret?.(payload.secretHandle);
        }
        if (err instanceof ActionApplyError && payload.provisionalDeploymentId) {
          bound.recordProvisionalVersion?.(payload.provisionalDeploymentId, {
            status: "failed",
            reason: err.message,
          });
        }
        throw err;
      }
      await reconcileSecretProvisionalRevision(
        bound,
        payload.provisionalDeploymentId,
        preApplySnapshot,
      );
    },
    reject: async (payload, host) => {
      host.deletePendingSecret?.(payload.secretHandle);
      if (payload.provisionalDeploymentId) {
        host.recordProvisionalVersion?.(payload.provisionalDeploymentId, {
          status: "rejected",
          reason: "rejected before applying",
        });
      }
    },
  },
  deleteSecret: {
    kind: DELETE_SECRET_POLICY.kind,
    autoApprovable: DELETE_SECRET_POLICY.autoApprovable,
    delivery: DELETE_SECRET_POLICY.delivery,
    claimBeforeApply: DELETE_SECRET_OPERATION.executionOutcome!.claimBeforeApply,
    provides: (payload) =>
      payload.provisionalDeploymentId ? [payload.provisionalDeploymentId] : [],
    describe: (payload, host) => {
      const desc = buildDescription(
        "Deletes a secret binding from the bound Cloudflare Worker script.",
      )
        .inline("Worker script", host.scriptName)
        .inline("Secret name", payload.name);
      appendStateDiffApprovalFields(desc, payload.stateDiff, {
        requiresManualApproval: !DELETE_SECRET_POLICY.autoApprovable,
      });
      return {
        title: sanitizeTitle(`Delete secret "${payload.name}" from Worker "${host.scriptName}"`),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      await bound.getToken({ forceRefresh: false });
      let preApplySnapshot: WorkerLiveSnapshot | undefined;
      try {
        const checked = await verifyStaleDiffGuard(
          bound,
          payload.stateDiff,
          `deleteSecret("${payload.name}")`,
          { includeDeployments: true, includeLatestVersion: true },
        );
        preApplySnapshot =
          checked?.snapshot ??
          (payload.provisionalDeploymentId
            ? (
                await fetchWorkerLiveSnapshotWithSettings(bound, {
                  includeDeployments: true,
                  includeSubdomain: false,
                  includeLatestVersion: true,
                })
              ).snapshot
            : undefined);
        const client = workerClient(bound, { mode: "write" });
        await runCloudflareMutation(
          () =>
            client.delete(
              "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
              { path: { secret_name: payload.name } },
            ),
          { outcomeSpec: DELETE_SECRET_OPERATION.executionOutcome! },
        );
      } catch (err) {
        if (err instanceof ActionApplyError && payload.provisionalDeploymentId) {
          bound.recordProvisionalVersion?.(payload.provisionalDeploymentId, {
            status: "failed",
            reason: err.message,
          });
        }
        throw err;
      }
      await reconcileSecretProvisionalRevision(
        bound,
        payload.provisionalDeploymentId,
        preApplySnapshot,
      );
    },
    reject: async (payload, host) => {
      if (payload.provisionalDeploymentId) {
        host.recordProvisionalVersion?.(payload.provisionalDeploymentId, {
          status: "rejected",
          reason: "rejected before applying",
        });
      }
    },
  },
  deleteScript: {
    kind: DELETE_SCRIPT_POLICY.kind,
    autoApprovable:
      DELETE_SCRIPT_POLICY.autoApprovable && DELETE_WORKER_RESOURCE_POLICY.autoApprovable,
    delivery: DELETE_SCRIPT_POLICY.delivery,
    claimBeforeApply: DELETE_SCRIPT_OPERATION.executionOutcome!.claimBeforeApply,
    describe: (payload, host) => {
      const desc = buildDescription(
        "Permanently deletes the bound Cloudflare Worker script from production.",
      )
        .inline("Account ID", host.accountId ?? PENDING_ACCOUNT_LABEL)
        .inline("Worker script", host.scriptName);
      appendStateDiffApprovalFields(desc, payload?.stateDiff, {
        requiresManualApproval: !(
          DELETE_SCRIPT_POLICY.autoApprovable && DELETE_WORKER_RESOURCE_POLICY.autoApprovable
        ),
      });
      return {
        title: sanitizeTitle(`Delete Worker script "${host.scriptName}"`),
        ...desc.finish(),
        implementsRevert: false,
      };
    },
    apply: async (payload, host) => {
      const bound = requireBoundHost(host);
      await bound.getToken({ forceRefresh: false });
      await verifyStaleDiffGuard(bound, payload?.stateDiff, "deleteScript", {
        includeDeployments: true,
        includeLatestVersion: true,
      });
      const client = workerClient(bound, { mode: "write" });
      await runCloudflareMutation(
        async () => {
          if (bound.workerId) {
            await client.delete("/accounts/{account_id}/workers/workers/{worker_id}");
            return;
          }
          try {
            await client.delete("/accounts/{account_id}/workers/scripts/{script_name}");
          } catch (err) {
            if (err instanceof CloudflareUpstreamError && err.classification.httpStatus === 404) {
              // Newly created 0-version Workers (`POST /workers/workers`) have no legacy `/workers/scripts`
              // deployment yet; delete the Worker resource directly by ID/name.
              await client.delete("/accounts/{account_id}/workers/workers/{worker_id}");
              return;
            }
            throw err;
          }
        },
        {
          forbiddenMessage: DELETE_WORKER_FORBIDDEN_MESSAGE,
          outcomeSpec: DELETE_SCRIPT_OPERATION.executionOutcome!,
        },
      );
    },
  },
};
export const WORKER_ACTIONS = defineActions<WorkerActionHost, WorkerActionMap>(
  WORKER_ACTION_DEFINITIONS,
  WORKER_ACTION_POLICY,
);
