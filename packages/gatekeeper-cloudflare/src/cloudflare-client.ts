/**
 * Typed Cloudflare v4 REST client powered by `@gadgets/gatekeeper-kit/http`
 * (`createOpenAPIClient` + `scopeTo`) and the `gatekeeper-openapi-schema` types in
 * `./openapi/index.d.ts`.
 *
 * Responsibilities:
 *  1. Injects Bearer auth per request (supporting both static tokens and async token resolvers),
 *     translating credential-acquisition failures to `CloudflareAuthUnavailableError` so
 *     pre-dispatch auth outages stay retryable.
 *  2. Enforces bounded body reads (`readTextCapped`) and strict Cloudflare v4 envelope
 *     validation (`{ success: true, result, result_info?, errors, messages }`).
 *  3. Rejects empty/204 bodies (unless explicitly allowed), invalid JSON (without leaking raw
 *     upstream text in `SyntaxError` messages), non-object payloads, non-`true` `success`, and
 *     missing/null `result` on routes whose OpenAPI response requires a non-null `result`.
 *  4. Routes every HTTP failure and envelope rejection through `classifyCloudflareUpstreamError`
 *     so raw upstream error messages never leak to agents, approvers, or logs.
 *  5. Enforces `redirect: "manual"` and a per-request timeout via `AbortSignal.timeout`.
 *  6. Performs a single token-refresh retry on HTTP 401 when given a token-provider callback.
 */

