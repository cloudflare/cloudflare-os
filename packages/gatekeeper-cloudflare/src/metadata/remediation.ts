import type {
  RemediationActionKind,
  SliceMetadataSpec,
  UpstreamErrorKind,
} from "./overlay-policy.js";
import {
  buildSafeDashboardUrl as buildSafeUpstreamDashboardUrl,
  classifyUpstreamHttpError,
  extractEnvelopeErrorCodes,
  GatekeeperUpstreamError,
  parseRetryAfterSeconds,
  type ClassifiedUpstreamError,
  type RemediationConfidence,
} from "./upstream-errors.js";

const CLOUDFLARE_DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
const SAFE_CLOUDFLARE_HEX_ID_RE = /^[a-f0-9]{32}$/;
const SAFE_CLOUDFLARE_WORKER_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/i;
const GLOBAL_AUTH_FAILURE_CODES = new Set<number>([6003, 6100, 6111, 9103, 9106]);
const CLOUDFLARE_RATE_LIMIT_CODES = new Set<number>([971]);

export type RemediationKind = UpstreamErrorKind;
export type RemediationAction = RemediationActionKind;
export type { RemediationConfidence };
export type ClassifiedCloudflareError = ClassifiedUpstreamError;

/** Input context for classifying a failed Cloudflare HTTP / envelope response. */
export type ClassifyCloudflareErrorInput = {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly body?: unknown;
  readonly retryAfterHeader?: string | null;
};

export { parseRetryAfterSeconds };

/**
 * Extracts bounded, deduplicated numeric Cloudflare API error codes from top-level
 * `errors[].code` and nested `errors[].error_chain[].code` without reading raw prose.
 */
export function extractCloudflareErrorCodes(body: unknown): number[] {
  return extractEnvelopeErrorCodes(body);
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
  return classifyUpstreamHttpError({
    providerName: "Cloudflare",
    dashboardOrigin: CLOUDFLARE_DASHBOARD_ORIGIN,
    status: input.status,
    body: input.body,
    retryAfterHeader: input.retryAfterHeader,
    ...(input.slice ? { slice: input.slice } : {}),
    ...(input.boundValues ? { boundValues: input.boundValues } : {}),
    validateDashboardParam: validateCloudflareDashboardParam,
    rateLimitCodes: CLOUDFLARE_RATE_LIMIT_CODES,
    authFailureCodes: GLOBAL_AUTH_FAILURE_CODES,
    classifyPlatformCode: ({
      status,
      codes,
      slice,
      requiredPermissions,
      baseDashboardUrl,
      retryAfterSeconds,
    }) => {
      const remediation = slice?.remediation;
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
            observerIndeterminate: false,
            summary:
              "Cloudflare authentication failed (token expired, revoked, or malformed, code 10000).",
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
      return undefined;
    },
  });
}

/**
 * Typed upstream error thrown by Cloudflare Gatekeeper HTTP helpers.
 * Raw upstream `errors[].message` strings are NEVER echoed into error messages or telemetry.
 */
export class CloudflareUpstreamError extends GatekeeperUpstreamError {
  /**
   * True when Cloudflare returned a structured JSON envelope with `success: false`,
   * proving the provider explicitly rejected the request rather than failing ambiguously.
   */
  readonly explicitEnvelopeFailure: boolean;

  constructor(
    method: string,
    path: string,
    classification: ClassifiedCloudflareError,
    options?: { readonly explicitEnvelopeFailure?: boolean },
  ) {
    super("Cloudflare", method, path, classification);
    this.name = "CloudflareUpstreamError";
    this.explicitEnvelopeFailure = options?.explicitEnvelopeFailure === true;
  }
}
