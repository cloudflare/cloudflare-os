import type {
  CloudflareObservabilityCalculationQuery,
  CloudflareObservabilityCalculationResult,
  CloudflareObservabilityDiscoveryOptions,
  CloudflareObservabilityEvent,
  CloudflareObservabilityEventsPage,
  CloudflareObservabilityEventsQuery,
  CloudflareObservabilityFilter,
  CloudflareObservabilityInvocationsPage,
  CloudflareObservabilityInvocationsQuery,
  CloudflareObservabilityKey,
  CloudflareObservabilityStatistics,
  CloudflareObservabilityTrace,
  CloudflareObservabilityTraceOptions,
  CloudflareObservabilityTimeframe,
  CloudflareObservabilityTracesPage,
  CloudflareObservabilityTracesQuery,
  CloudflareObservabilityValue,
  CloudflareObservabilityValueType,
} from "./types.js";
import { readTextCapped, ResponseTooLargeError } from "@gadgets/gatekeeper-kit/response-body";
import { obsContext } from "./observability.js";
import { VENDOR_ID } from "./vendor.js";
import { assertCloudflareAccountId } from "./resources.js";
import {
  CLOUDFLARE_ROUTING_FAILURE_CODES,
  isConfirmedPermissionRefusal,
  isEligibleFor401TokenRefresh,
  isStructuredCloudflareErrorEnvelope,
  type AccessTokenOptions,
} from "./cloudflare-client.js";
import { deriveKeys, deriveValues } from "./observability-discovery.js";
import {
  applyPostResponseAggregateFilter,
  applyPostResponseRowFilter,
  assertConfinementModeAllowed,
  buildScopedFilters,
  normalizeConfinementFieldKey,
  shouldUseConfinementFallback,
  shouldWithholdProviderErrorFromLogs,
} from "@gadgets/gatekeeper-kit/confinement";
import type { GatekeeperConfinementSpec } from "@gadgets/gatekeeper-kit/policy";
import { applyResponseProjection } from "@gadgets/gatekeeper-kit/policy-l1";
import { CF_OPERATIONS, CF_SLICES } from "./metadata/generated/cf-catalog.js";
import { cfPolicyResolver } from "./metadata/evaluators.js";
import {
  classifyCloudflareUpstreamError,
  isCloudflareChallengeHeader,
  matchCloudflareOperationRoute,
  parseRateLimitResetSeconds,
  type ClassifiedCloudflareError,
} from "./metadata/remediation.js";
import {
  CloudflareObservabilityApiError,
  invalidResponse,
  isFiniteNumber,
  isRecord,
  parseCalculations,
  parseEventsContainer,
  parseInvocationsContainer,
  parseKeys,
  parseStatistics,
  parseTraceSummaries,
  parseValues,
  parseWorkerDomains,
} from "./observability-parse.js";

export { CloudflareObservabilityApiError };

function classifyObservabilityError(
  error: CloudflareObservabilityApiError,
): ClassifiedCloudflareError {
  return (
    error.classification ??
    classifyCloudflareUpstreamError({
      status: error.status,
      method: "POST",
      path: "/workers/observability",
      body:
        error.codes.length > 0
          ? { success: false, errors: error.codes.map((code) => ({ code })) }
          : undefined,
      slice: CF_SLICES["account-observability"],
    })
  );
}

export { CLOUDFLARE_ROUTING_FAILURE_CODES };

function isCloudflareRoutingFailure(
  error: CloudflareObservabilityApiError,
  classification: ClassifiedCloudflareError,
): boolean {
  return (
    error.codes.some((code) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(code)) ||
    classification.codes.some((code) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(code))
  );
}

/**
 * Whether a failure means the credential lacks access, rather than the read having failed. Anything
 * else -- a 5xx, a transport error, an expired/unauthenticated 401, a gateway routing failure
 * (7000/7003), or an `invalid_request` 400 without a specific access/not-found code -- is
 * indeterminate and must never be cached as a denial: mapping it to "denied" would be a silent
 * authorization decision, and mapping it to "allowed" would admit an unauthorized reader.
 */
export function deniesAccess(error: unknown): error is CloudflareObservabilityApiError {
  if (!(error instanceof CloudflareObservabilityApiError)) return false;
  if (!error.fromProvider) return false;
  const classification = classifyObservabilityError(error);
  if (isCloudflareRoutingFailure(error, classification)) return false;
  if (classification.observerIndeterminate) return false;
  return (
    classification.kind === "missing_permission" ||
    classification.kind === "product_not_enabled" ||
    classification.kind === "plan_upgrade_required" ||
    classification.kind === "payment_required" ||
    classification.kind === "tos_required" ||
    classification.kind === "resource_not_found"
  );
}
export type ObservabilityFilter = CloudflareObservabilityFilter;

const QUERY_OPERATION_KEY = "POST /accounts/{account_id}/workers/observability/telemetry/query";
const KEYS_OPERATION_KEY = "POST /accounts/{account_id}/workers/observability/telemetry/keys";
const VALUES_OPERATION_KEY = "POST /accounts/{account_id}/workers/observability/telemetry/values";

function requireCompiledConfinement(operationKey: string): GatekeeperConfinementSpec {
  const confinement = CF_OPERATIONS[operationKey]?.confinement;
  if (!confinement) {
    throw new Error(`Missing compiled confinement metadata for operation "${operationKey}"`);
  }
  if (confinement.tokenScopeCoarserThanBoundResource && !confinement.postFilter) {
    throw new Error(
      `Missing compiled confinement.postFilter metadata for operation "${operationKey}"`,
    );
  }
  return confinement;
}