import { createOpenAPIClient, scopeTo as kitScopeTo, type Client, type OperationOf } from "@gadgets/gatekeeper-kit/http";
import { readTextCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import {
  classifyCloudflareUpstreamError,
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareUpstreamError,
  isCloudflareChallengeHeader,
  isStructuredCloudflareErrorEnvelope,
  matchCloudflareOperationRoute,
  sanitizeCloudflareApiPathForError,
} from "./metadata/remediation.js";
import { CF_OPERATIONS } from "./metadata/generated/cf-catalog.js";
import { obsContext } from "./observability.js";
import type { Api } from "./openapi/index.d.ts";
import type { SliceMetadataSpec } from "./metadata/overlay-policy.js";
import { VENDOR_ID } from "./vendor.js";

export type CloudflareApiClient = Client<Api>;

export const CF_API_BASE = "https://api.cloudflare.com/client/v4";

export const CF_API_TIMEOUT_MS = 30_000;

const DOWNLOAD_SCRIPT_MAX_BYTES =
  CF_OPERATIONS["GET /accounts/{account_id}/workers/scripts/{script_name}"].blobTransport
    ?.maxBytes ?? 2 * 1024 * 1024;
/**
 * Response byte budget for `GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules`.
 * Base64 inflates decoded module bytes by 4/3, plus JSON envelope and metadata overhead, so a
 * decoded bundle up to `DOWNLOAD_SCRIPT_MAX_BYTES` (2 MiB) fits through `readTextCapped` before
 * `parseVersionModulesContent` enforces the exact decoded byte limit.
 */
export const MAX_VERSION_MODULES_RESPONSE_BYTES =
  Math.ceil((DOWNLOAD_SCRIPT_MAX_BYTES * 4) / 3) + 512 * 1024;

export { CLOUDFLARE_ROUTING_FAILURE_CODES, isStructuredCloudflareErrorEnvelope };

/**
 * Returns true when Cloudflare returned a documented exact-code permission refusal
 * (for example HTTP 401 with code 10023 on Delete Worker or code 9109), which must
 * fail immediately as a refusal rather than refreshing/retrying as an expired token.
 */
export function isConfirmedPermissionRefusal(
  classification: CloudflareUpstreamError["classification"],
): boolean {
  return (
    classification.kind === "missing_permission" &&
    classification.confidence === "exact-code"
  );
}

type ResponseProjectionSegment =
  | { readonly kind: "prop"; readonly name: string }
  | { readonly kind: "array" }
  | { readonly kind: "wildcard" };

function parseResponseProjectionPath(fieldPath: string): readonly ResponseProjectionSegment[] {
  const segments: ResponseProjectionSegment[] = [];
  for (const rawSeg of fieldPath.split(".")) {
    let seg = rawSeg;
    let arrayDepth = 0;
    while (seg.endsWith("[]")) {
      seg = seg.slice(0, -2);
      arrayDepth += 1;
    }
    if (seg === "*") {
      segments.push({ kind: "wildcard" });
    } else if (seg.length > 0) {
      segments.push({ kind: "prop", name: seg });
    }
    for (let i = 0; i < arrayDepth; i++) {
      segments.push({ kind: "array" });
    }
  }
  return segments;
}

function omitProjectionPath(
  current: unknown,
  segments: readonly ResponseProjectionSegment[],
  index: number,
): unknown {
  if (current === null || current === undefined || index >= segments.length) return current;
  const seg = segments[index]!;
  const isLast = index === segments.length - 1;
  if (seg.kind === "array") {
    if (!Array.isArray(current)) return current;
    if (isLast) return [];
    let changed = false;
    const next = current.map((item) => {
      const updated = omitProjectionPath(item, segments, index + 1);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : current;
  }
  if (typeof current !== "object" || Array.isArray(current)) return current;
  const record = current as Record<string, unknown>;
  if (seg.kind === "wildcard") {
    if (isLast) return {};
    let changed = false;
    const copy: Record<string, unknown> = {};
    for (const key of Object.keys(record)) {
      const existing = record[key];
      const updated = omitProjectionPath(existing, segments, index + 1);
      if (updated !== existing) changed = true;
      copy[key] = updated;
    }
    return changed ? copy : current;
  }
  if (!Object.hasOwn(record, seg.name)) return current;
  if (isLast) {
    const copy = { ...record };
    delete copy[seg.name];
    return copy;
  }
  const existing = record[seg.name];
  const updated = omitProjectionPath(existing, segments, index + 1);
  if (updated === existing) return current;
  return { ...record, [seg.name]: updated };
}

/**
 * Enforces compiled `responseProjection.omitFields` on a parsed Cloudflare JSON envelope
 * at the client boundary so omitted sensitive fields never reach downstream callers.
 */
export function applyResponseProjection<T>(
  parsed: T,
  omitFields: readonly string[] | undefined,
): T {
  if (!omitFields || omitFields.length === 0) return parsed;
  let current: unknown = parsed;
  for (const fieldPath of omitFields) {
    const segments = parseResponseProjectionPath(fieldPath);
    if (segments.length > 0) {
      current = omitProjectionPath(current, segments, 0);
    }
  }
  return current as T;
}

/**
 * Returns true when an HTTP 401 response carries confirmed exact-code evidence
 * of rejected credentials (such as `10000`, `6003`, `6100`, `6111`, `9103`, or
 * `9106`) and should trigger a forced OAuth token refresh and retry. Non-provider
 * proxy/WAF 401s, unknown/status-fallback 401s, gateway routing failures
 * (`7000`/`7003`), rate-limited 401s (`971`), and confirmed exact-code permission
 * refusals (`9109`, `10023`) must fail immediately without evicting a usable
 * cached token or invalidating observer caches.
 */
function isConfirmedAuthFailureForRefresh(
  classification: CloudflareUpstreamError["classification"],
): boolean {
  return (
    classification.kind === "authentication_failed" &&
    classification.confidence === "exact-code" &&
    !classification.codes.some((code) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(code))
  );
}

export function isEligibleFor401TokenRefresh(
  body: unknown,
  classification: CloudflareUpstreamError["classification"],
): boolean {
  return (
    isStructuredCloudflareErrorEnvelope(body) && isConfirmedAuthFailureForRefresh(classification)
  );
}

/**
 * Returns true when a caught error is a structured Cloudflare HTTP 401
 * exact-code authentication failure eligible for a forced OAuth token refresh
 * and retry.
 */
export function isEligibleFor401ErrorRefresh(err: unknown): boolean {
  return (
    err instanceof CloudflareUpstreamError &&
    err.classification.httpStatus === 401 &&
    err.explicitEnvelopeFailure &&
    isConfirmedAuthFailureForRefresh(err.classification)
  );
}

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare.client",
  vendorId: VENDOR_ID,
});
export type { Api, OperationOf };

type CloudflareWarnLogger = Pick<typeof logger, "warn">;

/** Shared parameters for throwing and logging a classified `CloudflareUpstreamError`. */
export interface ThrowClassifiedCloudflareErrorParams {
  readonly status: number;
  readonly method: string;
  readonly safePath: string;
  readonly body?: unknown;
  readonly retryAfterHeader?: string | null;
  readonly rateLimitResetHeader?: string | null;
  readonly cfMitigatedHeader?: string | null;
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly explicitEnvelopeFailure?: boolean;
  readonly interstitialChallenge?: boolean;
  readonly logger?: CloudflareWarnLogger;
  readonly logMessage?: string;
  readonly event?: string;
}

/**
 * Classifies an upstream failure, logs structured safe telemetry when requested, and throws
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
  if (params.logger && params.logMessage && params.event) {
    params.logger.warn(params.logMessage, {
      event: params.event,
      ...err.toSafeTelemetry(),
    });
  }
  throw err;
}

/**
 * Inspects a response for a Cloudflare interstitial challenge header (`cf-mitigated`) and throws a
 * classified `CloudflareUpstreamError` immediately without retrying or refreshing credentials.
 */
export async function throwIfCloudflareChallengeResponse(params: {
  readonly resp: Response;
  readonly method: string;
  readonly path: string;
  readonly slice?: SliceMetadataSpec;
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
 * Inspects an HTTP 401 response before refreshing/retrying and throws immediately if the 401 is a
 * confirmed exact-code permission refusal, rate limit, gateway routing failure, or non-provider
 * proxy/WAF response.
 */
export async function throwIfIneligible401Refresh(params: {
  readonly resp: Response;
  readonly method: string;
  readonly path: string;
  readonly maxBytes?: number;
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly logger?: CloudflareWarnLogger;
  readonly logMessage: string;
}): Promise<void> {
  const safePath = sanitizeCloudflareApiPathForError(params.path);
  const body = await readCloudflareErrorBodyJson({
    response: params.resp,
    method: params.method,
    safePath,
    ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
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
        ? params.logMessage
        : "Cloudflare API HTTP 401 is not eligible for token refresh",
      event: "cloudflare.api.error",
    });
  }
}

type RouteRule = readonly [method: string, pattern: RegExp];

function matchesRoute(method: string, pathname: string, routes: readonly RouteRule[]): boolean {
  const upper = method.toUpperCase();
  const pathOnly = pathname.split("?", 1)[0] ?? pathname;
  return routes.some(([m, re]) => m === upper && re.test(pathOnly));
}

function hasMatchingStringField(result: unknown, key: string, re: RegExp): boolean {
  return isPlainRecord(result) && typeof result[key] === "string" && re.test(result[key]);
}

const VERSION_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const WORKER_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const NO_BODY_ROUTES: readonly RouteRule[] = [
  ["DELETE", /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+$/],
];
const NULL_OR_ABSENT_RESULT_ROUTES: readonly RouteRule[] = [
  ["DELETE", /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+$/],
  ["DELETE", /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/secrets\/[^/]+$/],
  ["DELETE", /^\/accounts\/[^/]+\/workers\/workers\/[^/]+$/],
];
const OPTIONAL_RESULT_ROUTES: readonly RouteRule[] = [
  ["PUT", /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/secrets$/],
  ["GET", /^\/user$/],
  ["GET", /^\/accounts\/[^/]+$/],
];
const OPTIONAL_RESULT_COLLECTION_ROUTES: readonly RouteRule[] = [
  ["GET", /^\/accounts$/],
  ["GET", /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/secrets$/],
];

const ROUTE_RESULT_VALIDATORS: readonly {
  readonly routes: readonly RouteRule[];
  readonly isValid: (result: unknown) => boolean;
  readonly logMessage: string;
  readonly event: string;
}[] = [
  {
    routes: [
      ["POST", /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/versions$/],
      ["POST", /^\/accounts\/[^/]+\/workers\/workers\/[^/]+\/versions$/],
    ],
    isValid: (r) => hasMatchingStringField(r, "id", VERSION_UUID_RE),
    logMessage: "Cloudflare version upload response missing valid version UUID",
    event: "cloudflare.api.invalid_upload_result",
  },
  {
    routes: [["POST", /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/deployments$/]],
    isValid: (r) => hasMatchingStringField(r, "id", VERSION_UUID_RE),
    logMessage: "Cloudflare deployment creation response missing valid deployment UUID",
    event: "cloudflare.api.invalid_deployment_result",
  },
  {
    routes: [["POST", /^\/accounts\/[^/]+\/workers\/workers\/?$/]],
    isValid: (r) => hasMatchingStringField(r, "id", WORKER_ID_RE),
    logMessage: "Cloudflare Worker creation response missing valid Worker ID",
    event: "cloudflare.api.invalid_worker_create_result",
  },
  {
    routes: [["POST", /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/subdomain$/]],
    isValid: (r) =>
      isPlainRecord(r) && typeof r["enabled"] === "boolean" && typeof r["previews_enabled"] === "boolean",
    logMessage: "Cloudflare Worker subdomain response missing required boolean flags",
    event: "cloudflare.api.invalid_subdomain_result",
  },
  {
    routes: OPTIONAL_RESULT_COLLECTION_ROUTES,
    isValid: (r) => r === undefined || Array.isArray(r),
    logMessage: "Cloudflare API collection response returned non-array result",
    event: "cloudflare.api.invalid_collection_result",
  },
];

/**
 * Validates a 2xx Cloudflare v4 REST JSON response body: enforces empty/204 route rules, JSON
 * syntax, `{ success: true }` envelope semantics, required `result` presence, and route-specific
 * result invariants.
 */
export function validateCloudflareJsonEnvelope(params: {
  readonly resp: Response;
  readonly method: string;
  readonly pathname: string;
  readonly safePath: string;
  readonly text: string;
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly logger: CloudflareWarnLogger;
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
    logger: params.logger,
  };
  const fail = (event: string, logMessage: string): never =>
    throwClassifiedCloudflareError({ ...baseErr, body: undefined, event, logMessage });
  if (params.resp.status === 202) {
    fail("cloudflare.api.incomplete_status", "Cloudflare API returned incomplete HTTP 202 Accepted");
  }
  if (params.resp.status === 204 || params.text.trim() === "") {
    if (
      (params.resp.status === 200 || params.resp.status === 204) &&
      matchesRoute(params.method, params.pathname, NO_BODY_ROUTES)
    ) {
      return { kind: "no-body" };
    }
    fail("cloudflare.api.empty_body", params.emptyBodyMessage);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(params.text);
  } catch {
    // Never let SyntaxError.message leak raw upstream response snippets.
    fail("cloudflare.api.invalid_json", params.invalidJsonMessage);
  }
  if (
    !isPlainRecord(parsed) ||
    parsed["success"] !== true ||
    !Array.isArray(parsed["errors"]) ||
    !Array.isArray(parsed["messages"])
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
  const resultMissing = !("result" in parsed) || parsed["result"] === undefined;
  const resultNull = parsed["result"] === null;
  if (matchesRoute(params.method, params.pathname, NULL_OR_ABSENT_RESULT_ROUTES)) {
    if (!resultMissing && !resultNull) fail("cloudflare.api.unexpected_result", params.envelopeErrorMessage);
  } else if (
    (resultMissing &&
      !matchesRoute(params.method, params.pathname, OPTIONAL_RESULT_ROUTES) &&
      !matchesRoute(params.method, params.pathname, OPTIONAL_RESULT_COLLECTION_ROUTES)) ||
    resultNull
  ) {
    fail("cloudflare.api.missing_result", params.missingResultMessage);
  }
  for (const validator of ROUTE_RESULT_VALIDATORS) {
    if (matchesRoute(params.method, params.pathname, validator.routes) && !validator.isValid(parsed["result"])) {
      fail(validator.event, validator.logMessage);
    }
  }
  return { kind: "ok", parsed };
}

/**
 * Thrown when the Cloudflare OAuth connection cannot supply an access token before
 * request dispatch (or during a 401 token refresh). Always retryable before dispatch.
 */
export class CloudflareAuthUnavailableError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CloudflareAuthUnavailableError";
  }
}

/**
 * Thrown when a caller's `AbortSignal` is already aborted before an HTTP request
 * is dispatched to Cloudflare. Always retryable before dispatch because no request
 * was sent upstream.
 */
export class CloudflarePreDispatchAbortError extends Error {
  constructor(message = "Cloudflare request was aborted before dispatch.", options?: ErrorOptions) {
    super(message, options);
    this.name = "CloudflarePreDispatchAbortError";
  }
}

/**
 * Thrown when typed request construction or client-side validation fails before any HTTP
 * request is dispatched to Cloudflare (for example, empty or dot path segments rejected by
 * `pathSegment`, out-of-scope routes, read-only mode violations, or unserializable payloads).
 * Always a deterministic pre-dispatch refusal, never an unknown post-dispatch outcome.
 */
export class CloudflarePreDispatchRequestError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "CloudflarePreDispatchRequestError";
  }
}

