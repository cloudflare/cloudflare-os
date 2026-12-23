/**
 * Vendor-agnostic upstream HTTP/envelope error classification and secret-free
 * remediation formatter. Extracts bounded numeric error codes from upstream
 * JSON envelopes without ever echoing raw provider `message` prose.
 */

import { pathSegment } from "@gadgets/gatekeeper-kit/endpoint";
import type {
  GatekeeperExecutionOutcomeSpec,
  RemediationActionKind,
  SliceMetadataSpec,
  SliceRemediationMetadata,
  UpstreamErrorCodeRule,
  UpstreamErrorKind,
} from "@gadgets/gatekeeper-kit/policy";
import { isOutcomeUnknownStatus } from "@gadgets/gatekeeper-kit/transport-policy";

export { isOutcomeUnknownStatus };

export type RemediationConfidence = "exact-code" | "ambiguous" | "status-fallback";

export interface ClassifiedUpstreamError {
  readonly kind: UpstreamErrorKind;
  readonly action: RemediationActionKind;
  readonly confidence: RemediationConfidence;
  readonly httpStatus: number;
  readonly codes: readonly number[];
  readonly matchedCode?: number;
  readonly sliceId?: string;
  readonly routeTemplate?: string;
  readonly retryable: boolean;
  readonly observerIndeterminate: boolean;
  readonly retryAfterSeconds?: number;
  readonly summary: string;
  readonly steps: readonly string[];
  readonly requiredPermissions: readonly string[];
  readonly dashboardUrl?: string;
  readonly secondaryHint?: string;
}

export const DEFAULT_MAX_ERROR_CHAIN_DEPTH = 4;
export const DEFAULT_MAX_EXTRACTED_ERROR_CODES = 16;

export interface ExtractErrorCodesOptions {
  readonly maxDepth?: number;
  readonly maxCodes?: number;
}

export interface ExtractedEnvelopeErrorCodes {
  readonly codes: number[];
  readonly truncated: boolean;
}

/**
 * Extracts bounded, deduplicated numeric error codes breadth-first (`errors[].code` before nested
 * `error_chain[].code`) and reports whether additional distinct codes or deeper chains were truncated.
 */
export function extractEnvelopeErrorCodesDetailed(
  body: unknown,
  options?: ExtractErrorCodesOptions,
): ExtractedEnvelopeErrorCodes {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_ERROR_CHAIN_DEPTH;
  const maxCodes = options?.maxCodes ?? DEFAULT_MAX_EXTRACTED_ERROR_CODES;
  const seen = new Set<number>();
  const out: number[] = [];
  let truncated = false;

  if (body && typeof body === "object") {
    const rootErrors = (body as { errors?: unknown }).errors;
    if (Array.isArray(rootErrors)) {
      const visitedLists = new Set<readonly unknown[]>([rootErrors]);
      let currentLevel: readonly unknown[][] = [rootErrors];
      for (let depth = 0; currentLevel.length > 0 && !truncated; depth++) {
        const nextLevel: unknown[][] = [];
        for (const list of currentLevel) {
          for (const item of list) {
            if (!item || typeof item !== "object") continue;
            const rec = item as { code?: unknown; error_chain?: unknown };
            if (typeof rec.code === "number" && Number.isInteger(rec.code) && rec.code > 0 && !seen.has(rec.code)) {
              if (out.length >= maxCodes) {
                truncated = true;
                break;
              }
              seen.add(rec.code);
              out.push(rec.code);
            }
            if (Array.isArray(rec.error_chain) && rec.error_chain.length > 0 && !visitedLists.has(rec.error_chain)) {
              visitedLists.add(rec.error_chain);
              nextLevel.push(rec.error_chain);
            }
          }
          if (truncated) break;
        }
        if (!truncated && nextLevel.length > 0 && depth >= maxDepth) {
          truncated = true;
          break;
        }
        currentLevel = nextLevel;
      }
    }
  }
  return { codes: out, truncated };
}

