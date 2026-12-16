/**
 * Capability-scoped Durable Object gatekeeper for a single Cloudflare Worker script.
 *
 * Supports safe two-step deploys (`uploadVersion` at 0% traffic -> `deployVersion` for canary
 * splits or 100% rollout -> `rollbackDeployment`), version & deployment inspection, subdomain
 * status, and approval-gated secret / script lifecycle actions.
 *
 * Runtime policy is derived directly from `@cloudflare/forge` compiled metadata (`CF_SLICES`,
 * `CF_OPERATIONS`, `CF_ACTIONS`) plus the `worker-version-upload` dynamic evaluator:
 * - Code-only 0%-traffic uploads preserving bindings (`worker.version.upload`) are opt-in
 *   auto-approvable ONLY when `workers.dev` preview URLs are proven disabled (`previewsEnabled === false`).
 * - Config/binding/runtime changes, unknown/enabled preview URLs, traffic shifts, secret
 *   changes, and script deletion require explicit human approval.
 * - Single-pending-mutation live-state model: stages directly against live Worker state and
 *   fails closed if another mutation is already pending.
 * - Secret values are never logged or echoed; while pending approval they stay AES-256-GCM
 *   encrypted in facet KV with an expiring `UserAccount` key lease until apply, reject, or expiry.
 */
import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { ActionJournal } from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore, type ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import { generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  assertLifecycleTransition,
  getOrCreateCreationFence,
  isCreationConflictStatus,
  isCreationForbiddenStatus,
} from "../resource-lifecycle.js";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import type {
  ActionKind,
  ApprovalQueue,
  Gatekeeper,
  GatekeeperUserVerifier,
  GitCache,
  ObservationDescription,
  ResourceDescription,
} from "@gadgets/workshop-shared/gatekeeper";
import {
  CANONICAL_VERSION_UUID_RE,
  WORKER_ADMIN_SCOPE,
  WORKER_CREATION_SCOPES,
  WORKER_SCRIPT_SCOPES,
  assertCreatableWorkerScriptName,
  assertWorkerScriptName,
  parseWorkerCreationConfiguration,
  workerContentSubresourceId,
  workerLegacyContentSubresourceId,
  workerLegacyVersionSubresourceId,
  workerScriptSubresourceId,
  workerScriptUrl,
  workerVersionContentSubresourceId,
  workerVersionSubresourceId,
} from "../resources.js";
import { obsContext } from "../observability.js";
import { VENDOR_ID } from "../vendor.js";
import {
  CloudflareAuthUnavailableError,
  createCloudflareClient,
  isConfirmedNotFound,
  orNullOnNotFound,
  type AccessTokenOptions,
} from "../cloudflare-client.js";
import { CloudflareUpstreamError } from "../metadata/remediation.js";
import {
  MAX_SCRIPT_CONTENT_BYTES,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
  cfApiFetchRawBytes,
  decodeWorkerModuleBytes,
  parseCloudflareProbeTarget,
  parseVersionModulesContent,
  parseWorkerScriptContent,
} from "../platform-api.js";
import { base64ToUint8Array, uint8ArrayToBase64 } from "../transport-policy.js";
import {
  verifyCloudflareSubresourceAccess,
  type CloudflareVerifierApi,
} from "../observer-verifier.js";
import { CLOUDFLARE_ROUTING_FAILURE_CODES } from "../metadata/remediation.js";
import type {
  WorkersDeployment,
  WorkersVersion,
  WorkersVersionItemFull,
  WorkersVersionItemShort,
} from "../openapi/index.d.ts";
import {
  CLOUDFLARE_DYNAMIC_EVALUATORS,
  evaluateCompiledOperationPolicy,
} from "../metadata/evaluators.js";
import {
  resolvePlatformAuthority,
  resolvePlatformToken,
  resolveWorkerAdminPlatformToken,
  withWorkerMutationLock,
} from "./shared.js";
import {
  CREATE_WORKER_VERSION_OPERATION,
  DEFAULT_LIST_VERSIONS_PER_PAGE,
  DEFAULT_WORKER_COMPATIBILITY_DATE,
  FILE_SWEEP_GRACE_MS,
  MAX_PREVIEW_WORKER_NAME_LENGTH,
  MAX_STORED_MODULE_TOTAL_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  UPLOAD_VERSION_OPERATION,
  WORKER_ACTIONS,
  WORKER_SLICE,
  allocateProvisionalVersionId,
  assertSecretNameDoesNotLeakValue,
  assertSecretValueWithinLimit,
  captureLiveBaseline,
  extractLiveRuntimeSettings,
  fetchDeployableLiveVersions,
  fetchLatestWorkerVersionState,
  fetchLiveWorkerSecretNames,
  fetchLiveWorkerSettings,
  fetchLiveWorkerVersionsPage,
  fetchModernWorkerVersion,
  fetchWorkerSubdomainSnapshot,
  fileHandlesForAction,
  isProvisionalVersionId,
  mergeLiveRuntimeSource,
  normalizeDeployVersionInput,
  normalizeRollbackDeploymentInput,
  normalizeSetSubdomainInput,
  projectUploadRuntimeSettings,
  readLegacyBoundToPinnedWorker,
  releaseUploadModules,
  requireBoundHost,
  resolveCreatedWorkerActionFence,
  resolveEffectivePreviewsEnabled,
  validateCreatedWorkerReceiptReplay,
  validateTargetVersionId,
  validateUploadVersionInput,
  verifyPinnedWorkerIdentity,
  workerClient,
  type BoundWorkerActionHost,
  type CreatedWorkerReceipt,
  type NormalizedUploadVersionPayload,
  type PinnedWorkerIdentity,
  type StoredWorkerModule,
  type WorkerActionHost,
  type WorkerActionMap,
  type WorkerLiveBaseline,
  type WorkerTaggedAction,
} from "../worker-script-actions.js";
import type {
  CloudflareWorkerScriptSession,
  DeleteWorkerScriptResult,
  DeployWorkerVersionInput,
  GetScriptContentInput,
  ListWorkerVersionsInput,
  PutWorkerSecretInput,
  RollbackWorkerInput,
  SetWorkerSubdomainInput,
  UploadWorkerVersionInput,
  UploadWorkerVersionResult,
  WorkerBindingSummary,
  WorkerDeploymentResult,
  WorkerDeploymentSummary,
  WorkerJsonValue,
  WorkerRollbackResult,
  WorkerScriptContent,
  WorkerScriptContentModule,
  WorkerScriptSettings,
  WorkerSecretChangeResult,
  SetWorkerSubdomainResult,
  WorkerSecretMetadata,
  WorkerSubdomainStatus,
  WorkerVersionDetail,
  WorkerVersionSummary,
} from "../worker-script-types.js";
import WORKER_SCRIPT_TYPES_CODE from "../worker-script-types.txt";

/** Constructor props for `CloudflareWorkerScriptGatekeeper`. */
export type CloudflareWorkerScriptGatekeeperProps =
  | {
      userObjectId: string;
      accountId: string;
      scriptName: string;
      workerId?: string;
    }
  | {
      creation: { scriptName: string };
    };

function isPendingCreation(
  props: CloudflareWorkerScriptGatekeeperProps,
): props is { creation: { scriptName: string } } {
  return "creation" in props;
}

function isUploadVersionAction(
  action: WorkerTaggedAction,
): action is Extract<
  WorkerTaggedAction,
  { kind: "uploadVersion" | "uploadVersionConfig" | "uploadVersionAwaitDecision" }
> {
  return (
    action.kind === "uploadVersion" ||
    action.kind === "uploadVersionConfig" ||
    action.kind === "uploadVersionAwaitDecision"
  );
}

const DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
const WORKER_LIFECYCLE = WORKER_SLICE.lifecycle!;
const CREATED_WORKER_KEY = WORKER_LIFECYCLE.creation?.receiptStorageKey ?? "createdWorker";
const PENDING_CREATE_DISPATCH_KEY = "pendingCreationDispatch";
const ACTION_JOURNAL_NAMESPACE = "WorkerScriptActions";
const ACTION_JOURNAL_RECORD_PREFIX = `${ACTION_JOURNAL_NAMESPACE}:action:`;
const WORKER_FILE_PREFIX = "WorkerFiles:";
const WORKER_FILE_ALLOCATION_PREFIX = "WorkerFileAlloc:";
const PENDING_SECRET_KV_PREFIX = "PendingSecret:";
const PENDING_SECRET_SCOPE_KV_KEY = "PendingSecretScope";
const STAGED_SUBMISSION_EXPIRED_MESSAGE =
  "Staged submission was not confirmed before its retention window expired and its staged artifacts were released; reject any pending approval and re-stage the action.";
const PENDING_SECRET_LEASE_EXPIRED_MESSAGE =
  "Pending secret payload expired before approval; reject any pending approval and re-stage putSecret to propose a new secret update.";
const PENDING_SECRET_AES_KEY_BYTES = 32;
const PENDING_SECRET_AES_IV_BYTES = 12;

interface PendingCreationDispatch {
  readonly state: "dispatched" | "ambiguous";
  readonly approverUserObjectId: string;
  readonly accountId: string;
  readonly scriptName: string;
  readonly authorityId: string;
  readonly creationFence: string;
  readonly dispatchedAt: number;
  readonly errorMessage?: string;
}

interface EncryptedPendingSecretEntry {
  readonly v: 1;
  readonly ivBase64: string;
  readonly ciphertextBase64: string;
  readonly createdAt: number;
}

type PendingSecretEntry = EncryptedPendingSecretEntry;

function isEncryptedPendingSecretEntry(value: unknown): value is EncryptedPendingSecretEntry {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Record<string, unknown>;
  return (
    candidate["v"] === 1 &&
    typeof candidate["ivBase64"] === "string" &&
    typeof candidate["ciphertextBase64"] === "string" &&
    typeof candidate["createdAt"] === "number"
  );
}

async function encryptPendingSecret(
  plaintext: string,
  aad: string,
): Promise<{
  readonly keyBase64: string;
  readonly ivBase64: string;
  readonly ciphertextBase64: string;
}> {
  const rawKey = new Uint8Array(PENDING_SECRET_AES_KEY_BYTES);
  crypto.getRandomValues(rawKey);
  const iv = new Uint8Array(PENDING_SECRET_AES_IV_BYTES);
  crypto.getRandomValues(iv);
  const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, [
    "encrypt",
  ]);
  const encoded = new TextEncoder().encode(plaintext);
  const additionalData = new TextEncoder().encode(aad);
  const ciphertext = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData },
    cryptoKey,
    encoded,
  );
  return {
    keyBase64: uint8ArrayToBase64(rawKey),
    ivBase64: uint8ArrayToBase64(iv),
    ciphertextBase64: uint8ArrayToBase64(new Uint8Array(ciphertext)),
  };
}

async function decryptPendingSecret(
  entry: EncryptedPendingSecretEntry,
  keyBase64: string,
  aad: string,
): Promise<string | undefined> {
  try {
    const rawKey = new Uint8Array(base64ToUint8Array(keyBase64));
    const iv = new Uint8Array(base64ToUint8Array(entry.ivBase64));
    const ciphertext = new Uint8Array(base64ToUint8Array(entry.ciphertextBase64));
    if (
      rawKey.byteLength !== PENDING_SECRET_AES_KEY_BYTES ||
      iv.byteLength !== PENDING_SECRET_AES_IV_BYTES
    ) {
      return undefined;
    }
    const cryptoKey = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, [
      "decrypt",
    ]);
    const additionalData = new TextEncoder().encode(aad);
    const plaintext = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv, additionalData },
      cryptoKey,
      ciphertext,
    );
    return new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(plaintext);
  } catch {
    return undefined;
  }
}

