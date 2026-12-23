/**
 * Shared Cloudflare Platform REST client, observer resource probes, and three-outcome mutation runner.
 *
 * All JSON Cloudflare API operations should prefer the typed OpenAPI client in
 * `cloudflare-client.ts`; `cfApiFetch` is retained for multipart `FormData` version uploads
 * (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`), `cfApiFetchRawBytes`
 * handles bounded binary/multipart Worker script downloads, and `runCloudflareMutation`
 * + `classifyCloudflarePreDispatchError` provide the canonical 3-outcome mutation wrapper backed by
 * `@gadgets/gatekeeper-kit/transport-policy`.
 * Every HTTP failure and `success: false` envelope flows through `classifyCloudflareUpstreamError`
 * so raw upstream messages are never leaked to agents or logs.
 */
import { ActionApplyError, type ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import type {
  GatekeeperExecutionOutcomeSpec,
  SliceMetadataSpec,
} from "@gadgets/gatekeeper-kit/policy";
import { applyResponseProjection } from "@gadgets/gatekeeper-kit/policy-l1";
import {
  base64ToUint8Array,
  classifyPreDispatchToActionError,
  inferContentTypeFromFilename,
  isBinaryBlobPart,
  normalizeMediaType,
  runMutationWithOutcome,
  uint8ArrayToBase64,
  validateUploadBlobPartFilename,
  type MutationErrorAdapter,
} from "@gadgets/gatekeeper-kit/transport-policy";
import { obsContext } from "./observability.js";
import { isStaticAssetRuleModuleName } from "./metadata/evaluators.js";
import {
  CF_API_BASE,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  classifyCloudflareTransportFailure,
  isConfirmedNotFound,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
  MAX_VERSION_MODULES_WIRE_BYTES,
  isConfirmedPermissionRefusal,
  isStructuredCloudflareErrorEnvelope,
  readCloudflareErrorBodyJson,
  readCloudflareResponseBytesCapped,
  readCloudflareResponseTextCapped,
  resolveCloudflareRequestTimeoutMs,
  setBearerAuthorizationHeader,
  throwClassifiedCloudflareError,
  throwIfCloudflareChallengeResponse,
  throwIfIneligible401Refresh,
  validateCloudflareJsonEnvelope,
  type AccessTokenOptions,
  type CompactBase64Options, createCloudflareClient, scopeTo, type CloudflareTokenProvider,
} from "./cloudflare-client.js";
import { CF_OPERATIONS } from "./metadata/generated/cf-catalog.js";
import type { WorkersDeployment } from "./openapi/index.d.ts";
import { WORKER_READ_ONLY_SLICE } from "./resources.js";
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareUpstreamError,
  classifyCloudflareUpstreamError,
  matchCloudflareOperationRoute,
  sanitizeCloudflareApiPathForError,
} from "./metadata/remediation.js";
import { VENDOR_ID } from "./vendor.js";
export {
  CloudflareGrantChangedError,
  hasWorkerContentReadOAuthScope,
  parseCloudflareProbeTarget,
  probeCloudflareSubresourceAccess,
  type ParsedCloudflareProbeTarget,
  type ProbeCloudflareSubresourceAccessOptions,
} from "./observer-probe.js";

import type {
  WorkerModuleContentType,
  WorkerScriptContent,
  WorkerScriptContentModule,
} from "./worker-script-types.js";
export type { WorkerScriptContent, WorkerScriptContentModule };

export { base64ToUint8Array, uint8ArrayToBase64 };
export {
  CF_API_BASE,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
  MAX_VERSION_MODULES_WIRE_BYTES,
  type AccessTokenOptions,
  type CompactBase64Options,
};

function tryDecodeModuleUtf8(bytes: Uint8Array): string | undefined {
  // Preserve leading UTF-8 BOM (`U+FEFF`) so valid UTF-8 module text round-trips
  // byte-identically when re-uploaded via UTF-8 text encoding. Fail closed on
  // invalid UTF-8 sequences so callers report the module as binary instead of
  // substituting U+FFFD replacement characters.
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

const DOWNLOAD_BLOB_SPEC =
  CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}"].blobTransport!;
const UPLOAD_VERSION_BLOB_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]
    .blobTransport!;
const UPLOAD_MULTIPART_SPEC = UPLOAD_VERSION_BLOB_SPEC.upload!;
const UPLOAD_BLOB_MEDIA_TYPES: ReadonlySet<string> = new Set(
  UPLOAD_VERSION_BLOB_SPEC.mediaTypes.map((m) => normalizeMediaType(m)),
);
export const ALLOWED_WORKER_UPLOAD_MODULE_MEDIA_TYPES: ReadonlySet<string> = new Set<WorkerModuleContentType>([
  "application/javascript+module",
  "text/javascript+module",
  "application/javascript",
  "text/javascript",
  "application/source-map",
  "text/plain",
  "application/wasm",
  "application/octet-stream",
]);
export const ALLOWED_WORKER_MAIN_MODULE_MEDIA_TYPES: ReadonlySet<string> = new Set<WorkerModuleContentType>(["application/javascript+module", "text/javascript+module"]);
export const DEFAULT_NON_IDEMPOTENT_OUTCOME_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]
    .executionOutcome!;
const DEFAULT_SCRIPT_FETCH_TIMEOUT_MS = DOWNLOAD_BLOB_SPEC.timeoutMs;

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare.platform",
  vendorId: VENDOR_ID,
});

/**
 * Wraps credential lookup failures in `CloudflareAuthUnavailableError` so temporary OAuth
 * outages remain retryable pre-dispatch instead of looking like an unknown post-dispatch outcome.
 */
async function resolvePlatformToken(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  options?: AccessTokenOptions,
): Promise<string> {
  try {
    return await getToken(options);
  } catch (err) {
    if (err instanceof CloudflareAuthUnavailableError) throw err;
    // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw OAuth token-endpoint diagnostics
    throw new CloudflareAuthUnavailableError(
      "Cloudflare access token is unavailable before request dispatch.",
    );
  }
}

/**
 * Shared authenticated Cloudflare HTTP dispatcher: performs pre-dispatch abort checks,
 * token acquisition, request construction, interstitial challenge detection, and single 401 token
 * refresh retry when a token callback is provided.
 */
