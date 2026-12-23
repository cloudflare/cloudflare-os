/**
 * Typed Cloudflare v4 REST client powered by `@gadgets/gatekeeper-kit/http`
 * (`createOpenAPIClient` + `scopeTo`) and the `gatekeeper-openapi-schema` types in
 * `./openapi/index.d.ts`.
 *
 * Responsibilities:
 * 1. Injects Bearer auth per request (supporting both static tokens and async token resolvers),
 *    translating credential-acquisition failures to `CloudflareAuthUnavailableError` so
 *    pre-dispatch auth outages stay retryable.
 * 2. Enforces bounded body reads (`readTextCapped`) and strict Cloudflare v4 envelope
 *    validation (`success: true`, compiled `responseShape` invariants from `policy.config.ts`)
 *    without per-route regex tables.
 * 3. Routes every HTTP failure and envelope rejection through `classifyCloudflareUpstreamError`
 *    so raw upstream error messages never leak to agents, approvers, or logs.
 * 4. Enforces `redirect: "manual"` and a per-request timeout via `AbortSignal.timeout`.
 * 5. Performs a single token-refresh retry on HTTP 401 when given a token-provider callback.
 */
import { createOpenAPIClient, scopeTo as kitScopeTo, type Client, type OperationOf } from "@gadgets/gatekeeper-kit/http";
import type { SliceMetadataSpec } from "@gadgets/gatekeeper-kit/policy";
import { allowsEmptyResponseBody, applyResponseProjection, resolveOperationTimeoutMs, validateCompiledResponseResult } from "@gadgets/gatekeeper-kit/policy-l1";
import { readBytesCapped, readTextCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { CLOUDFLARE_BASE_PATH_PREFIX_RE, CLOUDFLARE_PERMISSION_REFUSAL_CODES, CLOUDFLARE_ROUTE_MATCHERS, CLOUDFLARE_ROUTING_FAILURE_CODES, CloudflareUpstreamError, classifyCloudflareUpstreamError, isCloudflareChallengeHeader, isStructuredCloudflareErrorEnvelope, matchCloudflareOperationRoute, sanitizeCloudflareApiPathForError } from "./metadata/remediation.js";
import { CF_OPERATIONS } from "./metadata/generated/cf-catalog.js";
import { obsContext } from "./observability";
import type { Api } from "./openapi/index.d.ts";
import { VENDOR_ID } from "./vendor";

export type CloudflareApiClient = Client<Api>;
export const CF_API_BASE = "https://api.cloudflare.com/client/v4";
export const CF_API_TIMEOUT_MS = 30_000;
const DOWNLOAD_SCRIPT_MAX_BYTES = CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}"].blobTransport?.maxBytes ?? 2 * 1024 * 1024;
/** Compacted response byte budget for `GET .../versions/{version_id}?include=modules` (2 MiB inline modules base64-encoded + JSON envelope overhead). */
export const MAX_VERSION_MODULES_RESPONSE_BYTES = Math.ceil((DOWNLOAD_SCRIPT_MAX_BYTES * 4) / 3) + 512 * 1024;
const UPLOAD_VERSION_MAX_BYTES = CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"].blobTransport?.maxBytes ?? 24 * 1024 * 1024;
/** Hard wire byte cap for streaming `GET .../versions/{version_id}?include=modules` while compacting oversized base64 modules (24 MiB upload cap base64-encoded + JSON overhead). */
export const MAX_VERSION_MODULES_WIRE_BYTES = Math.ceil((UPLOAD_VERSION_MAX_BYTES * 4) / 3) + 512 * 1024;

export interface CompactBase64Options {
  readonly maxWireBytes: number; readonly maxInlineBytes: number; readonly omittedPrefix: string;
  readonly shouldCompact?: (meta: { readonly name?: string | undefined; readonly contentType?: string | undefined }) => boolean;
}

export { CLOUDFLARE_ROUTING_FAILURE_CODES, isStructuredCloudflareErrorEnvelope };
export type { Api, OperationOf };

/**
 * Returns true when an HTTP 401/403 classification represents a confirmed permission refusal
 * (e.g. Cloudflare error code 10023 on Delete Worker or code 9109), which must fail
 * immediately as a refusal rather than refreshing/retrying as an expired token.
 */
export function isConfirmedPermissionRefusal(
  classification: CloudflareUpstreamError["classification"],
): boolean {
  return (
    classification.kind === "missing_permission" &&
    classification.confidence === "exact-code"
  );
}

/**
 * Returns true when an HTTP 401 response carries confirmed exact-code evidence of rejected
 * credentials (such as `10000`, `6003`, `6100`, `6111`, `9103`, or `9106`) and should
 * trigger a forced OAuth token refresh and retry. Non-provider proxy/WAF 401s,
 * unknown/status-fallback 401s, gateway routing failures (`7000`/`7003`), rate-limited 401s
 * (`971`), and confirmed exact-code permission refusals (`9109`, `10023`) must fail
 * immediately without evicting a usable cached token or invalidating credentials.
 */
export function isConfirmedAuthFailureForRefresh(
  classification: CloudflareUpstreamError["classification"],
): boolean {
  if (classification.httpStatus !== 401) return false;
  if (classification.kind !== "authentication_failed") return false;
  if (classification.confidence !== "exact-code") return false;
  if (
    classification.codes.some(
      (code) =>
        CLOUDFLARE_ROUTING_FAILURE_CODES.has(code) ||
        CLOUDFLARE_PERMISSION_REFUSAL_CODES.has(code),
    )
  ) {
    return false;
  }
  return true;
}

export function isEligibleFor401TokenRefresh(
  body: unknown,
  classification: CloudflareUpstreamError["classification"],
): boolean {
  return (
    isStructuredCloudflareErrorEnvelope(body) &&
    isConfirmedAuthFailureForRefresh(classification)
  );
}

/**
 * Returns true when a caught error is a structured Cloudflare HTTP 401 exact-code
 * authentication failure eligible for a forced OAuth token refresh and retry.
 */
export function isEligibleFor401ErrorRefresh(err: unknown): boolean {
  return (
    err instanceof CloudflareUpstreamError &&
    err.explicitEnvelopeFailure &&
    isConfirmedAuthFailureForRefresh(err.classification)
  );
}

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare.client",
  vendorId: VENDOR_ID,
});

type CloudflareWarnLogger = Pick<typeof logger, "warn">;

