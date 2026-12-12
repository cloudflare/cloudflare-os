// Shared Cloudflare Platform REST client and observer resource probes.
// Every HTTP failure and `success: false` envelope flows through `classifyCloudflareUpstreamError`
// so raw upstream messages are never leaked to agents or logs.

import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import {
  ResponseTooLargeError,
  readBytesCapped,
  readTextCapped,
} from "@gadgets/gatekeeper-kit/response-body";
import { GLOBAL_SUBRESOURCE_ID, parseSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";
import type {
  GatekeeperExecutionOutcomeSpec,
  SliceMetadataSpec,
} from "./metadata/overlay-policy.js";
import {
  base64ToUint8Array,
  classifyPreDispatchToActionError,
  inferContentTypeFromFilename,
  isBinaryBlobPart,
  normalizeMediaType,
  previewTextForApproval,
  runMutationWithOutcome,
  uint8ArrayToBase64,
  type MutationErrorAdapter,
} from "./transport-policy.js";
import { VENDOR_ID } from "./vendor.js";
import { obsContext } from "./observability.js";
import {
  CF_API_BASE,
  CF_API_TIMEOUT_MS,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
  createCloudflareClient,
  isConfirmedPermissionRefusal,
  type AccessTokenOptions,
} from "./cloudflare-client.js";
import {
  CloudflareUpstreamError,
  classifyCloudflareUpstreamError,
} from "./metadata/remediation.js";
import { CF_OPERATIONS, CF_SLICES } from "./metadata/generated/cf-catalog.js";
import type { WorkerScriptContent, WorkerScriptContentModule } from "./worker-script-types.js";

export { base64ToUint8Array, previewTextForApproval, uint8ArrayToBase64 };
export {
  CF_API_BASE,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  MAX_VERSION_MODULES_RESPONSE_BYTES,
  type AccessTokenOptions,
};

const UPLOAD_BLOB_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!
    .blobTransport!;
const DOWNLOAD_BLOB_SPEC =
  CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}"]!.blobTransport!;
const DEFAULT_NON_IDEMPOTENT_OUTCOME_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!
    .executionOutcome!;
const DEFAULT_SCRIPT_FETCH_TIMEOUT_MS = DOWNLOAD_BLOB_SPEC.timeoutMs;
const CANONICAL_ACCOUNT_ID_PATTERN = /^[a-f\d]{32}$/;
const CANONICAL_WORKER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,62}$/i;

/**
 * Inspects an HTTP 401 response before refreshing/retrying. When Cloudflare returned a
 * documented exact-code permission refusal (such as code 10023 or 9109), throws the
 * classified `CloudflareUpstreamError` immediately instead of retrying the request.
 */
async function throwIfConfirmed401Refusal(params: {
  readonly resp: Response;
  readonly method: string;
  readonly path: string;
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly logMessage: string;
}): Promise<void> {
  let body: unknown;
  try {
    const text = await readTextCapped(params.resp);
    if (text) body = JSON.parse(text);
  } catch {
    await params.resp.body?.cancel().catch(() => {});
    body = undefined;
  }
  const classification = classifyCloudflareUpstreamError({
    status: params.resp.status,
    method: params.method,
    path: params.path,
    slice: params.slice,
    boundValues: params.boundValues,
    body,
    retryAfterHeader: params.resp.headers.get("Retry-After"),
  });
  if (isConfirmedPermissionRefusal(classification)) {
    const err = new CloudflareUpstreamError(params.method, params.path, classification);
    logger.warn(params.logMessage, {
      event: "cloudflare.api.error",
      ...err.toSafeTelemetry(),
    });
    throw err;
  }
}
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
    throw new CloudflareAuthUnavailableError(
      "Cloudflare access token is unavailable before request dispatch.",
      { cause: err },
    );
  }
}

interface CfApiEnvelope<T> {
  success: boolean;
  result?: T;
  result_info?: {
    page?: number;
    per_page?: number;
    total_pages?: number;
    count?: number;
    cursor?: string;
  };
  errors?: Array<{ code?: number; message?: string; error_chain?: unknown }>;
}

export type ReplayableCfApiBody =
  | string
  | ArrayBuffer
  | ArrayBufferView
  | Blob
  | FormData
  | URLSearchParams;