function requireCompiledFilterCombination(
  operationKey: string,
  confinement: GatekeeperConfinementSpec,
): "and" {
  if (confinement.requiredFilterCombination !== "and") {
    throw new Error(
      `Missing compiled requiredFilterCombination: "and" for operation "${operationKey}"`,
    );
  }
  return confinement.requiredFilterCombination;
}

/**
 * Resolves the compiled `confinement.fallbackOperation` for discovery helpers so runtime
 * fallback routing stays bound to the declared policy instead of silently running `/telemetry/query`.
 */
export function resolveDiscoveryFallbackOperation(
  confinement: GatekeeperConfinementSpec,
): typeof QUERY_OPERATION_KEY {
  if (confinement.fallbackOperation === QUERY_OPERATION_KEY) {
    return QUERY_OPERATION_KEY;
  }
  throw new Error(
    `Unsupported confinement.fallbackOperation "${confinement.fallbackOperation ?? "(missing)"}" for Workers Observability discovery.`,
  );
}

const QUERY_CONFINEMENT = requireCompiledConfinement(QUERY_OPERATION_KEY);
const QUERY_FILTER_COMBINATION = requireCompiledFilterCombination(
  QUERY_OPERATION_KEY,
  QUERY_CONFINEMENT,
);
const KEYS_CONFINEMENT = requireCompiledConfinement(KEYS_OPERATION_KEY);
const VALUES_CONFINEMENT = requireCompiledConfinement(VALUES_OPERATION_KEY);

/**
 * Maps a field reference from the shape an event is returned in to the name it is indexed under,
 * applying compiled `fieldAliases` rules.
 */
export function observabilityFieldKey(key: string): string {
  return normalizeConfinementFieldKey(key, QUERY_CONFINEMENT);
}

/**
 * Prepends the binding's immutable Worker scope condition to a caller filter using compiled
 * resource-scoping rules.
 */
export function scopeObservabilityFilters(
  workerName: string | undefined,
  expression?: ObservabilityFilter,
): ObservabilityFilter[] {
  return buildScopedFilters(workerName, expression, QUERY_CONFINEMENT);
}

function buildNeedle(search: CloudflareObservabilityDiscoveryOptions["search"]) {
  return search
    ? {
        value: search.value,
        ...(search.isRegex !== undefined ? { isRegex: search.isRegex } : {}),
        ...(search.matchCase !== undefined ? { matchCase: search.matchCase } : {}),
      }
    : undefined;
}

const API_BASE = "https://api.cloudflare.com/client/v4";
const DATASETS = ["cloudflare-workers"];
const DEFAULT_TIMEFRAME_MS = 60 * 60 * 1000;
const MAX_TIMEFRAME_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_RESULT_LIMIT = 1000;
const DEFAULT_RESULT_LIMIT = 100;
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_RETRY_DELAY_MS = 2_000;
// The default pause before the single retry, used whenever the provider gave no usable `Retry-After`.
const RETRY_DELAY_MS = 250;
const TRACE_PAGE_SIZE = 100;
const MAX_TRACE_PAGES = 3;
// A bounded whole-operation budget for `getTrace`, which is the only method that issues more than one
// request. Without it three pages of request timeout plus retries could hold an agent for minutes.
const MAX_TRACE_DURATION_MS = 60_000;
// Events sampled to answer a discovery call that has to be constrained. Large enough to surface the
// long tail of indexed fields, small enough to stay one page.
const DISCOVERY_SAMPLE_SIZE = 500;
const RETRYABLE_STATUSES = new Set([429, 502, 503, 504]);

const logger = obsContext.createLogger({
  component: "gatekeeper.cloudflare.observability-api",
  vendorId: VENDOR_ID,
});

type QueryResult = {
  statistics: CloudflareObservabilityStatistics;
  events?: unknown;
  invocations?: unknown;
  traces?: unknown;
  calculations?: unknown;
};

type QueryOptions = CloudflareObservabilityDiscoveryOptions & {
  cursor?: string;
  direction?: "next" | "prev";
  calculations?: CloudflareObservabilityCalculationQuery["calculations"];
  groupBys?: CloudflareObservabilityCalculationQuery["groupBys"];
  orderBy?: CloudflareObservabilityCalculationQuery["orderBy"];
  granularity?: number;
  includeSeries?: boolean;
};

type EventsPageResult = {
  /** The caller-visible page. `nextCursor` is the provider's cursor, never a post-filtered one. */
  page: CloudflareObservabilityEventsPage;
  /** Events the provider returned before scope re-checking, for bounding a paginated read. */
  rawCount: number;
  totalCount?: number;
};

const MIN_TIMESTAMP_MS = 0;
const MAX_TIMESTAMP_MS = 253_402_300_799_999; // 9999-12-31T23:59:59.999Z per Cloudflare query schema
const STRICT_ISO_8601_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(?:([Zz])|([+-])(\d{2}):?(\d{2})))?$/;