export interface ThrowClassifiedCloudflareErrorParams {
  readonly status: number;
  readonly method: string;
  readonly safePath: string;
  readonly body?: unknown;
  readonly retryAfterHeader?: string | null;
  readonly rateLimitResetHeader?: string | null;
  readonly cfMitigatedHeader?: string | null;
  readonly slice?: CloudflareClientContext["slice"];
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly explicitEnvelopeFailure?: boolean;
  readonly interstitialChallenge?: boolean;
  readonly logger?: CloudflareWarnLogger;
  readonly logMessage: string;
  readonly event: string;
}

/**
 * Classifies an upstream failure, logs structured safe telemetry, and throws
 * `CloudflareUpstreamError`.
 */
export function throwClassifiedCloudflareError(
  params: ThrowClassifiedCloudflareErrorParams,
): never {
  const classification = classifyCloudflareUpstreamError({
    status: params.status,
    method: params.method,
    path: params.safePath,
    body: params.body,
    ...(params.retryAfterHeader !== undefined
      ? { retryAfterHeader: params.retryAfterHeader }
      : {}),
    ...(params.rateLimitResetHeader !== undefined
      ? { rateLimitResetHeader: params.rateLimitResetHeader }
      : {}),
    ...(params.cfMitigatedHeader !== undefined
      ? { cfMitigatedHeader: params.cfMitigatedHeader }
      : {}),
    ...(params.slice ? { slice: params.slice } : {}),
    ...(params.boundValues ? { boundValues: params.boundValues } : {}),
  });
  const err = new CloudflareUpstreamError(params.method, params.safePath, classification, {
    ...(params.explicitEnvelopeFailure !== undefined
      ? { explicitEnvelopeFailure: params.explicitEnvelopeFailure }
      : {}),
    ...(params.interstitialChallenge !== undefined
      ? { interstitialChallenge: params.interstitialChallenge }
      : {}),
  });
  (params.logger ?? logger).warn(params.logMessage, {
    event: params.event,
    method: params.method,
    path: params.safePath,
    ...err.toSafeTelemetry(),
  });
  throw err;
}

/**
 * Checks a response for a Cloudflare interstitial challenge header (`cf-mitigated`) and throws
 * a classified `CloudflareUpstreamError` immediately without retrying or refreshing
 * credentials.
 */
export async function throwIfCloudflareChallengeResponse(params: {
  readonly resp: Response;
  readonly method: string;
  readonly path: string;
  readonly slice?: CloudflareClientContext["slice"];
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly logger?: CloudflareWarnLogger;
  readonly logMessage?: string;
}): Promise<void> {
  const cfMitigated = params.resp.headers.get("cf-mitigated");
  if (!isCloudflareChallengeHeader(cfMitigated)) return;
  await params.resp.body?.cancel().catch(() => {});
  throwClassifiedCloudflareError({
    status: params.resp.status,
    method: params.method,
    safePath: sanitizeCloudflareApiPathForError(params.path),
    body: undefined,
    retryAfterHeader: params.resp.headers.get("Retry-After"),
    rateLimitResetHeader: params.resp.headers.get("X-RateLimit-Reset"),
    cfMitigatedHeader: cfMitigated,
    ...(params.slice ? { slice: params.slice } : {}),
    ...(params.boundValues ? { boundValues: params.boundValues } : {}),
    interstitialChallenge: true,
    logger: params.logger ?? logger,
    logMessage: params.logMessage ?? "Cloudflare API returned an interstitial challenge",
    event: "cloudflare.api.challenge",
  });
}

/**
 * Inspects an HTTP 401 response before refreshing/retrying and throws immediately if the 401
 * is a confirmed exact-code permission refusal, rate limit, gateway routing failure, or
 * non-provider proxy/WAF response.
 */
export async function throwIfIneligible401Refresh(params: {
  readonly resp: Response;
  readonly method: string;
  readonly path: string;
  readonly maxBytes?: number;
  readonly slice?: CloudflareClientContext["slice"];
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly logger?: CloudflareWarnLogger;
  readonly logMessage?: string;
}): Promise<void> {
  const safePath = sanitizeCloudflareApiPathForError(params.path);
  const body = await readCloudflareErrorBodyJson({
    response: params.resp,
    method: params.method,
    safePath,
    ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
    ...(params.logger ? { logger: params.logger } : {}),
  });
  const classification = classifyCloudflareUpstreamError({
    status: params.resp.status,
    method: params.method,
    path: safePath,
    body,
    retryAfterHeader: params.resp.headers.get("Retry-After"),
    rateLimitResetHeader: params.resp.headers.get("X-RateLimit-Reset"),
    ...(params.slice ? { slice: params.slice } : {}),
    ...(params.boundValues ? { boundValues: params.boundValues } : {}),
  });
  if (!isEligibleFor401TokenRefresh(body, classification)) {
    throwClassifiedCloudflareError({
      status: params.resp.status,
      method: params.method,
      safePath,
      body,
      retryAfterHeader: params.resp.headers.get("Retry-After"),
      rateLimitResetHeader: params.resp.headers.get("X-RateLimit-Reset"),
      ...(params.slice ? { slice: params.slice } : {}),
      ...(params.boundValues ? { boundValues: params.boundValues } : {}),
      explicitEnvelopeFailure: isStructuredCloudflareErrorEnvelope(body),
      logger: params.logger ?? logger,
      logMessage: isConfirmedPermissionRefusal(classification)
        ? (params.logMessage ?? "Cloudflare API request refused with confirmed permission error")
        : "Cloudflare API HTTP 401 is not eligible for token refresh",
      event: "cloudflare.api.error",
    });
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a 2xx Cloudflare v4 REST JSON response body: enforces empty/204 route rules,
 * JSON syntax, `{ success: true }` envelope semantics, and compiled `responseShape`
 * invariants from `policy.config.ts`.
 */
export function validateCloudflareJsonEnvelope(params: {
  readonly resp: Response;
  readonly method: string;
  readonly pathname: string;
  readonly safePath: string;
  readonly text: string;
  readonly slice?: CloudflareClientContext["slice"];
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly logger?: CloudflareWarnLogger;
  readonly emptyBodyMessage: string;
  readonly invalidJsonMessage: string;
  readonly envelopeErrorMessage: string;
  readonly missingResultMessage: string;
}): { readonly kind: "no-body" } | { readonly kind: "ok"; readonly parsed: Record<string, unknown> } {
  const baseErr = {
    status: params.resp.status,
    method: params.method,
    safePath: params.safePath,
    retryAfterHeader: params.resp.headers.get("Retry-After"),
    rateLimitResetHeader: params.resp.headers.get("X-RateLimit-Reset"),
    ...(params.slice ? { slice: params.slice } : {}),
    ...(params.boundValues ? { boundValues: params.boundValues } : {}),
    logger: params.logger ?? logger,
  };
  function fail(event: string, logMessage: string): never {
    throwClassifiedCloudflareError({ ...baseErr, body: undefined, event, logMessage });
  }

  const matchedRoute = matchCloudflareOperationRoute(params.method, params.pathname);
  const shape = matchedRoute?.responseShape;

  if (params.resp.status === 202) {
    fail("cloudflare.api.incomplete_status", "Cloudflare API returned incomplete HTTP 202 Accepted");
  }
  if (params.resp.status === 204 || params.text.trim() === "") {
    if (allowsEmptyResponseBody(shape)) {
      return { kind: "no-body" };
    }
    fail("cloudflare.api.empty_body", params.emptyBodyMessage);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(params.text);
  } catch {
    // Never let SyntaxError message echo raw upstream body excerpts.
    fail("cloudflare.api.invalid_json", params.invalidJsonMessage);
  }

  // Go-backed routes serialize an empty list as null: listing the versions of a
  // Worker that has none returns `errors: null, messages: null` on success.
  if (
    !isPlainRecord(parsed) ||
    parsed["success"] !== true ||
    !(parsed["errors"] === null || Array.isArray(parsed["errors"])) ||
    !(parsed["messages"] === null || Array.isArray(parsed["messages"]))
  ) {
    const explicitEnvelopeFailure = isStructuredCloudflareErrorEnvelope(parsed);
    throwClassifiedCloudflareError({
      ...baseErr,
      body: explicitEnvelopeFailure ? parsed : undefined,
      explicitEnvelopeFailure,
      logMessage: params.envelopeErrorMessage,
      event: "cloudflare.api.envelope_error",
    });
  }

  const hasResult = Object.hasOwn(parsed, "result");
  const validation = validateCompiledResponseResult(shape, hasResult, parsed["result"]);
  if (!validation.ok) {
    if (validation.reason === "unexpected_result") {
      fail(
        validation.event ?? "cloudflare.api.unexpected_result",
        validation.message ?? params.envelopeErrorMessage,
      );
    }
    if (validation.reason === "missing_result") {
      fail(
        validation.event ?? "cloudflare.api.missing_result",
        validation.message ?? params.missingResultMessage,
      );
    }
    fail(
      validation.event ?? "cloudflare.api.invalid_result",
      validation.message ?? params.envelopeErrorMessage,
    );
  }

  return { kind: "ok", parsed };
}

/**
 * Thrown when the Cloudflare OAuth connection cannot supply an access token before request
 * dispatch (or during a 401 token refresh). Always retryable before dispatch.
 */
export class CloudflareAuthUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CloudflareAuthUnavailableError";
  }
}