async function dispatchAuthenticatedCfRequest(params: {
  readonly tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>);
  readonly method: string;
  readonly path: string;
  readonly safePath: string;
  readonly url: string;
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
  readonly headers?: Record<string, string>;
  readonly prepareBody?: () => BodyInit | undefined;
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly permissionRefusalLogMessage: string;
  readonly challengeLogMessage?: string;
}): Promise<Response> {
  const checkPreDispatchAbort = (signal?: AbortSignal) => {
    const aborted = params.signal?.aborted ? params.signal : signal?.aborted ? signal : undefined;
    if (aborted) {
      throw new CloudflarePreDispatchAbortError(
        "Cloudflare request was aborted before dispatch.",
        { cause: aborted.reason },
      );
    }
  };

  const send = async (token: string): Promise<Response> => {
    checkPreDispatchAbort();
    const body = params.prepareBody?.();
    let request: Request;
    let timeoutSignal: AbortSignal;
    try {
      const headers = new Headers(params.headers);
      if (body instanceof FormData) {
        headers.delete("Content-Type");
      } else if (typeof body === "string" && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      setBearerAuthorizationHeader(headers, token);
      timeoutSignal = AbortSignal.timeout(params.timeoutMs);
      const signal = params.signal
        ? AbortSignal.any([params.signal, timeoutSignal])
        : timeoutSignal;
      request = new Request(params.url, {
        method: params.method,
        headers,
        redirect: "manual",
        signal,
        ...(body !== undefined ? { body } : {}),
      });
    } catch (err) {
      if (isPreDispatchControlError(err)) throw err;
      // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw header, token, or body text in pre-dispatch error
      throw new CloudflarePreDispatchRequestError(
        `Cloudflare ${params.method} ${params.safePath} request construction failed before dispatch.`,
      );
    }
    checkPreDispatchAbort(request.signal);
    try {
      return await fetch(request);
    } catch (err) {
      // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw URL, credentials, bound identifiers, or custom abort reasons from fetch transport errors
      throw classifyCloudflareTransportFailure({
        err,
        method: params.method,
        pathname: params.path,
        safePath: params.safePath,
        timeoutAborted: timeoutSignal.aborted,
        callerAborted: params.signal?.aborted ?? false,
        logger,
      });
    }
  };

  checkPreDispatchAbort();
  const isReadMethod = params.method.toUpperCase() === "GET";
  const initialToken =
    typeof params.tokenOrGetter === "function"
      ? await resolvePlatformToken(params.tokenOrGetter, { forceRefresh: false })
      : params.tokenOrGetter;
  const ctxArgs = {
    method: params.method,
    path: params.path,
    ...(params.slice ? { slice: params.slice } : {}),
    ...(params.boundValues ? { boundValues: params.boundValues } : {}),
    logger,
  };
  const challengeArgs = params.challengeLogMessage
    ? { logMessage: params.challengeLogMessage }
    : {};
  let resp = await send(initialToken);
  await throwIfCloudflareChallengeResponse({ resp, ...ctxArgs, ...challengeArgs });
  if (resp.status === 401 && isReadMethod && typeof params.tokenOrGetter === "function") {
    await throwIfIneligible401Refresh({
      resp,
      ...ctxArgs,
      logMessage: params.permissionRefusalLogMessage,
    });
    const refreshed = await resolvePlatformToken(params.tokenOrGetter, {
      forceRefresh: true,
      staleToken: initialToken,
    });
    resp = await send(refreshed);
    await throwIfCloudflareChallengeResponse({ resp, ...ctxArgs, ...challengeArgs });
  }
  return resp;
}

function isPreDispatchControlError(err: unknown): boolean {
  return (
    err instanceof ActionApplyError ||
    err instanceof CloudflareAuthUnavailableError ||
    err instanceof CloudflarePreDispatchAbortError ||
    err instanceof CloudflarePreDispatchRequestError
  );
}

/**
 * Handles non-2xx Cloudflare HTTP responses, honoring `allowNotFound` only on confirmed 404s.
 */
async function handleNonOkPlatformResponse(params: {
  readonly resp: Response;
  readonly method: string;
  readonly safePath: string;
  readonly allowNotFound?: boolean;
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly logMessage?: string;
}): Promise<boolean> {
  const body = await readCloudflareErrorBodyJson({
    response: params.resp,
    method: params.method,
    safePath: params.safePath,
    logger,
  });
  const classification = classifyCloudflareUpstreamError({
    status: params.resp.status,
    method: params.method,
    path: params.safePath,
    body,
    retryAfterHeader: params.resp.headers.get("Retry-After"),
    rateLimitResetHeader: params.resp.headers.get("X-RateLimit-Reset"),
    ...(params.slice ? { slice: params.slice } : {}),
    ...(params.boundValues ? { boundValues: params.boundValues } : {}),
  });
  const explicitEnvelopeFailure = isStructuredCloudflareErrorEnvelope(body);
  if (params.allowNotFound && isConfirmedNotFound(classification, explicitEnvelopeFailure)) {
    return true;
  }
  const err = new CloudflareUpstreamError(params.method, params.safePath, classification, {
    explicitEnvelopeFailure,
  });
  logger.warn(params.logMessage ?? "Cloudflare platform API request failed", {
    event: "cloudflare.api.error",
    ...err.toSafeTelemetry(),
  });
  throw err;
}

export type ReplayableCfApiBody =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | FormData
  | URLSearchParams;

/** Single module part validated by `buildWorkerVersionUploadBody`. */
export interface WorkerVersionUploadModulePart {
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: Uint8Array | ArrayBuffer | Blob | string;
}

/** Input accepted by `buildWorkerVersionUploadBody` for Cloudflare Worker version uploads. */
export interface BuildWorkerVersionUploadBodyInput {
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly modules: readonly WorkerVersionUploadModulePart[];
  /** Optional transport media type override; must match the compiled `blobTransport.mediaTypes`. */
  readonly mediaType?: string;
}

/**
 * Opaque handle produced by `buildWorkerVersionUploadBody` proving that a Worker version upload
 * satisfies the compiled `blobTransport` policy (media type, reserved/valid part filenames, part
 * count, and byte cap) before `cfApiFetch` constructs `FormData`.
 */
export interface ValidatedWorkerVersionUploadBody {
  readonly mediaType: "multipart/form-data";
  readonly partCount: number;
  readonly totalBytes: number;
}

const validatedUploadFormDataFactories = new WeakMap<
  ValidatedWorkerVersionUploadBody,
  () => FormData
>();

/**
 * Validates Worker version upload metadata and module parts against the compiled `blobTransport`
 * policy (`mediaTypes`, `maxBytes`, `upload.maxParts`, `upload.reservedPartNames`, and safe part
 * filenames) and returns an opaque handle accepted by `cfApiFetch` on the upload route.
 */
export function buildWorkerVersionUploadBody(
  input: BuildWorkerVersionUploadBodyInput,
): ValidatedWorkerVersionUploadBody {
  const requestedMediaType = normalizeMediaType(input.mediaType ?? "multipart/form-data");
  if (
    requestedMediaType !== "multipart/form-data" ||
    !UPLOAD_BLOB_MEDIA_TYPES.has(requestedMediaType)
  ) {
    throw new ActionApplyError(
      `Cloudflare Worker version upload requires media type ${UPLOAD_VERSION_BLOB_SPEC.mediaTypes.join(", ")}.`,
    );
  }
  if (
    !input.metadata ||
    typeof input.metadata !== "object" ||
    Array.isArray(input.metadata)
  ) {
    throw new ActionApplyError("Cloudflare Worker version upload metadata must be a JSON object.");
  }
  const encoder = new TextEncoder();
  let metadataJson: string;
  try {
    metadataJson = JSON.stringify(input.metadata);
  } catch {
    throw new ActionApplyError("Cloudflare Worker version upload metadata must be JSON-serializable.");
  }
  if (typeof metadataJson !== "string") {
    throw new ActionApplyError("Cloudflare Worker version upload metadata must be a JSON object.");
  }
  const metadataBytes = encoder.encode(metadataJson);
  if (!Array.isArray(input.modules) || input.modules.length === 0) {
    throw new ActionApplyError("Cloudflare Worker version upload must include at least one module.");
  }
  if (input.modules.length > UPLOAD_MULTIPART_SPEC.maxParts) {
    throw new ActionApplyError(
      `Cloudflare Worker version upload exceeds maximum module count (${UPLOAD_MULTIPART_SPEC.maxParts}).`,
    );
  }

  let totalBytes = metadataBytes.byteLength;
  if (totalBytes > UPLOAD_VERSION_BLOB_SPEC.maxBytes) {
    throw new ActionApplyError(
      `Cloudflare Worker version upload exceeds maximum size (${UPLOAD_VERSION_BLOB_SPEC.maxBytes} bytes).`,
    );
  }

  const seenFilenames = new Set<string>();
  const validatedParts: Array<{
    readonly filename: string;
    readonly contentType: string;
    readonly payload: Uint8Array<ArrayBuffer> | Blob;
  }> = [];

  for (const part of input.modules) {
    let filename: string;
    try {
      filename = validateUploadBlobPartFilename(part.filename, UPLOAD_MULTIPART_SPEC);
    } catch (err) {
      throw new ActionApplyError(
        err instanceof Error ? err.message : "Invalid Worker module filename.",
      );
    }
    if (seenFilenames.has(filename)) {
      throw new ActionApplyError(`Duplicate Worker module filename "${filename}".`);
    }
    seenFilenames.add(filename);

    const normalizedContentType = normalizeMediaType(part.contentType);
    if (!ALLOWED_WORKER_UPLOAD_MODULE_MEDIA_TYPES.has(normalizedContentType)) {
      throw new ActionApplyError(`Unsupported Cloudflare Worker module content type "${part.contentType}" for "${filename}".`);
    }
    if (isStaticAssetRuleModuleName(filename) && normalizedContentType !== "text/plain") {
      throw new ActionApplyError(`Static-asset rule module "${filename}" must use content type "text/plain".`);
    }

    let payload: Uint8Array<ArrayBuffer> | Blob;
    let partBytes: number;
    if (typeof part.bytes === "string") {
      const encoded = encoder.encode(part.bytes);
      payload = new Uint8Array(encoded);
      partBytes = payload.byteLength;
    } else if (part.bytes instanceof Uint8Array) {
      payload = new Uint8Array(part.bytes);
      partBytes = payload.byteLength;
    } else if (part.bytes instanceof ArrayBuffer) {
      payload = new Uint8Array(part.bytes.slice(0));
      partBytes = payload.byteLength;
    } else if (typeof Blob !== "undefined" && part.bytes instanceof Blob) {
      payload = part.bytes;
      partBytes = part.bytes.size;
    } else {
      throw new ActionApplyError(`Invalid byte payload for Worker module "${filename}".`);
    }

    totalBytes += partBytes;
    if (totalBytes > UPLOAD_VERSION_BLOB_SPEC.maxBytes) {
      throw new ActionApplyError(
        `Cloudflare Worker version upload exceeds maximum size (${UPLOAD_VERSION_BLOB_SPEC.maxBytes} bytes).`,
      );
    }
    validatedParts.push({ filename, contentType: normalizedContentType, payload });
  }

  const handle: ValidatedWorkerVersionUploadBody = Object.freeze({
    mediaType: "multipart/form-data",
    partCount: validatedParts.length,
    totalBytes,
  });
  const metadataCopy = new Uint8Array(metadataBytes);
  validatedUploadFormDataFactories.set(handle, () => {
    const formData = new FormData();
    formData.append(
      UPLOAD_MULTIPART_SPEC.metadataPartName,
      new Blob([metadataCopy], { type: "application/json" }),
      UPLOAD_MULTIPART_SPEC.metadataFilename,
    );
    for (const part of validatedParts) {
      const blob =
        part.payload instanceof Blob
          ? part.payload.type === part.contentType
            ? part.payload
            : new Blob([part.payload], { type: part.contentType })
          : new Blob([part.payload], { type: part.contentType });
      formData.append(part.filename, blob, part.filename);
    }
    return formData;
  });
  return handle;
}

export interface CfApiFetchOptions {
  /** Replayable request body or a factory invoked on each attempt (including 401 auth retries). */
  body?:
    | ReplayableCfApiBody
    | ValidatedWorkerVersionUploadBody
    | (() => ReplayableCfApiBody | ValidatedWorkerVersionUploadBody);
  headers?: Record<string, string>;
  slice?: SliceMetadataSpec;
  boundValues?: Readonly<Record<string, string>>;
  /**
   * Request deadline in milliseconds (defaults to the matched operation's compiled
   * `executionOutcome.timeoutMs`, falling back to `CF_API_TIMEOUT_MS`).
   */
  timeoutMs?: number;
  /** Optional caller abort signal combined with the timeout signal. */
  signal?: AbortSignal;
  /** When true, HTTP 404 returns `null` instead of throwing `CloudflareUpstreamError`. */
  allowNotFound?: boolean;
  /**
   * For `POST /accounts/{account_id}/workers/scripts/{script_name}/versions`, `bindingsInherit="strict"`
   * ensures Cloudflare fails the upload instead of silently dropping unresolved inherited bindings,
   * while keeping raw query strings forbidden in `path`.
   */
  bindingsInherit?: "strict";
}

const CF_API_ORIGIN = new URL(CF_API_BASE).origin;
const CF_API_PREFIX = `${new URL(CF_API_BASE).pathname.replace(/\/+$/, "")}/`;

function hasCharMatching(value: string, pred: (code: number) => boolean): boolean {
  for (let i = 0; i < value.length; i++) {
    if (pred(value.charCodeAt(i))) return true;
  }
  return false;
}

function hasControlChar(value: string): boolean {
  return hasCharMatching(value, (c) => c <= 0x1f || c === 0x7f);
}

function hasDisallowedApiPathChar(path: string): boolean {
  return hasCharMatching(
    path,
    (c) => c === 0x3f || c === 0x23 || c === 0x5c || c <= 0x20 || c === 0x7f,
  );
}

const WORKER_SCRIPT_VERSIONS_UPLOAD_PATH_RE = /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/versions$/;

/**
 * Validates that `path` is a strict relative API path staying under `CF_API_BASE` (`/client/v4/`)
 * with no traversal segments, query/fragment smuggling, backslashes, or whitespace/control chars.
 */
function buildValidatedCfApiUrl(
  path: string,
  options?: { readonly method?: string; readonly bindingsInherit?: "strict" },
): string {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new ActionApplyError("Cloudflare API path must be a relative path starting with '/'");
  }
  if (hasDisallowedApiPathChar(path)) {
    throw new ActionApplyError(
      "Cloudflare API path must not contain query strings, fragments, backslashes, whitespace, or control characters",
    );
  }
  const segments = path.slice(1).split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new ActionApplyError(
        "Cloudflare API path must not contain empty or dot segments",
      );
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new ActionApplyError(
        "Cloudflare API path contains invalid percent-encoding",
      );
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("?") ||
      decoded.includes("#") ||
      hasControlChar(decoded)
    ) {
      throw new ActionApplyError(
        "Cloudflare API path segment contains disallowed traversal or control characters",
      );
    }
  }
  const parsed = new URL(`${CF_API_BASE}${path}`);
  if (
    parsed.origin !== CF_API_ORIGIN ||
    !parsed.pathname.startsWith(CF_API_PREFIX) ||
    parsed.search !== "" ||
    parsed.hash !== ""
  ) {
    throw new ActionApplyError(
      "Cloudflare API path resolved outside the allowed /client/v4/ prefix",
    );
  }
  if (options?.bindingsInherit !== undefined) {
    if (options.bindingsInherit !== "strict") {
      throw new ActionApplyError(
        "Cloudflare bindingsInherit option only supports the value 'strict'",
      );
    }
    if (
      options.method?.toUpperCase() !== "POST" ||
      !WORKER_SCRIPT_VERSIONS_UPLOAD_PATH_RE.test(path)
    ) {
      throw new ActionApplyError(
        "Cloudflare bindingsInherit option is only supported on POST /accounts/{account_id}/workers/scripts/{script_name}/versions",
      );
    }
    parsed.searchParams.set("bindings_inherit", options.bindingsInherit);
  }
  return parsed.toString();
}

