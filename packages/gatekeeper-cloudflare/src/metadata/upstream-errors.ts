/**
 * Vendor-agnostic Layer-2 upstream HTTP/envelope error classification and
 * secret-free remediation engine.
 *
 * Extracts bounded numeric error codes from upstream JSON envelopes without
 * ever echoing raw provider `.message` prose (which may reflect caller-supplied
 * secrets or filter values), builds validated dashboard deep-links, classifies
 * slice-specific / platform-specific / HTTP-status errors, and formats safe
 * remediation messages and telemetry payloads.
 */

import type {
  GatekeeperExecutionOutcomeSpec,
  RemediationActionKind,
  SliceMetadataSpec,
  UpstreamErrorCodeRule,
  UpstreamErrorKind,
} from "./overlay-policy";

/** Explicit reliability level of an upstream error classification. */
export type RemediationConfidence =
  /** Matched a verified slice-specific or platform-wide numeric error code. */
  | "exact-code"
  /** Upstream status/code is shared between multiple root causes (e.g. missing OAuth scope vs unenabled product). */
  | "ambiguous"
  /** No mapped numeric code matched; classified from HTTP status alone. */
  | "status-fallback";

/** Structured, secret-free classification of a failed upstream API response. */
export interface ClassifiedUpstreamError {
  readonly kind: UpstreamErrorKind;
  readonly action: RemediationActionKind;
  readonly confidence: RemediationConfidence;
  readonly httpStatus: number;
  readonly codes: readonly number[];
  readonly matchedCode?: number;
  readonly sliceId?: string;
  /** Matched catalog route template (never a concrete request URL or query string). */
  readonly routeTemplate?: string;
  readonly retryable: boolean;
  /**
   * True for transient/5xx/429/408, authentication errors, and unexpected non-access
   * 4xx probe failures (such as 400/405/422 invalid_request) where collaborator
   * access checks (`verifyObserverAccess`) MUST fail closed by throwing or
   * refreshing credentials rather than caching a denial.
   */
  readonly observerIndeterminate: boolean;
  readonly retryAfterSeconds?: number;
  readonly summary: string;
  readonly steps: readonly string[];
  readonly requiredPermissions: readonly string[];
  readonly dashboardUrl?: string;
  /** Present when `confidence === "ambiguous"` so both candidate causes are surfaced. */
  readonly secondaryHint?: string;
}

const DEFAULT_MAX_ERROR_CHAIN_DEPTH = 4;
const DEFAULT_MAX_EXTRACTED_ERROR_CODES = 16;

/** Options controlling `extractEnvelopeErrorCodes`. */
export interface ExtractErrorCodesOptions {
  readonly maxDepth?: number;
  readonly maxCodes?: number;
}

/**
 * Extracts bounded, deduplicated numeric error codes from top-level `errors[].code`
 * and nested `errors[].error_chain[].code` arrays. Raw upstream `message` strings
 * are intentionally ignored so caller-supplied values are never echoed.
 */
export function extractEnvelopeErrorCodes(
  body: unknown,
  options?: ExtractErrorCodesOptions,
): number[] {
  if (!body || typeof body !== "object") return [];
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return [];

  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_ERROR_CHAIN_DEPTH;
  const maxCodes = options?.maxCodes ?? DEFAULT_MAX_EXTRACTED_ERROR_CODES;
  const seen = new Set<number>();
  const out: number[] = [];

  const visit = (list: readonly unknown[], depth: number): void => {
    if (depth > maxDepth || out.length >= maxCodes) return;
    for (const item of list) {
      if (out.length >= maxCodes) return;
      if (!item || typeof item !== "object") continue;
      const rec = item as { code?: unknown; error_chain?: unknown };
      if (typeof rec.code === "number" && Number.isInteger(rec.code) && rec.code > 0) {
        if (!seen.has(rec.code)) {
          seen.add(rec.code);
          out.push(rec.code);
        }
      }
      if (Array.isArray(rec.error_chain)) {
        visit(rec.error_chain, depth + 1);
      }
    }
  };

  visit(errors, 0);
  return out;
}

/** Parameter validator callback for `buildSafeDashboardUrl`. */
export type DashboardUrlParamValidator = (paramName: string, rawValue: string) => boolean;