/**
 * Thrown when a caller's `AbortSignal` is already aborted before an HTTP request is
 * dispatched to Cloudflare. Always retryable before dispatch because no request was sent
 * upstream.
 */
export class CloudflarePreDispatchAbortError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CloudflarePreDispatchAbortError";
  }
}

/**
 * Thrown when request construction or client-side validation fails before any HTTP request
 * is dispatched to Cloudflare (for example, empty or dot path segments in `pathSegment`,
 * out-of-scope routes, read-only mode violations, or unserializable payloads). Always a
 * deterministic pre-dispatch refusal, never an unknown post-dispatch outcome.
 */
export class CloudflarePreDispatchRequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CloudflarePreDispatchRequestError";
  }
}

/**
 * Thrown when reading an upstream Cloudflare HTTP response body fails mid-stream (for
 * example a connection reset, timeout, or response size cap violation). Because the
 * provider response could not be inspected, callers must treat this failure as
 * indeterminate rather than a confirmed denial or 404 absence.
 */
export type CloudflareResponseBodyFailureKind =
  | "body_too_large"
  | "timeout"
  | "aborted"
  | "body_read_error";

export class CloudflareResponseBodyReadError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly failureKind: CloudflareResponseBodyFailureKind;

  constructor(
    status: number,
    method: string,
    path: string,
    message: string,
    failureKind: CloudflareResponseBodyFailureKind = "body_read_error",
  ) {
    super(message);
    this.name = "CloudflareResponseBodyReadError";
    this.status = status;
    this.method = method;
    this.path = path;
    this.failureKind = failureKind;
  }
}

/**
 * Thrown when `fetch()` fails with a transport-level error (timeout, abort, or
 * network failure) after an upstream Cloudflare request has been dispatched.
 * Never echoes raw URLs, credentials, or bound resource identifiers.
 */
export class CloudflareTransportError extends Error {
  readonly method: string;
  readonly path: string;
  readonly failureKind: "timeout" | "aborted" | "network_error";
  readonly mayHaveMutated: boolean;

  constructor(params: {
    readonly method: string;
    readonly path: string;
    readonly failureKind: "timeout" | "aborted" | "network_error";
    readonly mayHaveMutated: boolean;
  }) {
    super(
      params.mayHaveMutated
        ? `Cloudflare ${params.method} ${params.path} transport failed (${params.failureKind}) after dispatch; remote mutation outcome is unknown.`
        : `Cloudflare ${params.method} ${params.path} transport failed (${params.failureKind}) after dispatch.`,
    );
    this.name = "CloudflareTransportError";
    this.method = params.method;
    this.path = params.path;
    this.failureKind = params.failureKind;
    this.mayHaveMutated = params.mayHaveMutated;
  }
}

/**
 * Classifies a post-dispatch `fetch()` rejection into a sanitized
 * `CloudflareTransportError` without echoing raw URLs, credentials,
 * bound resource identifiers, or custom abort reason messages.
 */
export function classifyCloudflareTransportFailure(params: {
  readonly err: unknown;
  readonly method: string;
  readonly pathname: string;
  readonly safePath: string;
  readonly timeoutAborted?: boolean;
  readonly callerAborted?: boolean;
  readonly logger?: CloudflareWarnLogger;
}): CloudflareTransportError {
  const failureKind =
    params.timeoutAborted || (params.err instanceof Error && params.err.name === "TimeoutError")
      ? "timeout"
      : params.callerAborted || (params.err instanceof Error && params.err.name === "AbortError")
        ? "aborted"
        : "network_error";
  const matchedRoute = matchCloudflareOperationRoute(params.method, params.pathname);
  const mayHaveMutated =
    matchedRoute !== undefined
      ? matchedRoute.access !== "read"
      : params.method.toUpperCase() !== "GET";
  params.logger?.warn("Cloudflare API transport failed", {
    event: "cloudflare.api.transport_failed",
    method: params.method,
    path: params.safePath,
    failureKind,
  });
  return new CloudflareTransportError({
    method: params.method,
    path: params.safePath,
    failureKind,
    mayHaveMutated,
  });
}