function parseStrictIso8601Ms(raw: string): number {
  const match = STRICT_ISO_8601_RE.exec(raw);
  if (!match) return Number.NaN;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return Number.NaN;
  }
  const calendarDate = new Date(Date.UTC(year, month - 1, day));
  if (
    calendarDate.getUTCFullYear() !== year ||
    calendarDate.getUTCMonth() !== month - 1 ||
    calendarDate.getUTCDate() !== day
  ) {
    return Number.NaN;
  }
  if (match[4] === undefined) {
    return calendarDate.valueOf();
  }
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = match[6] !== undefined ? Number(match[6]) : 0;
  if (hour > 23 || minute > 59 || second > 59) {
    return Number.NaN;
  }
  const fracMs = match[7] !== undefined ? Number(match[7].padEnd(3, "0").slice(0, 3)) : 0;
  let offsetMs = 0;
  if (match[8] === undefined) {
    const tzSign = match[9] === "+" ? 1 : -1;
    const tzHour = Number(match[10]);
    const tzMinute = Number(match[11]);
    if (tzHour > 23 || tzMinute > 59) {
      return Number.NaN;
    }
    offsetMs = tzSign * (tzHour * 60 + tzMinute) * 60_000;
  }
  return Date.UTC(year, month - 1, day, hour, minute, second, fracMs) - offsetMs;
}

function parseTimestampMs(point: Date | string | number): number {
  let ms: number;
  if (point instanceof Date) {
    ms = point.valueOf();
  } else if (typeof point === "number") {
    ms = point;
  } else if (typeof point === "string") {
    ms = parseStrictIso8601Ms(point.trim());
  } else {
    return Number.NaN;
  }
  if (!Number.isInteger(ms) || ms < MIN_TIMESTAMP_MS || ms > MAX_TIMESTAMP_MS) {
    return Number.NaN;
  }
  return ms;
}

/**
 * Parses and validates an observability query timeframe (`Date`, ISO-8601 string, or Unix epoch ms),
 * defaulting to the last hour and enforcing Cloudflare's 7-day retention and range bounds.
 */
export function parseObservabilityTimeframe(value?: CloudflareObservabilityTimeframe): {
  from: number;
  to: number;
} {
  const to = value !== undefined ? parseTimestampMs(value.to) : Date.now();
  const from = value !== undefined ? parseTimestampMs(value.from) : to - DEFAULT_TIMEFRAME_MS;
  if (!Number.isFinite(from) || !Number.isFinite(to) || from >= to) {
    throw new Error("The observability timeframe must have valid dates with from before to.");
  }
  if (to - from > MAX_TIMEFRAME_MS) {
    throw new Error("The observability timeframe cannot exceed seven days.");
  }
  if (value && to < Date.now() - MAX_TIMEFRAME_MS) {
    throw new Error(
      "The observability timeframe is outside Cloudflare's seven-day retention window.",
    );
  }
  return { from, to };
}

function validatedLimit(value: number | undefined): number {
  if (value === undefined) return DEFAULT_RESULT_LIMIT;
  if (!Number.isInteger(value) || value < 1 || value > MAX_RESULT_LIMIT) {
    throw new Error(`The observability limit must be an integer from 1 to ${MAX_RESULT_LIMIT}.`);
  }
  return value;
}

function invalidResponseStatus(response: Response): number {
  return response.ok ? 502 : response.status;
}