export interface CfApiFetchOptions {
  /** Replayable request body or a factory invoked on each attempt (including 401 auth retries). */
  body?: ReplayableCfApiBody | (() => BodyInit);
  headers?: Record<string, string>;
  slice?: SliceMetadataSpec;
  boundValues?: Readonly<Record<string, string>>;
  rawText?: boolean;
  /** Request deadline in milliseconds (defaults to 60s for multipart uploads). */
  timeoutMs?: number;
  /** Optional caller abort signal combined with the request timeout. */
  signal?: AbortSignal;
  /** When true, returns `null` on HTTP 404 instead of throwing `CloudflareUpstreamError`. */
  allowNotFound?: boolean;
}

const DEFAULT_UPLOAD_TIMEOUT_MS = UPLOAD_BLOB_SPEC.timeoutMs;
const CF_API_ORIGIN = new URL(CF_API_BASE).origin;
const CF_API_PREFIX = `${new URL(CF_API_BASE).pathname.replace(/\/$/, "")}/`;

function hasDisallowedApiPathChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || code === 0x3f || code === 0x23 || code === 0x5c) {
      return true;
    }
  }
  return false;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Validates that `path` is a strict relative API path staying under `CF_API_BASE` (`/client/v4/`)
 * with no traversal segments, query/fragment smuggling, backslashes, or whitespace/control chars.
 */
function buildValidatedCfApiUrl(path: string): string {
  if (!path.startsWith("/") || path.startsWith("//")) {
    throw new ActionApplyError("Cloudflare API path must be a relative path starting with '/'.");
  }
  if (hasDisallowedApiPathChar(path)) {
    throw new ActionApplyError(
      "Cloudflare API path must not contain query strings, fragments, backslashes, whitespace, or control characters.",
    );
  }
  const segments = path.slice(1).split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new ActionApplyError("Cloudflare API path must not contain empty or dot segments.");
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new ActionApplyError("Cloudflare API path contains malformed percent-encoding.");
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      hasControlChar(decoded)
    ) {
      throw new ActionApplyError(
        "Cloudflare API path segment contains disallowed traversal or control characters.",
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
      "Cloudflare API path resolved outside the allowed /client/v4/ prefix.",
    );
  }
  return parsed.toString();
}

/**
 * Performs an authenticated Cloudflare REST v4 call returning `result` from a standard envelope.
 * Throws `CloudflareUpstreamError` on any non-2xx status or `success: false` response, logging
 * only safe numeric error codes and status metadata.
 */