/** Route path shape for multipart Worker version uploads (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`). */
export type WorkerVersionUploadApiPath = `/accounts/${string}/workers/scripts/${string}/versions`;

/** Validated response payload returned by multipart Worker version uploads. */
export interface WorkerVersionUploadResult {
  readonly id: string;
}

/** Options required for multipart Worker version uploads via `cfApiFetch`. */
export interface CfApiUploadFetchOptions extends Omit<CfApiFetchOptions, "body"> {
  readonly body: ValidatedWorkerVersionUploadBody | (() => ValidatedWorkerVersionUploadBody);
}

/**
 * Performs an authenticated Cloudflare REST v4 call returning `result` from a standard envelope.
 * Throws `CloudflareUpstreamError` on any non-2xx status or `success: false` response, logging
 * only safe numeric error codes and status metadata.
 *
 * Multipart version uploads (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`)
 * require a validated multipart body from `buildWorkerVersionUploadBody` (enforcing the compiled
 * `blobTransport` media type, part count, filename, and byte caps) and without `allowNotFound: true`
 * always validate `result.id` as a UUID via `VERSION_UPLOAD_RESPONSE_SHAPE` and return `{ id }`.
 */
export async function cfApiFetch(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>),
  method: "POST",
  path: WorkerVersionUploadApiPath,
  init: CfApiUploadFetchOptions & { allowNotFound?: false },
): Promise<WorkerVersionUploadResult>;
export async function cfApiFetch<T = unknown>(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>),
  method: string,
  path: string,
  init?: CfApiFetchOptions,
): Promise<T | null | undefined>;
export async function cfApiFetch<T = unknown>(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>),
  method: string,
  path: string,
  init?: CfApiFetchOptions,
): Promise<T | WorkerVersionUploadResult | null | undefined> {
  const url = buildValidatedCfApiUrl(path, {
    method,
    ...(init?.bindingsInherit ? { bindingsInherit: init.bindingsInherit } : {}),
  });
  const safePath = sanitizeCloudflareApiPathForError(path);
  const isVersionUploadRoute =
    method.toUpperCase() === "POST" && WORKER_SCRIPT_VERSIONS_UPLOAD_PATH_RE.test(path);
  if (typeof ReadableStream !== "undefined" && (init?.body as unknown) instanceof ReadableStream) {
    throw new ActionApplyError(
      "Cloudflare request body must be replayable or provided via a body factory for auth retries.",
    );
  }
  const hasExplicitContentType =
    init?.headers !== undefined &&
    Object.keys(init.headers).some((header) => header.toLowerCase() === "content-type");
  if (isVersionUploadRoute && hasExplicitContentType) {
    throw new ActionApplyError(
      "Cloudflare Worker version upload must not override Content-Type; multipart/form-data is constructed by buildWorkerVersionUploadBody().",
    );
  }
  const staticUploadFactory =
    init?.body && typeof init.body === "object"
      ? validatedUploadFormDataFactories.get(init.body as ValidatedWorkerVersionUploadBody)
      : undefined;
  if (isVersionUploadRoute && typeof init?.body !== "function" && !staticUploadFactory) {
    throw new ActionApplyError(
      "Cloudflare Worker version upload requires a validated multipart/form-data body from buildWorkerVersionUploadBody().",
    );
  }
  if (!isVersionUploadRoute && staticUploadFactory) {
    throw new ActionApplyError(
      "Validated Worker version upload bodies are only supported on POST /accounts/{account_id}/workers/scripts/{script_name}/versions.",
    );
  }
  const prepareBody = (): ReplayableCfApiBody | undefined => {
    if (isVersionUploadRoute) {
      if (staticUploadFactory) return staticUploadFactory();
      let built: ReplayableCfApiBody | ValidatedWorkerVersionUploadBody;
      try {
        built = (init!.body as () => ReplayableCfApiBody | ValidatedWorkerVersionUploadBody)();
      } catch (err) {
        if (isPreDispatchControlError(err)) throw err;
        if (err instanceof CloudflareUpstreamError) {
          const classified = classifyCloudflarePreDispatchError(err);
          if (classified instanceof ActionApplyError) throw classified;
          throw new CloudflarePreDispatchAbortError(
            "Cloudflare request body preparation failed before dispatch.",
          );
        }
        // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw body factory error text in pre-dispatch failure
        throw new CloudflarePreDispatchAbortError(
          "Cloudflare request body preparation failed before dispatch.",
        );
      }
      const dynamicFactory =
        built && typeof built === "object"
          ? validatedUploadFormDataFactories.get(built as ValidatedWorkerVersionUploadBody)
          : undefined;
      if (!dynamicFactory) {
        throw new ActionApplyError(
          "Cloudflare Worker version upload body factory must return a validated body from buildWorkerVersionUploadBody().",
        );
      }
      return dynamicFactory();
    }
    if (typeof init?.body !== "function") return init?.body as ReplayableCfApiBody | undefined;
    let built: ReplayableCfApiBody | ValidatedWorkerVersionUploadBody;
    try {
      built = init.body();
    } catch (err) {
      if (isPreDispatchControlError(err)) throw err;
      if (err instanceof CloudflareUpstreamError) {
        const classified = classifyCloudflarePreDispatchError(err);
        if (classified instanceof ActionApplyError) throw classified;
        throw new CloudflarePreDispatchAbortError(
          "Cloudflare request body preparation failed before dispatch.",
        );
      }
      // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw body factory error text in pre-dispatch failure
      throw new CloudflarePreDispatchAbortError(
        "Cloudflare request body preparation failed before dispatch.",
      );
    }
    if (typeof ReadableStream !== "undefined" && (built as unknown) instanceof ReadableStream) {
      throw new ActionApplyError(
        "Cloudflare request body must be replayable; body factory must not return a ReadableStream.",
      );
    }
    if (
      built &&
      typeof built === "object" &&
      validatedUploadFormDataFactories.has(built as ValidatedWorkerVersionUploadBody)
    ) {
      throw new ActionApplyError(
        "Validated Worker version upload bodies are only supported on POST /accounts/{account_id}/workers/scripts/{script_name}/versions.",
      );
    }
    return built as ReplayableCfApiBody;
  };
  const resp = await dispatchAuthenticatedCfRequest({
    tokenOrGetter,
    method,
    path,
    safePath,
    url,
    timeoutMs: resolveCloudflareRequestTimeoutMs(method, path, init?.timeoutMs),
    ...(init?.signal ? { signal: init.signal } : {}),
    ...(init?.headers ? { headers: init.headers } : {}),
    prepareBody,
    ...(init?.slice ? { slice: init.slice } : {}),
    ...(init?.boundValues ? { boundValues: init.boundValues } : {}),
    permissionRefusalLogMessage:
      "Cloudflare platform API request refused with confirmed permission error",
    challengeLogMessage: "Cloudflare platform API returned an interstitial challenge",
  });
  if (!resp.ok) {
    const allowedNotFound = await handleNonOkPlatformResponse({
      resp,
      method,
      safePath,
      ...(init?.allowNotFound !== undefined ? { allowNotFound: init.allowNotFound } : {}),
      ...(init?.slice ? { slice: init.slice } : {}),
      ...(init?.boundValues ? { boundValues: init.boundValues } : {}),
    });
    if (allowedNotFound) return null;
  }
  const text = await readCloudflareResponseTextCapped({
    response: resp,
    method,
    safePath,
    ...(init?.slice ? { slice: init.slice } : {}),
    ...(init?.boundValues ? { boundValues: init.boundValues } : {}),
    logger,
    logMessage: "Cloudflare platform API response body read failed",
  });
  const validated = validateCloudflareJsonEnvelope({
    resp,
    method,
    pathname: path,
    safePath,
    text,
    ...(init?.slice ? { slice: init.slice } : {}),
    ...(init?.boundValues ? { boundValues: init.boundValues } : {}),
    logger,
    emptyBodyMessage: "Cloudflare platform API returned empty body",
    invalidJsonMessage: "Cloudflare platform API returned invalid JSON",
    envelopeErrorMessage: "Cloudflare platform API envelope unsuccessful",
    missingResultMessage: "Cloudflare platform API envelope missing expected result",
  });
  if (validated.kind === "no-body") {
    return null;
  }
  const matchedRoute = matchCloudflareOperationRoute(method, path);
  const projected = applyResponseProjection(
    validated.parsed,
    matchedRoute?.responseProjection?.omitFields,
  );
  const result = projected["result"];
  if (
    method.toUpperCase() === "POST" &&
    WORKER_SCRIPT_VERSIONS_UPLOAD_PATH_RE.test(path) &&
    !init?.allowNotFound
  ) {
    return { id: (result as { readonly id: string }).id };
  }
  return result as T;
}