/**
 * Reads an upstream response body up to `maxBytes` and parses JSON when present. Completed
 * non-JSON bodies return `undefined` so callers can classify them by HTTP status, whereas
 * interrupted or oversized body reads throw a sanitized `CloudflareResponseBodyReadError` so
 * indeterminate transport failures are never downgraded into confirmed denials or 404
 * absences.
 */
async function readCloudflareResponseBodyCappedInternal<T>(
  params: {
    readonly response: Response;
    readonly method: string;
    readonly safePath: string;
    readonly logMessage: string;
    readonly logger?: CloudflareWarnLogger;
  },
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (err) {
    await params.response.body?.cancel().catch(() => {});
    const failureKind: CloudflareResponseBodyFailureKind =
      err instanceof ResponseTooLargeError
        ? "body_too_large"
        : err instanceof Error && err.name === "TimeoutError"
          ? "timeout"
          : err instanceof Error && err.name === "AbortError"
            ? "aborted"
            : "body_read_error";
    (params.logger ?? logger).warn(params.logMessage, {
      event: "cloudflare.api.body_read_failed",
      method: params.method,
      path: params.safePath,
      status: params.response.status,
      failureKind,
    });
    // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw response body or stream diagnostics via Error.cause
    throw new CloudflareResponseBodyReadError(
      params.response.status,
      params.method,
      params.safePath,
      `Cloudflare API response body read failed (${failureKind})`,
      failureKind,
    );
  }
}