/** Extracts bounded, deduplicated numeric error codes from `errors[].code` and nested `error_chain[].code`. */
export function extractEnvelopeErrorCodes(body: unknown, options?: ExtractErrorCodesOptions): number[] {
  return extractEnvelopeErrorCodesDetailed(body, options).codes;
}

export type DashboardUrlParamValidator = (paramName: string, rawValue: string) => boolean;

export interface BuildSafeDashboardUrlOptions {
  readonly dashboardOrigin: string;
  readonly dashboardPathTemplate?: string;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly validateParam?: DashboardUrlParamValidator;
}

/** Builds a provider dashboard deep-link using only validated capability IDs, falling back to `dashboardOrigin`. */
export function buildSafeDashboardUrl(options: BuildSafeDashboardUrlOptions): string {
  const origin = options.dashboardOrigin.replace(/\/+$/, "");
  const fallback = `${origin}/`;
  const tpl = options.dashboardPathTemplate;
  if (!tpl || !tpl.startsWith("/")) return fallback;
  let safe = true;
  const resolved = tpl.replace(/\{([a-zA-Z0-9_]+)\}/g, (_match, paramName: string) => {
    const raw = options.boundValues?.[paramName];
    if (!raw || (options.validateParam && !options.validateParam(paramName, raw))) {
      safe = false;
      return "";
    }
    try {
      return pathSegment(raw);
    } catch {
      safe = false;
      return "";
    }
  });
  if (!safe || resolved.includes("..") || resolved.includes("//")) return fallback;
  return `${origin}${resolved}`;
}

/**
 * Parses a Unix epoch timestamp header such as Cloudflare's `X-RateLimit-Reset`
 * (seconds since epoch) into positive delay seconds without truncating the
 * provider's advertised retry delay.
 */
export function parseRateLimitResetSeconds(
  header: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const resetEpochSec = Number(trimmed);
  if (!Number.isSafeInteger(resetEpochSec)) return undefined;
  const diff = Math.ceil(resetEpochSec - nowMs / 1000);
  return diff > 0 ? diff : undefined;
}

/**
 * Parses an HTTP `Retry-After` header (with optional `X-RateLimit-Reset` Unix-timestamp
 * fallback) into positive delay seconds, preserving the provider's advertised delay
 * so callers can decide whether it fits within their automatic retry wait budget.
 */
export function parseRetryAfterSeconds(
  header: string | null | undefined,
  rateLimitResetHeader?: string | null,
  nowMs: number = Date.now(),
): number | undefined {
  if (header) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) {
      const secs = Number(trimmed);
      if (Number.isSafeInteger(secs) && secs >= 0) {
        return Math.max(secs, 1);
      }
    }
    const dateMs = Date.parse(trimmed);
    if (!Number.isNaN(dateMs)) {
      const diff = Math.ceil((dateMs - nowMs) / 1000);
      if (diff > 0) return diff;
    }
  }
  return parseRateLimitResetSeconds(rateLimitResetHeader, nowMs);
}

export interface PlatformErrorClassificationContext {
  readonly providerName: string;
  readonly status: number;
  readonly codes: readonly number[];
  readonly slice?: SliceMetadataSpec;
  readonly remediation?: SliceRemediationMetadata;
  readonly requiredPermissions: readonly string[];
  readonly baseDashboardUrl?: string;
  readonly retryAfterSeconds?: number;
}

export type PlatformErrorCodeClassifier = (
  ctx: PlatformErrorClassificationContext,
) => ClassifiedUpstreamError | undefined;

export interface ClassifyUpstreamHttpErrorInput {
  readonly providerName: string;
  readonly dashboardOrigin?: string;
  readonly status: number;
  readonly body?: unknown;
  /**
   * True when the request was a mutating/non-idempotent write whose upstream
   * outcome is unknown after a timeout (408) or server error (5xx). When set,
   * 408 and 5xx classifications advise verifying provider state (`verify_state`,
   * `retryable: false`) instead of blind retries.
   */
  readonly mayHaveMutated?: boolean;
  /**
   * True when the response body is a structured provider rejection envelope
   * (e.g. Cloudflare `{ success: false, errors: [...] }`). Distinguishes an
   * explicit HTTP 2xx provider rejection from an unreadable or malformed 2xx
   * mutation acknowledgement whose upstream outcome is unknown.
   */
  readonly explicitEnvelopeFailure?: boolean;
  readonly retryAfterHeader?: string | null;