function isTimeout(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

async function readJson(response: Response): Promise<unknown> {
  if (!response.body) return null;
  let text: string;
  try {
    text = await readTextCapped(response, MAX_RESPONSE_BYTES);
  } catch (err) {
    if (err instanceof ResponseTooLargeError) {
      throw new CloudflareObservabilityApiError(
        invalidResponseStatus(response),
        "The Workers Observability response is too large.",
      );
    }
    throw err;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new CloudflareObservabilityApiError(
      invalidResponseStatus(response),
      `Cloudflare API request failed with status ${invalidResponseStatus(response)}: invalid JSON response.`,
    );
  }
}

/**
 * Workers Observability OpenAPI endpoints document message-only error entries
 * (`{ success: false, errors: [{ message, detail? }] }`) without numeric Cloudflare error codes.
 * Core v4 endpoints such as `GET /accounts/{account_id}/workers/domains` require numeric error
 * codes and must use `isStructuredCloudflareErrorEnvelope` instead so generic proxy/WAF messages
 * are never treated as authoritative provider denials.
 */
function isObservabilityMessageOnlyErrorEnvelope(data: unknown): data is {
  success: false;
  errors: readonly Record<string, unknown>[];
} {
  return (
    isRecord(data) &&
    data.success === false &&
    Array.isArray(data.errors) &&
    data.errors.length > 0 &&
    data.errors.every(
      (entry) =>
        isRecord(entry) &&
        typeof entry.message === "string" &&
        entry.message.length > 0,
    )
  );
}

/**
 * Workers Observability OpenAPI endpoints document code-less error envelopes for access-relevant
 * HTTP statuses (`401` -> `"Unauthorized"`, `403` -> `"Forbidden"`, `404` -> `"Not found"`) as
 * `{ success: false, errors: [{ message: "<Expected>", detail?: string }], messages: [...] }`
 * without numeric error codes (unlike core v4 endpoints that include `code: 10000`).
 * Matching that exact envelope lets legitimate observability refusals and expired-token 401s work
 * without admitting arbitrary proxy/gateway JSON bodies into the 401 refresh path, the observer
 * denial cache, or the configurator picker fallback.
 */
const DOCUMENTED_OBSERVABILITY_STATUS_MESSAGES = {
  401: "Unauthorized",
  403: "Forbidden",
  404: "Not found",
} as const;

function isDocumentedObservabilityErrorEnvelope(
  data: unknown,
  expectedMessage: "Unauthorized" | "Forbidden" | "Not found",
): boolean {
  return (
    isObservabilityMessageOnlyErrorEnvelope(data) &&
    Array.isArray((data as Record<string, unknown>).messages) &&
    ((data as Record<string, unknown>).messages as unknown[]).every(
      (entry) => isRecord(entry) && typeof entry.message === "string",
    ) &&
    data.errors.every(
      (entry) =>
        entry.code === undefined &&
        entry.error_chain === undefined &&
        entry.message === expectedMessage &&
        (entry.detail === undefined || typeof entry.detail === "string"),
    )
  );
}

function isAllowedObservabilityEnvelope(data: unknown, status: number): boolean {
  const expectedMessage =
    DOCUMENTED_OBSERVABILITY_STATUS_MESSAGES[
      status as keyof typeof DOCUMENTED_OBSERVABILITY_STATUS_MESSAGES
    ];
  return expectedMessage !== undefined
    ? isDocumentedObservabilityErrorEnvelope(data, expectedMessage)
    : isObservabilityMessageOnlyErrorEnvelope(data);
}

function providerError(
  data: unknown,
  status: number,
  method = "POST",
  path = "/workers/observability",
  allowObservabilityEnvelope = true,
  headers?: Headers,
): CloudflareObservabilityApiError {
  const cfMitigatedHeader = headers?.get("cf-mitigated");
  const isChallenge = isCloudflareChallengeHeader(cfMitigatedHeader);
  const allowedObsEnvelope =
    allowObservabilityEnvelope && isAllowedObservabilityEnvelope(data, status);
  const fromProvider =
    !isChallenge && (isStructuredCloudflareErrorEnvelope(data) || allowedObsEnvelope);
  const classification = classifyCloudflareUpstreamError({
    status,
    method,
    path,
    body: fromProvider ? data : undefined,
    cfMitigatedHeader,
    retryAfterHeader: headers?.get("retry-after"),
    rateLimitResetHeader: headers?.get("x-ratelimit-reset"),
    slice: CF_SLICES["account-observability"],
  });
  const codes: number[] = [];
  if (fromProvider && isRecord(data) && Array.isArray(data.errors)) {
    for (const error of data.errors) {
      if (isFiniteNumber(error.code)) {
        codes.push(error.code);
      }
      if (codes.length >= 3) break;
    }
  }
  // Never surface or log raw provider error text: Cloudflare can echo caller-supplied filter
  // values across truncation boundaries, short strings, or encoded variants.
  const codeSuffix = codes.length > 0 ? ` (codes: ${codes.join(", ")})` : "";
  const message = `Cloudflare Workers Observability API request failed with status ${status}${codeSuffix}.`;
  return new CloudflareObservabilityApiError(status, message, codes, fromProvider, classification);
}
/**
 * How long to wait before one retry, or null when the provider asked for longer than the budget
 * allows. Retrying a 429 sooner than `Retry-After` only guarantees a second 429, so we fail fast and
 * let the caller decide instead of burning the request.
 */
function retryDelay(response: Response): number | null {
  const value = response.headers.get("retry-after");
  if (value) {
    const seconds = Number(value);
    const requested = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
    if (Number.isFinite(requested)) {
      if (requested > MAX_RETRY_DELAY_MS) return null;
      return Math.max(requested, 0);
    }
  }
  const resetSeconds = parseRateLimitResetSeconds(response.headers.get("x-ratelimit-reset"));
  if (resetSeconds !== undefined) {
    const requested = resetSeconds * 1000;
    if (requested > MAX_RETRY_DELAY_MS) return null;
    return requested;
  }
  return RETRY_DELAY_MS;
}

async function wait(milliseconds: number): Promise<void> {
  if (milliseconds === 0) return;
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class CloudflareObservabilityApi {
  private readonly accountId: string;

  constructor(
    private readonly getToken: (options?: AccessTokenOptions) => Promise<string | null>,
    accountId: string,
    private readonly workerName?: string,
  ) {
    this.accountId = assertCloudflareAccountId(accountId);
  }

  async #acquireToken(options: AccessTokenOptions): Promise<string> {
    let token: string | null;
    try {
      token = await this.getToken(options);
    } catch (caught) {
      if (caught instanceof CloudflareObservabilityApiError) {
        throw caught;
      }
      // Preserve the internal probe-rotation sentinel so account telemetry probes restart cleanly.
      if (caught instanceof Error && caught.name === "TelemetryProbeTokenRotatedError") {
        throw caught;
      }
      // Keep raw OAuthResponseError (including its non-enumerable provider `description`) inside
      // the gatekeeper and out of logs and RPC errors.
      const httpStatus =
        typeof caught === "object" &&
        caught !== null &&
        "httpStatus" in caught &&
        typeof (caught as { httpStatus?: unknown }).httpStatus === "number"
          ? (caught as { httpStatus: number }).httpStatus
          : undefined;
      logger.warn("Workers Observability credential refresh failed", {
        event: "observability.auth_refresh_failed",
        ...(httpStatus !== undefined ? { status: httpStatus } : {}),
      });
      throw new CloudflareObservabilityApiError(502, "Could not refresh Cloudflare credentials.");
    }
    if (!token) {
      throw new CloudflareObservabilityApiError(401, "Cloudflare credentials have expired.");
    }
    return token;
  }

  async #request(
    path: string,
    body?: Record<string, unknown>,
    confinement: GatekeeperConfinementSpec = QUERY_CONFINEMENT,
  ): Promise<unknown> {
    return this.#requestAccountPath(`workers/observability/${path}`, body, confinement);
  }

  async #requestAccountPath(
    accountRelativePath: string,
    body?: Record<string, unknown>,
    confinement: GatekeeperConfinementSpec = QUERY_CONFINEMENT,
  ): Promise<unknown> {
    let token = await this.#acquireToken({ forceRefresh: false });
    const url = `${API_BASE}/accounts/${encodeURIComponent(this.accountId)}/${accountRelativePath}`;
    const method = body === undefined ? "GET" : "POST";
    const normalizedPath = `/accounts/${encodeURIComponent(this.accountId)}/${accountRelativePath.replace(/\?.*$/, "")}`;
    const allowObservabilityEnvelope = accountRelativePath.startsWith("workers/observability/");
    const logPath = accountRelativePath.replace(/^workers\/observability\/(?:telemetry\/)?/, "").replace(/\?.*$/, "");
    let authRetried = false;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let response: Response | undefined;
      let shouldRefresh = false;
      try {
        response = await fetch(url, {
          method,
          redirect: "manual",
          headers: {
            Authorization: `Bearer ${token}`,
            Accept: "application/json",
            ...(body === undefined ? {} : { "Content-Type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
        const toProviderError = (data: unknown) =>
          providerError(
            data,
            response!.status,
            method,
            normalizedPath,
            allowObservabilityEnvelope,
            response!.headers,
          );
        if (isCloudflareChallengeHeader(response.headers.get("cf-mitigated"))) {
          await response.body?.cancel().catch(() => {});
          throw toProviderError(undefined);
        }
        if (response.status === 401 && !authRetried) {
          let parsed401Error: CloudflareObservabilityApiError;
          let parsed401Body: unknown;
          try {
            parsed401Body = await readJson(response);
            parsed401Error = toProviderError(parsed401Body);
          } catch (parseErr) {
            // Let body-read timeouts and transport errors propagate to the outer retry handler
            // without consuming the one-shot auth refresh budget.
            if (!(parseErr instanceof CloudflareObservabilityApiError)) throw parseErr;
            parsed401Error = parseErr;
          }
          // Reuse the typed client's 401 refresh eligibility gate plus Observability's documented
          // code-less 401 envelope so non-JSON/proxy/routing/rate-limit/permission 401s never refresh.
          const classification = classifyObservabilityError(parsed401Error);
          const eligibleForRefresh =
            isEligibleFor401TokenRefresh(parsed401Body, classification) ||
            (allowObservabilityEnvelope &&
              classification.kind === "authentication_failed" &&
              !isConfirmedPermissionRefusal(classification) &&
              isDocumentedObservabilityErrorEnvelope(parsed401Body, "Unauthorized"));
          if (!parsed401Error.fromProvider || !eligibleForRefresh) throw parsed401Error;
          shouldRefresh = true;
        } else {
          const data = await readJson(response);
          if (!response.ok || !isRecord(data) || data.success !== true) {
            throw toProviderError(data);
          }
          const matchedRoute = matchCloudflareOperationRoute(method, normalizedPath);
          const omitFields = matchedRoute
            ? (CF_OPERATIONS[matchedRoute.key as keyof typeof CF_OPERATIONS]?.responseProjection?.omitFields ??
              matchedRoute.responseProjection?.omitFields)
            : undefined;
          const projected = applyResponseProjection(data, omitFields);
          if (!isRecord(projected) || !("result" in projected) || projected.result === undefined) {
            throw invalidResponse();
          }
          return projected.result;
        }
      } catch (caught) {
        // A connection reset or DNS failure is not an `AbortError` and not a typed provider error, so
        // normalize it here rather than letting a raw TypeError reach callers that switch on status.
        const error = isTimeout(caught)
          ? new CloudflareObservabilityApiError(
              504,
              "Cloudflare Workers Observability request timed out.",
            )
          : caught instanceof CloudflareObservabilityApiError
            ? caught
            : new CloudflareObservabilityApiError(
                502,
                "Could not reach the Cloudflare Workers Observability API.",
              );
        // The provider's own message is deliberately absent here: Cloudflare can echo a
        // caller-supplied filter value back in an error, and filter values are kept out of the audit
        // trail for exactly that reason (see `summarizeFilter`). Cloudflare's numeric codes identify
        // the failure without carrying caller text. Our own messages are safe, so a timeout or
        // transport failure is still logged in full.
        const withholdProviderText = shouldWithholdProviderErrorFromLogs(
          error.fromProvider,
          confinement,
        );
        logger.warn("Workers Observability request failed", {
          event: "observability.request.failed",
          path: logPath,
          status: error.status,
          attempt,
          ...(error.codes.length > 0 ? { providerCodes: error.codes.join(",") } : {}),
          ...(withholdProviderText ? {} : { error }),
        });
        if (attempt === 2) throw error;
        // A timeout or transport failure gets one fast retry; a provider status only retries when it
        // is retryable and its own backoff hint fits the budget. Timeouts are checked first because a
        // body-read timeout arrives with an already-successful status, which is not itself retryable.
        const delay =
          isTimeout(caught) || response === undefined
            ? RETRY_DELAY_MS
            : RETRYABLE_STATUSES.has(response.status)
              ? retryDelay(response)
              : null;
        if (delay === null) throw error;
        await wait(delay);
        continue;
      }
      if (shouldRefresh) {
        authRetried = true;
        token = await this.#acquireToken({ forceRefresh: true, staleToken: token });
        attempt--;
        continue;
      }
    }
    throw new Error("Unreachable Workers Observability retry state.");
  }
  /**
   * Drop anything the binding must not disclose, reporting whether anything was dropped.
   *
   * The provider honours the scope filter on the `query` endpoint, so this normally removes nothing.
   * It is the authoritative check regardless, because a filter the provider silently ignored would
   * otherwise leak another Worker's telemetry -- and this provider has three separate documented
   * behaviours that return wrong-but-plausible data with no error, so "it accepted the filter" is
   * not evidence it applied it.
   *
   * `dropped` is what the rest of the module keys its distrust off: a single foreign event proves the
   * filter was not applied, which invalidates every *other* value on the same response that we
   * cannot re-derive ourselves -- see `#listEventsPage`. It is deliberately not a hard failure. The
   * events we return are filtered and therefore safe, and this provider has surprised us often
   * enough that converting a hypothetical disclosure into a guaranteed outage is the worse trade.
   */
  #scopeEvents(events: CloudflareObservabilityEvent[]): {
    events: CloudflareObservabilityEvent[];
    dropped: boolean;
    shouldDropCount: boolean;
  } {
    const result = applyPostResponseRowFilter(
      events,
      this.workerName,
      QUERY_CONFINEMENT,
    );
    if (result.droppedCount > 0 && QUERY_CONFINEMENT.postFilter) {
      // An operational alarm, not a routine event: it means the provider's filtering changed under
      // us and every aggregate this binding can return has silently widened.
      logger.error("Cloudflare did not honour the Worker observability scope filter", {
        event: QUERY_CONFINEMENT.postFilter.logEvent,
        droppedEvents: result.droppedCount,
      });
    }
    return {
      events: result.rows,
      dropped: result.droppedCount > 0,
      shouldDropCount: result.shouldDropCount,
    };
  }

  /**
   * Require account-level Workers IAM permission and confirm a live, unscoped telemetry read.
   *
   * Every `/workers/observability/*` read endpoint shares the same Cloudflare permission groups
   * (`Workers Observability Read` / `Workers Metadata Read-Only`), so neither `/queries` nor
   * `/telemetry/keys` alone distinguishes an account-wide role from a per-Worker role.
   * `GET /accounts/{account_id}/workers/domains` requires an account-level Workers role (Custom
   * Domains do not accept per-Worker `Individual Workers *` roles) while only needing
   * `workers-scripts.metadata_read`, so requiring both `/workers/domains` and `/telemetry/keys`
   * establishes account-wide telemetry access.
   */
  async assertAccountTelemetryAccess(): Promise<void> {
    const domains = await this.#requestAccountPath("workers/domains", undefined, QUERY_CONFINEMENT);
    parseWorkerDomains(domains);
    await this.#listTelemetryKeys({ limit: 1 });
  }

  async #query(
    view: "events" | "invocations" | "traces" | "calculations",
    options?: QueryOptions,
    resolvedTimeframe?: { from: number; to: number },
  ): Promise<QueryResult> {
    assertConfinementModeAllowed(view, this.workerName, QUERY_CONFINEMENT);
    const limit = validatedLimit(options?.limit);
    const isCalculations = view === "calculations";
    const includeSeries = isCalculations
      ? (options?.includeSeries ?? options?.granularity !== undefined)
      : false;
    const filters = scopeObservabilityFilters(this.workerName, options?.filter);
    const body = {
      queryId: `gadgets-${view}`,
      view,
      // Keeps this query out of the user's saved-query history; it is a read, not a saved view.
      dry: true,
      timeframe: resolvedTimeframe ?? parseObservabilityTimeframe(options?.timeframe),
      limit,
      offset: isCalculations ? undefined : options?.cursor,
      offsetDirection: isCalculations ? undefined : options?.direction,
      granularity: isCalculations ? options?.granularity : undefined,
      ...(isCalculations ? { chart: includeSeries, ignoreSeries: !includeSeries } : {}),
      parameters: {
        datasets: DATASETS,
        filterCombination: QUERY_FILTER_COMBINATION,
        filters,
        needle: buildNeedle(options?.search),
        // Rebuilt field-by-field rather than forwarded: extra properties are allowed to survive
        // RPC validation, and this is a trust boundary into the provider's query parser.
        calculations: isCalculations
          ? options?.calculations?.map((calculation) =>
              calculation.operator === "count"
                ? { operator: calculation.operator, alias: calculation.alias }
                : {
                    operator: calculation.operator,
                    key: observabilityFieldKey(calculation.key),
                    keyType: calculation.keyType,
                    alias: calculation.alias,
                  },
            )
          : undefined,
        groupBys: isCalculations
          ? options?.groupBys?.map(({ value, type }) => ({
              value: observabilityFieldKey(value),
              type,
            }))
          : undefined,
        orderBy:
          isCalculations && options?.orderBy
            ? {
                value: options.orderBy.value,
                order: options.orderBy.order,
              }
            : undefined,
        limit,
      },
    };
    const compiledPolicy = cfPolicyResolver.evaluateCompiledOperationPolicy(
      CF_OPERATIONS[QUERY_OPERATION_KEY],
      body,
    );
    if (
      compiledPolicy.effectiveAccess !== "read" ||
      compiledPolicy.delivery !== "continue-with-simulation"
    ) {
      throw new Error(
        compiledPolicy.escalationReason ??
          `Compiled policy rejected "${QUERY_OPERATION_KEY}" as a read-only telemetry query.`,
      );
    }
    const result = await this.#request("telemetry/query", body, QUERY_CONFINEMENT);
    if (!isRecord(result)) throw invalidResponse();
    return {
      statistics: parseStatistics(result.statistics),
      events: result.events,
      invocations: result.invocations,
      traces: result.traces,
      calculations: result.calculations,
    };
  }

  async #runDiscoveryFallback(
    confinement: GatekeeperConfinementSpec,
    options?: CloudflareObservabilityDiscoveryOptions,
  ): Promise<CloudflareObservabilityEvent[]> {
    resolveDiscoveryFallbackOperation(confinement);
    const { page } = await this.#listEventsPage({
      timeframe: options?.timeframe,
      filter: options?.filter,
      search: options?.search,
      limit: DISCOVERY_SAMPLE_SIZE,
    });
    return page.events;
  }

  async listKeys(
    options?: CloudflareObservabilityDiscoveryOptions,
  ): Promise<CloudflareObservabilityKey[]> {
    const limit = validatedLimit(options?.limit);
    if (
      shouldUseConfinementFallback(this.workerName, options?.filter !== undefined, KEYS_CONFINEMENT)
    ) {
      return deriveKeys(await this.#runDiscoveryFallback(KEYS_CONFINEMENT, options), limit);
    }
    return this.#listTelemetryKeys(options, limit);
  }

  async #listTelemetryKeys(
    options?: CloudflareObservabilityDiscoveryOptions,
    limit = validatedLimit(options?.limit),
  ): Promise<CloudflareObservabilityKey[]> {
    // Cloudflare's `/telemetry/keys` can return all built-in `$metadata.*` fields even when
    // `limit` is smaller; clamp locally so the contract matches `deriveKeys`.
    return parseKeys(
      await this.#request(
        "telemetry/keys",
        {
          ...parseObservabilityTimeframe(options?.timeframe),
          datasets: DATASETS,
          needle: buildNeedle(options?.search),
          limit,
        },
        KEYS_CONFINEMENT,
      ),
    ).slice(0, limit);
  }

  async listValues(
    key: string,
    type: CloudflareObservabilityValueType,
    options?: CloudflareObservabilityDiscoveryOptions,
  ): Promise<CloudflareObservabilityValue[]> {
    const limit = validatedLimit(options?.limit);
    const field = normalizeConfinementFieldKey(key, VALUES_CONFINEMENT);
    if (
      shouldUseConfinementFallback(
        this.workerName,
        options?.filter !== undefined,
        VALUES_CONFINEMENT,
      )
    ) {
      return deriveValues(
        await this.#runDiscoveryFallback(VALUES_CONFINEMENT, options),
        field,
        type,
        limit,
      );
    }
    // Enforce the caller's `limit` locally as well in case the provider ignores it.
    return parseValues(
      await this.#request(
        "telemetry/values",
        {
          timeframe: parseObservabilityTimeframe(options?.timeframe),
          datasets: DATASETS,
          needle: buildNeedle(options?.search),
          key: field,
          type,
          limit,
        },
        VALUES_CONFINEMENT,
      ),
    ).slice(0, limit);
  }

  async #listEventsPage(
    options?: CloudflareObservabilityEventsQuery,
    resolvedTimeframe?: { from: number; to: number },
  ): Promise<EventsPageResult> {
    const result = await this.#query("events", options, resolvedTimeframe);
    const { count, events: rawEvents } = parseEventsContainer(result.events);
    const { events, shouldDropCount } = this.#scopeEvents(rawEvents);
    return {
      page: {
        events,
        // The provider's own count, which is only scoped if it applied the filter. `shouldDropCount`
        // proves it did not, and a count of the whole account's matching telemetry is exactly the
        // kind of volume this binding must not disclose -- so it is withheld rather than reported
        // wrong. Declared optional for this reason; `events.length` is always available to the caller.
        count: shouldDropCount ? undefined : count,
        // Derived from the provider's own events, not the scoped ones: a page whose events all
        // belonged to another service would otherwise end pagination while data remained.
        nextCursor: rawEvents.at(-1)?.$metadata.id,
        // Kept even when `shouldDropCount`: this describes what our own query cost, not how much
        // telemetry matched it, and callers are told to read it for cost. It does widen with an
        // unhonoured filter, which is why the drop is logged as an error rather than silently absorbed.
        statistics: result.statistics,
      },
      rawCount: rawEvents.length,
      totalCount: shouldDropCount ? undefined : count,
    };
  }

  async listEvents(
    options?: CloudflareObservabilityEventsQuery,
  ): Promise<CloudflareObservabilityEventsPage> {
    return (await this.#listEventsPage(options)).page;
  }

  async listInvocations(
    options?: CloudflareObservabilityInvocationsQuery,
  ): Promise<CloudflareObservabilityInvocationsPage> {
    const result = await this.#query("invocations", options);
    const groups = parseInvocationsContainer(result.invocations);
    // The provider returns a request-ID map, so iteration order is not a page order. Take the oldest
    // event as the cursor: results run newest-first, so that is the page's continuation point.
    const oldest = groups
      .flatMap((group) => group.events)
      .reduce<CloudflareObservabilityEvent | undefined>(
        (last, event) => (!last || event.timestamp < last.timestamp ? event : last),
        undefined,
      );
    const invocations = groups
      .map(({ requestId, events }) => ({ requestId, events: this.#scopeEvents(events).events }))
      .filter((invocation) => invocation.events.length > 0);
    return {
      invocations,
      nextCursor: oldest?.$metadata.id,
      statistics: result.statistics,
    };
  }

  async listTraces(
    options?: CloudflareObservabilityTracesQuery,
  ): Promise<CloudflareObservabilityTracesPage> {
    assertConfinementModeAllowed("traces", this.workerName, QUERY_CONFINEMENT);
    const result = await this.#query("traces", options);
    const traces = parseTraceSummaries(result.traces);
    return {
      traces,
      nextCursor: traces.at(-1)?.traceId,
      statistics: result.statistics,
    };
  }

  async getTrace(
    traceId: string,
    options?: CloudflareObservabilityTraceOptions,
  ): Promise<CloudflareObservabilityTrace> {
    const filter: CloudflareObservabilityFilter = {
      kind: "filter",
      key: "$metadata.traceId",
      operation: "eq",
      type: "string",
      value: traceId,
    };
    const resolvedTimeframe = parseObservabilityTimeframe(options?.timeframe);
    const deadline = Date.now() + MAX_TRACE_DURATION_MS;
    const events: CloudflareObservabilityEvent[] = [];
    let cursor: string | undefined;
    let truncated = false;
    let rawEventsRead = 0;
    let totalCount: number | undefined;
    let statistics: CloudflareObservabilityStatistics = { elapsed: 0, rowsRead: 0, bytesRead: 0 };
    for (let pageNumber = 0; pageNumber < MAX_TRACE_PAGES; pageNumber++) {
      // Pick only trace-appropriate fields so extra RPC properties cannot reach `/telemetry/query`.
      const result = await this.#listEventsPage(
        {
          timeframe: options?.timeframe,
          filter,
          limit: TRACE_PAGE_SIZE,
          cursor,
        },
        resolvedTimeframe,
      );
      const page = result.page;
      events.push(...page.events);
      rawEventsRead += result.rawCount;
      totalCount = result.totalCount ?? totalCount;
      statistics = {
        elapsed: statistics.elapsed + page.statistics.elapsed,
        rowsRead: statistics.rowsRead + page.statistics.rowsRead,
        bytesRead: statistics.bytesRead + page.statistics.bytesRead,
        abrLevel: page.statistics.abrLevel ?? statistics.abrLevel,
      };
      if (totalCount !== undefined && rawEventsRead >= totalCount) break;
      const exhausted =
        result.rawCount < TRACE_PAGE_SIZE || !page.nextCursor || page.nextCursor === cursor;
      if (exhausted) break;
      cursor = page.nextCursor;
      // Any bound we stop on other than "read everything" may have omitted matching events.
      if (pageNumber === MAX_TRACE_PAGES - 1 || Date.now() >= deadline) {
        truncated = true;
        break;
      }
    }
    if (events.length === 0) {
      throw new CloudflareObservabilityApiError(
        404,
        `Trace ${traceId} was not found in the requested timeframe.`,
      );
    }
    return { traceId, events, count: events.length, truncated, statistics };
  }

  /**
   * Aggregate over the matched telemetry.
   *
   * A Worker-scoped binding always prepends `$metadata.service == workerName` via
   * `scopeObservabilityFilters`. Ungrouped aggregates still rely on the provider honouring that
   * filter (a single cross-service median or `uniq` cannot be un-mixed without rewriting caller
   * `groupBys`/`limit`/`orderBy` semantics), whereas whenever returned `groups` carry the
   * canonical provider service scope key (`$metadata.service` or `$workers.scriptName`),
   * `#scopeCalculations` drops any foreign-Worker group entries and logs a scope-violation warning.
   */
  async calculate(
    options: CloudflareObservabilityCalculationQuery,
  ): Promise<CloudflareObservabilityCalculationResult> {
    const result = await this.#query("calculations", options);
    const parsed = parseCalculations(result.calculations);
    const { calculations, droppedCount } = this.#scopeCalculations(parsed, options.groupBys);
    return {
      calculations,
      ...(droppedCount > 0 ? { incomplete: true } : {}),
      statistics: result.statistics,
    };
  }

  #scopeCalculations(
    calculations: CloudflareObservabilityCalculationResult["calculations"],
    groupBys?: CloudflareObservabilityCalculationQuery["groupBys"],
  ): {
    calculations: CloudflareObservabilityCalculationResult["calculations"];
    droppedCount: number;
  } {
    if (!this.workerName) return { calculations, droppedCount: 0 };
    const workerScopeKeys = new Set<string>([QUERY_CONFINEMENT.scopeField, "$workers.scriptName"]);
    const requireScopeGroup =
      groupBys?.some((g) => workerScopeKeys.has(observabilityFieldKey(g.value))) ?? false;
    // Keep request `source.` alias normalization separate from response verification: `source.*`
    // in a response is caller-authored log payload, never canonical provider Worker metadata.
    const { calculations: scoped, droppedCount } = applyPostResponseAggregateFilter(
      calculations,
      this.workerName,
      workerScopeKeys,
      (key) => key,
      { requireScopeGroup },
    );
    if (droppedCount > 0 && QUERY_CONFINEMENT.postFilter) {
      logger.error("Cloudflare did not honour the Worker observability scope filter", {
        event: QUERY_CONFINEMENT.postFilter.logEvent,
        droppedEvents: droppedCount,
      });
    }
    return { calculations: scoped, droppedCount };
  }
}