/** Streams a JSON response up to `opts.maxWireBytes`, replacing oversized, non-UTF-8, or `shouldCompact`-matched `"content_base64"` values on the fly with `${opts.omittedPrefix}<decodedBytes|binary:<decodedBytes>|invalid>` so peak buffered memory stays within `maxOutputBytes`. */
async function readJsonTextCompactingBase64(response: Response, maxOutputBytes: number, opts: CompactBase64Options): Promise<string> {
  const cl = Number(response.headers.get("content-length"));
  if (Number.isFinite(cl) && cl > opts.maxWireBytes) { await response.body?.cancel().catch(() => undefined); throw new ResponseTooLargeError(`Response exceeded ${opts.maxWireBytes} bytes.`); }
  const enc = new TextEncoder(), utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }), outChunks: Uint8Array[] = [], stack: number[] = [];
  let mod: { name?: string; contentType?: string; b64Start?: number; b64End?: number; b64Bytes?: number; b64Dec?: number; b64Marker?: Uint8Array } | null = null;
  let outBytes = 0, inlineBytes = 0, wireBytes = 0, state = 0, esc = false, expectKey = 0, expectVal = 0, strKind = 0, strTooLong = false;
  let strBytes: number[] = [], valChunks: Uint8Array[] = [], valBytes = 0, spilled = false, b64N = 0, b64P = 0, b64Bad = false, b64Acc = 0, utf8Bad = false, uNeed = 0, uMin = 0x80, uMax = 0xbf, uRem = 0, uVal = 0;
  const feedUtf8 = (b: number): void => {
    if (utf8Bad) return;
    if (uNeed === 0) {
      if (b <= 0x7f) return;
      if (b >= 0xc2 && b <= 0xdf) { uNeed = 1; uMin = 0x80; uMax = 0xbf; }
      else if (b >= 0xe0 && b <= 0xef) { uNeed = 2; uMin = b === 0xe0 ? 0xa0 : 0x80; uMax = b === 0xed ? 0x9f : 0xbf; }
      else if (b >= 0xf0 && b <= 0xf4) { uNeed = 3; uMin = b === 0xf0 ? 0x90 : 0x80; uMax = b === 0xf4 ? 0x8f : 0xbf; }
      else utf8Bad = true;
    } else if (b < uMin || b > uMax) utf8Bad = true;
    else { uNeed--; uMin = 0x80; uMax = 0xbf; }
  };
  const feedB64 = (cp: number): void => {
    if ((cp >= 0x41 && cp <= 0x5a) || (cp >= 0x61 && cp <= 0x7a) || (cp >= 0x30 && cp <= 0x39) || cp === 0x2b || cp === 0x2f) {
      if (b64P > 0) b64Bad = true;
      else { b64Acc = ((b64Acc << 6) | (cp >= 0x61 ? cp - 71 : cp >= 0x41 ? cp - 65 : cp >= 0x30 ? cp + 4 : cp === 0x2b ? 62 : 63)) & 0xfff; const m = ++b64N & 3; if (m !== 1) feedUtf8((b64Acc >> (m === 2 ? 4 : m === 3 ? 2 : 0)) & 0xff); }
    } else if (cp === 0x3d) b64P++; else if (cp !== 0x20 && cp !== 0x09 && cp !== 0x0a && cp !== 0x0d && cp !== 0x0c) b64Bad = true;
  };
  const pushOut = (u: Uint8Array): void => { if (u.byteLength === 0) return; outBytes += u.byteLength; if (outBytes > maxOutputBytes) throw new ResponseTooLargeError(`Response exceeded ${maxOutputBytes} bytes`); outChunks.push(u); };
  const processChunk = (chunk: Uint8Array): void => {
    wireBytes += chunk.byteLength;
    if (wireBytes > opts.maxWireBytes) throw new ResponseTooLargeError(`Response exceeded ${opts.maxWireBytes} bytes.`);
    let segStart = 0;
    for (let i = 0; i < chunk.byteLength; i++) {
      const b = chunk[i] ?? 0;
      if (state === 0) {
        if (b === 0x7b) {
          const kind = stack.length === 0 ? 1 : expectVal === 4 ? 2 : stack[stack.length - 1] === 3 ? 4 : 0;
          stack.push(kind); if (kind === 4) mod = {}; expectKey = 0; expectVal = 0;
        } else if (b === 0x7d) {
          if (stack.pop() === 4 && mod) {
            if (mod.b64Marker && opts.shouldCompact?.({ name: mod.name, contentType: mod.contentType })) {
              inlineBytes -= mod.b64Dec ?? 0;
              if (mod.b64Start !== undefined && mod.b64End !== undefined && mod.b64Marker.byteLength < (mod.b64Bytes ?? 0)) {
                outChunks.splice(mod.b64Start, mod.b64End - mod.b64Start, mod.b64Marker);
                outBytes += mod.b64Marker.byteLength - (mod.b64Bytes ?? 0);
              }
            }
            mod = null;
          }
          expectKey = 0; expectVal = 0;
        } else if (b === 0x5b) { stack.push(expectVal === 5 ? 3 : 0); expectKey = 0; expectVal = 0; }
        else if (b === 0x5d) { if (stack.pop() === 4) mod = null; expectKey = 0; expectVal = 0; }
        else if (b === 0x22) {
          if (expectVal === 1) {
            pushOut(chunk.slice(segStart, i + 1));
            segStart = i + 1; state = 2; esc = false; expectVal = 0; expectKey = 0; valChunks = []; valBytes = 0; b64N = 0; b64P = 0; b64Bad = false; b64Acc = 0; utf8Bad = false; uNeed = 0; uRem = 0; uVal = 0;
            spilled = Boolean(mod?.contentType && opts.shouldCompact?.({ contentType: mod.contentType }));
          } else {
            const top = stack[stack.length - 1];
            strKind = expectVal === 2 || expectVal === 3 ? expectVal : 0;
            strBytes = strKind !== 0 || top === 1 || top === 2 || top === 4 ? [0x22] : [];
            strTooLong = strBytes.length === 0; state = 1; esc = false; expectKey = 0; expectVal = 0;
          }
        } else if (b === 0x3a) { expectVal = expectKey; expectKey = 0; }
        else if (b !== 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) { expectKey = 0; expectVal = 0; }
      } else if (state === 1) {
        if (!strTooLong) { if (strBytes.length < (strKind !== 0 ? 512 : 128)) strBytes.push(b); else strTooLong = true; }
        if (esc) { esc = false; }
        else if (b === 0x5c) { esc = true; }
        else if (b === 0x22) {
          state = 0; let decoded: string | undefined;
          if (!strTooLong) { try { const v = JSON.parse(utf8.decode(new Uint8Array(strBytes))); if (typeof v === "string") decoded = v; } catch { /* malformed JSON rejected by outer parse */ } }
          if (strKind !== 0) { if (mod && decoded !== undefined) { if (strKind === 2) mod.name = decoded; else mod.contentType = decoded; } strKind = 0; expectKey = 0; }
          else { const top = stack[stack.length - 1]; expectKey = decoded === undefined ? 0 : top === 1 ? (decoded === "result" ? 4 : 0) : top === 2 ? (decoded === "modules" ? 5 : 0) : top === 4 ? (decoded === "content_base64" ? 1 : decoded === "name" ? 2 : decoded === "content_type" ? 3 : 0) : 0; }
          strBytes = [];
        }
      } else {
        if (uRem > 0) {
          const d = b >= 0x30 && b <= 0x39 ? b - 0x30 : b >= 0x41 && b <= 0x46 ? b - 55 : b >= 0x61 && b <= 0x66 ? b - 87 : -1;
          if (d >= 0) { uVal = (uVal << 4) | d; if (--uRem === 0) feedB64(uVal); } else { b64Bad = true; uRem = 0; i--; continue; }
        } else if (esc) { esc = false; if (b === 0x75) { uRem = 4; uVal = 0; } else if (b === 0x2f) feedB64(0x2f); else if (b !== 0x6e && b !== 0x72 && b !== 0x74 && b !== 0x66) b64Bad = true; }
        else if (b === 0x5c) { esc = true; }
        else if (b === 0x22) {
          const valid = !b64Bad && (b64P === 0 ? b64N % 4 !== 1 : b64P <= 2 && (b64N + b64P) % 4 === 0);
          const decBytes = valid ? Math.floor((b64N * 3) / 4) : 0;
          const nonUtf8 = valid && (utf8Bad || uNeed > 0);
          const marker = enc.encode(`${opts.omittedPrefix}${!valid ? "invalid" : nonUtf8 ? `binary:${decBytes}` : decBytes}"`);
          if (spilled || nonUtf8 || (valid && inlineBytes + decBytes > opts.maxInlineBytes) || outBytes + valBytes + (i + 1 - segStart) > maxOutputBytes) { pushOut(marker); }
          else {
            const b64Start = outChunks.length, prevOut = outBytes;
            for (const vc of valChunks) pushOut(vc);
            pushOut(chunk.slice(segStart, i + 1));
            inlineBytes += decBytes;
            if (mod && opts.shouldCompact) { mod.b64Start = b64Start; mod.b64End = outChunks.length; mod.b64Bytes = outBytes - prevOut; mod.b64Dec = decBytes; mod.b64Marker = marker; }
          }
          segStart = i + 1; state = 0; valChunks = []; valBytes = 0; spilled = false;
          continue;
        } else { if (b < 0x20) b64Bad = true; else feedB64(b); }
        if (!spilled && (utf8Bad || inlineBytes + Math.floor((b64N * 3) / 4) > opts.maxInlineBytes || outBytes + valBytes + (i - segStart + 1) > maxOutputBytes)) {
          spilled = true; valChunks = []; valBytes = 0;
        }
      }
    }
    if (segStart < chunk.byteLength) {
      if (state !== 2) pushOut(chunk.slice(segStart));
      else if (!spilled) {
        const tail = chunk.slice(segStart);
        valBytes += tail.byteLength;
        if (outBytes + valBytes > maxOutputBytes) { spilled = true; valChunks = []; valBytes = 0; }
        else valChunks.push(tail);
      }
    }
  };
  if (!response.body) { processChunk(new Uint8Array(await response.arrayBuffer())); }
  else {
    const reader = response.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) processChunk(value);
      }
    } catch (err) { await reader.cancel().catch(() => undefined); throw err; }
    finally { reader.releaseLock(); }
  }
  if (state === 2 && !spilled) for (const vc of valChunks) pushOut(vc);
  const merged = new Uint8Array(outBytes);
  let off = 0;
  for (const c of outChunks) { merged.set(c, off); off += c.byteLength; }
  return utf8.decode(merged);
}

