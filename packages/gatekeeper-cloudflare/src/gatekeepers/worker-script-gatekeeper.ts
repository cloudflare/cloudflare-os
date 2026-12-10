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
 *   auto-approvable.
 * - Uploads that drop bindings or alter runtime config (`worker.version.upload_config`) escalate
 *   to mandatory human review.
 * - Live traffic shifts (`deployVersion`, `rollbackDeployment`), secret mutations, and script
 *   deletion always require human approval. Secret values are NEVER logged or echoed.
 */
import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { ActionJournal } from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore, type ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import { generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import {
  assertLifecycleTransition,
  getOrCreateCreationFence,
  isCreationConflictStatus,
  isCreationForbiddenStatus,
} from "../resource-lifecycle.js";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { ProvisionalResolutionStore, foldPendingSimulationPatches } from "../state-diff-core.js";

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
  DASHBOARD_ORIGIN,
  WORKER_ADMIN_SCOPE,
  WORKER_CREATION_SCOPES,
  WORKER_SCRIPT_SCOPES,
  assertCloudflareAccountId,
  assertCreatableWorkerScriptName,
  assertWorkerScriptName,
  parseWorkerCreationConfiguration,
  workerContentSubresourceId,
  workerScriptSubresourceId,
  workerScriptUrl,
} from "../resources.js";
import {
  CloudflareAuthUnavailableError,
  createCloudflareClient,
  orNullOnNotFound,
  type AccessTokenOptions,
} from "../cloudflare-client.js";
import { CloudflareUpstreamError } from "../metadata/remediation.js";
import {
  cfApiFetchRawBytes,
  decodeWorkerModuleBytes,
  MAX_SCRIPT_CONTENT_BYTES,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
  parseVersionModulesContent,
  parseWorkerScriptContent,
} from "../platform-api.js";
import {
  verifyCloudflareSubresourceAccess,
  type CloudflareVerifierApi,
} from "../observer-verifier.js";
import type {
  WorkersDeployment,
  WorkersVersionItemFull,
  WorkersVersionItemShort,
} from "../openapi/index.d.ts";
import { CF_SLICES } from "../metadata/generated/cf-catalog.js";
import {
  CLOUDFLARE_DYNAMIC_EVALUATORS,
  evaluateCompiledOperationPolicy,
} from "../metadata/evaluators.js";
import { resolvePlatformAuthority, resolvePlatformToken } from "./shared.js";
import {
  WORKER_UPLOAD_FULL_REPLACE_SPEC,
  applyMutationPatchToSnapshot,
  canonicalizeJsonValue,
  computeSnapshotDigest,
  computeWorkerStateDiff,
  createProvisionalVersionId,
  extractExtraRuntimeSettings,
  extractLiveFullReplaceSettings,
  isProvisionalVersionId,
  isSecretBindingType,
  normalizePendingCreationSnapshot,
  projectWorkerUploadSettings,
  resolveEffectivePreviewsEnabled,
  resolveUploadInheritanceBase,
  selectPrimaryDeploymentSplit,
  type TraceStateDiff,
  type WorkerLiveSnapshot,
  type WorkerMutationDiffPatch,
  type WorkerStagedVersionSnapshot,
} from "../state-diff.js";
import {
  type CreatedWorkerReceipt,
  FILE_SWEEP_GRACE_MS,
  MAX_STORED_MODULE_TOTAL_BYTES,
  MAX_UPLOAD_TOTAL_BYTES,
  type NormalizedDeployVersionPayload,
  type NormalizedRollbackDeploymentPayload,
  type NormalizedSetSubdomainPayload,
  type NormalizedUploadVersionPayload,
  type ProvisionalVersionRecord,
  type StagedActionStateDiff,
  type StoredWorkerModule,
  UPLOAD_VERSION_OPERATION,
  WORKER_ACTIONS,
  buildResolvedProvisionalVersionSnapshot,
  fetchTargetVersionConfig,
  fetchWorkerLiveSnapshotWithSettings,
  fetchWorkerSubdomainSnapshot,
  fileHandlesForAction,
  inferModuleContentType,
  normalizeDeployVersionInput,
  normalizeSetSubdomainInput,
  queuedActionToDiffPatch,
  releaseUploadModules,
  requireBoundHost,
  resolveCreatedWorkerActionFence,
  toStagedActionStateDiff,
  validateCreatedWorkerReceiptReplay,
  validateUploadVersionInput,
  verifyPinnedWorkerIdentity,
  workerClient,
  type WorkerActionHost,
  type WorkerActionMap,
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
  SetWorkerSubdomainResult,
  UploadWorkerVersionInput,
  UploadWorkerVersionResult,
  WorkerBindingSummary,
  WorkerDeploymentResult,
  WorkerDeploymentSummary,
  WorkerRollbackResult,
  WorkerScriptContent,
  WorkerScriptContentModule,
  WorkerScriptSettings,
  WorkerSecretChangeResult,
  WorkerSecretMetadata,
  WorkerSubdomainStatus,
  WorkerJsonValue,
  WorkerVersionDetail,
  WorkerVersionSummary,
} from "../worker-script-types.js";
import WORKER_SCRIPT_TYPES_CODE from "../worker-script-types.txt";

export type CloudflareWorkerScriptGatekeeperProps =
  | {
      userObjectId: string;
      accountId: string;
      scriptName: string;
      workerId?: string;
    }
  | {
      creation: {
        scriptName: string;
      };
    };

function isPendingCreation(
  props: CloudflareWorkerScriptGatekeeperProps,
): props is { creation: { scriptName: string } } {
  return "creation" in props;
}

const WORKER_SLICE = CF_SLICES["worker-script"];
const WORKER_LIFECYCLE = WORKER_SLICE.lifecycle!;
const CREATED_WORKER_KEY = WORKER_LIFECYCLE.creation?.receiptStorageKey ?? "createdWorker";
const PENDING_CREATE_DISPATCH_KEY = "pendingCreationDispatch";
const PROVISIONAL_VERSION_KV_PREFIX = "provisionalVersion:";
const PENDING_SECRET_KV_PREFIX = "pendingSecret:";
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
function extractVersionAnnotations(record: unknown): {
  message?: string;
  tag?: string;
  alias?: string;
} {
  if (typeof record !== "object" || record === null) return {};
  const ann =
    "annotations" in record && typeof record.annotations === "object" && record.annotations !== null
      ? (record.annotations as Record<string, unknown>)
      : undefined;
  if (!ann) return {};
  const message =
    typeof ann["workers/message"] === "string" && ann["workers/message"].length > 0
      ? ann["workers/message"]
      : undefined;
  const tag =
    typeof ann["workers/tag"] === "string" && ann["workers/tag"].length > 0
      ? ann["workers/tag"]
      : undefined;
  const alias =
    typeof ann["workers/alias"] === "string" && ann["workers/alias"].length > 0
      ? ann["workers/alias"]
      : undefined;
  return {
    ...(message ? { message } : {}),
    ...(tag ? { tag } : {}),
    ...(alias ? { alias } : {}),
  };
}

function mapVersionSummary(v: WorkersVersionItemShort): WorkerVersionSummary {
  const meta = v.metadata;
  const annotations = extractVersionAnnotations(v);
  return {
    id: v.id ?? "",
    ...(typeof v.number === "number" ? { number: v.number } : {}),
    ...(meta?.created_on ? { createdOn: meta.created_on } : {}),
    ...(meta?.source ? { source: meta.source } : {}),
    ...(meta?.author_email ? { authorEmail: meta.author_email } : {}),
    ...annotations,
    ...(typeof meta?.hasPreview === "boolean" ? { hasPreview: meta.hasPreview } : {}),
  };
}

function mapVersionDetail(v: WorkersVersionItemFull): WorkerVersionDetail {
  const base = mapVersionSummary(v);
  const res = v.resources;
  const bindings: WorkerBindingSummary[] = Array.isArray(res?.bindings)
    ? res.bindings.map((b) => ({ name: b.name ?? "", type: b.type ?? "" }))
    : [];
  const handlers = Array.isArray(res?.script?.handlers) ? res.script.handlers : undefined;
  const compatibilityFlags = Array.isArray(res?.script_runtime?.compatibility_flags)
    ? res.script_runtime.compatibility_flags
    : [];
  const runtimeSettings: Record<string, WorkerJsonValue> = {};
  if (res?.script_runtime?.limits && typeof res.script_runtime.limits === "object") {
    const normLimits = canonicalizeJsonValue(res.script_runtime.limits);
    if (normLimits !== undefined && typeof normLimits === "object" && normLimits !== null) {
      runtimeSettings["limits"] = normLimits as WorkerJsonValue;
    }
  }
  return {
    ...base,
    ...(res?.script?.etag ? { etag: res.script.etag } : {}),
    ...(handlers !== undefined ? { handlers } : {}),
    ...(res?.script_runtime?.compatibility_date
      ? { compatibilityDate: res.script_runtime.compatibility_date }
      : {}),
    compatibilityFlags,
    ...(res?.script_runtime?.usage_model ? { usageModel: res.script_runtime.usage_model } : {}),
    bindings,
    ...(Object.keys(runtimeSettings).length > 0 ? { runtimeSettings } : {}),
  };
}
interface PendingSecretEntry {
  readonly value: string;
  readonly createdAt: number;
}