/**
 * Thrown when reading an upstream Cloudflare HTTP response body fails mid-stream
 * (for example a connection reset, timeout, or response size cap violation).
 * Because the provider error envelope could not be inspected, callers must treat
 * this failure as indeterminate rather than a confirmed denial or 404 absence.
 */
export class CloudflareResponseBodyReadError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;

  constructor(method: string, path: string, status: number, options?: ErrorOptions) {
    super(`Cloudflare ${method} ${path} response body read failed (HTTP ${status}).`, options);
    this.name = "CloudflareResponseBodyReadError";
    this.status = status;
    this.method = method;
    this.path = path;
  }
}

/**
 * Reads an upstream response body up to `maxBytes` and parses JSON when present.
 * Completed non-JSON bodies return `undefined` so callers can classify them by HTTP
 * status, whereas interrupted or oversized body reads throw a sanitized
 * `CloudflareResponseBodyReadError` so indeterminate transport failures are never
 * downgraded into confirmed denials or 404 absences.
 */
export async function readCloudflareResponseTextCapped(params: {
  readonly response: Response;
  readonly method: string;
  readonly safePath: string;
  readonly maxBytes?: number;
  readonly logMessage: string;
}): Promise<string> {
  try {
    return await readTextCapped(params.response, params.maxBytes);
  } catch (err) {
    await params.response.body?.cancel().catch(() => {});
    const failureKind =
      err instanceof ResponseTooLargeError
        ? "response_too_large"
        : err instanceof Error && err.name === "TimeoutError"
          ? "timeout"
          : err instanceof Error && err.name === "AbortError"
            ? "aborted"
            : "body_read_error";
    logger.warn(params.logMessage, {
      event: "cloudflare.api.body_read_failed",
      method: params.method,
      path: params.safePath,
      status: params.response.status,
      failureKind,
    });
    throw new CloudflareResponseBodyReadError(
      params.method,
      params.safePath,
      params.response.status,
      { cause: err },
    );
  }
}

