/**
 * Capability-scoped Durable Object gatekeeper for a single Cloudflare Worker script.
 *
 * Read-only inspection phase enforcing `responseProjection`, pinned Worker identity
 * checks, and fail-closed observer subresource verification.
 */

import { DurableObject, RpcStub, RpcTarget } from "cloudflare:workers";
import { validateRpc } from "capnweb-validate";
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
  workerContentSubresourceId,
  workerLegacyContentSubresourceId,
  workerLegacyVersionSubresourceId,
  workerScriptSubresourceId,
  workerScriptUrl,
  workerVersionContentSubresourceId,
  workerVersionSubresourceId,
} from "../resources.js";
import { isConfirmedNotFound, orNullOnNotFound } from "../cloudflare-client.js";
import {
  MAX_VERSION_MODULES_RESPONSE_BYTES,
  cfApiFetchRawBytes,
  parseCloudflareProbeTarget,
  parseVersionModulesContent,
  parseWorkerScriptContent,
} from "../platform-api.js";
import { verifyCloudflareSubresourceAccess } from "../observer-verifier.js";
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareUpstreamError,
} from "../metadata/remediation.js";
import type {
  WorkersDeployment,
  WorkersVersion,
  WorkersVersionItemFull,
  WorkersVersionItemShort,
} from "../openapi/index.d.js";
import { resolvePlatformToken } from "./shared.js";
import {
  DEFAULT_LIST_VERSIONS_PER_PAGE,
  WORKER_SLICE,
  extractLiveRuntimeSettings,
  fetchLiveWorkerSettings,
  fetchLiveWorkerVersionsPage,
  fetchWorkerSubdomainSnapshot,
  readLegacyBoundToPinnedWorker,
  requireBoundHost,
  resolveEffectivePreviewsEnabled,
  validateTargetVersionId,
  verifyPinnedWorkerIdentity,
  workerClient,
  type BoundWorkerActionHost,
  type PinnedWorkerIdentity,
  type WorkerActionHost,
} from "../worker-script-actions.js";
import type {
  CloudflareWorkerScriptSession,
  GetScriptContentInput,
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

/** Constructor props for `CloudflareWorkerScriptGatekeeper`. */
export type CloudflareWorkerScriptGatekeeperProps = {
  readonly userObjectId: string;
  readonly accountId: string;
  readonly scriptName: string;
  readonly workerId?: string;
};

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

function firstBool(...vals: unknown[]): boolean | undefined {
  return vals.find((v): v is boolean => typeof v === "boolean");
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
  readonly #queue: RpcStub<ApprovalQueue>;
  readonly #subresourceId: string;
  readonly #contentSubresourceId: string;

  constructor(
    host: WorkerActionHost,
    queue: RpcStub<ApprovalQueue>,
    subresourceId: string,
    contentSubresourceId: string,
  ) {
    super();
    this.#host = host;
    this.#queue = queue;
    this.#subresourceId = subresourceId;
    this.#contentSubresourceId = contentSubresourceId;
  }

  [Symbol.dispose](): void {
    this.#queue[Symbol.dispose]();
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
      subresources,
    };
    await this.#queue.authorizeObservation(obs);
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
      [this.#subresourceId],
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
      const versionId = validateTargetVersionId(requestedVersionId);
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
            : this.#contentSubresourceId;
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
          [isEmpty ? this.#subresourceId : this.#contentSubresourceId],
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
      [this.#subresourceId],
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
    await this.#authorizeRead(
      `List versions for Worker "${bound.scriptName}"`,
      `Listed ${summaries.length} version(s) for Worker "${bound.scriptName}" (page=${page}, perPage=${perPage}).`,
      [this.#subresourceId],
    );
    return summaries;
  }

  async getVersion(versionId: string): Promise<WorkerVersionDetail> {
    const bound = requireBoundHost(this.#host);
    const normalizedId = validateTargetVersionId(versionId);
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

  async listDeployments(): Promise<WorkerDeploymentSummary[]> {
    const bound = requireBoundHost(this.#host);
    const client = workerClient(bound, { suppressNotFoundWarn: true });
    const legacy = await readLegacyBoundToPinnedWorker(bound, () =>
      orNullOnNotFound(() =>
        client.get("/accounts/{account_id}/workers/scripts/{script_name}/deployments"),
      ),
    );
    const rawList: WorkersDeployment[] = Array.isArray(legacy.value?.result?.deployments)
      ? legacy.value.result.deployments
      : [];
    const deployments = rawList.map((d) => ({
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
    await this.#authorizeRead(
      `List deployments for Worker "${bound.scriptName}"`,
      `Listed ${deployments.length} deployment(s) for Worker "${bound.scriptName}".`,
      [this.#subresourceId],
    );
    return deployments;
  }
}

/**
 * Cloudflare Worker Script gatekeeper Durable Object (read-only inspection).
 * Enforces `responseProjection` omission of sensitive fields on settings, versions,
 * bindings, and source reads, along with pinned Worker identity and observer verification.
 */
@validateRpc()
export class CloudflareWorkerScriptGatekeeper
  extends DurableObject<Cloudflare.Env>
  implements Gatekeeper<CloudflareWorkerScriptSession>
{
  #cachedHost: WorkerActionHost | undefined;

  #getHost(): WorkerActionHost {
    if (this.#cachedHost) return this.#cachedHost;
    const { userObjectId, accountId, scriptName, workerId } =
      this.ctx.props as CloudflareWorkerScriptGatekeeperProps;
    const host: WorkerActionHost = {
      accountId,
      scriptName,
      ...(workerId ? { workerId } : {}),
      getToken: (opts) => resolvePlatformToken(this.ctx.exports, userObjectId, opts),
    };
    this.#cachedHost = host;
    return host;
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

  async getTypeScriptTypes(): Promise<string> {
    return WORKER_SCRIPT_TYPES_CODE;
  }

  async getAutoApprovableActions(): Promise<ActionKind[]> {
    return [];
  }

  async startSession(approvalQueue: RpcStub<ApprovalQueue>): Promise<CloudflareWorkerScriptSession> {
    const host = requireBoundHost(this.#getHost());
    const workerRef = host.workerId ?? host.scriptName;
    return new CloudflareWorkerScriptSessionImpl(
      host,
      approvalQueue.dup(),
      workerScriptSubresourceId(host.accountId, workerRef),
      workerContentSubresourceId(host.accountId, workerRef),
    );
  }

  async removeObserver(_id: string): Promise<void> {}

  async getHistoricalSubresources(): Promise<string[]> {
    return [];
  }

  async addObserver(_id: string, _verifier: Fetcher<GatekeeperUserVerifier>): Promise<void> {}

  async verifyObserverAccess(
    observers: { id: string; verifier: Fetcher<GatekeeperUserVerifier> }[],
    subresources: string[],
  ): Promise<{ allowedObserverIds: string[] }> {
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

  async applyAction(_action: number, _gitCache?: RpcStub<GitCache>): Promise<void> {
    throw new Error("This resource is read-only");
  }

  async rejectAction(_action: number): Promise<void> {}

  async revertAction(_action: number): Promise<void> {
    throw new Error("This resource is read-only");
  }
}