export const MAX_SCRIPT_CONTENT_BYTES = DOWNLOAD_BLOB_SPEC.maxBytes;
export function createVersionModulesCompactOptions(): CompactBase64Options {
  return {
    maxWireBytes: MAX_VERSION_MODULES_WIRE_BYTES, maxInlineBytes: MAX_SCRIPT_CONTENT_BYTES, omittedPrefix: `__cf_omitted_b64_${crypto.randomUUID()}:`,
    shouldCompact: ({ name, contentType }) => {
      const resolved = normalizeMediaType(contentType ?? null) || (name ? inferContentTypeFromFilename(name) : "");
      return Boolean(resolved || name) && isBinaryBlobPart(name ?? "", resolved || undefined, DOWNLOAD_BLOB_SPEC.download!);
    },
  };
}

export interface CfApiRawBytesResult {
  status: number;
  bytes: Uint8Array;
  contentType: string | null;
}

export interface CfApiFetchRawBytesOptions {
  headers?: Record<string, string>;
  slice?: SliceMetadataSpec;
  boundValues?: Readonly<Record<string, string>>;
  /** Request deadline in milliseconds (defaults to 30s). */
  timeoutMs?: number;
  /** When true, returns `null` on HTTP 404 instead of throwing `CloudflareUpstreamError`. */
  allowNotFound?: boolean;
  /** Maximum response body size in bytes (defaults to `MAX_SCRIPT_CONTENT_BYTES`). */
  maxBytes?: number;
  /** Optional caller abort signal. */
  signal?: AbortSignal;
}

/**
 * Performs an authenticated read-only (`GET`) Cloudflare REST v4 call returning bounded raw
 * response bytes (used for Worker script multipart/JS downloads). Rejects non-`GET` methods
 * before dispatch so read-only callers cannot issue writes through this helper.
 */
export async function cfApiFetchRawBytes(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: "GET",
  path: string,
  init: CfApiFetchRawBytesOptions & { allowNotFound: true },
): Promise<CfApiRawBytesResult | null>;
export async function cfApiFetchRawBytes(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: "GET",
  path: string,
  init?: CfApiFetchRawBytesOptions & { allowNotFound?: false },
): Promise<CfApiRawBytesResult>;
export async function cfApiFetchRawBytes(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: "GET",
  path: string,
  init?: CfApiFetchRawBytesOptions,
): Promise<CfApiRawBytesResult | null>;
export async function cfApiFetchRawBytes(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: "GET",
  path: string,
  init?: CfApiFetchRawBytesOptions,
): Promise<CfApiRawBytesResult | null> {
  if (method !== "GET") {
    throw new CloudflarePreDispatchRequestError(
      "cfApiFetchRawBytes only supports read-only GET requests.",
    );
  }
  const url = buildValidatedCfApiUrl(path);
  const safePath = sanitizeCloudflareApiPathForError(path);
  const maxBytes = init?.maxBytes ?? MAX_SCRIPT_CONTENT_BYTES;
  const resp = await dispatchAuthenticatedCfRequest({
    tokenOrGetter: getToken,
    method,
    path,
    safePath,
    url,
    timeoutMs: init?.timeoutMs ?? DEFAULT_SCRIPT_FETCH_TIMEOUT_MS,
    ...(init?.signal ? { signal: init.signal } : {}),
    ...(init?.headers ? { headers: init.headers } : {}),
    ...(init?.slice ? { slice: init.slice } : {}),
    ...(init?.boundValues ? { boundValues: init.boundValues } : {}),
    permissionRefusalLogMessage:
      "Cloudflare platform API raw request refused with confirmed permission error",
    challengeLogMessage: "Cloudflare platform API returned an interstitial challenge",
  });
  if (!resp.ok) {
    const allowedNotFound = await handleNonOkPlatformResponse({
      resp,
      method,
      safePath,
      ...(init?.allowNotFound !== undefined ? { allowNotFound: init.allowNotFound } : {}),
      ...(init?.slice ? { slice: init.slice } : {}),
      ...(init?.boundValues ? { boundValues: init.boundValues } : {}),
      logMessage: "Cloudflare platform API raw request failed",
    });
    if (allowedNotFound) return null;
  }

  const bytes = await readCloudflareResponseBytesCapped({
    response: resp,
    method,
    safePath,
    maxBytes,
    logMessage: "Cloudflare platform API raw response body read failed",
  });
  return {
    status: resp.status,
    bytes,
    contentType: resp.headers.get("Content-Type"),
  };
}
const ALLOWED_SCRIPT_DOWNLOAD_MEDIA_TYPES = new Set(
  DOWNLOAD_BLOB_SPEC.mediaTypes.map((mediaType) => normalizeMediaType(mediaType)),
);
const SCRIPT_DOWNLOAD_PATH = "/accounts/{account_id}/workers/scripts/{script_name}";