  readonly rateLimitResetHeader?: string | null;
  readonly slice?: SliceMetadataSpec;
  readonly remediation?: SliceRemediationMetadata;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly validateDashboardParam?: DashboardUrlParamValidator;
  readonly routeTemplate?: string;
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec;
  readonly rateLimitCodes?: ReadonlySet<number>;
  readonly authFailureCodes?: ReadonlySet<number>;
  readonly extractErrorCodes?: (body: unknown) => number[] | ExtractedEnvelopeErrorCodes;
  readonly classifyPlatformCode?: PlatformErrorCodeClassifier;
}


function makeClassification(
  base: {
    httpStatus: number;
    codes: readonly number[];
    slice?: SliceMetadataSpec;
    requiredPermissions: readonly string[];
    retryAfterSeconds?: number;
    dashboardUrl?: string;
  },
  fields: {
    kind: UpstreamErrorKind;
    action: RemediationActionKind;
    confidence: RemediationConfidence;
    matchedCode?: number;
    retryable: boolean;
    observerIndeterminate: boolean;
    summary: string;
    steps: readonly string[];
    dashboardUrl?: string;
    secondaryHint?: string;
    includeRetryAfter?: boolean;
  },
): ClassifiedUpstreamError {
  const dashboardUrl = fields.dashboardUrl ?? base.dashboardUrl;
  return {
    kind: fields.kind,
    action: fields.action,
    confidence: fields.confidence,
    httpStatus: base.httpStatus,
    codes: base.codes,
    ...(fields.matchedCode !== undefined ? { matchedCode: fields.matchedCode } : {}),
    ...(base.slice ? { sliceId: base.slice.id } : {}),
    retryable: fields.retryable,
    observerIndeterminate: fields.observerIndeterminate,
    ...(fields.includeRetryAfter && base.retryAfterSeconds !== undefined
      ? { retryAfterSeconds: base.retryAfterSeconds }
      : {}),
    summary: fields.summary,
    steps: fields.steps,
    requiredPermissions: base.requiredPermissions,
    ...(dashboardUrl ? { dashboardUrl } : {}),
    ...(fields.secondaryHint ? { secondaryHint: fields.secondaryHint } : {}),
  };
}

/**
 * Classifies an upstream HTTP error into a secret-free `ClassifiedUpstreamError`.
 * Precedence: outcome-unknown mutation -> transient 408/429/5xx -> rate-limit/auth/platform
 * -> slice exact code -> HTTP status fallback.
 */
export function classifyUpstreamHttpError(
  input: ClassifyUpstreamHttpErrorInput,
): ClassifiedUpstreamError {
  const extracted = input.extractErrorCodes
    ? input.extractErrorCodes(input.body)
    : extractEnvelopeErrorCodesDetailed(input.body);
  const codes = Array.isArray(extracted) ? extracted : extracted.codes;
  const truncated = Array.isArray(extracted) ? false : extracted.truncated;
  const result = classifyUpstreamHttpErrorCore(input, codes);
  const finalized =
    truncated && !result.observerIndeterminate
      ? { ...result, observerIndeterminate: true }
      : result;
  return input.routeTemplate !== undefined
    ? { ...finalized, routeTemplate: input.routeTemplate }
    : finalized;
}