export async function cfApiFetch<T>(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: string,
  path: string,
  init: CfApiFetchOptions & { allowNotFound: true },
): Promise<T | null>;
export async function cfApiFetch<T>(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: string,
  path: string,
  init?: CfApiFetchOptions & { allowNotFound?: false },
): Promise<T>;
export async function cfApiFetch<T>(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: string,
  path: string,
  init?: CfApiFetchOptions,
): Promise<T | null>;
export async function cfApiFetch<T>(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: string,
  path: string,
  init?: CfApiFetchOptions,
): Promise<T | null> {
  const url = buildValidatedCfApiUrl(path);
  if (typeof ReadableStream !== "undefined" && (init?.body as unknown) instanceof ReadableStream) {
    throw new ActionApplyError(
      "Cloudflare request body must be replayable or provided via a body factory for auth retries.",
    );
  }
  const checkPreDispatchAbort = () => {
    if (init?.signal?.aborted) {
      throw new CloudflarePreDispatchAbortError("Cloudflare request was aborted before dispatch.", {
        cause: init.signal.reason,
      });
    }
  };

  const send = async (token: string): Promise<Response> => {
    checkPreDispatchAbort();
    const body = typeof init?.body === "function" ? init.body() : init?.body;
    const headers = new Headers(init?.headers);
    if (body !== undefined && !(body instanceof FormData) && !headers.has("Content-Type")) {
      headers.set("Content-Type", "application/json");
    }
    headers.set("Authorization", `Bearer ${token}`);
    const timeoutSignal = AbortSignal.timeout(init?.timeoutMs ?? DEFAULT_UPLOAD_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    return fetch(url, {
      method,
      headers,
      redirect: "manual",
      signal,
      ...(body !== undefined ? { body } : {}),
    });
  };
  checkPreDispatchAbort();
  const initialToken = await resolvePlatformToken(getToken, { forceRefresh: false });
  let resp = await send(initialToken);
  if (resp.status === 401) {
    await throwIfConfirmed401Refusal({
      resp,
      method,
      path,
      slice: init?.slice,
      boundValues: init?.boundValues,
      logMessage: "Cloudflare platform API request refused with confirmed permission error",
    });
    const refreshedToken = await resolvePlatformToken(getToken, {
      forceRefresh: true,
      staleToken: initialToken,
    });
    resp = await send(refreshedToken);
  }
  if (init?.allowNotFound && resp.status === 404) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }
  if (!resp.ok) {
    let body: unknown;
    try {
      const text = await readTextCapped(resp);
      body = text ? JSON.parse(text) : undefined;
    } catch {
      body = undefined;
    }
    const classification = classifyCloudflareUpstreamError({
      status: resp.status,
      method,
      path,
      slice: init?.slice,
      boundValues: init?.boundValues,
      body,
      retryAfterHeader: resp.headers.get("Retry-After"),
    });
    const err = new CloudflareUpstreamError(method, path, classification);
    logger.warn("Cloudflare platform API request failed", {
      event: "cloudflare.api.error",
      ...err.toSafeTelemetry(),
    });
    throw err;
  }

  if (init?.rawText) {
    return (await readTextCapped(resp)) as T;
  }

  const text = await readTextCapped(resp);
  if (!text.trim()) {
    const classification = classifyCloudflareUpstreamError({
      status: resp.status,
      method,
      path,
      slice: init?.slice,
      boundValues: init?.boundValues,
      body: undefined,
      retryAfterHeader: resp.headers.get("Retry-After"),
    });
    const err = new CloudflareUpstreamError(method, path, classification);
    logger.warn("Cloudflare platform API returned empty body", {
      event: "cloudflare.api.empty_body",
      ...err.toSafeTelemetry(),
    });
    throw err;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    // Never let SyntaxError.message leak raw upstream response snippets.
    const classification = classifyCloudflareUpstreamError({
      status: resp.status,
      method,
      path,
      slice: init?.slice,
      boundValues: init?.boundValues,
      body: undefined,
      retryAfterHeader: resp.headers.get("Retry-After"),
    });
    const err = new CloudflareUpstreamError(method, path, classification);
    logger.warn("Cloudflare platform API returned invalid JSON", {
      event: "cloudflare.api.invalid_json",
      ...err.toSafeTelemetry(),
    });
    throw err;
  }

  const json =
    typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as CfApiEnvelope<T>)
      : undefined;
  if (!json || json.success !== true || json.result === undefined || json.result === null) {
    const classification = classifyCloudflareUpstreamError({
      status: resp.status,
      method,
      path,
      slice: init?.slice,
      boundValues: init?.boundValues,
      body: json,
      retryAfterHeader: resp.headers.get("Retry-After"),
    });
    const err = new CloudflareUpstreamError(method, path, classification, {
      explicitEnvelopeFailure: json !== undefined && json.success === false,
    });
    logger.warn("Cloudflare platform API envelope unsuccessful", {
      event: "cloudflare.api.envelope_error",
      ...err.toSafeTelemetry(),
    });
    throw err;
  }
  return json.result;
}

