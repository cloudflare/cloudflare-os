import { CF_OPERATIONS } from "./generated/cf-catalog.js";
import type {
  GatekeeperExecutionOutcomeSpec,
  GatekeeperResponseProjectionSpec,
  RemediationActionKind,
  SliceMetadataSpec,
  SliceRemediationMetadata,
  UpstreamErrorKind,
} from "./overlay-policy.js";
import {
  buildSafeDashboardUrl as buildSafeUpstreamDashboardUrl,
  classifyUpstreamHttpError,
  extractEnvelopeErrorCodes,
  GatekeeperUpstreamError,
  parseRateLimitResetSeconds,
  parseRetryAfterSeconds,
  type ClassifiedUpstreamError,
  type RemediationConfidence,
} from "./upstream-errors.js";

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

export interface CloudflareRouteMatcher {
  readonly method: string;
  readonly path: string;
  readonly slice: string;
  readonly segments: readonly string[];
  readonly literalCount: number;
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec;
  readonly responseProjection?: GatekeeperResponseProjectionSpec;
}

const CLOUDFLARE_ROUTE_MATCHERS: readonly CloudflareRouteMatcher[] = Object.values(CF_OPERATIONS)
  .map((op) => {
    const segments = op.path.split("/").filter((s) => s.length > 0);
    const literalCount = segments.filter((s) => !(s.startsWith("{") && s.endsWith("}"))).length;
    const responseProjection =
      "responseProjection" in op ? op.responseProjection : undefined;
    return {
      method: op.httpMethod.toUpperCase(),
      path: op.path,
      slice: op.slice,
      segments,
      literalCount,
      ...(op.executionOutcome !== undefined ? { executionOutcome: op.executionOutcome } : {}),
      ...(responseProjection !== undefined ? { responseProjection } : {}),
    };
  })
  .toSorted((a, b) => b.literalCount - a.literalCount || b.segments.length - a.segments.length);

