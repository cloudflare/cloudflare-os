import { CF_OPERATIONS, CF_SLICES } from "./generated/cf-catalog";
import type {
  RemediationActionKind,
  SliceMetadataSpec,
  SliceRemediationMetadata,
  UpstreamErrorKind,
} from "@gadgets/gatekeeper-kit/policy";
import {
  buildSafeDashboardUrl as buildSafeUpstreamDashboardUrl,
  classifyUpstreamHttpError,
  extractEnvelopeErrorCodes,
  extractEnvelopeErrorCodesDetailed,
  GatekeeperUpstreamError,
  parseRateLimitResetSeconds,
  parseRetryAfterSeconds,
  type ClassifiedUpstreamError,
  type RemediationConfidence,
} from "./upstream-errors";


const CLOUDFLARE_DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
const SAFE_CLOUDFLARE_HEX_ID_RE = /^[a-f0-9]{32}$/;
const SAFE_CLOUDFLARE_WORKER_NAME_RE = /^[a-z0-9_][a-z0-9_-]{0,254}$/i;
const GLOBAL_AUTH_FAILURE_CODES = new Set<number>([6003, 6100, 6111, 9103, 9106]);
const CLOUDFLARE_RATE_LIMIT_CODES = new Set<number>([971]);
/**
 * Cloudflare API gateway routing failure codes (`7000`, `7003`) that indicate an
 * unmatched or misrouted endpoint rather than an auth failure or confirmed absence.
 */
export const CLOUDFLARE_ROUTING_FAILURE_CODES: ReadonlySet<number> = new Set<number>([7000, 7003]);
const CLOUDFLARE_TELEMETRY_FORBIDDEN_ROUTES: ReadonlySet<string> = new Set<string>([
  "/accounts/{account_id}/workers/observability/telemetry/query",
  "/accounts/{account_id}/workers/observability/telemetry/keys",
  "/accounts/{account_id}/workers/observability/telemetry/values",
]);
const EXTRA_CLOUDFLARE_API_ROUTE_TEMPLATES: readonly string[] = [
  "/user",
  "/user/tokens/verify",
  "/accounts/{account_id}",
];
const UNRECOGNIZED_CLOUDFLARE_API_PATH = "/<unrecognized-cloudflare-path>";

const CLOUDFLARE_API_ROUTE_MATCHERS = (() => {
  const templates = new Set<string>(EXTRA_CLOUDFLARE_API_ROUTE_TEMPLATES);
  for (const op of Object.values(CF_OPERATIONS)) {
    templates.add(op.path);
  }
  return [...templates]
    .map((template) => {
      const segments = template.split("/").filter(Boolean);
      const literalCount = segments.filter(
        (segment) => !(segment.startsWith("{") && segment.endsWith("}")),
      ).length;
      return { template, segments, literalCount };
    })
    .toSorted(
      (a, b) =>
        b.literalCount - a.literalCount ||
        b.segments.length - a.segments.length ||
        a.template.localeCompare(b.template),
    );
})();

/**
 * Maps a resolved Cloudflare API path to its static OpenAPI route template
 * before including it in error messages or logs so caller-supplied path
 * segments (such as secret names or worker names) are never echoed back.
 */