@validateRpc()
export class CloudflareWorkerScriptSessionImpl
  extends RpcTarget
  implements CloudflareWorkerScriptSession
{
  readonly #host: WorkerActionHost;
  readonly #journal: ActionJournal<WorkerTaggedAction>;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #subresourceId: string | undefined;
  readonly #contentSubresourceId: string | undefined;
  readonly #inFlightSecretHandles: Set<string>;

  constructor(
    host: WorkerActionHost,
    journal: ActionJournal<WorkerTaggedAction>,
    queue: RpcStub<ApprovalQueue>,
    subresourceId: string | undefined,
    contentSubresourceId: string | undefined,
    inFlightSecretHandles: Set<string> = new Set(),
  ) {
    super();
    this.#host = host;
    this.#journal = journal;
    this.#queue = queue;
    this.#subresourceId = subresourceId;
    this.#contentSubresourceId = contentSubresourceId;
    this.#inFlightSecretHandles = inFlightSecretHandles;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  async #authorizeRead(title: string, description: string): Promise<void> {
    requireBoundHost(this.#host);
    const obs: ObservationDescription = {
      title,
      description,
      // Only a Worker awaiting creation has no ID, and it has no provider data
      // either: every read of it returns empty defaults, so nothing needs gating.
      ...(this.#subresourceId ? { subresources: [this.#subresourceId] } : {}),
    };
    await this.#queue.authorizeObservation(obs);
  }

  async #authorizeContentRead(title: string, description: string): Promise<void> {
    requireBoundHost(this.#host);
    const subId = this.#contentSubresourceId ?? this.#subresourceId;
    const obs: ObservationDescription = {
      title,
      description,
      ...(subId ? { subresources: [subId] } : {}),
    };
    await this.#queue.authorizeObservation(obs);
  }

  #hydrateResolvedStagedVersions(
    baseSnapshot: WorkerLiveSnapshot,
    pendingEntries: readonly { readonly action: WorkerTaggedAction }[],
  ): WorkerLiveSnapshot {
    let hydratedStaged: Record<string, WorkerStagedVersionSnapshot> | undefined;
    for (const entry of pendingEntries) {
      if (
        entry.action.kind !== "deployVersion" ||
        entry.action.payload.targetVersionConfig !== undefined
      ) {
        continue;
      }
      const primarySplit = selectPrimaryDeploymentSplit(entry.action.payload.versions);
      if (!primarySplit || !isProvisionalVersionId(primarySplit.versionId)) continue;
      if (
        baseSnapshot.stagedVersions?.[primarySplit.versionId] ||
        hydratedStaged?.[primarySplit.versionId]
      ) {
        continue;
      }
      const rec = this.#host.getProvisionalVersion?.(primarySplit.versionId);
      if (!rec) continue;
      const resolvedSnap = buildResolvedProvisionalVersionSnapshot(primarySplit.versionId, rec);
      if (!resolvedSnap) continue;
      hydratedStaged ??= { ...baseSnapshot.stagedVersions };
      hydratedStaged[primarySplit.versionId] = resolvedSnap;
    }
    return hydratedStaged ? { ...baseSnapshot, stagedVersions: hydratedStaged } : baseSnapshot;
  }

  #foldPendingSnapshot(baseSnapshot: WorkerLiveSnapshot): WorkerLiveSnapshot {
    const pending = this.#journal.listPending();
    return foldPendingSimulationPatches(
      this.#hydrateResolvedStagedVersions(baseSnapshot, pending),
      pending,
      (entry) => queuedActionToDiffPatch(entry.action),
      applyMutationPatchToSnapshot,
    );
  }

  async #stageStateDiff(
    patchOrBuilder:
      | WorkerMutationDiffPatch
      | ((effectiveBefore: WorkerLiveSnapshot) => WorkerMutationDiffPatch),
    options?: {
      readonly includeDeployments?: boolean;
      readonly includeSubdomain?: boolean;
      readonly includeLatestVersion?: boolean;
      readonly includeLatestVersionConfig?: boolean;
      readonly alreadyAuthorizedRead?: boolean;
    },
  ): Promise<{
    stateDiff: StagedActionStateDiff;
    traceDiff: TraceStateDiff;
    effectiveBefore: WorkerLiveSnapshot;
    latestVersionConfigUnresolved?: boolean;
  }> {
    const includeDeployments = options?.includeDeployments ?? true;
    const includeSubdomain = options?.includeSubdomain ?? false;
    const includeLatestVersion = options?.includeLatestVersion ?? false;
    const includeLatestVersionConfig = options?.includeLatestVersionConfig ?? false;
    const isBound = Boolean(this.#host.accountId && this.#host.getToken);
    const actionLabel =
      typeof patchOrBuilder === "function" ? "staged action" : patchOrBuilder.kind;
    if (isBound && !options?.alreadyAuthorizedRead) {
      await this.#authorizeRead(
        `Inspect Worker "${this.#host.scriptName}" state`,
        `Read live Worker state for staging "${actionLabel}".`,
      );
    }
    const fetchedLive = isBound
      ? await fetchWorkerLiveSnapshotWithSettings(requireBoundHost(this.#host), {
          includeDeployments,
          includeSubdomain,
          includeLatestVersion,
          includeLatestVersionConfig,
          ...(includeLatestVersionConfig
            ? {
                authorizeLatestVersionConfigRead: async (versionId: string) => {
                  await this.#authorizeContentRead(
                    `Inspect Worker "${this.#host.scriptName}" latest version ${versionId.slice(0, 8)} metadata for staging "${actionLabel}"`,
                    `Read live Worker state and version ${versionId.slice(0, 8)} metadata for staging "${actionLabel}"`,
                  );
                },
              }
            : {}),
        })
      : undefined;
    const liveSnapshot: WorkerLiveSnapshot = fetchedLive
      ? fetchedLive.snapshot
      : {
          accountId: "",
          scriptName: this.#host.scriptName,
          resourceId: "",
          bindings: [],
          secrets: [],
          ...(includeDeployments ? { activeDeployment: [] } : {}),
          ...(includeLatestVersion ? { latestVersionId: null } : {}),
          ...(includeSubdomain ? { subdomain: { enabled: false, previewsEnabled: false } } : {}),
        };
    const pendingEntries = this.#journal.listPending();
    const hydratedLive = this.#hydrateResolvedStagedVersions(liveSnapshot, pendingEntries);
    const effectiveBefore = foldPendingSimulationPatches(
      hydratedLive,
      pendingEntries,
      (entry) => queuedActionToDiffPatch(entry.action),
      applyMutationPatchToSnapshot,
    );
    const patch =
      typeof patchOrBuilder === "function" ? patchOrBuilder(effectiveBefore) : patchOrBuilder;
    const diff = computeWorkerStateDiff(effectiveBefore, patch);
    const stripUnusedDigestFields = (snap: WorkerLiveSnapshot): WorkerLiveSnapshot => ({
      ...snap,
      ...(includeDeployments ? {} : { activeDeployment: undefined, activeDeploymentId: undefined }),
      ...(includeLatestVersion ? {} : { latestVersionId: undefined }),
      ...(includeSubdomain ? {} : { subdomain: undefined }),
    });
    const digestSnapshot = (snap: WorkerLiveSnapshot): string => {
      const stripped = stripUnusedDigestFields(snap);
      return computeSnapshotDigest(isBound ? stripped : normalizePendingCreationSnapshot(stripped));
    };
    const beforeSnapshotDigest = digestSnapshot(effectiveBefore);
    const equivalentBeforeDigests: string[] = [];
    if (pendingEntries.length > 0) {
      const isEquivalentDiff = (candidateDiff: TraceStateDiff): boolean =>
        candidateDiff.hasDestructiveChange === diff.hasDestructiveChange &&
        candidateDiff.omitsInheritedBindings === diff.omitsInheritedBindings &&
        candidateDiff.summary.length === diff.summary.length &&
        candidateDiff.summary.every((line, idx) => line === diff.summary[idx]);
      const effectiveDeploymentKey = JSON.stringify(effectiveBefore.activeDeployment ?? []);
      const candidateSubsets =
        pendingEntries.length <= 4
          ? Array.from({ length: (1 << pendingEntries.length) - 1 }, (_, mask) =>
              pendingEntries.filter((_entry, bit) => (mask & (1 << bit)) !== 0),
            )
          : Array.from({ length: pendingEntries.length }, (_, prefixLen) =>
              pendingEntries.slice(0, prefixLen),
            );
      for (const subset of candidateSubsets) {
        const subsetSet = new Set(subset);
        const omitted = pendingEntries.filter((entry) => !subsetSet.has(entry));
        // Never skip a pending uploadVersion/uploadVersionConfig before another upload:
        // uploads inherit runtime settings from the previous upload even when keepBindings is false.
        if (
          patch.kind === "uploadVersion" &&
          omitted.some(
            (entry) =>
              entry.action.kind === "uploadVersion" ||
              entry.action.kind === "uploadVersionConfig" ||
              entry.action.kind === "uploadVersionAwaitDecision",
          )
        ) {
          continue;
        }
        try {
          const candidateBefore = foldPendingSimulationPatches(
            hydratedLive,
            subset,
            (entry) => queuedActionToDiffPatch(entry.action),
            applyMutationPatchToSnapshot,
          );
          // Never allow a subset whose preview-URL publication risk differs from effectiveBefore.
          if (
            includeSubdomain &&
            resolveEffectivePreviewsEnabled(candidateBefore.subdomain) !==
              resolveEffectivePreviewsEnabled(effectiveBefore.subdomain)
          ) {
            continue;
          }
          // Never allow setSubdomain to skip an approved deployment split or version change
          // that changes what enabling workers.dev or previews will publicly expose.
          if (
            patch.kind === "setSubdomain" &&
            ((includeDeployments &&
              JSON.stringify(candidateBefore.activeDeployment ?? []) !== effectiveDeploymentKey) ||
              (includeLatestVersion &&
                candidateBefore.latestVersionId !== effectiveBefore.latestVersionId))
          ) {
            continue;
          }
          const candidatePatch =
            typeof patchOrBuilder === "function" ? patchOrBuilder(candidateBefore) : patchOrBuilder;
          const candidateDiff = computeWorkerStateDiff(candidateBefore, candidatePatch);
          if (isEquivalentDiff(candidateDiff)) {
            equivalentBeforeDigests.push(digestSnapshot(candidateBefore));
          }
        } catch {
          // Skip invalid alternate histories (e.g. a subset omitting a prerequisite
          // binding removal before a queued putSecret) rather than aborting staging.
          continue;
        }
      }
    }
    return {
      stateDiff: toStagedActionStateDiff(
        diff,
        beforeSnapshotDigest,
        equivalentBeforeDigests,
        !isBound,
      ),
      traceDiff: diff,
      effectiveBefore,
      ...(fetchedLive?.latestVersionConfigUnresolved ? { latestVersionConfigUnresolved: true } : {}),
    };
  }

  async #computeStagedStateDiff(
    patch: WorkerMutationDiffPatch,
    options?: {
      readonly includeDeployments?: boolean;
      readonly includeSubdomain?: boolean;
      readonly includeLatestVersion?: boolean;
      readonly alreadyAuthorizedRead?: boolean;
    },
  ): Promise<StagedActionStateDiff> {
    const { stateDiff } = await this.#stageStateDiff(patch, options);
    return stateDiff;
  }
  async #readStagedUploadContent(
    scriptName: string,
    versionId: string,
    payload: NormalizedUploadVersionPayload,
  ): Promise<WorkerScriptContent> {
    let totalBytes = 0;
    const modules: WorkerScriptContentModule[] = [];
    for (const mod of payload.modules) {
      const bytes = await this.#host.files.read(mod.file);
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_SCRIPT_CONTENT_BYTES) {
        throw new Error(
          `Cloudflare Worker script content exceeded ${MAX_SCRIPT_CONTENT_BYTES} byte limit.`,
        );
      }
      modules.push(decodeWorkerModuleBytes(mod.filename, inferModuleContentType(mod), bytes));
    }
    return {
      scriptName,
      versionId,
      mainModule: payload.mainModule,
      format: "multipart",
      contentType: "application/json",
      totalBytes,
      modules,
    };
  }

  #simulatePendingSecrets(providerSecrets: WorkerSecretMetadata[]): WorkerSecretMetadata[] {
    const secretTypes = new Map(providerSecrets.map((s) => [s.name, s.type]));
    const folded = this.#foldPendingSnapshot({
      accountId: this.#host.accountId ?? "",
      scriptName: this.#host.scriptName,
      resourceId: this.#subresourceId ?? "",
      bindings: providerSecrets.map((s) => ({ name: s.name, type: s.type })),
      secrets: providerSecrets.map((s) => s.name),
    });
    return folded.secrets.map((name) => ({
      name,
      type: secretTypes.get(name) ?? "secret_text",
    }));
  }

  #hasStagedTargetConfig(): boolean {
    return this.#journal.listPending().some((entry) => {
      if (entry.action.kind !== "deployVersion" && entry.action.kind !== "rollbackDeployment") {
        return false;
      }
      if (entry.action.payload.targetVersionConfig !== undefined) {
        return true;
      }
      if (entry.action.kind === "deployVersion") {
        const primarySplit = selectPrimaryDeploymentSplit(entry.action.payload.versions);
        if (primarySplit && isProvisionalVersionId(primarySplit.versionId)) {
          const rec = this.#host.getProvisionalVersion?.(primarySplit.versionId);
          return (
            rec !== undefined &&
            buildResolvedProvisionalVersionSnapshot(primarySplit.versionId, rec) !== undefined
          );
        }
      }
      return false;
    });
  }

  #assertSecretMutationDeployState(
    effectiveBefore: WorkerLiveSnapshot,
    actionLabel: string,
  ): void {
    const splits = effectiveBefore.activeDeployment ?? [];
    const latestVersionId = effectiveBefore.latestVersionId;
    if (splits.length === 0) {
      throw new Error(
        `Cannot ${actionLabel} on Worker "${this.#host.scriptName}": no active deployment exists (Cloudflare rejects secret mutations with code 10215 until a version is deployed at 100%). Upload and deploy a version at 100% first.`,
      );
    }
    if (splits.length !== 1 || Math.abs((splits[0]?.percentage ?? 0) - 100) > 1e-6) {
      const splitSummary = splits
        .map((s) => `${s.versionId.slice(0, 12)}@${s.percentage}%`)
        .join(", ");
      throw new Error(
        `Cannot ${actionLabel} on Worker "${this.#host.scriptName}" while a staged/gradual deployment split is active (${splitSummary}). Cloudflare requires a single 100% deployment of the latest version (code 10215); finalize at 100% or roll back the split first.`,
      );
    }
    const deployedVersionId = splits[0]!.versionId;
    if (typeof latestVersionId === "string" && latestVersionId.length > 0) {
      let matchesLatest = deployedVersionId === latestVersionId;
      if (!matchesLatest && isProvisionalVersionId(deployedVersionId)) {
        const rec = this.#host.getProvisionalVersion?.(deployedVersionId);
        if (rec?.status === "resolved" && rec.realVersionId === latestVersionId) {
          matchesLatest = true;
        }
      }
      if (!matchesLatest && isProvisionalVersionId(latestVersionId)) {
        const rec = this.#host.getProvisionalVersion?.(latestVersionId);
        if (rec?.status === "resolved" && rec.realVersionId === deployedVersionId) {
          matchesLatest = true;
        }
      }
      if (!matchesLatest) {
        throw new Error(
          `Cannot ${actionLabel} on Worker "${this.#host.scriptName}": latest version "${latestVersionId}" is not the active 100% deployment ("${deployedVersionId}"). Cloudflare rejects secret mutations while an undeployed newer version exists (code 10215); deploy the latest version to 100% first.`,
        );
      }
    }
  }

  async getSettings(): Promise<WorkerScriptSettings> {
    const host = requireBoundHost(this.#host);
    const probeClient = workerClient(host, { suppressNotFoundWarn: true });
    const [, rawResp] = await Promise.all([
      host.workerId ? verifyPinnedWorkerIdentity(host) : Promise.resolve(null),
      orNullOnNotFound(() =>
        probeClient.get("/accounts/{account_id}/workers/scripts/{script_name}/settings"),
      ),
    ]);
    const raw = rawResp?.result ?? null;
    const authSettingsRead = this.#hasStagedTargetConfig()
      ? this.#authorizeContentRead.bind(this)
      : this.#authorizeRead.bind(this);
    if (raw === null) {
      const worker = (
        await workerClient(host).get("/accounts/{account_id}/workers/workers/{worker_id}")
      ).data.result;
      const folded = this.#foldPendingSnapshot({
        accountId: this.#host.accountId ?? "",
        scriptName: this.#host.scriptName,
        resourceId: this.#subresourceId ?? "",
        bindings: [],
        secrets: [],
      });
      const bindings = folded.bindings.map((b) => ({ name: b.name, type: b.type }));
      const extraRuntimeSettings = extractExtraRuntimeSettings(folded.liveSettings);
      const settings: WorkerScriptSettings = {
        scriptName: this.#host.scriptName,
        ...(folded.compatibilityDate ? { compatibilityDate: folded.compatibilityDate } : {}),
        compatibilityFlags: folded.compatibilityFlags ? [...folded.compatibilityFlags] : [],
        bindings,
        ...(worker.observability?.enabled !== undefined
          ? { observabilityEnabled: worker.observability.enabled }
          : {}),
        ...(worker.logpush !== undefined ? { logpush: worker.logpush } : {}),
        ...(Object.keys(extraRuntimeSettings).length > 0
          ? { runtimeSettings: extraRuntimeSettings as Record<string, never> }
          : {}),
      };
      await authSettingsRead(
        `Inspect Worker "${this.#host.scriptName}" settings`,
        `Read settings for newly created Worker "${this.#host.scriptName}" (0 uploaded versions).`,
      );
      return settings;
    }
    const providerBindings: WorkerBindingSummary[] = Array.isArray(raw.bindings)
      ? raw.bindings.map((b) => ({ name: b.name, type: b.type }))
      : [];
    const extracted = extractLiveFullReplaceSettings(
      raw as Record<string, unknown>,
      WORKER_UPLOAD_FULL_REPLACE_SPEC,
    );
    const folded = this.#foldPendingSnapshot({
      accountId: this.#host.accountId ?? "",
      scriptName: this.#host.scriptName,
      resourceId: this.#subresourceId ?? "",
      bindings: providerBindings,
      secrets: providerBindings.filter((b) => isSecretBindingType(b.type)).map((b) => b.name),
      ...(raw.compatibility_date ? { compatibilityDate: raw.compatibility_date } : {}),
      ...(Array.isArray(raw.compatibility_flags)
        ? { compatibilityFlags: raw.compatibility_flags }
        : {}),
      ...(Object.keys(extracted.liveSettings).length > 0
        ? { liveSettings: extracted.liveSettings }
        : {}),
      ...(Object.keys(extracted.unmodeledLiveFields).length > 0
        ? { unmodeledLiveFields: extracted.unmodeledLiveFields }
        : {}),
    });
    const extraRuntimeSettings = extractExtraRuntimeSettings(folded.liveSettings);
    const settings: WorkerScriptSettings = {
      scriptName: this.#host.scriptName,
      ...(folded.compatibilityDate ? { compatibilityDate: folded.compatibilityDate } : {}),
      compatibilityFlags: folded.compatibilityFlags ? [...folded.compatibilityFlags] : [],
      bindings: folded.bindings.map((b) => ({ name: b.name, type: b.type })),
      ...(raw.observability?.enabled !== undefined
        ? { observabilityEnabled: raw.observability.enabled }
        : {}),
      ...(raw.logpush !== undefined ? { logpush: raw.logpush } : {}),
      ...(Object.keys(extraRuntimeSettings).length > 0
        ? { runtimeSettings: extraRuntimeSettings as Record<string, never> }
        : {}),
      ...(folded.unmodeledLiveFields && Object.keys(folded.unmodeledLiveFields).length > 0
        ? { unmodeledLiveFields: folded.unmodeledLiveFields as Record<string, never> }
        : {}),
    };
    await authSettingsRead(
      `Inspect Worker "${this.#host.scriptName}" settings`,
      `Read settings and ${settings.bindings.length} binding summary(ies) for Worker "${this.#host.scriptName}".`,
    );
    return settings;
  }
  async getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent> {
    const host = requireBoundHost(this.#host);
    const pendingEntries = this.#journal.listPending();

    if (input?.versionId !== undefined) {
      const requestedId = input.versionId.trim();
      if (!requestedId) {
        throw new Error("versionId must be non-empty when provided.");
      }

      // Check whether requestedId refers to an unapplied staged upload in the pending journal.
      let stagedUpload: NormalizedUploadVersionPayload | undefined;
      let deletedAfter = false;
      for (const entry of pendingEntries) {
        if (
          (entry.action.kind === "uploadVersion" ||
            entry.action.kind === "uploadVersionConfig" ||
            entry.action.kind === "uploadVersionAwaitDecision") &&
          entry.action.payload.provisionalVersionId === requestedId
        ) {
          stagedUpload = entry.action.payload;
          deletedAfter = false;
        } else if (entry.action.kind === "deleteScript" && stagedUpload) {
          deletedAfter = true;
        }
      }
      if (stagedUpload && !deletedAfter) {
        const content = await this.#readStagedUploadContent(
          host.scriptName,
          requestedId,
          stagedUpload,
        );
        await this.#authorizeContentRead(
          `Inspect staged version ${requestedId.slice(0, 16)} content of Worker "${host.scriptName}"`,
          `Read ${content.modules.length} staged module(s) (${content.totalBytes} bytes) for Worker "${host.scriptName}".`,
        );
        return content;
      }

      let effectiveVersionId = requestedId;
      if (isProvisionalVersionId(requestedId)) {
        const rec = host.getProvisionalVersion?.(requestedId);
        if (rec?.status === "resolved" && rec.realVersionId) {
          effectiveVersionId = rec.realVersionId;
        } else if (rec?.status === "rejected" || rec?.status === "failed") {
          throw new Error(
            `Provisional version "${requestedId}" cannot be read because its staged uploadVersion ${rec.status === "rejected" ? "was rejected before applying" : `failed${rec.reason ? ` (${rec.reason})` : ""}`}.`,
          );
        } else {
          throw new Error(`Provisional version "${requestedId}" was not found.`);
        }
      }

      if (host.workerId) {
        await verifyPinnedWorkerIdentity(host);
      }
      const ver = (
        await workerClient(host, { maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES }).get(
          "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
          {
            path: { version_id: effectiveVersionId },
            query: { include: "modules" },
          },
        )
      ).data.result;
      const content = parseVersionModulesContent({
        scriptName: host.scriptName,
        versionId: requestedId,
        ...(ver?.main_module ? { mainModule: ver.main_module } : {}),
        ...(ver?.modules ? { modules: ver.modules } : {}),
      });
      await this.#authorizeContentRead(
        `Inspect version ${effectiveVersionId.slice(0, 8)} content of Worker "${host.scriptName}"`,
        `Read ${content.modules.length} module(s) (${content.totalBytes} bytes) for version ${effectiveVersionId.slice(0, 8)} of Worker "${host.scriptName}"`,
      );
      return content;
    }
    // Default (omitted versionId): fold pending script uploads / deletes before live fetch.
    let latestPending:
      | { readonly kind: "upload"; readonly payload: NormalizedUploadVersionPayload }
      | { readonly kind: "deleted" }
      | undefined;
    for (const entry of pendingEntries) {
      if (
        entry.action.kind === "uploadVersion" ||
        entry.action.kind === "uploadVersionConfig" ||
        entry.action.kind === "uploadVersionAwaitDecision"
      ) {
        latestPending = { kind: "upload", payload: entry.action.payload };
      } else if (entry.action.kind === "deleteScript") {
        latestPending = { kind: "deleted" };
      }
    }
    if (latestPending?.kind === "deleted") {
      await this.#authorizeContentRead(
        `Inspect Worker "${host.scriptName}" script content`,
        `Read simulated deleted script state (0 bytes) for Worker "${host.scriptName}"`,
      );
      return {
        scriptName: host.scriptName,
        format: "empty",
        totalBytes: 0,
        modules: [],
      };
    }
    if (latestPending?.kind === "upload") {
      const content = await this.#readStagedUploadContent(
        host.scriptName,
        latestPending.payload.provisionalVersionId ?? "staged",
        latestPending.payload,
      );
      await this.#authorizeContentRead(
        `Inspect Worker "${host.scriptName}" script content`,
        `Read ${content.modules.length} staged module(s) (${content.totalBytes} bytes, format=${content.format}) for Worker "${host.scriptName}"`,
      );
      return content;
    }
    if (host.workerId) {
      await verifyPinnedWorkerIdentity(host);
    }
    const raw = await cfApiFetchRawBytes(
      host.getToken,
      "GET",
      `/accounts/${encodeURIComponent(host.accountId)}/workers/scripts/${encodeURIComponent(host.scriptName)}`,
      {
        allowNotFound: true,
        slice: CF_SLICES["worker-script"],
        boundValues: {
          account_id: host.accountId,
          script_name: host.scriptName,
          worker_id: host.workerId ?? host.scriptName,
        },
      },
    );
    if (raw === null) {
      // Newly created or 0-deployment Workers return 404 from /scripts/{name} until
      // a deployment exists; look up the literal "latest" version by pinned Worker ID
      // (supported by Cloudflare's Workers Versions API) before falling back to empty.
      const verResp = await orNullOnNotFound(() =>
        workerClient(host, {
          suppressNotFoundWarn: true,
          maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES,
        }).get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
          path: { version_id: "latest" },
          query: { include: "modules" },
        }),
      );
      const ver = verResp?.result ?? null;
      if (ver !== null) {
        const content = parseVersionModulesContent({
          scriptName: host.scriptName,
          versionId: ver.id ?? "latest",
          ...(ver.main_module ? { mainModule: ver.main_module } : {}),
          ...(ver.modules ? { modules: ver.modules } : {}),
        });
        await this.#authorizeContentRead(
          `Inspect Worker "${host.scriptName}" script content`,
          `Read ${content.modules.length} module(s) (${content.totalBytes} bytes) for Worker "${host.scriptName}"`,
        );
        return content;
      }
      await workerClient(host).get("/accounts/{account_id}/workers/workers/{worker_id}");
      await this.#authorizeRead(
        `Inspect Worker "${host.scriptName}" script content`,
        `Read script content for newly created Worker "${host.scriptName}" (0 uploaded versions, 0 bytes).`,
      );
      return {
        scriptName: host.scriptName,
        format: "empty",
        totalBytes: 0,
        modules: [],
      };
    }
    const content = await parseWorkerScriptContent(host.scriptName, raw.contentType, raw.bytes);
    await this.#authorizeContentRead(
      `Inspect Worker "${host.scriptName}" script content`,
      `Read ${content.modules.length} module(s) (${content.totalBytes} bytes, format=${content.format}) for Worker "${host.scriptName}"`,
    );
    return content;
  }

  async getSubdomain(): Promise<WorkerSubdomainStatus> {
    const host = requireBoundHost(this.#host);
    const baseSubdomain = await fetchWorkerSubdomainSnapshot(host);
    const folded = this.#foldPendingSnapshot({
      accountId: host.accountId,
      scriptName: host.scriptName,
      resourceId: this.#subresourceId ?? "",
      bindings: [],
      secrets: [],
      subdomain: baseSubdomain,
    });
    const sub = folded.subdomain ?? baseSubdomain;
    const effectivePreviews = resolveEffectivePreviewsEnabled(sub);
    await this.#authorizeRead(
      `Inspect Worker "${this.#host.scriptName}" subdomain`,
      `Read workers.dev subdomain status (enabled=${String(sub.enabled)}, previewsEnabled=${String(effectivePreviews)}${sub.url ? `, url=${sub.url}` : ""}) for Worker "${this.#host.scriptName}"`,
    );
    return {
      enabled: sub.enabled,
      previewsEnabled: effectivePreviews,
      ...(sub.url ? { url: sub.url } : {}),
      ...(sub.previewUrlSuffix ? { previewUrlSuffix: sub.previewUrlSuffix } : {}),
    };
  }
  async listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]> {
    const host = requireBoundHost(this.#host);
    const probeClient = workerClient(host, { suppressNotFoundWarn: true });
    const query: { deployable?: boolean; page?: number; per_page?: number } = {};
    if (input?.deployable !== undefined) query.deployable = input.deployable;
    if (input?.page !== undefined) query.page = input.page;
    if (input?.perPage !== undefined) query.per_page = input.perPage;

    const [, dataResp] = await Promise.all([
      host.workerId ? verifyPinnedWorkerIdentity(host) : Promise.resolve(null),
      orNullOnNotFound(() =>
        probeClient.get(
          "/accounts/{account_id}/workers/scripts/{script_name}/versions",
          Object.keys(query).length > 0 ? { query } : {},
        ),
      ),
    ]);
    const data = dataResp?.result ?? null;
    let liveVersions: WorkerVersionSummary[] = [];
    if (data === null) {
      await workerClient(host).get("/accounts/{account_id}/workers/workers/{worker_id}");
    } else {
      const list: WorkersVersionItemShort[] = Array.isArray(data?.items) ? data.items : [];
      liveVersions = list.map(mapVersionSummary);
    }

    const maxNumber = liveVersions.reduce(
      (acc, v) => (typeof v.number === "number" && v.number > acc ? v.number : acc),
      liveVersions.length,
    );
    const folded = this.#foldPendingSnapshot({
      accountId: this.#host.accountId ?? "",
      scriptName: this.#host.scriptName,
      resourceId: this.#subresourceId ?? "",
      bindings: [],
      secrets: [],
      versionCount: maxNumber,
    });
    if (folded.deleted) {
      await this.#authorizeRead(
        `List versions for Worker "${this.#host.scriptName}"`,
        `Listed 0 version(s) for Worker "${this.#host.scriptName}".`,
      );
      return [];
    }
    const stagedSummaries: WorkerVersionSummary[] = Object.values(folded.stagedVersions ?? {})
      .toReversed()
      .map((sv) => ({
        id: sv.versionId,
        number: sv.number,
        source: "gatekeeper-staged",
        ...(sv.message ? { message: sv.message } : {}),
        ...(sv.tag ? { tag: sv.tag } : {}),
        ...(sv.alias ? { alias: sv.alias } : {}),
      }));
    const versions =
      (input?.page === undefined || input.page === 1) && stagedSummaries.length > 0
        ? [...stagedSummaries, ...liveVersions]
        : liveVersions;

    await this.#authorizeRead(
      `List versions for Worker "${this.#host.scriptName}"`,
      `Listed ${versions.length} version(s) for Worker "${this.#host.scriptName}".`,
    );
    return versions;
  }

  async #fetchMaxLiveVersionNumber(): Promise<number> {
    const probeClient = workerClient(requireBoundHost(this.#host), { suppressNotFoundWarn: true });
    const dataResp = await orNullOnNotFound(() =>
      probeClient.get("/accounts/{account_id}/workers/scripts/{script_name}/versions", {
        query: { page: 1, per_page: 20 },
      }),
    );
    const data = dataResp?.result ?? null;
    if (data === null) return 0;
    const list: WorkersVersionItemShort[] = Array.isArray(data?.items) ? data.items : [];
    return list.reduce((acc, v) => Math.max(acc, typeof v.number === "number" ? v.number : 0), 0);
  }

  async getVersion(versionId: string): Promise<WorkerVersionDetail> {
    const trimmed = versionId.trim();
    if (!trimmed) throw new Error("versionId must be non-empty.");
    const quickFolded = this.#foldPendingSnapshot({
      accountId: this.#host.accountId ?? "",
      scriptName: this.#host.scriptName,
      resourceId: this.#subresourceId ?? "",
      bindings: [],
      secrets: [],
    });
    if (quickFolded.deleted) {
      throw new Error(
        `Version "${trimmed}" of Worker "${this.#host.scriptName}" cannot be inspected while Worker deletion is staged.`,
      );
    }
    if (quickFolded.stagedVersions?.[trimmed]) {
      const bound = requireBoundHost(this.#host);
      const [live, maxNumber] = await Promise.all([
        fetchWorkerLiveSnapshotWithSettings(bound, {
          includeDeployments: false,
          includeSubdomain: false,
        }),
        this.#fetchMaxLiveVersionNumber(),
      ]);
      const folded = this.#foldPendingSnapshot({
        ...live.snapshot,
        versionCount: maxNumber,
      });
      const staged = folded.stagedVersions?.[trimmed] ?? quickFolded.stagedVersions[trimmed]!;
      const extraRuntimeSettings = extractExtraRuntimeSettings(staged.settings);
      const detail: WorkerVersionDetail = {
        id: staged.versionId,
        number: staged.number,
        source: "gatekeeper-staged",
        ...(staged.message ? { message: staged.message } : {}),
        ...(staged.tag ? { tag: staged.tag } : {}),
        ...(staged.alias ? { alias: staged.alias } : {}),
        ...(staged.compatibilityDate ? { compatibilityDate: staged.compatibilityDate } : {}),
        compatibilityFlags: staged.compatibilityFlags ? [...staged.compatibilityFlags] : [],
        ...(staged.usageModel ? { usageModel: staged.usageModel } : {}),
        bindings: staged.bindings.map((b) => ({ name: b.name, type: b.type })),
        ...(Object.keys(extraRuntimeSettings).length > 0
          ? { runtimeSettings: extraRuntimeSettings as Record<string, WorkerJsonValue> }
          : {}),
      };
      await this.#authorizeContentRead(
        `Inspect staged version ${trimmed.slice(0, 16)} of Worker "${this.#host.scriptName}"`,
        `Read staged version metadata, runtime config, and ${detail.bindings.length} binding summary(ies) for Worker "${this.#host.scriptName}".`,
      );
      return detail;
    }

    let effectiveVersionId = trimmed;
    if (isProvisionalVersionId(trimmed)) {
      const rec = this.#host.getProvisionalVersion?.(trimmed);
      if (rec?.status === "resolved" && rec.realVersionId) {
        effectiveVersionId = rec.realVersionId;
      } else if (rec?.status === "rejected" || rec?.status === "failed") {
        throw new Error(
          `Provisional version "${trimmed}" cannot be inspected because its staged uploadVersion ${rec.status === "rejected" ? "was rejected before applying" : `failed${rec.reason ? ` (${rec.reason})` : ""}`}.`,
        );
      } else {
        throw new Error(`Provisional version "${trimmed}" was not found.`);
      }
    }

    const bound = requireBoundHost(this.#host);
    const client = workerClient(bound);
    const [, rawResp] = await Promise.all([
      bound.workerId ? verifyPinnedWorkerIdentity(bound) : Promise.resolve(null),
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", {
          path: { version_id: effectiveVersionId },
        }),
      ),
    ]);
    const raw = rawResp?.result ?? null;
    if (raw === null) {
      const ver = (
        await client.get(
          "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
          { path: { version_id: effectiveVersionId } },
        )
      ).data.result;
      const bindings: WorkerBindingSummary[] = Array.isArray(ver.bindings)
        ? ver.bindings.map((b) => ({
            name: typeof b.name === "string" ? b.name : "",
            type: typeof b.type === "string" ? b.type : "",
          }))
        : [];
      const annotations = extractVersionAnnotations(ver);
      const runtimeSettings: Record<string, WorkerJsonValue> = {};
      if (ver.limits && typeof ver.limits === "object") {
        const normLimits = canonicalizeJsonValue(ver.limits);
        if (normLimits !== undefined && typeof normLimits === "object" && normLimits !== null) {
          runtimeSettings["limits"] = normLimits as WorkerJsonValue;
        }
      }
      const detail: WorkerVersionDetail = {
        id: ver.id ?? effectiveVersionId,
        ...(typeof ver.number === "number" ? { number: ver.number } : {}),
        ...(ver.created_on ? { createdOn: ver.created_on } : {}),
        ...(ver.source ? { source: ver.source } : {}),
        ...annotations,
        ...(ver.compatibility_date ? { compatibilityDate: ver.compatibility_date } : {}),
        compatibilityFlags: Array.isArray(ver.compatibility_flags) ? ver.compatibility_flags : [],
        ...(ver.usage_model ? { usageModel: ver.usage_model } : {}),
        bindings,
        ...(Object.keys(runtimeSettings).length > 0 ? { runtimeSettings } : {}),
      };
      await this.#authorizeContentRead(
        `Inspect version ${effectiveVersionId.slice(0, 8)} of Worker "${this.#host.scriptName}"`,
        `Read version metadata, runtime config, and ${detail.bindings.length} binding summary(ies) for Worker "${this.#host.scriptName}".`,
      );
      return detail;
    }
    const detail = mapVersionDetail(raw);
    await this.#authorizeContentRead(
      `Inspect version ${effectiveVersionId.slice(0, 8)} of Worker "${this.#host.scriptName}"`,
      `Read version metadata, runtime config, and ${detail.bindings.length} binding summary(ies) for Worker "${this.#host.scriptName}".`,
    );
    return detail;
  }
  async listDeployments(): Promise<WorkerDeploymentSummary[]> {
    const host = requireBoundHost(this.#host);
    const probeClient = workerClient(host, { suppressNotFoundWarn: true });
    const [, dataResp] = await Promise.all([
      host.workerId ? verifyPinnedWorkerIdentity(host) : Promise.resolve(null),
      orNullOnNotFound(() =>
        probeClient.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments"),
      ),
    ]);
    const data = dataResp?.result ?? null;
    let liveDeployments: WorkerDeploymentSummary[] = [];
    if (data === null) {
      await workerClient(host).get("/accounts/{account_id}/workers/workers/{worker_id}");
    } else {
      const list: WorkersDeployment[] = Array.isArray(data?.deployments) ? data.deployments : [];
      liveDeployments = list.map((d) => ({
        id: d.id,
        ...(d.created_on ? { createdOn: d.created_on } : {}),
        ...(d.source ? { source: d.source } : {}),
        ...(d.author_email ? { authorEmail: d.author_email } : {}),
        ...(d.annotations?.["workers/message"]
          ? { message: d.annotations["workers/message"] }
          : {}),
        versions: (d.versions ?? []).map((v) => ({
          versionId: v.version_id,
          percentage: v.percentage,
        })),
      }));
    }

    const folded = this.#foldPendingSnapshot({
      accountId: this.#host.accountId ?? "",
      scriptName: this.#host.scriptName,
      resourceId: this.#subresourceId ?? "",
      bindings: [],
      secrets: [],
      activeDeployment: liveDeployments[0]?.versions ?? [],
    });
    if (folded.deleted) {
      await this.#authorizeRead(
        `List deployments for Worker "${this.#host.scriptName}"`,
        `Listed 0 deployment(s) for Worker "${this.#host.scriptName}".`,
      );
      return [];
    }
    const stagedDeployments: WorkerDeploymentSummary[] = (folded.stagedDeployments ?? []).map(
      (sd) => ({
        id: sd.id,
        source: sd.source,
        ...(sd.message ? { message: sd.message } : {}),
        versions: sd.versions.map((v) => ({
          versionId: v.versionId,
          percentage: v.percentage,
        })),
      }),
    );
    const deployments = [...stagedDeployments, ...liveDeployments];
    await this.#authorizeRead(
      `List deployments for Worker "${this.#host.scriptName}"`,
      `Listed ${deployments.length} deployment(s) for Worker "${this.#host.scriptName}".`,
    );
    return deployments;
  }

  async listSecrets(): Promise<WorkerSecretMetadata[]> {
    const host = requireBoundHost(this.#host);
    const probeClient = workerClient(host, { suppressNotFoundWarn: true });
    const [, dataResp] = await Promise.all([
      host.workerId ? verifyPinnedWorkerIdentity(host) : Promise.resolve(null),
      orNullOnNotFound(() =>
        probeClient.get("/accounts/{account_id}/workers/scripts/{script_name}/secrets"),
      ),
    ]);
    const data = dataResp?.result ?? null;
    const authListSecrets = this.#hasStagedTargetConfig()
      ? this.#authorizeContentRead.bind(this)
      : this.#authorizeRead.bind(this);
    if (data === null) {
      await workerClient(host).get("/accounts/{account_id}/workers/workers/{worker_id}");
      const secrets = this.#simulatePendingSecrets([]);
      await authListSecrets(
        `List secret names for Worker "${this.#host.scriptName}"`,
        `Listed ${secrets.length} secret metadata entry(ies) for Worker "${this.#host.scriptName}"`,
      );
      return secrets;
    }
    const list = Array.isArray(data) ? data : [];
    const secrets = this.#simulatePendingSecrets(
      list.map((s) => ({ name: s.name, type: s.type })),
    );
    await authListSecrets(
      `List secret names for Worker "${this.#host.scriptName}"`,
      `Listed ${secrets.length} secret metadata entry(ies) for Worker "${this.#host.scriptName}"`,
    );
    return secrets;
  }

  async #submit<K extends keyof WorkerActionMap>(
    kind: K,
    payload: WorkerActionMap[K],
  ): Promise<void> {
    const generation = await this.#host.getAuthority();
    const bound = WORKER_ACTIONS.bind(this.#journal, this.#host);
    await bound.submit(this.#queue, kind, payload, { fence: { generation } });
  }

  async uploadVersion(input: UploadWorkerVersionInput): Promise<UploadWorkerVersionResult> {
    const validated = validateUploadVersionInput(input);
    const uploadPatch: Extract<WorkerMutationDiffPatch, { kind: "uploadVersion" }> = {
      kind: "uploadVersion",
      keepBindings: validated.keepBindings,
      ...(validated.bindings !== undefined
        ? { bindings: validated.bindings.map((b) => ({ name: b.name, type: b.type })) }
        : {}),
      ...(validated.compatibilityDate !== undefined
        ? { compatibilityDate: validated.compatibilityDate }
        : {}),
      ...(validated.compatibilityFlags !== undefined
        ? { compatibilityFlags: validated.compatibilityFlags }
        : {}),
      ...(validated.usageModel !== undefined ? { usageModel: validated.usageModel } : {}),
      ...(validated.settings !== undefined ? { settings: validated.settings } : {}),
      mainModule: validated.mainModule,
      modules: validated.modules.map((m) => m.filename),
      ...(validated.message ? { message: validated.message } : {}),
      ...(validated.tag ? { tag: validated.tag } : {}),
      ...(validated.alias ? { alias: validated.alias } : {}),
    };
    const { stateDiff, traceDiff, effectiveBefore, latestVersionConfigUnresolved } =
      await this.#stageStateDiff(uploadPatch, {
        includeDeployments: false,
        includeSubdomain: true,
        includeLatestVersion: true,
        includeLatestVersionConfig: true,
      });
    const hasPendingStagedPredecessor = Boolean(
      effectiveBefore.latestVersionId &&
        effectiveBefore.stagedVersions?.[effectiveBefore.latestVersionId],
    );
    if (validated.keepBindings && latestVersionConfigUnresolved && !hasPendingStagedPredecessor) {
      throw new Error(
        `Cannot resolve metadata for Worker "${this.#host.scriptName}" latest version "${effectiveBefore.latestVersionId ?? "unknown"}" to safely inherit bindings and runtime settings (keepBindings: true). Re-stage uploadVersion with explicit bindings or after the latest version metadata is readable.`,
      );
    }
    const uploadInheritanceBase = resolveUploadInheritanceBase(effectiveBefore);
    const projectedUploadSettings = projectWorkerUploadSettings(effectiveBefore, uploadPatch);
    const unmodeledDroppedKeys = uploadInheritanceBase.unmodeledLiveFields
      ? Object.keys(uploadInheritanceBase.unmodeledLiveFields)
          .toSorted()
          .filter((k) => validated.settings?.[k] === undefined)
      : [];
    const effectivePreviews = resolveEffectivePreviewsEnabled(effectiveBefore.subdomain);
    const previewsEnabledKnown = effectivePreviews !== null;
    const previewsEnabled = effectivePreviews === true;
    const runtimeChanges = traceDiff.changes.filter((c) => c.kind === "runtime");
    const runtimeChangedKeys = runtimeChanges.map((c) => c.key);
    const clearedRuntimeKeys = runtimeChanges
      .filter(
        (c) =>
          (c.after === undefined || (Array.isArray(c.after) && c.after.length === 0)) &&
          c.before !== undefined &&
          !(Array.isArray(c.before) && c.before.length === 0),
      )
      .map((c) => c.key);
    const removedInheritedBindingCount = traceDiff.changes.filter(
      (c) => (c.kind === "binding" || c.kind === "secret") && c.op === "remove",
    ).length;
    const declaredBindingNames = new Set((validated.bindings ?? []).map((b) => b.name));
    const changedInheritedBindingCount = traceDiff.changes.filter(
      (c) =>
        (c.kind === "binding" || c.kind === "secret") &&
        (c.op === "add" || c.op === "modify") &&
        !declaredBindingNames.has(c.key),
    ).length;
    const evalResult = evaluateCompiledOperationPolicy(
      UPLOAD_VERSION_OPERATION,
      {
        keepBindings: validated.keepBindings,
        bindings: validated.bindings,
        compatibilityDate: validated.compatibilityDate,
        compatibilityFlags: validated.compatibilityFlags,
        usageModel: validated.usageModel,
        settings: validated.settings,
        liveRuntimeKnown: true,
        runtimeChangedKeys,
        clearedRuntimeKeys,
        effectiveRuntimeSettings: projectedUploadSettings.outgoingSettings,
        removedInheritedBindingCount,
        changedInheritedBindingCount,
        previewsEnabledKnown,
        previewsEnabled,
        ...(unmodeledDroppedKeys.length > 0 ? { unmodeledDroppedKeys } : {}),
      },
      CLOUDFLARE_DYNAMIC_EVALUATORS,
    );
    const referenced = new Set(
      this.#journal.listPending().flatMap((entry) => fileHandlesForAction(entry.action)),
    );
    this.#host.files.pruneUnreferenced(referenced, Date.now() - FILE_SWEEP_GRACE_MS);
    const provisionalVersionId = createProvisionalVersionId();
    const simulatedAfter = applyMutationPatchToSnapshot(effectiveBefore, {
      ...uploadPatch,
      provisionalVersionId,
    });
    const stagedVersionProjection = simulatedAfter.stagedVersions?.[provisionalVersionId];
    const captured: ActionFileReference[] = [];
    try {
      const storedModules: StoredWorkerModule[] = [];
      for (const mod of validated.modules) {
        const file = await this.#host.files.capture(mod.bytes);
        captured.push(file);
        storedModules.push({
          filename: mod.filename,
          ...(mod.contentType ? { contentType: mod.contentType } : {}),
          file,
          ...(mod.preview !== undefined ? { preview: mod.preview } : {}),
        });
      }
      const payload: NormalizedUploadVersionPayload = {
        mainModule: validated.mainModule,
        modules: storedModules,
        ...(validated.bindings !== undefined ? { bindings: validated.bindings } : {}),
        keepBindings: validated.keepBindings,
        provisionalVersionId,
        ...(effectiveBefore.latestStagedVersionId
          ? { inheritedProvisionalVersionId: effectiveBefore.latestStagedVersionId }
          : {}),
        ...(stagedVersionProjection ? { stagedVersionProjection } : {}),
        stateDiff,
        ...(validated.message ? { message: validated.message } : {}),
        ...(validated.tag ? { tag: validated.tag } : {}),
        ...(validated.alias ? { alias: validated.alias } : {}),
        ...(validated.compatibilityDate !== undefined
          ? { compatibilityDate: validated.compatibilityDate }
          : {}),
        ...(validated.compatibilityFlags !== undefined
          ? { compatibilityFlags: validated.compatibilityFlags }
          : {}),
        ...(validated.usageModel !== undefined ? { usageModel: validated.usageModel } : {}),
        ...(validated.settings !== undefined ? { settings: validated.settings } : {}),
        ...(evalResult.escalationReason ? { escalationReason: evalResult.escalationReason } : {}),
      };
      const escalate = !evalResult.autoApprovable;
      // Initialize provisional handle BEFORE submitting so an inline auto-apply or
      // rejection during submitAction() is never overwritten back to "pending".
      this.#host.recordProvisionalVersion?.(provisionalVersionId, { status: "pending" });
      const actionKind =
        evalResult.delivery === "await-decision"
          ? "uploadVersionAwaitDecision"
          : escalate
            ? "uploadVersionConfig"
            : "uploadVersion";
      await this.#submit(actionKind, payload);
    } catch (err) {
      this.#host.deletePendingProvisionalVersion?.(provisionalVersionId);
      for (const file of captured) {
        this.#host.files.delete(file);
      }
      throw err;
    }
    return {
      scriptName: this.#host.scriptName,
      provisionalVersionId,
    };
  }

  async setSubdomain(input: SetWorkerSubdomainInput): Promise<SetWorkerSubdomainResult> {
    const normalized = normalizeSetSubdomainInput(input);
    const includeDeployments = normalized.enabled;
    const includeLatestVersion = normalized.enabled || normalized.previewsEnabled === true;
    const { stateDiff, effectiveBefore } = await this.#stageStateDiff(
      (before) => {
        const resolvedPreviews =
          normalized.previewsEnabled !== undefined
            ? normalized.previewsEnabled
            : normalized.enabled
              ? (before.subdomain?.previewsEnabled ?? true)
              : undefined;
        return {
          kind: "setSubdomain",
          enabled: normalized.enabled,
          ...(resolvedPreviews !== undefined ? { previewsEnabled: resolvedPreviews } : {}),
        };
      },
      {
        includeDeployments,
        includeSubdomain: true,
        includeLatestVersion,
      },
    );
    const resolvedPreviews =
      normalized.previewsEnabled !== undefined
        ? normalized.previewsEnabled
        : normalized.enabled
          ? (effectiveBefore.subdomain?.previewsEnabled ?? true)
          : undefined;
    const exposedDeployment =
      normalized.enabled &&
      effectiveBefore.activeDeployment &&
      effectiveBefore.activeDeployment.length > 0
        ? effectiveBefore.activeDeployment
        : undefined;
    const exposedLatestVersionId =
      resolvedPreviews === true && effectiveBefore.latestVersionId
        ? effectiveBefore.latestVersionId
        : undefined;
    const payload: NormalizedSetSubdomainPayload = {
      enabled: normalized.enabled,
      ...(resolvedPreviews !== undefined ? { previewsEnabled: resolvedPreviews } : {}),
      ...(exposedDeployment ? { exposedDeployment } : {}),
      ...(exposedLatestVersionId ? { exposedLatestVersionId } : {}),
      stateDiff,
    };
    await this.#submit("setSubdomain", payload);
    const priorSub = effectiveBefore.subdomain;
    const nextSubdomain = applyMutationPatchToSnapshot(effectiveBefore, {
      kind: "setSubdomain",
      enabled: normalized.enabled,
      ...(resolvedPreviews !== undefined ? { previewsEnabled: resolvedPreviews } : {}),
    }).subdomain;
    const previewsEnabled = resolvedPreviews ?? resolveEffectivePreviewsEnabled(nextSubdomain);
    return {
      scriptName: this.#host.scriptName,
      enabled: normalized.enabled,
      previewsEnabled,
      ...(priorSub?.url ? { url: priorSub.url } : {}),
      ...(priorSub?.previewUrlSuffix ? { previewUrlSuffix: priorSub.previewUrlSuffix } : {}),
    };
  }

  async deployVersion(input: DeployWorkerVersionInput): Promise<WorkerDeploymentResult> {
    const normalized = normalizeDeployVersionInput(input);
    for (const split of normalized.versions) {
      if (!isProvisionalVersionId(split.versionId)) continue;
      const rec = this.#host.getProvisionalVersion?.(split.versionId);
      if (rec?.status === "rejected" || rec?.status === "failed") {
        throw new Error(
          `Provisional version "${split.versionId}" cannot be deployed because its staged upload was ${rec.status}${rec.reason ? ` (${rec.reason})` : ""}.`,
        );
      }
    }
    const isBound = Boolean(this.#host.accountId && this.#host.getToken);
    let alreadyAuthorizedRead = false;
    let targetVersionConfig: WorkerStagedVersionSnapshot | undefined;
    const primarySplit = selectPrimaryDeploymentSplit(normalized.versions);
    if (isBound && primarySplit) {
      if (!isProvisionalVersionId(primarySplit.versionId)) {
        await this.#authorizeContentRead(
          `Inspect Worker "${this.#host.scriptName}" state`,
          `Read live Worker state and version ${primarySplit.versionId.slice(0, 8)} metadata for staging "deployVersion"`,
        );
        alreadyAuthorizedRead = true;
        targetVersionConfig = await fetchTargetVersionConfig(
          requireBoundHost(this.#host),
          primarySplit.versionId,
        );
      } else {
        const resolvedRec = this.#host.getProvisionalVersion?.(primarySplit.versionId);
        if (resolvedRec?.status === "resolved" && resolvedRec.realVersionId) {
          await this.#authorizeContentRead(
            `Inspect Worker "${this.#host.scriptName}" state`,
            `Read live Worker state and version ${resolvedRec.realVersionId.slice(0, 8)} metadata for staging "deployVersion"`,
          );
          alreadyAuthorizedRead = true;
          const fetchedConfig = await fetchTargetVersionConfig(
            requireBoundHost(this.#host),
            resolvedRec.realVersionId,
          );
          if (fetchedConfig) {
            targetVersionConfig = {
              ...fetchedConfig,
              versionId: primarySplit.versionId,
            };
          } else {
            targetVersionConfig = buildResolvedProvisionalVersionSnapshot(
              primarySplit.versionId,
              resolvedRec,
            );
          }
        }
      }
    }
    if (isBound && !alreadyAuthorizedRead) {
      await this.#authorizeRead(
        `Inspect Worker "${this.#host.scriptName}" state`,
        `Read live Worker state for staging "deployVersion"`,
      );
      alreadyAuthorizedRead = true;
    }
    const stateDiff = await this.#computeStagedStateDiff(
      {
        kind: "deployVersion",
        versions: normalized.versions,
        ...(normalized.message !== undefined ? { message: normalized.message } : {}),
        ...(targetVersionConfig ? { targetVersionConfig } : {}),
      },
      { includeDeployments: true, alreadyAuthorizedRead },
    );
    const payload: NormalizedDeployVersionPayload = {
      ...normalized,
      ...(targetVersionConfig ? { targetVersionConfig } : {}),
      stateDiff,
    };
    await this.#submit("deployVersion", payload);
    return {
      scriptName: this.#host.scriptName,
      versions: [...normalized.versions],
    };
  }

  async rollbackDeployment(input: RollbackWorkerInput): Promise<WorkerRollbackResult> {
    requireBoundHost(this.#host);
    const versionId = input.versionId.trim();
    if (!versionId) throw new Error("Target versionId must be non-empty.");
    if (isProvisionalVersionId(versionId)) {
      throw new Error(
        `rollbackDeployment targets an existing prior Worker version, not staged upload handle "${versionId}".`,
      );
    }
    const isBound = Boolean(this.#host.accountId && this.#host.getToken);
    let alreadyAuthorizedRead = false;
    let targetVersionConfig: WorkerStagedVersionSnapshot | undefined;
    if (isBound) {
      await this.#authorizeContentRead(
        `Inspect Worker "${this.#host.scriptName}" state`,
        `Read live Worker state and version ${versionId.slice(0, 8)} metadata for staging "rollbackDeployment".`,
      );
      alreadyAuthorizedRead = true;
      targetVersionConfig = await fetchTargetVersionConfig(requireBoundHost(this.#host), versionId);
    }
    const stateDiff = await this.#computeStagedStateDiff(
      {
        kind: "rollbackDeployment",
        versionId,
        ...(input.message?.trim() ? { message: input.message.trim() } : {}),
        ...(targetVersionConfig ? { targetVersionConfig } : {}),
      },
      { includeDeployments: true, alreadyAuthorizedRead },
    );
    const normalized: NormalizedRollbackDeploymentPayload = {
      versionId,
      stateDiff,
      ...(targetVersionConfig ? { targetVersionConfig } : {}),
      ...(input.message?.trim() ? { message: input.message.trim() } : {}),
    };
    await this.#submit("rollbackDeployment", normalized);
    return {
      scriptName: this.#host.scriptName,
      versionId,
    };
  }

  async #assertWorkersAdminScope(actionLabel: string): Promise<void> {
    if (!this.#host.getGrantedScopes) return;
    const grantedScopes = await this.#host.getGrantedScopes();
    if (!grantedScopes.includes(WORKER_ADMIN_SCOPE)) {
      throw new Error(
        `${actionLabel} on Cloudflare Worker "${this.#host.scriptName}" requires Workers Admin permission (${WORKER_ADMIN_SCOPE}). Grant Workers Admin on your Cloudflare connection and retry.`,
      );
    }
  }

  async putSecret(input: PutWorkerSecretInput): Promise<WorkerSecretChangeResult> {
    requireBoundHost(this.#host);
    const name = input.name.trim();
    if (!name) throw new Error("Worker secret name must be non-empty.");
    await this.#assertWorkersAdminScope("Setting secrets");
    const provisionalDeploymentId = createProvisionalVersionId();
    const { stateDiff, effectiveBefore } = await this.#stageStateDiff(
      { kind: "putSecret", name, provisionalDeploymentId },
      { includeDeployments: true, includeLatestVersion: true },
    );
    this.#assertSecretMutationDeployState(effectiveBefore, "set secret");
    const conflictingBinding = effectiveBefore.bindings.find(
      (b) => b.name === name && !isSecretBindingType(b.type),
    );
    if (conflictingBinding) {
      throw new Error(
        `Cannot set secret "${name}" on Worker "${this.#host.scriptName}": a non-secret binding of type "${conflictingBinding.type}" with the same name already exists. Choose a different secret name or remove the "${conflictingBinding.type}" binding first.`,
      );
    }
    const referencedSecrets = new Set<string>([
      ...this.#inFlightSecretHandles,
      ...this.#journal
        .listPending()
        .flatMap((entry) =>
          entry.action.kind === "putSecret" ? [entry.action.payload.secretHandle] : [],
        ),
    ]);
    this.#host.prunePendingSecrets?.(referencedSecrets, Date.now() - FILE_SWEEP_GRACE_MS);
    const secretHandle = crypto.randomUUID();
    this.#inFlightSecretHandles.add(secretHandle);
    try {
      this.#host.storePendingSecret?.(secretHandle, input.text);
      this.#host.recordProvisionalVersion?.(provisionalDeploymentId, { status: "pending" });
      try {
        await this.#submit("putSecret", {
          name,
          secretHandle,
          secretLength: input.text.length,
          provisionalDeploymentId,
          stateDiff,
        });
      } catch (err) {
        this.#host.deletePendingSecret?.(secretHandle);
        this.#host.deletePendingProvisionalVersion?.(provisionalDeploymentId);
        throw err;
      }
    } finally {
      this.#inFlightSecretHandles.delete(secretHandle);
    }
    return { scriptName: this.#host.scriptName, name };
  }

  async deleteSecret(name: string): Promise<WorkerSecretChangeResult> {
    requireBoundHost(this.#host);
    const trimmed = name.trim();
    if (!trimmed) throw new Error("Worker secret name must be non-empty.");
    await this.#assertWorkersAdminScope("Deleting secrets");
    const provisionalDeploymentId = createProvisionalVersionId();
    const { stateDiff, effectiveBefore } = await this.#stageStateDiff(
      { kind: "deleteSecret", name: trimmed, provisionalDeploymentId },
      { includeDeployments: true, includeLatestVersion: true },
    );
    this.#assertSecretMutationDeployState(effectiveBefore, "delete secret");
    this.#host.recordProvisionalVersion?.(provisionalDeploymentId, { status: "pending" });
    try {
      await this.#submit("deleteSecret", {
        name: trimmed,
        provisionalDeploymentId,
        stateDiff,
      });
    } catch (err) {
      this.#host.deletePendingProvisionalVersion?.(provisionalDeploymentId);
      throw err;
    }
    return { scriptName: this.#host.scriptName, name: trimmed };
  }

  async deleteScript(): Promise<DeleteWorkerScriptResult> {
    requireBoundHost(this.#host);
    await this.#assertWorkersAdminScope("Deleting Worker script");
    const stateDiff = await this.#computeStagedStateDiff(
      { kind: "deleteScript" },
      { includeDeployments: true, includeLatestVersion: true },
    );
    await this.#submit("deleteScript", { stateDiff });
    return { scriptName: this.#host.scriptName };
  }
}