export function matchCloudflareOperationRoute(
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

/**
 * Hand-maintained Cloudflare per-slice remediation copy (dashboard deep-links,
 * required permissions, enablement guidance, and numeric error-code rules).
 * Lives alongside the error classifier rather than in `policy.config.ts`.
 */
export const CLOUDFLARE_SLICE_REMEDIATION: Readonly<Record<string, SliceRemediationMetadata>> = {
  "account-observability": {
    dashboardPath: "/{account_id}/workers-and-pages/observability",
    requiredPermissions: ["Account: Workers Observability: Read"],
    enablementSummary:
      "Workers Observability must be enabled on the target Worker (observability.enabled = true) and the account must allow telemetry reads.",
    enablementSteps: [
      "Open Workers Observability in the Cloudflare Dashboard for this account.",
      "Ensure observability logging is enabled on the target Worker and the account role permits reading logs.",
      "Reconnect your Cloudflare account in the Gatekeeper if the OAuth grant lacks Workers Observability Read scope.",
    ],
  },
  "worker-observability": {
    dashboardPath: "/{account_id}/workers/services/view/{worker_name}/production/observability",
    requiredPermissions: ["Account: Workers Observability: Read"],
    enablementSummary:
      "Workers observability must be enabled for this Worker and the token must grant Workers Observability Read scope.",
    enablementSteps: [
      "Open the Worker's Observability tab in the Cloudflare Dashboard.",
      "Ensure observability logging is enabled on the Worker.",
      "Reconnect Cloudflare if the token lacks Workers Observability Read scope.",
    ],
    errorCodes: {
      "10104": {
        kind: "missing_permission",
        action: "reconnect_token",
        summary:
          "Cloudflare rejected the Workers observability request because the OAuth token lacks permission for this Worker or account (code 10104).",
        steps: [
          "Reconnect Cloudflare so the OAuth grant includes Workers Observability Read scope.",
          "Verify your Cloudflare user role grants access to the target Worker.",
        ],
        dashboardPath:
          "/{account_id}/workers/services/view/{worker_name}/production/observability",
      },
    },
  },
  "worker-script": {
    dashboardPath: "/{account_id}/workers-and-pages",
    requiredPermissions: [
      "Account: Workers Scripts: Read",
      "Account: Workers Scripts: Edit",
      "Account: Workers Admin (for creating or deleting Workers, or writing Worker secrets)",
    ],
    enablementSummary:
      "Workers must be initialized on the account (workers.dev subdomain / Workers plan) and the token must have Workers Scripts permissions (plus Workers Admin when creating or deleting a Worker, or writing Worker secrets).",
    enablementSteps: [
      "Open Workers & Pages in the Cloudflare Dashboard for this account.",
      "Confirm Workers is initialized and within your plan's script limit.",
      "Reconnect Cloudflare with Workers Scripts Read/Edit permissions if needed.",
    ],
    errorCodes: {
      "10023": {
        kind: "missing_permission",
        action: "reconnect_token",
        summary:
          "Cloudflare rejected the Workers request because the credential is not authorized for this action (code 10023).",
        steps: [
          "Reconnect Cloudflare to grant Workers Scripts Read and Write permissions.",
          "Verify your Cloudflare user role permits managing Workers on this account.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "10037": {
        kind: "quota_exceeded",
        action: "open_dashboard",
        summary:
          "This account has reached the maximum number of Workers allowed on its current plan (code 10037).",
        steps: [
          "Open Workers & Pages in the Cloudflare Dashboard to remove unused Workers or upgrade your Workers plan.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "100103": {
        kind: "quota_exceeded",
        action: "check_input",
        summary:
          "This Worker has reached the maximum number of tags allowed (code 100103).",
        steps: [
          "Reduce the number of tags on the Worker and retry.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "10007": {
        kind: "resource_not_found",
        action: "check_input",
        summary:
          "The target Worker script does not exist in this Cloudflare account (code 10007).",
        steps: [
          "Verify the Worker script name in Workers & Pages and confirm it has been deployed.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "10016": {
        kind: "invalid_request",
        action: "check_input",
        summary: "Cloudflare rejected the Worker name as invalid (code 10016).",
        steps: [
          "Use 1 to 63 lowercase ASCII letters, digits, hyphens, or underscores starting with a letter or digit.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "10040": {
        kind: "invalid_request",
        action: "check_input",
        summary: "A Worker with this name already exists in the Cloudflare account (code 10040).",
        steps: [
          "Connect the existing Worker instead, or choose a different Worker name.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "100315": {
        kind: "invalid_request",
        action: "check_input",
        summary:
          "Cloudflare rejected the Worker name because preview URLs require names of 54 characters or fewer (code 100315).",
        steps: ["Choose a Worker name with 54 or fewer characters."],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "10021": {
        kind: "invalid_request",
        action: "check_input",
        summary:
          "Cloudflare rejected the Worker request because the payload or module source failed validation (code 10021).",
        steps: [
          "Review the Worker request fields, settings, or uploaded module source for invalid values, syntax errors, or unsupported runtime constructs and retry.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "100146": {
        kind: "resource_not_found",
        action: "check_input",
        summary:
          "The target Worker version ID does not exist for this Worker script (code 100146).",
        steps: [
          "Call listVersions to retrieve valid immutable version UUIDs for this Worker script.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
  "10214": {
    kind: "invalid_request",
    action: "check_input",
    summary:
      "Secrets cannot be modified at the script level while a partial traffic split or undeployed newer Worker version exists (code 10214).",
    steps: [
      "This gatekeeper's putSecret and deleteSecret actions use Cloudflare's legacy script-level secret endpoints and cannot preserve an active partial rollout or undeployed newer version.",
      "To rotate secrets without changing the active rollout, use Cloudflare's version-scoped secret commands (`wrangler versions secret put/delete`, https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers).",
      "Alternatively, deploy the latest uploaded Worker version to 100% traffic with deployVersion, then reject any failed secret action and propose a fresh putSecret or deleteSecret.",
    ],
    dashboardPath: "/{account_id}/workers-and-pages",
  },
  "10215": {
    kind: "invalid_request",
    action: "check_input",
    summary:
      "Secrets cannot be modified at the script level while an undeployed newer Worker version or partial traffic split exists (code 10215).",
    steps: [
      "This gatekeeper's putSecret and deleteSecret actions use Cloudflare's legacy script-level secret endpoints and cannot preserve an active partial rollout or undeployed newer version.",
      "To rotate secrets without changing the active rollout, use Cloudflare's version-scoped secret commands (`wrangler versions secret put/delete`, https://developers.cloudflare.com/workers/configuration/secrets/#secrets-on-deployed-workers).",
      "Alternatively, deploy the latest uploaded Worker version to 100% traffic with deployVersion, then reject any failed secret action and propose a fresh putSecret or deleteSecret.",
    ],
    dashboardPath: "/{account_id}/workers-and-pages",
  },
      "10056": {
        kind: "resource_not_found",
        action: "check_input",
        summary: "The target Worker secret does not exist on this Worker script (code 10056).",
        steps: [
          "Call listSecrets to verify the exact secret name on this Worker script before retrying deleteSecret.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
      "10210": {
        kind: "invalid_request",
        action: "check_input",
        summary:
          "Cloudflare rejected the Worker deployment request because one or more target version IDs or deployment parameters are invalid (code 10210).",
        steps: [
          "Call listVersions to verify every target versionId exists for this Worker script and is deployable.",
          "Confirm version split percentages are each between 0 and 100 (inclusive) and sum to 100, then retry deployVersion or rollbackDeployment.",
        ],
        dashboardPath: "/{account_id}/workers-and-pages",
      },
    },
  },
};

export function getCloudflareSliceRemediation(
  sliceId: string | undefined,
): SliceRemediationMetadata | undefined {
  return sliceId ? CLOUDFLARE_SLICE_REMEDIATION[sliceId] : undefined;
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
  readonly slice?: SliceMetadataSpec;
  readonly remediation?: SliceRemediationMetadata;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly retryAfterHeader?: string | null;
  /** Value of Cloudflare's `X-RateLimit-Reset` Unix-timestamp header, when present. */
  readonly rateLimitResetHeader?: string | null;
  /** Value of Cloudflare's `cf-mitigated` response header, when present. */
  readonly cfMitigatedHeader?: string | null;
  /**
   * Optional execution-outcome policy override. When omitted, resolved automatically from the
   * compiled Cloudflare operation catalog for `(method, path)`. Pass `null` to explicitly classify
   * a verified read-only call on a dynamic endpoint (for example a dry-run telemetry query).
   */
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec | null;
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
  const sanitizedPath = sanitizeCloudflareApiPathForError(input.path);
  const routeTemplate =
    matchedRoute?.path ??
    (sanitizedPath !== UNRECOGNIZED_CLOUDFLARE_API_PATH ? sanitizedPath : undefined);
  const sliceRemediation =
    input.remediation ?? getCloudflareSliceRemediation(input.slice?.id ?? matchedRoute?.slice);
  const executionOutcome =
    input.executionOutcome === null
      ? undefined
      : (input.executionOutcome ?? matchedRoute?.executionOutcome);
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
  return classifyUpstreamHttpError({
    providerName: "Cloudflare",
    dashboardOrigin: CLOUDFLARE_DASHBOARD_ORIGIN,
    status: input.status,
    body: input.body,
    retryAfterHeader: input.retryAfterHeader,
    rateLimitResetHeader: input.rateLimitResetHeader,
    ...(input.slice ? { slice: input.slice } : {}),
    ...(sliceRemediation ? { remediation: sliceRemediation } : {}),
    ...(input.boundValues ? { boundValues: input.boundValues } : {}),
    ...(routeTemplate !== undefined ? { routeTemplate } : {}),
    ...(executionOutcome ? { executionOutcome } : {}),
    validateDashboardParam: validateCloudflareDashboardParam,
    rateLimitCodes: CLOUDFLARE_RATE_LIMIT_CODES,
    authFailureCodes: GLOBAL_AUTH_FAILURE_CODES,
    extractErrorCodes: extractCloudflareErrorCodes,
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
      if (codes.includes(10000)) {
        if (status === 401) {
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
        if (status === 403 || status === 200) {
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
      }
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
      return undefined;
    },
  });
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