function classifyUpstreamHttpErrorCore(
  input: ClassifyUpstreamHttpErrorInput,
  codes: number[],
): ClassifiedUpstreamError {
  const { providerName, dashboardOrigin, status, slice, boundValues, validateDashboardParam } = input;
  const remediation = input.remediation;
  const requiredPermissions = remediation?.requiredPermissions ?? [];
  const baseDashboardUrl = dashboardOrigin
    ? buildSafeDashboardUrl({
        dashboardOrigin,
        dashboardPathTemplate: remediation?.dashboardPath,
        boundValues,
        validateParam: validateDashboardParam,
      })
    : undefined;
  const retryAfterSeconds = parseRetryAfterSeconds(
    input.retryAfterHeader,
    input.rateLimitResetHeader,
  );
  const base = {
    httpStatus: status,
    codes,
    slice,
    requiredPermissions,
    retryAfterSeconds,
    dashboardUrl: baseDashboardUrl,
  };
  const platformCtx: PlatformErrorClassificationContext = {
    providerName,
    status,
    codes,
    slice,
    remediation,
    requiredPermissions,
    baseDashboardUrl,
    retryAfterSeconds,
  };

  // 0a. Outcome-unknown mutation statuses: never retry automatically.
  if (
    isOutcomeUnknownStatus(
      status,
      input.executionOutcome,
      input.explicitEnvelopeFailure !== undefined
        ? { explicitEnvelopeFailure: input.explicitEnvelopeFailure }
        : undefined,
    )
  ) {
    return makeClassification(base, {
      kind: "unknown",
      action: "verify_state",
      confidence: "status-fallback",
      retryable: false,
      observerIndeterminate: true,
      includeRetryAfter: true,
      summary: `${providerName} API returned HTTP ${status} and may have already applied the mutation; outcome unknown.`,
      steps: [
        `Inspect the live ${slice ? slice.title : providerName} state before retrying; do not automatically retry to avoid duplicate mutations.`,
        ...(baseDashboardUrl ? [`Check current state in ${baseDashboardUrl}.`] : []),
      ],
    });
  }

  // 0b. Transient HTTP statuses (408 / 429 / 5xx) stay observerIndeterminate.
  // For ambiguous write failures (408 / 5xx when mayHaveMutated is true), advise
  // checking provider state instead of blindly retrying.
  if (status === 408) {
    if (input.executionOutcome === undefined && input.mayHaveMutated === true) {
      return makeClassification(base, {
        kind: "upstream_transient",
        action: "verify_state",
        confidence: "status-fallback",
        retryable: false,
        observerIndeterminate: true,
        summary: `${providerName} API request timed out (HTTP 408); the write may have been applied.`,
        steps: ["Check provider state to verify whether the write was applied before retrying."],
      });
    }
    return makeClassification(base, {
      kind: "upstream_transient",
      action: "retry_later",
      confidence: "status-fallback",
      retryable: true,
      observerIndeterminate: true,
      includeRetryAfter: true,
      summary: `${providerName} API request timed out (HTTP 408).`,
      steps: ["Wait a moment and retry. No account configuration change is required."],
    });
  }
  if (status === 429) {
    const matchedRateLimitCode = input.rateLimitCodes
      ? codes.find((c) => input.rateLimitCodes!.has(c))
      : undefined;
    if (matchedRateLimitCode !== undefined) {
      return makeClassification(base, {
        kind: "rate_limited",
        action: "retry_later",
        confidence: "exact-code",
        matchedCode: matchedRateLimitCode,
        retryable: true,
        observerIndeterminate: true,
        includeRetryAfter: true,
        summary: `${providerName} API rate limit reached.`,
        steps: [
          retryAfterSeconds !== undefined
            ? `Wait at least ${retryAfterSeconds} seconds before retrying.`
            : "Wait briefly and retry with exponential backoff.",
        ],
      });
    }
    const custom = input.classifyPlatformCode?.(platformCtx);
    if (custom && custom.kind === "rate_limited") {
      return { ...custom, action: "retry_later", retryable: true, observerIndeterminate: true };
    }
    return makeClassification(base, {
      kind: "rate_limited",
      action: "retry_later",
      confidence: "status-fallback",
      retryable: true,
      observerIndeterminate: true,
      includeRetryAfter: true,
      summary: `${providerName} rate-limited the request (HTTP 429).`,
      steps: [
        retryAfterSeconds !== undefined
          ? `Wait ${retryAfterSeconds} seconds and retry.`
          : "Wait briefly and retry the operation.",
      ],
    });
  }
  if (status >= 500 && status <= 599) {
    if (input.executionOutcome === undefined && input.mayHaveMutated === true) {
      return makeClassification(base, {
        kind: "upstream_transient",
        action: "verify_state",
        confidence: "status-fallback",
        retryable: false,
        observerIndeterminate: true,
        summary: `${providerName} API returned a transient server error (HTTP ${status}); the write may have been applied.`,
        steps: ["Check provider state to verify whether the write was applied before retrying."],
      });
    }
    return makeClassification(base, {
      kind: "upstream_transient",
      action: "retry_later",
      confidence: "status-fallback",
      retryable: true,
      observerIndeterminate: true,
      includeRetryAfter: true,
      summary: `${providerName} API returned a transient server error (HTTP ${status}).`,
      steps: ["Wait a moment and retry. No account configuration change is required."],
    });
  }

  // 2a. Platform-wide rate-limit codes on non-429/5xx statuses.
  if (input.rateLimitCodes) {
    const matchedCode = codes.find((c) => input.rateLimitCodes!.has(c));
    if (matchedCode !== undefined) {
      return makeClassification(base, {
        kind: "rate_limited",
        action: "retry_later",
        confidence: "exact-code",
        matchedCode,
        retryable: true,
        observerIndeterminate: true,
        includeRetryAfter: true,
        summary: `${providerName} API rate limit reached.`,
        steps: [
          retryAfterSeconds !== undefined
            ? `Wait at least ${retryAfterSeconds} seconds before retrying.`
            : "Wait briefly and retry with exponential backoff.",
        ],
      });
    }
  }

  // 2b. Credential-failure and indeterminate platform rules take precedence over slice rules.
  if (input.authFailureCodes) {
    const matchedCode = codes.find((c) => input.authFailureCodes!.has(c));
    if (matchedCode !== undefined) {
      return makeClassification(base, {
        kind: "authentication_failed",
        action: "reconnect_token",
        confidence: "exact-code",
        matchedCode,
        retryable: false,
        observerIndeterminate: true,
        summary: `${providerName} rejected the OAuth token or credentials as invalid or expired.`,
        steps: [`Reconnect your ${providerName} account in the Gatekeeper to refresh your OAuth credentials.`],
      });
    }
  }

    const customPlatformVerdict = input.classifyPlatformCode?.(platformCtx);
    if (
      customPlatformVerdict &&
      (customPlatformVerdict.observerIndeterminate ||
        customPlatformVerdict.kind === "authentication_failed" ||
        customPlatformVerdict.kind === "rate_limited" ||
        customPlatformVerdict.kind === "upstream_transient")
    ) {
      return { ...customPlatformVerdict, observerIndeterminate: true };
    }

  const ruleToResult = (
    code: number,
    rule: UpstreamErrorCodeRule,
    forceIndeterminate: boolean,
  ): ClassifiedUpstreamError => {
    const dashboardUrl = dashboardOrigin
      ? buildSafeDashboardUrl({
          dashboardOrigin,
          dashboardPathTemplate: rule.dashboardPath ?? remediation?.dashboardPath,
          boundValues,
          validateParam: validateDashboardParam,
        })
      : undefined;
    const isDefinitiveAccessVerdict =
      rule.kind === "missing_permission" ||
      (rule.kind === "resource_not_found" && status !== 401);
    const indeterminate =
      forceIndeterminate ||
      status >= 500 ||
      status === 429 ||
      status === 408 ||
      status === 402 ||
      !isDefinitiveAccessVerdict;
    return makeClassification(base, {
      kind: rule.kind,
      action: rule.action,
      confidence: "exact-code",
      matchedCode: code,
      retryable: rule.retryable ?? false,
      observerIndeterminate: indeterminate,
      includeRetryAfter: true,
      summary: rule.summary,
      steps: rule.steps,
      dashboardUrl,
    });
  };

  if (remediation?.errorCodes) {
    for (const code of codes) {
      const codeKey = String(code);
      if (!Object.hasOwn(remediation.errorCodes, codeKey)) continue;
      const rule = remediation.errorCodes[codeKey];
      if (
        rule &&
        (rule.kind === "authentication_failed" ||
          rule.kind === "rate_limited" ||
          rule.kind === "upstream_transient")
      ) {
        return ruleToResult(code, rule, true);
      }
    }
    // 2b-permission. Permission refusals take precedence over absence/validation codes (e.g. 404 with 10007 + 9109/10023).
    for (const code of codes) {
      const codeKey = String(code);
      if (!Object.hasOwn(remediation.errorCodes, codeKey)) continue;
      const rule = remediation.errorCodes[codeKey];
      if (rule?.kind === "missing_permission") return ruleToResult(code, rule, false);
    }
  }
  if (customPlatformVerdict?.kind === "missing_permission") {
    return status === 402
      ? { ...customPlatformVerdict, observerIndeterminate: true }
      : customPlatformVerdict;
  }

  // 1. Slice-specific exact numeric code rules.
  if (remediation?.errorCodes) {
    for (const code of codes) {
      const codeKey = String(code);
      if (!Object.hasOwn(remediation.errorCodes, codeKey)) continue;
      const rule = remediation.errorCodes[codeKey];
      if (rule) return ruleToResult(code, rule, false);
    }
  }

  // 2c. Custom provider platform numeric code rules.
  if (customPlatformVerdict) {
    return status === 402
      ? { ...customPlatformVerdict, observerIndeterminate: true }
      : customPlatformVerdict;
  }

  // 3. HTTP status fallbacks.
  if (status === 401) {
    return makeClassification(base, {
      kind: "authentication_failed",
      action: "reconnect_token",
      confidence: "status-fallback",
      retryable: false,
      observerIndeterminate: true,
      summary: `${providerName} authentication failed (HTTP 401).`,
      steps: [`Reconnect your ${providerName} account in the Gatekeeper to refresh credentials.`],
    });
  }

  if (status === 402) {
    return makeClassification(base, {
      kind: "payment_required",
      action: "open_dashboard",
      confidence: "status-fallback",
      retryable: false,
      observerIndeterminate: true,
      summary: `${slice ? slice.title : providerName} requires an active payment method or paid plan (HTTP 402).`,
      steps: remediation?.enablementSteps ?? [
        baseDashboardUrl
          ? `Open ${baseDashboardUrl} to add a payment method or enable the required subscription.`
          : `Open your ${providerName} billing settings to add a payment method or enable the required subscription.`,
        "Retry this request in the Gatekeeper once billing is active.",
      ],
    });
  }

  if (status === 403) {
    return makeClassification(base, {
      kind: "missing_permission",
      action: "reconnect_token",
      confidence: "status-fallback",
      retryable: false,
      observerIndeterminate: true,
      summary: slice
        ? `${providerName} denied access to ${slice.title} (HTTP 403): check token permissions or account product enablement.`
        : `${providerName} returned HTTP 403 Forbidden: check token permissions or account product enablement.`,
      steps: [
        requiredPermissions.length > 0
          ? `Verify your ${providerName} token includes: ${requiredPermissions.join(", ")}.`
          : `Verify your ${providerName} token includes permissions for this endpoint.`,
        ...(remediation
          ? [
              baseDashboardUrl
                ? `Open ${baseDashboardUrl} if the product requires onboarding or plan activation: ${remediation.enablementSummary}`
                : `Check your ${providerName} account settings if the product requires onboarding or plan activation: ${remediation.enablementSummary}`,
            ]
          : [
              baseDashboardUrl
                ? `Open ${baseDashboardUrl} to check account permissions and product enablement.`
                : `Check your ${providerName} account permissions and product enablement settings.`,
            ]),
      ],
      secondaryHint:
        "HTTP 403 without a specific error code can indicate either a missing token permission or an unenabled feature/plan.",
    });
  }

  if (status === 404) {
    return makeClassification(base, {
      kind: "resource_not_found",
      action: "check_input",
      confidence: "status-fallback",
      retryable: false,
      observerIndeterminate: true,
      summary: slice
        ? `The requested ${slice.title} resource or object was not found (HTTP 404).`
        : "The requested resource was not found (HTTP 404).",
      steps: ["Verify the target resource name/key exists and belongs to the bound account."],
    });
  }

  if (status >= 400 && status < 500) {
    return makeClassification(base, {
      kind: "invalid_request",
      action: "check_input",
      confidence: "status-fallback",
      retryable: false,
      observerIndeterminate: true,
      summary: `${providerName} rejected the request parameters (HTTP ${status}).`,
      steps: ["Review the request inputs and retry with valid parameters."],
    });
  }

  if (
    status >= 200 &&
    status < 400 &&
    input.mayHaveMutated === true &&
    input.explicitEnvelopeFailure !== true
  ) {
    return makeClassification(base, {
      kind: "unknown",
      action: "verify_state",
      confidence: "status-fallback",
      retryable: false,
      observerIndeterminate: true,
      summary: `${providerName} API returned an unreadable or unexpected response (HTTP ${status}); the write may have been applied.`,
      steps: [
        `Inspect the live ${slice ? slice.title : providerName} state before retrying; do not automatically retry to avoid duplicate mutations.`,
        ...(baseDashboardUrl ? [`Check current state in ${baseDashboardUrl}.`] : []),
      ],
    });
  }

  return makeClassification(base, {
    kind: "unknown",
    action: "check_input",
    confidence: "status-fallback",
    retryable: false,
    observerIndeterminate: true,
    summary: `${providerName} API returned an unexpected failure (HTTP ${status}).`,
    steps: ["Check the numeric error code and retry."],
  });

}

