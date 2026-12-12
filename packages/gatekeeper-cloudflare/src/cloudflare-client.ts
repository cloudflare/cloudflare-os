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

import {
  createOpenAPIClient,
  scopeTo,
  type Client,
  type OperationOf,
} from "@gadgets/gatekeeper-kit/http";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import {
  classifyCloudflareUpstreamError,
  CloudflareUpstreamError,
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

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare.client",
  vendorId: VENDOR_ID,
});
export { scopeTo };
export type { Api, OperationOf };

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

/**
 * Routes in `./openapi/index.d.ts` whose 2xx Cloudflare v4 envelope legitimately omits
 * `result` or returns `result: null` (DELETE operations returning `WorkersApiResponseCommon`
 * or `WorkersApiResponseNullResult`).
 *
 * Verified at compile time against `src/openapi/index.d.ts` in
 * `__tests__/cloudflare-client.test.ts` so this list cannot drift when
 * `pnpm --filter @gadgets/cloudflare-gatekeeper generate:openapi` runs.
 */
export const NULL_OR_ABSENT_RESULT_ROUTE_PATTERNS = [
  {
    method: "DELETE",
    template: "/accounts/{account_id}/workers/scripts/{script_name}",
    pattern: /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+$/,
  },
  {
    method: "DELETE",
    template: "/accounts/{account_id}/workers/scripts/{script_name}/secrets/{secret_name}",
    pattern: /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+\/secrets\/[^/]+$/,
  },
  {
    method: "DELETE",
    template: "/accounts/{account_id}/workers/workers/{worker_id}",
    pattern: /^\/accounts\/[^/]+\/workers\/workers\/[^/]+$/,
  },
] as const satisfies ReadonlyArray<{
  readonly method: string;
  readonly template: string;
  readonly pattern: RegExp;
}>;

/**
 * Routes explicitly permitted to return HTTP 204 or an empty 2xx body.
 * Cloudflare's legacy Delete Worker endpoint (`DELETE /workers/scripts/{script_name}`)
 * documents a bodyless success response; empty 200/204 replies on listed routes are
 * normalized to a `WorkersApiResponseNullResult` envelope so response types stay aligned.
 */
export const NO_BODY_ROUTE_PATTERNS: ReadonlyArray<{
  readonly method: string;
  readonly template: string;
  readonly pattern: RegExp;
}> = [
  {
    method: "DELETE",
    template: "/accounts/{account_id}/workers/scripts/{script_name}",
    pattern: /^\/accounts\/[^/]+\/workers\/scripts\/[^/]+$/,
  },
];

export function isNullOrAbsentResultRoute(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  for (const entry of NULL_OR_ABSENT_RESULT_ROUTE_PATTERNS) {
    if (entry.method === upper && entry.pattern.test(pathname)) {
      return true;
    }
  }
  return false;
}

