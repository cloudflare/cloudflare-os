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
import { GLOBAL_SUBRESOURCE_ID, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type {
  GatekeeperExecutionOutcomeSpec,
  SliceMetadataSpec,
} from "@gadgets/gatekeeper-kit/policy";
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
  createCloudflareClient,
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
} from "./cloudflare-client.js";
import { CF_OPERATIONS, CF_SLICES } from "./metadata/generated/cf-catalog.js";
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareUpstreamError,
  classifyCloudflareUpstreamError,
  sanitizeCloudflareApiPathForError,
} from "./metadata/remediation.js";
import { VENDOR_ID } from "./vendor.js";

/** Decoded module entry returned by Worker script download parsers. */
export interface WorkerScriptContentModule {
  /** Module filename or form part name (for example, `"index.js"` or `"helper.mjs"`). */
  filename: string;
  /** Normalized media type for this module (for example, `"application/javascript+module"`). */
  contentType: string;
  /** Byte length of this module. */
  sizeBytes: number;
  /** UTF-8 source text; omitted when `isBinary` is `true` or when `contentOmitted` is `true`. */
  content?: string;
  /** True when the module is binary (for example, WebAssembly) and `content` is omitted. */
  isBinary: boolean;
  /** True when a text module's `content` was omitted because inline source output exceeded the inspection cap. */
  contentOmitted?: boolean;
}

/** Decoded Worker script source content returned by download parsers. */
export interface WorkerScriptContent {
  /** Worker script name. */
  scriptName: string;
  /** Immutable version identifier for live reads, or staged version handle for pending uploads, when available. */
  versionId?: string;
  /** Entrypoint module filename when reported by version metadata. */
  mainModule?: string;
  /**
   * Decoded source representation: `"multipart"` for multi-module bundles (including JSON
   * version-module payloads), `"javascript"` for single-file script downloads, or `"empty"` when
   * the response contains no source modules (which does not imply the Worker has no versions
   * or is undeployed).
   */
  format: "multipart" | "javascript" | "empty";
  /**
   * Normalized top-level response media type without parameters (for example,
   * `"multipart/form-data"`, `"application/json"`, or `"application/javascript"`); omitted when
   * `format` is `"empty"`.
   */
  contentType?: string;
  /** Total downloaded payload size in bytes. */
  totalBytes: number;
  /** Individual modules or single-file script entry extracted from the download. */
  modules: WorkerScriptContentModule[];
}

export { base64ToUint8Array, uint8ArrayToBase64 };
export {
  CF_API_BASE,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
  type AccessTokenOptions,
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
const ALLOWED_WORKER_UPLOAD_MODULE_MEDIA_TYPES: ReadonlySet<string> = new Set([
  "application/javascript+module",
  "application/javascript",
  "text/javascript",
  "application/source-map",
  "text/plain",
  "application/wasm",
  "application/octet-stream",
]);
export const DEFAULT_NON_IDEMPOTENT_OUTCOME_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]
    .executionOutcome!;
const DEFAULT_SCRIPT_FETCH_TIMEOUT_MS = DOWNLOAD_BLOB_SPEC.timeoutMs;
const CANONICAL_ACCOUNT_ID_PATTERN = /^[a-f\d]{32}$/;
const WORKER_VERSION_PATH =
  "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}";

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
      throw new ActionApplyError(
        `Unsupported Cloudflare Worker module content type "${part.contentType}" for "${filename}".`,
      );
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
  const result = validated.parsed["result"];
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
    slice: CF_SLICES["worker-script"],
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
      slice: CF_SLICES["worker-script"],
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

/**
 * Decodes `GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules`
 * base64 modules into `WorkerScriptContent`, enforcing `MAX_SCRIPT_CONTENT_BYTES` across all modules.
 */
