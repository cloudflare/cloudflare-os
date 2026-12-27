/**
 * Typed Cloudflare v4 REST client powered by `@gadgets/gatekeeper-kit/http`
 * (`createOpenAPIClient` + `scopeTo`) and the `gatekeeper-openapi-schema` types in
 * `./openapi/index.d.ts`.
 *
 * Responsibilities:
 * 1. Injects Bearer auth per request (supporting both static tokens and async token resolvers),
 *    translating credential-acquisition failures to `CloudflareAuthUnavailableError` so
 *    pre-dispatch auth outages stay retryable.
 * 2. Enforces bounded body reads (`readBytesCapped`) and strict Cloudflare v4 envelope
 *    validation (`success: true`, `responseShape` from `metadata/routes.ts`)
 *    without per-route regex tables.
 * 3. Routes every HTTP failure and envelope rejection through `classifyCloudflareUpstreamError`
 *    so raw upstream error messages never leak to agents, approvers, or logs.
 * 4. Enforces `redirect: "manual"` and a per-request timeout via `AbortSignal.timeout`.
 * 5. Performs a single token-refresh retry on HTTP 401 when given a token-provider callback.
 */
import {
  createOpenAPIClient,
  scopeTo as kitScopeTo,
  type Client,
  type OperationOf,
} from "@gadgets/gatekeeper-kit/http";
import type { SliceMetadataSpec } from "./metadata/types";
import { validateResponseResult } from "./metadata/api-routes";
import {
  readBytesCapped,
  ResponseTooLargeError,
} from "@gadgets/gatekeeper-kit/response-body";
import {
  CLOUDFLARE_PERMISSION_REFUSAL_CODES,
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareUpstreamError,
  classifyCloudflareUpstreamError,
  isCloudflareChallengeHeader,
  isStructuredCloudflareErrorEnvelope,
  matchCloudflareOperationRoute,
  sanitizeCloudflareApiPathForError,
} from "./metadata/remediation";
import { obsContext } from "./observability";
import type { Api } from "./openapi/index.d.ts";
import { VENDOR_ID } from "./vendor";

export type CloudflareApiClient = Client<Api>;
export const CF_API_BASE = "https://api.cloudflare.com/client/v4";
export const CF_API_TIMEOUT_MS = 30_000;
export const DOWNLOAD_SCRIPT_MAX_BYTES = 2 * 1024 * 1024;
/**
 * Response byte budget for `GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules`.
 * Base64 inflates decoded module bytes by 4/3, plus JSON envelope and metadata overhead, so a
 * decoded bundle up to `DOWNLOAD_SCRIPT_MAX_BYTES` (2 MiB) always fits. A slightly larger one can
 * too when it needs less overhead: this bounds memory, not the exact decoded size.
 */
export const MAX_VERSION_MODULES_RESPONSE_BYTES =
  Math.ceil((DOWNLOAD_SCRIPT_MAX_BYTES * 4) / 3) + 512 * 1024;
/**
 * The budget when that read also asks for source maps, which are often several times the size of
 * the code. An upload copies them, so a large map must not make small code impossible to edit.
 */
export const MAX_VERSION_SOURCE_MAPS_RESPONSE_BYTES = 12 * 1024 * 1024;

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
    classification.confidence === "exact-code" &&
    !classification.observerIndeterminate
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
  // An unread code could be the permission refusal that the check below looks for.
  if (classification.codesTruncated) return false;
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
        ? "Cloudflare API request refused with confirmed permission error"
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
 * JSON syntax, `{ success: true }` envelope semantics, and the `responseShape`
 * in `metadata/routes.ts`.
 */