/** Options for `buildSafeDashboardUrl`. */
export interface BuildSafeDashboardUrlOptions {
  readonly dashboardOrigin: string;
  readonly dashboardPathTemplate: string | undefined;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly validateParam?: DashboardUrlParamValidator;
}

/**
 * Builds a provider dashboard deep-link from a declarative `:param` path template
 * using ONLY validated capability IDs. Falls back to `dashboardOrigin` whenever
 * any placeholder is missing or fails validation, preventing untrusted path injection.
 */
export function buildSafeDashboardUrl(options: BuildSafeDashboardUrlOptions): string {
  const { dashboardOrigin, dashboardPathTemplate, boundValues, validateParam } = options;
  const origin = dashboardOrigin.replace(/\/+$/, "");
  const fallback = `${origin}/`;
  if (!dashboardPathTemplate || !dashboardPathTemplate.startsWith("/")) return fallback;
  let safe = true;
  const resolved = dashboardPathTemplate.replace(/\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+)/g, (_m, braceKey?: string, colonKey?: string) => {
    const key = (braceKey ?? colonKey)!;
    const raw = boundValues?.[key];
    if (!raw) {
      safe = false;
      return "";
    }
    if (validateParam && !validateParam(key, raw)) {
      safe = false;
      return "";
    }
    return encodeURIComponent(raw);
  });
  if (!safe || resolved.includes("..") || resolved.includes("//")) {
    return fallback;
  }
  return `${origin}${resolved}`;
}

/** Parses an HTTP `Retry-After` header into bounded positive seconds (`1..3600`). */
export function parseRetryAfterSeconds(header: string | null | undefined): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (/^\d+$/.test(trimmed)) {
    const secs = Number(trimmed);
    if (Number.isFinite(secs) && secs >= 0) {
      return Math.min(Math.max(secs, 1), 3600);
    }
  }
  const dateMs = Date.parse(trimmed);
  if (!Number.isNaN(dateMs)) {
    const diffSeconds = Math.ceil((dateMs - Date.now()) / 1000);
    if (diffSeconds > 0) {
      return Math.min(diffSeconds, 3600);
    }
  }
  return undefined;
}

/** Context supplied to a provider's platform-level numeric error code classifier hook. */
export interface PlatformErrorClassificationContext {
  readonly status: number;
  readonly codes: readonly number[];
  readonly slice?: SliceMetadataSpec;
  readonly requiredPermissions: readonly string[];
  readonly baseDashboardUrl: string;
  readonly retryAfterSeconds?: number;
}

/** Provider-specific platform numeric error classifier callback (for example Cloudflare 9109 / 10000). */
export type PlatformErrorCodeClassifier = (
  ctx: PlatformErrorClassificationContext,
) => ClassifiedUpstreamError | undefined;

/** Input for `classifyUpstreamHttpError`. */
export interface ClassifyUpstreamHttpErrorInput {
  readonly providerName: string;
  readonly dashboardOrigin: string;
  readonly status: number;
  readonly body?: unknown;
  readonly retryAfterHeader?: string | null;
  readonly slice?: SliceMetadataSpec;
  readonly boundValues?: Readonly<Record<string, string>>;
  readonly validateDashboardParam?: DashboardUrlParamValidator;
  /** Matched catalog route template (never a concrete request URL or query string). */
  readonly routeTemplate?: string;
  /** Compiled mutation outcome policy when the failed call may have already applied state. */
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec;
  /** Numeric error codes that always indicate rate limiting across the provider. */
  readonly rateLimitCodes?: ReadonlySet<number>;
  /** Numeric error codes that always indicate expired/invalid auth across the provider. */
  readonly authFailureCodes?: ReadonlySet<number>;
  /** Optional provider hook for platform-specific numeric codes (e.g. ambiguous 403/10000). */
  readonly classifyPlatformCode?: PlatformErrorCodeClassifier;
}

function isOutcomeUnknownStatus(
  status: number,
  executionOutcome: GatekeeperExecutionOutcomeSpec | undefined,
): boolean {
  if (!executionOutcome) return false;
  if (executionOutcome.outcomeUnknownHttpStatuses.includes(status)) return true;
  if (
    status === 408 &&
    !executionOutcome.retryableHttpStatuses.includes(408) &&
    executionOutcome.unknownOnPostDispatchTransportError
  ) {
    return true;
  }
  if (
    status >= 500 &&
    status <= 599 &&
    !executionOutcome.retry5xx &&
    executionOutcome.unknownOnPostDispatchTransportError
  ) {
    return true;
  }
  return false;
}