async function readCloudflareResponseTextCappedInternal(params: {
  readonly response: Response; readonly method: string; readonly safePath: string;
  readonly maxBytes?: number; readonly compactBase64?: CompactBase64Options; readonly fatalUtf8?: boolean;
  readonly logMessage: string; readonly logger?: CloudflareWarnLogger;
}): Promise<string> {
  return readCloudflareResponseBodyCappedInternal(params, async () => {
    if (params.compactBase64) return readJsonTextCompactingBase64(params.response, params.maxBytes ?? MAX_VERSION_MODULES_RESPONSE_BYTES, params.compactBase64);
    if (params.fatalUtf8) return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(await readBytesCapped(params.response, params.maxBytes));
    return await readTextCapped(params.response, params.maxBytes);
  });
}

export async function readCloudflareResponseTextCapped(params: {
  readonly response: Response; readonly method: string; readonly safePath: string;
  readonly maxBytes?: number; readonly fatalUtf8?: boolean; readonly logMessage?: string; readonly logger?: CloudflareWarnLogger;
}): Promise<string> {
  return readCloudflareResponseTextCappedInternal({ ...params, logMessage: params.logMessage ?? "Cloudflare API response body read failed" });
}

export async function readCloudflareResponseBytesCapped(params: {
  readonly response: Response; readonly method: string; readonly safePath: string;
  readonly maxBytes?: number; readonly logMessage?: string; readonly logger?: CloudflareWarnLogger;
}): Promise<Uint8Array> {
  return readCloudflareResponseBodyCappedInternal({ ...params, logMessage: params.logMessage ?? "Cloudflare API response body read failed" }, () => readBytesCapped(params.response, params.maxBytes));
}

export async function readCloudflareErrorBodyJson(params: {
  readonly response: Response; readonly method: string; readonly safePath: string;
  readonly maxBytes?: number; readonly logger?: CloudflareWarnLogger;
}): Promise<unknown> {
  const text = await readCloudflareResponseTextCappedInternal({
    response: params.response, method: params.method, safePath: params.safePath,
    ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
    logMessage: "Cloudflare API error response body read failed", ...(params.logger ? { logger: params.logger } : {}),
  });
  if (!text) return undefined;
  try { return JSON.parse(text); } catch { return undefined; }
}

const CLIENT_METHODS = ["get", "post", "put", "delete", "patch"] as const;
type ClientMethod = (typeof CLIENT_METHODS)[number];

/**
 * Narrows a Cloudflare OpenAPI client to one or more path prefixes and fixes their path
 * parameters, classifying pre-dispatch scope or parameter validation failures as
 * `CloudflarePreDispatchRequestError`.
 */
export const scopeTo: typeof kitScopeTo = ((client: unknown, scope: unknown) => {
  const inner = client as Partial<Record<ClientMethod, (...args: unknown[]) => Promise<unknown>>>;
  let enteredInner = false;
  const trackingInner: Partial<Record<ClientMethod, (...args: unknown[]) => Promise<unknown>>> = {};
  for (const method of CLIENT_METHODS) {
    const fn = inner[method];
    if (typeof fn !== "function") continue;
    trackingInner[method] = (...args: unknown[]) => {
      enteredInner = true;
      return fn(...args);
    };
  }
  let scoped: Partial<Record<ClientMethod, (...args: unknown[]) => Promise<unknown>>>;
  try {
    scoped = (kitScopeTo as (c: unknown, s: unknown) => typeof scoped)(trackingInner, scope);
  } catch (err) {
    if (err instanceof CloudflarePreDispatchRequestError) throw err;
    // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw scope parameters in pre-dispatch errors
    throw new CloudflarePreDispatchRequestError("Cloudflare API client scope configuration is invalid");
  }
  const wrapped: Partial<Record<ClientMethod, (...args: unknown[]) => Promise<unknown>>> = {};
  for (const method of CLIENT_METHODS) {
    const fn = scoped[method];
    if (typeof fn !== "function") continue;
    wrapped[method] = (...args: unknown[]) => {
      enteredInner = false;
      const promise = fn(...args);
      const delegated = enteredInner;
      return promise.catch((err: unknown) => {
        if (!delegated && !(err instanceof CloudflarePreDispatchRequestError)) {
          const rawPath = typeof args[0] === "string" ? args[0] : "";
          const isFixedParamError =
            err instanceof Error && err.message.startsWith("path parameter ");
          const message = isFixedParamError
            ? "Cloudflare API request cannot override a fixed scope parameter."
            : rawPath
              ? `Cloudflare API operation path "${sanitizeCloudflareApiPathForError(rawPath)}" is outside this client's scope.`
              : "Cloudflare API request failed scope validation before dispatch.";
          // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking filled paths or bound identifiers in pre-dispatch errors
          throw new CloudflarePreDispatchRequestError(message);
        }
        throw err;
      });
    };
  }
  return wrapped;
}) as typeof kitScopeTo;

export interface CloudflareClientContext {
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
}

export interface CloudflareTokenRequestOptions {
  /** True after an upstream HTTP 401 to force a token refresh. */
  readonly forceRefresh?: boolean;
  /** The rejected token that triggered a forced refresh. */
  readonly staleToken?: string;
}

export type AccessTokenOptions = CloudflareTokenRequestOptions;

export type CloudflareTokenProvider =
  | string
  | ((options?: CloudflareTokenRequestOptions) => Promise<string>);

function isNotFoundCodeValidForRoute(
  routeTemplate: string | undefined,
  matchedCode: number | undefined,
): boolean {
  if (routeTemplate === undefined || matchedCode === undefined) return false;
  if (matchedCode === 10056) {
    return routeTemplate.includes("/secrets/{secret_name}");
  }
  if (matchedCode === 100146 || matchedCode === 10071 || matchedCode === 10222) {
    return routeTemplate.includes("/versions/{version_id}");
  }
  if (matchedCode === 10007) {
    return (
      routeTemplate.includes("/workers/scripts/{script_name}") ||
      routeTemplate.includes("/workers/workers/{worker_id}")
    );
  }
  return false;
}

export function isConfirmedNotFound(
  classification: CloudflareUpstreamError["classification"],
  explicitEnvelopeFailure: boolean,
): boolean {
  return (
    classification.httpStatus === 404 &&
    classification.kind === "resource_not_found" &&
    classification.confidence === "exact-code" &&
    !classification.observerIndeterminate &&
    explicitEnvelopeFailure &&
    isNotFoundCodeValidForRoute(classification.routeTemplate, classification.matchedCode)
  );
}

function stripBasePath(url: string, baseUrl: string): string {
  try {
    const parsed = new URL(url);
    const basePath = new URL(baseUrl).pathname.replace(/\/$/, "");
    if (basePath && parsed.pathname.startsWith(basePath)) {
      return parsed.pathname.slice(basePath.length) || "/";
    }
    return parsed.pathname;
  } catch {
    return url;
  }
}

