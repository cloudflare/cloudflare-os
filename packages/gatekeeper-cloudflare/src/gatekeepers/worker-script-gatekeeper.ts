/**
 * Capability-scoped Durable Object gatekeeper for a single Cloudflare Worker script.
 * Supports safe two-step deploys (`uploadVersion` -> `deployVersion` / `rollbackDeployment`),
 * version & deployment inspection, subdomain status, and approval-gated script lifecycle actions.
 */
import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { ActionApplyError, ActionJournal, ActionOutcomeUnknownError, type ActionFence } from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore, type ActionFileReference } from "@gadgets/gatekeeper-kit/action-files";
import { generateNonce } from "@gadgets/gatekeeper-kit/connect-nonce";
import { assertLifecycleTransition } from "@gadgets/gatekeeper-kit/resource-lifecycle";
import { SerialTaskQueue } from "@gadgets/gatekeeper-kit/serial-queue";
import { ProvisionalIds } from "@gadgets/gatekeeper-kit/simulation";
import { inferContentTypeFromFilename, isBinaryBlobPart, normalizeMediaType } from "@gadgets/gatekeeper-kit/transport-policy";
import type { ActionKind, ApprovalQueue, Gatekeeper, GatekeeperUserVerifier, GitCache, ObservationDescription, ResourceDescription } from "@gadgets/workshop-shared/gatekeeper";
import type { CloudflareVerifier } from "../cloudflare.js";
import { hasWorkerEditorScopes, WORKER_ADMIN_SCOPE, WORKER_CREATION_SCOPES, WORKER_READ_ONLY_SLICE, WORKER_READ_SCOPES, WORKER_SCRIPT_SCOPES, assertCreatableWorkerScriptName, assertWorkerScriptName, parseWorkerCreationConfiguration, workerContentSubresourceId, workerLegacyContentSubresourceId, workerLegacyVersionContentSubresourceId, workerLegacyVersionSubresourceId, workerScriptSubresourceId, workerScriptUrl, workerVersionSubresourceId, workerVersionsSubresourceId, type WorkerScriptAccessLevel } from "../resources.js";
import { obsContext } from "../observability.js";
import { VENDOR_ID } from "../vendor.js";
import { CloudflareAuthUnavailableError, CloudflareResponseBodyReadError, createCloudflareClient, orNullOnNotFound, type AccessTokenOptions } from "../cloudflare-client.js";
import { CloudflareUpstreamError } from "../metadata/remediation.js";
import { cfPolicyResolver } from "../metadata/evaluators.js";
import { MAX_SCRIPT_CONTENT_BYTES, MAX_VERSION_MODULES_RESPONSE_BYTES, cfApiFetchRawBytes, createVersionModulesCompactOptions, decodeWorkerModuleBytes, hasSourcemapCrowdedOutSource, parseVersionModulesContent, parseWorkerScriptContent, runCloudflareMutation, confirmsNoAssets } from "../platform-api.js";
import { parseCloudflareProbeTarget } from "../observer-probe.js";
import { verifyCloudflareSubresourceAccess } from "../observer-verifier.js";
import type { WorkersDeployment, WorkersVersion, WorkersVersionItemFull, WorkersVersionItemShort } from "../openapi/index.d.ts";
import { inspectWorkerMutationFence, readWorkerMutationUnknownOutcome, reconcileWorkerMutationUnknownOutcome, resolvePlatformAuthority, resolvePlatformToken, resolveWorkerAdminPlatformGrant, resolveWorkerEditorPlatformGrant, withWorkerMutationLock } from "./shared.js";
import { CREATE_WORKER_OPERATION, CREATE_WORKER_VERSION_CONFIG_POLICY, CREATE_WORKER_VERSION_OPERATION, DEFAULT_LIST_VERSIONS_PER_PAGE, DEFAULT_WORKER_COMPATIBILITY_DATE, DOWNLOAD_BLOB_SPEC, FILE_SWEEP_GRACE_MS, MAX_DEPLOYABLE_VERSIONS, MAX_STORED_MODULE_TOTAL_BYTES, MAX_UPLOAD_TOTAL_BYTES, UPLOAD_VERSION_OPERATION, WORKER_ACTIONS, WORKER_SLICE, allocateProvisionalVersionId, assertMatchingVersionId, assertNoTargetVersionMigrations, assertWorkerUploadPayloadSize, assertWorkersDevEligibleScriptName, buildWorkerUploadMetadata, captureLiveBaseline, captureNotFound, collectLiveSecretNames, extractExtraRuntimeSettings, extractLiveContainers, extractLiveRuntimeSettings, extractLiveWorkerExports, extractVerifiedBindings, fetchDeployableLiveVersions, fetchLatestWorkerVersionState, fetchLegacyWorkerVersion, fetchLiveDeployments, fetchLiveWorkerSecretNames, verifyReconcileLiveState, verifyWorkerAccessForFenceClear, fetchLiveWorkerSettings, fetchLiveWorkerVersionsPage, fetchFirstRolloutModernVersions, fetchModernWorkerVersion, isModernWorkerVersionsListEmpty, fetchModernWorkerVersionsPage, fetchWorkerSubdomainSnapshot, fileHandlesForAction, firstBool, hasMigrationSpec, isProvisionalVersionId, isUploadActionKind, mapBindingSummaries, mapLegacyVersionDetail, mapModernVersionDetail, mapVersionSummary, mergeLiveRuntimeSource, normalizeDeployVersionInput, normalizeRollbackDeploymentInput, normalizeSetSubdomainInput, normalizeUsableVersionId, projectUploadRuntimeSettings, readLegacyBoundToPinnedWorker, releaseUploadModules, requireBoundHost, resolveCreatedWorkerActionFence, fetchUploadVersionWindowImpact, resolveEffectivePreviewsEnabled, runWith401AuthRetry, selectVersionBindingsRaw, validateBoundedInt, validateCreatedWorkerReceiptReplay, validateOptionalTimestamp, validateTargetVersionId, validateUploadVersionInput, verifyPinnedWorkerIdentity, workerClient, type BoundWorkerActionHost, type CreatedWorkerReceipt, type NormalizedUploadVersionPayload, type StoredWorkerModule, type WorkerActionHost, type WorkerActionMap, type WorkerLiveBaseline, type WorkerTaggedAction } from "../worker-script-actions.js";
import type { CloudflareWorkerScriptAdminSession, DeleteWorkerScriptResult, DeployWorkerVersionInput, GetScriptContentInput, ListWorkerDeploymentsInput, ListWorkerVersionsInput, ReconcileStagedSubmissionResult, ReconcileUnknownOutcomeResult, RollbackWorkerInput, SetWorkerSubdomainInput, SetWorkerSubdomainResult, UploadWorkerVersionInput, UploadWorkerVersionResult, WorkerBindingSummary, WorkerDeploymentResult, WorkerDeploymentSummary, WorkerJsonValue, WorkerRollbackResult, WorkerScriptContent, WorkerScriptContentModule, WorkerScriptSettings, WorkerSubdomainStatus, WorkerVersionDetail, WorkerVersionSummary } from "../worker-script-types.js";
import WORKER_SCRIPT_TYPES_CODE from "../worker-script-types.txt";

export type { WorkerScriptAccessLevel };
export type CloudflareWorkerScriptGatekeeperProps =
  | { readonly userObjectId: string; readonly accountId: string; readonly scriptName: string; readonly workerId?: string; readonly access?: WorkerScriptAccessLevel }
  | { readonly creation: { readonly scriptName: string } };

function isPendingCreation(props: CloudflareWorkerScriptGatekeeperProps): props is { readonly creation: { readonly scriptName: string } } {
  return "creation" in props;
}

function retainDeployableLiveVersions<T extends { readonly id?: unknown }>(liveItems: readonly T[] | null, hasPendingUpload: boolean, displacedVersionId?: string): readonly T[] {
  const items = liveItems ?? [], displaced = hasPendingUpload && displacedVersionId && displacedVersionId !== "unknown" ? normalizeUsableVersionId(displacedVersionId) : undefined;
  return hasPendingUpload ? (displaced ? items.filter((item) => normalizeUsableVersionId(item.id) !== displaced) : items).slice(0, MAX_DEPLOYABLE_VERSIONS - 1) : items;
}

const DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
const WORKER_LIFECYCLE = WORKER_SLICE.lifecycle!;
const stagedNeedsAdmin = (staged: readonly { readonly action: WorkerTaggedAction }[], hasFence: boolean, localDelete: unknown, fence: { readonly requiresAdmin?: boolean; readonly actionLabel?: string } | null | undefined): boolean => staged.some((e) => e.action.kind === "deleteScript" || (isUploadActionKind(e.action.kind) && (e.action.payload as NormalizedUploadVersionPayload).requiresAdminScope === true)) || (hasFence && (localDelete != null || fence?.requiresAdmin === true || fence?.actionLabel === "deleteScript"));
const CREATED_WORKER_KEY = WORKER_LIFECYCLE.creation?.receiptStorageKey ?? "createdWorker";
const PENDING_CREATE_DISPATCH_KEY = "pendingCreationDispatch";
const LOCAL_DELETE_RECOVERY_KEY = "localDeleteRecovery";
const ACTION_JOURNAL_NAMESPACE = "WorkerScriptActions";
const ACTION_JOURNAL_RECORD_PREFIX = `${ACTION_JOURNAL_NAMESPACE}:action:`;
const WORKER_FILE_PREFIX = "WorkerFile:";
const WORKER_FILE_ALLOCATION_PREFIX = "WorkerFileAlloc:";
const DEFAULT_LIST_DEPLOYMENTS_PER_PAGE = 10;
const MAX_LIST_DEPLOYMENTS_PER_PAGE = 100;
const MAX_LIST_DEPLOYMENTS_PAGE = 1000;
const MAX_PENDING_VERSIONS_PAGE = 5;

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

const logger = obsContext.createLogger({ component: "gatekeeper.cloudflare.worker_script", vendorId: VENDOR_ID });
function runBestEffortCleanup(event: string, step: string, fn: () => void): void {
  try { fn(); } catch (error) { logger.warn("Best-effort cleanup failed; orphan sweep will retry", { event, failureKind: step, error }); }
}