/** Formats a concise, secret-free remediation message using only `c.routeTemplate` (never concrete URLs). */
export function formatUpstreamRemediationMessage(
  providerName: string,
  method: string,
  _path: string | undefined,
  c: ClassifiedUpstreamError,
): string {
  const codesSuffix = c.codes.length > 0 ? ` [codes: ${c.codes.join(", ")}]` : "";
  const target = c.routeTemplate ? `${method} ${c.routeTemplate}` : method;
  const parts = [
    `${providerName} API (${target}) failed (HTTP ${c.httpStatus})${codesSuffix}, kind=${c.kind}, confidence=${c.confidence}: ${c.summary}`,
  ];
  if (c.dashboardUrl) parts.push(`Dashboard: ${c.dashboardUrl}`);
  if (c.steps.length > 0) {
    parts.push(`How to resolve:\n${c.steps.map((step, i) => `${i + 1}. ${step}`).join("\n")}`);
  }
  if (c.secondaryHint) parts.push(`Note: ${c.secondaryHint}`);
  return parts.join("\n");
}

export interface UpstreamSafeTelemetry {
  readonly httpStatus: number;
  readonly codes: readonly number[];
  readonly kind: UpstreamErrorKind;
  readonly action: RemediationActionKind;
  readonly confidence: RemediationConfidence;
  readonly retryable: boolean;
  readonly sliceId?: string;
}