function cloneSafeJsonHeaders(source: Headers): Headers {
  const headers = new Headers(source);
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.set("content-type", "application/json");
  return headers;
}

/**
 * Attaches the `Authorization: Bearer <token>` header without leaking malformed credential
 * values in native `Headers` validation errors. Failures throw
 * `CloudflareAuthUnavailableError` so mutations stay retryable until credentials are
 * re-acquired.
 */
export function setBearerAuthorizationHeader(headers: Headers, token: string): void {
  try {
    headers.set("Authorization", `Bearer ${token}`);
  } catch {
    // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw credential bytes from native Headers validation errors
    throw new CloudflareAuthUnavailableError("Cloudflare access token is invalid for HTTP authorization.");
  }
}

async function resolveClientToken(
  tokenOrGetter: CloudflareTokenProvider,
  options?: CloudflareTokenRequestOptions,
): Promise<string> {
  if (typeof tokenOrGetter === "string") {
    return tokenOrGetter;
  }
  try {
    return await tokenOrGetter(options);
  } catch (err) {
    if (err instanceof CloudflareAuthUnavailableError) {
      throw err;
    }
    // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking OAuth transport internals across pre-dispatch auth boundary
    throw new CloudflareAuthUnavailableError("Cloudflare access token is unavailable before request dispatch.");
  }
}

export type CloudflareClientMode = "read" | "write";

export interface CloudflareClientOptions {
  readonly baseUrl?: string;
  readonly maxResponseBytes?: number;
  readonly compactBase64?: CompactBase64Options;
  readonly timeoutMs?: number;
  /**
   * Enforces read-only (`GET`) vs mutating access at runtime.
   * Defaults to `"read"` so session read paths cannot invoke mutations; pass `"write"`
   * only inside approved `apply()` handlers.
   */
  readonly mode?: CloudflareClientMode;
  /** Suppress `logger.warn` on expected 404 probes (e.g. checking whether a Worker exists). */
  readonly suppressNotFoundWarn?: boolean;
}

/**
 * Creates a typed Cloudflare v4 REST client with strict envelope validation and Layer-2
 * error classification. Narrow it per resource with `scopeTo(client, ...)`.
 */
/**
 * Resolves the request timeout for a Cloudflare API call: explicit caller override takes
 * precedence, then the matched compiled operation's `executionOutcome.timeoutMs`, falling back to
 * `CF_API_TIMEOUT_MS`.
 */
export function resolveCloudflareRequestTimeoutMs(
  method: string,
  path: string,
  explicitTimeoutMs?: number,
): number {
  return resolveOperationTimeoutMs(CLOUDFLARE_ROUTE_MATCHERS, method, path, {
    ...(explicitTimeoutMs !== undefined ? { explicitTimeoutMs } : {}),
    stripBasePathPrefix: CLOUDFLARE_BASE_PATH_PREFIX_RE,
    defaultTimeoutMs: CF_API_TIMEOUT_MS,
  });
}

