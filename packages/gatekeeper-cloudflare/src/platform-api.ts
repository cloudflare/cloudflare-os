/**
 * Shared Cloudflare Platform REST client and three-outcome mutation runner.
 *
 * All JSON Cloudflare API operations should prefer the typed OpenAPI client in
 * `cloudflare-client.ts`; `cfApiFetch` is retained for multipart `FormData` version uploads
 * (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`) and `runCloudflareMutation`
 * + `classifyCloudflarePreDispatchError` provide the canonical 3-outcome mutation wrapper backed by
 * `@gadgets/gatekeeper-kit/transport-policy`.
 */
import { ActionApplyError, type ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import type {
  GatekeeperExecutionOutcomeSpec,
  SliceMetadataSpec,
} from "@gadgets/gatekeeper-kit/policy";
import {
  classifyPreDispatchToActionError,
  runMutationWithOutcome,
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
  isConfirmedPermissionRefusal,
  isStructuredCloudflareErrorEnvelope,
  readCloudflareErrorBodyJson,
  readCloudflareResponseTextCapped,
  resolveCloudflareRequestTimeoutMs,
  setBearerAuthorizationHeader,
  throwIfCloudflareChallengeResponse,
  throwIfIneligible401Refresh,
  validateCloudflareJsonEnvelope,
  type AccessTokenOptions,
} from "./cloudflare-client.js";
import { CF_OPERATIONS } from "./metadata/generated/cf-catalog.js";
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareUpstreamError,
  classifyCloudflareUpstreamError,
  sanitizeCloudflareApiPathForError,
} from "./metadata/remediation.js";
import { VENDOR_ID } from "./vendor.js";

export {
  CF_API_BASE,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  CloudflareTransportError,
  type AccessTokenOptions,
};

export const DEFAULT_NON_IDEMPOTENT_OUTCOME_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]
    .executionOutcome!;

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

export interface CfApiFetchOptions {
  /** Replayable request body or a factory invoked on each attempt (including 401 auth retries). */
  body?: ReplayableCfApiBody | (() => ReplayableCfApiBody);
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

/**
 * Performs an authenticated Cloudflare REST v4 call returning `result` from a standard envelope.
 * Throws `CloudflareUpstreamError` on any non-2xx status or `success: false` response, logging
 * only safe numeric error codes and status metadata.
 *
 * Multipart version uploads (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`)
 * without `allowNotFound: true` always validate `result.id` as a UUID via the compiled
 * `VERSION_UPLOAD_RESPONSE_SHAPE` and return `{ id }` (never promising unvalidated fields).
 */
export async function cfApiFetch(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>),
  method: "POST",
  path: WorkerVersionUploadApiPath,
  init?: CfApiFetchOptions & { allowNotFound?: false },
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
  if (typeof ReadableStream !== "undefined" && (init?.body as unknown) instanceof ReadableStream) {
    throw new ActionApplyError(
      "Cloudflare request body must be replayable or provided via a body factory for auth retries.",
    );
  }
  const prepareBody = (): ReplayableCfApiBody | undefined => {
    if (typeof init?.body !== "function") return init?.body;
    let built: ReplayableCfApiBody;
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
    return built;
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
