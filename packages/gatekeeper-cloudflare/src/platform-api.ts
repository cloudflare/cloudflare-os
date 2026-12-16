// Shared Cloudflare Platform REST client and three-outcome mutation runner.
// Every HTTP failure and `success: false` envelope flows through `classifyCloudflareUpstreamError`
// so raw upstream messages are never leaked to agents or logs.

import { ActionApplyError } from "@gadgets/gatekeeper-kit/actions";
import type {
  GatekeeperExecutionOutcomeSpec,
  SliceMetadataSpec,
} from "./metadata/overlay-policy.js";
import {
  classifyPreDispatchToActionError,
  runMutationWithOutcome,
  type MutationErrorAdapter,
} from "./transport-policy.js";
import { VENDOR_ID } from "./vendor.js";
import { obsContext } from "./observability.js";
import {
  CF_API_BASE,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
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
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  CloudflareUpstreamError,
  classifyCloudflareUpstreamError,
  sanitizeCloudflareApiPathForError,
} from "./metadata/remediation.js";
import { CF_OPERATIONS } from "./metadata/generated/cf-catalog.js";

export {
  CF_API_BASE,
  CloudflareAuthUnavailableError,
  CloudflarePreDispatchAbortError,
  CloudflarePreDispatchRequestError,
  CloudflareResponseBodyReadError,
  type AccessTokenOptions,
};

const DEFAULT_NON_IDEMPOTENT_OUTCOME_SPEC =
  CF_OPERATIONS["POST /accounts/{account_id}/workers/scripts/{script_name}/versions"]!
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
 * Shared authenticated Cloudflare HTTP dispatcher: performs pre-dispatch abort checks, token
 * acquisition, request construction, interstitial challenge detection, and single 401 token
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
    try {
      const headers = new Headers(params.headers);
      if (body instanceof FormData) headers.delete("Content-Type");
      else if (body !== undefined && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      setBearerAuthorizationHeader(headers, token);
      const timeoutSignal = AbortSignal.timeout(params.timeoutMs);
      const signal = params.signal ? AbortSignal.any([params.signal, timeoutSignal]) : timeoutSignal;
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
    return fetch(request);
  };

  checkPreDispatchAbort();
  const canRetryAuth = typeof params.tokenOrGetter === "function";
  const initialToken = canRetryAuth
    ? await resolvePlatformToken(params.tokenOrGetter, { forceRefresh: false })
    : params.tokenOrGetter;
  const ctxArgs = {
    method: params.method,
    path: params.path,
    ...(params.slice ? { slice: params.slice } : {}),
    ...(params.boundValues ? { boundValues: params.boundValues } : {}),
    logger,
  };
  const challengeArgs = {
    ...ctxArgs,
    ...(params.challengeLogMessage ? { logMessage: params.challengeLogMessage } : {}),
  };
  let resp = await send(initialToken);
  await throwIfCloudflareChallengeResponse({ resp, ...challengeArgs });
  if (resp.status === 401 && canRetryAuth) {
    await throwIfIneligible401Refresh({ resp, ...ctxArgs, logMessage: params.permissionRefusalLogMessage });
    const refreshed = await resolvePlatformToken(params.tokenOrGetter, {
      forceRefresh: true,
      staleToken: initialToken,
    });
    resp = await send(refreshed);
    await throwIfCloudflareChallengeResponse({ resp, ...challengeArgs });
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
 * Handles a non-2xx Cloudflare platform response: returns `true` only when `allowNotFound` is set
 * and the provider returned an explicit 404 `resource_not_found` envelope; otherwise throws a
 * classified `CloudflareUpstreamError`.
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
  });
  const classification = classifyCloudflareUpstreamError({
    status: params.resp.status,
    method: params.method,
    path: params.safePath,
    ...(params.slice ? { slice: params.slice } : {}),
    ...(params.boundValues ? { boundValues: params.boundValues } : {}),
    body,
    retryAfterHeader: params.resp.headers.get("Retry-After"),
    rateLimitResetHeader: params.resp.headers.get("X-RateLimit-Reset"),
  });
  const explicitEnvelopeFailure = isStructuredCloudflareErrorEnvelope(body);
  if (
    params.allowNotFound &&
    params.resp.status === 404 &&
    isConfirmedNotFound(classification, explicitEnvelopeFailure)
  ) {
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
   * Request deadline in milliseconds (defaults to the matched operation's
   * compiled `executionOutcome.timeoutMs`, falling back to `CF_API_TIMEOUT_MS`).
   */
  timeoutMs?: number;
  /** Optional caller abort signal combined with the request timeout. */
  signal?: AbortSignal;
  /** When true, returns `null` on HTTP 404 instead of throwing `CloudflareUpstreamError`. */
  allowNotFound?: boolean;
  /**
   * Explicit query option for `POST /accounts/{account_id}/workers/scripts/{script_name}/versions`.
   * Sends `bindings_inherit=strict` so Cloudflare fails the upload instead of silently dropping
   * unresolved inherited bindings, while keeping raw query strings forbidden in `path`.
   */
  bindingsInherit?: "strict";
}