@validateRpc()
export class CloudflareWorkerScriptSessionImpl extends RpcTarget implements CloudflareWorkerScriptAdminSession {
  readonly #host: WorkerActionHost;
  readonly #journal: ActionJournal<WorkerTaggedAction>;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #subresourceId: string | undefined;
  readonly #listReferencedJournalEntries: () => readonly { readonly id: number; readonly action: WorkerTaggedAction; readonly staged: boolean }[];
  readonly #pruneOrphanedUploadFiles: () => void;
  readonly #mutationQueue: SerialTaskQueue;
  constructor(host: WorkerActionHost, journal: ActionJournal<WorkerTaggedAction>, queue: RpcStub<ApprovalQueue>, subresourceId: string | undefined, listReferencedJournalEntries: () => readonly { readonly id: number; readonly action: WorkerTaggedAction; readonly staged: boolean }[], pruneOrphanedUploadFiles: () => void, mutationQueue: SerialTaskQueue) {
    super();
    this.#host = host; this.#journal = journal; this.#queue = queue; this.#subresourceId = subresourceId;
    this.#listReferencedJournalEntries = listReferencedJournalEntries; this.#pruneOrphanedUploadFiles = pruneOrphanedUploadFiles; this.#mutationQueue = mutationQueue;
  }
  [Symbol.dispose](): void { this.#queue[Symbol.dispose](); }
  #boundSubresourceId(bound: BoundWorkerActionHost): string {
    return this.#subresourceId ?? workerScriptSubresourceId(bound.accountId, bound.workerId ?? bound.scriptName);
  }
  async #authorizeRead(title: string, description: string, subresources?: readonly string[]): Promise<void> {
    if (this.#host.accountId !== undefined && (!subresources || subresources.length === 0)) throw new Error("Cloudflare Worker read authorization requires non-empty canonical subresources.");
    const obs: ObservationDescription = subresources && subresources.length > 0 ? { title, description, subresources: [...subresources] } : { title, description };
    await this.#queue.authorizeObservation(obs);
  }
  #resolveBoundVersionId(rawId: string, emptyMessage?: string): string {
    const validated = validateTargetVersionId(rawId, emptyMessage, { allowProvisional: true });
    if (!isProvisionalVersionId(validated)) return validated;
    if (!this.#host.versionIds) throw new Error(`Pending Worker version "${validated}" has not been uploaded yet; wait for uploadVersion to complete before referencing it.`);
    return this.#host.versionIds.requireResolved(validated);
  }
  #findPendingUploadAction(provisionalVersionId?: string): NormalizedUploadVersionPayload | undefined {
    const pendingUploads = this.#journal.listPending().filter((entry) => isUploadActionKind(entry.action.kind)).map((entry) => entry.action.payload as NormalizedUploadVersionPayload);
    if (provisionalVersionId !== undefined) return pendingUploads.find((p) => p.provisionalVersionId === provisionalVersionId);
    return pendingUploads.length === 1 ? pendingUploads[0] : undefined;
  }
  #assertNoPendingMutation(actionLabel: string, allowChainedProvisionalVersionIds?: readonly string[]): void {
    const active = this.#listReferencedJournalEntries();
    if (active.length === 0) return;
    const blockingErr = (entry: (typeof active)[number]) => new Error(entry.staged ? `Worker "${this.#host.scriptName}" has an unconfirmed staged mutation (${entry.action.kind}). Approve or reject it if a pending request exists, or call reconcileStagedSubmission() before staging ${actionLabel}.` : `Worker "${this.#host.scriptName}" already has a pending mutation (${entry.action.kind}). Approve or reject it before staging ${actionLabel}.`);
    if (actionLabel === "reconcileStagedSubmission") { const pending = active.find((e) => !e.staged && e.action.kind === "reconcileStagedSubmission"); if (pending) throw blockingErr(pending); return; }
    if (actionLabel === "reconcileUnknownOutcome" || actionLabel === "clearUnknownOutcomeFence") { const pending = active.find((e) => e.action.kind === "reconcileUnknownOutcome" || e.action.kind === "clearUnknownOutcomeFence"); if (pending) throw blockingErr(pending); return; }
    if (active.length === 1 && !active[0]!.staged && allowChainedProvisionalVersionIds?.length) {
      const only = active[0]!.action;
      const provId = isUploadActionKind(only.kind) ? (only.payload as NormalizedUploadVersionPayload).provisionalVersionId : undefined;
      if (provId && allowChainedProvisionalVersionIds.includes(provId)) return;
    }
    throw blockingErr(active[0]!);
  }
  async #acquireScopedGrant(level: "edit" | "admin", actionLabel: string, expectedAuthority?: string): Promise<{ readonly authority: string; readonly token?: (opts?: AccessTokenOptions) => Promise<string> }> {
    const isAdmin = level === "admin", authChanged = (exp: string, got: string) => new CloudflareAuthUnavailableError(`Cloudflare connection authority changed while staging ${actionLabel} (expected ${exp}, got ${got}). Retry ${actionLabel}.`);
    const getGrant = this.#host.accountId ? (isAdmin ? this.#host.getAdminGrant : this.#host.getEditorGrant) : undefined;
    if (getGrant) {
      let cur = await getGrant();
      if (expectedAuthority !== undefined && cur.authority !== expectedAuthority) throw authChanged(expectedAuthority, cur.authority);
      const pinned = cur.authority;
      return { authority: pinned, token: async (opts?: AccessTokenOptions) => { if (!opts?.forceRefresh) return cur.token; cur = await getGrant(opts); if (cur.authority !== pinned) throw authChanged(pinned, cur.authority); return cur.token; } };
    }
    const getTok = this.#host.accountId ? (isAdmin ? this.#host.getAdminToken : this.#host.getEditorToken) : undefined;
    if (getTok) {
      let tok = await getTok(); const pinned = await this.#host.getAuthority();
      if (expectedAuthority !== undefined && pinned !== expectedAuthority) throw authChanged(expectedAuthority, pinned);
      return { authority: pinned, token: async (opts?: AccessTokenOptions) => { if (!opts?.forceRefresh) return tok; tok = await getTok(opts); const next = await this.#host.getAuthority(); if (next !== pinned) throw authChanged(pinned, next); return tok; } };
    }
    const scopes = await this.#host.getGrantedScopes();
    if (isAdmin ? !WORKER_CREATION_SCOPES.every((s) => scopes.includes(s)) : !hasWorkerEditorScopes(scopes))
      throw new Error(isAdmin ? `Operation on Worker "${this.#host.scriptName}" requires Workers Admin permission (${WORKER_ADMIN_SCOPE}) for ${actionLabel}. Grant Workers Admin on your Cloudflare connection and retry.` : `Operation on Worker "${this.#host.scriptName}" requires Workers Editor permission (${WORKER_SCRIPT_SCOPES.join(", ")}) for ${actionLabel}. Grant Worker script access and retry.`);
    const pinned = await this.#host.getAuthority();
    if (expectedAuthority !== undefined && pinned !== expectedAuthority) throw authChanged(expectedAuthority, pinned);
    if (!this.#host.accountId) return { authority: pinned };
    let tok: string | undefined;
    return { authority: pinned, token: async (opts?: AccessTokenOptions) => { if (!opts?.forceRefresh && tok !== undefined) return tok; tok = await this.#host.getToken(opts); const next = await this.#host.getAuthority(); if (next !== pinned) throw authChanged(pinned, next); return tok; } };
  }
  async #submit<K extends keyof WorkerActionMap>(kind: K, payload: WorkerActionMap[K], generation: string, actionLabel?: string, allowChainedProvisionalVersionIds?: readonly string[]): Promise<void> {
    await this.#mutationQueue.run(async () => {
      if (actionLabel) this.#assertNoPendingMutation(actionLabel, allowChainedProvisionalVersionIds);
      await WORKER_ACTIONS.bind(this.#journal, this.#host).submit(this.#queue, kind, payload, { fence: { generation } });
    });
  }
  async #authorizeVersionModules(bound: BoundWorkerActionHost, ver: { id?: string; main_module?: string; modules: readonly unknown[] }, versionId: string, subresourceId: string, descriptionSuffix: string, omittedPrefix?: string, sourcemapsOmitted = false): Promise<WorkerScriptContent> {
    const content = parseVersionModulesContent({ scriptName: bound.scriptName, versionId: ver.id ?? versionId, ...(ver.main_module ? { mainModule: ver.main_module } : {}), modules: ver.modules, ...(omittedPrefix ? { omittedPrefix } : {}) });
    const omittedCount = content.modules.filter((m) => m.contentOmitted).length;
    await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" ${descriptionSuffix}`, `Read ${content.modules.length} module(s) (${content.totalBytes} bytes, format=${content.format}${omittedCount > 0 ? `, ${omittedCount} omitted` : ""}${sourcemapsOmitted ? ", source maps omitted" : ""}) for Worker "${bound.scriptName}"`, [subresourceId]);
    return sourcemapsOmitted ? { ...content, sourcemapsOmitted: true } : content;
  }
  async #fetchModernVersionModules(client: ReturnType<typeof workerClient>, versionId: string, omittedPrefix: string) {
    const fetchOne = (include: "modules,sourcemaps" | "modules") => orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", { path: { version_id: versionId }, query: { include } }));
    try { const res = (await fetchOne("modules,sourcemaps"))?.result; if (!hasSourcemapCrowdedOutSource(res?.modules, omittedPrefix)) return { result: res, sourcemapsOmitted: false }; } catch (err) { if (!(err instanceof CloudflareResponseBodyReadError && err.failureKind === "body_too_large")) throw err; }
    return { result: (await fetchOne("modules"))?.result, sourcemapsOmitted: true };
  }

  async getSettings(): Promise<WorkerScriptSettings> {
    const bound = requireBoundHost(this.#host);
    const { worker: verifiedWorker, value: raw } = await fetchLiveWorkerSettings(bound);
    let source: "legacy" | "modern" = "legacy", rawRecord = (raw ?? {}) as Record<string, unknown>, confirmedEmpty = false, activeVersionId: string | undefined, bindingsRaw: unknown = rawRecord["bindings"], bindingsUnavailable = false, usedModernVersions = false, usedModernVersion = false, usedLegacyBindings = false;
    if (raw === null || !Array.isArray(bindingsRaw)) {
      const failFallback = async (msg: string, extraSubs: readonly string[] = []): Promise<Error> => { await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" settings`, `Read fallback settings state for Worker "${bound.scriptName}"`, [this.#boundSubresourceId(bound), ...(bound.workerId && usedModernVersions ? [workerVersionsSubresourceId(bound.accountId, bound.workerId)] : []), ...extraSubs]); return new Error(msg); };
      try {
        const versionState = await fetchLatestWorkerVersionState(bound);
        usedModernVersions = versionState.status === "empty" || (versionState.status === "version" && versionState.proof !== "legacy");
        if (versionState.status === "empty") { confirmedEmpty = true; if (raw === null) source = "modern"; bindingsRaw = []; }
        else if (versionState.status !== "version") { if (raw === null) throw await failFallback(`Cloudflare Worker "${bound.scriptName}" settings returned 404 and version history could not be verified.`); bindingsUnavailable = true; }
        else {
          const deployments = await fetchLiveDeployments(bound), activeSplits = deployments?.[0]?.versions, activeIds = Array.isArray(activeSplits) ? activeSplits.map((v) => normalizeUsableVersionId(v.version_id)).filter((id): id is string => id !== undefined) : [];
          if (deployments === null) { if (raw === null) throw await failFallback(`Cloudflare Worker "${bound.scriptName}" settings returned 404 and active deployment could not be verified.`); bindingsUnavailable = true; }
          else if (deployments.length === 0) { if (raw === null) throw await failFallback(`Cloudflare Worker "${bound.scriptName}" has uploaded versions, but no active deployment; inspect uploaded versions with listVersions() and getVersion().`); bindingsUnavailable = true; }
          else if (!Array.isArray(activeSplits) || activeSplits.length !== 1 || activeIds.length !== 1 || activeSplits[0]?.percentage !== 100) { if (raw === null) throw await failFallback(`Cloudflare Worker "${bound.scriptName}" settings returned 404 and the active deployment does not resolve to a single 100% version; inspect deployed versions with listDeployments() and getVersion().`); bindingsUnavailable = true; }
          else {
            activeVersionId = activeIds[0]!;
            const modern = await fetchModernWorkerVersion(bound, activeVersionId); usedModernVersion = Boolean(modern);
            if (raw === null && !modern) throw await failFallback(`Cloudflare Worker "${bound.scriptName}" has uploaded versions, but settings were unavailable for the active deployment version.`);
            const needLegacy = extractVerifiedBindings(modern) === null;
            const legacy = needLegacy ? await fetchLegacyWorkerVersion(bound, activeVersionId) : null, resolvedBindings = selectVersionBindingsRaw(modern, legacy, activeVersionId);
            if (extractVerifiedBindings(resolvedBindings) === null) {
              if (raw === null) throw await failFallback(`Cloudflare Worker "${bound.scriptName}" active deployment version omitted bindings and legacy version bindings could not be verified.`, [...(modern && bound.workerId ? [workerVersionSubresourceId(bound.accountId, bound.workerId, activeVersionId)] : []), ...(legacy ? [workerLegacyVersionSubresourceId(bound.accountId, bound.workerId ?? bound.scriptName, activeVersionId, true)] : [])]);
              usedLegacyBindings = Boolean(legacy); bindingsUnavailable = true;
            } else { if (raw === null) { source = "modern"; rawRecord = modern!; } bindingsRaw = resolvedBindings!["bindings"]; usedLegacyBindings = resolvedBindings !== modern; }
          } }
      } catch (err) { if (raw === null || err instanceof CloudflareAuthUnavailableError || err instanceof ActionApplyError || (err instanceof Error && err.name === "CloudflareIdentityMismatchError") || (err instanceof CloudflareUpstreamError && err.classification.kind === "authentication_failed")) throw err; bindingsUnavailable = true; }
    }
    const bindings = bindingsUnavailable ? null : mapBindingSummaries(bindingsRaw), extracted = extractLiveRuntimeSettings(rawRecord, source).settings, extraRuntime = extractExtraRuntimeSettings(extracted);
    const rawObs = rawRecord["observability"] as { enabled?: boolean; logs?: { enabled?: boolean } } | undefined, verifiedObs = verifiedWorker?.observability;
    const observabilityEnabled = firstBool(rawObs?.enabled, verifiedObs?.enabled);
    const verifiedLogsMatchesRaw = typeof rawObs?.enabled !== "boolean" || typeof verifiedObs?.enabled !== "boolean" || verifiedObs.enabled === rawObs.enabled;
    const logsEnabled = firstBool(rawObs?.logs?.enabled, verifiedLogsMatchesRaw ? verifiedObs?.logs?.enabled : undefined, rawObs?.enabled, verifiedObs?.enabled);
    const settings: WorkerScriptSettings = {
      scriptName: bound.scriptName, ...(typeof extracted["compatibility_date"] === "string" ? { compatibilityDate: extracted["compatibility_date"] } : {}), compatibilityFlags: Array.isArray(extracted["compatibility_flags"]) ? [...(extracted["compatibility_flags"] as string[])] : [],
      ...(typeof extracted["usage_model"] === "string" ? { usageModel: extracted["usage_model"] } : {}), ...(observabilityEnabled !== undefined ? { observabilityEnabled } : {}), ...(logsEnabled !== undefined ? { logsEnabled } : {}), bindings, ...(Object.keys(extraRuntime).length > 0 ? { runtimeSettings: extraRuntime } : {}),
    };
    await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" settings`, confirmedEmpty ? `Read settings for newly created Worker "${bound.scriptName}" (no uploaded versions yet)` : bindings === null ? `Read settings for Worker "${bound.scriptName}" (binding inventory unavailable)` : `Read settings and ${bindings.length} binding summary(ies) for Worker "${bound.scriptName}"`, [this.#boundSubresourceId(bound), ...(bound.workerId && usedModernVersions ? [workerVersionsSubresourceId(bound.accountId, bound.workerId)] : []), ...(bound.workerId && usedModernVersion && activeVersionId ? [workerVersionSubresourceId(bound.accountId, bound.workerId, activeVersionId)] : []), ...(usedLegacyBindings && activeVersionId ? [workerLegacyVersionSubresourceId(bound.accountId, bound.workerId ?? bound.scriptName, activeVersionId, true)] : [])]);
    return settings;
  }

  async #readPendingUploadContent(pendingUpload: NormalizedUploadVersionPayload): Promise<WorkerScriptContent | null> {
    const modules: WorkerScriptContentModule[] = [];
    let totalBytes = 0, inlineBytes = 0, omittedCount = 0;
    const ordered = pendingUpload.modules.map((mod, idx) => ({ mod, idx, contentType: normalizeMediaType(mod.contentType) || inferContentTypeFromFilename(mod.filename) })).toSorted((a, b) => Number(a.contentType === "application/source-map" || a.mod.filename.toLowerCase().endsWith(".map")) - Number(b.contentType === "application/source-map" || b.mod.filename.toLowerCase().endsWith(".map")) || a.idx - b.idx);
    for (const { mod, idx, contentType } of ordered) {
      const sizeBytes = mod.file.size;
      if (isBinaryBlobPart(mod.filename, contentType, DOWNLOAD_BLOB_SPEC)) { totalBytes += sizeBytes; modules[idx] = { filename: mod.filename, contentType, sizeBytes, isBinary: true }; }
      else if (inlineBytes + sizeBytes > MAX_SCRIPT_CONTENT_BYTES) { totalBytes += sizeBytes; omittedCount += 1; modules[idx] = { filename: mod.filename, contentType, sizeBytes, isBinary: false, contentOmitted: true }; }
      else {
        let bytes: Uint8Array;
        try { bytes = await this.#host.files.read(mod.file); } catch (err) {
          if ((pendingUpload.provisionalVersionId && this.#host.versionIds?.isResolved(pendingUpload.provisionalVersionId)) || !this.#findPendingUploadAction(pendingUpload.provisionalVersionId)) return null;
          throw err;
        }
        totalBytes += bytes.byteLength;
        if (inlineBytes + bytes.byteLength > MAX_SCRIPT_CONTENT_BYTES) { omittedCount += 1; modules[idx] = { filename: mod.filename, contentType, sizeBytes: bytes.byteLength, isBinary: false, contentOmitted: true }; }
        else { const decoded = decodeWorkerModuleBytes(mod.filename, contentType, bytes); if (!decoded.isBinary) inlineBytes += bytes.byteLength; modules[idx] = decoded; }
      }
    }
    const content: WorkerScriptContent = { scriptName: this.#host.scriptName, versionId: pendingUpload.provisionalVersionId, format: "multipart", mainModule: pendingUpload.mainModule, totalBytes, modules };
    const subresources = this.#host.accountId !== undefined ? [this.#boundSubresourceId(this.#host as BoundWorkerActionHost)] : undefined;
    await this.#authorizeRead(`Inspect Worker "${this.#host.scriptName}" pending script content`, `Read ${content.modules.length} staged module(s) (${content.totalBytes} bytes, format=${content.format}${omittedCount > 0 ? `, ${omittedCount} omitted` : ""}) for Worker "${this.#host.scriptName}"`, subresources);
    return content;
  }
  async getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent> {
    if (input?.versionId !== undefined) {
      const validatedId = validateTargetVersionId(input.versionId, undefined, { allowProvisional: true });
      const pendingUpload = isProvisionalVersionId(validatedId) && !this.#host.versionIds?.isResolved(validatedId) ? this.#findPendingUploadAction(validatedId) : undefined;
      const staged = pendingUpload && pendingUpload.provisionalVersionId === validatedId ? await this.#readPendingUploadContent(pendingUpload) : null;
      if (staged) return staged;
      const bound = requireBoundHost(this.#host), workerRef = bound.workerId ?? bound.scriptName, compactBase64 = createVersionModulesCompactOptions(), client = workerClient(bound, { suppressNotFoundWarn: true, maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES, compactBase64 });
      const versionId = this.#resolveBoundVersionId(validatedId);
      if (bound.workerId) await verifyPinnedWorkerIdentity(bound);
      const { result: modernVer, sourcemapsOmitted } = bound.workerId ? await this.#fetchModernVersionModules(client, versionId, compactBase64.omittedPrefix) : { result: undefined, sourcemapsOmitted: false };
    if (modernVer) {
      assertMatchingVersionId(modernVer.id, versionId, "version");
        if (Array.isArray(modernVer.modules)) return this.#authorizeVersionModules(bound, { ...modernVer, modules: modernVer.modules }, versionId, workerContentSubresourceId(bound.accountId, workerRef, versionId), `version ${versionId.slice(0, 8)}`, compactBase64.omittedPrefix, sourcemapsOmitted);
        throw new Error(`Cloudflare version "${validatedId}" was found for Worker "${bound.scriptName}", but did not return readable module source.`);
      }
      const { value: legacyResp } = await readLegacyBoundToPinnedWorker(bound, () => orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", { path: { version_id: versionId } })));
      const rawVersion = legacyResp?.result as { id?: string; main_module?: string; modules?: readonly unknown[] } | undefined;
      if (rawVersion) {
        assertMatchingVersionId(rawVersion.id, versionId, "legacy version");
        if (Array.isArray(rawVersion.modules)) return this.#authorizeVersionModules(bound, { ...rawVersion, modules: rawVersion.modules }, versionId, workerLegacyVersionContentSubresourceId(bound.accountId, workerRef, versionId, true), `version ${versionId.slice(0, 8)}`, compactBase64.omittedPrefix);
        const beforeLatest = await fetchLatestWorkerVersionState(bound);
        if (beforeLatest.status !== "version" || beforeLatest.versionId !== versionId) throw new Error(`Cloudflare version "${validatedId}" for Worker "${bound.scriptName}" has no readable module source via legacy version metadata; legacy raw script download only covers the latest version.`);
        const { value: raw } = await readLegacyBoundToPinnedWorker(bound, () => cfApiFetchRawBytes(bound.getToken, "GET", `/accounts/${encodeURIComponent(bound.accountId)}/workers/scripts/${encodeURIComponent(bound.scriptName)}`, { slice: WORKER_READ_ONLY_SLICE, boundValues: { account_id: bound.accountId, script_name: bound.scriptName, ...(bound.workerId ? { worker_id: bound.workerId } : {}) }, allowNotFound: true }));
        const afterLatest = await fetchLatestWorkerVersionState(bound);
        if (afterLatest.status !== "version" || afterLatest.versionId !== versionId) throw new Error(`Cloudflare Worker "${bound.scriptName}" latest version changed while reading version "${validatedId}" via legacy raw script download; retry getScriptContent.`);
        if (!raw) throw new Error(`Cloudflare version "${validatedId}" for Worker "${bound.scriptName}" has no readable module source; legacy raw script download returned 404.`);
        const content = await parseWorkerScriptContent(bound.scriptName, raw.contentType, raw.bytes, raw.status);
        if (content.format === "empty") throw new Error(`Cloudflare version "${validatedId}" for Worker "${bound.scriptName}" has no readable module source; legacy raw script download returned empty content.`);
        await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" version ${versionId.slice(0, 8)} content`, `Read ${content.modules.length} module(s) (${content.totalBytes} bytes, format=${content.format}) for Worker "${bound.scriptName}" version ${versionId.slice(0, 8)}`, [workerLegacyContentSubresourceId(bound.accountId, workerRef), workerLegacyVersionSubresourceId(bound.accountId, workerRef, versionId, true), ...(bound.workerId && (beforeLatest.proof !== "legacy" || afterLatest.proof !== "legacy") ? [workerVersionSubresourceId(bound.accountId, bound.workerId, versionId)] : []), ...(beforeLatest.proof !== "modern" || afterLatest.proof !== "modern" ? [this.#boundSubresourceId(bound)] : [])]);
        return { ...content, versionId };
      }
      throw new Error(`Cloudflare version "${validatedId}" was not found or has no readable module source for Worker "${bound.scriptName}".`);
    }
    const pendingUpload = this.#findPendingUploadAction();
    if (pendingUpload) {
      const staged = await this.#readPendingUploadContent(pendingUpload);
      if (staged) return staged;
      const provId = pendingUpload.provisionalVersionId;
      if (provId && this.#host.versionIds?.isResolved(provId)) return this.getScriptContent({ versionId: provId });
    }
    const bound = requireBoundHost(this.#host), workerRef = bound.workerId ?? bound.scriptName, compactBase64 = createVersionModulesCompactOptions(), client = workerClient(bound, { suppressNotFoundWarn: true, maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES, compactBase64 });
    if (bound.workerId) {
      await verifyPinnedWorkerIdentity(bound);
      const { result: latestVer, sourcemapsOmitted } = await this.#fetchModernVersionModules(client, "latest", compactBase64.omittedPrefix);
      if (latestVer) {
        if (!Array.isArray(latestVer.modules)) throw new Error(`Cloudflare latest version for Worker "${bound.scriptName}" did not return readable module source.`);
        const resolvedId = normalizeUsableVersionId(typeof latestVer.id === "string" && latestVer.id.toLowerCase() !== "latest" ? latestVer.id.trim() : undefined);
        if (!resolvedId) throw new Error(`Cloudflare latest version for Worker "${bound.scriptName}" did not return a valid version UUID.`);
        return this.#authorizeVersionModules(bound, { ...latestVer, modules: latestVer.modules }, resolvedId, workerContentSubresourceId(bound.accountId, workerRef, resolvedId), `latest version ${resolvedId.slice(0, 8)}`, compactBase64.omittedPrefix, sourcemapsOmitted);
      }
    }
    const { value: raw } = await readLegacyBoundToPinnedWorker(bound, () => cfApiFetchRawBytes(bound.getToken, "GET", `/accounts/${encodeURIComponent(bound.accountId)}/workers/scripts/${encodeURIComponent(bound.scriptName)}`, { slice: WORKER_READ_ONLY_SLICE, boundValues: { account_id: bound.accountId, script_name: bound.scriptName, ...(bound.workerId ? { worker_id: bound.workerId } : {}) }, allowNotFound: true }));
    const probeUploadedVersionState = async (): Promise<{ readonly status: "none" | "has_versions" | "unavailable"; readonly modern: boolean }> => {
      if (bound.workerId) {
        const modernResp = await orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions", { query: { page: 1, per_page: 1 } }));
        if (modernResp !== null) { const info = (modernResp as { readonly result_info?: { readonly total_count?: number; readonly total_pages?: number } }).result_info; return { status: !Array.isArray(modernResp.result) || (modernResp.result.length === 0 && ((typeof info?.total_count === "number" && info.total_count > 0) || (typeof info?.total_pages === "number" && info.total_pages > 1))) ? "unavailable" : modernResp.result.length > 0 ? "has_versions" : "none", modern: true }; }
      }
      const versions = await fetchLiveWorkerVersionsPage(bound, { page: 1, perPage: 1, requireItemsArray: true });
      return { status: versions === null ? "unavailable" : versions.length > 0 ? "has_versions" : "none", modern: false };
    };
    if (!raw) {
      const { status: versionState, modern } = await probeUploadedVersionState();
      await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" script content`, versionState === "none" ? `Read script content for newly created Worker "${bound.scriptName}" (0 uploaded versions, 0 bytes)` : `Read script content fallback state for Worker "${bound.scriptName}"`, [this.#boundSubresourceId(bound), ...(bound.workerId && modern ? [workerVersionsSubresourceId(bound.accountId, bound.workerId)] : [])]);
      if (versionState === "has_versions") throw new Error(`Cloudflare Worker "${bound.scriptName}" has uploaded versions, but script content download returned 404.`);
      if (versionState === "unavailable") throw new Error(`Cloudflare Worker "${bound.scriptName}" script content download returned 404 and version history could not be read.`);
      return { scriptName: bound.scriptName, format: "empty", totalBytes: 0, modules: [] };
    }
    const content = await parseWorkerScriptContent(bound.scriptName, raw.contentType, raw.bytes, raw.status);
    if (content.format === "empty") {
      let confirmedZeroVersions = false, usedModernVersions = false;
      try { const probe = await probeUploadedVersionState(); confirmedZeroVersions = probe.status === "none"; usedModernVersions = probe.modern; }
      catch (err) { if (err instanceof CloudflareAuthUnavailableError) throw err; }
      await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" script content`, confirmedZeroVersions ? `Read script content for newly created Worker "${bound.scriptName}" (0 uploaded versions, 0 bytes)` : `Read script content for Worker "${bound.scriptName}" (0 bytes)`, [confirmedZeroVersions ? this.#boundSubresourceId(bound) : workerLegacyContentSubresourceId(bound.accountId, workerRef), ...(bound.workerId && usedModernVersions ? [workerVersionsSubresourceId(bound.accountId, bound.workerId)] : [])]);
      return content;
    }
    await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" script content`, `Read ${content.modules.length} module(s) (${content.totalBytes} bytes, format=${content.format}) for Worker "${bound.scriptName}"`, [workerLegacyContentSubresourceId(bound.accountId, workerRef)]);
    return content;
  }

  async getSubdomain(): Promise<WorkerSubdomainStatus> {
    const bound = requireBoundHost(this.#host);
    const sub = await fetchWorkerSubdomainSnapshot(bound, undefined, { allowUnavailableLegacy: true });
    const previewsEnabled = resolveEffectivePreviewsEnabled(sub);
    await this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" workers.dev subdomain`,
      `Read workers.dev subdomain status (enabled=${String(sub.enabled)}, previewsEnabled=${String(previewsEnabled)}) for Worker "${bound.scriptName}"`,
      [this.#boundSubresourceId(bound)],
    );
    return { enabled: sub.enabled, previewsEnabled, ...(sub.url ? { url: sub.url } : {}), ...(sub.previewUrlSuffix ? { previewUrlSuffix: sub.previewUrlSuffix } : {}) };
  }

  async listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]> {
    const bound = requireBoundHost(this.#host);
    const page = validateBoundedInt(input?.page, 1, 1, Number.MAX_SAFE_INTEGER, "versions page"), perPage = validateBoundedInt(input?.perPage, DEFAULT_LIST_VERSIONS_PER_PAGE, 1, Number.MAX_SAFE_INTEGER, "versions perPage");
    const pendingUpload = this.#findPendingUploadAction(), pendingSummary = pendingUpload?.provisionalVersionId ? { id: pendingUpload.provisionalVersionId, ...(pendingUpload.message ? { message: pendingUpload.message } : {}), ...(pendingUpload.tag ? { tag: pendingUpload.tag } : {}), ...(pendingUpload.alias ? { alias: pendingUpload.alias } : {}) } : undefined;
    const isPendingResolved = () => Boolean(pendingUpload?.provisionalVersionId && bound.versionIds?.isResolved(pendingUpload.provisionalVersionId));
    const mapLive = (items: readonly (WorkersVersionItemShort | WorkersVersion)[] | null | undefined) => { const seen = new Set<string>(); return (items ?? []).flatMap((item) => { const id = normalizeUsableVersionId(item.id); if (!id || seen.has(id)) return []; seen.add(id); return [mapVersionSummary(item, id)]; }); };
    const deployOpt = input?.deployable !== undefined ? { deployable: input.deployable } : {};
    let usedModern = false, summaries: WorkerVersionSummary[];
    const fetchPage = async (p: number): Promise<readonly (WorkersVersionItemShort | WorkersVersion)[]> => {
      const legacy = await fetchLiveWorkerVersionsPage(bound, { ...deployOpt, page: p, perPage, requireItemsArray: true });
      if (legacy !== null) return legacy;
      const modern = await fetchModernWorkerVersionsPage(bound, { page: p, perPage });
      if (modern !== null) { usedModern = true; return modern; }
      throw new Error(`Cloudflare Worker "${bound.scriptName}" version history is unavailable.`);
    };
    if (input?.deployable === true) {
      let live: readonly (WorkersVersionItemShort | WorkersVersion)[] | null = await fetchDeployableLiveVersions(bound);
      if (live === null) { if (await isModernWorkerVersionsListEmpty(bound)) { usedModern = true; live = []; } else { await this.#authorizeRead(`List versions for Worker "${bound.scriptName}"`, `Check deployable version history for Worker "${bound.scriptName}"`, [this.#boundSubresourceId(bound), ...(bound.workerId ? [workerVersionsSubresourceId(bound.accountId, bound.workerId)] : [])]); throw new Error(`Cloudflare Worker "${bound.scriptName}" filtered version history (deployable=true) is unavailable; call listVersions() for unfiltered version history.`); } }
      summaries = pendingSummary && !isPendingResolved() ? [pendingSummary, ...mapLive(retainDeployableLiveVersions(live, true, pendingUpload?.displacedRollbackVersion))] : mapLive(live);
    }
    else if (pendingSummary && !isPendingResolved()) {
      const livePage = async (p: number) => mapLive(await fetchPage(p));
      if (page === 1) { const live = await livePage(1); summaries = isPendingResolved() ? live : [pendingSummary, ...live.slice(0, perPage - 1)]; }
      else if (page > MAX_PENDING_VERSIONS_PAGE) throw new Error(`Cannot paginate beyond page ${MAX_PENDING_VERSIONS_PAGE} while an upload is pending for Worker "${bound.scriptName}"; use a larger perPage or wait for the pending upload to finish.`);
      else {
        const prev = await livePage(page - 1);
        let allEarlierFull = !isPendingResolved() && prev.length >= perPage;
        for (let p = 1; allEarlierFull && p < page - 1; p++) { if ((await livePage(p)).length < perPage || isPendingResolved()) allEarlierFull = false; }
        const carry = allEarlierFull ? [prev[perPage - 1]!] : [];
        if (carry.length >= perPage) summaries = carry;
        else { const curr = await livePage(page); summaries = carry.length > 0 && !isPendingResolved() ? [...carry, ...curr.filter((item) => item.id !== carry[0]!.id)].slice(0, perPage) : curr; }
      }
    } else summaries = mapLive(await fetchPage(page));
    await this.#authorizeRead(`List versions for Worker "${bound.scriptName}"`, `Listed ${summaries.length} version(s) for Worker "${bound.scriptName}" (page=${page}, perPage=${perPage})`, [this.#boundSubresourceId(bound), ...(usedModern && bound.workerId ? [workerVersionsSubresourceId(bound.accountId, bound.workerId)] : [])]);
    return summaries;
  }

  async getVersion(versionId: string): Promise<WorkerVersionDetail> {
    const validatedId = validateTargetVersionId(versionId, undefined, { allowProvisional: true });
    const pendingUpload = isProvisionalVersionId(validatedId) && !this.#host.versionIds?.isResolved(validatedId) ? this.#findPendingUploadAction(validatedId) : undefined;
    if (pendingUpload && pendingUpload.provisionalVersionId === validatedId) {
      const outgoing = pendingUpload.outgoingSettings ?? {}, compatibilityDate = pendingUpload.compatibilityDate ?? (typeof outgoing["compatibility_date"] === "string" ? outgoing["compatibility_date"] : undefined), compatibilityFlags = pendingUpload.outgoingSettings !== undefined ? (Array.isArray(outgoing["compatibility_flags"]) ? (outgoing["compatibility_flags"] as string[]) : undefined) : pendingUpload.compatibilityFlags, usageModel = pendingUpload.usageModel ?? (typeof outgoing["usage_model"] === "string" ? outgoing["usage_model"] : undefined), extraRuntime = extractExtraRuntimeSettings(outgoing);
      const explicitBindings = (pendingUpload.bindings ?? []).map((b) => ({ name: b.name, type: b.type })), explicitNames = new Set(explicitBindings.map((b) => b.name));
      const inheritedBindings = pendingUpload.keepBindings ? (pendingUpload.inheritedBindings ?? []).filter((b): b is { name: string; type: string } => typeof b.name === "string" && b.name.length > 0 && typeof b.type === "string" && b.type.length > 0 && !explicitNames.has(b.name)) : [];
      const bindings: WorkerBindingSummary[] = [...explicitBindings, ...inheritedBindings];
      const detail: WorkerVersionDetail = { id: validatedId, ...(pendingUpload.message ? { message: pendingUpload.message } : {}), ...(pendingUpload.tag ? { tag: pendingUpload.tag } : {}), ...(pendingUpload.alias ? { alias: pendingUpload.alias } : {}), ...(compatibilityDate ? { compatibilityDate } : {}), compatibilityFlags: compatibilityFlags ? [...compatibilityFlags] : [], ...(usageModel ? { usageModel } : {}), bindings, ...(Object.keys(extraRuntime).length > 0 ? { runtimeSettings: extraRuntime } : {}) };
      const subresources = pendingUpload.sourceSubresources?.length ? pendingUpload.sourceSubresources : this.#host.accountId !== undefined ? [this.#boundSubresourceId(this.#host as BoundWorkerActionHost), ...(this.#host.workerId && pendingUpload.baseline?.latestVersionId ? [workerVersionSubresourceId(this.#host.accountId, this.#host.workerId, pendingUpload.baseline.latestVersionId)] : [])] : undefined;
      await this.#authorizeRead(`Inspect pending version ${validatedId.slice(0, 8)} of Worker "${this.#host.scriptName}"`, `Read staged version metadata, runtime config, and ${detail.bindings.length} binding summary(ies) for Worker "${this.#host.scriptName}"`, subresources);
      return detail;
    }
    const bound = requireBoundHost(this.#host), normalizedId = this.#resolveBoundVersionId(validatedId);
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const [legacyRead, modernResult] = await Promise.all([
      readLegacyBoundToPinnedWorker(bound, () => captureNotFound(() => client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", { path: { version_id: normalizedId } }))),
      bound.workerId
        ? captureNotFound(() => client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", { path: { version_id: normalizedId } }), { allowPermissionDenial: true })
        : Promise.resolve({ found: false as const, error: undefined }),
    ]);
    const legacyResult = legacyRead.value;
    if (!legacyResult.found && !modernResult.found) {
      if ("permissionDenied" in modernResult && modernResult.permissionDenied) throw modernResult.error;
      throw legacyResult.error ?? new Error(`Version "${validatedId}" not found for Worker "${bound.scriptName}".`);
    }
    if (legacyResult.found) assertMatchingVersionId((legacyResult.data.data?.result as { id?: unknown } | undefined)?.id, normalizedId, "legacy version");
    if (modernResult.found) assertMatchingVersionId(modernResult.data.data?.result?.id, normalizedId, "version");

    const legacyDetail = legacyResult.found ? mapLegacyVersionDetail(legacyResult.data.data?.result as unknown as WorkersVersionItemFull, normalizedId) : undefined;
    const modernDetail = modernResult.found ? mapModernVersionDetail(modernResult.data.data?.result as WorkersVersion, normalizedId) : undefined;
    const mergedRuntime: Record<string, WorkerJsonValue> = { ...modernDetail?.runtimeSettings, ...legacyDetail?.runtimeSettings };
    const modernLimits = modernDetail?.runtimeSettings?.["limits"], legacyLimits = legacyDetail?.runtimeSettings?.["limits"];
    if (typeof modernLimits === "object" && modernLimits !== null && !Array.isArray(modernLimits) && typeof legacyLimits === "object" && legacyLimits !== null && !Array.isArray(legacyLimits)) {
      mergedRuntime["limits"] = { ...modernLimits, ...legacyLimits };
    }
    const detail: WorkerVersionDetail = {
      ...(modernDetail ?? legacyDetail!),
      ...legacyDetail,
      id: normalizedId,
      compatibilityFlags: [...(legacyDetail?.compatibilityFlags ?? modernDetail?.compatibilityFlags ?? [])],
      bindings: legacyDetail && legacyDetail.bindings.length > 0 ? legacyDetail.bindings : (modernDetail?.bindings ?? []),
      ...(Object.keys(mergedRuntime).length > 0 ? { runtimeSettings: mergedRuntime } : {}),
    };
    const workerRef = bound.workerId ?? bound.scriptName;
    const requiredSubresources: string[] = [
      ...(legacyResult.found ? [workerLegacyVersionSubresourceId(bound.accountId, workerRef, normalizedId, true)] : []),
      ...(modernResult.found ? [workerVersionSubresourceId(bound.accountId, workerRef, normalizedId)] : []),
    ];
    await this.#authorizeRead(
      `Inspect version ${normalizedId.slice(0, 8)} of Worker "${bound.scriptName}"`,
      `Read version metadata, runtime config, and ${detail.bindings.length} binding summary(ies) for Worker "${bound.scriptName}"`,
      requiredSubresources,
    );
    return detail;
  }

  async listDeployments(input?: ListWorkerDeploymentsInput): Promise<WorkerDeploymentSummary[]> {
    const bound = requireBoundHost(this.#host);
    const page = validateBoundedInt(input?.page, 1, 1, MAX_LIST_DEPLOYMENTS_PAGE, "Deployments page");
    const perPage = validateBoundedInt(input?.perPage, DEFAULT_LIST_DEPLOYMENTS_PER_PAGE, 1, MAX_LIST_DEPLOYMENTS_PER_PAGE, "Deployments perPage");
    const since = validateOptionalTimestamp(input?.since, "Deployments since"), until = validateOptionalTimestamp(input?.until, "Deployments until");
    if (since && until && Date.parse(since) > Date.parse(until)) throw new Error("Deployments since must not be later than until.");
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const { value: legacy } = await readLegacyBoundToPinnedWorker(bound, () =>
      orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments", { query: { page, per_page: perPage, ...(since ? { since } : {}), ...(until ? { until } : {}) } })),
    );
    const rawList = (legacy?.result?.deployments ?? []) as WorkersDeployment[];
    const deployments: WorkerDeploymentSummary[] = rawList.map((d) => ({
      id: d.id,
      ...(d.created_on ? { createdOn: d.created_on } : {}),
      ...(d.source ? { source: d.source } : {}),
      ...(d.author_email ? { authorEmail: d.author_email } : {}),
      ...(d.annotations?.["workers/message"] ? { message: d.annotations["workers/message"] } : {}),
      versions: (d.versions ?? []).map((v) => ({ versionId: v.version_id, percentage: v.percentage })),
    }));
    await this.#authorizeRead(
      `List deployments for Worker "${bound.scriptName}"`,
      `Listed ${deployments.length} deployment(s) for Worker "${bound.scriptName}" (page=${page}, perPage=${perPage})`,
      [this.#boundSubresourceId(bound)],
    );
    return deployments;
  }

  async uploadVersion(input: UploadWorkerVersionInput): Promise<UploadWorkerVersionResult> {
    this.#assertNoPendingMutation("uploadVersion");
    const isPending = !this.#host.accountId;
    const grant = isPending ? { authority: await this.#host.getAuthority(), token: undefined } : await this.#acquireScopedGrant("edit", "uploadVersion"), tok = grant.token;
    const validated = validateUploadVersionInput(input, this.#host.scriptName), removeBindingNames = new Set(validated.removeBindings ?? []), hasRemoveBindings = removeBindingNames.size > 0, touchesLiveBindings = !validated.keepBindings || hasRemoveBindings || (validated.bindings?.length ?? 0) > 0;
    let sourceAuthorized = false;
    const authorizeSource = async (subs: readonly string[] | undefined): Promise<void> => { if (isPending || sourceAuthorized || !subs?.length) return; const bound = requireBoundHost(this.#host); await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" configuration before upload`, `Read live Worker state disclosed by staging upload for Worker "${bound.scriptName}"`, subs); sourceAuthorized = true; };
    const guardSource = async <T>(subs: readonly string[] | undefined, fn: () => T): Promise<T> => { try { return fn(); } catch (err) { await authorizeSource(subs); throw err; } };
    const { baseline: rawBaseline, liveSubdomain, liveSettingsRaw, modernVersionRaw, legacyVersionRaw, liveSecretNames, displacedRollbackVersion, displacedRetentionVersion, settingsMatchesLatest, sourceSubresources } = isPending
      ? { baseline: { latestVersionId: null, latestVersionStatus: "empty" as const } satisfies WorkerLiveBaseline, liveSubdomain: { enabled: null, previewsEnabled: null, previewsEnabledIndeterminate: true as const }, liveSettingsRaw: null as Record<string, unknown> | null, modernVersionRaw: null as Record<string, unknown> | null, legacyVersionRaw: null as Record<string, unknown> | null, liveSecretNames: [] as readonly string[] | null, displacedRollbackVersion: undefined as string | undefined, displacedRetentionVersion: undefined as string | undefined, settingsMatchesLatest: false, sourceSubresources: undefined as readonly string[] | undefined }
      : await (async () => {
          const bound = requireBoundHost(this.#host);
          const [beforeLatestState, sub] = await Promise.all([fetchLatestWorkerVersionState(bound, tok), fetchWorkerSubdomainSnapshot(bound, tok)]);
          if (beforeLatestState.status === "unknown") throw new Error(`Worker "${bound.scriptName}" latest version could not be verified. Confirm the Worker's current version state and retry uploadVersion.`);
          let settingsRaw: Record<string, unknown> | null = null, modernVerRaw: Record<string, unknown> | null = null, legacyVerRaw: Record<string, unknown> | null = null, liveSecretNames: readonly string[] | null = null, displacedRollbackVersion: string | undefined, displacedRetentionVersion: string | undefined, readModernVersion = false, settingsMatchesLatest = false;
          if (beforeLatestState.status === "version") {
            const [settingsRead, modernVer, legacyVer, windowImpact, secretNames] = await Promise.all([fetchLiveWorkerSettings(bound, tok), fetchModernWorkerVersion(bound, beforeLatestState.versionId, tok), fetchLegacyWorkerVersion(bound, beforeLatestState.versionId, tok), fetchUploadVersionWindowImpact(bound, tok), touchesLiveBindings ? fetchLiveWorkerSecretNames(bound, tok) : Promise.resolve(null)]);
            settingsRaw = settingsRead.value as Record<string, unknown> | null;
            modernVerRaw = modernVer; legacyVerRaw = legacyVer; liveSecretNames = secretNames; displacedRollbackVersion = windowImpact.displacedRollbackVersion; displacedRetentionVersion = windowImpact.displacedRetentionVersion; readModernVersion = modernVer !== null;
          }
          const afterLatestState = await fetchLatestWorkerVersionState(bound, tok);
          if (afterLatestState.status !== beforeLatestState.status || (beforeLatestState.status === "version" && afterLatestState.status === "version" && afterLatestState.versionId !== beforeLatestState.versionId)) throw new Error(`Worker "${bound.scriptName}" latest version changed while staging uploadVersion. Retry uploadVersion against the current Worker state.`);
          const workerRef = bound.workerId ?? bound.scriptName;
          const sourceSubresources = [this.#boundSubresourceId(bound), ...(bound.workerId && (readModernVersion || beforeLatestState.status === "empty" || (beforeLatestState.status === "version" && (beforeLatestState.proof !== "legacy" || (afterLatestState.status === "version" && afterLatestState.proof !== "legacy")))) ? [beforeLatestState.status === "version" ? workerVersionSubresourceId(bound.accountId, bound.workerId, beforeLatestState.versionId) : workerVersionsSubresourceId(bound.accountId, bound.workerId)] : []), ...(legacyVerRaw && beforeLatestState.status === "version" ? [workerLegacyVersionSubresourceId(bound.accountId, workerRef, beforeLatestState.versionId, true)] : [])];
          const latestId = beforeLatestState.status === "version" ? beforeLatestState.versionId : null, probeMerge = latestId && modernVerRaw !== null && settingsRaw !== null ? await guardSource(sourceSubresources, () => mergeLiveRuntimeSource(settingsRaw, modernVerRaw, { legacyVersionRaw: legacyVerRaw })) : null, hasSettingsGap = Boolean(latestId && settingsRaw !== null && (modernVerRaw === null || (probeMerge && (probeMerge.unreconciledKeys.length > 0 || probeMerge.exportsConflict))));
          const activeDeps = latestId && (hasMigrationSpec(settingsRaw) || hasMigrationSpec(modernVerRaw) || hasSettingsGap) ? await fetchLiveDeployments(bound, tok) : null;
          if (hasMigrationSpec(settingsRaw) || hasMigrationSpec(modernVerRaw)) {
            const activeIds = activeDeps?.[0]?.versions?.map((v) => normalizeUsableVersionId(v.version_id)).filter((id): id is string => id !== undefined) ?? [];
            if (!latestId || !activeIds.includes(latestId)) { await authorizeSource(sourceSubresources); throw new Error(`Cannot safely upload a Worker version for "${bound.scriptName}" because the baseline carries pending Durable Object migrations that cannot be carried forward. Deploy or resolve the pending migration before uploading.`); }
          }
          if (hasSettingsGap && activeDeps?.[0]?.id?.trim() && activeDeps[0].versions?.length === 1 && activeDeps[0].versions[0]?.percentage === 100 && normalizeUsableVersionId(activeDeps[0].versions[0]?.version_id) === latestId) {
            const s2Val = (await fetchLiveWorkerSettings(bound, tok)).value as Record<string, unknown> | null, d2 = await fetchLiveDeployments(bound, tok);
            if (d2?.[0]?.id?.trim() === activeDeps[0].id.trim() && s2Val !== null) { settingsRaw = s2Val; settingsMatchesLatest = true; }
          }
          return { baseline: { latestVersionId: latestId, latestVersionStatus: beforeLatestState.status, subdomainEnabled: sub.enabled, previewsEnabled: resolveEffectivePreviewsEnabled(sub) } satisfies WorkerLiveBaseline, liveSubdomain: sub, liveSettingsRaw: settingsRaw, modernVersionRaw: modernVerRaw, legacyVersionRaw: legacyVerRaw, liveSecretNames, displacedRollbackVersion, displacedRetentionVersion, settingsMatchesLatest, sourceSubresources };
        })();

    const failLive = async (msg: string): Promise<never> => { await authorizeSource(sourceSubresources); throw new Error(msg); };
    const isZeroVersion = rawBaseline.latestVersionStatus === "empty";
    if (isZeroVersion && validated.alias !== undefined) await failLive(`uploadVersion cannot set "alias" on the first upload for Worker "${this.#host.scriptName}" because Cloudflare's modern versions API does not support workers/alias annotations.`);
    const liveSettingsBindingsList = extractVerifiedBindings(liveSettingsRaw);
    const versionBindingsRaw = selectVersionBindingsRaw(modernVersionRaw, legacyVersionRaw, rawBaseline.latestVersionId), versionBindingsList = extractVerifiedBindings(versionBindingsRaw);
    const rawSettingsBindings = Array.isArray(liveSettingsRaw?.["bindings"]) ? (liveSettingsRaw["bindings"] as Array<{ type?: unknown }>) : [];
    const rawVersionBindings = Array.isArray(versionBindingsRaw?.["bindings"]) ? (versionBindingsRaw["bindings"] as Array<{ type?: unknown }>) : [];
    const mergedLiveBindings = new Map<string, { readonly name: string; readonly type: string }>();
    for (const b of [...(liveSettingsBindingsList ?? []), ...(versionBindingsList ?? [])]) mergedLiveBindings.set(b.name, b);
    const liveBindingsList = Array.from(mergedLiveBindings.values());
    const verifiedBindingsList = this.#host.workerId ? versionBindingsList : liveSettingsBindingsList;
    const liveBindingsKnown = isZeroVersion || verifiedBindingsList !== null;
    const hasLiveBindings = !isZeroVersion && (liveBindingsList.length > 0 || rawSettingsBindings.length > 0 || rawVersionBindings.length > 0);
    const hasAssetsInSettings = liveSettingsRaw?.["assets"] !== null && liveSettingsRaw?.["assets"] !== undefined || rawSettingsBindings.some((b) => b?.type === "assets");
    const hasAssetsInVersion = (modernVersionRaw?.["assets"] !== null && modernVersionRaw?.["assets"] !== undefined) || rawVersionBindings.some((b) => b?.type === "assets");
    const hasLiveAssets = hasAssetsInSettings || hasAssetsInVersion;
    const liveAssetsKnown = isZeroVersion || hasLiveAssets || await confirmsNoAssets(requireBoundHost(this.#host), rawBaseline.latestVersionId, async () => (await fetchLiveDeployments(requireBoundHost(this.#host), tok))?.[0], tok).catch(() => false);
    if (hasRemoveBindings && isZeroVersion) await failLive(`Cannot remove bindings (${validated.removeBindings!.join(", ")}) on the first upload for Worker "${this.#host.scriptName}" because it has no existing bindings.`);
    const knownLiveSecretList = collectLiveSecretNames(liveSecretNames, liveSettingsRaw, versionBindingsRaw), knownLiveSecretNames = new Set<string>(knownLiveSecretList ?? []), liveSecretsKnown = isZeroVersion || knownLiveSecretList !== null;
    if (!isZeroVersion && validated.keepBindings && (!liveBindingsKnown || (hasRemoveBindings && !liveSecretsKnown)))
      await failLive(`Cannot safely upload a Worker version for "${this.#host.scriptName}" with ${hasRemoveBindings ? "removeBindings" : "keepBindings enabled"} because the Worker version's binding inventory could not be verified.`);
    if (hasRemoveBindings) {
      const liveBindingNameSet = new Set<string>((verifiedBindingsList ?? []).map((b) => b.name));
      for (const name of removeBindingNames) if (!liveBindingNameSet.has(name)) await failLive(`Cannot remove binding "${name}" from Worker "${this.#host.scriptName}" because it does not exist on the current version.`);
    }
    const willSendKeepAssets = !isZeroVersion && (hasLiveAssets || !liveAssetsKnown), hasConfirmedInheritableAssets = !isZeroVersion && (hasAssetsInVersion || ((settingsMatchesLatest || !this.#host.workerId) && hasAssetsInSettings));
    if ((validated.bindings?.some((b) => b.type === "assets") ?? false) && !hasConfirmedInheritableAssets)
      await failLive(`Cannot attach an "assets" binding to Worker "${this.#host.scriptName}" because it has no static asset bundle to inherit. uploadVersion can only bind inherited static assets.`);
    const replacesLiveSecret = !isZeroVersion && ((!validated.keepBindings && (knownLiveSecretNames.size > 0 || !liveSecretsKnown)) || ((validated.bindings?.length ?? 0) > 0 && (!liveSecretsKnown || validated.bindings!.some((b) => knownLiveSecretNames.has(b.name)))) || (hasRemoveBindings && (!liveSecretsKnown || validated.removeBindings!.some((n) => knownLiveSecretNames.has(n)))));
    const requiresAdminScope = replacesLiveSecret;
    if (requiresAdminScope) { try { await this.#acquireScopedGrant("admin", "uploading a Worker version that replaces or clears secrets", grant.authority); } catch (err) { await authorizeSource(sourceSubresources); throw err; } }
    const baseline: WorkerLiveBaseline = { ...rawBaseline, ...(!isZeroVersion && touchesLiveBindings && liveSecretsKnown ? { secretNames: knownLiveSecretList ?? [] } : {}) };
    const declaredBindingNames = new Set((validated.bindings ?? []).map((b) => b.name));
    const removedInheritedBindingCount = !validated.keepBindings ? liveBindingsList.filter((b) => b.name && !declaredBindingNames.has(b.name)).length : removeBindingNames.size;
    const { liveRuntimeSource, unreconciledRuntimeKeys, carriedContainers, carriedExports, outgoingSettings, runtimeChangedKeys, clearedRuntimeKeys, unmodeledDroppedKeys } = await guardSource(sourceSubresources, () => { const { merged: liveRuntimeSource, unreconciledKeys: unreconciledRuntimeKeys } = mergeLiveRuntimeSource(liveSettingsRaw, modernVersionRaw, { settingsMatchesLatest, legacyVersionRaw }); return { liveRuntimeSource, unreconciledRuntimeKeys, carriedContainers: extractLiveContainers(liveRuntimeSource), carriedExports: extractLiveWorkerExports(liveRuntimeSource), ...projectUploadRuntimeSettings(liveRuntimeSource, validated, { source: modernVersionRaw !== null ? "modern" : "legacy" }) }; });
    if (!isZeroVersion && modernVersionRaw === null && (liveRuntimeSource === null || liveRuntimeSource["exports"] === undefined || liveRuntimeSource["exports"] === null)) await failLive(`Cannot safely upload a Worker version for "${this.#host.scriptName}" because live per-entrypoint exports cannot be verified without the modern Worker version.`);
    if (!isZeroVersion && modernVersionRaw === null && !settingsMatchesLatest) await failLive(`Cannot safely upload a Worker version for "${this.#host.scriptName}" because the modern Worker version is unavailable and /settings could not be verified against the latest version. Deploy the latest version or retry once the version metadata is available.`);
    if (!isZeroVersion && validated.compatibilityDate === undefined && !(typeof outgoingSettings["compatibility_date"] === "string" && outgoingSettings["compatibility_date"].trim().length > 0))
      await failLive(`Cannot safely upload a Worker version for "${this.#host.scriptName}" because the latest version's compatibility_date could not be verified. Pass compatibilityDate explicitly and retry uploadVersion.`);
    const missingUnreconciled = unreconciledRuntimeKeys.filter((k) => { const dot = k.indexOf("."), p = dot >= 0 ? k.slice(0, dot) : k, sub = dot >= 0 ? k.slice(dot + 1) : null, pv = validated.settings && Object.hasOwn(validated.settings, p) ? validated.settings[p] : undefined; return !(k === "compatibility_date" ? validated.compatibilityDate !== undefined : k === "usage_model" ? validated.usageModel !== undefined : sub !== null ? pv === null || (typeof pv === "object" && pv !== null && !Array.isArray(pv) && Object.hasOwn(pv, sub)) : validated.settings !== undefined && Object.hasOwn(validated.settings, p)); });
    if (!isZeroVersion && missingUnreconciled.length > 0) await failLive(`Cannot safely upload a Worker version for "${this.#host.scriptName}" because the latest version's runtime settings (${missingUnreconciled.join(", ")}) could not be verified against /settings.${missingUnreconciled.includes("exports") ? " Deploy or reconcile the latest version before retrying uploadVersion." : " Pass explicit overrides and retry uploadVersion."}`);
    const injectedDefaultCompatDate = isZeroVersion && validated.compatibilityDate === undefined && outgoingSettings["compatibility_date"] === undefined;
    const effectiveCompatibilityDate = injectedDefaultCompatDate ? DEFAULT_WORKER_COMPATIBILITY_DATE : validated.compatibilityDate;
    const effectiveOutgoingSettings: Record<string, WorkerJsonValue> = injectedDefaultCompatDate ? { ...outgoingSettings, compatibility_date: DEFAULT_WORKER_COMPATIBILITY_DATE } : outgoingSettings;
    const normalizedCompatFlags = validated.compatibilityFlags !== undefined && Array.isArray(effectiveOutgoingSettings["compatibility_flags"]) ? (effectiveOutgoingSettings["compatibility_flags"] as readonly string[]) : validated.compatibilityFlags;
    const effectiveRuntimeChangedKeys = injectedDefaultCompatDate && !runtimeChangedKeys.includes("compatibility_date") ? [...runtimeChangedKeys, "compatibility_date"] : runtimeChangedKeys;
    const effectivePreviews = resolveEffectivePreviewsEnabled(liveSubdomain);
    const evalOp = isZeroVersion ? CREATE_WORKER_VERSION_OPERATION : UPLOAD_VERSION_OPERATION;
    const evalPayload: Record<string, unknown> = {
      ...(isZeroVersion ? { isZeroVersion: true } : {}), ...(displacedRollbackVersion !== "unknown" ? { displacesDeployableVersion: displacedRollbackVersion !== undefined } : {}), ...(displacedRetentionVersion !== "unknown" ? { displacesRetentionVersion: displacedRetentionVersion !== undefined } : {}),
      keep_bindings: validated.keepBindings,
      ...(validated.keepBindings && !isZeroVersion ? { bindings_inherit: "strict" } : {}),
      ...(willSendKeepAssets ? { keep_assets: true } : {}),
      liveBindingsKnown, hasLiveBindings, liveAssetsKnown, hasLiveAssets, liveRuntimeKnown: (isZeroVersion || modernVersionRaw !== null) && unreconciledRuntimeKeys.length === 0,
      runtimeChangedKeys: effectiveRuntimeChangedKeys, runtimeClearedKeys: clearedRuntimeKeys, effectiveRuntimeSettings: effectiveOutgoingSettings, removedInheritedBindingCount,
      replacesLiveSecret, modules: validated.modules.map((m) => ({ name: m.filename, contentType: m.contentType })),
      previewsEnabledKnown: effectivePreviews !== null, previewsEnabled: effectivePreviews === true,
      ...(validated.alias !== undefined ? { alias: validated.alias } : {}),
      ...(validated.bindings !== undefined ? { bindings: validated.bindings } : {}),
      ...(effectiveCompatibilityDate !== undefined ? { compatibilityDate: effectiveCompatibilityDate } : {}),
      ...(normalizedCompatFlags !== undefined ? { compatibilityFlags: normalizedCompatFlags } : {}),
      ...(validated.usageModel !== undefined ? { usageModel: validated.usageModel } : {}),
      ...(validated.settings !== undefined ? { settings: validated.settings } : {}),
      ...(unmodeledDroppedKeys.length > 0 ? { unmodeledDroppedKeys } : {}),
    };
    const evalResult = cfPolicyResolver.evaluateCompiledOperationPolicy(evalOp, evalPayload);
    let inheritedBindings: ReadonlyArray<{ readonly name: string; readonly type: string }> | undefined;
    if (validated.keepBindings) {
      if (hasRemoveBindings) {
        const kept = (verifiedBindingsList ?? []).filter((b) => !removeBindingNames.has(b.name) && !declaredBindingNames.has(b.name)).map((b) => ({ name: b.name, type: b.type }));
        if (kept.length > 0) inheritedBindings = kept;
      } else if ((verifiedBindingsList?.length ?? 0) > 0) inheritedBindings = verifiedBindingsList!.map((b) => ({ name: b.name, type: b.type }));
    }
    const uploadMetadataFields = {
      mainModule: validated.mainModule,
      ...(validated.message !== undefined ? { message: validated.message } : {}),
      ...(validated.tag !== undefined ? { tag: validated.tag } : {}),
      ...(validated.alias !== undefined ? { alias: validated.alias } : {}),
      ...(validated.bindings !== undefined ? { bindings: validated.bindings } : {}),
      keepBindings: validated.keepBindings, ...(validated.removeBindings ? { removeBindings: validated.removeBindings } : {}), ...(inheritedBindings ? { inheritedBindings } : {}),
      ...(carriedContainers ? { carriedContainers } : {}), ...(carriedExports ? { carriedExports } : {}), ...(willSendKeepAssets ? { keepAssets: true } : {}),
      ...(effectiveCompatibilityDate !== undefined ? { compatibilityDate: effectiveCompatibilityDate } : {}),
      ...(normalizedCompatFlags !== undefined ? { compatibilityFlags: normalizedCompatFlags } : {}),
      ...(validated.usageModel !== undefined ? { usageModel: validated.usageModel } : {}),
      ...(validated.settings !== undefined ? { settings: validated.settings } : {}), outgoingSettings: effectiveOutgoingSettings,
    };
    await guardSource(sourceSubresources, () => assertWorkerUploadPayloadSize(buildWorkerUploadMetadata(uploadMetadataFields), validated.totalBytes));
    if (!isPending) {
      const bound = requireBoundHost(this.#host), cardSubs = new Set<string>();
      if (!sourceAuthorized) for (const sub of sourceSubresources ?? []) cardSubs.add(sub);
      for (const displaced of [displacedRollbackVersion, displacedRetentionVersion]) if (displaced) { cardSubs.add(this.#boundSubresourceId(bound)); if (displaced === "unknown") { if (bound.workerId) cardSubs.add(workerVersionsSubresourceId(bound.accountId, bound.workerId)); } else cardSubs.add(workerLegacyVersionSubresourceId(bound.accountId, bound.workerId ?? bound.scriptName, displaced, true)); }
      if (cardSubs.size > 0) await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" configuration before upload`, `Read live Worker state disclosed by staging upload for Worker "${bound.scriptName}"`, Array.from(cardSubs));
    }
    this.#pruneOrphanedUploadFiles();
    const provisionalVersionId = this.#host.versionIds ? allocateProvisionalVersionId(this.#host.versionIds) : undefined;
    if (!provisionalVersionId) throw new Error(`Worker "${this.#host.scriptName}" host is missing provisional version ID allocator.`);
    const storedModules: StoredWorkerModule[] = [], captured: ActionFileReference[] = [];
    try {
      for (const mod of validated.modules) {
        const file = await this.#host.files.capture(mod.bytes);
        captured.push(file);
        storedModules.push({ filename: mod.filename, contentType: mod.contentType, file, ...(mod.preview !== undefined ? { preview: mod.preview } : {}) });
      }
      const payload: NormalizedUploadVersionPayload = {
        ...uploadMetadataFields, modules: storedModules, totalBytes: validated.totalBytes,
        ...(unmodeledDroppedKeys.length > 0 ? { unmodeledDroppedKeys } : {}),
        ...(isZeroVersion ? { isZeroVersion: true } : {}), provisionalVersionId, ...(displacedRollbackVersion ? { displacedRollbackVersion } : {}), ...(displacedRetentionVersion ? { displacedRetentionVersion } : {}),
        ...(requiresAdminScope ? { requiresAdminScope: true } : {}), autoApproved: evalResult.autoApprovable, baseline, ...(sourceSubresources?.length ? { sourceSubresources } : {}),
      };
      const isCreateTag = evalResult.actionKind?.tag === CREATE_WORKER_VERSION_CONFIG_POLICY.kind.tag, actionKind = evalResult.delivery === "await-decision" ? (isCreateTag ? "createVersionAwaitDecision" : "uploadVersionAwaitDecision") : isCreateTag ? "createVersionConfig" : !evalResult.autoApprovable ? "uploadVersionConfig" : "uploadVersion";
      await this.#submit(actionKind, payload, grant.authority, "uploadVersion");
    } catch (err) {
      runBestEffortCleanup("worker_script.submit_error_cleanup_failed", "rollback_upload_files", () => {
        const referenced = new Set(this.#listReferencedJournalEntries().flatMap((entry) => fileHandlesForAction(entry.action).map((f) => f.handle)));
        for (const file of captured) if (!referenced.has(file.handle)) this.#host.files.delete(file);
      });
      throw err;
    }
    return { scriptName: this.#host.scriptName, versionId: provisionalVersionId };
  }

  async setSubdomain(input: SetWorkerSubdomainInput): Promise<SetWorkerSubdomainResult> {
    const bound = requireBoundHost(this.#host);
    this.#assertNoPendingMutation("setSubdomain");
    const grant = await this.#acquireScopedGrant("edit", "setSubdomain");
    const normalized = normalizeSetSubdomainInput(input, bound.scriptName);
    const [sub, liveBaseline] = await Promise.all([fetchWorkerSubdomainSnapshot(bound, grant.token), captureLiveBaseline(bound, { includeLatestVersion: true, includeActiveDeployment: normalized.enabled }, grant.token)]);
    const livePreviews = resolveEffectivePreviewsEnabled(sub);
    await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" workers.dev subdomain before update`, `Read workers.dev subdomain status (enabled=${String(sub.enabled)}, previewsEnabled=${String(livePreviews)}) for Worker "${bound.scriptName}".`, [this.#boundSubresourceId(bound)]);
    if (liveBaseline.latestVersionStatus === "unknown") throw new Error(`Worker "${bound.scriptName}" latest version could not be verified. Confirm the Worker's current version state and retry setSubdomain.`);
    if (normalized.enabled && liveBaseline.activeDeploymentStatus === "unknown") throw new Error(`Worker "${bound.scriptName}" active deployment could not be verified. Confirm the Worker's current deployment state and retry setSubdomain.`);
    if (liveBaseline.latestVersionStatus === "empty" && sub.legacyRouteMissing) throw new Error(`Worker "${bound.scriptName}" has no uploaded script version yet. Upload at least one version before configuring workers.dev subdomain routing.`);
    if (sub.enabledIndeterminate || sub.enabled === null || sub.previewsEnabledIndeterminate || livePreviews === null) throw new Error(`Worker "${bound.scriptName}" workers.dev subdomain state could not be verified. Confirm the Worker's current subdomain routing state and retry setSubdomain.`);
    const effectivePreviews = normalized.previewsEnabled ?? livePreviews;
    assertWorkersDevEligibleScriptName(bound.scriptName, { enabled: normalized.enabled, previewsEnabled: effectivePreviews });
    const baseline: WorkerLiveBaseline = { ...liveBaseline, subdomainEnabled: sub.enabled, previewsEnabled: livePreviews };
    await this.#submit("setSubdomain", { ...normalized, effectivePreviewsEnabled: effectivePreviews, baseline }, grant.authority, "setSubdomain");
    return { scriptName: bound.scriptName, status: "submitted", enabled: normalized.enabled, previewsEnabled: effectivePreviews, ...(sub.url ? { url: sub.url } : {}), ...(sub.previewUrlSuffix ? { previewUrlSuffix: sub.previewUrlSuffix } : {}) };
  }

  async #authorizePreflight(bound: BoundWorkerActionHost, verb: string, opts?: { readonly modernList?: boolean; readonly modernVerIds?: readonly string[] }): Promise<void> { await this.#authorizeRead(`Inspect Worker "${bound.scriptName}" state before ${verb}`, `Read live Worker state before staging ${verb} for Worker "${bound.scriptName}".`, [this.#boundSubresourceId(bound), ...(opts?.modernList && bound.workerId ? [workerVersionsSubresourceId(bound.accountId, bound.workerId)] : []), ...(bound.workerId && opts?.modernVerIds?.length ? opts.modernVerIds.map((id) => workerVersionSubresourceId(bound.accountId, bound.workerId!, id)) : [])]); }
  async #guardMigrations(bound: BoundWorkerActionHost, targets: ReadonlyArray<{ readonly callerId: string; readonly internalId: string }>, action: "deployVersion" | "rollbackDeployment", verb: string, opts: { readonly token: Parameters<typeof fetchDeployableLiveVersions>[1]; readonly activeDepId?: string | null; readonly modernList?: boolean }): Promise<void> {
    const modernVerIds = new Set<string>(); try { await assertNoTargetVersionMigrations(bound, targets, action, { tokenOverride: opts.token, expectedActiveDeploymentId: opts.activeDepId, onReadModern: (id) => { modernVerIds.add(id); } }); } catch (err) { await this.#authorizePreflight(bound, verb, { modernList: opts.modernList, modernVerIds: [...modernVerIds] }); throw err; }
    await this.#authorizePreflight(bound, verb, { modernList: opts.modernList, modernVerIds: [...modernVerIds] });
  }
  async deployVersion(input: DeployWorkerVersionInput): Promise<WorkerDeploymentResult> {
    const bound = requireBoundHost(this.#host), grant = await this.#acquireScopedGrant("edit", "deployVersion");
    const normalized = normalizeDeployVersionInput(input, { allowProvisional: true }), pendingUpload = this.#findPendingUploadAction(), pendingUploadId = pendingUpload?.provisionalVersionId;
    const chainedProvIds = pendingUploadId ? normalized.versions.filter((s) => s.versionId === pendingUploadId).map((s) => s.versionId) : [];
    this.#assertNoPendingMutation("deployVersion", chainedProvIds);
    const callerSplits: Array<{ versionId: string; percentage: number }> = [], seenInternal = new Set<string>(), targetInternals: Array<{ callerId: string; internalId: string }> = [];
    let hasUnresolvedPendingUpload = false;
    for (const split of normalized.versions) {
      const callerId = split.versionId; let internalId = callerId;
      if (isProvisionalVersionId(callerId)) {
        const alreadyBound = this.#host.versionIds?.resolve(callerId), isResolved = Boolean(alreadyBound && !isProvisionalVersionId(alreadyBound));
        if (isResolved) internalId = alreadyBound!;
        if (pendingUploadId && callerId === pendingUploadId) { if (!isResolved) hasUnresolvedPendingUpload = true; }
        else if (!isResolved) throw new Error(`Pending Worker version "${callerId}" is not an active upload or a known uploaded version for Worker "${bound.scriptName}".`);
      }
      if (seenInternal.has(internalId)) throw new Error(`Duplicate version ID "${callerId}" in deployment split.`);
      seenInternal.add(internalId); callerSplits.push({ versionId: callerId, percentage: split.percentage }); targetInternals.push({ callerId, internalId });
    }
    const [deployableVersions, baseline] = await Promise.all([fetchDeployableLiveVersions(bound, grant.token), captureLiveBaseline(bound, { includeActiveDeployment: true }, grant.token)]);
    if (baseline.activeDeploymentStatus === "unknown") { await this.#authorizePreflight(bound, "deploy"); throw new Error(`Worker "${bound.scriptName}" active deployment could not be verified. Confirm the Worker's current deployment state and retry deployVersion.`); }
    const resolvedPendingId = pendingUploadId && bound.versionIds?.isResolved(pendingUploadId) ? normalizeUsableVersionId(bound.versionIds.resolve(pendingUploadId)) : undefined;
    const reserveUploadSlot = hasUnresolvedPendingUpload && !(resolvedPendingId && (deployableVersions ?? []).some((v) => normalizeUsableVersionId(v.id) === resolvedPendingId));
    const displaced = reserveUploadSlot ? (pendingUpload?.displacedRollbackVersion === "unknown" && deployableVersions !== null ? (await fetchUploadVersionWindowImpact(bound, grant.token)).displacedRollbackVersion : pendingUpload?.displacedRollbackVersion) : undefined;
    if (reserveUploadSlot && deployableVersions !== null && displaced === "unknown" && targetInternals.some((t) => !isProvisionalVersionId(t.internalId))) { await this.#authorizePreflight(bound, "deploy"); throw new Error(`Worker "${bound.scriptName}" rollback window could not be verified while an upload is pending; confirm version history and retry deployVersion.`); }
    const needLiveTarget = targetInternals.some((t) => !isProvisionalVersionId(t.internalId));
    const firstRolloutModern = deployableVersions === null && needLiveTarget && baseline.activeDeploymentStatus === "verified" && baseline.activeDeploymentId === null ? await fetchFirstRolloutModernVersions(bound, { baseline, tokenOverride: grant.token }) : null;
    const usedModernList = firstRolloutModern !== null;
    if (deployableVersions === null && needLiveTarget && !usedModernList) { await this.#authorizePreflight(bound, "deploy"); throw new Error(`Cloudflare Worker "${bound.scriptName}" deployable version history (deployable=true) is unavailable; cannot verify deployment eligibility.`); }
    const deployableIds = new Set(retainDeployableLiveVersions(deployableVersions ?? firstRolloutModern, reserveUploadSlot, displaced).map((v) => normalizeUsableVersionId(v.id)).filter((id): id is string => id !== undefined));
    for (const target of targetInternals) if (!isProvisionalVersionId(target.internalId) && !deployableIds.has(target.internalId)) { await this.#authorizePreflight(bound, "deploy", { modernList: usedModernList }); throw new Error(usedModernList ? `Version "${target.callerId}" was not found in the uploaded versions for Worker "${bound.scriptName}". Call listVersions() to inspect valid version UUIDs.` : `Version "${target.callerId}" is not in the deployable versions list for Worker "${bound.scriptName}". Call listVersions({ deployable: true }) to inspect valid version UUIDs.`); }
    await this.#guardMigrations(bound, targetInternals, "deployVersion", "deploy", { token: grant.token, activeDepId: baseline.activeDeploymentId, modernList: usedModernList });
    await this.#submit("deployVersion", { ...normalized, versions: callerSplits, baseline }, grant.authority, "deployVersion", chainedProvIds);
    return { scriptName: bound.scriptName, status: "submitted", versions: callerSplits.map((v) => ({ ...v })) };
  }
  async rollbackDeployment(input: RollbackWorkerInput): Promise<WorkerRollbackResult> {
    const bound = requireBoundHost(this.#host); this.#assertNoPendingMutation("rollbackDeployment"); const grant = await this.#acquireScopedGrant("edit", "rollbackDeployment");
    const normalized = normalizeRollbackDeploymentInput(input, { allowProvisional: true }), internalVersionId = this.#resolveBoundVersionId(normalized.versionId, "Rollback deployment requires a non-empty target versionId");
    const [deployableVersions, baseline] = await Promise.all([fetchDeployableLiveVersions(bound, grant.token), captureLiveBaseline(bound, { includeActiveDeployment: true }, grant.token)]);
    if (baseline.activeDeploymentStatus === "unknown") { await this.#authorizePreflight(bound, "rollback"); throw new Error(`Worker "${bound.scriptName}" active deployment could not be verified. Confirm the Worker's current deployment state and retry rollbackDeployment.`); }
    if (deployableVersions === null) { await this.#authorizePreflight(bound, "rollback"); throw new Error(`Cloudflare Worker "${bound.scriptName}" deployable version history (deployable=true) is unavailable; cannot verify rollback eligibility.`); }
    if (!new Set(deployableVersions.map((v) => normalizeUsableVersionId(v.id)).filter((id): id is string => id !== undefined)).has(internalVersionId)) { await this.#authorizePreflight(bound, "rollback"); throw new Error(`Target rollback version "${normalized.versionId}" is not in the deployable versions list for Worker "${bound.scriptName}". Call listVersions({ deployable: true }) to inspect valid version UUIDs.`); }
    await this.#guardMigrations(bound, [{ callerId: normalized.versionId, internalId: internalVersionId }], "rollbackDeployment", "rollback", { token: grant.token, activeDepId: baseline.activeDeploymentId });
    await this.#submit("rollbackDeployment", { ...normalized, baseline }, grant.authority, "rollbackDeployment");
    return { scriptName: bound.scriptName, status: "submitted", versionId: normalized.versionId };
  }

  async deleteScript(): Promise<DeleteWorkerScriptResult> {
    const bound = requireBoundHost(this.#host); this.#assertNoPendingMutation("deleteScript");
    const grant = await this.#acquireScopedGrant("admin", "deleting Worker script");
    const baseline = await captureLiveBaseline(bound, { includeLatestVersion: true, includeActiveDeployment: true, includeSubdomain: true, includeSettings: true }, grant.token);
    await this.#authorizePreflight(bound, "delete");
    if (baseline.latestVersionStatus === "unknown") throw new Error(`Worker "${bound.scriptName}" latest version could not be verified. Confirm the Worker's current version state and retry deleteScript.`);
    if (baseline.activeDeploymentStatus === "unknown") throw new Error(`Worker "${bound.scriptName}" active deployment could not be verified. Confirm the Worker's current deployment state and retry deleteScript.`);
    if (baseline.settingsStatus === "unknown") throw new Error(`Worker "${bound.scriptName}" settings could not be verified. Confirm the Worker's current settings and retry deleteScript.`);
    await this.#submit("deleteScript", { baseline }, grant.authority, "deleteScript");
    return { scriptName: bound.scriptName, status: "submitted" };
  }
  async #submitFenceAction(kind: "reconcileUnknownOutcome" | "clearUnknownOutcomeFence"): Promise<ReconcileUnknownOutcomeResult> {
    const bound = requireBoundHost(this.#host);
    this.#assertNoPendingMutation(kind);
    const localDeleteRecovery = bound.readLocalDeleteRecovery?.() ?? null;
    if (localDeleteRecovery) {
      const grant = await this.#acquireScopedGrant("admin", "reconciling unknown Worker outcome");
      await this.#submit(kind, { expectedFenceId: localDeleteRecovery.fenceId, expectedOwnerKey: localDeleteRecovery.ownerKey }, grant.authority, kind);
      return { scriptName: bound.scriptName, status: "submitted" };
    }
    await this.#authorizeRead(`Check unknown-outcome lock for Worker "${bound.scriptName}"`, `Checked unknown-outcome mutation lock status for Worker "${bound.scriptName}"`, [this.#boundSubresourceId(bound)]);
    const fence = await bound.readUnknownOutcomeFence?.();
    if (!fence) { bound.failOrphanedProvisionalDependents?.(); return { scriptName: bound.scriptName, status: "no_lock" }; }
    const grant = await this.#acquireScopedGrant(fence.requiresAdmin === true || fence.actionLabel === "deleteScript" ? "admin" : "edit", "reconciling unknown Worker outcome");
    if (kind === "reconcileUnknownOutcome" && fence.actionLabel !== "deleteScript") throw new Error(`Cloudflare Worker "${bound.scriptName}" has an unknown-outcome lock that cannot be proven automatically from live state. Verify live Cloudflare state and call clearUnknownOutcomeFence() for explicit confirmation.`);
    await this.#submit(kind, { expectedFenceId: fence.fenceId, expectedOwnerKey: fence.ownerKey }, grant.authority, kind);
    return { scriptName: bound.scriptName, status: "submitted" };
  }
  async reconcileUnknownOutcome(): Promise<ReconcileUnknownOutcomeResult> { return this.#submitFenceAction("reconcileUnknownOutcome"); }
  async clearUnknownOutcomeFence(): Promise<ReconcileUnknownOutcomeResult> { return this.#submitFenceAction("clearUnknownOutcomeFence"); }
  async reconcileStagedSubmission(): Promise<ReconcileStagedSubmissionResult> {
    const staged = this.#listReferencedJournalEntries().filter((e) => e.staged);
    if (staged.length === 0) return { scriptName: this.#host.scriptName, status: "no_staged" };
    this.#assertNoPendingMutation("reconcileStagedSubmission");
    let generation: string;
    if (this.#host.accountId) {
      const hasFence = staged.some((e) => e.action.kind === "reconcileUnknownOutcome" || e.action.kind === "clearUnknownOutcomeFence"), fence = hasFence ? await this.#host.readUnknownOutcomeFence?.() : null;
      generation = (await this.#acquireScopedGrant(stagedNeedsAdmin(staged, hasFence, this.#host.readLocalDeleteRecovery?.(), fence) ? "admin" : "edit", "reconciling staged Worker submission")).authority;
    } else generation = await this.#host.getAuthority();
    await this.#submit("reconcileStagedSubmission", { stagedActionIds: staged.map((e) => e.id), stagedActionKinds: staged.map((e) => e.action.kind) }, generation, "reconcileStagedSubmission");
    return { scriptName: this.#host.scriptName, status: "submitted" };
  }
}

/** Capability-scoped Durable Object gatekeeper for a single Cloudflare Worker script. */
@validateRpc()
export class CloudflareWorkerScriptGatekeeper extends DurableObject<Cloudflare.Env, CloudflareWorkerScriptGatekeeperProps> implements Gatekeeper<CloudflareWorkerScriptAdminSession> {
  readonly #journal: ActionJournal<WorkerTaggedAction>;
  readonly #files: ActionFileStore;
  readonly #versionIds: ProvisionalIds<string>;
  #cachedHost: WorkerActionHost | undefined;
  readonly #creationQueue = new SerialTaskQueue();
  readonly #mutationQueue = new SerialTaskQueue();
  readonly #inFlightApplyIds = new Set<number>();

  constructor(ctx: DurableObjectState, env: Cloudflare.Env) {
    super(ctx, env);
    this.#journal = new ActionJournal<WorkerTaggedAction>(ctx.storage.kv, { namespace: ACTION_JOURNAL_NAMESPACE });
    this.#files = new ActionFileStore(ctx.storage, {
      filePrefix: WORKER_FILE_PREFIX,
      allocationPrefix: WORKER_FILE_ALLOCATION_PREFIX,
      maxFileBytes: MAX_UPLOAD_TOTAL_BYTES,
      maxTotalBytes: MAX_STORED_MODULE_TOTAL_BYTES,
    });
    this.#versionIds = new ProvisionalIds<string>(ctx.storage.kv, { namespace: "worker-ver", isProvisional: isProvisionalVersionId });
  }

  #getOrCreateCreationFence = (): string => { const key = WORKER_LIFECYCLE.creation?.fenceStorageKey ?? "creationFence"; const existing = this.ctx.storage.kv.get<string>(key); if (existing) return existing; const fence = `${WORKER_LIFECYCLE.creation?.fencePrefix ?? "pending-creation:"}${generateNonce()}`; this.ctx.storage.kv.put(key, fence); return fence; };
  #getCreatedWorkerReceipt = (): CreatedWorkerReceipt | undefined => this.ctx.storage.kv.get<CreatedWorkerReceipt>(CREATED_WORKER_KEY);
  #readLocalDeleteRecovery = (): { readonly fenceId: string; readonly ownerKey: string } | null => { const raw = this.ctx.storage.kv.get<{ readonly fenceId?: unknown; readonly ownerKey?: unknown }>(LOCAL_DELETE_RECOVERY_KEY); return raw && typeof raw.fenceId === "string" && typeof raw.ownerKey === "string" ? { fenceId: raw.fenceId, ownerKey: raw.ownerKey } : null; };
  #clearLocalDeleteRecovery = (expectedFenceId?: string): void => { if (!expectedFenceId || this.#readLocalDeleteRecovery()?.fenceId === expectedFenceId) this.ctx.storage.kv.delete(LOCAL_DELETE_RECOVERY_KEY); };
  #listReferencedJournalEntries(): readonly { readonly id: number; readonly action: WorkerTaggedAction; readonly staged: boolean }[] {
    const entries: Array<{ readonly id: number; readonly action: WorkerTaggedAction; readonly staged: boolean }> = [];
    const seenIds = new Set<number>();
    for (const entry of this.#journal.listPending()) { seenIds.add(entry.id); entries.push({ id: entry.id, action: entry.action, staged: false }); }
    for (const [key] of Array.from(this.ctx.storage.kv.list<unknown>({ prefix: ACTION_JOURNAL_RECORD_PREFIX }))) {
      const suffix = key.slice(ACTION_JOURNAL_RECORD_PREFIX.length);
      if (!/^[1-9]\d*$/.test(suffix)) continue;
      const id = Number(suffix);
      if (seenIds.has(id) || this.#journal.wasApplied(id) || this.#journal.isRetained(id)) continue;
      const record = this.#journal.get(id);
      if (!record || record.state !== "staged") continue;
      seenIds.add(id); entries.push({ id, action: record.action, staged: true });
    }
    return entries.toSorted((a, b) => a.id - b.id);
  }
  #pruneOrphanedUploadFiles(createdBeforeMs?: number): void {
    const cutoffMs = createdBeforeMs ?? Date.now() - FILE_SWEEP_GRACE_MS;
    const referencedFiles = new Set<string>(this.#listReferencedJournalEntries().flatMap((entry) => fileHandlesForAction(entry.action).map((f) => f.handle)));
    this.#files.pruneUnreferenced(referencedFiles, cutoffMs);
  }
  #getHost(): WorkerActionHost {
    if (this.#cachedHost) return this.#cachedHost;
    const props = this.ctx.props;
    if (isPendingCreation(props)) {
      const scriptName = assertCreatableWorkerScriptName(props.creation.scriptName);
      const notCreated = () => { throw new Error(`Worker "${scriptName}" has not been created yet.`); };
      return (this.#cachedHost = { accountId: undefined, scriptName, workerId: undefined, files: this.#files, getToken: notCreated, getEditorToken: notCreated, getAdminToken: notCreated, getAuthority: async () => this.#getOrCreateCreationFence(), getGrantedScopes: async () => [], versionIds: this.#versionIds, reconcileStagedSubmission: (ids, f) => this.#reconcileStagedSubmission(ids, f) });
    }
    const { userObjectId, accountId, workerId, access } = props, scriptName = assertWorkerScriptName(props.scriptName);
    const allowedScopes = new Set<string>(access === "admin" ? [...WORKER_READ_SCOPES, ...WORKER_CREATION_SCOPES] : access === "edit" ? [...WORKER_READ_SCOPES, ...WORKER_SCRIPT_SCOPES] : WORKER_READ_SCOPES);
    return (this.#cachedHost = {
      accountId, scriptName, workerId, files: this.#files, versionIds: this.#versionIds, markUploadedVersion: (id) => { this.ctx.storage.kv.put(`worker-uploaded:${id.trim().toLowerCase()}`, true); }, isUploadedVersion: (id) => this.ctx.storage.kv.get<boolean>(`worker-uploaded:${id.trim().toLowerCase()}`) === true,
      getToken: (opts?: AccessTokenOptions) => resolvePlatformToken(this.ctx.exports, userObjectId, opts),
      getEditorGrant: async (opts?: AccessTokenOptions) => { if (access !== "edit" && access !== "admin") throw new ActionApplyError(`Operation on Worker "${scriptName}" requires Workers Editor permission (${WORKER_SCRIPT_SCOPES.join(", ")}). Reconnect this Worker binding with Workers Editor access.`); return resolveWorkerEditorPlatformGrant(this.ctx.exports, userObjectId, accountId, opts); },
      getAdminGrant: async (opts?: AccessTokenOptions) => { if (access !== "admin") throw new ActionApplyError(`Operation on Worker "${scriptName}" requires Workers Admin permission (${WORKER_ADMIN_SCOPE}). Reconnect this Worker binding with Workers Admin access.`); return resolveWorkerAdminPlatformGrant(this.ctx.exports, userObjectId, accountId, opts); },
      getAuthority: () => resolvePlatformAuthority(this.ctx.exports, userObjectId, accountId), resolveApprovedAuthority: (f) => { const r = this.#getCreatedWorkerReceipt(); return r && f === r.creationFence && r.userObjectId === userObjectId && r.accountId === accountId ? r.authorityId : f; },
      getGrantedScopes: async () => (await this.ctx.exports.UserAccount.get(this.ctx.exports.UserAccount.idFromString(userObjectId)).getGrantedScopes()).filter((s) => allowedScopes.has(s)),
      withExclusiveWorkerMutationLock: (fn, opts) => {
        const ownerKey = `${this.#instanceId()}:${opts?.actionId ?? "unscoped"}`;
        return withWorkerMutationLock(this.ctx.exports, accountId, workerId ?? scriptName, async (markDispatched, leaseId) => {
          let armed = false;
          const mark = opts?.actionLabel === "deleteScript" ? async (): Promise<void> => { await markDispatched(); this.ctx.storage.kv.put(LOCAL_DELETE_RECOVERY_KEY, { fenceId: leaseId, ownerKey }); armed = true; } : markDispatched;
          try { const res = await fn(mark); if (armed) this.#clearLocalDeleteRecovery(leaseId); return res; }
          catch (err) { if (armed && !(err instanceof ActionOutcomeUnknownError)) this.#clearLocalDeleteRecovery(leaseId); throw err; }
        }, { ownerKey, actionLabel: opts?.actionLabel, requireAdmin: opts?.requireAdmin });
      },
      readUnknownOutcomeFence: () => readWorkerMutationUnknownOutcome(this.ctx.exports, accountId, workerId ?? scriptName), readLocalDeleteRecovery: this.#readLocalDeleteRecovery, reconcileUnknownOutcome: (expectedFenceId, approvedFence, actionId, allowIndeterminate) => this.#reconcileUnknownOutcome(expectedFenceId, approvedFence, actionId, allowIndeterminate), reconcileStagedSubmission: (ids, f) => this.#reconcileStagedSubmission(ids, f), failOrphanedProvisionalDependents: () => this.#failOrphanedProvisionalDependents(),
    });
  }

  async describe(): Promise<ResourceDescription> {
    runBestEffortCleanup("worker_script.orphan_sweep_failed", "prune_orphans", () => { this.#pruneOrphanedUploadFiles(); });
    if (isPendingCreation(this.ctx.props)) {
      const scriptName = assertCreatableWorkerScriptName(this.ctx.props.creation.scriptName);
      return { url: `${DASHBOARD_ORIGIN}/workers-and-pages`, title: `Cloudflare Worker: ${scriptName}`, snippet: `Pending new Cloudflare Worker "${scriptName}" (created when approved)`, suggestedBindingName: "cloudflareWorker", tsType: "CloudflareWorkerScriptEditorSession" };
    }
    const host = requireBoundHost(this.#getHost()), access = this.ctx.props.access ?? "read";
    const [tsType, snippet] = access === "admin" ? ["CloudflareWorkerScriptAdminSession", `Upload versions, deploy traffic splits, inspect settings/deployments, and delete Worker "${host.scriptName}"`] : access === "edit" ? ["CloudflareWorkerScriptEditorSession", `Upload versions, deploy traffic splits, and inspect settings/deployments for Worker "${host.scriptName}"`] : ["CloudflareWorkerScriptSession", `Inspect script content, settings, versions, and deployments for Worker "${host.scriptName}" (read-only)`];
    return { url: workerScriptUrl(host.accountId, host.scriptName, access), title: `Cloudflare Worker: ${host.scriptName}`, snippet, suggestedBindingName: "cloudflareWorker", tsType };
  }
  async getTypeScriptTypes(): Promise<string> { return WORKER_SCRIPT_TYPES_CODE; }
  async getAutoApprovableActions(): Promise<ActionKind[]> {
    if (isPendingCreation(this.ctx.props)) return [];
    const host = this.#getHost();
    if (!hasWorkerEditorScopes(await host.getGrantedScopes())) return [];
    return WORKER_ACTIONS.bind(this.#journal, host).autoApprovableKinds();
  }
  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<CloudflareWorkerScriptAdminSession> {
    const host = this.#getHost();
    const workerRef = host.workerId ?? host.scriptName;
    const subId = host.accountId ? workerScriptSubresourceId(host.accountId, workerRef) : undefined;
    runBestEffortCleanup("worker_script.orphan_sweep_failed", "prune_orphans", () => { this.#pruneOrphanedUploadFiles(); });
    return new CloudflareWorkerScriptSessionImpl(host, this.#journal, approvalQueue.dup(), subId, () => this.#listReferencedJournalEntries(), () => this.#pruneOrphanedUploadFiles(), this.#mutationQueue);
  }

  async applyCreation(creator: Fetcher<GatekeeperUserVerifier>, configuration: string | null): Promise<{ class: DurableObjectClass<Gatekeeper<any>>; resourceUrl: string }> {
    if (!isPendingCreation(this.ctx.props)) throw new Error("Cloudflare Worker gatekeeper is already bound to a resource.");
    if (!configuration) throw new Error("Choose a Cloudflare account to create the Worker in.");
    const { accountId } = parseWorkerCreationConfiguration(configuration), access: WorkerScriptAccessLevel = "edit";
    const scriptName = assertCreatableWorkerScriptName(this.ctx.props.creation.scriptName), approverUserObjectId = await (creator as Fetcher<CloudflareVerifier>).getUserObjectId();
    return this.#creationQueue.run(async () => {
      const existingReceipt = this.#getCreatedWorkerReceipt();
      if (existingReceipt) {
        const verified = validateCreatedWorkerReceiptReplay(existingReceipt, approverUserObjectId, accountId, scriptName, access);
        return { class: this.ctx.exports.CloudflareWorkerScriptGatekeeper({ props: { userObjectId: verified.userObjectId, accountId: verified.accountId, scriptName: verified.scriptName, ...(verified.workerId ? { workerId: verified.workerId } : {}), access: verified.access ?? "edit" } }), resourceUrl: workerScriptUrl(verified.accountId, verified.scriptName, verified.access ?? "edit") };
      }
      const pendingDispatch = this.ctx.storage.kv.get<PendingCreationDispatch>(PENDING_CREATE_DISPATCH_KEY);
      if (pendingDispatch) throw new Error(`Creation of Cloudflare Worker "${pendingDispatch.scriptName}" in account ${pendingDispatch.accountId} previously ended with an ambiguous outcome (${pendingDispatch.errorMessage ?? "transport interrupted before reply"}) and may already exist on Cloudflare. Verify in ${DASHBOARD_ORIGIN}/${pendingDispatch.accountId}/workers-and-pages and connect the existing Worker directly, or delete it and request a new Worker.`);
      const getGrant = (opts?: AccessTokenOptions) => resolveWorkerAdminPlatformGrant(this.ctx.exports, approverUserObjectId, accountId, opts);
      const firstGrant = await getGrant();
      const authorityId = firstGrant.authority; let cachedTok: string | undefined = firstGrant.token;
      const attemptGetToken = async (opts?: AccessTokenOptions) => { if (!opts?.forceRefresh && cachedTok !== undefined) { const t = cachedTok; cachedTok = undefined; return t; } const next = await getGrant(opts); if (next.authority !== authorityId) throw new ActionApplyError(`Cloudflare connection authority changed while retrying Worker creation (expected ${authorityId}, got ${next.authority}). Re-approve Worker creation under the current Cloudflare connection.`); return next.token; };
      const creationFence = this.#getOrCreateCreationFence();
      const buildPendingIntent = (extra?: { state: "ambiguous"; errorMessage: string }): PendingCreationDispatch => ({ state: extra?.state ?? "dispatched", approverUserObjectId, accountId, scriptName, authorityId, creationFence, dispatchedAt: Date.now(), ...(extra ? { errorMessage: extra.errorMessage } : {}) });
      let created: { id?: string; name?: string } | undefined;
      try {
        const { data } = await runWith401AuthRetry(attemptGetToken, async (attemptToken) => {
          this.ctx.storage.kv.put(PENDING_CREATE_DISPATCH_KEY, buildPendingIntent());
          const client = createCloudflareClient(attemptToken, { slice: WORKER_SLICE, boundValues: { account_id: accountId, script_name: scriptName, worker_id: scriptName } }, { mode: "write" });
          return await runCloudflareMutation(() => client.post("/accounts/{account_id}/workers/workers", { path: { account_id: accountId }, body: { name: scriptName, subdomain: { enabled: false, previews_enabled: false } } }), { outcomeSpec: CREATE_WORKER_OPERATION.executionOutcome! });
        });
        created = data?.result;
      } catch (err) {
        if (err instanceof ActionOutcomeUnknownError) {
          const errorMessage = err.message;
          this.ctx.storage.kv.put(PENDING_CREATE_DISPATCH_KEY, buildPendingIntent({ state: "ambiguous", errorMessage }));
          throw new Error(`Cloudflare Worker creation for "${scriptName}" in account ${accountId} had an ambiguous outcome (${errorMessage}) and will not be automatically replayed. Verify in ${DASHBOARD_ORIGIN}/${accountId}/workers-and-pages and connect the existing Worker directly, or delete it and request a new Worker.`, { cause: err });
        }
        this.ctx.storage.kv.delete(PENDING_CREATE_DISPATCH_KEY);
        if (err instanceof ActionApplyError && err.cause instanceof CloudflareUpstreamError) {
          const status = err.cause.classification.httpStatus;
          if (status !== undefined && status === WORKER_LIFECYCLE.creation?.conflictHttpStatus) throw new Error(`A Cloudflare Worker named "${scriptName}" already exists in account ${accountId}. Connect the existing Worker instead, or request a new Worker with a different name.`, { cause: err });
          if (status !== undefined && status === WORKER_LIFECYCLE.creation?.forbiddenHttpStatus) throw new Error(`Cloudflare rejected creating Worker "${scriptName}" with HTTP 403 (${err.cause.message}). Verify Workers Admin permissions on target Cloudflare account ${accountId}.`, { cause: err });
          throw err.cause;
        }
        throw err;
      }
      const createdWorkerId = typeof created?.id === "string" && created.id.trim().length > 0 ? created.id : undefined;
      if (!createdWorkerId) {
        const errorMessage = "Cloudflare accepted Worker creation without returning an immutable Worker ID";
        this.ctx.storage.kv.put(PENDING_CREATE_DISPATCH_KEY, buildPendingIntent({ state: "ambiguous", errorMessage }));
        throw new Error(`${errorMessage} for "${scriptName}" in account ${accountId}. Verify in ${DASHBOARD_ORIGIN}/${accountId}/workers-and-pages and connect the existing Worker directly.`);
      }
      assertLifecycleTransition(WORKER_LIFECYCLE, "pending-creation", "bound");
      const receipt: CreatedWorkerReceipt = { userObjectId: approverUserObjectId, accountId, scriptName, authorityId, creationFence, workerId: createdWorkerId, access, createdAt: new Date().toISOString() };
      this.ctx.storage.kv.put(CREATED_WORKER_KEY, receipt);
      this.ctx.storage.kv.delete(PENDING_CREATE_DISPATCH_KEY);
      return { class: this.ctx.exports.CloudflareWorkerScriptGatekeeper({ props: { userObjectId: approverUserObjectId, accountId, scriptName, workerId: createdWorkerId, access } }), resourceUrl: workerScriptUrl(accountId, scriptName, access) };
    });
  }

  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}
  async removeObserver(_id: string): Promise<void> {}
  async getHistoricalSubresources(): Promise<string[]> { return []; }
  async verifyObserverAccess(observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[], subresources: string[]): Promise<{ allowedObserverIds: string[] }> {
    runBestEffortCleanup("worker_script.orphan_sweep_failed", "prune_orphans", () => { this.#pruneOrphanedUploadFiles(); });
    if (isPendingCreation(this.ctx.props)) return { allowedObserverIds: [] };
    const host = requireBoundHost(this.#getHost());
    const workerRef = host.workerId ?? host.scriptName;
    const expectedAccountId = host.accountId.toLowerCase();
    const isAllowedSubresource = (sub: string): boolean => {
      const parsed = parseCloudflareProbeTarget(sub);
      if (!parsed || parsed.kind === "account" || parsed.accountId !== expectedAccountId) return false;
      return parsed.workerId === workerRef || parsed.workerId === host.scriptName;
    };
    if (subresources.some((sub) => !isAllowedSubresource(sub))) return { allowedObserverIds: [] };
    return verifyCloudflareSubresourceAccess(observers, subresources);
  }

  async applyAction(action: number, gitCache?: RpcStub<GitCache>): Promise<void> {
    const props = this.ctx.props;
    if (isPendingCreation(props)) {
      requireBoundHost(this.#getHost());
      return;
    }
    const record = this.#journal.get(action);
    const needsAuthority = !this.#journal.wasApplied(action) && record !== undefined && record.state !== "applied" && record.state !== "failed" && !(record.state === "claimed" && !this.#inFlightApplyIds.has(action));
    let generation: string | undefined;
    if (needsAuthority) {
      let currentAuthority: string | undefined;
      try { currentAuthority = await this.#getHost().getAuthority(); }
      catch (err) {
        const latest = this.#journal.get(action);
        if (!latest || latest.state !== "applied") throw new ActionApplyError("Cloudflare access token is unavailable before applying action.", { cause: err });
      }
      if (currentAuthority !== undefined) {
        const receipt = this.#getCreatedWorkerReceipt();
        generation = resolveCreatedWorkerActionFence({
          currentAuthority,
          recordFenceGeneration: record?.fence?.generation,
          receipt,
          userObjectId: props.userObjectId,
          accountId: props.accountId,
        });
      }
    }
    this.#inFlightApplyIds.add(action);
    try {
      await WORKER_ACTIONS.bind(this.#journal, this.#getHost()).apply(action, {
        ...(gitCache ? { gitCache } : {}),
        ...(generation !== undefined ? { generation } : {}),
      });
    } finally {
      this.#inFlightApplyIds.delete(action);
      this.#cleanupAfterAction(action, record, "worker_script.post_apply_cleanup_failed", (after) => !after || after.state === "applied" || after.state === "failed");
    }
  }

  async rejectAction(action: number): Promise<void> {
    const record = this.#journal.get(action);
    try { await WORKER_ACTIONS.bind(this.#journal, this.#getHost()).reject(action); }
    finally { this.#cleanupAfterAction(action, record, "worker_script.post_reject_cleanup_failed", (remaining) => !remaining || remaining.state !== "claimed"); }
  }

  /** Verifies live Cloudflare Worker state affected by the timed-out write and clears the matching unknown-outcome fence. */
  async #reconcileUnknownOutcome(expectedFenceId: string, approvedFence: ActionFence | undefined, actionId?: number, allowIndeterminate = false): Promise<boolean> {
    if (isPendingCreation(this.ctx.props)) return false;
    const { accountId, workerId, scriptName } = this.ctx.props, workerKey = workerId ?? scriptName, rawFence = approvedFence?.generation?.trim();
    if (!rawFence) throw new ActionApplyError(`Cloudflare action is missing an approved connection authority fence.`);
    const receiptKey = actionId !== undefined ? `${this.#instanceId()}:${actionId}` : undefined;
    if (receiptKey && await reconcileWorkerMutationUnknownOutcome(this.ctx.exports, accountId, workerKey, expectedFenceId, receiptKey, true)) { this.#clearLocalDeleteRecovery(expectedFenceId); this.#failOrphanedProvisionalDependents(); return true; }
    const inspected = await inspectWorkerMutationFence(this.ctx.exports, accountId, workerKey, expectedFenceId);
    if (inspected.status === "active_lease") throw new Error(`Cloudflare Worker "${scriptName}" still has an active mutation lease for this action; wait for the in-flight mutation or its lease to expire and retry.`);
    if (inspected.status === "none" || inspected.fence.fenceId !== expectedFenceId) { this.#clearLocalDeleteRecovery(expectedFenceId); if (inspected.status === "none") this.#failOrphanedProvisionalDependents(); throw new ActionApplyError(inspected.status === "none" ? `Cloudflare Worker "${scriptName}" no longer has the expected unknown-outcome lock.` : `Cloudflare Worker "${scriptName}" has a newer unknown-outcome lock; inspect live Worker state and reconcile again.`); }
    const { fence } = inspected;
    const bound = requireBoundHost(this.#getHost()), needsAdmin = fence.requiresAdmin === true || fence.actionLabel === "deleteScript", fetchGrant = (opts?: AccessTokenOptions) => this.#verifyApplyGrant(bound, needsAdmin, approvedFence, opts);
    const fetchToken = async (opts?: AccessTokenOptions) => (await fetchGrant(opts)).token;
    if (allowIndeterminate) await runWith401AuthRetry(fetchToken, (token) => verifyWorkerAccessForFenceClear(bound, token));
    else {
      const outcome = await runWith401AuthRetry(fetchToken, (token) => verifyReconcileLiveState(bound, fence.actionLabel, token));
      if (outcome !== "proven") throw new Error(`Cloudflare Worker "${scriptName}" live state has not confirmed that the prior timed-out mutation took effect; keeping the unknown-outcome lock active. Wait and retry reconciliation, or reject this pending reconciliation card and submit clearUnknownOutcomeFence for explicit confirmation after verifying in Cloudflare.`);
    }
    await fetchGrant();
    const cleared = await reconcileWorkerMutationUnknownOutcome(this.ctx.exports, accountId, workerKey, expectedFenceId, receiptKey);
    this.#clearLocalDeleteRecovery(expectedFenceId);
    if (!cleared) throw new ActionApplyError(`Cloudflare Worker "${scriptName}" unknown-outcome lock changed before reconciliation completed; inspect live Worker state and reconcile again.`);
    this.#failOrphanedProvisionalDependents();
    return true;
  }
  #failOrphanedProvisionalDependents(): void {
    const active = this.#listReferencedJournalEntries(), activeProvides = new Set(active.flatMap((e) => (isUploadActionKind(e.action.kind) && (e.action.payload as NormalizedUploadVersionPayload).provisionalVersionId ? [(e.action.payload as NormalizedUploadVersionPayload).provisionalVersionId!] : [])));
    for (const e of active) {
      const deps = e.action.kind === "deployVersion" ? e.action.payload.versions.map((v) => v.versionId).filter(isProvisionalVersionId) : e.action.kind === "rollbackDeployment" && isProvisionalVersionId(e.action.payload.versionId) ? [e.action.payload.versionId] : [];
      const orphaned = deps.filter((id) => !this.#versionIds.isResolved(id) && !activeProvides.has(id)), rec = orphaned.length > 0 ? this.#journal.get(e.id) : undefined;
      if (rec && (rec.state === "pending" || rec.state === "staged")) this.#journal.markFailed(e.id, `This ${e.action.kind} depended on provisional upload ${orphaned.join(", ")}, whose outcome was unknown when the Worker lock was cleared. Inspect live versions with listVersions() and restage ${e.action.kind} with the verified Cloudflare version ID.`);
    }
  }
  async #verifyApplyGrant(bound: BoundWorkerActionHost, needsAdmin: boolean, approvedFence: ActionFence | undefined, opts?: AccessTokenOptions): Promise<{ readonly token: string; readonly authority: string }> {
    const rawFence = approvedFence?.generation?.trim(); if (!rawFence) throw new ActionApplyError("Cloudflare action is missing an approved connection authority fence.");
    const expectedAuthority = bound.resolveApprovedAuthority ? bound.resolveApprovedAuthority(rawFence) : rawFence, getGrant = needsAdmin ? bound.getAdminGrant : bound.getEditorGrant, grant = getGrant ? await getGrant(opts) : { token: await ((needsAdmin ? bound.getAdminToken?.(opts) : bound.getEditorToken?.(opts)) ?? bound.getToken(opts)), authority: await bound.getAuthority() };
    if (grant.authority !== expectedAuthority) throw new ActionApplyError(`Cloudflare action was approved under a different connection authority (expected ${expectedAuthority}, got ${grant.authority}). Reject it and propose it again.`); return grant;
  }
  async #reconcileStagedSubmission(stagedActionIds: readonly number[], approvedFence?: ActionFence): Promise<number> {
    const staged = stagedActionIds.flatMap((id) => { const r = this.#journal.get(id); return r && r.state === "staged" ? [r] : []; }); if (staged.length === 0) return 0;
    if (isPendingCreation(this.ctx.props)) { const rawFence = approvedFence?.generation?.trim(), expected = await this.#getHost().getAuthority(); if (!rawFence || rawFence !== expected) throw new ActionApplyError("Cloudflare action was approved under a different or missing connection authority. Reject it and propose it again."); }
    else { const bound = requireBoundHost(this.#getHost()), hasFence = staged.some((e) => e.action.kind === "reconcileUnknownOutcome" || e.action.kind === "clearUnknownOutcomeFence"), fence = hasFence ? await bound.readUnknownOutcomeFence?.() : null; await this.#verifyApplyGrant(bound, stagedNeedsAdmin(staged, hasFence, bound.readLocalDeleteRecovery?.(), fence), approvedFence); }
    let cleared = 0;
    for (const id of stagedActionIds) {
      const rec = this.#journal.get(id); if (!rec || rec.state !== "staged") continue;
      if (isUploadActionKind(rec.action.kind)) { try { releaseUploadModules(rec.action.payload as NormalizedUploadVersionPayload, this.#getHost()); } catch (err) { this.#journal.markFailed(id, "Cleared unconfirmed staged submission after explicit confirmation.", { undispatched: true }); throw err; } }
      this.#journal.markFailed(id, "Cleared unconfirmed staged submission after explicit confirmation."); cleared++;
    }
    if (cleared > 0) runBestEffortCleanup("worker_script.orphan_sweep_failed", "prune_orphans", () => { this.#pruneOrphanedUploadFiles(); }); return cleared;
  }
  #instanceId(): string { const existing = this.ctx.storage.kv.get<string>("workerInstanceId"); if (existing) return existing; const id = crypto.randomUUID(); this.ctx.storage.kv.put("workerInstanceId", id); return id; }
  #cleanupAfterAction(action: number, record: ReturnType<ActionJournal<WorkerTaggedAction>["get"]>, event: string, shouldRelease: (after: ReturnType<ActionJournal<WorkerTaggedAction>["get"]>) => boolean): void {
    let journalReadOk = false, after: ReturnType<ActionJournal<WorkerTaggedAction>["get"]>;
    runBestEffortCleanup(event, "read_journal", () => { after = this.#journal.get(action); journalReadOk = true; });
    if (journalReadOk && record && shouldRelease(after) && isUploadActionKind(record.action.kind)) runBestEffortCleanup(event, "release_upload_modules", () => { releaseUploadModules(record.action.payload as NormalizedUploadVersionPayload, this.#getHost()); });
    runBestEffortCleanup(event, "prune_orphans", () => { this.#pruneOrphanedUploadFiles(); });
  }
  async revertAction(_action: number): Promise<void> { throw new Error("Cloudflare Worker script actions cannot be automatically reverted."); }
}