export function isNoBodyRoute(method: string, pathname: string): boolean {
  const upper = method.toUpperCase();
  for (const entry of NO_BODY_ROUTE_PATTERNS) {
    if (entry.method === upper && entry.pattern.test(pathname)) {
      return true;
    }
  }
  return false;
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
    throw new CloudflareAuthUnavailableError(
      "Cloudflare access token is unavailable before request dispatch.",
      { cause: err },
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
  const timeoutMs = options?.timeoutMs ?? CF_API_TIMEOUT_MS;
  const mode: CloudflareClientMode = options?.mode ?? "read";
  const suppressNotFoundWarn = options?.suppressNotFoundWarn === true;

  return createOpenAPIClient<Api>({
    baseUrl,
    ...(maxResponseBytes !== undefined ? { maxResponseBytes } : {}),
    fetch: async (request: Request, init?: RequestInit): Promise<Response> => {
      const pathname = stripBasePath(request.url, baseUrl);
      const method = (init?.method ?? request.method).toUpperCase();
      if (mode === "read" && method !== "GET") {
        throw new Error(
          `Read-only Cloudflare API client refused ${method} ${pathname} (pass mode: "write" only inside approved apply()).`,
        );
      }

      const checkPreDispatchAbort = () => {
        if (init?.signal?.aborted) {
          throw new CloudflarePreDispatchAbortError(
            "Cloudflare request was aborted before dispatch.",
            { cause: init.signal.reason },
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
        checkPreDispatchAbort();
        const headers = new Headers(init?.headers ?? req.headers);
        headers.set("Authorization", `Bearer ${token}`);
        const timeoutSignal = AbortSignal.timeout(timeoutMs);
        const signals: AbortSignal[] = [timeoutSignal];
        if (init?.signal) signals.push(init.signal);
        if (req.signal && req.signal !== init?.signal) signals.push(req.signal);
        const signal = AbortSignal.any(signals);
        return globalThis.fetch(new Request(req, { headers, redirect: "manual", signal }));
      };

      checkPreDispatchAbort();
      const initialToken = await resolveClientToken(tokenOrGetter, {
        forceRefresh: false,
      });
      const canRetryAuth = typeof tokenOrGetter === "function";
      let response = await send(canRetryAuth ? request.clone() : request, initialToken);

      if (response.status === 401 && canRetryAuth) {
        let parsed401Body: unknown;
        try {
          const text401 = await readTextCapped(response, maxResponseBytes);
          if (text401) parsed401Body = JSON.parse(text401);
        } catch {
          await response.body?.cancel().catch(() => {});
          parsed401Body = undefined;
        }
        const classification401 = classifyCloudflareUpstreamError({
          status: response.status,
          method,
          path: pathname,
          body: parsed401Body,
          retryAfterHeader: response.headers.get("Retry-After"),
          ...(context?.slice ? { slice: context.slice } : {}),
          ...(context?.boundValues ? { boundValues: context.boundValues } : {}),
        });
        if (isConfirmedPermissionRefusal(classification401)) {
          const err = new CloudflareUpstreamError(method, pathname, classification401);
          logger.warn("Cloudflare API request refused with confirmed permission error", {
            event: "cloudflare.api.error",
            ...err.toSafeTelemetry(),
          });
          throw err;
        }
        const refreshed = await resolveClientToken(tokenOrGetter, {
          forceRefresh: true,
          staleToken: initialToken,
        });
        response = await send(request, refreshed);
      }

      if (!response.ok) {
        let parsedBody: unknown;
        try {
          const text = await readTextCapped(response, maxResponseBytes);
          if (text) parsedBody = JSON.parse(text);
        } catch {
          parsedBody = undefined;
        }
        const classification = classifyCloudflareUpstreamError({
          status: response.status,
          method,
          path: pathname,
          body: parsedBody,
          retryAfterHeader: response.headers.get("Retry-After"),
          ...(context?.slice ? { slice: context.slice } : {}),
          ...(context?.boundValues ? { boundValues: context.boundValues } : {}),
        });
        const err = new CloudflareUpstreamError(method, pathname, classification);
        if (!(suppressNotFoundWarn && response.status === 404)) {
          logger.warn("Cloudflare API request failed", {
            event: "cloudflare.api.error",
            ...err.toSafeTelemetry(),
          });
        }
        throw err;
      }

      const text = await readTextCapped(response, maxResponseBytes);
      if (response.status === 204 || text.trim() === "") {
        if (isNoBodyRoute(method, pathname)) {
          return new Response(
            JSON.stringify({ success: true, errors: [], messages: [], result: null }),
            {
              status: 200,
              headers: cloneSafeJsonHeaders(response.headers),
            },
          );
        }
        const classification = classifyCloudflareUpstreamError({
          status: response.status,
          method,
          path: pathname,
          body: undefined,
          retryAfterHeader: response.headers.get("Retry-After"),
          ...(context?.slice ? { slice: context.slice } : {}),
          ...(context?.boundValues ? { boundValues: context.boundValues } : {}),
        });
        const err = new CloudflareUpstreamError(method, pathname, classification);
        logger.warn("Cloudflare API returned unexpected empty body", {
          event: "cloudflare.api.empty_body",
          ...err.toSafeTelemetry(),
        });
        throw err;
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        const classification = classifyCloudflareUpstreamError({
          status: response.status,
          method,
          path: pathname,
          body: undefined,
          retryAfterHeader: response.headers.get("Retry-After"),
          ...(context?.slice ? { slice: context.slice } : {}),
          ...(context?.boundValues ? { boundValues: context.boundValues } : {}),
        });
        const err = new CloudflareUpstreamError(method, pathname, classification);
        logger.warn("Cloudflare API returned invalid JSON", {
          event: "cloudflare.api.invalid_json",
          ...err.toSafeTelemetry(),
        });
        throw err;
      }

      if (!isPlainRecord(parsed) || parsed["success"] !== true) {
        const classification = classifyCloudflareUpstreamError({
          status: response.status,
          method,
          path: pathname,
          body: isPlainRecord(parsed) ? parsed : undefined,
          retryAfterHeader: response.headers.get("Retry-After"),
          ...(context?.slice ? { slice: context.slice } : {}),
          ...(context?.boundValues ? { boundValues: context.boundValues } : {}),
        });
        const err = new CloudflareUpstreamError(method, pathname, classification, {
          explicitEnvelopeFailure: isPlainRecord(parsed) && parsed["success"] === false,
        });
        logger.warn("Cloudflare API envelope unsuccessful", {
          event: "cloudflare.api.envelope_error",
          ...err.toSafeTelemetry(),
        });
        throw err;
      }

      if (
        !isNullOrAbsentResultRoute(method, pathname) &&
        (parsed["result"] === undefined || parsed["result"] === null)
      ) {
        const classification = classifyCloudflareUpstreamError({
          status: response.status,
          method,
          path: pathname,
          body: parsed,
          retryAfterHeader: response.headers.get("Retry-After"),
          ...(context?.slice ? { slice: context.slice } : {}),
          ...(context?.boundValues ? { boundValues: context.boundValues } : {}),
        });
        const err = new CloudflareUpstreamError(method, pathname, classification);
        logger.warn("Cloudflare API envelope missing expected result", {
          event: "cloudflare.api.missing_result",
          ...err.toSafeTelemetry(),
        });
        throw err;
      }

      return new Response(text, {
        status: response.status,
        headers: cloneSafeJsonHeaders(response.headers),
      });
    },
  });
}

/**
 * Creates a dedicated read-only Cloudflare client restricted to
 * `GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules`
 * with a bounded response budget sized for base64-encoded module payloads.
 * Ordinary metadata calls must continue using `createCloudflareClient` (1 MiB default).
 */
export function createCloudflareVersionModulesClient(
  tokenOrGetter: CloudflareTokenProvider,
  context?: CloudflareClientContext,
  options?: Omit<CloudflareClientOptions, "mode">,
): CloudflareApiClient {
  const client = createCloudflareClient(tokenOrGetter, context, {
    ...options,
    mode: "read",
    maxResponseBytes: options?.maxResponseBytes ?? MAX_VERSION_MODULES_RESPONSE_BYTES,
  });
  return {
    ...client,
    get: ((template: unknown, ...rest: unknown[]) => {
      const pathStr = String(template);
      const init = (rest[0] ?? {}) as { readonly query?: Record<string, unknown> };
      const includeVal = init.query?.include;
      const hasModulesInclude =
        includeVal === "modules" ||
        (Array.isArray(includeVal) && includeVal.includes("modules"));
      if (
        pathStr !==
          "/accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}" ||
        !hasModulesInclude
      ) {
        return Promise.reject(
          new Error(
            `Version-modules Cloudflare client only allows GET /accounts/{account_id}/workers/workers/{worker_id}/versions/{version_id}?include=modules (refused ${pathStr}).`,
          ),
        );
      }
      return (client.get as (...args: unknown[]) => unknown)(template, ...rest);
    }) as CloudflareApiClient["get"],
  };
}

/**
 * Wraps a typed client call (`client.get(...)`, etc.) and returns `null` on HTTP 404.
 */
export async function orNullOnNotFound<T>(call: () => Promise<{ data: T }>): Promise<T | null> {
  try {
    return (await call()).data;
  } catch (err) {
    if (err instanceof CloudflareUpstreamError && err.classification.httpStatus === 404) {
      return null;
    }
    throw err;
  }
}