function runBestEffortCleanup(event: string, step: string, fn: () => void): void {
  try {
    fn();
  } catch (error) {
    const logger = obsContext.createLogger({
      component: "gatekeeper.cloudflare.worker_script",
      vendorId: VENDOR_ID,
    });
    logger.warn("Best-effort cleanup failed; orphan sweep will retry", {
      event,
      failureKind: step,
      error,
    });
  }
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function firstBool(...vals: unknown[]): boolean | undefined {
  return vals.find((v): v is boolean => typeof v === "boolean");
}

async function runBestEffortCleanupAsync(
  event: string,
  step: string,
  fn: () => Promise<void>,
): Promise<void> {
  try {
    await fn();
  } catch (error) {
    const logger = obsContext.createLogger({
      component: "gatekeeper.cloudflare.worker_script",
      vendorId: VENDOR_ID,
    });
    logger.warn("Best-effort cleanup failed; orphan sweep will retry", {
      event,
      failureKind: step,
      error,
    });
  }
}

function isSecretBindingType(type: string): boolean {
  return type === "secret_text" || type === "secret_key";
}

function extractVersionAnnotations(record: unknown): {
  readonly message?: string;
  readonly tag?: string;
  readonly alias?: string;
} {
  const ann = record && typeof record === "object" ? (record as Record<string, unknown>)["annotations"] : undefined;
  if (!ann || typeof ann !== "object") return {};
  const a = ann as Record<string, unknown>;
  const message = nonEmptyString(a["workers/message"]);
  const tag = nonEmptyString(a["workers/tag"]);
  const alias = nonEmptyString(a["workers/alias"]);
  return { ...(message ? { message } : {}), ...(tag ? { tag } : {}), ...(alias ? { alias } : {}) };
}

function mapVersionSummary(
  item: WorkersVersionItemShort | WorkersVersion,
  fallbackId?: string,
): WorkerVersionSummary {
  const rec = item as Record<string, unknown>;
  const meta = (
    "metadata" in rec && rec["metadata"] && typeof rec["metadata"] === "object" ? rec["metadata"] : rec
  ) as { created_on?: string; source?: string; author_email?: string; hasPreview?: boolean };
  const authorEmail = nonEmptyString(meta.author_email);
  return {
    id: nonEmptyString(item.id) ?? fallbackId ?? "",
    ...(typeof item.number === "number" ? { number: item.number } : {}),
    ...(meta.created_on ? { createdOn: meta.created_on } : {}),
    ...(meta.source ? { source: meta.source } : {}),
    ...(authorEmail ? { authorEmail } : {}),
    ...(typeof meta.hasPreview === "boolean" ? { hasPreview: meta.hasPreview } : {}),
    ...extractVersionAnnotations(item),
  };
}

type PartialVersionDetail = Omit<WorkerVersionDetail, "compatibilityFlags"> & {
  readonly compatibilityFlags?: string[];
};

function extractExtraRuntimeSettings(
  runtimeSettings: Record<string, WorkerJsonValue>,
): Record<string, WorkerJsonValue> {
  const extra: Record<string, WorkerJsonValue> = {};
  for (const [k, val] of Object.entries(runtimeSettings)) {
    if (k !== "compatibility_date" && k !== "compatibility_flags" && k !== "usage_model") {
      extra[k] = val;
    }
  }
  return extra;
}

function assertMatchingVersionId(rawId: unknown, requestedId: string, label: string): void {
  if (
    typeof rawId === "string" &&
    rawId.trim().length > 0 &&
    rawId.trim().toLowerCase() !== requestedId
  ) {
    throw new Error(
      `Cloudflare returned ${label} "${rawId.trim()}" for requested version "${requestedId}".`,
    );
  }
}

function mapBindingSummaries(raw: unknown): WorkerBindingSummary[] {
  return Array.isArray(raw)
    ? raw.map((b: { name?: unknown; type?: unknown }) => ({
        name: typeof b?.name === "string" ? b.name : "",
        type: typeof b?.type === "string" ? b.type : "",
      }))
    : [];
}

function mapVersionDetail(
  base: WorkerVersionSummary,
  rawConfig: Record<string, unknown> | null,
  opts: {
    readonly bindings: unknown;
    readonly compatibilityDate?: string;
    readonly compatibilityFlags?: readonly string[];
    readonly usageModel?: string;
    readonly etag?: string;
    readonly handlers?: readonly string[];
  },
): PartialVersionDetail {
  const extraRuntime = extractExtraRuntimeSettings(extractLiveRuntimeSettings(rawConfig).settings);
  return {
    ...base,
    ...(opts.etag ? { etag: opts.etag } : {}),
    ...(opts.handlers ? { handlers: [...opts.handlers] } : {}),
    ...(opts.compatibilityDate ? { compatibilityDate: opts.compatibilityDate } : {}),
    ...(opts.compatibilityFlags ? { compatibilityFlags: [...opts.compatibilityFlags] } : {}),
    ...(opts.usageModel ? { usageModel: opts.usageModel } : {}),
    bindings: mapBindingSummaries(opts.bindings),
    ...(Object.keys(extraRuntime).length > 0 ? { runtimeSettings: extraRuntime } : {}),
  };
}

function mapLegacyVersionDetail(
  v: WorkersVersionItemFull,
  fallbackId: string,
): PartialVersionDetail {
  const res = v.resources;
  const rt = res?.script_runtime;
  const rawConfig =
    res && typeof res === "object"
      ? ({ ...(rt && typeof rt === "object" ? (rt as Record<string, unknown>) : {}), ...(res as Record<string, unknown>) })
      : null;
  return mapVersionDetail(mapVersionSummary(v, fallbackId), rawConfig, {
    bindings: res?.bindings,
    ...(rt?.compatibility_date ? { compatibilityDate: rt.compatibility_date } : {}),
    ...(Array.isArray(rt?.compatibility_flags) ? { compatibilityFlags: rt.compatibility_flags } : {}),
    ...(rt?.usage_model ? { usageModel: rt.usage_model } : {}),
    ...(res?.script?.etag ? { etag: res.script.etag } : {}),
    ...(Array.isArray(res?.script?.handlers) ? { handlers: res.script.handlers } : {}),
  });
}

function mapModernVersionDetail(ver: WorkersVersion, fallbackId: string): PartialVersionDetail {
  return mapVersionDetail(
    mapVersionSummary(ver, fallbackId),
    ver as unknown as Record<string, unknown>,
    {
      bindings: ver.bindings,
      ...(ver.compatibility_date ? { compatibilityDate: ver.compatibility_date } : {}),
      ...(Array.isArray(ver.compatibility_flags) ? { compatibilityFlags: ver.compatibility_flags } : {}),
      ...(ver.usage_model ? { usageModel: ver.usage_model } : {}),
    },
  );
}

function isConfirmedPermissionDenial(err: unknown): boolean {
  if (!(err instanceof CloudflareUpstreamError)) return false;
  const { kind, httpStatus, observerIndeterminate, codes } = err.classification;
  if (observerIndeterminate) return false;
  if (codes.some((code) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(code))) return false;
  if (kind !== "missing_permission" && kind !== "authentication_failed") return false;
  if (!err.explicitEnvelopeFailure && codes.length === 0) return false;
  return httpStatus === 401 || httpStatus === 403 || httpStatus === 200;
}

async function captureNotFound<T>(
  fn: () => Promise<T>,
  opts?: { readonly allowPermissionDenial?: boolean },
): Promise<
  | { readonly found: true; readonly data: T }
  | { readonly found: false; readonly error: unknown; readonly permissionDenied?: true }
> {
  try {
    return { found: true, data: await fn() };
  } catch (err) {
    if (
      err instanceof CloudflareUpstreamError &&
      err.classification.httpStatus === 404 &&
      isConfirmedNotFound(err.classification, err.explicitEnvelopeFailure)
    ) {
      return { found: false, error: err };
    }
    if (opts?.allowPermissionDenial && isConfirmedPermissionDenial(err)) {
      return { found: false, error: err, permissionDenied: true };
    }
    throw err;
  }
}

@validateRpc()
class CloudflareWorkerScriptSessionImpl extends RpcTarget implements CloudflareWorkerScriptSession {
  readonly #host: WorkerActionHost;
  readonly #journal: ActionJournal<WorkerTaggedAction>;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #subresourceId: string | undefined;
  readonly #contentSubresourceId: string | undefined;
  readonly #inFlightSecretHandles: Set<string>;
  readonly #onPendingSecretSettled?: () => Promise<void> | void;
  readonly #listReferencedJournalActions?: (cutoffMs?: number) => readonly WorkerTaggedAction[];
  readonly #reconcileExpiredPendingSecrets?: () => Promise<void>;
  readonly #mutationQueue: SerialTaskQueue;

  constructor(
    host: WorkerActionHost,
    journal: ActionJournal<WorkerTaggedAction>,
    queue: RpcStub<ApprovalQueue>,
    subresourceId: string | undefined,
    contentSubresourceId: string | undefined,
    inFlightSecretHandles: Set<string> = new Set(),
    onPendingSecretSettled?: () => Promise<void> | void,
    listReferencedJournalActions?: (cutoffMs?: number) => readonly WorkerTaggedAction[],
    mutationQueue: SerialTaskQueue = new SerialTaskQueue(),
    reconcileExpiredPendingSecrets?: () => Promise<void>,
  ) {
    super();
    this.#host = host;
    this.#journal = journal;
    this.#queue = queue;
    this.#subresourceId = subresourceId;
    this.#contentSubresourceId = contentSubresourceId;
    this.#inFlightSecretHandles = inFlightSecretHandles;
    this.#onPendingSecretSettled = onPendingSecretSettled;
    this.#listReferencedJournalActions = listReferencedJournalActions;
    this.#mutationQueue = mutationQueue;
    this.#reconcileExpiredPendingSecrets = reconcileExpiredPendingSecrets;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  #boundSubresourceId(bound: BoundWorkerActionHost): string {
    return this.#subresourceId ?? workerScriptSubresourceId(bound.accountId, bound.workerId ?? bound.scriptName);
  }

  #boundContentSubresourceId(bound: BoundWorkerActionHost): string {
    return (
      this.#contentSubresourceId ??
      workerContentSubresourceId(bound.accountId, bound.workerId ?? bound.scriptName)
    );
  }

  async #authorizeRead(
    title: string,
    description: string,
    subresources: string[],
  ): Promise<void> {
    requireBoundHost(this.#host);
    const obs: ObservationDescription = {
      title,
      description,
      ...(subresources.length > 0 ? { subresources } : {}),
    };
    await this.#queue.authorizeObservation(obs);
  }

  #resolveBoundVersionId(rawId: unknown, emptyMessage?: string): string {
    const normalized = validateTargetVersionId(rawId, emptyMessage, { allowProvisional: true });
    if (!isProvisionalVersionId(normalized)) return normalized;
    const resolved = this.#host.versionIds?.resolve(normalized);
    if (!resolved || isProvisionalVersionId(resolved)) {
      throw new Error(
        `Pending Worker version "${normalized}" has not been uploaded yet; wait for uploadVersion to complete before referencing it.`,
      );
    }
    return resolved;
  }

  #findPendingUploadAction(): NormalizedUploadVersionPayload | undefined {
    const pending = this.#journal.listPending();
    if (pending.length !== 1) return undefined;
    const onlyAction = pending[0]!.action;
    return isUploadVersionAction(onlyAction) ? onlyAction.payload : undefined;
  }

  #findPendingUploadProvisionalId(): string | undefined {
    return this.#findPendingUploadAction()?.provisionalVersionId;
  }

  async #assertNoPendingMutation(
    actionLabel: string,
    allowChainedProvisionalVersionIds?: readonly string[],
  ): Promise<void> {
    // Include both `"pending"` and `"claimed"` records so the mutation slot stays occupied
    // while an approved write is mid-apply (`defineActions` claims before dispatching upstream).
    let unresolved = this.#journal.listPending();
    if (
      this.#reconcileExpiredPendingSecrets &&
      unresolved.some((entry) => entry.action.kind === "putSecret")
    ) {
      await runBestEffortCleanupAsync(
        "worker_script.pending_secret_reconcile_failed",
        "reconcile_expired_pending_secrets",
        () => this.#reconcileExpiredPendingSecrets!(),
      );
      unresolved = this.#journal.listPending();
    }
    if (unresolved.length === 0) return;
    if (allowChainedProvisionalVersionIds?.length && unresolved.length === 1) {
      const onlyEntry = unresolved[0]!;
      const onlyAction = onlyEntry.action;
      const onlyRecord = this.#journal.get(onlyEntry.id);
      if (
        onlyRecord?.state === "pending" &&
        isUploadVersionAction(onlyAction) &&
        onlyAction.payload.provisionalVersionId &&
        allowChainedProvisionalVersionIds.includes(onlyAction.payload.provisionalVersionId)
      ) {
        return;
      }
    }
    const first = unresolved[0]!;
    throw new Error(
      `Worker "${this.#host.scriptName}" already has a pending mutation (${first.action.kind}). Approve or reject it before staging ${actionLabel}.`,
    );
  }

  async #assertWorkersAdminScope(actionLabel: string): Promise<void> {
    const grantedScopes = await this.#host.getGrantedScopes();
    const hasAdmin = WORKER_CREATION_SCOPES.every((scope) => grantedScopes.includes(scope));
    if (!hasAdmin) {
      throw new Error(
        `Worker "${this.#host.scriptName}" requires Workers Admin permission (${WORKER_ADMIN_SCOPE}) for ${actionLabel}. Grant Workers Admin on your Cloudflare connection and retry.`,
      );
    }
  }

  #assertSecretMutationDeployState(
    liveDeployments: readonly WorkerDeploymentSummary[],
    latestVersionId: string | null,
    actionLabel: string,
  ): void {
    if (liveDeployments.length === 0) {
      throw new Error(
        `Cannot ${actionLabel} on Worker "${this.#host.scriptName}": Cloudflare requires an active 100% deployment of the latest version before changing secrets. Upload and deploy a version first.`,
      );
    }
    const active = liveDeployments[0]!;
    if (active.versions.length !== 1 || active.versions[0]!.percentage !== 100) {
      throw new Error(
        `Cannot ${actionLabel} on Worker "${this.#host.scriptName}": this gatekeeper's ${actionLabel} action uses Cloudflare's legacy script-level secret endpoint and cannot preserve an active gradual/split deployment (error 10215). To rotate secrets without changing the current rollout, use Cloudflare's version-scoped secret commands (\`wrangler versions secret put/delete\`, https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers); alternatively, deploy a single version at 100% first.`,
      );
    }
    if (!latestVersionId) {
      throw new Error(
        `Cannot ${actionLabel} on Worker "${this.#host.scriptName}": could not verify the Worker's latest version ID against the active 100% deployment. Retry or inspect the Worker's versions before changing secrets.`,
      );
    }
    if (active.versions[0]!.versionId !== latestVersionId) {
      throw new Error(
        `Cannot ${actionLabel} on Worker "${this.#host.scriptName}": this gatekeeper's ${actionLabel} action uses Cloudflare's legacy script-level secret endpoint and cannot preserve an undeployed newer version (${latestVersionId.slice(0, 8)}, error 10215). To rotate secrets without changing the current rollout, use Cloudflare's version-scoped secret commands (\`wrangler versions secret put/delete\`, https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers); alternatively, deploy the latest version at 100% first.`,
      );
    }
  }

  async #submit<K extends keyof WorkerActionMap>(
    kind: K,
    payload: WorkerActionMap[K],
    generationOverride?: string,
    actionLabel: string = kind,
    allowChainedProvisionalVersionIds?: readonly string[],
  ): Promise<void> {
    await this.#mutationQueue.run(async () => {
      // Re-check inside the serialized slot so concurrent calls cannot both pass
      // pre-read guards and queue overlapping mutations against the same baseline.
      await this.#assertNoPendingMutation(actionLabel, allowChainedProvisionalVersionIds);
      const generation = generationOverride ?? (await this.#host.getAuthority());
      const bound = WORKER_ACTIONS.bind(this.#journal, this.#host);
      const stagedPayload = (
        payload && typeof payload === "object"
          ? { ...payload, stagedAt: Date.now() }
          : payload
      ) as WorkerActionMap[K];
      await bound.submit(this.#queue, kind, stagedPayload, { fence: { generation } });
    });
  }

  async #authorizeVersionModules(
    bound: BoundWorkerActionHost,
    raw: {
      id?: string;
      main_module?: string;
      modules: readonly unknown[];
    },
    versionId: string,
    subresourceId: string,
    descriptionSuffix: string,
    omitVersionId?: boolean,
  ): Promise<WorkerScriptContent> {
    const parsed = parseVersionModulesContent({
      scriptName: bound.scriptName,
      versionId: raw.id ?? versionId,
      ...(raw.main_module ? { mainModule: raw.main_module } : {}),
      modules: raw.modules,
    });
    const { versionId: _omittedVersionId, ...withoutVersionId } = parsed;
    const content: WorkerScriptContent = omitVersionId ? withoutVersionId : parsed;
    await this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" script content`,
      `Read ${content.modules.length} module(s) (${content.totalBytes} bytes) for Worker "${bound.scriptName}"${descriptionSuffix}.`,
      [subresourceId],
    );
    return content;
  }

  // ---- Read methods (live state + observer authorization) ----

  async getSettings(): Promise<WorkerScriptSettings> {
    const bound = requireBoundHost(this.#host);
    const { worker: verifiedWorker, value: raw } = await readLegacyBoundToPinnedWorker(bound, () =>
      fetchLiveWorkerSettings(bound),
    );
    const rawRecord = raw as unknown as Record<string, unknown> | null;
    const bindings = mapBindingSummaries(rawRecord?.["bindings"]);
    const { settings: extractedRuntime } = extractLiveRuntimeSettings(rawRecord);
    const compatibilityDate =
      typeof extractedRuntime["compatibility_date"] === "string"
        ? extractedRuntime["compatibility_date"]
        : undefined;
    const compatibilityFlags = Array.isArray(extractedRuntime["compatibility_flags"])
      ? (extractedRuntime["compatibility_flags"] as string[])
      : [];
    const usageModel =
      typeof extractedRuntime["usage_model"] === "string"
        ? extractedRuntime["usage_model"]
        : undefined;
    const extraRuntime = extractExtraRuntimeSettings(extractedRuntime);
    const rawObs = rawRecord?.["observability"] as PinnedWorkerIdentity["observability"];
    const verifiedObs = verifiedWorker?.observability;
    const observabilityEnabled = firstBool(rawObs?.enabled, verifiedObs?.enabled);
    const logsEnabled =
      observabilityEnabled === false ? false : firstBool(rawObs?.logs?.enabled, verifiedObs?.logs?.enabled);
    const logpush = firstBool(rawRecord?.["logpush"], verifiedWorker?.logpush);

    await this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" settings`,
      raw === null
        ? `Read settings for newly created Worker "${bound.scriptName}" (0 uploaded versions).`
        : `Read settings and ${bindings.length} binding summary(ies) for Worker "${bound.scriptName}".`,
      [this.#boundSubresourceId(bound)],
    );

    return {
      scriptName: bound.scriptName,
      ...(compatibilityDate ? { compatibilityDate } : {}),
      compatibilityFlags,
      ...(usageModel ? { usageModel } : {}),
      bindings,
      ...(observabilityEnabled !== undefined ? { observabilityEnabled } : {}),
      ...(logsEnabled !== undefined ? { logsEnabled } : {}),
      ...(logpush !== undefined ? { logpush } : {}),
      ...(Object.keys(extraRuntime).length > 0 ? { runtimeSettings: extraRuntime } : {}),
    };
  }

  async getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent> {
    const bound = requireBoundHost(this.#host);
    const workerRef = bound.workerId ?? bound.scriptName;
    const requestedVersionId = input?.versionId?.trim();
    const client = workerClient(bound, {
      suppressNotFoundWarn: true,
      maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES,
    });
    if (requestedVersionId) {
      const validatedId = validateTargetVersionId(requestedVersionId, undefined, {
        allowProvisional: true,
      });
      const pendingUpload = isProvisionalVersionId(validatedId)
        ? this.#findPendingUploadAction()
        : undefined;
      if (pendingUpload && pendingUpload.provisionalVersionId === validatedId) {
        const modules: WorkerScriptContentModule[] = [];
        let totalBytes = 0;
        for (const mod of pendingUpload.modules) {
          const bytes = await this.#host.files.read(mod.file);
          totalBytes += bytes.byteLength;
          if (totalBytes > MAX_SCRIPT_CONTENT_BYTES) {
            throw new Error(
              `Cloudflare Worker script content exceeded ${MAX_SCRIPT_CONTENT_BYTES} byte limit.`,
            );
          }
          modules.push(decodeWorkerModuleBytes(mod.filename, mod.contentType, bytes));
        }
        const content: WorkerScriptContent = {
          scriptName: bound.scriptName,
          versionId: validatedId,
          mainModule: pendingUpload.mainModule,
          format: "multipart",
          totalBytes,
          modules,
        };
        await this.#authorizeRead(
          `Inspect Worker "${bound.scriptName}" pending script content`,
          `Read ${content.modules.length} staged module(s) (${content.totalBytes} bytes, format=${content.format}) for Worker "${bound.scriptName}".`,
          [this.#boundContentSubresourceId(bound)],
        );
        return content;
      }
      const versionId = this.#resolveBoundVersionId(validatedId);
      if (bound.workerId) {
        await verifyPinnedWorkerIdentity(bound);
        const modern = await orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
            path: { version_id: versionId },
            query: { include: "modules" },
          }),
        );
        const modernVer = modern?.result;
        if (modernVer) {
          assertMatchingVersionId(modernVer.id, versionId, "version");
          if (Array.isArray(modernVer.modules)) {
            return this.#authorizeVersionModules(
              bound,
              { ...modernVer, modules: modernVer.modules },
              versionId,
              workerVersionContentSubresourceId(bound.accountId, workerRef, versionId),
              ` version ${versionId.slice(0, 8)}`,
            );
          }
          throw new Error(
            `Version "${versionId}" was not found or has no readable module source for Worker "${bound.scriptName}".`,
          );
        }
      }
      // Confirmed modern 404 (or unpinned worker): fall back to legacy only if it carries modules.
      const { value: legacy } = await readLegacyBoundToPinnedWorker(bound, () =>
        orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", {
            path: { version_id: versionId },
          }),
        ),
      );
      const rawVersion = legacy?.result as
        | { id?: string; main_module?: string; modules?: readonly unknown[] }
        | undefined;
      if (rawVersion && Array.isArray(rawVersion.modules)) {
        assertMatchingVersionId(rawVersion.id, versionId, "legacy version");
        return this.#authorizeVersionModules(
          bound,
          { ...rawVersion, modules: rawVersion.modules },
          versionId,
          workerLegacyVersionSubresourceId(bound.accountId, workerRef, versionId),
          ` version ${versionId.slice(0, 8)}`,
        );
      }
      throw new Error(
        `Version "${versionId}" was not found or has no readable module source for Worker "${bound.scriptName}".`,
      );
    }

    // Default (omitted versionId): read pinned modern `versions/latest?include=modules`
    // first so uploaded-but-undeployed latest modules (including assets-only empty `modules: []`)
    // are returned without falling back to legacy deployed script bytes.
    if (bound.workerId) {
      await verifyPinnedWorkerIdentity(bound);
      const latestVerResp = await orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
          path: { version_id: "latest" },
          query: { include: "modules" },
        }),
      );
      const latestVer = latestVerResp?.result;
      if (latestVer && Array.isArray(latestVer.modules)) {
        const resolvedVersionId =
          typeof latestVer.id === "string" && latestVer.id.toLowerCase() !== "latest"
            ? latestVer.id
            : undefined;
        const contentSubId =
          resolvedVersionId && CANONICAL_VERSION_UUID_RE.test(resolvedVersionId.trim())
            ? workerVersionContentSubresourceId(
                bound.accountId,
                workerRef,
                resolvedVersionId.trim().toLowerCase(),
              )
            : (this.#contentSubresourceId ?? workerContentSubresourceId(bound.accountId, workerRef));
        return this.#authorizeVersionModules(
          bound,
          { ...latestVer, ...(resolvedVersionId ? { id: resolvedVersionId } : {}), modules: latestVer.modules },
          "latest",
          contentSubId,
          "",
          !resolvedVersionId,
        );
      }
    }

    const { value: raw } = await readLegacyBoundToPinnedWorker(bound, () =>
      cfApiFetchRawBytes(
        bound.getToken,
        "GET",
        `/accounts/${encodeURIComponent(bound.accountId)}/workers/scripts/${encodeURIComponent(bound.scriptName)}`,
        {
          slice: WORKER_SLICE,
          boundValues: { account_id: bound.accountId, script_name: bound.scriptName },
          allowNotFound: true,
        },
      ),
    );
    const content: WorkerScriptContent = raw
      ? await parseWorkerScriptContent(bound.scriptName, raw.contentType, raw.bytes, raw.status)
      : { scriptName: bound.scriptName, format: "empty", totalBytes: 0, modules: [] };
    if (content.format === "empty") {
      const { value: versions } = await readLegacyBoundToPinnedWorker(bound, () =>
        fetchLiveWorkerVersionsPage(bound, { page: 1, perPage: 1 }),
      );
      const isEmpty = (versions ?? []).length === 0;
      if (isEmpty || !raw) {
        await this.#authorizeRead(
          `Inspect Worker "${bound.scriptName}" script content`,
          isEmpty
            ? `Read script content for newly created Worker "${bound.scriptName}" (0 uploaded versions, 0 bytes).`
            : `Read script content for Worker "${bound.scriptName}" (0 bytes).`,
          [isEmpty ? this.#boundSubresourceId(bound) : this.#boundContentSubresourceId(bound)],
        );
        return content;
      }
    }
    await this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" script content`,
      `Read ${content.modules.length} module(s) (${content.totalBytes} bytes, format=${content.format}) for Worker "${bound.scriptName}".`,
      [workerLegacyContentSubresourceId(bound.accountId, workerRef)],
    );
    return content;
  }

  async getSubdomain(): Promise<WorkerSubdomainStatus> {
    const bound = requireBoundHost(this.#host);
    const sub = await fetchWorkerSubdomainSnapshot(bound);
    const effectivePreviews = resolveEffectivePreviewsEnabled(sub);
    await this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" subdomain`,
      `Read workers.dev subdomain status (enabled=${String(sub.enabled)}, previewsEnabled=${String(effectivePreviews)}) for Worker "${bound.scriptName}".`,
      [this.#boundSubresourceId(bound)],
    );
    return {
      enabled: sub.enabled,
      previewsEnabled: effectivePreviews,
      ...(sub.url ? { url: sub.url } : {}),
      ...(sub.previewUrlSuffix ? { previewUrlSuffix: sub.previewUrlSuffix } : {}),
    };
  }

  async listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]> {
    const bound = requireBoundHost(this.#host);
    const page = input?.page ?? 1;
    const perPage = input?.perPage ?? DEFAULT_LIST_VERSIONS_PER_PAGE;
    const { value: items } = await readLegacyBoundToPinnedWorker(bound, () =>
      fetchLiveWorkerVersionsPage(bound, {
        ...(input?.deployable !== undefined ? { deployable: input.deployable } : {}),
        page,
        perPage,
      }),
    );
    const summaries = (items ?? []).map((item) => mapVersionSummary(item));
    const pendingUpload = page === 1 ? this.#findPendingUploadAction() : undefined;
    if (pendingUpload?.provisionalVersionId) {
      summaries.unshift({
        id: pendingUpload.provisionalVersionId,
        ...(pendingUpload.message ? { message: pendingUpload.message } : {}),
        ...(pendingUpload.tag ? { tag: pendingUpload.tag } : {}),
        ...(pendingUpload.alias ? { alias: pendingUpload.alias } : {}),
      });
    }
    await this.#authorizeRead(
      `List versions for Worker "${bound.scriptName}"`,
      `Listed ${summaries.length} version(s) for Worker "${bound.scriptName}" (page=${page}, perPage=${perPage}).`,
      [this.#boundSubresourceId(bound)],
    );
    return summaries;
  }

  async getVersion(versionId: string): Promise<WorkerVersionDetail> {
    const bound = requireBoundHost(this.#host);
    const validatedId = validateTargetVersionId(versionId, undefined, { allowProvisional: true });
    const pendingUpload = isProvisionalVersionId(validatedId)
      ? this.#findPendingUploadAction()
      : undefined;
    if (pendingUpload && pendingUpload.provisionalVersionId === validatedId) {
      const outgoing = pendingUpload.outgoingSettings ?? {};
      const compatibilityDate =
        pendingUpload.compatibilityDate ??
        (typeof outgoing["compatibility_date"] === "string"
          ? outgoing["compatibility_date"]
          : undefined);
      const compatibilityFlags =
        pendingUpload.compatibilityFlags ??
        (Array.isArray(outgoing["compatibility_flags"])
          ? (outgoing["compatibility_flags"] as string[])
          : []);
      const usageModel =
        pendingUpload.usageModel ??
        (typeof outgoing["usage_model"] === "string" ? outgoing["usage_model"] : undefined);
      const extraRuntime = extractExtraRuntimeSettings(outgoing);
      const bindings: WorkerBindingSummary[] = (pendingUpload.bindings ?? []).map((b) => ({
        name: b.name,
        type: b.type,
      }));
      const detail: WorkerVersionDetail = {
        id: validatedId,
        ...(pendingUpload.message ? { message: pendingUpload.message } : {}),
        ...(pendingUpload.tag ? { tag: pendingUpload.tag } : {}),
        ...(pendingUpload.alias ? { alias: pendingUpload.alias } : {}),
        ...(compatibilityDate ? { compatibilityDate } : {}),
        compatibilityFlags: [...compatibilityFlags],
        ...(usageModel ? { usageModel } : {}),
        bindings,
        ...(Object.keys(extraRuntime).length > 0 ? { runtimeSettings: extraRuntime } : {}),
      };
      await this.#authorizeRead(
        `Inspect pending version ${validatedId} of Worker "${bound.scriptName}"`,
        `Read staged version metadata, runtime config, and ${detail.bindings.length} explicit binding summary(ies) for Worker "${bound.scriptName}".`,
        [this.#boundSubresourceId(bound)],
      );
      return detail;
    }
    const normalizedId = this.#resolveBoundVersionId(validatedId);
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const [legacyRead, modernResult] = await Promise.all([
      readLegacyBoundToPinnedWorker(bound, () =>
        captureNotFound(() =>
          client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", {
            path: { version_id: normalizedId },
          }),
        ),
      ),
      bound.workerId
        ? captureNotFound(
            () =>
              client.get(
                "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
                {
                  path: { version_id: normalizedId },
                },
              ),
            { allowPermissionDenial: true },
          )
        : Promise.resolve({ found: false as const, error: undefined }),
    ]);

    const legacyResult = legacyRead.value;
    if (!legacyResult.found && !modernResult.found) {
      if ("permissionDenied" in modernResult && modernResult.permissionDenied) {
        throw modernResult.error;
      }
      throw (
        legacyResult.error ??
        new Error(`Version "${normalizedId}" not found for Worker "${bound.scriptName}".`)
      );
    }

    if (legacyResult.found) {
      assertMatchingVersionId(
        (legacyResult.data.data.result as { id?: unknown } | undefined)?.id,
        normalizedId,
        "legacy version",
      );
    }
    if (modernResult.found) {
      assertMatchingVersionId(modernResult.data.data.result?.id, normalizedId, "version");
    }
    const legacyDetail = legacyResult.found
      ? mapLegacyVersionDetail(
          legacyResult.data.data.result as unknown as WorkersVersionItemFull,
          normalizedId,
        )
      : undefined;
    const modernDetail = modernResult.found
      ? mapModernVersionDetail(modernResult.data.data.result, normalizedId)
      : undefined;

    const mergedRuntimeSettings: Record<string, WorkerJsonValue> = {
      ...modernDetail?.runtimeSettings,
      ...legacyDetail?.runtimeSettings,
    };
    const detail: WorkerVersionDetail = {
      ...(modernDetail ?? legacyDetail!),
      ...legacyDetail,
      id: normalizedId,
      compatibilityFlags:
        legacyDetail?.compatibilityFlags ?? modernDetail?.compatibilityFlags ?? [],
      bindings:
        legacyDetail && legacyDetail.bindings.length > 0
          ? legacyDetail.bindings
          : (modernDetail?.bindings ?? legacyDetail?.bindings ?? []),
      ...(Object.keys(mergedRuntimeSettings).length > 0
        ? { runtimeSettings: mergedRuntimeSettings }
        : {}),
    };

    const workerRef = bound.workerId ?? bound.scriptName;
    const requiredSubresources: string[] = [];
    if (legacyResult.found) {
      requiredSubresources.push(
        workerLegacyVersionSubresourceId(bound.accountId, workerRef, normalizedId),
      );
    }
    if (modernResult.found) {
      requiredSubresources.push(
        workerVersionSubresourceId(bound.accountId, workerRef, normalizedId),
      );
    }

    await this.#authorizeRead(
      `Inspect version ${normalizedId.slice(0, 8)} of Worker "${bound.scriptName}"`,
      `Read version metadata, runtime config, and ${detail.bindings.length} binding summary(ies) for Worker "${bound.scriptName}".`,
      requiredSubresources,
    );
    return detail;
  }

  async #listDeploymentsLive(bound: BoundWorkerActionHost): Promise<WorkerDeploymentSummary[]> {
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const legacy = await readLegacyBoundToPinnedWorker(bound, () =>
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments"),
      ),
    );
    const rawList: WorkersDeployment[] = Array.isArray(legacy.value?.result?.deployments)
      ? legacy.value.result.deployments
      : [];
    return rawList.map((d) => ({
      id: d.id,
      ...(d.created_on ? { createdOn: d.created_on } : {}),
      ...(d.source ? { source: d.source } : {}),
      ...(d.author_email ? { authorEmail: d.author_email } : {}),
      ...(d.annotations?.["workers/message"] ? { message: d.annotations["workers/message"] } : {}),
      versions: (d.versions ?? []).map((v) => ({
        versionId: v.version_id,
        percentage: v.percentage,
      })),
    }));
  }

  async listDeployments(): Promise<WorkerDeploymentSummary[]> {
    const bound = requireBoundHost(this.#host);
    const deployments = await this.#listDeploymentsLive(bound);
    await this.#authorizeRead(
      `List deployments for Worker "${bound.scriptName}"`,
      `Listed ${deployments.length} deployment(s) for Worker "${bound.scriptName}".`,
      [this.#boundSubresourceId(bound)],
    );
    return deployments;
  }

  async listSecrets(): Promise<WorkerSecretMetadata[]> {
    const bound = requireBoundHost(this.#host);
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const { value: resp } = await readLegacyBoundToPinnedWorker(bound, () =>
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/secrets"),
      ),
    );
    const secrets: WorkerSecretMetadata[] = Array.isArray(resp?.result)
      ? resp.result.map((s) => ({ name: s.name, type: s.type }))
      : [];
    await this.#authorizeRead(
      `List secret names for Worker "${bound.scriptName}"`,
      `Listed ${secrets.length} secret metadata entry(ies) for Worker "${bound.scriptName}".`,
      [this.#boundSubresourceId(bound)],
    );
    return secrets;
  }

  // ---- Mutation staging methods (live state + Forge policy evaluation) ----

  async uploadVersion(input: UploadWorkerVersionInput): Promise<UploadWorkerVersionResult> {
    await this.#assertNoPendingMutation("uploadVersion");
    const validated = validateUploadVersionInput(input, this.#host.scriptName);

    const isPending = !this.#host.accountId;
    const {
      baseline: rawBaseline,
      liveSubdomain,
      liveSettingsRaw,
      modernVersionRaw,
      liveSecretNames,
    } = isPending
      ? {
          baseline: {
            latestVersionId: null,
            latestVersionStatus: "empty",
            subdomainEnabled: false,
            previewsEnabled: false,
          } as WorkerLiveBaseline,
          liveSubdomain: { enabled: false, previewsEnabled: false as boolean | null },
          liveSettingsRaw: null as Record<string, unknown> | null,
          modernVersionRaw: null as Record<string, unknown> | null,
          liveSecretNames: [] as readonly string[] | null,
        }
      : await (async () => {
          const bound = requireBoundHost(this.#host);
          // Capture version state BEFORE reading settings/modern version and re-verify AFTER so
          // carry-forward settings and baseline never straddle an external upload.
          const [beforeLatestState, sub, secretNames] = await Promise.all([
            fetchLatestWorkerVersionState(bound),
            fetchWorkerSubdomainSnapshot(bound),
            fetchLiveWorkerSecretNames(bound),
          ]);
          let settingsRaw: Record<string, unknown> | null = null;
          let modernVerRaw: Record<string, unknown> | null = null;
          if (beforeLatestState.status !== "empty") {
            const [settingsRead, modernVer] = await Promise.all([
              readLegacyBoundToPinnedWorker(bound, () => fetchLiveWorkerSettings(bound)),
              beforeLatestState.status === "version" && bound.workerId
                ? fetchModernWorkerVersion(bound, beforeLatestState.versionId)
                : Promise.resolve(null),
            ]);
            settingsRaw = settingsRead.value as unknown as Record<string, unknown> | null;
            modernVerRaw = modernVer;
            const afterLatestState = await fetchLatestWorkerVersionState(bound);
            const changed =
              afterLatestState.status !== beforeLatestState.status ||
              (beforeLatestState.status === "version" &&
                afterLatestState.status === "version" &&
                afterLatestState.versionId !== beforeLatestState.versionId);
            if (changed) {
              const beforeLabel =
                beforeLatestState.status === "version"
                  ? beforeLatestState.versionId
                  : beforeLatestState.status;
              const afterLabel =
                afterLatestState.status === "version"
                  ? afterLatestState.versionId
                  : afterLatestState.status;
              throw new Error(
                `Worker "${bound.scriptName}" latest version changed while staging uploadVersion (before=${beforeLabel}, after=${afterLabel}). Retry uploadVersion against the current Worker state.`,
              );
            }
          }
          return {
            baseline: {
              latestVersionId:
                beforeLatestState.status === "version" ? beforeLatestState.versionId : null,
              latestVersionStatus: beforeLatestState.status,
              subdomainEnabled: sub.enabled,
              previewsEnabled: sub.previewsEnabled,
            } as WorkerLiveBaseline,
            liveSubdomain: sub,
            liveSettingsRaw: settingsRaw,
            modernVersionRaw: modernVerRaw,
            liveSecretNames: secretNames,
          };
        })();

    const isZeroVersion = rawBaseline.latestVersionStatus === "empty";
    if (isZeroVersion && validated.alias !== undefined) {
      throw new Error(
        `uploadVersion cannot set "alias" on the first upload for Worker "${this.#host.scriptName}" because Cloudflare's modern versions API does not support workers/alias annotations.`,
      );
    }

    const liveSettingsBindings = Array.isArray(liveSettingsRaw?.["bindings"])
      ? (liveSettingsRaw["bindings"] as Array<{ name?: string; type?: string }>)
      : null;
    const modernBindingsList = Array.isArray(modernVersionRaw?.["bindings"])
      ? (modernVersionRaw["bindings"] as Array<{ name?: string; type?: string }>)
      : null;
    const mergedLiveBindings = new Map<string, { name?: string; type?: string }>();
    for (const b of [...(modernBindingsList ?? []), ...(liveSettingsBindings ?? [])]) {
      const key =
        typeof b?.name === "string" && b.name.length > 0
          ? `name:${b.name}`
          : `type:${b?.type ?? ""}:${mergedLiveBindings.size}`;
      mergedLiveBindings.set(key, b);
    }
    const liveBindingsList = Array.from(mergedLiveBindings.values());
    // Fail closed when neither `/settings` nor the pinned modern version reports bindings.
    const liveBindingsKnown =
      isZeroVersion || liveSettingsBindings !== null || modernBindingsList !== null;
    const hasLiveBindings = liveBindingsList.length > 0;
    const hasAssetsInSettings =
      Boolean(liveSettingsRaw?.["assets"]) ||
      (liveSettingsBindings ?? []).some((b) => b.type === "assets");
    const hasAssetsInModernVersion =
      Boolean(modernVersionRaw?.["assets"]) ||
      (modernBindingsList ?? []).some((b) => b.type === "assets");
    const hasLiveAssets = hasAssetsInSettings || hasAssetsInModernVersion;
    // `/settings` omits static assets (`WorkersScriptAndVersionSettingsItem` has no `assets` field);
    // only treat absence of static assets as proven when the pinned modern `WorkersVersion` was read.
    const liveAssetsKnown = isZeroVersion || modernVersionRaw !== null || hasAssetsInSettings;
    const hasOutgoingAssetsBinding = (validated.bindings ?? []).some((b) => b.type === "assets");
    const willSendKeepAssets =
      !isZeroVersion &&
      (hasLiveAssets || !liveAssetsKnown) &&
      (validated.keepBindings || hasOutgoingAssetsBinding);

    // Detect whether this upload drops or overwrites any live secret binding (even with
    // keepBindings: true via a non-secret binding of the same name). Secret mutation requires
    // Workers Admin permission at staging AND apply time.
    const knownLiveSecretNames = new Set<string>(liveSecretNames ?? []);
    for (const b of liveBindingsList) {
      if (
        (b.type === "secret_text" || b.type === "secret_key") &&
        typeof b.name === "string" &&
        b.name.length > 0
      ) {
        knownLiveSecretNames.add(b.name);
      }
    }
    const liveSecretsKnown = isZeroVersion || liveSecretNames !== null;
    const touchesLiveBindings = !validated.keepBindings || (validated.bindings?.length ?? 0) > 0;
    const replacesLiveSecret =
      !isZeroVersion &&
      ((!validated.keepBindings && (knownLiveSecretNames.size > 0 || !liveSecretsKnown)) ||
        ((validated.bindings?.length ?? 0) > 0 &&
          (!liveSecretsKnown ||
            validated.bindings!.some((b) => knownLiveSecretNames.has(b.name)))));

    if (replacesLiveSecret) {
      await this.#assertWorkersAdminScope("replacing or removing Worker secrets");
    }

    const baseline: WorkerLiveBaseline = {
      ...rawBaseline,
      ...(!isZeroVersion && touchesLiveBindings && liveSecretNames !== null
        ? { secretNames: liveSecretNames }
        : {}),
    };

    const declaredBindingNames = new Set((validated.bindings ?? []).map((b) => b.name));
    const removedInheritedBindingCount = validated.keepBindings
      ? 0
      : liveBindingsList.filter((b) => b.name && !declaredBindingNames.has(b.name)).length;

    const liveRuntimeSource = mergeLiveRuntimeSource(liveSettingsRaw, modernVersionRaw);
    const { outgoingSettings, runtimeChangedKeys, clearedRuntimeKeys, unmodeledDroppedKeys } =
      projectUploadRuntimeSettings(liveRuntimeSource, validated);

    const injectedDefaultCompatDate =
      isZeroVersion &&
      validated.compatibilityDate === undefined &&
      outgoingSettings["compatibility_date"] === undefined;
    const effectiveCompatibilityDate = injectedDefaultCompatDate
      ? DEFAULT_WORKER_COMPATIBILITY_DATE
      : validated.compatibilityDate;
    const effectiveOutgoingSettings: Record<string, WorkerJsonValue> = injectedDefaultCompatDate
      ? { ...outgoingSettings, compatibility_date: DEFAULT_WORKER_COMPATIBILITY_DATE }
      : outgoingSettings;
    const effectiveRuntimeChangedKeys =
      injectedDefaultCompatDate && !runtimeChangedKeys.includes("compatibility_date")
        ? [...runtimeChangedKeys, "compatibility_date"]
        : runtimeChangedKeys;
    const effectivePreviews = resolveEffectivePreviewsEnabled(liveSubdomain);
    const previewsEnabledKnown = effectivePreviews !== null;
    const previewsEnabled = effectivePreviews === true;

    const evalOp = isZeroVersion ? CREATE_WORKER_VERSION_OPERATION : UPLOAD_VERSION_OPERATION;
    const evalPayload: Record<string, unknown> = {
      keepBindings: validated.keepBindings,
      ...(validated.keepBindings && !isZeroVersion ? { bindings_inherit: "strict" } : {}),
      ...(willSendKeepAssets ? { keep_assets: true } : {}),
      liveBindingsKnown,
      hasLiveBindings,
      liveAssetsKnown,
      hasLiveAssets,
      // `/settings` omits version-scoped runtime fields like `limits` or `placement`; only treat
      // full-replace runtime state as verified when the pinned modern `WorkersVersion` was read.
      liveRuntimeKnown: isZeroVersion || modernVersionRaw !== null,
      runtimeChangedKeys: effectiveRuntimeChangedKeys,
      clearedRuntimeKeys,
      effectiveRuntimeSettings: effectiveOutgoingSettings,
      removedInheritedBindingCount,
      ...(replacesLiveSecret ? { replacesLiveSecret: true } : {}),
      previewsEnabledKnown,
      previewsEnabled,
      ...(validated.alias !== undefined ? { alias: validated.alias } : {}),
      ...(validated.bindings !== undefined ? { bindings: validated.bindings } : {}),
      ...(effectiveCompatibilityDate !== undefined
        ? { compatibilityDate: effectiveCompatibilityDate }
        : {}),
      ...(validated.compatibilityFlags !== undefined
        ? { compatibilityFlags: validated.compatibilityFlags }
        : {}),
      ...(validated.usageModel !== undefined ? { usageModel: validated.usageModel } : {}),
      ...(validated.settings !== undefined ? { settings: validated.settings } : {}),
      ...(unmodeledDroppedKeys.length > 0 ? { unmodeledDroppedKeys } : {}),
    };

    const evalResult = evaluateCompiledOperationPolicy(
      evalOp,
      evalPayload,
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );

    if (this.#listReferencedJournalActions) {
      const referenced = new Set(
        this.#listReferencedJournalActions().flatMap((action) => fileHandlesForAction(action)),
      );
      this.#host.files.pruneUnreferenced(referenced, Date.now() - FILE_SWEEP_GRACE_MS);
    }

    const provisionalVersionId = this.#host.versionIds
      ? allocateProvisionalVersionId(this.#host.versionIds)
      : undefined;
    if (!provisionalVersionId) {
      throw new Error(
        `Worker "${this.#host.scriptName}" host is missing provisional version ID allocator.`,
      );
    }

    const captured: ActionFileReference[] = [];
    try {
      const storedModules: StoredWorkerModule[] = [];
      for (const mod of validated.modules) {
        const file = await this.#host.files.capture(mod.bytes);
        captured.push(file);
        storedModules.push({
          filename: mod.filename,
          contentType: mod.contentType,
          file,
          ...(mod.preview !== undefined ? { preview: mod.preview } : {}),
        });
      }

      const payload: NormalizedUploadVersionPayload = {
        mainModule: validated.mainModule,
        modules: storedModules,
        totalBytes: validated.totalBytes,
        ...(validated.message !== undefined ? { message: validated.message } : {}),
        ...(validated.tag !== undefined ? { tag: validated.tag } : {}),
        ...(validated.alias !== undefined ? { alias: validated.alias } : {}),
        ...(validated.bindings !== undefined ? { bindings: validated.bindings } : {}),
        keepBindings: validated.keepBindings,
        ...(validated.keepBindings && liveBindingsList.length > 0
          ? {
              inheritedBindingTypes: Array.from(
                new Set(
                  liveBindingsList
                    .map((b) => b.type)
                    .filter((t): t is string => typeof t === "string" && t.length > 0),
                ),
              ),
            }
          : {}),
        ...(willSendKeepAssets ? { keepAssets: true } : {}),
        ...(effectiveCompatibilityDate !== undefined
          ? { compatibilityDate: effectiveCompatibilityDate }
          : {}),
        ...(validated.compatibilityFlags !== undefined
          ? { compatibilityFlags: validated.compatibilityFlags }
          : {}),
        ...(validated.usageModel !== undefined ? { usageModel: validated.usageModel } : {}),
        ...(validated.settings !== undefined ? { settings: validated.settings } : {}),
        // Always persist outgoingSettings (even when empty) so applyUploadVersion never falls
        // back to raw payload.settings after a setting key was explicitly cleared with null.
        outgoingSettings: effectiveOutgoingSettings,
        ...(isZeroVersion ? { isZeroVersion: true } : {}),
        provisionalVersionId,
        ...(replacesLiveSecret ? { requiresAdminScope: true } : {}),
        autoApproved: evalResult.autoApprovable,
        baseline,
      };

      const actionKind =
        evalResult.delivery === "await-decision"
          ? "uploadVersionAwaitDecision"
          : !evalResult.autoApprovable
            ? "uploadVersionConfig"
            : "uploadVersion";

      await this.#submit(actionKind, payload, undefined, "uploadVersion");
    } catch (err) {
      runBestEffortCleanup(
        "worker_script.submit_error_cleanup_failed",
        "rollback_upload_files",
        () => {
          const referenced = this.#listReferencedJournalActions
            ? new Set(
                this.#listReferencedJournalActions(0).flatMap((action) =>
                  fileHandlesForAction(action),
                ),
              )
            : new Set<string>();
          for (const file of captured) {
            if (!referenced.has(file.handle)) {
              this.#host.files.delete(file);
            }
          }
        },
      );
      throw err;
    }

    return { scriptName: this.#host.scriptName, versionId: provisionalVersionId };
  }

  async setSubdomain(input: SetWorkerSubdomainInput): Promise<SetWorkerSubdomainResult> {
    const bound = requireBoundHost(this.#host);
    await this.#assertNoPendingMutation("setSubdomain");
    const normalized = normalizeSetSubdomainInput(input, bound.scriptName);
    const [sub, latestVersionState] = await Promise.all([
      fetchWorkerSubdomainSnapshot(bound),
      fetchLatestWorkerVersionState(bound),
    ]);
    const baseline: WorkerLiveBaseline = {
      latestVersionId:
        latestVersionState.status === "version" ? latestVersionState.versionId : null,
      latestVersionStatus: latestVersionState.status,
      subdomainEnabled: sub.enabled,
      previewsEnabled: sub.previewsEnabled,
    };
    const livePreviews = resolveEffectivePreviewsEnabled(sub);
    const effectivePreviews =
      normalized.previewsEnabled !== undefined ? normalized.previewsEnabled : livePreviews;
    if (effectivePreviews === null) {
      throw new Error(
        `Cannot infer current workers.dev preview URL state for Worker "${bound.scriptName}". Pass previewsEnabled explicitly (true or false) to setSubdomain.`,
      );
    }
    if (effectivePreviews === true && bound.scriptName.length > MAX_PREVIEW_WORKER_NAME_LENGTH) {
      throw new Error(
        `Worker name "${bound.scriptName}" is ${bound.scriptName.length} characters; Cloudflare preview URLs require Worker names of ${MAX_PREVIEW_WORKER_NAME_LENGTH} characters or fewer. Pass previewsEnabled: false to update workers.dev without enabling preview URLs.`,
      );
    }

    // Authorize observer access before submitting an approval card or returning live subdomain
    // metadata (url, previewUrlSuffix, or inferred previewsEnabled).
    await this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" workers.dev subdomain before update`,
      `Read workers.dev subdomain status (enabled=${String(sub.enabled)}, previewsEnabled=${String(livePreviews)}) for Worker "${bound.scriptName}".`,
      [this.#boundSubresourceId(bound)],
    );

    await this.#submit("setSubdomain", {
      ...normalized,
      effectivePreviewsEnabled: effectivePreviews,
      baseline,
    });
    return {
      scriptName: bound.scriptName,
      enabled: normalized.enabled,
      previewsEnabled: effectivePreviews,
      ...(sub.url ? { url: sub.url } : {}),
      ...(sub.previewUrlSuffix ? { previewUrlSuffix: sub.previewUrlSuffix } : {}),
    };
  }

  async deployVersion(input: DeployWorkerVersionInput): Promise<WorkerDeploymentResult> {
    const bound = requireBoundHost(this.#host);
    const normalized = normalizeDeployVersionInput(input, { allowProvisional: true });
    const pendingUploadProvId = this.#findPendingUploadProvisionalId();

    const chainedProvIds: string[] = [];
    const callerSplits: Array<{ versionId: string; percentage: number }> = [];
    const internalTargets: Array<{ callerId: string; internalId: string }> = [];
    const seenInternal = new Set<string>();
    for (const split of normalized.versions) {
      const callerId = split.versionId;
      let internalId = callerId;
      if (isProvisionalVersionId(callerId)) {
        const alreadyBound = this.#host.versionIds?.resolve(callerId);
        if (alreadyBound && !isProvisionalVersionId(alreadyBound)) {
          internalId = alreadyBound;
        } else if (pendingUploadProvId && callerId === pendingUploadProvId) {
          chainedProvIds.push(callerId);
        } else {
          throw new Error(
            `Pending Worker version "${callerId}" is not an active upload or a known uploaded version for Worker "${bound.scriptName}".`,
          );
        }
      }
      if (seenInternal.has(internalId)) {
        throw new Error(`Duplicate versionId "${callerId}" in deployment split.`);
      }
      seenInternal.add(internalId);
      callerSplits.push({ versionId: callerId, percentage: split.percentage });
      internalTargets.push({ callerId, internalId });
    }

    await this.#assertNoPendingMutation("deployVersion", chainedProvIds);

    const { deployableIds, baseline } = await this.#loadDeployableVersionsAndBaseline(bound);
    for (const target of internalTargets) {
      if (!isProvisionalVersionId(target.internalId) && !deployableIds.has(target.internalId)) {
        throw new Error(
          `Version "${target.callerId}" is not in the deployable versions list for Worker "${bound.scriptName}". Call listVersions({ deployable: true }) to inspect valid version UUIDs.`,
        );
      }
    }
    await this.#submit(
      "deployVersion",
      { ...normalized, versions: callerSplits, baseline },
      undefined,
      "deployVersion",
      chainedProvIds,
    );
    return {
      scriptName: bound.scriptName,
      versions: callerSplits.map((v) => ({ ...v })),
    };
  }

  async #loadDeployableVersionsAndBaseline(bound: BoundWorkerActionHost): Promise<{
    deployableIds: Set<string | undefined>;
    baseline: WorkerLiveBaseline;
  }> {
    const [deployableVersions, baseline] = await Promise.all([
      fetchDeployableLiveVersions(bound),
      captureLiveBaseline(bound, { includeActiveDeployment: true }),
    ]);
    return { deployableIds: new Set((deployableVersions ?? []).map((v) => v.id)), baseline };
  }

  async #loadSecretMutationContext(
    bound: BoundWorkerActionHost,
    actionLabel: "putSecret" | "deleteSecret",
  ): Promise<{
    baseline: WorkerLiveBaseline;
    rawBindings: Array<{ name?: string; type?: string }>;
  }> {
    const [deployments, baseline, settings] = await Promise.all([
      this.#listDeploymentsLive(bound),
      captureLiveBaseline(bound, {
        includeLatestVersion: true,
        includeActiveDeployment: true,
        includeSecrets: true,
      }),
      readLegacyBoundToPinnedWorker(bound, () => fetchLiveWorkerSettings(bound)),
    ]);
    this.#assertSecretMutationDeployState(
      deployments,
      baseline.latestVersionId ?? null,
      actionLabel,
    );
    const bindingsField = (settings.value as Record<string, unknown> | null)?.["bindings"];
    const rawBindings = Array.isArray(bindingsField)
      ? (bindingsField as Array<{ name?: string; type?: string }>)
      : [];
    return { baseline, rawBindings };
  }

  async rollbackDeployment(input: RollbackWorkerInput): Promise<WorkerRollbackResult> {
    const bound = requireBoundHost(this.#host);
    await this.#assertNoPendingMutation("rollbackDeployment");
    const normalized = normalizeRollbackDeploymentInput(input, { allowProvisional: true });
    const internalVersionId = this.#resolveBoundVersionId(
      normalized.versionId,
      "rollbackDeployment requires a non-empty target versionId.",
    );
    const { deployableIds, baseline } = await this.#loadDeployableVersionsAndBaseline(bound);
    if (!deployableIds.has(internalVersionId)) {
      throw new Error(
        `Target rollback version "${normalized.versionId}" is not in the deployable versions list for Worker "${bound.scriptName}". Call listVersions({ deployable: true }) to inspect valid version UUIDs.`,
      );
    }
    await this.#submit("rollbackDeployment", {
      ...normalized,
      versionId: normalized.versionId,
      baseline,
    });
    return { scriptName: bound.scriptName, versionId: normalized.versionId };
  }

  async putSecret(input: PutWorkerSecretInput): Promise<WorkerSecretChangeResult> {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (!name) throw new Error("Worker secret name must be non-empty.");
    if (typeof input.text !== "string") throw new Error("Worker secret value must be a string.");
    const secretLength = assertSecretValueWithinLimit(input.text);
    assertSecretNameDoesNotLeakValue(name, input.text);
    const bound = requireBoundHost(this.#host);
    await this.#assertWorkersAdminScope("setting secrets");
    await this.#assertNoPendingMutation("putSecret");
    const { baseline, rawBindings } = await this.#loadSecretMutationContext(bound, "putSecret");
    const conflicting = rawBindings.find((b) => b.name === name && b.type !== "secret_text");
    if (conflicting) {
      if (conflicting.type === "secret_key") {
        throw new Error(
          `Cannot set text secret "${name}" on Worker "${bound.scriptName}": a cryptographic key binding of type "secret_key" already exists. Delete the secret first or upload a version replacing it.`,
        );
      }
      throw new Error(
        `Cannot set secret "${name}" on Worker "${bound.scriptName}": a non-secret binding of type "${conflicting.type ?? "unknown"}" with the same name already exists.`,
      );
    }
    const pruneOrphans = (event: string) =>
      runBestEffortCleanupAsync(event, "prune_orphans", async () => {
        await this.#onPendingSecretSettled?.();
      });
    if (this.#onPendingSecretSettled) await pruneOrphans("worker_script.pre_submit_cleanup_failed");
    // Resolve authority BEFORE persisting secret material so an auth error leaves nothing stored.
    const generation = await this.#host.getAuthority();
    const secretHandle = crypto.randomUUID();
    this.#inFlightSecretHandles.add(secretHandle);
    try {
      await this.#host.storePendingSecret?.(secretHandle, input.text);
      await this.#submit("putSecret", { name, secretHandle, secretLength, baseline }, generation);
    } catch (err) {
      await runBestEffortCleanupAsync(
        "worker_script.submit_error_cleanup_failed",
        "rollback_put_secret",
        async () => {
          const referenced = this.#listReferencedJournalActions?.(0).some(
            (action) => action.kind === "putSecret" && action.payload.secretHandle === secretHandle,
          );
          if (!referenced) await this.#host.deletePendingSecret?.(secretHandle);
        },
      );
      throw err;
    } finally {
      this.#inFlightSecretHandles.delete(secretHandle);
      await pruneOrphans("worker_script.post_submit_cleanup_failed");
    }
    return { scriptName: bound.scriptName, name };
  }

  async deleteSecret(name: string): Promise<WorkerSecretChangeResult> {
    const bound = requireBoundHost(this.#host);
    await this.#assertWorkersAdminScope("deleting secrets");
    await this.#assertNoPendingMutation("deleteSecret");
    const trimmed = typeof name === "string" ? name.trim() : "";
    if (!trimmed) throw new Error("Worker secret name must be non-empty.");
    const { baseline, rawBindings } = await this.#loadSecretMutationContext(bound, "deleteSecret");
    const liveSecretNames = baseline.secretNames ?? [];
    const hasSecret =
      liveSecretNames.includes(trimmed) ||
      rawBindings.some(
        (b) => b.name === trimmed && typeof b.type === "string" && isSecretBindingType(b.type),
      );
    if (!hasSecret) {
      const nonSecret = rawBindings.find(
        (b) => b.name === trimmed && typeof b.type === "string" && !isSecretBindingType(b.type),
      );
      if (nonSecret) {
        throw new Error(
          `Cannot delete secret "${trimmed}" on Worker "${bound.scriptName}": "${trimmed}" is a non-secret binding of type "${nonSecret.type}", not a secret.`,
        );
      }
      throw new Error(`Secret "${trimmed}" does not exist on Worker "${bound.scriptName}".`);
    }

    await this.#submit("deleteSecret", { name: trimmed, baseline });
    return { scriptName: bound.scriptName, name: trimmed };
  }

  async deleteScript(): Promise<DeleteWorkerScriptResult> {
    const bound = requireBoundHost(this.#host);
    await this.#assertWorkersAdminScope("deleting Worker script");
    await this.#assertNoPendingMutation("deleteScript");
    const baseline = await captureLiveBaseline(bound, {
      includeLatestVersion: true,
      includeActiveDeployment: true,
      includeSubdomain: true,
    });
    await this.#submit("deleteScript", { baseline });
    return { scriptName: bound.scriptName };
  }
}

/**
 * Capability-scoped Durable Object gatekeeper for a single Cloudflare Worker script.
 */
@validateRpc()
export class CloudflareWorkerScriptGatekeeper
  extends DurableObject<Cloudflare.Env, CloudflareWorkerScriptGatekeeperProps>
  implements Gatekeeper<CloudflareWorkerScriptSession>
{
  readonly #journal: ActionJournal<WorkerTaggedAction>;
  readonly #files: ActionFileStore;
  readonly #versionIds: ProvisionalIds<string>;
  #cachedHost: WorkerActionHost | undefined;
  readonly #creationQueue = new SerialTaskQueue();
  readonly #mutationQueue = new SerialTaskQueue();
  readonly #inFlightSecretHandles = new Set<string>();
  readonly #inFlightApplyIds = new Set<number>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#journal = new ActionJournal<WorkerTaggedAction>(ctx.storage.kv, {
      namespace: ACTION_JOURNAL_NAMESPACE,
    });
    this.#files = new ActionFileStore(ctx.storage, {
      filePrefix: WORKER_FILE_PREFIX,
      allocationPrefix: WORKER_FILE_ALLOCATION_PREFIX,
      maxFileBytes: MAX_UPLOAD_TOTAL_BYTES,
      maxTotalBytes: MAX_STORED_MODULE_TOTAL_BYTES,
    });
    this.#versionIds = new ProvisionalIds<string>(ctx.storage.kv, {
      namespace: "worker-ver",
      isProvisional: isProvisionalVersionId,
    });
  }

  #getOrCreateCreationFence(): string {
    return getOrCreateCreationFence(this.ctx.storage.kv, WORKER_LIFECYCLE, generateNonce);
  }

  #getCreatedWorkerReceipt(): CreatedWorkerReceipt | undefined {
    return this.ctx.storage.kv.get<CreatedWorkerReceipt>(CREATED_WORKER_KEY);
  }

  #getUserAccount() {
    const props = this.ctx.props;
    if (isPendingCreation(props)) return undefined;
    return this.ctx.exports.UserAccount.get(
      this.ctx.exports.UserAccount.idFromString(props.userObjectId),
    );
  }

  #getPendingSecretScope(): string | undefined {
    return this.ctx.storage.kv.get<string>(PENDING_SECRET_SCOPE_KV_KEY);
  }

  #getOrCreatePendingSecretScope(): string {
    const existing = this.#getPendingSecretScope();
    if (existing) return existing;
    const scope = crypto.randomUUID();
    this.ctx.storage.kv.put(PENDING_SECRET_SCOPE_KV_KEY, scope);
    return scope;
  }

  #stagedRecordCreatedAt(record: { readonly action: WorkerTaggedAction }): number | undefined {
    const stagedAt = (record.action.payload as { readonly stagedAt?: unknown } | undefined)
      ?.stagedAt;
    if (typeof stagedAt === "number" && Number.isFinite(stagedAt)) {
      return stagedAt;
    }
    if (record.action.kind === "putSecret") {
      const entry = this.ctx.storage.kv.get<string | PendingSecretEntry>(
        `${PENDING_SECRET_KV_PREFIX}${record.action.payload.secretHandle}`,
      );
      if (
        entry &&
        typeof entry === "object" &&
        typeof entry.createdAt === "number" &&
        Number.isFinite(entry.createdAt)
      ) {
        return entry.createdAt;
      }
    }
    if (isUploadVersionAction(record.action)) {
      for (const mod of record.action.payload.modules) {
        const alloc = this.ctx.storage.kv.get<{ readonly createdAt?: unknown }>(
          `${WORKER_FILE_ALLOCATION_PREFIX}${mod.file.handle}`,
        );
        if (alloc && typeof alloc === "object" && typeof alloc.createdAt === "number" && Number.isFinite(alloc.createdAt)) {
          return alloc.createdAt;
        }
      }
    }
    return undefined;
  }

  #listStagedJournalRecords(): Array<{
    id: number;
    record: NonNullable<ReturnType<ActionJournal<WorkerTaggedAction>["get"]>>;
  }> {
    const out: Array<{
      id: number;
      record: NonNullable<ReturnType<ActionJournal<WorkerTaggedAction>["get"]>>;
    }> = [];
    for (const [key] of this.ctx.storage.kv.list({ prefix: ACTION_JOURNAL_RECORD_PREFIX })) {
      const suffix = key.slice(ACTION_JOURNAL_RECORD_PREFIX.length);
      if (!/^[1-9]\d*$/.test(suffix)) continue;
      const id = Number(suffix);
      const record = this.#journal.get(id);
      if (record && record.state === "staged") out.push({ id, record });
    }
    return out;
  }

  #reconcileStaleStagedActions(cutoffMs: number): readonly string[] {
    const retiredSecretHandles: string[] = [];
    for (const { id, record } of this.#listStagedJournalRecords()) {
      const createdAt = this.#stagedRecordCreatedAt(record);
      if (createdAt === undefined || createdAt >= cutoffMs) continue;
      if (isUploadVersionAction(record.action)) {
        releaseUploadModules(record.action.payload, this.#getHost());
      } else if (record.action.kind === "putSecret") {
        this.ctx.storage.kv.delete(
          `${PENDING_SECRET_KV_PREFIX}${record.action.payload.secretHandle}`,
        );
        retiredSecretHandles.push(record.action.payload.secretHandle);
      }
      this.#journal.markFailed(id, STAGED_SUBMISSION_EXPIRED_MESSAGE);
    }
    return retiredSecretHandles;
  }

  async #hasPendingSecretLease(handle: string): Promise<boolean> {
    const account = this.#getUserAccount();
    const scope = this.#getPendingSecretScope();
    if (!account || !scope) return false;
    return account.hasStagedSecretKey(scope, handle);
  }

  async #reconcileExpiredPendingSecrets(
    cutoffMs = Date.now() - FILE_SWEEP_GRACE_MS,
  ): Promise<void> {
    const pendingEntries = this.#journal.listPending();
    for (const entry of pendingEntries) {
      if (entry.action.kind !== "putSecret") continue;
      if (this.#inFlightApplyIds.has(entry.id)) continue;
      const current = this.#journal.get(entry.id);
      if (!current || current.state !== "pending") continue;
      const handle = entry.action.payload.secretHandle;
      const localEntry = this.ctx.storage.kv.get<unknown>(`${PENDING_SECRET_KV_PREFIX}${handle}`);
      const localMissingOrExpired =
        !isEncryptedPendingSecretEntry(localEntry) ||
        (typeof localEntry.createdAt === "number" &&
          Number.isFinite(localEntry.createdAt) &&
          localEntry.createdAt <= cutoffMs);
      if (!localMissingOrExpired) {
        const hasLease = await this.#hasPendingSecretLease(handle);
        if (hasLease) continue;
      }
      // Re-check after awaiting remote lease inspection so an in-flight apply is never retired.
      if (this.#inFlightApplyIds.has(entry.id)) continue;
      const latest = this.#journal.get(entry.id);
      if (!latest || latest.state !== "pending") continue;
      this.#journal.markFailed(entry.id, PENDING_SECRET_LEASE_EXPIRED_MESSAGE);
      this.ctx.storage.kv.delete(`${PENDING_SECRET_KV_PREFIX}${handle}`);
      if (localMissingOrExpired) {
        await runBestEffortCleanupAsync(
          "worker_script.expired_secret_cleanup_failed",
          "delete_expired_secret_key",
          () => this.#deletePendingSecret(handle),
        );
      }
    }
  }

  #listReferencedJournalActions(
    cutoffMs = Date.now() - FILE_SWEEP_GRACE_MS,
  ): readonly WorkerTaggedAction[] {
    const pending = this.#journal.listPending();
    const seenIds = new Set(pending.map((entry) => entry.id));
    const actions: WorkerTaggedAction[] = pending.map((entry) => entry.action);
    for (const { id, record } of this.#listStagedJournalRecords()) {
      if (seenIds.has(id)) continue;
      if (cutoffMs > 0) {
        const createdAt = this.#stagedRecordCreatedAt(record);
        if (createdAt !== undefined && createdAt < cutoffMs) continue;
      }
      seenIds.add(id);
      actions.push(record.action);
    }
    return actions;
  }

  async #storePendingSecret(handle: string, value: string): Promise<void> {
    const key = `${PENDING_SECRET_KV_PREFIX}${handle}`;
    const account = this.#getUserAccount();
    if (!account) {
      throw new Error(
        "Cannot stage Worker secret before Worker creation is bound to a Cloudflare account.",
      );
    }
    const createdAt = Date.now();
    const scope = this.#getOrCreatePendingSecretScope();
    const { keyBase64, ivBase64, ciphertextBase64 } = await encryptPendingSecret(
      value,
      `${scope}:${handle}`,
    );
    await account.storeStagedSecretKey(scope, handle, keyBase64, createdAt + FILE_SWEEP_GRACE_MS);
    const entry: EncryptedPendingSecretEntry = {
      v: 1,
      ivBase64,
      ciphertextBase64,
      createdAt,
    };
    try {
      this.ctx.storage.kv.put<PendingSecretEntry>(key, entry);
    } catch (err) {
      await runBestEffortCleanupAsync(
        "worker_script.submit_error_cleanup_failed",
        "rollback_staged_secret_key",
        async () => {
          await account.deleteStagedSecretKey(scope, handle);
        },
      );
      throw err;
    }
  }

  async #readPendingSecret(handle: string): Promise<string | undefined> {
    const key = `${PENDING_SECRET_KV_PREFIX}${handle}`;
    const entry = this.ctx.storage.kv.get<unknown>(key);
    const account = this.#getUserAccount();
    const scope = this.#getPendingSecretScope();
    if (isEncryptedPendingSecretEntry(entry) && account && scope) {
      const keyBase64 = await account.readStagedSecretKey(scope, handle);
      const plaintext =
        keyBase64 !== undefined
          ? await decryptPendingSecret(entry, keyBase64, `${scope}:${handle}`)
          : undefined;
      if (plaintext !== undefined) return plaintext;
    }
    if (entry !== undefined) this.ctx.storage.kv.delete(key);
    return undefined;
  }

  async #deletePendingSecret(handle: string): Promise<void> {
    this.ctx.storage.kv.delete(`${PENDING_SECRET_KV_PREFIX}${handle}`);
    const account = this.#getUserAccount();
    const scope = this.#getPendingSecretScope();
    if (account && scope) {
      await account.deleteStagedSecretKey(scope, handle);
    }
  }

  #pruneLocalPendingSecrets(
    referencedHandles: ReadonlySet<string>,
    createdBeforeMs?: number,
  ): void {
    const pendingEntries = Array.from(
      this.ctx.storage.kv.list<string | PendingSecretEntry>({ prefix: PENDING_SECRET_KV_PREFIX }),
    );
    for (const [key, entry] of pendingEntries) {
      const handle = key.slice(PENDING_SECRET_KV_PREFIX.length);
      if (referencedHandles.has(handle) || this.#inFlightSecretHandles.has(handle)) continue;
      if (
        createdBeforeMs !== undefined &&
        entry &&
        typeof entry === "object" &&
        "createdAt" in entry &&
        typeof entry.createdAt === "number" &&
        entry.createdAt >= createdBeforeMs
      ) {
        continue;
      }
      this.ctx.storage.kv.delete(key);
    }
  }

  #pruneOrphanedPendingSecretsLocal(createdBeforeMs?: number): readonly string[] {
    const cutoffMs = createdBeforeMs ?? Date.now() - FILE_SWEEP_GRACE_MS;
    const retiredSecretHandles = this.#reconcileStaleStagedActions(cutoffMs);
    const referencedActions = this.#listReferencedJournalActions(cutoffMs);
    const referencedFiles = new Set<string>(
      referencedActions.flatMap((action) => fileHandlesForAction(action)),
    );
    const referencedSecretHandles = new Set<string>(this.#inFlightSecretHandles);
    for (const action of referencedActions) {
      if (action.kind === "putSecret") {
        referencedSecretHandles.add(action.payload.secretHandle);
      }
    }
    this.#files.pruneUnreferenced(referencedFiles, cutoffMs);
    this.#pruneLocalPendingSecrets(referencedSecretHandles, createdBeforeMs);
    return retiredSecretHandles;
  }

  async #pruneOrphanedPendingSecrets(createdBeforeMs?: number): Promise<void> {
    const cutoffMs = createdBeforeMs ?? Date.now() - FILE_SWEEP_GRACE_MS;
    await this.#reconcileExpiredPendingSecrets(cutoffMs);
    const retiredSecretHandles = this.#pruneOrphanedPendingSecretsLocal(createdBeforeMs);
    // Delete only explicitly retired handles rather than bulk-pruning against a snapshot,
    // which could race across Durable Object stubs and remove a newly stored key lease.
    // Unreferenced crash-orphaned remote key leases expire via UserAccount's TTL alarm.
    for (const handle of retiredSecretHandles) {
      if (this.#inFlightSecretHandles.has(handle)) continue;
      await this.#deletePendingSecret(handle);
    }
  }

  #getHost(): WorkerActionHost {
    if (this.#cachedHost) return this.#cachedHost;
    const props = this.ctx.props;
    const secretOps = {
      storePendingSecret: (handle: string, value: string) =>
        this.#storePendingSecret(handle, value),
      readPendingSecret: (handle: string) => this.#readPendingSecret(handle),
      deletePendingSecret: (handle: string) => this.#deletePendingSecret(handle),
    };

    if (isPendingCreation(props)) {
      const scriptName = assertCreatableWorkerScriptName(props.creation.scriptName);
      this.#cachedHost = {
        accountId: undefined,
        scriptName,
        workerId: undefined,
        files: this.#files,
        getToken: () => {
          throw new Error(`Worker "${scriptName}" has not been created yet.`);
        },
        getAdminToken: () => {
          throw new Error(`Worker "${scriptName}" has not been created yet.`);
        },
        getAuthority: async () => this.#getOrCreateCreationFence(),
        getGrantedScopes: async () => [],
        versionIds: this.#versionIds,
        ...secretOps,
      };
      return this.#cachedHost;
    }

    const accountId = props.accountId;
    const scriptName = assertWorkerScriptName(props.scriptName);
    const userObjectId = props.userObjectId;
    const workerId = props.workerId;
    this.#cachedHost = {
      accountId,
      scriptName,
      workerId,
      files: this.#files,
      getToken: (opts?: AccessTokenOptions) =>
        resolvePlatformToken(this.ctx.exports, userObjectId, opts),
      getAdminToken: (opts?: AccessTokenOptions) =>
        resolveWorkerAdminPlatformToken(this.ctx.exports, userObjectId, opts),
      getAuthority: () => resolvePlatformAuthority(this.ctx.exports, userObjectId, accountId),
      getGrantedScopes: () =>
        this.ctx.exports.UserAccount.get(
          this.ctx.exports.UserAccount.idFromString(userObjectId),
        ).getGrantedScopes(),
      withExclusiveWorkerMutationLock: <T>(fn: () => Promise<T>) =>
        withWorkerMutationLock(this.ctx.exports, accountId, workerId ?? scriptName, fn),
      versionIds: this.#versionIds,
      ...secretOps,
    };
    return this.#cachedHost;
  }

  async describe(): Promise<ResourceDescription> {
    await runBestEffortCleanupAsync("worker_script.orphan_sweep_failed", "prune_orphans", () =>
      this.#pruneOrphanedPendingSecrets(),
    );
    if (isPendingCreation(this.ctx.props)) {
      const scriptName = assertCreatableWorkerScriptName(this.ctx.props.creation.scriptName);
      return {
        url: `${DASHBOARD_ORIGIN}/workers-and-pages`,
        title: `Cloudflare Worker: ${scriptName}`,
        snippet: `Pending new Cloudflare Worker "${scriptName}" (created when approved)`,
        suggestedBindingName: "cloudflareWorker",
        tsType: "CloudflareWorkerScriptSession",
      };
    }
    const host = requireBoundHost(this.#getHost());
    return {
      url: workerScriptUrl(host.accountId, host.scriptName),
      title: `Cloudflare Worker: ${host.scriptName}`,
      snippet: `Upload versions, deploy traffic splits, inspect settings/deployments, and manage secrets for Worker "${host.scriptName}"`,
      suggestedBindingName: "cloudflareWorker",
      tsType: "CloudflareWorkerScriptSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return WORKER_SCRIPT_TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return WORKER_ACTIONS.bind(this.#journal, this.#getHost()).autoApprovableKinds();
  }

  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>,
  ): Promise<CloudflareWorkerScriptSession> {
    const host = this.#getHost();
    const workerRef = host.workerId ?? host.scriptName;
    const subId = host.accountId ? workerScriptSubresourceId(host.accountId, workerRef) : undefined;
    const contentSubId = host.accountId
      ? workerContentSubresourceId(host.accountId, workerRef)
      : undefined;
    await runBestEffortCleanupAsync("worker_script.orphan_sweep_failed", "prune_orphans", () =>
      this.#pruneOrphanedPendingSecrets(),
    );
    return new CloudflareWorkerScriptSessionImpl(
      host,
      this.#journal,
      approvalQueue.dup(),
      subId,
      contentSubId,
      this.#inFlightSecretHandles,
      () => this.#pruneOrphanedPendingSecrets(),
      (cutoffMs) => this.#listReferencedJournalActions(cutoffMs),
      this.#mutationQueue,
      () => this.#reconcileExpiredPendingSecrets(),
    );
  }

  async applyCreation(
    creator: Fetcher<GatekeeperUserVerifier>,
    configuration: string | null,
  ): Promise<{ class: DurableObjectClass<Gatekeeper<any>>; resourceUrl: string }> {
    if (!isPendingCreation(this.ctx.props)) {
      throw new Error("Cloudflare Worker gatekeeper is already bound to a resource.");
    }
    if (!configuration) {
      throw new Error("Choose a Cloudflare account to create the Worker in.");
    }
    const { accountId } = parseWorkerCreationConfiguration(configuration);
    const scriptName = assertCreatableWorkerScriptName(this.ctx.props.creation.scriptName);
    const approverUserObjectId = await (
      creator as Fetcher<CloudflareVerifierApi>
    ).getUserObjectId();

    const run = async (): Promise<{
      class: DurableObjectClass<Gatekeeper<any>>;
      resourceUrl: string;
    }> => {
      const existingReceipt = this.ctx.storage.kv.get<CreatedWorkerReceipt>(CREATED_WORKER_KEY);
      if (existingReceipt) {
        const verified = validateCreatedWorkerReceiptReplay(
          existingReceipt,
          approverUserObjectId,
          accountId,
          scriptName,
        );
        return {
          class: this.ctx.exports.CloudflareWorkerScriptGatekeeper({
            props: {
              userObjectId: verified.userObjectId,
              accountId: verified.accountId,
              scriptName: verified.scriptName,
              ...(verified.workerId ? { workerId: verified.workerId } : {}),
            },
          }),
          resourceUrl: workerScriptUrl(verified.accountId, verified.scriptName),
        };
      }

      const pendingDispatch = this.ctx.storage.kv.get<PendingCreationDispatch>(
        PENDING_CREATE_DISPATCH_KEY,
      );
      if (pendingDispatch) {
        throw new Error(
          `Creation of Cloudflare Worker "${pendingDispatch.scriptName}" in account ${pendingDispatch.accountId} previously ended with an ambiguous outcome (${pendingDispatch.errorMessage ?? "transport interrupted before reply"}) and may already exist on Cloudflare. Verify in ${DASHBOARD_ORIGIN}/${pendingDispatch.accountId}/workers-and-pages and connect the existing Worker directly, or delete it and request a new Worker.`,
        );
      }

      const accountStub = this.ctx.exports.UserAccount.get(
        this.ctx.exports.UserAccount.idFromString(approverUserObjectId),
      );
      const [grantedScopes, authorityId] = await Promise.all([
        accountStub.getGrantedScopes(),
        resolvePlatformAuthority(this.ctx.exports, approverUserObjectId, accountId),
      ]);
      if (!WORKER_CREATION_SCOPES.every((scope) => grantedScopes.includes(scope))) {
        const hasEditor = WORKER_SCRIPT_SCOPES.every((scope) => grantedScopes.includes(scope));
        throw new Error(
          hasEditor
            ? `Creating a Cloudflare Worker requires Workers Admin permission (${WORKER_ADMIN_SCOPE}). Grant Workers Admin on your Cloudflare connection and approve again.`
            : `This Cloudflare connection does not have Workers Admin permission (${WORKER_CREATION_SCOPES.join(", ")}). Grant Workers Admin on your Cloudflare connection and approve again.`,
        );
      }

      const getToken = (opts?: AccessTokenOptions) =>
        resolveWorkerAdminPlatformToken(this.ctx.exports, approverUserObjectId, opts);
      await getToken({ forceRefresh: false });

      const client = createCloudflareClient(
        getToken,
        {
          slice: WORKER_SLICE,
          boundValues: { account_id: accountId, script_name: scriptName, worker_id: scriptName },
        },
        { mode: "write" },
      );
      const creationFence = this.#getOrCreateCreationFence();
      const pendingIntent: PendingCreationDispatch = {
        state: "dispatched",
        approverUserObjectId,
        accountId,
        scriptName,
        authorityId,
        creationFence,
        dispatchedAt: Date.now(),
      };
      this.ctx.storage.kv.put(PENDING_CREATE_DISPATCH_KEY, pendingIntent);

      let created: { id?: string; name?: string } | undefined;
      try {
        const { data } = await client.post("/accounts/{account_id}/workers/workers", {
          path: { account_id: accountId },
          body: {
            name: scriptName,
            observability: { enabled: true },
            subdomain: { enabled: false, previews_enabled: false },
          },
        });
        created = data.result;
      } catch (err) {
        if (err instanceof CloudflareAuthUnavailableError) {
          this.ctx.storage.kv.delete(PENDING_CREATE_DISPATCH_KEY);
          throw err;
        }
        if (err instanceof CloudflareUpstreamError) {
          const status = err.classification.httpStatus;
          if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
            this.ctx.storage.kv.delete(PENDING_CREATE_DISPATCH_KEY);
            if (isCreationConflictStatus(WORKER_LIFECYCLE, status)) {
              throw new Error(
                `A Cloudflare Worker named "${scriptName}" already exists in account ${accountId}. Connect the existing Worker instead, or request a new Worker with a different name.`,
                { cause: err },
              );
            }
            if (isCreationForbiddenStatus(WORKER_LIFECYCLE, status)) {
              throw new Error(
                `Cloudflare rejected Worker creation with HTTP 403 (missing Workers Admin permission on the OAuth connection or target Cloudflare account ${accountId}).`,
                { cause: err },
              );
            }
            throw err;
          }
        }
        const errorMessage = err instanceof Error ? err.message : String(err);
        this.ctx.storage.kv.put(PENDING_CREATE_DISPATCH_KEY, {
          ...pendingIntent,
          state: "ambiguous",
          errorMessage,
        } satisfies PendingCreationDispatch);
        throw new Error(
          `Cloudflare Worker creation for "${scriptName}" in account ${accountId} had an ambiguous outcome (${errorMessage}) and will not be automatically replayed. Verify in ${DASHBOARD_ORIGIN}/${accountId}/workers-and-pages and connect the existing Worker directly, or delete it and request a new Worker.`,
          { cause: err },
        );
      }

      const createdWorkerId =
        typeof created?.id === "string" && created.id.trim().length > 0 ? created.id : undefined;
      if (!createdWorkerId) {
        const errorMessage =
          "Cloudflare accepted Worker creation without returning an immutable Worker ID";
        this.ctx.storage.kv.put(PENDING_CREATE_DISPATCH_KEY, {
          ...pendingIntent,
          state: "ambiguous",
          errorMessage,
        } satisfies PendingCreationDispatch);
        throw new Error(
          `${errorMessage} for "${scriptName}" in account ${accountId}. Verify in ${DASHBOARD_ORIGIN}/${accountId}/workers-and-pages and connect the existing Worker directly.`,
        );
      }

      assertLifecycleTransition(WORKER_LIFECYCLE, "pending-creation", "bound");
      const receipt: CreatedWorkerReceipt = {
        userObjectId: approverUserObjectId,
        accountId,
        scriptName,
        authorityId,
        creationFence,
        workerId: createdWorkerId,
      };
      this.ctx.storage.kv.put(CREATED_WORKER_KEY, receipt);
      this.ctx.storage.kv.delete(PENDING_CREATE_DISPATCH_KEY);

      return {
        class: this.ctx.exports.CloudflareWorkerScriptGatekeeper({
          props: {
            userObjectId: approverUserObjectId,
            accountId,
            scriptName,
            workerId: createdWorkerId,
          },
        }),
        resourceUrl: workerScriptUrl(accountId, scriptName),
      };
    };

    return this.#creationQueue.run(run);
  }

  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  async removeObserver(_id: string): Promise<void> {}

  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    await runBestEffortCleanupAsync("worker_script.orphan_sweep_failed", "prune_orphans", () =>
      this.#pruneOrphanedPendingSecrets(),
    );
    if (isPendingCreation(this.ctx.props)) {
      return { allowedObserverIds: [] };
    }
    const host = requireBoundHost(this.#getHost());
    const workerRef = host.workerId ?? host.scriptName;
    const expectedAccountId = host.accountId.toLowerCase();
    const isAllowedSubresource = (sub: string): boolean => {
      const parsed = parseCloudflareProbeTarget(sub);
      return (
        parsed !== null &&
        parsed.kind !== "account" &&
        parsed.accountId === expectedAccountId &&
        parsed.workerId === workerRef
      );
    };
    if (subresources.some((sub) => !isAllowedSubresource(sub))) {
      return { allowedObserverIds: [] };
    }
    return verifyCloudflareSubresourceAccess(observers, subresources);
  }

  async applyAction(action: number, gitcache?: RpcStub<GitCache>): Promise<void> {
    const props = this.ctx.props;
    if (isPendingCreation(props)) {
      requireBoundHost(this.#getHost());
      return;
    }
    const record = this.#journal.get(action);
    const needsAuthority =
      !this.#journal.wasApplied(action) &&
      record !== undefined &&
      record.state !== "applied" &&
      record.state !== "failed" &&
      !(record.state === "claimed" && !this.#inFlightApplyIds.has(action));

    let generation: string | undefined;
    if (needsAuthority) {
      let currentAuthority: string | undefined;
      try {
        currentAuthority = await this.#getHost().getAuthority();
      } catch (err) {
        const latest = this.#journal.get(action);
        if (
          !this.#journal.wasApplied(action) &&
          latest?.state !== "applied" &&
          latest?.state !== "failed"
        ) {
          throw err;
        }
      }
      if (currentAuthority !== undefined) {
        const receipt = this.#getCreatedWorkerReceipt();
        generation = resolveCreatedWorkerActionFence({
          currentAuthority,
          recordFenceGeneration: record?.fence?.generation,
          receipt,
          accountId: props.accountId,
          userObjectId: props.userObjectId,
        });
      }
    }

    this.#inFlightApplyIds.add(action);
    try {
      await WORKER_ACTIONS.bind(this.#journal, this.#getHost()).apply(action, {
        ...(gitcache ? { gitcache } : {}),
        ...(generation !== undefined ? { generation } : {}),
      });
    } finally {
      this.#inFlightApplyIds.delete(action);
      await this.#cleanupSettledAction(
        action,
        record,
        "worker_script.post_apply_cleanup_failed",
        (after) => !after || after.state === "applied" || after.state === "failed",
      );
    }
  }

  async rejectAction(action: number): Promise<void> {
    const record = this.#journal.get(action);
    try {
      await WORKER_ACTIONS.bind(this.#journal, this.#getHost()).reject(action);
    } finally {
      await this.#cleanupSettledAction(
        action,
        record,
        "worker_script.post_reject_cleanup_failed",
        (remaining) => !remaining || remaining.state !== "pending",
      );
    }
  }

  async #cleanupSettledAction(
    action: number,
    record: ReturnType<ActionJournal<WorkerTaggedAction>["get"]>,
    eventName: string,
    isSettled: (after: ReturnType<ActionJournal<WorkerTaggedAction>["get"]>) => boolean,
  ): Promise<void> {
    let journalReadOk = false;
    let after: ReturnType<ActionJournal<WorkerTaggedAction>["get"]>;
    runBestEffortCleanup(eventName, "read_journal", () => {
      after = this.#journal.get(action);
      journalReadOk = true;
    });
    if (journalReadOk && record && isSettled(after)) {
      if (isUploadVersionAction(record.action)) {
        const uploadPayload = record.action.payload;
        runBestEffortCleanup(eventName, "release_upload_modules", () => {
          releaseUploadModules(uploadPayload, this.#getHost());
        });
      } else if (record.action.kind === "putSecret") {
        const secretHandle = record.action.payload.secretHandle;
        await runBestEffortCleanupAsync(eventName, "delete_pending_secret", () =>
          this.#deletePendingSecret(secretHandle),
        );
      }
    }
    await runBestEffortCleanupAsync(eventName, "prune_orphans", () =>
      this.#pruneOrphanedPendingSecrets(),
    );
  }

  async revertAction(_action: number): Promise<void> {
    throw new Error("Worker script actions cannot be automatically reverted.");
  }
}