export function parseVersionModulesContent(params: {
  scriptName: string;
  versionId: string;
  mainModule?: string;
  modules?: ReadonlyArray<{
    name: string;
    content_type?: string;
    content_base64: string;
  }>;
}): WorkerScriptContent {
  const mainModule =
    typeof params.mainModule === "string" && params.mainModule.trim().length > 0
      ? params.mainModule
      : undefined;
  if (params.modules !== undefined && !Array.isArray(params.modules)) {
    throw new Error("Cloudflare returned a malformed Worker version module list.");
  }
  const rawModules = params.modules ?? [];
  if (rawModules.length === 0) {
    if (mainModule) {
      throw new Error("Cloudflare returned a Worker version without its entrypoint module.");
    }
    return {
      scriptName: params.scriptName,
      versionId: params.versionId,
      format: "empty",
      totalBytes: 0,
      modules: [],
    };
  }
  for (const mod of rawModules) {
    if (
      !mod ||
      typeof mod !== "object" ||
      typeof mod.name !== "string" ||
      mod.name.length === 0 ||
      typeof mod.content_base64 !== "string" ||
      (mod.content_type !== undefined && typeof mod.content_type !== "string")
    ) {
      throw new Error("Cloudflare returned a malformed Worker version module entry.");
    }
  }
  if (mainModule && !rawModules.some((mod) => mod.name === mainModule)) {
    throw new Error("Cloudflare returned a Worker version without its entrypoint module.");
  }
  let totalBytes = 0;
  const modules: WorkerScriptContentModule[] = [];
  for (const mod of rawModules) {
    const estimatedBytes = Math.floor((mod.content_base64.length * 3) / 4);
    if (totalBytes + estimatedBytes > MAX_SCRIPT_CONTENT_BYTES + 4) {
      throw new Error(
        `Cloudflare Worker script content exceeded ${MAX_SCRIPT_CONTENT_BYTES} byte limit.`,
      );
    }
    const bytes = base64ToUint8Array(mod.content_base64);
    totalBytes += bytes.byteLength;
    if (totalBytes > MAX_SCRIPT_CONTENT_BYTES) {
      throw new Error(
        `Cloudflare Worker script content exceeded ${MAX_SCRIPT_CONTENT_BYTES} byte limit.`,
      );
    }
    modules.push(decodeWorkerModuleBytes(mod.name, mod.content_type, bytes));
  }
  return {
    scriptName: params.scriptName,
    versionId: params.versionId,
    ...(mainModule ? { mainModule } : {}),
    format: "multipart",
    contentType: "application/json",
    totalBytes,
    modules,
  };
}

export type ParsedCloudflareProbeTarget =
  | { readonly kind: "account"; readonly accountId: string }
  | { readonly kind: "worker"; readonly accountId: string; readonly workerId: string }
  | { readonly kind: "worker-content"; readonly accountId: string; readonly workerId: string };

/**
 * Strict parser for Cloudflare subresource IDs accepted by `probeCloudflareSubresourceAccess`.
 * Rejects `GLOBAL_SUBRESOURCE_ID`, namespaced IDs, extra segments, and any unknown or
 * malformed fragment.
 */
export function parseCloudflareProbeTarget(
  subresourceId: string,
): ParsedCloudflareProbeTarget | null {
  if (subresourceId === GLOBAL_SUBRESOURCE_ID) return null;
  let parsed: ReturnType<typeof parseSubresourceId>;
  try {
    parsed = parseSubresourceId(subresourceId);
  } catch {
    return null;
  }
  if (parsed.namespace !== undefined) return null;
  const [first, second, ...rest] = parsed.fragments;
  if (rest.length > 0 || !first || first.name !== "account") return null;
  if (!CANONICAL_ACCOUNT_ID_PATTERN.test(first.id)) return null;
  if (!second) return { kind: "account", accountId: first.id };
  if (second.name === "worker") {
    return { kind: "worker", accountId: first.id, workerId: second.id };
  }
  if (second.name === "worker-content") {
    return { kind: "worker-content", accountId: first.id, workerId: second.id };
  }
  return null;
}