export function sanitizeCloudflareApiPathForError(rawPath: string): string {
  let normalized = rawPath;
  if (/^https?:\/\//i.test(normalized)) {
    try {
      normalized = new URL(normalized).pathname;
    } catch {
      return UNRECOGNIZED_CLOUDFLARE_API_PATH;
    }
  }
  const stripped = (normalized.split(/[?#]/, 1)[0] ?? "")
    .replace(/^\/client\/v4(?=\/|$)/, "")
    .replace(/\/+$/, "");
  const segments = stripped.split("/").filter(Boolean);
  for (const matcher of CLOUDFLARE_API_ROUTE_MATCHERS) {
    if (matcher.segments.length !== segments.length) continue;
    let matched = true;
    for (let i = 0; i < segments.length; i++) {
      const expected = matcher.segments[i]!;
      const actual = segments[i]!;
      if (expected.startsWith("{") && expected.endsWith("}")) {
        if (actual.length === 0) {
          matched = false;
          break;
        }
      } else if (expected !== actual) {
        matched = false;
        break;
      }
    }
    if (matched) return matcher.template;
  }
  return UNRECOGNIZED_CLOUDFLARE_API_PATH;
}

const SAFE_READ_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const CLOUDFLARE_OAUTH_SCOPE_LABELS: Readonly<Record<string, string>> = {
  "workers-scripts.admin": "Workers Admin (workers-scripts.admin)",
  "workers-scripts.edit": "Workers Scripts Write (workers-scripts.edit)",
  "workers-scripts.metadata_read": "Workers Scripts Read (workers-scripts.metadata_read)",
  "workers-observability.read": "Workers Observability Read (workers-observability.read)",
};

interface CloudflareRouteMatcher {
  readonly method: string;
  readonly path: string;
  readonly slice: string;
  readonly access: "read" | "write" | "dynamic";
  readonly requiredOAuthScopes: readonly string[];
  readonly segments: readonly string[];
  readonly literalCount: number;
}

const CLOUDFLARE_ROUTE_MATCHERS: readonly CloudflareRouteMatcher[] = Object.values(CF_OPERATIONS)
  .map((op) => {
    const segments = op.path.split("/").filter((s) => s.length > 0);
    const literalCount = segments.filter((s) => !(s.startsWith("{") && s.endsWith("}"))).length;
    return {
      method: op.httpMethod.toUpperCase(),
      path: op.path,
      slice: op.slice,
      access: op.access,
      requiredOAuthScopes: op.requiredOAuthScopes ?? [],
      segments,
      literalCount,
    };
  })
  .toSorted((a, b) => b.literalCount - a.literalCount || b.segments.length - a.segments.length);

function matchCloudflareOperationRoute(
  method: string,
  path: string,
): CloudflareRouteMatcher | undefined {
  const upperMethod = method.toUpperCase();
  let pathname = path.trim();
  if (/^https?:\/\//i.test(pathname)) {
    try {
      pathname = new URL(pathname).pathname;
    } catch {
      return undefined;
    }
  }
  pathname = pathname.split(/[?#]/, 1)[0] ?? "";
  if (pathname.startsWith("/client/v4/")) {
    pathname = pathname.slice("/client/v4".length);
  }
  const actualSegments = pathname.split("/").filter((s) => s.length > 0);
  for (const matcher of CLOUDFLARE_ROUTE_MATCHERS) {
    if (matcher.method !== upperMethod) continue;
    if (matcher.segments.length !== actualSegments.length) continue;
    let matched = true;
    for (let i = 0; i < matcher.segments.length; i++) {
      const expected = matcher.segments[i]!;
      if (expected.startsWith("{") && expected.endsWith("}")) continue;
      if (actualSegments[i] !== expected) {
        matched = false;
        break;
      }
    }
    if (matched) return matcher;
  }
  return undefined;
}

export type RemediationKind = UpstreamErrorKind;
export type RemediationAction = RemediationActionKind;
export type { RemediationConfidence };
export type ClassifiedCloudflareError = ClassifiedUpstreamError;

export function getCloudflareSliceRemediation(
  sliceId: string | undefined,
): SliceRemediationMetadata | undefined {
  if (!sliceId || !Object.hasOwn(CF_SLICES, sliceId)) return undefined;
  return CF_SLICES[sliceId as keyof typeof CF_SLICES].remediation;
}

/**
 * Returns `true` when Cloudflare's `cf-mitigated` response header indicates an edge challenge
 * page was returned instead of the requested API response.
 */
export function isCloudflareChallengeHeader(value: string | null | undefined): boolean {
  if (!value) return false;
  return value
    .toLowerCase()
    .split(",")
    .some((part) => part.trim() === "challenge");
}

/** Input context for classifying a failed Cloudflare HTTP / envelope response. */
export type ClassifyCloudflareErrorInput = {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  /**
   * Explicit override for whether the failed request may have mutated upstream
   * state. When omitted, derived from the matched compiled operation's `access`
   * (`"read"` -> `false`; `"write"` / `"dynamic"` -> `true`) or HTTP method
   * (`GET` / `HEAD` / `OPTIONS` -> `false`; others -> `true`).
   */
  readonly mayHaveMutated?: boolean;
  readonly slice?: SliceMetadataSpec;
  readonly remediation?: SliceRemediationMetadata;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly retryAfterHeader?: string | null;
  /** Value of Cloudflare's `X-RateLimit-Reset` Unix-timestamp header when present. */
  readonly rateLimitResetHeader?: string | null;
  /** Value of Cloudflare's `cf-mitigated` response header, when present. */
  readonly cfMitigatedHeader?: string | null;
};

export { parseRateLimitResetSeconds, parseRetryAfterSeconds };

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Returns true when `body` is a structured Cloudflare API v4 error envelope
 * (`{ success: false, errors: [{ code: number, message?: string }, ...] }`).
 */
export function isStructuredCloudflareErrorEnvelope(body: unknown): boolean {
  if (!isPlainRecord(body) || body["success"] !== false) return false;
  const errors = body["errors"];
  if (!Array.isArray(errors) || errors.length === 0) return false;
  return errors.every(
    (entry) =>
      isPlainRecord(entry) &&
      typeof entry["code"] === "number" &&
      Number.isFinite(entry["code"]) &&
      (entry["message"] === undefined || typeof entry["message"] === "string"),
  );
}

/**
 * Returns true when `body` matches the documented Cloudflare Workers Observability
 * telemetry HTTP 403 error envelope (`{ success: false, errors: [{ message: "Forbidden", detail?: string }, ...], messages?: [{ message: string }, ...] }`),
 * which Cloudflare's pinned OpenAPI spec defines without numeric `errors[].code` fields.
 */
export function isCloudflareTelemetryForbiddenEnvelope(body: unknown): boolean {
  if (!isPlainRecord(body) || body["success"] !== false) return false;
  const errors = body["errors"];
  if (!Array.isArray(errors) || errors.length === 0) return false;
  if (
    !errors.every(
      (entry) =>
        isPlainRecord(entry) &&
        entry["code"] === undefined &&
        entry["error_chain"] === undefined &&
        entry["message"] === "Forbidden" &&
        (entry["detail"] === undefined || typeof entry["detail"] === "string"),
    )
  ) {
    return false;
  }
  const messages = body["messages"];
  if (messages !== undefined) {
    if (
      !Array.isArray(messages) ||
      !messages.every((entry) => isPlainRecord(entry) && typeof entry["message"] === "string")
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Extracts bounded, deduplicated numeric Cloudflare API error codes from top-level
 * `errors[].code` and nested `errors[].error_chain[].code` only after validating
 * that `body` is a structured Cloudflare API v4 error envelope (`success: false`).
 */
export function extractCloudflareErrorCodes(body: unknown): number[] {
  return isStructuredCloudflareErrorEnvelope(body) ? extractEnvelopeErrorCodes(body) : [];
}

function validateCloudflareDashboardParam(key: string, raw: string): boolean {
  if (key === "account_id" || key === "zone_id") {
    return SAFE_CLOUDFLARE_HEX_ID_RE.test(raw);
  }
  if (key === "worker_name" || key === "script_name") {
    return SAFE_CLOUDFLARE_WORKER_NAME_RE.test(raw);
  }
  return false;
}

/**
 * Builds a Cloudflare Dashboard URL using ONLY validated 32-hex account/zone IDs and strict
 * Worker script names, falling back to `https://dash.cloudflare.com/` on any untrusted parameter.
 */
export function buildSafeDashboardUrl(
  dashboardPathTemplate: string | undefined,
  boundValues?: Readonly<Record<string, string>>,
): string {
  return buildSafeUpstreamDashboardUrl({
    dashboardOrigin: CLOUDFLARE_DASHBOARD_ORIGIN,
    dashboardPathTemplate,
    ...(boundValues ? { boundValues } : {}),
    validateParam: validateCloudflareDashboardParam,
  });
}

/**
 * Deterministically classifies a failed Cloudflare API response into a structured remediation
 * verdict without relying on fragile prose regexes or echoing raw upstream error messages.
 */
export function classifyCloudflareUpstreamError(
  input: ClassifyCloudflareErrorInput,
): ClassifiedCloudflareError {
  const matchedRoute = matchCloudflareOperationRoute(input.method, input.path);
  const mayHaveMutated =
    input.mayHaveMutated ??
    (matchedRoute !== undefined
      ? matchedRoute.access !== "read"
      : !SAFE_READ_HTTP_METHODS.has(input.method.toUpperCase()));
  const sanitizedPath = sanitizeCloudflareApiPathForError(input.path);
  const routeTemplate =
    matchedRoute?.path ??
    (sanitizedPath !== UNRECOGNIZED_CLOUDFLARE_API_PATH ? sanitizedPath : undefined);
  const sliceRemediation =
    input.remediation ?? getCloudflareSliceRemediation(input.slice?.id ?? matchedRoute?.slice);
  if (isCloudflareChallengeHeader(input.cfMitigatedHeader)) {
    const retryAfterSeconds = parseRetryAfterSeconds(
      input.retryAfterHeader,
      input.rateLimitResetHeader,
    );
    const dashboardUrl = buildSafeDashboardUrl(
      sliceRemediation?.dashboardPath,
      input.boundValues,
    );
    return {
      kind: "upstream_transient",
      action: "retry_later",
      confidence: "status-fallback",
      httpStatus: input.status,
      codes: [],
      ...(input.slice ? { sliceId: input.slice.id } : {}),
      retryable: true,
      observerIndeterminate: true,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      summary: `Cloudflare returned an interstitial challenge (HTTP ${input.status}) instead of an API response.`,
      steps: [
        retryAfterSeconds !== undefined
          ? `Wait at least ${retryAfterSeconds} seconds and retry.`
          : "Wait briefly and retry the request.",
      ],
      requiredPermissions: [],
      dashboardUrl,
      ...(routeTemplate !== undefined ? { routeTemplate } : {}),
    };
  }
  const classified = classifyUpstreamHttpError({
    providerName: "Cloudflare",
    dashboardOrigin: CLOUDFLARE_DASHBOARD_ORIGIN,
    status: input.status,
    body: input.body,
    mayHaveMutated,
    retryAfterHeader: input.retryAfterHeader,
    rateLimitResetHeader: input.rateLimitResetHeader,
    ...(input.slice ? { slice: input.slice } : {}),
    ...(sliceRemediation ? { remediation: sliceRemediation } : {}),
    ...(input.boundValues ? { boundValues: input.boundValues } : {}),
    ...(routeTemplate !== undefined ? { routeTemplate } : {}),
    validateDashboardParam: validateCloudflareDashboardParam,
    rateLimitCodes: CLOUDFLARE_RATE_LIMIT_CODES,
    authFailureCodes: GLOBAL_AUTH_FAILURE_CODES,
    extractErrorCodes: (body) =>
      isStructuredCloudflareErrorEnvelope(body)
        ? extractEnvelopeErrorCodesDetailed(body)
        : { codes: [], truncated: false },
    classifyPlatformCode: ({
      status,
      codes,
      slice,
      remediation,
      requiredPermissions,
      baseDashboardUrl,
      retryAfterSeconds,
    }) => {
      if (status === 429 && codes.includes(10000)) {
        return {
          kind: "rate_limited",
          action: "retry_later",
          confidence: "exact-code",
          httpStatus: status,
          codes,
          matchedCode: 10000,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: true,
          observerIndeterminate: true,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          summary: "Cloudflare API rate limit reached.",
          steps: [
            retryAfterSeconds !== undefined
              ? `Wait at least ${retryAfterSeconds} seconds before retrying.`
              : "Wait briefly and retry with exponential backoff.",
          ],
          requiredPermissions: [],
        };
      }
      if (status === 401 && codes.includes(10000)) {
        return {
          kind: "authentication_failed",
          action: "reconnect_token",
          confidence: "exact-code",
          httpStatus: status,
          codes,
          matchedCode: 10000,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: false,
          observerIndeterminate: true,
          summary: "Cloudflare authentication failed (token expired, revoked, or malformed, code 10000).",
          steps: ["Reconnect your Cloudflare account in the Gatekeeper to obtain a fresh OAuth token."],
          requiredPermissions,
          dashboardUrl: baseDashboardUrl,
        };
      }
      // Routing failures (7000/7003) mean the gateway did not reach the endpoint and must
      // remain observerIndeterminate even when a permission or resource code co-occurs.
      const routingCode = codes.find((code) => CLOUDFLARE_ROUTING_FAILURE_CODES.has(code));
      if (routingCode !== undefined) {
        return {
          kind: "unknown",
          action: "check_input",
          confidence: "exact-code",
          httpStatus: status,
          codes,
          matchedCode: routingCode,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: false,
          observerIndeterminate: true,
          summary: `Cloudflare API could not route the request (code ${routingCode}).`,
          steps: [
            "Verify the target account ID, Worker script name, and API endpoint path.",
            "Retry if Cloudflare API routing was transiently unavailable.",
          ],
          requiredPermissions: [],
        };
      }
      if (codes.includes(9109)) {
        return {
          kind: "missing_permission",
          action: "reconnect_token",
          confidence: "exact-code",
          httpStatus: status,
          codes,
          matchedCode: 9109,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: false,
          observerIndeterminate: false,
          summary: slice
            ? `Cloudflare credentials are not authorized for ${slice.title} (code 9109).`
            : "Cloudflare credentials are not authorized to access the requested resource (code 9109).",
          steps: [
            requiredPermissions.length > 0
              ? `Reconnect Cloudflare to grant: ${requiredPermissions.join(", ")}.`
              : "Reconnect Cloudflare to refresh access to this account.",
            "Confirm your Cloudflare user role has permission on the target account or zone.",
          ],
          requiredPermissions,
          dashboardUrl: baseDashboardUrl,
        };
      }
      if (codes.includes(10023)) {
        return {
          kind: "missing_permission",
          action: "reconnect_token",
          confidence: "exact-code",
          httpStatus: status,
          codes,
          matchedCode: 10023,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: false,
          observerIndeterminate: false,
          summary: slice
            ? `Cloudflare credentials are not authorized for ${slice.title} (code 10023).`
            : "Cloudflare rejected the request because the credential is not authorized for this action (code 10023).",
          steps: [
            requiredPermissions.length > 0
              ? `Reconnect Cloudflare to grant: ${requiredPermissions.join(", ")}.`
              : "Reconnect Cloudflare with the required permissions for this resource.",
            "Confirm your Cloudflare user role has permission on the target account.",
          ],
          requiredPermissions,
          dashboardUrl: baseDashboardUrl,
        };
      }
      if (codes.includes(10000) && (status === 403 || status === 200)) {
        return {
          kind: "missing_permission",
          action: "reconnect_token",
          confidence: "ambiguous",
          httpStatus: status,
          codes,
          matchedCode: 10000,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: false,
          observerIndeterminate: false,
          summary: slice
            ? `Cloudflare denied access to ${slice.title} (code 10000): either the Cloudflare token lacks required permissions or the product/plan is not enabled on this account.`
            : "Cloudflare denied access (code 10000): either token permissions are missing or the target product is not enabled on this account.",
          steps: [
            requiredPermissions.length > 0
              ? `Reconnect Cloudflare and verify permissions: ${requiredPermissions.join(", ")}.`
              : "Reconnect Cloudflare and verify permissions for the target resource.",
            ...(remediation
              ? [
                  `If token permissions are already granted, open ${baseDashboardUrl} to check enablement (${remediation.enablementSummary}).`,
                ]
              : [`Open ${baseDashboardUrl} to verify the feature is enabled on this Cloudflare account.`]),
          ],
          requiredPermissions,
          dashboardUrl: baseDashboardUrl,
          secondaryHint:
            "Cloudflare returns code 10000 ('Authentication error') for both insufficient token scopes and unenabled account features.",
        };
      }
      if (
        status === 403 &&
        codes.length === 0 &&
        matchedRoute !== undefined &&
        CLOUDFLARE_TELEMETRY_FORBIDDEN_ROUTES.has(matchedRoute.path) &&
        isCloudflareTelemetryForbiddenEnvelope(input.body)
      ) {
        return {
          kind: "missing_permission",
          action: "reconnect_token",
          confidence: "ambiguous",
          httpStatus: status,
          codes,
          ...(slice ? { sliceId: slice.id } : {}),
          ...(routeTemplate !== undefined ? { routeTemplate } : {}),
          retryable: false,
          observerIndeterminate: false,
          summary: slice
            ? `Cloudflare denied access to ${slice.title} (HTTP 403 Forbidden): either the Cloudflare token lacks required permissions or Workers Observability is not enabled on this account.`
            : "Cloudflare denied access to Workers Observability telemetry (HTTP 403 Forbidden): either the Cloudflare token lacks required permissions or Workers Observability is not enabled on this account.",
          steps: [
            requiredPermissions.length > 0
              ? `Reconnect Cloudflare and verify permissions: ${requiredPermissions.join(", ")}.`
              : "Reconnect Cloudflare and verify Workers Observability permissions for the target account.",
            ...(remediation
              ? [
                  `If token permissions are already granted, open ${baseDashboardUrl} to check enablement (${remediation.enablementSummary}).`,
                ]
              : [
                  `Open ${baseDashboardUrl} to verify Workers Observability is enabled on this Cloudflare account.`,
                ]),
          ],
          requiredPermissions,
          dashboardUrl: baseDashboardUrl,
          secondaryHint:
            'Cloudflare Workers Observability telemetry endpoints return HTTP 403 with { success: false, errors: [{ message: "Forbidden" }] } without a numeric error code for insufficient token permissions or unenabled observability.',
        };
      }
      return undefined;
    },
  });

  if (classified.kind === "missing_permission" && matchedRoute && matchedRoute.requiredOAuthScopes.length > 0) {
    const scopeLabels = matchedRoute.requiredOAuthScopes.map(
      (scope) => CLOUDFLARE_OAUTH_SCOPE_LABELS[scope] ?? scope,
    );
    const opStep = `Reconnect Cloudflare to grant ${scopeLabels.join(", ")} required by this operation before retrying.`;
    const steps = classified.steps[0]?.startsWith("Reconnect Cloudflare")
      ? [opStep, ...classified.steps.slice(1)]
      : [opStep, ...classified.steps];
    const requiredPermissions = [
      ...classified.requiredPermissions,
      ...scopeLabels.filter((label) => !classified.requiredPermissions.includes(label)),
    ];
    return { ...classified, steps, requiredPermissions };
  }

  return classified;
}

/**
 * Typed upstream error thrown by Cloudflare Gatekeeper HTTP helpers.
 * Raw upstream `errors[].message` strings are NEVER echoed into error messages or telemetry.
 */
export class CloudflareUpstreamError extends GatekeeperUpstreamError {
  /** True when Cloudflare returned a structured API v4 error envelope
   * (`{ success: false, errors: [{ code, message? }, ...] }`), proving the Cloudflare API
   * itself rejected the request rather than a gateway/proxy error or malformed JSON payload. */
  readonly explicitEnvelopeFailure: boolean;
  /** True when Cloudflare returned a `cf-mitigated: challenge` edge interstitial before the API processed the request. */
  readonly interstitialChallenge: boolean;
  constructor(
    method: string,
    path: string | undefined,
    classification: ClassifiedCloudflareError,
    options?: {
      readonly explicitEnvelopeFailure?: boolean;
      readonly interstitialChallenge?: boolean;
    },
  ) {
    super("Cloudflare", method, path, classification);
    this.name = "CloudflareUpstreamError";
    this.explicitEnvelopeFailure = options?.explicitEnvelopeFailure === true;
    this.interstitialChallenge = options?.interstitialChallenge === true;
  }
}