export const MAX_SCRIPT_CONTENT_BYTES = DOWNLOAD_BLOB_SPEC.maxBytes;
export interface CfApiRawBytesResult {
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

export async function cfApiFetchRawBytes(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: string,
  path: string,
  init: CfApiFetchRawBytesOptions & { allowNotFound: true },
): Promise<CfApiRawBytesResult | null>;
export async function cfApiFetchRawBytes(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: string,
  path: string,
  init?: CfApiFetchRawBytesOptions & { allowNotFound?: false },
): Promise<CfApiRawBytesResult>;
export async function cfApiFetchRawBytes(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: string,
  path: string,
  init?: CfApiFetchRawBytesOptions,
): Promise<CfApiRawBytesResult | null>;
export async function cfApiFetchRawBytes(
  getToken: (options?: AccessTokenOptions) => Promise<string>,
  method: string,
  path: string,
  init?: CfApiFetchRawBytesOptions,
): Promise<CfApiRawBytesResult | null> {
  const url = buildValidatedCfApiUrl(path);
  const maxBytes = init?.maxBytes ?? MAX_SCRIPT_CONTENT_BYTES;
  const checkPreDispatchAbort = () => {
    if (init?.signal?.aborted) {
      throw new CloudflarePreDispatchAbortError("Cloudflare request was aborted before dispatch.", {
        cause: init.signal.reason,
      });
    }
  };

  const send = async (token: string): Promise<Response> => {
    checkPreDispatchAbort();
    const headers = new Headers(init?.headers);
    headers.set("Authorization", `Bearer ${token}`);
    const timeoutSignal = AbortSignal.timeout(init?.timeoutMs ?? DEFAULT_SCRIPT_FETCH_TIMEOUT_MS);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeoutSignal]) : timeoutSignal;
    return fetch(url, {
      method,
      headers,
      redirect: "manual",
      signal,
    });
  };

  checkPreDispatchAbort();
  const initialToken = await resolvePlatformToken(getToken, { forceRefresh: false });
  let resp = await send(initialToken);
  if (resp.status === 401) {
    await throwIfConfirmed401Refusal({
      resp,
      method,
      path,
      slice: init?.slice,
      boundValues: init?.boundValues,
      logMessage: "Cloudflare platform API raw request refused with confirmed permission error",
    });
    const refreshedToken = await resolvePlatformToken(getToken, {
      forceRefresh: true,
      staleToken: initialToken,
    });
    resp = await send(refreshedToken);
  }
  if (init?.allowNotFound && resp.status === 404) {
    await resp.body?.cancel().catch(() => {});
    return null;
  }
  if (!resp.ok) {
    let body: unknown;
    try {
      const text = await readTextCapped(resp);
      if (text) body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    const classification = classifyCloudflareUpstreamError({
      status: resp.status,
      method,
      path,
      slice: init?.slice,
      boundValues: init?.boundValues,
      body,
      retryAfterHeader: resp.headers.get("Retry-After"),
    });
    const err = new CloudflareUpstreamError(method, path, classification);
    logger.warn("Cloudflare platform API raw request failed", {
      event: "cloudflare.api.error",
      ...err.toSafeTelemetry(),
    });
    throw err;
  }

  try {
    const bytes = await readBytesCapped(resp, maxBytes);
    return {
      bytes,
      contentType: resp.headers.get("Content-Type"),
    };
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      throw new Error(`Cloudflare script content exceeded ${maxBytes} byte limit`, { cause: err });
    }
    throw err;
  }
}
const ALLOWED_SCRIPT_DOWNLOAD_MEDIA_TYPES = new Set(
  DOWNLOAD_BLOB_SPEC.mediaTypes.map((mediaType) => normalizeMediaType(mediaType)),
);
const SCRIPT_DOWNLOAD_PATH = "/accounts/{account_id}/workers/scripts/{script_name}";

function throwUnexpectedScriptContentType(rawContentType: string | null, bytes: Uint8Array): never {
  const mediaType = normalizeMediaType(rawContentType);
  let parsedBody: unknown;
  if (mediaType === "application/json" || mediaType.endsWith("+json")) {
    try {
      parsedBody = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      parsedBody = undefined;
    }
  }
  const explicitEnvelopeFailure =
    typeof parsedBody === "object" &&
    parsedBody !== null &&
    !Array.isArray(parsedBody) &&
    (parsedBody as Record<string, unknown>)["success"] === false;
  const classification = classifyCloudflareUpstreamError({
    status: 200,
    method: "GET",
    path: SCRIPT_DOWNLOAD_PATH,
    body: parsedBody,
    slice: CF_SLICES["worker-script"],
  });
  const err = new CloudflareUpstreamError("GET", SCRIPT_DOWNLOAD_PATH, classification, {
    explicitEnvelopeFailure,
  });
  logger.warn("Cloudflare Worker script download returned unexpected content type", {
    event: "cloudflare.api.unexpected_content_type",
    ...err.toSafeTelemetry(),
  });
  throw err;
}