@validateRpc()
export class CloudflareWorkerScriptGatekeeper
  extends DurableObject<Cloudflare.Env, CloudflareWorkerScriptGatekeeperProps>
  implements Gatekeeper<CloudflareWorkerScriptSession>
{
  readonly #journal: ActionJournal<WorkerTaggedAction>;
  readonly #files: ActionFileStore;
  readonly #provisionalStore: ProvisionalResolutionStore<ProvisionalVersionRecord>;
  #cachedHost: WorkerActionHost | undefined;
  readonly #creationQueue = new SerialTaskQueue();
  readonly #inFlightSecretHandles = new Set<string>();
  constructor(ctx: DurableObjectState<CloudflareWorkerScriptGatekeeperProps>, env: Cloudflare.Env) {
    super(ctx, env);
    this.#journal = new ActionJournal<WorkerTaggedAction>(this.ctx.storage.kv, {
      namespace: "WorkerScriptActions",
    });
    this.#files = new ActionFileStore(this.ctx.storage, {
      filePrefix: "WorkerFiles:",
      allocationPrefix: "WorkerFileAlloc:",
      maxFileBytes: MAX_UPLOAD_TOTAL_BYTES,
      maxTotalBytes: MAX_STORED_MODULE_TOTAL_BYTES,
    });
    this.#provisionalStore = new ProvisionalResolutionStore<ProvisionalVersionRecord>(
      this.ctx.storage.kv,
      PROVISIONAL_VERSION_KV_PREFIX,
    );
  }

  #getOrCreateCreationFence(): string {
    return getOrCreateCreationFence(this.ctx.storage.kv, WORKER_LIFECYCLE, generateNonce);
  }

  #storePendingSecret(handle: string, value: string): void {
    const entry: PendingSecretEntry = { value, createdAt: Date.now() };
    this.ctx.storage.kv.put(`${PENDING_SECRET_KV_PREFIX}${handle}`, entry);
  }

  #readPendingSecret(handle: string): string | undefined {
    const entry = this.ctx.storage.kv.get<string | PendingSecretEntry>(
      `${PENDING_SECRET_KV_PREFIX}${handle}`,
    );
    if (typeof entry === "string") return entry;
    if (entry && typeof entry === "object" && typeof entry.value === "string") {
      return entry.value;
    }
    return undefined;
  }

  #deletePendingSecret(handle: string): void {
    this.ctx.storage.kv.delete(`${PENDING_SECRET_KV_PREFIX}${handle}`);
  }

  #prunePendingSecrets(referencedHandles: ReadonlySet<string>, createdBeforeMs?: number): void {
    for (const [key, entry] of this.ctx.storage.kv.list<string | PendingSecretEntry>({
      prefix: PENDING_SECRET_KV_PREFIX,
    })) {
      const handle = key.slice(PENDING_SECRET_KV_PREFIX.length);
      if (referencedHandles.has(handle) || this.#inFlightSecretHandles.has(handle)) {
        continue;
      }
      if (
        createdBeforeMs !== undefined &&
        typeof entry === "object" &&
        entry !== null &&
        typeof entry.createdAt === "number" &&
        entry.createdAt >= createdBeforeMs
      ) {
        continue;
      }
      this.ctx.storage.kv.delete(key);
    }
  }

  get #host(): WorkerActionHost {
    if (this.#cachedHost) return this.#cachedHost;
    const props = this.ctx.props;
    const provisionalOps = {
      recordProvisionalVersion: (id: string, record: ProvisionalVersionRecord) =>
        this.#provisionalStore.record(id, record),
      deletePendingProvisionalVersion: (id: string) => this.#provisionalStore.deletePending(id),
      getProvisionalVersion: (id: string) => this.#provisionalStore.get(id),
      listResolvedProvisionalVersions: () => this.#provisionalStore.listResolved(),
    };
    const secretOps = {
      storePendingSecret: (handle: string, value: string) =>
        this.#storePendingSecret(handle, value),
      readPendingSecret: (handle: string) => this.#readPendingSecret(handle),
      deletePendingSecret: (handle: string) => this.#deletePendingSecret(handle),
      prunePendingSecrets: (referencedHandles: ReadonlySet<string>, createdBeforeMs?: number) =>
        this.#prunePendingSecrets(referencedHandles, createdBeforeMs),
    };
    if (isPendingCreation(props)) {
      const scriptName = assertCreatableWorkerScriptName(props.creation.scriptName);
      this.#cachedHost = {
        scriptName,
        files: this.#files,
        ...provisionalOps,
        ...secretOps,
        getAuthority: async () => this.#getOrCreateCreationFence(),
      };
      return this.#cachedHost;
    }
    const accountId = assertCloudflareAccountId(props.accountId);
    const scriptName = assertWorkerScriptName(props.scriptName);
    const userObjectId = props.userObjectId;
    this.#cachedHost = {
      accountId,
      scriptName,
      ...(props.workerId !== undefined ? { workerId: props.workerId } : {}),
      files: this.#files,
      getToken: (opts) => resolvePlatformToken(this.ctx.exports, userObjectId, opts),
      getAuthority: () => resolvePlatformAuthority(this.ctx.exports, userObjectId, accountId),
      getGrantedScopes: () =>
        this.ctx.exports.UserAccount.get(
          this.ctx.exports.UserAccount.idFromString(userObjectId),
        ).getGrantedScopes(),
      ...provisionalOps,
      ...secretOps,
    };
    return this.#cachedHost;
  }

  async describe(): Promise<ResourceDescription> {
    const props = this.ctx.props;
    if (isPendingCreation(props)) {
      const scriptName = assertCreatableWorkerScriptName(props.creation.scriptName);
      return {
        url: `${DASHBOARD_ORIGIN}/workers-and-pages`,
        title: `Cloudflare Worker: ${scriptName}`,
        snippet: `Pending new Cloudflare Worker "${scriptName}" (created when approved).`,
        suggestedBindingName: "CloudflareWorker",
        tsType: "CloudflareWorkerScriptSession",
      };
    }
    const host = requireBoundHost(this.#host);
    return {
      url: workerScriptUrl(host.accountId, host.scriptName),
      title: `Cloudflare Worker: ${host.scriptName}`,
      snippet: `Upload versions, deploy traffic splits, inspect settings/deployments, and manage secrets for Worker "${host.scriptName}".`,
      suggestedBindingName: "CloudflareWorker",
      tsType: "CloudflareWorkerScriptSession",
    };
  }

  async getTypeScriptTypes(): Promise<string> {
    return WORKER_SCRIPT_TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return WORKER_ACTIONS.bind(this.#journal, this.#host).autoApprovableKinds();
  }

  async startSession(
    approvalQueue: RpcStub<ApprovalQueue>,
  ): Promise<CloudflareWorkerScriptSession> {
    const host = this.#host;
    const workerRef = host.workerId ?? host.scriptName;
    const subid = host.accountId ? workerScriptSubresourceId(host.accountId, workerRef) : undefined;
    const contentSubid = host.accountId
      ? workerContentSubresourceId(host.accountId, workerRef)
      : undefined;
    return new CloudflareWorkerScriptSessionImpl(
      host,
      this.#journal,
      approvalQueue.dup(),
      subid,
      contentSubid,
      this.#inFlightSecretHandles,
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
        );
        return {
          class: this.ctx.exports.CloudflareWorkerScriptGatekeeper({
            props: {
              userObjectId: verified.userObjectId,
              accountId: verified.accountId,
              scriptName: verified.scriptName,
              ...(existingReceipt.workerId ? { workerId: existingReceipt.workerId } : {}),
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
        resolvePlatformToken(this.ctx.exports, approverUserObjectId, opts);
      // Verify token availability before persisting pre-dispatch intent so auth failures remain retryable.
      await getToken({ forceRefresh: false });

      const client = createCloudflareClient(
        getToken,
        {
          slice: WORKER_SLICE,
          boundValues: {
            account_id: accountId,
            script_name: scriptName,
            worker_id: scriptName,
          },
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
        typeof created?.id === "string" && created.id.trim().length > 0
          ? created.id.trim()
          : undefined;
      if (!createdWorkerId) {
        const errorMessage = "Cloudflare accepted Worker creation without returning a Worker ID";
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
    if (isPendingCreation(this.ctx.props)) {
      return { allowedObserverIds: [] };
    }
    const host = requireBoundHost(this.#host);
    const workerRef = host.workerId ?? host.scriptName;
    const expectedMetadataSubid = workerScriptSubresourceId(host.accountId, workerRef);
    const expectedContentSubid = workerContentSubresourceId(host.accountId, workerRef);
    if (subresources.some((sub) => sub !== expectedMetadataSubid && sub !== expectedContentSubid)) {
      return { allowedObserverIds: [] };
    }
    return verifyCloudflareSubresourceAccess(observers, subresources);
  }
  async applyAction(action: number, gitcache?: RpcStub<GitCache>): Promise<void> {
    const props = this.ctx.props;
    if (isPendingCreation(props)) {
      requireBoundHost(this.#host);
      return;
    }
    const currentAuthority = await this.#host.getAuthority();
    const record = this.#journal.get(action);
    const receipt = this.ctx.storage.kv.get<CreatedWorkerReceipt>(CREATED_WORKER_KEY);
    const generation = resolveCreatedWorkerActionFence({
      currentAuthority,
      recordFenceGeneration: record?.fence?.generation,
      receipt,
      userObjectId: props.userObjectId,
      accountId: props.accountId,
    });
    try {
      await WORKER_ACTIONS.bind(this.#journal, this.#host).apply(action, {
        ...(gitcache ? { gitCache: gitcache } : {}),
        generation,
      });
    } finally {
      const after = this.#journal.get(action);
      if (record && (!after || after.state === "applied" || after.state === "failed")) {
        if (
          record.action.kind === "uploadVersion" ||
          record.action.kind === "uploadVersionConfig" ||
          record.action.kind === "uploadVersionAwaitDecision"
        ) {
          releaseUploadModules(record.action.payload, this.#host);
        } else if (record.action.kind === "putSecret") {
          this.#deletePendingSecret(record.action.payload.secretHandle);
        }
      }
    }
  }
  async rejectAction(action: number): Promise<void> {
    await WORKER_ACTIONS.bind(this.#journal, this.#host).reject(action);
  }

  async revertAction(_action: number): Promise<void> {
    throw new Error("Worker script actions cannot be automatically reverted.");
  }
}