const CF_API_ORIGIN = new URL(CF_API_BASE).origin;
const CF_API_PREFIX = `${new URL(CF_API_BASE).pathname.replace(/\/$/, "")}/`;

const hasCharMatching = (value: string, pred: (code: number) => boolean): boolean => {
  for (let i = 0; i < value.length; i++) if (pred(value.charCodeAt(i))) return true;
  return false;
};
const hasDisallowedApiPathChar = (v: string) => hasCharMatching(v, (c) => c <= 0x20 || c === 0x7f || c === 0x3f || c === 0x23 || c === 0x5c);
const hasControlChar = (v: string) => hasCharMatching(v, (c) => c <= 0x1f || c === 0x7f);

const WORKER_SCRIPT_VERSIONS_UPLOAD_PATH_RE =
  /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/versions$/;

/**
 * Validates that `path` is a strict relative API path staying under `CF_API_BASE` (`/client/v4/`)
 * with no traversal segments, query/fragment smuggling, backslashes, or whitespace/control chars.
 */
function buildValidatedCfApiUrl(
  path: string,
  options?: { method?: string; bindingsInherit?: "strict" },
): string {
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
  if (options?.bindingsInherit !== undefined) {
    if (options.bindingsInherit !== "strict") {
      throw new ActionApplyError(
        "Cloudflare bindingsInherit option only supports the value 'strict'.",
      );
    }
    if (
      options.method?.toUpperCase() !== "POST" ||
      !WORKER_SCRIPT_VERSIONS_UPLOAD_PATH_RE.test(path)
    ) {
      throw new ActionApplyError(
        "Cloudflare bindingsInherit option is only supported on POST /accounts/{account_id}/workers/scripts/{script_name}/versions.",
      );
    }
    parsed.searchParams.set("bindings_inherit", options.bindingsInherit);
  }
  return parsed.toString();
}

/** Route path shape for multipart Worker version uploads (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`). */
export type WorkerVersionUploadApiPath =
  `/accounts/${string}/workers/scripts/${string}/versions`;

/**
 * Performs an authenticated Cloudflare REST v4 call returning `result` from a standard envelope.
 * Throws `CloudflareUpstreamError` on any non-2xx status or `success: false` response, logging
 * only safe numeric error codes and status metadata.
 *
 * Multipart version uploads (`POST /accounts/{account_id}/workers/scripts/{script_name}/versions`)
 * without `allowNotFound: true` always validate and return a non-empty `T`; other routes may
 * legitimately resolve to `null` (bodyless `DELETE` / `allowNotFound: true`) or `undefined`
 * (optional-result routes).
 */
export async function cfApiFetch<T>(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>),
  method: "POST",
  path: WorkerVersionUploadApiPath,
  init?: CfApiFetchOptions & { allowNotFound?: false },
): Promise<T>;
export async function cfApiFetch<T>(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>),
  method: string,
  path: string,
  init?: CfApiFetchOptions,
): Promise<T | null | undefined>;
export async function cfApiFetch<T>(
  tokenOrGetter: string | ((options?: AccessTokenOptions) => Promise<string>),
  method: string,
  path: string,
  init?: CfApiFetchOptions,
): Promise<T | null | undefined> {
  const url = buildValidatedCfApiUrl(path, {
    method,
    bindingsInherit: init?.bindingsInherit,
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
  return (validated.kind === "no-body" ? null : validated.parsed["result"]) as T;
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
        permissionFailure: kind === "missing_permission",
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