/**
 * Probes whether a collaborator's token can read a single canonical Cloudflare subresource:
 * - `account/<accountId>` -> `GET /accounts/{account_id}`
 * - `account/<accountId>/worker/<workerId>` -> verifies the Worker exists and its immutable
 *   `result.id` matches `<workerId>` via `GET /accounts/{account_id}/workers/workers/{worker_id}`
 * - `account/<accountId>/worker-content/<workerId>` -> requires a source-capable OAuth scope
 *   (`workers-scripts.content_read`, `workers-scripts.read`, `workers-scripts.write`,
 *   `workers-scripts.edit`, or `workers-scripts.admin`, explicitly rejecting metadata-only
 *   grants), verifies immutable Worker identity via
 *   `GET /accounts/{account_id}/workers/workers/{worker_id}`, and verifies latest-version access
 *   on the same immutable Worker ID via
 *   `GET /accounts/{account_id}/workers/workers/{worker_id}/versions/latest` (without fetching
 *   unbounded module payloads).
 *
 * Pins a single access token across the entire probe: if a 401 refresh or concurrent OAuth
 * refresh rotates the token mid-probe, the probe discards the stale verdict and restarts under
 * the new token (or fails closed if the token keeps rotating or the grant changes).
 *
 * Returns `true` on valid 2xx, `false` on 403/404, confirmed 401 permission refusal, mismatched
 * immutable Worker ID, dead/disconnected grant, or unrecognized subresource, and THROWS on
 * post-refresh 401, unexpected 2xx payloads, or 5xx/transport errors so `verifyObserverAccess`
 * always fails closed on indeterminate failures.
 */
class ProbeTokenRotatedError extends Error {}

const WORKER_CONTENT_READ_OAUTH_SCOPES: ReadonlySet<string> = new Set([
  "workers-scripts.content_read",
  "workers-scripts.read",
  "workers-scripts.write",
  "workers-scripts.edit",
  "workers-scripts.admin",
]);

/**
 * Whether the granted Cloudflare OAuth scopes include a scope authorized to read Worker script
 * source content (explicitly excluding `workers-scripts.metadata_read` and `workers-tail.read`).
 */
export function hasWorkerContentReadOAuthScope(
  scopes: readonly string[] | undefined,
): boolean {
  if (!scopes || scopes.length === 0) return false;
  return scopes.some((scope) => WORKER_CONTENT_READ_OAUTH_SCOPES.has(scope));
}

/** Options for `probeCloudflareSubresourceAccess`. */
export interface ProbeCloudflareSubresourceAccessOptions {
  /**
   * Grant-generation accessor (such as `UserAccount.#grantGeneration`).
   * Mandatory when passing a refreshable token getter so a reconnect cannot span across
   * a 401 refresh or multi-request probe; if the generation changes before, during, or
   * after the probe, `probeCloudflareSubresourceAccess` throws `CloudflareGrantChangedError`
   * so an old grant's response can never authorize or poison a reconnected session.
   */
  readonly getGrantGeneration: () => number | string;
  /**
   * Granted Cloudflare OAuth scopes for static-token `worker-content` probes.
   * `GET /versions/latest` accepts `workers-scripts.metadata_read` in OpenAPI while Worker source
   * downloads require a content-read scope (`workers-scripts.content_read`, `workers-scripts.read`,
   * `workers-scripts.write`, `workers-scripts.edit`, or `workers-scripts.admin`).
   * Fails closed (`false`) when omitted or metadata-only.
   */
  readonly grantedScopes?: readonly string[];
  /**
   * Live reader for the current connection's granted OAuth scopes.
   * Required for `worker-content` probes when `tokenOrGetter` is a refreshable getter so
   * mid-probe scope narrowing on token refresh is enforced before returning `true`.
   */
  readonly getGrantedScopes?: () => readonly string[] | undefined;
}

/**
 * Thrown by `probeCloudflareSubresourceAccess` when the Cloudflare grant changes (reconnected or
 * disconnected) while an observer probe is in flight.
 */
export class CloudflareGrantChangedError extends Error {
  constructor(
    message = "This Cloudflare connection was reconnected while its access was being checked.",
  ) {
    super(message);
    this.name = "CloudflareGrantChangedError";
  }
}