export async function parseWorkerScriptContent(
  scriptName: string,
  rawContentType: string | null,
  bytes: Uint8Array,
): Promise<WorkerScriptContent> {
  if (bytes.byteLength === 0) {
    return {
      scriptName,
      format: "empty",
      totalBytes: 0,
      modules: [],
    };
  }

  const mediaType = normalizeMediaType(rawContentType);
  if (!ALLOWED_SCRIPT_DOWNLOAD_MEDIA_TYPES.has(mediaType)) {
    throwUnexpectedScriptContentType(rawContentType, bytes);
  }

  if (mediaType === "multipart/form-data" && rawContentType) {
    const parts = parseRawMultipartFormData(bytes, rawContentType);
    if (!parts) {
      throwUnexpectedScriptContentType(rawContentType, bytes);
    }
    const decoder = new TextDecoder();
    const modules: WorkerScriptContentModule[] = [];
    for (const part of parts) {
      const filename = part.filename || part.name;
      const rawPartType = normalizeMediaType(part.contentType);
      const inferredType = inferContentTypeFromFilename(filename);
      const partContentType =
        rawPartType ||
        (!part.filename && inferredType === "application/octet-stream"
          ? "text/plain"
          : inferredType);
      const binary = isBinaryBlobPart(filename, partContentType, DOWNLOAD_BLOB_SPEC.download!);
      if (binary) {
        modules.push({
          filename,
          contentType: partContentType,
          sizeBytes: part.bytes.byteLength,
          isBinary: true,
        });
      } else {
        modules.push({
          filename,
          contentType: partContentType,
          sizeBytes: part.bytes.byteLength,
          content: decoder.decode(part.bytes),
          isBinary: false,
        });
      }
    }
    return {
      scriptName,
      format: "multipart",
      contentType: "multipart/form-data",
      totalBytes: modules.reduce((sum, m) => sum + m.sizeBytes, 0),
      modules,
    };
  }
  if (isBinaryBlobPart(`${scriptName}.bin`, mediaType, DOWNLOAD_BLOB_SPEC.download!)) {
    return {
      scriptName,
      format: "javascript",
      contentType: mediaType,
      totalBytes: bytes.byteLength,
      modules: [
        {
          filename: `${scriptName}.bin`,
          contentType: mediaType,
          sizeBytes: bytes.byteLength,
          isBinary: true,
        },
      ],
    };
  }

  const content = new TextDecoder().decode(bytes);
  return {
    scriptName,
    format: "javascript",
    contentType: mediaType,
    totalBytes: bytes.byteLength,
    modules: [
      {
        filename: `${scriptName}.js`,
        contentType: mediaType,
        sizeBytes: bytes.byteLength,
        content,
        isBinary: false,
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

function findMultipartBoundary(
  bytes: Uint8Array,
  dashBoundary: Uint8Array,
  fromIndex: number,
): { readonly bodyEnd: number; readonly isClose: boolean; readonly nextStart: number } | null {
  let pos = fromIndex;
  while (pos <= bytes.length - dashBoundary.length) {
    const idx = indexOfBytes(bytes, dashBoundary, pos);
    if (idx === -1) return null;
    let bodyEnd: number;
    if (idx === 0) {
      bodyEnd = 0;
    } else if (bytes[idx - 1] === 0x0a) {
      bodyEnd = idx >= 2 && bytes[idx - 2] === 0x0d ? idx - 2 : idx - 1;
    } else {
      pos = idx + 1;
      continue;
    }
    let after = idx + dashBoundary.length;
    if (after + 1 < bytes.length && bytes[after] === 0x2d && bytes[after + 1] === 0x2d) {
      const postClose = after + 2;
      if (
        postClose === bytes.length ||
        bytes[postClose] === 0x0d ||
        bytes[postClose] === 0x0a ||
        bytes[postClose] === 0x20 ||
        bytes[postClose] === 0x09
      ) {
        return { bodyEnd, isClose: true, nextStart: postClose };
      }
      pos = idx + 1;
      continue;
    }
    while (after < bytes.length && (bytes[after] === 0x20 || bytes[after] === 0x09)) {
      after++;
    }
    if (after + 1 < bytes.length && bytes[after] === 0x0d && bytes[after + 1] === 0x0a) {
      return { bodyEnd, isClose: false, nextStart: after + 2 };
    }
    if (after < bytes.length && bytes[after] === 0x0a) {
      return { bodyEnd, isClose: false, nextStart: after + 1 };
    }
    pos = idx + 1;
  }
  return null;
}

function unquoteHeaderParam(raw: string): string {
  return raw.replace(/\\(.)/g, "$1");
}

function parseDispositionHeader(value: string): { name?: string; filename?: string } {
  const nameMatch = /;\s*name=(?:"((?:[^"\\]|\\.)*)"|([^\s;]+))/i.exec(value);
  const name =
    nameMatch?.[1] !== undefined ? unquoteHeaderParam(nameMatch[1]) : nameMatch?.[2];
  const filenameMatch = /;\s*filename=(?:"((?:[^"\\]|\\.)*)"|([^\s;]+))/i.exec(value);
  let filename =
    filenameMatch?.[1] !== undefined
      ? unquoteHeaderParam(filenameMatch[1])
      : filenameMatch?.[2];
  if (filename === undefined) {
    const extMatch = /;\s*filename\*=(?:UTF-8|utf-8)''([^\s;]+)/i.exec(value);
    if (extMatch?.[1]) {
      try {
        filename = decodeURIComponent(extMatch[1]);
      } catch {
        filename = extMatch[1];
      }
    }
  }
  return {
    ...(name !== undefined ? { name } : {}),
    ...(filename !== undefined ? { filename } : {}),
  };
}

/**
 * Lossless RFC 7578 binary multipart/form-data parser.
 * Preserves raw bytes for every part (including filename-less binary parts whose `FormData`
 * parsing in workerd would otherwise decode as lossy UTF-8 text).
 */