export function createCloudflareClient(
  tokenOrGetter: CloudflareTokenProvider,
  context?: CloudflareClientContext,
  options?: CloudflareClientOptions,
): CloudflareApiClient {
  const baseUrl = options?.baseUrl ?? CF_API_BASE;
  const maxResponseBytes = options?.maxResponseBytes;
  const compactBase64 = options?.compactBase64;
  const explicitTimeoutMs = options?.timeoutMs;
  const mode: CloudflareClientMode = options?.mode ?? "read";
  const suppressNotFoundWarn = options?.suppressNotFoundWarn === true;

  const invoke = (
    clientMethod: ClientMethod,
    path: unknown,
    init?: unknown,
  ): Promise<unknown> => {
    let attemptDispatched = false;
    let validatedReply: { readonly status: number; readonly data: unknown } | undefined;
    const oneShot = createOpenAPIClient<Api>({
      baseUrl,
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      fetch: async (request: Request, reqInit?: RequestInit): Promise<Response> => {
        validatedReply = undefined;
        const pathname = stripBasePath(request.url, baseUrl);
        const safePath = sanitizeCloudflareApiPathForError(pathname);
        const method = (reqInit?.method ?? request.method).toUpperCase();
        if (
          maxResponseBytes !== undefined &&
          (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0)
        ) {
          throw new CloudflarePreDispatchRequestError(
            "Cloudflare API client maxResponseBytes must be a positive safe integer.",
          );
        }
        if (mode === "read" && method !== "GET") {
          throw new CloudflarePreDispatchRequestError(
            `Read-only Cloudflare API client refused ${method} ${safePath} (pass mode: "write" only inside approved apply()).`,
          );
        }
        const checkPreDispatchAbort = () => {
          if (reqInit?.signal?.aborted) {
            throw new CloudflarePreDispatchAbortError(
              "Cloudflare request was aborted before dispatch.",
              { cause: reqInit.signal.reason },
            );
          }
          if (request.signal?.aborted) {
            throw new CloudflarePreDispatchAbortError(
              "Cloudflare request was aborted before dispatch.",
              { cause: request.signal.reason },
            );
          }
        };
        const send = async (req: Request, token: string): Promise<Response> => {
          attemptDispatched = false;
          let outbound: Request;
          let timeoutSignal: AbortSignal;
          try {
            const headers = new Headers(reqInit?.headers ?? req.headers);
            setBearerAuthorizationHeader(headers, token);
            const requestTimeoutMs = resolveCloudflareRequestTimeoutMs(
              method,
              pathname,
              explicitTimeoutMs,
            );
            timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
            const signals: AbortSignal[] = [timeoutSignal];
            if (reqInit?.signal) signals.push(reqInit.signal);
            if (req.signal && req.signal !== reqInit?.signal) signals.push(req.signal);
            const signal = AbortSignal.any(signals);
            outbound = new Request(req, { headers, redirect: "manual", signal });
          } catch (err) {
            if (
              err instanceof CloudflarePreDispatchAbortError ||
              err instanceof CloudflarePreDispatchRequestError ||
              err instanceof CloudflareAuthUnavailableError
            ) {
              throw err;
            }
            // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw header or credential text from native Request/Headers validation
            throw new CloudflarePreDispatchRequestError(
              `Cloudflare ${method} ${safePath} request construction failed before dispatch.`,
            );
          }
          checkPreDispatchAbort();
          attemptDispatched = true;
          try {
            return await globalThis.fetch(outbound);
          } catch (err) {
            // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw URL, credentials, bound identifiers, or custom abort reasons from fetch transport errors
            throw classifyCloudflareTransportFailure({
              err,
              method,
              pathname,
              safePath,
              timeoutAborted: timeoutSignal.aborted,
              callerAborted: Boolean(reqInit?.signal?.aborted || req.signal?.aborted),
              logger,
            });
          }
        };

        checkPreDispatchAbort();
        const initialToken = await resolveClientToken(tokenOrGetter, { forceRefresh: false });
        const canRetryAuth = mode === "read" && typeof tokenOrGetter === "function";
        let initialRequest: Request;
        try {
          initialRequest = canRetryAuth ? request.clone() : request;
        } catch {
          // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw request body or headers from clone failures
          throw new CloudflarePreDispatchRequestError(
            `Cloudflare ${method} ${safePath} request construction failed before dispatch.`,
          );
        }
        const contextArgs = {
          ...(context?.slice ? { slice: context.slice } : {}),
          ...(context?.boundValues ? { boundValues: context.boundValues } : {}),
        };
        let response = await send(initialRequest, initialToken);
        await throwIfCloudflareChallengeResponse({
          resp: response,
          method,
          path: pathname,
          ...contextArgs,
          logger,
        });
        if (response.status === 401 && canRetryAuth) {
          await throwIfIneligible401Refresh({
            resp: response,
            method,
            path: pathname,
            ...(maxResponseBytes !== undefined ? { maxBytes: maxResponseBytes } : {}),
            ...contextArgs,
            logger,
          });
          // The initial attempt received a confirmed 401 (no mutation applied); reset dispatch
          // tracking before setting up the refreshed retry attempt.
          attemptDispatched = false;
          const refreshed = await resolveClientToken(tokenOrGetter, {
            forceRefresh: true,
            staleToken: initialToken,
          });
          response = await send(request, refreshed);
          await throwIfCloudflareChallengeResponse({
            resp: response,
            method,
            path: pathname,
            ...contextArgs,
            logger,
          });
        }

        if (!response.ok) {
          const parsedBody = await readCloudflareErrorBodyJson({
            response,
            method,
            safePath,
            ...(maxResponseBytes !== undefined ? { maxBytes: maxResponseBytes } : {}),
            logger,
          });
          const classification = classifyCloudflareUpstreamError({
            status: response.status,
            method,
            path: safePath,
            body: parsedBody,
            retryAfterHeader: response.headers.get("Retry-After"),
            rateLimitResetHeader: response.headers.get("X-RateLimit-Reset"),
            ...contextArgs,
          });
          const explicitEnvelopeFailure = isStructuredCloudflareErrorEnvelope(parsedBody);
          const err = new CloudflareUpstreamError(method, safePath, classification, {
            explicitEnvelopeFailure,
          });
          if (!(suppressNotFoundWarn && isConfirmedNotFound(classification, explicitEnvelopeFailure))) {
            logger.warn("Cloudflare API request failed", {
              event: "cloudflare.api.error",
              method,
              path: safePath,
              ...err.toSafeTelemetry(),
            });
          }
          throw err;
        }

        const text = await readCloudflareResponseTextCappedInternal({
          response, method, safePath,
          ...(maxResponseBytes !== undefined ? { maxBytes: maxResponseBytes } : {}),
          ...(compactBase64 ? { compactBase64 } : {}),
          fatalUtf8: true, logMessage: "Cloudflare API response body read failed", logger,
        });
        const validated = validateCloudflareJsonEnvelope({
          resp: response,
          method,
          pathname,
          safePath,
          text,
          ...contextArgs,
          logger,
          emptyBodyMessage: "Cloudflare API returned unexpected empty body",
          invalidJsonMessage: "Cloudflare API returned invalid JSON",
          envelopeErrorMessage: "Cloudflare API envelope unsuccessful",
          missingResultMessage: "Cloudflare API envelope missing expected result",
        });
        const matchedRoute = matchCloudflareOperationRoute(method, pathname);
        const projectedData =
          validated.kind === "no-body"
            ? { success: true, errors: [], messages: [], result: null }
            : applyResponseProjection(
                validated.parsed,
                matchedRoute?.responseProjection?.omitFields,
              );
        // Return an empty body to the kit client so the body is read and validated once.
        validatedReply = {
          status: response.status,
          data: projectedData,
        };
        return new Response(null, {
          status: response.status,
          headers: cloneSafeJsonHeaders(response.headers),
        });
      },
    });
    const methodFn = (
      oneShot as Partial<Record<ClientMethod, (p: unknown, i?: unknown) => Promise<unknown>>>
    )[clientMethod];
    if (typeof methodFn !== "function") {
      return Promise.reject(
        new CloudflarePreDispatchRequestError(
          `Cloudflare API client does not support HTTP method ${clientMethod.toUpperCase()}.`,
        ),
      );
    }
    return (init === undefined ? methodFn(path) : methodFn(path, init)).then(
      (reply) => {
        if (validatedReply !== undefined && isPlainRecord(reply)) {
          return {
            ...reply,
            status: validatedReply.status,
            data: validatedReply.data,
          };
        }
        return reply;
      },
      (err: unknown) => {
            if (
              !attemptDispatched &&
              !(err instanceof CloudflarePreDispatchAbortError) &&
              !(err instanceof CloudflarePreDispatchRequestError) &&
              !(err instanceof CloudflareAuthUnavailableError) &&
              !(err instanceof CloudflareTransportError) &&
              !(err instanceof CloudflareUpstreamError)
            ) {
          // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw header, credential, or request-setup text in pre-dispatch errors
          throw new CloudflarePreDispatchRequestError(
            `Cloudflare ${clientMethod.toUpperCase()} request construction failed before dispatch.`,
          );
        }
        throw err;
      },
    );
  };

  const client: Partial<Record<ClientMethod, (path: unknown, init?: unknown) => Promise<unknown>>> =
    {};
  for (const method of CLIENT_METHODS) {
    client[method] = (path: unknown, init?: unknown) => invoke(method, path, init);
  }
  return client as CloudflareApiClient;
}

/**
 * Wraps a typed client call (`client.get(...)`, etc.) and returns `null` on HTTP 404.
 */
export async function orNullOnNotFound<T>(call: () => Promise<{ data: T }>): Promise<T | null> {
  try {
    return (await call()).data;
  } catch (err) {
    if (err instanceof CloudflareUpstreamError && isConfirmedNotFound(err.classification, err.explicitEnvelopeFailure)) {
      return null;
    }
    throw err;
  }
}