export function formatUpstreamSafeTelemetry(c: ClassifiedUpstreamError): UpstreamSafeTelemetry {
  return {
    httpStatus: c.httpStatus,
    codes: c.codes,
    kind: c.kind,
    action: c.action,
    confidence: c.confidence,
    retryable: c.retryable,
    ...(c.sliceId ? { sliceId: c.sliceId } : {}),
  };
}

/** Error class guaranteeing raw provider `errors[].message` prose never enters errors or telemetry. */
export class GatekeeperUpstreamError extends Error {
  readonly providerName: string;
  readonly method: string;
  readonly path: string | undefined;
  readonly classification: ClassifiedUpstreamError;

  constructor(
    providerName: string,
    method: string,
    _path: string | undefined,
    classification: ClassifiedUpstreamError,
  ) {
    super(
      formatUpstreamRemediationMessage(
        providerName,
        method,
        classification.routeTemplate,
        classification,
      ),
    );
    this.name = "GatekeeperUpstreamError";
    this.providerName = providerName;
    this.method = method;
    this.path = classification.routeTemplate;
    this.classification = classification;
  }

  toAgentErrorMessage(): string {
    return formatUpstreamRemediationMessage(
      this.providerName,
      this.method,
      this.classification.routeTemplate,
      this.classification,
    );
  }

  toSafeTelemetry(): UpstreamSafeTelemetry {
    return formatUpstreamSafeTelemetry(this.classification);
  }
}