function parseRawMultipartFormData(
  bytes: Uint8Array,
  rawContentType: string,
): RawMultipartPart[] | null {
  const boundaryMatch = /;\s*boundary=(?:"([^"\r\n]+)"|([^\s;]+))/i.exec(rawContentType);
  const boundary = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundary) return null;

  const dashBoundary = new TextEncoder().encode(`--${boundary}`);
  let marker = findMultipartBoundary(bytes, dashBoundary, 0);
  if (!marker) return null;

  const headerDecoder = new TextDecoder();
  const parts: RawMultipartPart[] = [];
  while (marker && !marker.isClose) {
    const partStart = marker.nextStart;
    const nextMarker = findMultipartBoundary(bytes, dashBoundary, partStart);
    if (!nextMarker) return null;

    const crlfIdx = indexOfBytes(bytes, CRLF_CRLF, partStart, nextMarker.bodyEnd);
    const lfSearchEnd = crlfIdx !== -1 ? crlfIdx + 1 : nextMarker.bodyEnd;
    const lfIdx = indexOfBytes(bytes, LF_LF, partStart, lfSearchEnd);
    const hasCrlf = crlfIdx !== -1;
    const hasLf = lfIdx !== -1;
    let headerEnd: number;
    let bodyStart: number;
    if (hasCrlf && (!hasLf || crlfIdx < lfIdx)) {
      headerEnd = crlfIdx;
      bodyStart = crlfIdx + 4;
    } else if (hasLf) {
      headerEnd = lfIdx;
      bodyStart = lfIdx + 2;
    } else {
      return null;
    }

    const headerText = headerDecoder.decode(bytes.subarray(partStart, headerEnd));
    let name: string | undefined;
    let filename: string | undefined;
    let contentType: string | undefined;
    for (const line of headerText.split(/\r?\n/)) {
      const colonIdx = line.indexOf(":");
      if (colonIdx <= 0) continue;
      const key = line.slice(0, colonIdx).trim().toLowerCase();
      const val = line.slice(colonIdx + 1).trim();
      if (key === "content-disposition") {
        const parsed = parseDispositionHeader(val);
        name = parsed.name;
        filename = parsed.filename;
      } else if (key === "content-type") {
        contentType = val;
      }
    }
    const resolvedName = name || filename;
    if (!resolvedName) return null;

    parts.push({
      name: resolvedName,
      ...(filename !== undefined ? { filename } : {}),
      ...(contentType !== undefined ? { contentType } : {}),
      bytes: bytes.subarray(bodyStart, nextMarker.bodyEnd),
    });
    marker = nextMarker;
  }
  return parts;
}
export function decodeWorkerModuleBytes(
  filename: string,
  rawContentType: string | undefined,
  bytes: Uint8Array,
): WorkerScriptContentModule {
  const partContentType =
    normalizeMediaType(rawContentType ?? null) || inferContentTypeFromFilename(filename);
  const binary = isBinaryBlobPart(filename, partContentType, DOWNLOAD_BLOB_SPEC.download!);
  if (binary) {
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
    content: new TextDecoder().decode(bytes),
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
  const rawModules = params.modules ?? [];
  if (rawModules.length === 0) {
    return {
      scriptName: params.scriptName,
      versionId: params.versionId,
      ...(params.mainModule ? { mainModule: params.mainModule } : {}),
      format: "empty",
      totalBytes: 0,
      modules: [],
    };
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
    ...(params.mainModule ? { mainModule: params.mainModule } : {}),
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
 * - `account/<accountId>/worker-content/<workerId>` -> verifies immutable Worker identity via
 *   `GET /accounts/{account_id}/workers/workers/{worker_id}`, then checks source-read permission
 *   via `GET /accounts/{account_id}/workers/scripts/{script_name}` (excluding metadata-only OAuth
 *   scopes `workers-scripts.metadata_read` and API token groups `Workers Metadata Read-Only`),
 *   canceling the 2xx script stream without buffering the bundle.
 *
 * Returns `true` on valid 2xx, `false` on 403/404, confirmed 401 permission refusal, mismatched
 * immutable Worker ID, dead/disconnected grant, or unrecognized subresource, and THROWS on
 * post-refresh 401, unexpected 2xx content types, or 5xx/transport errors so
 * `verifyObserverAccess` always fails closed on indeterminate failures.
 */
class DisconnectedProbeError extends Error {}

export async function probeCloudflareSubresourceAccess(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string | null>),
  subresourceId: string,
): Promise<boolean> {
  const target = parseCloudflareProbeTarget(subresourceId);
  if (!target) return false;

  let disconnectedGrant = false;
  let refreshClearedCredentials = false;
  const tokenGetter =
    typeof tokenOrGetter === "string"
      ? async () => tokenOrGetter
      : async (options?: AccessTokenOptions): Promise<string> => {
          const t = await tokenOrGetter(options);
          if (!t) {
            disconnectedGrant = true;
            if (options?.forceRefresh) refreshClearedCredentials = true;
            throw new DisconnectedProbeError();
          }
          return t;
        };
  const client = createCloudflareClient(
    typeof tokenOrGetter === "string" ? tokenOrGetter : tokenGetter,
    target.kind === "worker" || target.kind === "worker-content"
      ? { slice: CF_SLICES["worker-script"], boundValues: { account_id: target.accountId } }
      : undefined,
    { suppressNotFoundWarn: true },
  );
  try {
    if (target.kind === "account") {
      const accountResp = await client.get("/accounts/{account_id}", {
        path: { account_id: target.accountId },
      });
      const account = accountResp.data.result;
      const verifiedAccountId =
        typeof account?.id === "string" && account.id.length > 0 ? account.id : undefined;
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
      if (!verifiedId || verifiedId !== target.workerId) return false;
      if (target.kind === "worker") return true;

      // Step 2 (worker-content): Verify actual source-read permission using the Download Worker
      // Script endpoint, whose OAuth scopes (`x-forge-oauth-scopes`) and API token groups exclude
      // metadata-only permissions (`workers-scripts.metadata_read` / `Workers Metadata Read-Only`).
      // Step 1 already verified immutable `worker.id === target.workerId` before resolving the
      // Worker's `name`. On a non-JSON 2xx response we cancel the body immediately without
      // buffering the script bundle.
      const scriptName = typeof worker?.name === "string" ? worker.name : "";
      if (!CANONICAL_WORKER_NAME_PATTERN.test(scriptName)) return false;
      try {
        await probeWorkerScriptSourceAccess({
          accountId: target.accountId,
          scriptName,
          tokenOrGetter: typeof tokenOrGetter === "string" ? tokenOrGetter : tokenGetter,
        });
      } catch (sourceErr) {
        if (
          sourceErr instanceof CloudflareUpstreamError &&
          sourceErr.classification.kind === "resource_not_found"
        ) {
          // Undeployed (0-deployment) Workers return 404 on Download Worker Script even when
          // uploaded versions exist. Fall back to the modern version endpoint for `latest`,
          // whose API token groups exclude metadata-only tokens (`Workers Metadata Read-Only`);
          // OAuth grants are already restricted to `workers-scripts.edit` in `UserAccount`.
          await client.get(
            "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}",
            {
              path: {
                account_id: target.accountId,
                worker_id: target.workerId,
                version_id: "latest",
              },
            },
          );
        } else {
          throw sourceErr;
        }
      }
      return true;
    }
    return false;
  } catch (err) {
    if (disconnectedGrant || err instanceof DisconnectedProbeError) return false;
    if (err instanceof CloudflareUpstreamError) {
      const { httpStatus, kind, observerIndeterminate } = err.classification;
      if (httpStatus === 401 && refreshClearedCredentials) return false;
      const isConfirmedResponse = httpStatus >= 400 || err.explicitEnvelopeFailure;
      if (
        isConfirmedResponse &&
        !observerIndeterminate &&
        (kind === "missing_permission" || kind === "resource_not_found")
      ) {
        return false;
      }
      logger.warn("Indeterminate Cloudflare collaborator probe error", {
        event: "cloudflare.observer.probe.indeterminate",
        path: subresourceId,
        ...err.toSafeTelemetry(),
      });
    }
    throw new Error(`Indeterminate Cloudflare observer probe error for ${subresourceId}`, {
      cause: err,
    });
  }
}

/**
 * Probes `GET /accounts/{account_id}/workers/scripts/{script_name}` to establish source-read
 * permission (excluding metadata-only OAuth scopes and API token groups). Cancels non-JSON 2xx
 * streams immediately without buffering the script bundle; classifies JSON `{ success: false }`
 * envelopes and non-2xx responses through `classifyCloudflareUpstreamError`.
 */
async function probeWorkerScriptSourceAccess(params: {
  readonly accountId: string;
  readonly scriptName: string;
  readonly tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>);
}): Promise<void> {
  const path = `/accounts/${encodeURIComponent(params.accountId)}/workers/scripts/${encodeURIComponent(params.scriptName)}`;
  const send = async (token: string): Promise<Response> =>
    fetch(`${CF_API_BASE}${path}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${token}` },
      redirect: "manual",
      signal: AbortSignal.timeout(CF_API_TIMEOUT_MS),
    });

  const canRetryAuth = typeof params.tokenOrGetter === "function";
  const initialToken = canRetryAuth
    ? await resolvePlatformToken(params.tokenOrGetter, { forceRefresh: false })
    : params.tokenOrGetter;

  let resp = await send(initialToken);
  if (resp.status === 401 && canRetryAuth) {
    await throwIfConfirmed401Refusal({
      resp,
      method: "GET",
      path,
      slice: CF_SLICES["worker-script"],
      logMessage: "Cloudflare worker-content probe refused with confirmed permission error",
    });
    const refreshedToken = await resolvePlatformToken(params.tokenOrGetter, {
      forceRefresh: true,
      staleToken: initialToken,
    });
    resp = await send(refreshedToken);
  }

  if (!resp.ok) {
    let body: unknown;
    try {
      const text = await readTextCapped(resp);
      if (text) body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    const classification = classifyCloudflareUpstreamError({
      status: resp.status,
      method: "GET",
      path,
      slice: CF_SLICES["worker-script"],
      body,
      retryAfterHeader: resp.headers.get("Retry-After"),
    });
    throw new CloudflareUpstreamError("GET", path, classification);
  }
  if (resp.status === 204) {
    await resp.body?.cancel().catch(() => {});
    return;
  }
  const contentType = normalizeMediaType(resp.headers.get("Content-Type"));
  if (contentType === "application/json" || contentType.endsWith("+json")) {
    let body: unknown;
    try {
      const text = await readTextCapped(resp);
      if (text) body = JSON.parse(text);
    } catch {
      body = undefined;
    }
    if (
      typeof body === "object" &&
      body !== null &&
      !Array.isArray(body) &&
      (body as Record<string, unknown>)["success"] === false
    ) {
      const classification = classifyCloudflareUpstreamError({
        status: resp.status,
        method: "GET",
        path,
        slice: CF_SLICES["worker-script"],
        body,
        retryAfterHeader: resp.headers.get("Retry-After"),
      });
      throw new CloudflareUpstreamError("GET", path, classification, {
        explicitEnvelopeFailure: true,
      });
    }
    const classification = classifyCloudflareUpstreamError({
      status: 200,
      method: "GET",
      path,
      slice: CF_SLICES["worker-script"],
      body: undefined,
    });
    throw new CloudflareUpstreamError("GET", path, classification);
  }

  await resp.body?.cancel().catch(() => {});
  if (!ALLOWED_SCRIPT_DOWNLOAD_MEDIA_TYPES.has(contentType)) {
    const classification = classifyCloudflareUpstreamError({
      status: 200,
      method: "GET",
      path,
      slice: CF_SLICES["worker-script"],
      body: undefined,
    });
    throw new CloudflareUpstreamError("GET", path, classification);
  }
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
      if (!(err instanceof CloudflareUpstreamError)) return null;
      const kind = err.classification.kind;
      const explicitRateLimit = kind === "rate_limited";
      const explicitRefusal =
        !explicitRateLimit && (EXPLICIT_REFUSAL_KINDS.has(kind) || err.explicitEnvelopeFailure);
      const confirmedPermissionRefusal = isConfirmedPermissionRefusal(err.classification);
      return {
        httpStatus: err.classification.httpStatus,
        agentMessage: err.toAgentErrorMessage(),
        explicitRateLimit,
        explicitRefusal,
        confirmedPermissionRefusal,
      };
    },
    isAuthUnavailable: (err) => err instanceof CloudflareAuthUnavailableError,
    isPreDispatchAbort: (err) => err instanceof CloudflarePreDispatchAbortError,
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
 * Runs a mutating Cloudflare API request under `transport-policy.js`'s 3-outcome action contract
 * using an explicit compiled `executionOutcome` spec from `CF_OPERATIONS`.
 * Callers must pass the operation's `executionOutcome` explicitly so non-idempotent writes
 * (including `PUT`/`DELETE` secrets, which create and deploy a new Worker version) are never
 * silently retried under an idempotent default.
 */
export async function runCloudflareMutation<T>(
  op: () => Promise<T>,
  options: { forbiddenMessage?: string; outcomeSpec: GatekeeperExecutionOutcomeSpec },
): Promise<T> {
  return runMutationWithOutcome(
    op,
    options.outcomeSpec,
    cloudflareMutationErrorAdapter(options.forbiddenMessage),
  );
}
