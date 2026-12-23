/**
 * Capability-scoped Durable Object gatekeeper for a single Cloudflare Worker script.
 * Read-only inspection enforcing `responseProjection`, pinned Worker identity,
 * and fail-closed observer subresource verification.
 */
import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import type { ActionKind, ApprovalQueue, Gatekeeper, GatekeeperUserVerifier, GitCache, ResourceDescription } from "@gadgets/workshop-shared/gatekeeper";
import {
  CANONICAL_VERSION_UUID_RE,
  workerContentSubresourceId,
  workerLegacyContentSubresourceId,
  workerLegacyVersionContentSubresourceId,
  workerLegacyVersionSubresourceId,
  workerScriptSubresourceId,
  workerScriptUrl,
  workerVersionSubresourceId,
} from "../resources.js";
import { MAX_VERSION_MODULES_RESPONSE_BYTES, isConfirmedNotFound, orNullOnNotFound } from "../cloudflare-client.js";
import { cfApiFetchRawBytes, parseCloudflareProbeTarget, parseVersionModulesContent, parseWorkerScriptContent } from "../platform-api.js";
import { verifyCloudflareSubresourceAccess } from "../observer-verifier.js";
import { CLOUDFLARE_ROUTING_FAILURE_CODES, CloudflareUpstreamError } from "../metadata/remediation.js";
import type { WorkersDeployment, WorkersVersion, WorkersVersionItemFull, WorkersVersionItemShort } from "../openapi/index.d.ts";
import { resolvePlatformToken } from "./shared.js";
import {
  DEFAULT_LIST_VERSIONS_PER_PAGE,
  WORKER_SLICE,
  extractLiveRuntimeSettings,
  fetchLiveWorkerSettings,
  fetchLiveWorkerVersionsPage,
  fetchWorkerSubdomainSnapshot,
  nonEmptyString,
  readLegacyBoundToPinnedWorker,
  requireBoundHost,
  resolveEffectivePreviewsEnabled,
  validateTargetVersionId,
  workerClient,
  type BoundWorkerActionHost,
  type WorkerActionHost,
} from "../worker-script-actions.js";
import type {
  CloudflareWorkerScriptSession,
  GetScriptContentInput,
  ListWorkerDeploymentsInput,
  ListWorkerVersionsInput,
  WorkerBindingSummary,
  WorkerDeploymentSummary,
  WorkerJsonValue,
  WorkerScriptContent,
  WorkerScriptSettings,
  WorkerSubdomainStatus,
  WorkerVersionDetail,
  WorkerVersionSummary,
} from "../worker-script-types.js";

import WORKER_SCRIPT_TYPES_CODE from "../worker-script-types.txt";

const DEFAULT_LIST_DEPLOYMENTS_PER_PAGE = 10;
const MAX_LIST_DEPLOYMENTS_PER_PAGE = 100;
const MAX_LIST_DEPLOYMENTS_PAGE = 1000;