/**
 * Classifies any failed upstream HTTP response into a structured, secret-free
 * `ClassifiedUpstreamError`:
 * 0a. Outcome-unknown mutation statuses (`executionOutcome`: never recommend retrying)
 * 0b. Transient read/retryable HTTP statuses (408, 429, 5xx)
 * 1. Exact slice-specific numeric `remediation.errorCodes` rules
 * 2. Provider platform-wide numeric code rules (`rateLimitCodes`, `authFailureCodes`, `classifyPlatformCode`)
 * 3. Deterministic HTTP status fallbacks (401, 402, 403, 404, 429, 5xx, 4xx)
 */
export function classifyUpstreamHttpError(
  input: ClassifyUpstreamHttpErrorInput,
): ClassifiedUpstreamError {
  const result = classifyUpstreamHttpErrorCore(input);
  return input.routeTemplate !== undefined
    ? { ...result, routeTemplate: input.routeTemplate }
    : result;
}

function classifyUpstreamHttpErrorCore(
  input: ClassifyUpstreamHttpErrorInput,
): ClassifiedUpstreamError {
  const {
    providerName,
    dashboardOrigin,
    status,
    slice,
    boundValues,
    validateDashboardParam,
    executionOutcome,
  } = input;
  const codes = extractEnvelopeErrorCodes(input.body);
  const remediation = slice?.remediation;
  const requiredPermissions = remediation?.requiredPermissions ?? [];
  const baseDashboardUrl = buildSafeDashboardUrl({
    dashboardOrigin,
    dashboardPathTemplate: remediation?.dashboardPath,
    boundValues,
    validateParam: validateDashboardParam,
  });
  const retryAfterSeconds = parseRetryAfterSeconds(input.retryAfterHeader);
  // 0a. Outcome-unknown statuses for non-retryable mutations must never recommend retrying;
  // callers must inspect live upstream state before deciding whether to resubmit.
  if (isOutcomeUnknownStatus(status, executionOutcome)) {
    return {
      kind: "unknown",
      action: "verify_state",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: false,
      observerIndeterminate: true,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      summary: `${providerName} API returned HTTP ${status} and may have already applied the change (outcome unknown).`,
      steps: [
        `Inspect the live ${slice ? slice.title : providerName} state before submitting again (${baseDashboardUrl}).`,
        "Do not automatically retry this write until you verify whether the previous request took effect.",
      ],
      requiredPermissions,
      dashboardUrl: baseDashboardUrl,
    };
  }
  // 0b. Transient HTTP statuses (408 / 429 / 5xx) take precedence over non-transient
  // error-code matches so failed probes stay observerIndeterminate and retryable
  // even when an upstream error body includes a recognized auth/permission code.
  if (status === 408) {
    return {
      kind: "upstream_transient",
      action: "retry_later",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: true,
      observerIndeterminate: true,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      summary: `${providerName} API request timed out (HTTP 408).`,
      steps: ["Wait a moment and retry. No account configuration change is required."],
      requiredPermissions,
      dashboardUrl: baseDashboardUrl,
    };
  }
  if (status === 429) {
    const matchedRateLimitCode = input.rateLimitCodes
      ? codes.find((c) => input.rateLimitCodes!.has(c))
      : undefined;
    if (matchedRateLimitCode !== undefined) {
      return {
        kind: "rate_limited",
        action: "retry_later",
        confidence: "exact-code",
        httpStatus: status,
        codes,
        matchedCode: matchedRateLimitCode,
        ...(slice ? { sliceId: slice.id } : {}),
        retryable: true,
        observerIndeterminate: true,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        summary: `${providerName} API rate limit reached.`,
        steps: [
          retryAfterSeconds !== undefined
            ? `Wait at least ${retryAfterSeconds} seconds before retrying.`
            : "Wait briefly and retry with exponential backoff.",
        ],
        requiredPermissions,
        dashboardUrl: baseDashboardUrl,
      };
    }
    if (input.classifyPlatformCode) {
      const custom = input.classifyPlatformCode({
        status,
        codes,
        slice,
        requiredPermissions,
        baseDashboardUrl,
        retryAfterSeconds,
      });
      if (custom && custom.kind === "rate_limited") {
        return {
          ...custom,
          action: "retry_later",
          retryable: true,
          observerIndeterminate: true,
        };
      }
    }
    return {
      kind: "rate_limited",
      action: "retry_later",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: true,
      observerIndeterminate: true,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      summary: `${providerName} rate-limited the request (HTTP 429).`,
      steps: [
        retryAfterSeconds !== undefined
          ? `Wait ${retryAfterSeconds} seconds and retry.`
          : "Wait briefly and retry the operation.",
      ],
      requiredPermissions,
      dashboardUrl: baseDashboardUrl,
    };
  }

  if (status >= 500 && status <= 599) {
    return {
      kind: "upstream_transient",
      action: "retry_later",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: true,
      observerIndeterminate: true,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      summary: `${providerName} API returned a transient server error (HTTP ${status}).`,
      steps: ["Wait a moment and retry. No account configuration change is required."],
      requiredPermissions,
      dashboardUrl: baseDashboardUrl,
    };
  }

  // 2a. Platform-wide rate-limit codes (apply before HTTP 401 and slice permission rules
  // so rate-limited 401/403 responses stay retryable and indeterminate).
  if (input.rateLimitCodes) {
    const matched = codes.find((c) => input.rateLimitCodes!.has(c));
    if (matched !== undefined || (status === 429 && codes.length > 0 && input.rateLimitCodes.has(codes[0]!))) {
      const matchedCode = matched ?? codes[0]!;
      return {
        kind: "rate_limited",
        action: "retry_later",
        confidence: "exact-code",
        httpStatus: status,
        codes,
        matchedCode,
        ...(slice ? { sliceId: slice.id } : {}),
        retryable: true,
        observerIndeterminate: true,
        ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
        summary: `${providerName} API rate limit reached.`,
        steps: [
          retryAfterSeconds !== undefined
            ? `Wait at least ${retryAfterSeconds} seconds before retrying.`
            : "Wait briefly and retry with exponential backoff.",
        ],
        requiredPermissions,
      };
    }
  }

  // 2b. Credential-failure and indeterminate platform rules take precedence over definitive
  // slice-specific permission denials on EVERY status (including HTTP 401 and mixed-code HTTP 403
  // envelopes such as [10023, 9106]), so a failed credential check is never misclassified as a
  // cacheable collaborator access denial.
  if (input.authFailureCodes) {
    for (const code of codes) {
      if (input.authFailureCodes.has(code)) {
        return {
          kind: "authentication_failed",
          action: "reconnect_token",
          confidence: "exact-code",
          httpStatus: status,
          codes,
          matchedCode: code,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: false,
          observerIndeterminate: true,
          summary: `${providerName} rejected the OAuth token or credentials as invalid or expired.`,
          steps: [
            `Reconnect your ${providerName} account in the Gatekeeper to refresh your OAuth credentials.`,
          ],
          requiredPermissions,
          dashboardUrl: baseDashboardUrl,
        };
      }
    }
  }

  const customPlatformVerdict = input.classifyPlatformCode
    ? input.classifyPlatformCode({
        status,
        codes,
        slice,
        requiredPermissions,
        baseDashboardUrl,
        retryAfterSeconds,
      })
    : undefined;
  if (
    customPlatformVerdict &&
    (customPlatformVerdict.kind === "authentication_failed" ||
      customPlatformVerdict.kind === "rate_limited" ||
      customPlatformVerdict.kind === "upstream_transient" ||
      (status === 401 && customPlatformVerdict.observerIndeterminate))
  ) {
    return {
      ...customPlatformVerdict,
      observerIndeterminate: true,
    };
  }

  if (remediation?.errorCodes) {
    for (const code of codes) {
      const codeKey = String(code);
      if (!Object.hasOwn(remediation.errorCodes, codeKey)) continue;
      const rule: UpstreamErrorCodeRule | undefined = remediation.errorCodes[codeKey];
      if (
        rule &&
        (rule.kind === "authentication_failed" ||
          rule.kind === "rate_limited" ||
          rule.kind === "upstream_transient")
      ) {
        return {
          kind: rule.kind,
          action: rule.action,
          confidence: "exact-code",
          httpStatus: status,
          codes,
          matchedCode: code,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: rule.retryable ?? false,
          observerIndeterminate: true,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          summary: rule.summary,
          steps: rule.steps,
          requiredPermissions,
          dashboardUrl: buildSafeDashboardUrl({
            dashboardOrigin,
            dashboardPathTemplate: rule.dashboardPath ?? remediation.dashboardPath,
            boundValues,
            validateParam: validateDashboardParam,
          }),
        };
      }
    }
  }

  // HTTP 401 always remains an indeterminate credential failure even when slice permission codes
  // (for example Workers API error 10023) are present in the same response.
  if (status === 401) {
    return {
      kind: "authentication_failed",
      action: "reconnect_token",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: false,
      observerIndeterminate: true,
      summary: `${providerName} authentication failed (HTTP 401).`,
      steps: [`Reconnect your ${providerName} account in the Gatekeeper to refresh credentials.`],
      requiredPermissions,
      dashboardUrl: baseDashboardUrl,
    };
  }

  // 1. Slice-specific exact error code rules (highest precision for non-transient, non-401 statuses)
  if (remediation?.errorCodes) {
    for (const code of codes) {
      const codeKey = String(code);
      if (!Object.hasOwn(remediation.errorCodes, codeKey)) continue;
      const rule: UpstreamErrorCodeRule | undefined = remediation.errorCodes[codeKey];
      if (rule) {
        return {
          kind: rule.kind,
          action: rule.action,
          confidence: "exact-code",
          httpStatus: status,
          codes,
          matchedCode: code,
          ...(slice ? { sliceId: slice.id } : {}),
          retryable: rule.retryable ?? false,
          observerIndeterminate:
            status >= 500 ||
            status === 429 ||
            status === 408 ||
            rule.kind === "authentication_failed" ||
            rule.kind === "invalid_request" ||
            rule.kind === "upstream_transient" ||
            rule.kind === "rate_limited" ||
            rule.kind === "unknown",
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          summary: rule.summary,
          steps: rule.steps,
          requiredPermissions,
          dashboardUrl: buildSafeDashboardUrl({
            dashboardOrigin,
            dashboardPathTemplate: rule.dashboardPath ?? remediation.dashboardPath,
            boundValues,
            validateParam: validateDashboardParam,
          }),
        };
      }
    }
  }

  // 2c. Custom provider platform numeric code rules
  if (customPlatformVerdict) return customPlatformVerdict;

  // 3. HTTP status fallbacks

  if (status === 402) {
    return {
      kind: "payment_required",
      action: "open_dashboard",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: false,
      observerIndeterminate: false,
      summary: slice
        ? `${slice.title} requires an active payment method or paid plan in ${providerName}.`
        : `This ${providerName} operation requires an active payment method or paid plan (HTTP 402).`,
      steps: remediation?.enablementSteps ?? [
        `Open ${baseDashboardUrl} to add a payment method or enable the required subscription.`,
        "Retry this request in the Gatekeeper once billing is active.",
      ],
      requiredPermissions,
      dashboardUrl: baseDashboardUrl,
    };
  }

  if (status === 403) {
    return {
      kind: "missing_permission",
      action: "reconnect_token",
      confidence: "ambiguous",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: false,
      observerIndeterminate: false,
      summary: slice
        ? `${providerName} denied access to ${slice.title} (HTTP 403): check token permissions or account product enablement.`
        : `${providerName} returned HTTP 403 Forbidden: check token permissions or account product enablement.`,
      steps: [
        requiredPermissions.length > 0
          ? `Verify your ${providerName} token includes: ${requiredPermissions.join(", ")}.`
          : `Verify your ${providerName} token includes permission for this endpoint.`,
        ...(remediation
          ? [`Open ${baseDashboardUrl} if the product requires onboarding or plan activation: ${remediation.enablementSummary}`]
          : [`Open ${baseDashboardUrl} to check account permissions and product enablement.`]),
      ],
      requiredPermissions,
      dashboardUrl: baseDashboardUrl,
      secondaryHint:
        "HTTP 403 without a specific error code can indicate either a missing token permission or an unenabled feature/plan.",
    };
  }

  if (status === 404) {
    return {
      kind: "resource_not_found",
      action: "check_input",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: false,
      observerIndeterminate: false,
      summary: slice
        ? `The requested ${slice.title} resource or object was not found (HTTP 404).`
        : "The requested resource was not found (HTTP 404).",
      steps: ["Verify the target resource name/key exists and belongs to the bound account."],
      requiredPermissions,
      dashboardUrl: baseDashboardUrl,
    };
  }

  if (status === 429) {
    return {
      kind: "rate_limited",
      action: "retry_later",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: true,
      observerIndeterminate: true,
      ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
      summary: `${providerName} rate-limited the request (HTTP 429).`,
      steps: [
        retryAfterSeconds !== undefined
          ? `Wait ${retryAfterSeconds} seconds and retry.`
          : "Wait briefly and retry the operation.",
      ],
      requiredPermissions,
    };
  }

  if (status === 408) {
    return {
      kind: "upstream_transient",
      action: "retry_later",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: true,
      observerIndeterminate: true,
      summary: `${providerName} API request timed out (HTTP 408).`,
      steps: ["Wait a moment and retry. No account configuration change is required."],
      requiredPermissions,
    };
  }

  if (status >= 500 && status <= 599) {
    return {
      kind: "upstream_transient",
      action: "retry_later",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: true,
      observerIndeterminate: true,
      summary: `${providerName} API returned a transient server error (HTTP ${status}).`,
      steps: ["Wait a moment and retry. No account configuration change is required."],
      requiredPermissions,
    };
  }

  if (status >= 400 && status < 500) {
    return {
      kind: "invalid_request",
      action: "check_input",
      confidence: "status-fallback",
      httpStatus: status,
      codes,
      ...(slice ? { sliceId: slice.id } : {}),
      retryable: false,
      observerIndeterminate: true,
      summary: `${providerName} rejected the request parameters (HTTP ${status}).`,
      steps: ["Review the request inputs and retry with valid parameters."],
      requiredPermissions,
    };
  }

  return {
    kind: "unknown",
    action: "check_input",
    confidence: "status-fallback",
    httpStatus: status,
    codes,
    ...(slice ? { sliceId: slice.id } : {}),
    retryable: false,
    observerIndeterminate: true,
    summary: `${providerName} API returned an unexpected failure (HTTP ${status}).`,
    steps: ["Check the numeric error code and retry."],
    requiredPermissions,
  };
}