function throwUnexpectedScriptContentType(
  rawContentType: string | null,
  bytes: Uint8Array,
  status = 200,
): never {
  const mediaType = normalizeMediaType(rawContentType);
  let parsedBody: unknown;
  if (bytes.byteLength > 0 && (mediaType === "application/json" || mediaType.endsWith("+json"))) {
    try {
      parsedBody = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      parsedBody = undefined;
    }
  }
  const explicitEnvelopeFailure = isStructuredCloudflareErrorEnvelope(parsedBody);
  throwClassifiedCloudflareError({
    status,
    method: "GET",
    safePath: SCRIPT_DOWNLOAD_PATH,
    body: explicitEnvelopeFailure ? parsedBody : undefined,
      slice: WORKER_READ_ONLY_SLICE,
      explicitEnvelopeFailure,
    logger,
    logMessage: "Cloudflare Worker script download returned unexpected content type",
    event: "cloudflare.api.unexpected_content_type",
  });
}

export async function parseWorkerScriptContent(
  scriptName: string,
  rawContentType: string | null,
  bytes: Uint8Array,
  status = 200,
): Promise<WorkerScriptContent> {
  if (status === 204) {
    if (bytes.byteLength === 0) {
      return {
        scriptName,
        format: "empty",
        totalBytes: 0,
        modules: [],
      };
    }
    throwUnexpectedScriptContentType(rawContentType, bytes, status);
  }

  if (status !== 200) {
    throwClassifiedCloudflareError({
      status,
      method: "GET",
      safePath: SCRIPT_DOWNLOAD_PATH,
      slice: WORKER_READ_ONLY_SLICE,
      explicitEnvelopeFailure: false,
      logger,
      logMessage: "Cloudflare Worker script download returned unexpected status",
      event: "cloudflare.api.unexpected_status",
    });
  }

  if (bytes.byteLength === 0) {
    throwUnexpectedScriptContentType(rawContentType, bytes, status);
  }

  const mediaType = normalizeMediaType(rawContentType);
  if (!ALLOWED_SCRIPT_DOWNLOAD_MEDIA_TYPES.has(mediaType)) {
    throwUnexpectedScriptContentType(rawContentType, bytes, status);
  }

  if (mediaType === "multipart/form-data" && rawContentType) {
    const parts = parseRawMultipartFormData(bytes, rawContentType);
    if (!parts) {
      throwUnexpectedScriptContentType(rawContentType, bytes, status);
    }
    const modules: WorkerScriptContentModule[] = [];
    for (const part of parts) {
      // Cloudflare's multipart Workers contract identifies each module by its form part name
      // (e.g. `routes/index.js`), while `filename` is often just the basename (`index.js`) or
      // carries the file extension when `name` is extensionless (e.g. `name="helper"; filename="helper.wasm"`).
      const filename = part.name;
      const rawPartType = normalizeMediaType(part.contentType);
      const nameInferredType = inferContentTypeFromFilename(filename);
      const nameIsKnownBinary = isBinaryBlobPart(
        filename,
        undefined,
        DOWNLOAD_BLOB_SPEC.download!,
      );
      const fallbackHint =
        !nameIsKnownBinary && nameInferredType === "application/octet-stream" && part.filename
          ? part.filename
          : undefined;
      const inferredType = fallbackHint
        ? inferContentTypeFromFilename(fallbackHint)
        : nameInferredType;
      const isKnownBinaryExtension =
        nameIsKnownBinary ||
        (fallbackHint !== undefined &&
          isBinaryBlobPart(fallbackHint, undefined, DOWNLOAD_BLOB_SPEC.download!));
      // RFC 7578 section 4.4 defaults untyped multipart parts to text/plain regardless of
      // whether `filename=` is present; keep known binary extensions (from `name` or fallback
      // `filename`) and explicit binary Content-Types classified as binary, and fall back to
      // binary if UTF-8 decoding fails.
      const partContentType =
        rawPartType ||
        (!isKnownBinaryExtension && inferredType === "application/octet-stream"
          ? "text/plain"
          : inferredType);
      const binary = rawPartType
        ? isBinaryBlobPart(filename, rawPartType, DOWNLOAD_BLOB_SPEC.download!)
        : isKnownBinaryExtension ||
          isBinaryBlobPart(filename, partContentType, DOWNLOAD_BLOB_SPEC.download!);
      const decodedText = binary ? undefined : tryDecodeModuleUtf8(part.bytes);
      modules.push({
        filename,
        contentType:
          decodedText === undefined && !rawPartType && !isKnownBinaryExtension && partContentType === "text/plain"
            ? "application/octet-stream"
            : partContentType,
        sizeBytes: part.bytes.byteLength,
        ...(decodedText !== undefined ? { content: decodedText } : {}),
        isBinary: decodedText === undefined,
      });
    }
    return {
      scriptName,
      format: "multipart",
      contentType: "multipart/form-data",
      totalBytes: modules.reduce((sum, m) => sum + m.sizeBytes, 0),
      modules,
    };
  }

  // Classify single-file responses by declared Content-Type before choosing a synthetic filename
  // so binaryExtensions (like `.bin`) cannot force `application/javascript` responses to binary.
  const singleIsBinary = isBinaryBlobPart("", mediaType, DOWNLOAD_BLOB_SPEC.download!);
  const singleDecodedText = singleIsBinary ? undefined : tryDecodeModuleUtf8(bytes);
  return {
    scriptName,
    format: "javascript",
    contentType: mediaType,
    totalBytes: bytes.byteLength,
    modules: [
      {
        filename: singleIsBinary ? `${scriptName}.bin` : `${scriptName}.js`,
        contentType: mediaType,
        sizeBytes: bytes.byteLength,
        ...(singleDecodedText !== undefined ? { content: singleDecodedText } : {}),
        isBinary: singleDecodedText === undefined,
      },
    ],
  };
}

interface RawMultipartPart {
  readonly name: string;
  readonly filename?: string;
  readonly contentType?: string;
  readonly bytes: Uint8Array;
}

const CRLF_CRLF = new Uint8Array([0x0d, 0x0a, 0x0d, 0x0a]);
const LF_LF = new Uint8Array([0x0a, 0x0a]);