function validateBoundedInt(value: number | undefined, fallback: number, min: number, max: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}.`);
  }
  return value;
}

function validateOptionalTimestamp(value: string | undefined, label: string): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0 || Number.isNaN(Date.parse(trimmed))) {
    throw new Error(`${label} must be a valid ISO-8601 timestamp.`);
  }
  return trimmed;
}

/** Constructor props for `CloudflareWorkerScriptGatekeeper`. */
export interface CloudflareWorkerScriptGatekeeperProps {
  readonly userObjectId: string;
  readonly accountId: string;
  readonly scriptName: string;
  readonly workerId?: string;
}

type PartialVersionDetail = Omit<WorkerVersionDetail, "compatibilityFlags"> & { readonly compatibilityFlags?: string[] };
type CapturedRead<T> = { readonly found: true; readonly data: T } | { readonly found: false; readonly error: unknown; readonly permissionDenied?: true };

const firstBool = (...vals: unknown[]): boolean | undefined => vals.find((v): v is boolean => typeof v === "boolean");

function normalizeUsableVersionId(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  return CANONICAL_VERSION_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : undefined;
}

function mapVersionSummary(item: WorkersVersionItemShort | WorkersVersion, fallbackId: string): WorkerVersionSummary {
  const rec = item as Record<string, unknown>;
  const meta = rec["metadata"] && typeof rec["metadata"] === "object" ? (rec["metadata"] as Record<string, unknown>) : rec;
  const ann = rec["annotations"] && typeof rec["annotations"] === "object" ? (rec["annotations"] as Record<string, unknown>) : undefined;
  const createdOn = nonEmptyString(meta["created_on"]);
  const source = nonEmptyString(meta["source"]);
  const authorEmail = nonEmptyString(meta["author_email"]);
  const message = nonEmptyString(ann?.["workers/message"]);
  const tag = nonEmptyString(ann?.["workers/tag"]);
  const alias = nonEmptyString(ann?.["workers/alias"]);
  return {
    id: normalizeUsableVersionId(item.id) ?? fallbackId,
    ...(typeof item.number === "number" ? { number: item.number } : {}),
    ...(createdOn ? { createdOn } : {}),
    ...(source ? { source } : {}),
    ...(authorEmail ? { authorEmail } : {}),
    ...(typeof meta["hasPreview"] === "boolean" ? { hasPreview: meta["hasPreview"] } : {}),
    ...(message ? { message } : {}),
    ...(tag ? { tag } : {}),
    ...(alias ? { alias } : {}),
  };
}

function extractExtraRuntimeSettings(runtime: Record<string, WorkerJsonValue>): Record<string, WorkerJsonValue> {
  const extra: Record<string, WorkerJsonValue> = {};
  for (const [k, val] of Object.entries(runtime)) {
    if (k !== "compatibility_date" && k !== "compatibility_flags" && k !== "usage_model") extra[k] = val;
  }
  return extra;
}

function assertMatchingVersionId(rawId: unknown, requestedId: string, label: string): void {
  if (rawId === undefined || rawId === null) return;
  if (typeof rawId !== "string" || rawId.trim().toLowerCase() !== requestedId) {
    throw new Error(`Cloudflare returned a mismatched ${label} for requested version "${requestedId}".`);
  }
}

function mapBindingSummaries(raw: unknown): WorkerBindingSummary[] {
  if (!Array.isArray(raw)) return [];
  const out: WorkerBindingSummary[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const b = entry as Record<string, unknown>;
    if (typeof b.name === "string" && b.name) out.push({ name: b.name, type: typeof b.type === "string" ? b.type : "unknown" });
  }
  return out;
}

function mapVersionDetail(
  base: WorkerVersionSummary,
  rawConfig: Record<string, unknown> | null,
  opts: { bindings?: unknown; compatibilityDate?: string; compatibilityFlags?: readonly string[]; usageModel?: string; etag?: string; handlers?: readonly string[] },
): PartialVersionDetail {
  const extraRuntime = extractExtraRuntimeSettings(extractLiveRuntimeSettings(rawConfig));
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

function mapLegacyVersionDetail(ver: WorkersVersionItemFull, fallbackId: string): PartialVersionDetail {
  const rt = ver.resources?.script_runtime;
  return mapVersionDetail(mapVersionSummary(ver, fallbackId), rt && typeof rt === "object" ? (rt as Record<string, unknown>) : null, {
    bindings: ver.resources?.bindings,
    compatibilityDate: rt?.compatibility_date,
    compatibilityFlags: Array.isArray(rt?.compatibility_flags) ? rt.compatibility_flags : undefined,
    usageModel: rt?.usage_model,
    etag: ver.resources?.script?.etag,
    handlers: Array.isArray(ver.resources?.script?.handlers) ? ver.resources.script.handlers : undefined,
  });
}

function mapModernVersionDetail(ver: WorkersVersion, fallbackId: string): PartialVersionDetail {
  return mapVersionDetail(mapVersionSummary(ver, fallbackId), ver as unknown as Record<string, unknown>, {
    bindings: ver.bindings,
    compatibilityDate: ver.compatibility_date,
    compatibilityFlags: Array.isArray(ver.compatibility_flags) ? ver.compatibility_flags : undefined,
    usageModel: ver.usage_model,
  });
}

function isConfirmedPermissionDenial(err: unknown): boolean {
  if (!(err instanceof CloudflareUpstreamError)) return false;
  const { kind, httpStatus, observerIndeterminate, codes } = err.classification;
  if (observerIndeterminate || codes.some((c) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(c))) return false;
  if (kind !== "missing_permission" && kind !== "authentication_failed") return false;
  return (err.explicitEnvelopeFailure || codes.length > 0) && (httpStatus === 401 || httpStatus === 403 || httpStatus === 404);
}

async function captureNotFound<T>(fn: () => Promise<T>, allowPermissionDenial = false): Promise<CapturedRead<T>> {
  try {
    return { found: true, data: await fn() };
  } catch (err) {
    if (err instanceof CloudflareUpstreamError && err.classification.httpStatus === 404 && isConfirmedNotFound(err.classification, err.explicitEnvelopeFailure)) {
      return { found: false, error: err };
    }
    if (allowPermissionDenial && isConfirmedPermissionDenial(err)) return { found: false, error: err, permissionDenied: true };
    throw err;
  }
}

@validateRpc()
export class CloudflareWorkerScriptSessionImpl extends RpcTarget implements CloudflareWorkerScriptSession {
  readonly #host: WorkerActionHost;
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #subresourceId: string;

  constructor(host: WorkerActionHost, queue: RpcStub<ApprovalQueue>, subresourceId: string) {
    super();
    this.#host = host;
    this.#queue = queue;
    this.#subresourceId = subresourceId;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
  }

  async #authorizeRead<T>(title: string, description: string, subresources: readonly string[], value: T): Promise<T> {
    requireBoundHost(this.#host);
    if (subresources.length === 0 || subresources.some((sub) => typeof sub !== "string" || sub.trim().length === 0)) {
      throw new Error("Cloudflare Worker observation authorization requires non-empty canonical subresource IDs.");
    }
    await this.#queue.authorizeObservation({ title, description, subresources: [...subresources] });
    return value;
  }

  async #authorizeVersionModules(
    bound: BoundWorkerActionHost,
    raw: { id?: string; main_module?: string; modules: readonly unknown[] },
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
    const content: WorkerScriptContent = omitVersionId ? (({ versionId: _omitted, ...rest }) => rest)(parsed) : parsed;
    return this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" script content`,
      `Read ${content.modules.length} module(s) (${content.totalBytes} bytes) for Worker "${bound.scriptName}"${descriptionSuffix}.`,
      [subresourceId],
      content,
    );
  }

  async getSettings(): Promise<WorkerScriptSettings> {
    const bound = requireBoundHost(this.#host);
    const { worker: verifiedWorker, value: raw } = await readLegacyBoundToPinnedWorker(bound, () => fetchLiveWorkerSettings(bound));
    const rawRecord = raw as unknown as Record<string, unknown> | null;
    const bindings = mapBindingSummaries(rawRecord?.["bindings"]);
    const extracted = extractLiveRuntimeSettings(rawRecord);
    const extraRuntime = extractExtraRuntimeSettings(extracted);
    const rawObs = rawRecord?.["observability"] as { enabled?: boolean; logs?: { enabled?: boolean } | null } | undefined;
    const verifiedObs = verifiedWorker?.observability;
    const observabilityEnabled = firstBool(rawObs?.enabled, verifiedObs?.enabled);
    const logsEnabled = observabilityEnabled === false ? false : firstBool(rawObs?.logs?.enabled, verifiedObs?.logs?.enabled, observabilityEnabled);
    const settings: WorkerScriptSettings = {
      scriptName: bound.scriptName,
      ...(typeof extracted["compatibility_date"] === "string" ? { compatibilityDate: extracted["compatibility_date"] } : {}),
      compatibilityFlags: Array.isArray(extracted["compatibility_flags"]) ? (extracted["compatibility_flags"] as string[]) : [],
      ...(typeof extracted["usage_model"] === "string" ? { usageModel: extracted["usage_model"] } : {}),
      bindings,
      ...(observabilityEnabled !== undefined ? { observabilityEnabled } : {}),
      ...(logsEnabled !== undefined ? { logsEnabled } : {}),
      ...(Object.keys(extraRuntime).length > 0 ? { runtimeSettings: extraRuntime } : {}),
    };
    return this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" settings`,
      raw === null
        ? `Read settings for newly created Worker "${bound.scriptName}" (no uploaded versions yet).`
        : `Read settings and ${bindings.length} binding summary(ies) for Worker "${bound.scriptName}".`,
      [this.#subresourceId],
      settings,
    );
  }

  async getScriptContent(input?: GetScriptContentInput): Promise<WorkerScriptContent> {
    const bound = requireBoundHost(this.#host);
    const workerRef = bound.workerId ?? bound.scriptName;
    const client = workerClient(bound, { suppressNotFoundWarn: true, maxResponseBytes: MAX_VERSION_MODULES_RESPONSE_BYTES });
    if (input?.versionId !== undefined) {
      const versionId = validateTargetVersionId(input.versionId);
      if (bound.workerId) {
        const { value: modernVer } = await readLegacyBoundToPinnedWorker(bound, () =>
          orNullOnNotFound(() =>
            client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
              path: { version_id: versionId },
              query: { include: "modules" },
            }),
          ).then((r) => r?.result),
        );
        if (modernVer) {
          assertMatchingVersionId(modernVer.id, versionId, "version");
          if (Array.isArray(modernVer.modules)) {
            return this.#authorizeVersionModules(
              bound,
              { ...modernVer, modules: modernVer.modules },
              versionId,
              workerContentSubresourceId(bound.accountId, workerRef),
              ` version ${versionId.slice(0, 8)}`,
            );
          }
          throw new Error(`Cloudflare version "${versionId}" was found for Worker "${bound.scriptName}", but did not return readable module source.`);
        }
      }
      const { value: legacy } = await readLegacyBoundToPinnedWorker(bound, () =>
        orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", { path: { version_id: versionId } }),
        ),
      );
      const rawVersion = legacy?.result as { id?: string; main_module?: string; modules?: readonly unknown[] } | undefined;
      if (rawVersion && Array.isArray(rawVersion.modules)) {
        assertMatchingVersionId(rawVersion.id, versionId, "legacy version");
        return this.#authorizeVersionModules(
          bound,
          { ...rawVersion, modules: rawVersion.modules },
          versionId,
          workerLegacyVersionContentSubresourceId(bound.accountId, workerRef, versionId),
          ` version ${versionId.slice(0, 8)}`,
        );
      }
      throw new Error(`Cloudflare version "${versionId}" was not found or has no readable module source for Worker "${bound.scriptName}".`);
    }

    if (bound.workerId) {
      const { value: latestVer } = await readLegacyBoundToPinnedWorker(bound, () =>
        orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", {
            path: { version_id: "latest" },
            query: { include: "modules" },
          }),
        ).then((r) => r?.result),
      );
      if (latestVer) {
        if (!Array.isArray(latestVer.modules)) {
          throw new Error(`Cloudflare latest version for Worker "${bound.scriptName}" did not return readable module source.`);
        }
        const resolvedId = normalizeUsableVersionId(latestVer.id);
        if (!resolvedId) {
          throw new Error(`Cloudflare latest version for Worker "${bound.scriptName}" did not return a valid version UUID.`);
        }
        return this.#authorizeVersionModules(
          bound,
          { ...latestVer, id: resolvedId, modules: latestVer.modules },
          resolvedId,
          workerContentSubresourceId(bound.accountId, workerRef),
          "",
        );
      }
    }

    const { value: raw } = await readLegacyBoundToPinnedWorker(bound, () =>
      cfApiFetchRawBytes(
        bound.getToken,
        "GET",
        `/accounts/${encodeURIComponent(bound.accountId)}/workers/scripts/${encodeURIComponent(bound.scriptName)}`,
        { slice: WORKER_SLICE, boundValues: { account_id: bound.accountId, script_name: bound.scriptName }, allowNotFound: true },
      ),
    );
    const probeUploadedVersionState = async (): Promise<"none" | "has_versions" | "unavailable"> => {
      if (bound.workerId) {
        const modernResp = await orNullOnNotFound(() =>
          client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions", {
            query: { page: 1, per_page: 1 },
          }),
        );
        if (modernResp !== null) {
          if (!Array.isArray(modernResp.result)) return "unavailable";
          return modernResp.result.length > 0 ? "has_versions" : "none";
        }
      }
      const { value: versions } = await readLegacyBoundToPinnedWorker(bound, () =>
        fetchLiveWorkerVersionsPage(bound, { page: 1, perPage: 1 }),
      );
      if (versions === null) return "unavailable";
      return versions.length > 0 ? "has_versions" : "none";
    };
    if (!raw) {
      const versionState = await probeUploadedVersionState();
      if (versionState === "has_versions") {
        throw new Error(`Cloudflare Worker "${bound.scriptName}" has uploaded versions, but script content download returned 404.`);
      }
      if (versionState === "unavailable") {
        throw new Error(
          `Cloudflare Worker "${bound.scriptName}" script content download returned 404 and version history could not be read.`,
        );
      }
      return this.#authorizeRead(
        `Inspect Worker "${bound.scriptName}" script content`,
        `Read script content for newly created Worker "${bound.scriptName}" (0 uploaded versions, 0 bytes).`,
        [this.#subresourceId],
        { scriptName: bound.scriptName, format: "empty", totalBytes: 0, modules: [] },
      );
    }

    const content = await parseWorkerScriptContent(bound.scriptName, raw.contentType, raw.bytes, raw.status);
    if (content.format === "empty") {
      let confirmedZeroVersions = false;
      try {
        confirmedZeroVersions = (await probeUploadedVersionState()) === "none";
      } catch (err) {
        if (err instanceof ActionApplyError) throw err;
        confirmedZeroVersions = false;
      }
      return this.#authorizeRead(
        `Inspect Worker "${bound.scriptName}" script content`,
        confirmedZeroVersions
          ? `Read script content for newly created Worker "${bound.scriptName}" (0 uploaded versions, 0 bytes).`
          : `Read script content for Worker "${bound.scriptName}" (0 bytes).`,
        [confirmedZeroVersions ? this.#subresourceId : workerLegacyContentSubresourceId(bound.accountId, workerRef)],
        content,
      );
    }

    return this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" script content`,
      `Read ${content.modules.length} module(s) (${content.totalBytes} bytes, format=${content.format}) for Worker "${bound.scriptName}".`,
      [workerLegacyContentSubresourceId(bound.accountId, workerRef)],
      content,
    );
  }

  async getSubdomain(): Promise<WorkerSubdomainStatus> {
    const bound = requireBoundHost(this.#host);
    const sub = await fetchWorkerSubdomainSnapshot(bound);
    const previewsEnabled = resolveEffectivePreviewsEnabled(sub);
    return this.#authorizeRead(
      `Inspect Worker "${bound.scriptName}" workers.dev subdomain`,
      `Read workers.dev subdomain status (enabled=${String(sub.enabled)}, previewsEnabled=${String(previewsEnabled)}) for Worker "${bound.scriptName}".`,
      [this.#subresourceId],
      { enabled: sub.enabled, previewsEnabled, ...(sub.url ? { url: sub.url } : {}), ...(sub.previewUrlSuffix ? { previewUrlSuffix: sub.previewUrlSuffix } : {}) },
    );
  }

  async listVersions(input?: ListWorkerVersionsInput): Promise<WorkerVersionSummary[]> {
    const bound = requireBoundHost(this.#host);
    const page = input?.page ?? 1;
    const perPage = input?.perPage ?? DEFAULT_LIST_VERSIONS_PER_PAGE;
    const { value: items } = await readLegacyBoundToPinnedWorker(bound, () =>
      fetchLiveWorkerVersionsPage(bound, { ...(input?.deployable !== undefined ? { deployable: input.deployable } : {}), page, perPage }),
    );
    const summaries: WorkerVersionSummary[] = [];
    for (const item of items ?? []) {
      const id = normalizeUsableVersionId(item.id);
      if (!id) continue;
      summaries.push(mapVersionSummary(item, id));
    }
    return this.#authorizeRead(
      `List versions for Worker "${bound.scriptName}"`,
      `Listed ${summaries.length} version(s) for Worker "${bound.scriptName}" (page=${page}, perPage=${perPage}).`,
      [this.#subresourceId],
      summaries,
    );
  }

  async getVersion(versionId: string): Promise<WorkerVersionDetail> {
    const bound = requireBoundHost(this.#host);
    const normalizedId = validateTargetVersionId(versionId);
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const { value: [legacyResult, modernResult] } = await readLegacyBoundToPinnedWorker(bound, () =>
      Promise.all([
        captureNotFound(() =>
          client.get("/accounts/{account_id}/workers/scripts/{script_name}/versions/{version_id}", { path: { version_id: normalizedId } }),
        ),
        bound.workerId
          ? captureNotFound(
              () => client.get("/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}", { path: { version_id: normalizedId } }),
              true,
            )
          : Promise.resolve({ found: false as const, error: null }),
      ]),
    );
    if (!legacyResult.found && !modernResult.found) {
      if ("permissionDenied" in modernResult && modernResult.permissionDenied) throw modernResult.error;
      throw new Error(`Version "${normalizedId}" not found for Worker "${bound.scriptName}".`);
    }
    if (legacyResult.found) assertMatchingVersionId((legacyResult.data.data.result as { id?: unknown } | undefined)?.id, normalizedId, "legacy version");
    if (modernResult.found) assertMatchingVersionId(modernResult.data.data.result?.id, normalizedId, "version");
    const legacyDetail = legacyResult.found ? mapLegacyVersionDetail(legacyResult.data.data.result as unknown as WorkersVersionItemFull, normalizedId) : null;
    const modernDetail = modernResult.found ? mapModernVersionDetail(modernResult.data.data.result as WorkersVersion, normalizedId) : null;
    const mergedRuntime: Record<string, WorkerJsonValue> = { ...modernDetail?.runtimeSettings, ...legacyDetail?.runtimeSettings };
    const modernLimits = modernDetail?.runtimeSettings?.["limits"];
    const legacyLimits = legacyDetail?.runtimeSettings?.["limits"];
    if (
      typeof modernLimits === "object" && modernLimits !== null && !Array.isArray(modernLimits) &&
      typeof legacyLimits === "object" && legacyLimits !== null && !Array.isArray(legacyLimits)
    ) {
      mergedRuntime["limits"] = { ...modernLimits, ...legacyLimits };
    }
    const detail: WorkerVersionDetail = {
      ...(modernDetail ?? legacyDetail!),
      ...legacyDetail,
      id: normalizedId,
      compatibilityFlags: legacyDetail?.compatibilityFlags ?? modernDetail?.compatibilityFlags ?? [],
      bindings: legacyDetail && legacyDetail.bindings.length > 0 ? legacyDetail.bindings : (modernDetail?.bindings ?? []),
      ...(Object.keys(mergedRuntime).length > 0 ? { runtimeSettings: mergedRuntime } : {}),
    };
    const workerRef = bound.workerId ?? bound.scriptName;
    const requiredSubresources: string[] = [
      ...(legacyResult.found ? [workerLegacyVersionSubresourceId(bound.accountId, workerRef, normalizedId)] : []),
      ...(modernResult.found ? [workerVersionSubresourceId(bound.accountId, workerRef)] : []),
    ];
    return this.#authorizeRead(
      `Inspect version ${normalizedId.slice(0, 8)} of Worker "${bound.scriptName}"`,
      `Read version metadata, runtime config, and ${detail.bindings.length} binding summary(ies) for Worker "${bound.scriptName}".`,
      requiredSubresources,
      detail,
    );
  }

  async listDeployments(input?: ListWorkerDeploymentsInput): Promise<WorkerDeploymentSummary[]> {
    const bound = requireBoundHost(this.#host);
    const page = validateBoundedInt(input?.page, 1, 1, MAX_LIST_DEPLOYMENTS_PAGE, "Deployments page");
    const perPage = validateBoundedInt(input?.perPage, DEFAULT_LIST_DEPLOYMENTS_PER_PAGE, 1, MAX_LIST_DEPLOYMENTS_PER_PAGE, "Deployments perPage");
    const since = validateOptionalTimestamp(input?.since, "Deployments since");
    const until = validateOptionalTimestamp(input?.until, "Deployments until");
    if (since !== undefined && until !== undefined && Date.parse(since) > Date.parse(until)) {
      throw new Error("Deployments since must not be later than until.");
    }
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const query = {
      page,
      per_page: perPage,
      ...(since !== undefined ? { since } : {}),
      ...(until !== undefined ? { until } : {}),
    };
    const { value: legacy } = await readLegacyBoundToPinnedWorker(bound, () =>
      orNullOnNotFound(() => client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments", { query })),
    );
    const deployments: WorkerDeploymentSummary[] = ((legacy?.result?.deployments ?? []) as WorkersDeployment[]).map((d) => ({
      id: d.id,
      ...(d.created_on ? { createdOn: d.created_on } : {}),
      ...(d.source ? { source: d.source } : {}),
      ...(d.author_email ? { authorEmail: d.author_email } : {}),
      ...(d.annotations?.["workers/message"] ? { message: d.annotations["workers/message"] } : {}),
      versions: (d.versions ?? []).map((v) => ({ versionId: v.version_id, percentage: v.percentage })),
    }));
    return this.#authorizeRead(
      `List deployments for Worker "${bound.scriptName}"`,
      `Listed ${deployments.length} deployment(s) for Worker "${bound.scriptName}" (page=${page}, perPage=${perPage}).`,
      [this.#subresourceId],
      deployments,
    );
  }
}

/** Cloudflare Worker Script gatekeeper Durable Object (read-only inspection). */
@validateRpc()
export class CloudflareWorkerScriptGatekeeper
  extends DurableObject<Cloudflare.Env, CloudflareWorkerScriptGatekeeperProps>
  implements Gatekeeper<CloudflareWorkerScriptSession>
{
  #cachedHost: WorkerActionHost | undefined;

  #getHost(): WorkerActionHost {
    if (!this.#cachedHost) {
      const { userObjectId, accountId, scriptName, workerId } = this.ctx.props;
      this.#cachedHost = {
        accountId,
        scriptName,
        ...(workerId ? { workerId } : {}),
        getToken: (opts) => resolvePlatformToken(this.ctx.exports, userObjectId, opts),
      };
    }
    return this.#cachedHost;
  }

  async describe(): Promise<ResourceDescription> {
    const host = requireBoundHost(this.#getHost());
    return {
      url: workerScriptUrl(host.accountId, host.scriptName),
      title: `Cloudflare Worker: ${host.scriptName}`,
      suggestedBindingName: "cloudflareWorker",
      tsType: "CloudflareWorkerScriptSession",
      snippet: "Inspect settings, source modules, subdomain status, versions, and deployments for a single Worker.",
    };
  }

  async getTypeScriptTypes(): Promise<string> { return WORKER_SCRIPT_TYPES_CODE; }
  async getAutoApprovableActions(): Promise<ActionKind[]> { return []; }
  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}
  async removeObserver(_id: string): Promise<void> {}
  async getHistoricalSubresources(): Promise<string[]> { return []; }
  async applyAction(_action: number, _gitCache?: RpcStub<GitCache>): Promise<void> {
    throw new Error("This Cloudflare Worker script gatekeeper is read-only.");
  }
  async rejectAction(_action: number): Promise<void> {
    throw new Error("This Cloudflare Worker script gatekeeper is read-only.");
  }
  async revertAction(_action: number): Promise<void> {
    throw new Error("This Cloudflare Worker script gatekeeper is read-only.");
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<CloudflareWorkerScriptSession> {
    const host = requireBoundHost(this.#getHost());
    const workerRef = host.workerId ?? host.scriptName;
    return new CloudflareWorkerScriptSessionImpl(
      host,
      approvalQueue.dup(),
      workerScriptSubresourceId(host.accountId, workerRef),
    );
  }

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
    const host = requireBoundHost(this.#getHost());
    const workerRef = host.workerId ?? host.scriptName;
    const expectedAccountId = host.accountId.toLowerCase();
    if (
      subresources.some((sub) => {
        const parsed = parseCloudflareProbeTarget(sub);
        return parsed === null || parsed.kind === "account" || parsed.accountId !== expectedAccountId || parsed.workerId !== workerRef;
      })
    ) {
      return { allowedObserverIds: [] };
    }
    return verifyCloudflareSubresourceAccess(observers, subresources);
  }
}