export async function readCloudflareErrorBodyJson(params: {
  readonly response: Response;
  readonly method: string;
  readonly safePath: string;
  readonly maxBytes?: number;
}): Promise<unknown> {
  const text = await readCloudflareResponseTextCapped({
    ...params,
    logMessage: "Cloudflare API error response body read failed",
  });
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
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
    scoped = (
      kitScopeTo as (
        c: unknown,
        s: unknown,
      ) => Partial<Record<ClientMethod, (...args: unknown[]) => Promise<unknown>>>
    )(trackingInner, scope);
  } catch (err) {
    if (err instanceof CloudflarePreDispatchRequestError) throw err;
    // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw scope parameters in pre-dispatch errors
    throw new CloudflarePreDispatchRequestError(
      "Cloudflare API client scope configuration is invalid.",
    );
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
            err instanceof Error && err.message.startsWith("Path parameter ");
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

export function isConfirmedNotFound(
  classification: CloudflareUpstreamError["classification"],
  explicitEnvelopeFailure: boolean,
): boolean {
  return (
    classification.httpStatus === 404 &&
    classification.kind === "resource_not_found" &&
    classification.confidence === "exact-code" &&
    !classification.observerIndeterminate &&
    explicitEnvelopeFailure
  );
}

export function resolveCloudflareRequestTimeoutMs(
  method: string,
  pathname: string,
  explicitTimeoutMs?: number,
): number {
  return (
    explicitTimeoutMs ??
    matchCloudflareOperationRoute(method, pathname)?.executionOutcome?.timeoutMs ??
    CF_API_TIMEOUT_MS
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stripBasePath(url: string, baseUrl: string): string {
  try {
    const parsed = new URL(url);
    const base = new URL(baseUrl);
    const basePath = base.pathname.replace(/\/+$/, "");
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
 * Attaches the `Authorization: Bearer <token>` header without leaking malformed
 * credential values in native `Headers` validation errors. Failures throw
 * `CloudflareAuthUnavailableError` so mutations stay retryable until credentials
 * are refreshed or reconnected.
 */
export function setBearerAuthorizationHeader(headers: Headers, token: string): void {
  try {
    headers.set("Authorization", `Bearer ${token}`);
  } catch {
    // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw credential bytes from native Headers validation errors
    throw new CloudflareAuthUnavailableError(
      "Cloudflare access token is invalid for HTTP authorization.",
    );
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
    // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw OAuth token-endpoint diagnostics (e.g. provider error_description)
    throw new CloudflareAuthUnavailableError(
      "Cloudflare access token is unavailable before request dispatch.",
    );
  }
}

/**
 * Creates a typed OpenAPI client for Cloudflare's v4 REST API with strict envelope validation
 * and Layer-2 error classification. Narrow it per resource with `scopeTo(client, ...)`.
 */
export type CloudflareClientMode = "read" | "write";

export interface CloudflareClientOptions {
  readonly baseUrl?: string;
  readonly maxResponseBytes?: number;
  readonly timeoutMs?: number;
  /**
   * Enforces read-only (`GET`) vs mutating access at runtime.
   * Defaults to `"read"` so session read paths cannot invoke mutations; pass `"write"`
   * only inside approved action `apply()` handlers.
   */
  readonly mode?: CloudflareClientMode;
  /** Suppress `logger.warn` on expected 404 probes (e.g. checking whether a Worker exists). */
  readonly suppressNotFoundWarn?: boolean;
}

export function createCloudflareClient(
  tokenOrGetter: CloudflareTokenProvider,
  context?: CloudflareClientContext,
  options?: CloudflareClientOptions,
): CloudflareApiClient {
  const baseUrl = (options?.baseUrl ?? CF_API_BASE).replace(/\/+$/, "");
  const maxResponseBytes = options?.maxResponseBytes;
  const explicitTimeoutMs = options?.timeoutMs;
  const mode: CloudflareClientMode = options?.mode ?? "read";
  const suppressNotFoundWarn = options?.suppressNotFoundWarn === true;

  const invoke = (clientMethod: ClientMethod, path: unknown, init?: unknown): Promise<unknown> => {
    let attemptDispatched = false;
    let normalizedNoBodyStatus: number | undefined;
    const oneShot = createOpenAPIClient<Api>({
      baseUrl,
      ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
      fetch: async (request: Request, reqInit?: RequestInit): Promise<Response> => {
        normalizedNoBodyStatus = undefined;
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

      const requestTimeoutMs = resolveCloudflareRequestTimeoutMs(
        method,
        pathname,
        explicitTimeoutMs,
      );

      const send = async (req: Request, token: string): Promise<Response> => {
        attemptDispatched = false;
        checkPreDispatchAbort();
        let outbound: Request;
        try {
          const headers = new Headers(reqInit?.headers ?? req.headers);
          setBearerAuthorizationHeader(headers, token);
          const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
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
            // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw header or credential text from native Request/Headers validation errors
            throw new CloudflarePreDispatchRequestError(
              `Cloudflare ${method} ${safePath} request construction failed before dispatch.`,
            );
          }
          attemptDispatched = true;
          return globalThis.fetch(outbound);
        };

      checkPreDispatchAbort();
      const initialToken = await resolveClientToken(tokenOrGetter, {
        forceRefresh: false,
      });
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
            logMessage: "Cloudflare API request refused with confirmed permission error",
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
            maxBytes: maxResponseBytes,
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
              ...err.toSafeTelemetry(),
            });
          }
          throw err;
        }

        const text = await readCloudflareResponseTextCapped({
          response,
          method,
          safePath,
          ...(maxResponseBytes !== undefined ? { maxBytes: maxResponseBytes } : {}),
          logMessage: "Cloudflare API response body read failed",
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
        if (validated.kind === "no-body") {
          normalizedNoBodyStatus = response.status;
          // Return an empty body to the kit client so `maxResponseBytes` only applies
          // to upstream bytes, then synthesize the typed null-result envelope after the cap check.
          return new Response(null, {
            status: response.status,
            headers: cloneSafeJsonHeaders(response.headers),
          });
        }
        const matchedRoute = matchCloudflareOperationRoute(method, pathname);
        const omitFields = matchedRoute?.responseProjection?.omitFields;
        const projected =
          omitFields && omitFields.length > 0
            ? applyResponseProjection(validated.parsed, omitFields)
            : validated.parsed;
        const bodyText = projected === validated.parsed ? text : JSON.stringify(projected);
        return new Response(bodyText, {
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
        if (normalizedNoBodyStatus !== undefined && isPlainRecord(reply)) {
          return {
            ...reply,
            status: normalizedNoBodyStatus,
            data: { success: true, errors: [], messages: [], result: null },
          };
        }
        return reply;
      },
      (err: unknown) => {
        if (
          !attemptDispatched &&
          !(err instanceof CloudflarePreDispatchRequestError) &&
          !(err instanceof CloudflarePreDispatchAbortError) &&
          !(err instanceof CloudflareAuthUnavailableError) &&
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