/**
 * Formats a concise, actionable, secret-free remediation message for agents and approvers.
 * Always formats with `c.routeTemplate` from the compiled catalog and omits the path when no
 * catalog route matched, so concrete request URLs and query parameters never enter error output.
 */
export function formatUpstreamRemediationMessage(
  providerName: string,
  method: string,
  _path: string | undefined,
  c: ClassifiedUpstreamError,
): string {
  const codesSuffix = c.codes.length > 0 ? ` [codes: ${c.codes.join(", ")}]` : "";
  const target = c.routeTemplate ? `${method} ${c.routeTemplate}` : method;
  const parts = [
    `${providerName} API ${target} failed (HTTP ${c.httpStatus}${codesSuffix}, kind=${c.kind}, confidence=${c.confidence}): ${c.summary}`,
  ];
  if (c.dashboardUrl) {
    parts.push(`Dashboard: ${c.dashboardUrl}`);
  }
  if (c.steps.length > 0) {
    parts.push(`How to resolve: ${c.steps.map((step, i) => `(${i + 1}) ${step}`).join(" ")}`);
  }
  if (c.secondaryHint) {
    parts.push(`Note: ${c.secondaryHint}`);
  }
  return parts.join("\n");
}

/** Structured, secret-free telemetry log payload for upstream API failures. */
export interface UpstreamSafeTelemetry {
  readonly httpStatus: number;
  readonly codes: readonly number[];
  readonly kind: UpstreamErrorKind;
  readonly action: RemediationActionKind;
  readonly confidence: RemediationConfidence;
  readonly retryable: boolean;
  readonly sliceId?: string;
}

/** Projects a `ClassifiedUpstreamError` into a secret-free structured telemetry payload. */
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

/**
 * Typed upstream HTTP error base class guaranteeing raw provider `errors[].message`
 * prose is never echoed into error messages or structured telemetry logs.
 */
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

  /** Concise, actionable, secret-free guidance safe to show to agents and approvers. */
  toAgentErrorMessage(): string {
    return formatUpstreamRemediationMessage(
      this.providerName,
      this.method,
      this.classification.routeTemplate,
      this.classification,
    );
  }

  /** Safe structured log payload containing only numeric codes and classification metadata. */
  toSafeTelemetry(): UpstreamSafeTelemetry {
    return formatUpstreamSafeTelemetry(this.classification);
  }
}