function indexOfBytes(
  haystack: Uint8Array,
  needle: Uint8Array,
  fromIndex = 0,
  endIndex = haystack.length,
): number {
  const bound = Math.min(endIndex, haystack.length);
  const limit = bound - needle.length;
  if (needle.length === 0 || fromIndex > limit) return -1;
  const first = needle[0]!;
  outer: for (let i = Math.max(0, fromIndex); i <= limit; i++) {
    if (haystack[i] !== first) continue;
    for (let j = 1; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

type MultipartLineEnding = "crlf" | "lf";

function findMultipartBoundary(
  bytes: Uint8Array,
  dashBoundary: Uint8Array,
  fromIndex: number,
  lineEnding?: MultipartLineEnding,
): {
  readonly bodyEnd: number;
  readonly isClose: boolean;
  readonly nextStart: number;
  readonly lineEnding: MultipartLineEnding;
} | null {
  let pos = fromIndex;
  while (pos <= bytes.length - dashBoundary.length) {
    const idx = indexOfBytes(bytes, dashBoundary, pos);
    if (idx === -1) return null;

    const isCrlf = idx >= 2 && bytes[idx - 2] === 0x0d && bytes[idx - 1] === 0x0a;
    const isLf = idx >= 1 && bytes[idx - 1] === 0x0a;
    let bodyEnd: number;
    let precedingLineEnding: MultipartLineEnding | undefined;
    if (idx === 0) {
      if (lineEnding !== undefined) {
        pos = idx + 1;
        continue;
      }
      bodyEnd = 0;
    } else if (isCrlf && lineEnding !== "lf") {
      bodyEnd = idx - 2;
      precedingLineEnding = "crlf";
    } else if (isLf && lineEnding !== "crlf") {
      bodyEnd = idx - 1;
      precedingLineEnding = "lf";
    } else {
      pos = idx + 1;
      continue;
    }

    let after = idx + dashBoundary.length;
    const isClose =
      after + 1 < bytes.length && bytes[after] === 0x2d && bytes[after + 1] === 0x2d;
    if (isClose) after += 2;
    while (after < bytes.length && (bytes[after] === 0x20 || bytes[after] === 0x09)) after++;
    const effective = lineEnding ?? precedingLineEnding;
    if (isClose && after === bytes.length) {
      return { bodyEnd, isClose: true, nextStart: after, lineEnding: effective ?? "crlf" };
    }
    if (
      effective !== "lf" &&
      after + 1 < bytes.length &&
      bytes[after] === 0x0d &&
      bytes[after + 1] === 0x0a
    ) {
      return { bodyEnd, isClose, nextStart: after + 2, lineEnding: "crlf" };
    }
    if (effective !== "crlf" && after < bytes.length && bytes[after] === 0x0a) {
      return { bodyEnd, isClose, nextStart: after + 1, lineEnding: "lf" };
    }
    pos = idx + 1;
  }
  return null;
}

function parseDispositionHeader(value: string): {
  dispositionType?: string;
  name?: string;
  filename?: string;
} {
  const len = value.length;
  let pos = value.indexOf(";");
  const dispositionType = (pos < 0 ? value : value.slice(0, pos)).trim().toLowerCase();
  if (pos < 0) {
    return dispositionType ? { dispositionType } : {};
  }

  let name: string | undefined;
  let filename: string | undefined;
  let extFilename: string | undefined;

  while (pos < len) {
    // Advance past ';' and optional whitespace.
    pos++;
    while (pos < len && (value[pos] === " " || value[pos] === "\t")) pos++;
    if (pos >= len) break;

    // Read parameter name up to '=' or ';'.
    const keyStart = pos;
    while (pos < len && value[pos] !== "=" && value[pos] !== ";") pos++;
    if (pos >= len || value[pos] === ";") continue;
    const key = value.slice(keyStart, pos).trim().toLowerCase();

    // Advance past '=' and optional whitespace.
    pos++;
    while (pos < len && (value[pos] === " " || value[pos] === "\t")) pos++;

    let paramValue: string;
    if (pos < len && value[pos] === '"') {
      const quoted = parseMimeQuotedString(value, pos);
      if (!quoted) return {};
      paramValue = quoted.value;
      pos = quoted.nextPos;
    } else {
      const valStart = pos;
      while (pos < len && value[pos] !== ";") pos++;
      paramValue = value.slice(valStart, pos).trim();
    }

    if (key === "name" && name === undefined) {
      name = paramValue;
    } else if (key === "filename" && filename === undefined) {
      filename = paramValue;
    } else if (key === "filename*" && extFilename === undefined) {
      const extMatch = /^(?:UTF-8|utf-8)''(.+)$/.exec(paramValue);
      if (extMatch?.[1]) {
        try {
          extFilename = decodeURIComponent(extMatch[1]);
        } catch {
          extFilename = extMatch[1];
        }
      }
    }
  }

  const resolvedFilename = filename ?? extFilename;
  return {
    ...(dispositionType ? { dispositionType } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(resolvedFilename !== undefined ? { filename: resolvedFilename } : {}),
  };
}

/**
 * Lossless RFC 7578 binary multipart/form-data parser.
 * Preserves raw bytes for every part (including filename-less binary parts whose `FormData`
 * parsing in workerd would otherwise decode as lossy UTF-8 text).
 */
function parseMimeQuotedString(
  raw: string,
  startPos: number,
): { readonly value: string; readonly nextPos: number } | null {
  let pos = startPos + 1;
  let value = "";
  let closed = false;
  while (pos < raw.length) {
    const ch = raw[pos]!;
    if (ch === "\\") {
      pos++;
      if (pos >= raw.length) return null;
      const escaped = raw[pos]!;
      if (escaped === "\r" || escaped === "\n") return null;
      value += escaped;
      pos++;
    } else if (ch === '"') {
      closed = true;
      pos++;
      break;
    } else if (ch === "\r" || ch === "\n") {
      return null;
    } else {
      value += ch;
      pos++;
    }
  }
  if (!closed) return null;
  while (pos < raw.length && (raw[pos] === " " || raw[pos] === "\t")) pos++;
  if (pos < raw.length && raw[pos] !== ";") return null;
  return { value, nextPos: pos };
}

const RFC2046_BOUNDARY_CHARS = /^[0-9A-Za-z'()+_,\-./:=? ]+$/;
const HTTP_TOKEN_CHARS = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

function isValidMultipartBoundary(boundary: string, wasQuoted: boolean): boolean {
  if (boundary.length === 0 || boundary.length > 70) return false;
  if (boundary.endsWith(" ")) return false;
  if (!wasQuoted && boundary.includes(" ")) return false;
  return RFC2046_BOUNDARY_CHARS.test(boundary);
}

function extractMultipartBoundary(rawContentType: string | null): string | null {
  if (!rawContentType) return null;
  const semiIdx = rawContentType.indexOf(";");
  if (semiIdx < 0) return null;

  let pos = semiIdx;
  const len = rawContentType.length;
  let foundBoundary: string | null = null;

  while (pos < len) {
    // Advance past ';' and optional whitespace (SP / HTAB).
    pos++;
    while (pos < len && (rawContentType[pos] === " " || rawContentType[pos] === "\t")) pos++;
    if (pos >= len) break;

    const keyStart = pos;
    while (pos < len && rawContentType[pos] !== "=" && rawContentType[pos] !== ";") pos++;
    if (pos >= len || rawContentType[pos] !== "=") return null;
    const key = rawContentType.slice(keyStart, pos).trim().toLowerCase();
    if (!HTTP_TOKEN_CHARS.test(key)) return null;

    pos++;
    while (pos < len && (rawContentType[pos] === " " || rawContentType[pos] === "\t")) pos++;
    if (pos >= len || rawContentType[pos] === ";") return null;

    let value: string;
    let wasQuoted = false;
    if (rawContentType[pos] === '"') {
      const quoted = parseMimeQuotedString(rawContentType, pos);
      if (!quoted) return null;
      wasQuoted = true;
      value = quoted.value;
      pos = quoted.nextPos;
    } else {
      const valStart = pos;
      while (pos < len && rawContentType[pos] !== ";") pos++;
      value = rawContentType.slice(valStart, pos).trim();
      if (!HTTP_TOKEN_CHARS.test(value)) return null;
    }

    if (key === "boundary") {
      if (foundBoundary !== null) return null;
      if (!isValidMultipartBoundary(value, wasQuoted)) return null;
      foundBoundary = value;
    }
  }

  return foundBoundary;
}

function parseRawMultipartFormData(
  bytes: Uint8Array,
  rawContentType: string,
): RawMultipartPart[] | null {
  const boundary = extractMultipartBoundary(rawContentType);
  if (!boundary) return null;

  const dashBoundary = new TextEncoder().encode(`--${boundary}`);
  let marker = findMultipartBoundary(bytes, dashBoundary, 0);
  if (!marker || marker.isClose) return null;

  const framing = marker.lineEnding;
  const headerSep = framing === "crlf" ? CRLF_CRLF : LF_LF;
  const headerLineSplit = framing === "crlf" ? "\r\n" : "\n";
  const headerDecoder = new TextDecoder();
  const parts: RawMultipartPart[] = [];
  while (marker && !marker.isClose) {
    const partStart = marker.nextStart;
    const nextMarker = findMultipartBoundary(bytes, dashBoundary, partStart, framing);
    if (!nextMarker) return null;

    const headerEnd = indexOfBytes(bytes, headerSep, partStart, nextMarker.bodyEnd);
    if (headerEnd === -1) return null;
    const bodyStart = headerEnd + headerSep.length;

    const headerText = headerDecoder
      .decode(bytes.subarray(partStart, headerEnd))
      .replace(framing === "crlf" ? /\r\n(?=[ \t])/g : /\n(?=[ \t])/g, "");
    let dispositionCount = 0;
    let dispositionType: string | undefined;
    let name: string | undefined;
    let filename: string | undefined;
    let contentType: string | undefined;
    for (const line of headerText.split(headerLineSplit)) {
      const colonIdx = line.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const val = line.slice(colonIdx + 1).trim();
      if (key === "content-disposition") {
        dispositionCount++;
        const parsed = parseDispositionHeader(val);
        dispositionType = parsed.dispositionType;
        name = parsed.name;
        filename = parsed.filename;
      } else if (key === "content-type") {
        contentType = val;
      }
    }
    if (dispositionCount !== 1 || dispositionType !== "form-data" || !name) return null;

    parts.push({
      name,
      ...(filename !== undefined ? { filename } : {}),
      ...(contentType !== undefined ? { contentType } : {}),
      bytes: bytes.subarray(bodyStart, nextMarker.bodyEnd),
    });
    marker = nextMarker;
  }

  return parts.length > 0 ? parts : null;
}
export function decodeWorkerModuleBytes(
  filename: string,
  rawContentType: string | undefined,
  bytes: Uint8Array,
): WorkerScriptContentModule {
  const partContentType =
    normalizeMediaType(rawContentType ?? null) || inferContentTypeFromFilename(filename);
  const binary = isBinaryBlobPart(filename, partContentType, DOWNLOAD_BLOB_SPEC.download!);
  const decodedText = binary ? undefined : tryDecodeModuleUtf8(bytes);
  if (decodedText === undefined) {
    return {
      filename,
      contentType: partContentType,
      sizeBytes: bytes.byteLength,
      isBinary: true,
    };
  }
  return {
    filename,
    contentType: partContentType,
    sizeBytes: bytes.byteLength,
    content: decodedText,
    isBinary: false,
  };
}

const isSourceMapModule = (name: string, ct: string) => ct === "application/source-map" || name.toLowerCase().endsWith(".map");

/** Returns true when an inlined source map consumed inline budget that caused a later non-map text module to be omitted even though it would fit without source maps. */
export function hasSourcemapCrowdedOutSource(modules: readonly unknown[] | undefined, omittedPrefix: string): boolean {
  if (!Array.isArray(modules)) return false;
  let hasInlinedMap = false, inlinedSourceBytes = 0;
  for (const entry of modules) {
    const mod = entry as Record<string, unknown> | null | undefined;
    if (!mod || typeof mod !== "object" || typeof mod["name"] !== "string" || mod["name"].length === 0 || typeof mod["content_base64"] !== "string") continue;
    const ct = normalizeMediaType(typeof mod["content_type"] === "string" ? mod["content_type"] : null) || inferContentTypeFromFilename(mod["name"]);
    if (isBinaryBlobPart(mod["name"], ct, DOWNLOAD_BLOB_SPEC.download!)) continue;
    const isMap = isSourceMapModule(mod["name"], ct), b64 = mod["content_base64"];
    if (b64.startsWith(omittedPrefix)) {
      const rest = b64.slice(omittedPrefix.length);
      if (!isMap && /^\d+$/.test(rest) && hasInlinedMap && inlinedSourceBytes + Number(rest) <= MAX_SCRIPT_CONTENT_BYTES) return true;
      continue;
    }
    if (isMap) hasInlinedMap = true;
    else { let chars = 0; for (let i = 0; i < b64.length; i++) { const c = b64.charCodeAt(i); if (c > 0x20 && c !== 0x3d) chars++; } inlinedSourceBytes += Math.floor((chars * 3) / 4); }
  }
  return false;
}

/** Decodes `GET .../versions/{version_id}?include=modules` base64 modules into `WorkerScriptContent`, marking binary parts `isBinary: true` and omitting text parts past `MAX_SCRIPT_CONTENT_BYTES` (`contentOmitted: true`). */
export function parseVersionModulesContent(params: {
  scriptName: string; versionId: string; mainModule?: string;
  modules?: readonly unknown[]; omittedPrefix?: string;
}): WorkerScriptContent {
  const mainModule = typeof params.mainModule === "string" && params.mainModule.trim().length > 0 ? params.mainModule : undefined;
  if (params.modules !== undefined && !Array.isArray(params.modules)) throw new Error("Cloudflare returned a malformed Worker version module list.");
  const rawModules = params.modules ?? [];
  if (rawModules.length === 0) {
    if (mainModule) throw new Error("Cloudflare returned a Worker version without its entrypoint module.");
    return { scriptName: params.scriptName, versionId: params.versionId, format: "empty", totalBytes: 0, modules: [] };
  }
  const validatedModules: Array<{ name: string; content_type?: string; content_base64: string }> = [];
  for (const entry of rawModules) {
    const mod = entry as Record<string, unknown> | null | undefined;
    if (!mod || typeof mod !== "object" || typeof mod["name"] !== "string" || mod["name"].length === 0 || typeof mod["content_base64"] !== "string" || (mod["content_type"] !== undefined && typeof mod["content_type"] !== "string")) {
      throw new Error("Cloudflare returned a malformed Worker version module entry.");
    }
    validatedModules.push({ name: mod["name"], content_base64: mod["content_base64"], ...(mod["content_type"] !== undefined ? { content_type: mod["content_type"] } : {}) });
  }
  if (mainModule && !validatedModules.some((mod) => mod.name === mainModule)) throw new Error("Cloudflare returned a Worker version without its entrypoint module.");
  let totalBytes = 0, inlineBytes = 0;
  const modules: WorkerScriptContentModule[] = [];
  const ordered = validatedModules.map((mod, idx) => ({ mod, idx, contentType: normalizeMediaType(mod.content_type ?? null) || inferContentTypeFromFilename(mod.name) })).toSorted((a, b) => Number(isSourceMapModule(a.mod.name, a.contentType)) - Number(isSourceMapModule(b.mod.name, b.contentType)) || a.idx - b.idx);
  for (const { mod, idx, contentType } of ordered) {
    const knownBinary = isBinaryBlobPart(mod.name, contentType, DOWNLOAD_BLOB_SPEC.download!);
    if (params.omittedPrefix && mod.content_base64.startsWith(params.omittedPrefix)) {
      const rest = mod.content_base64.slice(params.omittedPrefix.length), compactedBinary = rest.startsWith("binary:"), sizeStr = compactedBinary ? rest.slice(7) : rest;
      if (!/^\d+$/.test(sizeStr)) throw new Error(`Module "${mod.name}" has invalid base64 content`);
      const sizeBytes = Number(sizeStr);
      totalBytes += sizeBytes;
      modules[idx] = knownBinary || compactedBinary ? { filename: mod.name, contentType, sizeBytes, isBinary: true } : { filename: mod.name, contentType, sizeBytes, isBinary: false, contentOmitted: true };
      continue;
    }
    const bytes = base64ToUint8Array(mod.content_base64);
    totalBytes += bytes.byteLength;
    if (knownBinary) modules[idx] = { filename: mod.name, contentType, sizeBytes: bytes.byteLength, isBinary: true };
    else {
      const decoded = decodeWorkerModuleBytes(mod.name, contentType, bytes);
      if (decoded.isBinary) modules[idx] = decoded;
      else if (inlineBytes + bytes.byteLength > MAX_SCRIPT_CONTENT_BYTES) modules[idx] = { filename: mod.name, contentType, sizeBytes: bytes.byteLength, isBinary: false, contentOmitted: true };
      else { inlineBytes += bytes.byteLength; modules[idx] = decoded; }
    }
  }
  return { scriptName: params.scriptName, versionId: params.versionId, ...(mainModule ? { mainModule } : {}), format: "multipart", contentType: "application/json", totalBytes, modules };
}

const EXPLICIT_REFUSAL_KINDS = new Set<string>([
  "missing_permission",
  "authentication_failed",
  "payment_required",
  "resource_not_found",
  "invalid_request",
]);

function cloudflareMutationErrorAdapter(forbiddenMessage?: string): MutationErrorAdapter {
  return {
    extractUpstreamError: (err) => {
      if (err instanceof CloudflareResponseBodyReadError) {
        return {
          httpStatus: err.status,
          agentMessage: err.message,
          explicitRateLimit: err.status === 429,
          explicitRefusal: false,
          confirmedPermissionRefusal: false,
          unconfirmedNotFound: err.status === 404,
          unreadableErrorBody: true,
        };
      }
      if (!(err instanceof CloudflareUpstreamError)) return null;
      const kind = err.classification.kind;
      const explicitRateLimit = kind === "rate_limited";
      const unconfirmedNotFound =
        err.classification.httpStatus === 404 &&
        kind === "resource_not_found" &&
        !isConfirmedNotFound(err.classification, err.explicitEnvelopeFailure);
      const explicitRefusal =
        !explicitRateLimit &&
        !unconfirmedNotFound &&
        (EXPLICIT_REFUSAL_KINDS.has(kind) || err.explicitEnvelopeFailure);
      const confirmedPermissionRefusal = isConfirmedPermissionRefusal(err.classification);
      const routingFailure = err.classification.codes.some((code) =>
        CLOUDFLARE_ROUTING_FAILURE_CODES.has(code),
      );
      return {
        httpStatus: err.classification.httpStatus,
        agentMessage: err.toAgentErrorMessage(),
        explicitRateLimit,
        explicitRefusal,
        confirmedPermissionRefusal,
        interstitialChallenge: err.interstitialChallenge,
        routingFailure,
        unconfirmedNotFound,
      };
    },
    isAuthUnavailable: (err) => err instanceof CloudflareAuthUnavailableError,
    isPreDispatchAbort: (err) => err instanceof CloudflarePreDispatchAbortError,
    isPreDispatchRefusal: (err) => err instanceof CloudflarePreDispatchRequestError,
    ...(forbiddenMessage ? { forbiddenMessage } : {}),
    unknownOutcomeFallbackMessage:
      "Cloudflare may have applied the change; check the live state before submitting again.",
  };
}

/**
 * Classifies errors thrown before a mutating Cloudflare request is sent (for example, pre-flight
 * settings reads). Definitive 4xx refusals (excluding 401/408/429) fail terminally via
 * `ActionApplyError`; auth unavailability, 429 rate limits, 5xx errors, and transient network
 * errors stay retryable since no mutation ran.
 */
export function classifyCloudflarePreDispatchError(
  err: unknown,
  outcomeSpec: GatekeeperExecutionOutcomeSpec = DEFAULT_NON_IDEMPOTENT_OUTCOME_SPEC,
): Error {
  return classifyPreDispatchToActionError(err, outcomeSpec, cloudflareMutationErrorAdapter());
}

/**
 * Runs a mutating Cloudflare API request under `@gadgets/gatekeeper-kit/transport-policy`'s
 * 3-outcome action contract using an explicit compiled `executionOutcome` spec from
 * `CF_OPERATIONS`. Callers must pass the operation's `executionOutcome` explicitly so
 * non-idempotent writes (including `PUT`/`DELETE` secrets, which create and deploy a new Worker
 * version) are never silently retried under an idempotent default.
 */
export async function runCloudflareMutation<T>(
  op: () => Promise<T>,
  options: {
    forbiddenMessage?: string;
    outcomeSpec: GatekeeperExecutionOutcomeSpec;
  },
): Promise<T> {
  return runMutationWithOutcome(
    op,
    options.outcomeSpec,
    cloudflareMutationErrorAdapter(options.forbiddenMessage),
  );
}

export interface PaginatedPageResult<T> {
  readonly items: readonly T[];
  readonly totalPages?: number;
  readonly totalCount?: number;
  readonly perPage?: number;
}
/** Fetches one logical `(page, perPage)` slice, returning the upstream page directly only when pagination metadata proves it matches exact `(page - 1) * perPage` offsets, otherwise walking sequentially from upstream page 1 (halving `per_page` on `body_too_large`). */
export async function fetchPaginatedPageWithBackoff<T>(
  fetchPage: (page: number, perPage: number) => Promise<PaginatedPageResult<T> | null>,
  opts?: { readonly page?: number; readonly perPage?: number; readonly getId?: (item: T) => string | undefined },
): Promise<readonly T[] | null> {
  const page = opts?.page ?? 1, perPage = opts?.perPage ?? 20, targetStart = (page - 1) * perPage, targetEnd = targetStart + perPage;
  let curPerPage = perPage, directRes: PaginatedPageResult<T> | undefined, req = 1;
  {
    let res: PaginatedPageResult<T> | null | undefined;
    try { res = await fetchPage(page, perPage); } catch (err) {
      if (err instanceof CloudflareResponseBodyReadError && err.failureKind === "body_too_large" && perPage > 1) curPerPage = Math.max(1, Math.floor(perPage / 2));
      else throw err;
    }
    if (res === null) return null;
    if (res !== undefined) {
      const rp = res.perPage, tp = res.totalPages, tc = res.totalCount, n = res.items.length;
      if (rp === perPage) {
        if (n === 0) {
          if ((tc !== undefined && tc > targetStart) || (tp !== undefined && tp > 1 && page <= tp)) return null;
          if (page === 1 || (tp !== undefined && page > tp) || (tc !== undefined && tc <= targetStart)) return [];
        } else {
          if ((tc !== undefined && n > tc) || (tp !== undefined && page > tp) || (tp !== undefined && tc !== undefined && tc > tp * perPage) || (tp !== undefined && page === tp && tc !== undefined && targetStart + n < tc)) return null;
          const exactDirect = page === 1
            ? (n === perPage || (n < perPage && ((tp === 1 && (tc === undefined || tc === n)) || (tp === undefined && tc === n))))
            : (tp !== undefined && tc !== undefined && ((page <= tp && tc === tp * perPage && n === perPage) || (page === tp && n <= perPage && targetStart + n === tc)));
          if (exactDirect) {
            let hasDup = false;
            if (opts?.getId) { const ids = new Set<string>(); for (const item of res.items) { const id = opts.getId(item); if (id !== undefined) { if (ids.has(id)) { hasDup = true; break; } ids.add(id); } } }
            if (!hasDup) return res.items;
          }
        }
      }
      directRes = res;
    }
  }
  const collected: T[] = [], seen = new Set<string>(), maxReq = Math.min(Math.max(targetEnd, perPage, 16) + 32, 256);
  let curPage = 1, offset = 0, done = false, knownTotalPages: number | undefined, knownTotalCount: number | undefined;
  while (req < maxReq && collected.length < perPage) {
    let res: PaginatedPageResult<T> | null;
    if (directRes !== undefined && curPerPage === perPage && curPage === page) { res = directRes; directRes = undefined; }
    else {
      req += 1;
      try { res = await fetchPage(curPage, curPerPage); } catch (err) {
        if (err instanceof CloudflareResponseBodyReadError && err.failureKind === "body_too_large" && curPerPage > 1) {
          curPerPage = Math.max(1, Math.floor(curPerPage / 2)); curPage = 1; offset = 0; collected.length = 0; seen.clear(); knownTotalPages = undefined; knownTotalCount = undefined;
          continue;
        }
        throw err;
      }
    }
    if (res === null) return null;
    if (res.totalPages !== undefined) knownTotalPages = res.totalPages;
    if (res.totalCount !== undefined) knownTotalCount = res.totalCount;
    if (res.items.length === 0) {
      if ((knownTotalCount !== undefined && knownTotalCount > offset) || (knownTotalPages !== undefined && knownTotalPages > 1 && curPage <= knownTotalPages)) return null;
      done = true; break;
    }
    let added = 0;
    for (const item of res.items) {
      const id = opts?.getId?.(item);
      if (id !== undefined) { if (seen.has(id)) continue; seen.add(id); }
      if (offset >= targetStart && collected.length < perPage) collected.push(item);
      offset += 1; added += 1;
    }
    if (opts?.getId && curPage > 1 && added === 0) return null;
    if (knownTotalPages !== undefined && curPage >= knownTotalPages && knownTotalCount !== undefined && offset < knownTotalCount) return null;
    const isEnd = (knownTotalPages !== undefined && curPage >= knownTotalPages) || (knownTotalCount !== undefined && offset >= knownTotalCount);
    if (collected.length >= perPage || isEnd) { done = true; break; }
    curPage += 1;
  }
  if (!done && collected.length < perPage) throw new Error(`Cloudflare paginated request for page ${page} (per_page=${perPage}) exhausted the ${maxReq}-request stitching budget before completing the page; retry with a smaller perPage.`);
  return collected;
}

export type { ActionOutcomeUnknownError };

/** Whether `has_assets: false` covers `latestId`. A version that omits `assets` may still serve them, and the per-script flag proves nothing during a split, before deploy, or if the deployment changed around the read. */
export async function confirmsNoAssets(host: { readonly accountId: string; readonly scriptName: string; readonly getToken: CloudflareTokenProvider }, latestId: string | null, readActive: () => Promise<WorkersDeployment | undefined>, token = host.getToken): Promise<boolean> {
  const active = await readActive(), bound = { account_id: host.accountId }, client = scopeTo(createCloudflareClient(token, { slice: WORKER_READ_ONLY_SLICE, boundValues: bound }), { "/accounts/{account_id}": bound });
  if (!active?.id || active.versions.length !== 1 || active.versions[0]?.percentage !== 100 || active.versions[0].version_id !== latestId) return false;
  return (await client.get("/accounts/{account_id}/workers/scripts")).data.result?.find((script) => script.id === host.scriptName)?.has_assets === false && (await readActive())?.id === active.id;
}