export async function probeCloudflareSubresourceAccess(
  token: string,
  subresourceId: string,
  options?: Partial<ProbeCloudflareSubresourceAccessOptions>,
): Promise<boolean>;
export async function probeCloudflareSubresourceAccess(
  tokenGetter: (options?: AccessTokenOptions) => Promise<string | null>,
  subresourceId: string,
  options: ProbeCloudflareSubresourceAccessOptions,
): Promise<boolean>;
export async function probeCloudflareSubresourceAccess(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string | null>),
  subresourceId: string,
  options?: Partial<ProbeCloudflareSubresourceAccessOptions>,
): Promise<boolean> {
  const getGrantGeneration = options?.getGrantGeneration;
  if (typeof tokenOrGetter === "function" && typeof getGrantGeneration !== "function") {
    throw new TypeError(
      "probeCloudflareSubresourceAccess requires options.getGrantGeneration when given a refreshable token getter.",
    );
  }
  const target = parseCloudflareProbeTarget(subresourceId);
  if (!target) return false;
  if (
    target.kind === "worker-content" &&
    typeof tokenOrGetter === "function" &&
    typeof options?.getGrantedScopes !== "function"
  ) {
    throw new TypeError(
      "probeCloudflareSubresourceAccess requires options.getGrantedScopes for worker-content probes when given a refreshable token getter.",
    );
  }
  const initialGeneration = getGrantGeneration?.();
  const assertSameGrant = (): void => {
    if (getGrantGeneration && getGrantGeneration() !== initialGeneration) {
      throw new CloudflareGrantChangedError();
    }
  };
  const hasRequiredContentScope = (): boolean => {
    if (target.kind !== "worker-content") return true;
    const scopes =
      typeof options?.getGrantedScopes === "function"
        ? options.getGrantedScopes()
        : options?.grantedScopes;
    return hasWorkerContentReadOAuthScope(scopes);
  };
  const probeRouteTemplate =
    target.kind === "account"
      ? "/accounts/{account_id}"
      : target.kind === "worker"
        ? "/accounts/{account_id}/workers/workers/{worker_id}"
        : WORKER_VERSION_PATH;

  const runProbeWithToken = async (
    attemptTokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>),
  ): Promise<boolean> => {
    const sliceScope =
      target.kind === "worker" || target.kind === "worker-content"
        ? { slice: CF_SLICES["worker-script"], boundValues: { account_id: target.accountId } }
        : undefined;
    const client = createCloudflareClient(attemptTokenOrGetter, sliceScope, {
      suppressNotFoundWarn: true,
    });
    if (target.kind === "account") {
      const accountResp = await client.get("/accounts/{account_id}", {
        path: { account_id: target.accountId },
      });
      const account = accountResp.data.result;
      const verifiedAccountId =
        typeof account?.id === "string" && account.id.length > 0 ? account.id : undefined;
      assertSameGrant();
      if (!verifiedAccountId) {
        throw new Error(
          "Indeterminate Cloudflare account probe response: missing account id",
        );
      }
      return verifiedAccountId === target.accountId;
    }

    if (target.kind === "worker" || target.kind === "worker-content") {
      // Step 1: Verify the Worker exists and that its immutable `result.id` matches the recorded
      // subresource Worker ID (rejecting mutable script names or replaced Workers).
      const workerResp = await client.get("/accounts/{account_id}/workers/workers/{worker_id}", {
        path: { account_id: target.accountId, worker_id: target.workerId },
      });
      const worker = workerResp.data.result;
      const verifiedId =
        typeof worker?.id === "string" && worker.id.length > 0 ? worker.id : undefined;
      assertSameGrant();
      if (!verifiedId) {
        throw new Error(
          "Indeterminate Cloudflare worker probe response: missing worker id",
        );
      }
      if (verifiedId !== target.workerId) {
        return false;
      }
      if (target.kind === "worker") {
        return true;
      }

      // Step 2 (worker-content): Verify content-read permission on the SAME immutable Worker ID
      // via `GET /accounts/{account_id}/workers/workers/{worker_id}/versions/latest` without
      // fetching modules (excludes metadata-only roles at the operation level and stays bounded).
      const versionResp = await client.get(
        "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
        {
          path: {
            account_id: target.accountId,
            worker_id: target.workerId,
            version_id: "latest",
          },
        },
      );
      assertSameGrant();
      const version = versionResp.data.result as { readonly id?: unknown } | undefined;
      const versionId =
        typeof version?.id === "string" && version.id.length > 0 ? version.id : undefined;
      if (!versionId) {
        throw new Error(
          "Indeterminate Cloudflare worker-content probe response: missing version id",
        );
      }
      return hasRequiredContentScope();
    }

    return false;
  };

  const classifyProbeError = (err: unknown): boolean => {
    if (err instanceof CloudflareGrantChangedError) throw err;
    assertSameGrant();
    if (err instanceof CloudflareUpstreamError) {
      const { kind, observerIndeterminate } = err.classification;
      if (
        err.explicitEnvelopeFailure &&
        !observerIndeterminate &&
        (kind === "missing_permission" || kind === "resource_not_found")
      ) {
        assertSameGrant();
        return false;
      }
      logger.warn("Indeterminate Cloudflare collaborator probe error", {
        event: "cloudflare.observer.probe.indeterminate",
        path: err.path ?? probeRouteTemplate,
        ...err.toSafeTelemetry(),
      });
    }
    throw new Error(
      `Indeterminate Cloudflare observer probe error (${target.kind} ${probeRouteTemplate})`,
      { cause: err },
    );
  };

  if (typeof tokenOrGetter === "string") {
    if (!hasRequiredContentScope()) return false;
    try {
      return await runProbeWithToken(tokenOrGetter);
    } catch (err) {
      return classifyProbeError(err);
    }
  }

  let refreshedOn401 = false;
  let restartedForConcurrentRotation = false;
  assertSameGrant();
  if (!hasRequiredContentScope()) return false;
  let activeToken = await tokenOrGetter({ forceRefresh: false });
  assertSameGrant();
  if (!activeToken || !hasRequiredContentScope()) return false;

  for (let attempt = 0; attempt < 3; attempt++) {
    assertSameGrant();
    if (!hasRequiredContentScope()) return false;
    let rotatedOn401 = false;
    let nextTokenAfter401: string | null = null;
    const attemptTokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>) =
      refreshedOn401
        ? activeToken
        : async (tokenOpts?: AccessTokenOptions): Promise<string> => {
            assertSameGrant();
            if (!tokenOpts?.forceRefresh) {
              return activeToken!;
            }
            const refreshed = await tokenOrGetter(tokenOpts);
            assertSameGrant();
            rotatedOn401 = true;
            nextTokenAfter401 = refreshed;
            // Abort the in-flight probe so the outer loop restarts every step from Step 1
            // under the refreshed token instead of mixing pre-refresh and post-refresh responses.
            throw new ProbeTokenRotatedError();
          };

    let verdict: boolean;
    try {
      verdict = await runProbeWithToken(attemptTokenOrGetter);
    } catch (err) {
      if (err instanceof CloudflareGrantChangedError) throw err;
      assertSameGrant();
      if (rotatedOn401 || err instanceof ProbeTokenRotatedError) {
        if (!nextTokenAfter401) {
          return false;
        }
        refreshedOn401 = true;
        activeToken = nextTokenAfter401;
        continue;
      }
      verdict = classifyProbeError(err);
    }

    // Post-probe token fence: if a normal OAuth refresh rotated the access token while this
    // probe was in flight, discard the pre-rotation verdict and re-run under the current token.
    assertSameGrant();
    const postToken = await tokenOrGetter({ forceRefresh: false });
    assertSameGrant();
    if (!postToken) return false;
    if (postToken !== activeToken) {
      if (!restartedForConcurrentRotation) {
        restartedForConcurrentRotation = true;
        activeToken = postToken;
        continue;
      }
      throw new Error(
        `Cloudflare credentials changed while checking subresource access (${target.kind} ${probeRouteTemplate})`,
      );
    }
    if (!hasRequiredContentScope()) return false;
    return verdict;
  }

  throw new Error(
    `Cloudflare credentials changed while checking subresource access (${target.kind} ${probeRouteTemplate})`,
  );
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

export type { ActionOutcomeUnknownError };