export function validateCloudflareJsonEnvelope(params: {
  readonly resp: Response;
  readonly method: string;
  readonly pathname: string;
  readonly safePath: string;
  readonly bytes: Uint8Array;
  readonly slice?: CloudflareClientContext["slice"];
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly logger?: CloudflareWarnLogger;
  readonly emptyBodyMessage: string;
  readonly invalidJsonMessage: string;
  readonly envelopeErrorMessage: string;
  readonly missingResultMessage: string;
}): Record<string, unknown> {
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

  // Accepted is not applied, and no route here documents a 202.
  if (params.resp.status === 202) {
    fail("cloudflare.api.incomplete_status", "Cloudflare API returned HTTP 202 Accepted");
  }
  if (params.bytes.length === 0) fail("cloudflare.api.empty_body", params.emptyBodyMessage);

  let parsed: unknown;
  try {
    parsed = JSON.parse(decodeUtf8(params.bytes));
  } catch {
    // Never let the parse error echo raw upstream body excerpts.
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

  // The generated types declare both as arrays, so callers must not meet the null.
  parsed["errors"] ??= [];
  parsed["messages"] ??= [];
  const hasResult = Object.hasOwn(parsed, "result");
  const validation = validateResponseResult(shape, hasResult, parsed["result"]);
  if (!validation.ok) {
    if (validation.reason === "missing_result") {
      fail(
        "cloudflare.api.missing_result",
        params.missingResultMessage,
      );
    }
    fail(
      "cloudflare.api.invalid_result",
      params.envelopeErrorMessage,
    );
  }

  return parsed;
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
export class CloudflareResponseBodyReadError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;

  constructor(status: number, method: string, path: string, message: string) {
    super(message);
    this.name = "CloudflareResponseBodyReadError";
    this.status = status;
    this.method = method;
    this.path = path;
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
 * Reads an upstream response body up to `maxBytes`. An interrupted or oversized read throws a
 * sanitized `CloudflareResponseBodyReadError`, so an indeterminate transport failure is never
 * downgraded into a confirmed denial or 404 absence.
 */
async function readCloudflareResponseBytes(params: {
  readonly response: Response;
  readonly method: string;
  readonly safePath: string;
  readonly maxBytes?: number;
  readonly logMessage: string;
  readonly logger?: CloudflareWarnLogger;
}): Promise<Uint8Array> {
  try {
    return await readBytesCapped(params.response, params.maxBytes);
  } catch (err) {
    await params.response.body?.cancel().catch(() => {});
    const failureKind =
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
    );
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes);
}

/** Parses an error body as JSON, or returns `undefined` so callers classify it by HTTP status. */
export async function readCloudflareErrorBodyJson(params: {
  readonly response: Response;
  readonly method: string;
  readonly safePath: string;
  readonly maxBytes?: number;
  readonly logger?: CloudflareWarnLogger;
}): Promise<unknown> {
  const bytes = await readCloudflareResponseBytes({
    response: params.response,
    method: params.method,
    safePath: params.safePath,
    ...(params.maxBytes !== undefined ? { maxBytes: params.maxBytes } : {}),
    logMessage: "Cloudflare API error response body read failed",
    ...(params.logger ? { logger: params.logger } : {}),
  });
  try {
    // A lenient decode can turn a corrupt body into valid JSON, whose codes would then confirm a
    // denial or an absence. Treat it as unreadable instead.
    return JSON.parse(decodeUtf8(bytes));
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
 * Creates a typed Cloudflare v4 REST client with strict envelope validation and
 * error classification. Narrow it per resource with `scopeTo(client, ...)`.
 */
export function createCloudflareClient(
  tokenOrGetter: CloudflareTokenProvider,
  context?: CloudflareClientContext,
  options?: CloudflareClientOptions,
): CloudflareApiClient {
  const baseUrl = options?.baseUrl ?? CF_API_BASE;
  const maxResponseBytes = options?.maxResponseBytes;
  const timeoutMs = options?.timeoutMs ?? CF_API_TIMEOUT_MS;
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
      fetch: async (request: Request): Promise<Response> => {
        validatedReply = undefined;
        const pathname = stripBasePath(request.url, baseUrl);
        const safePath = sanitizeCloudflareApiPathForError(pathname);
        const method = request.method.toUpperCase();
        if (
          maxResponseBytes !== undefined &&
          (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes <= 0)
        ) {
          throw new CloudflarePreDispatchRequestError(
            "Cloudflare API client maxResponseBytes must be a positive safe integer.",
          );
        }
        // The types already rule these calls out, but a cast gets past them. The response would then
      // skip the reply check, or reach a JSON parser that cannot read it after a write was sent.
      const route = matchCloudflareOperationRoute(method, pathname);
      if (!route || route.openapiClient === false) {
        throw new CloudflarePreDispatchRequestError(
          `Cloudflare API client refused ${method} ${safePath}: metadata/routes.ts does not declare it.`,
        );
      }
      // A GET can still be declared a write: it may change state or return a secret.
      if (mode === "read" && (method !== "GET" || route.access !== "read")) {
          throw new CloudflarePreDispatchRequestError(
            `Read-only Cloudflare API client refused ${method} ${safePath} (pass mode: "write" only inside approved apply()).`,
          );
        }
        const send = async (req: Request, token: string): Promise<Response> => {
          attemptDispatched = false;
          let outbound: Request;
          try {
            const headers = new Headers(req.headers);
            setBearerAuthorizationHeader(headers, token);
            const signal = AbortSignal.timeout(timeoutMs);
            outbound = new Request(req, { headers, redirect: "manual", signal });
          } catch (err) {
            if (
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
          attemptDispatched = true;
          try {
            return await globalThis.fetch(outbound);
          } catch (err) {
            const failureKind =
              err instanceof Error && err.name === "TimeoutError"
                ? "timeout"
                : err instanceof Error && err.name === "AbortError"
                  ? "aborted"
                  : "network_error";
            const matchedRoute = matchCloudflareOperationRoute(method, pathname);
            const mayHaveMutated =
              matchedRoute !== undefined ? matchedRoute.access !== "read" : method !== "GET";
      logger.warn("Cloudflare API transport failed", {
        event: "cloudflare.api.transport_failed",
        method,
        path: safePath,
        failureKind,
      });
            // oxlint-disable-next-line eslint/preserve-caught-error -- avoid leaking raw URL, credentials, or bound identifiers from fetch transport errors
            throw new CloudflareTransportError({
              method,
              path: safePath,
              failureKind,
              mayHaveMutated,
            });
          }
        };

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

        const bytes = await readCloudflareResponseBytes({
          response,
          method,
          safePath,
          ...(maxResponseBytes !== undefined ? { maxBytes: maxResponseBytes } : {}),
          logMessage: "Cloudflare API response body read failed",
          logger,
        });
        const validated = validateCloudflareJsonEnvelope({
          resp: response,
          method,
          pathname,
          safePath,
          bytes,
          ...contextArgs,
          logger,
          emptyBodyMessage: "Cloudflare API returned unexpected empty body",
          invalidJsonMessage: "Cloudflare API returned invalid JSON",
          envelopeErrorMessage: "Cloudflare API envelope unsuccessful",
          missingResultMessage: "Cloudflare API envelope missing expected result",
        });
        // Return an empty body to the kit client so the body is read and validated once.
        validatedReply = {
          status: response.status,
          data: validated,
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
