/**
 * Vendor-agnostic upstream HTTP/envelope error classification and secret-free
 * remediation formatter. Extracts bounded numeric error codes from upstream
 * JSON envelopes without ever echoing raw provider `message` prose.
 */

import type {
  GatekeeperExecutionOutcomeSpec,
  RemediationActionKind,
  SliceMetadataSpec,
  SliceRemediationMetadata,
  UpstreamErrorCodeRule,
  UpstreamErrorKind,
} from "./overlay-policy.js";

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

/** Extracts bounded, deduplicated numeric error codes from `errors[].code` and nested `error_chain[].code`. */
export function extractEnvelopeErrorCodes(body: unknown, options?: ExtractErrorCodesOptions): number[] {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_ERROR_CHAIN_DEPTH;
  const maxCodes = options?.maxCodes ?? DEFAULT_MAX_EXTRACTED_ERROR_CODES;
  const seen = new Set<number>();
  const out: number[] = [];

  const visit = (list: unknown, depth: number): void => {
    if (depth > maxDepth || out.length >= maxCodes || !Array.isArray(list)) return;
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
      if (Array.isArray(rec.error_chain)) visit(rec.error_chain, depth + 1);
    }
  };

  if (body && typeof body === "object") {
    visit((body as { errors?: unknown }).errors, 0);
  }
  return out;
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
    return encodeURIComponent(raw);
  });
  if (!safe || resolved.includes("..") || resolved.includes("//")) return fallback;
  return `${origin}${resolved}`;
}

/**
 * Parses a Unix epoch timestamp header such as Cloudflare's `X-RateLimit-Reset`
 * (seconds since epoch) into bounded positive delay seconds (`1..3600`).
 */
export function parseRateLimitResetSeconds(
  header: string | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const resetEpochSec = Number(trimmed);
  if (!Number.isFinite(resetEpochSec)) return undefined;
  const diff = Math.ceil(resetEpochSec - nowMs / 1000);
  return diff > 0 ? Math.min(diff, 3600) : undefined;
}

/**
 * Parses an HTTP `Retry-After` header (with optional `X-RateLimit-Reset` Unix-timestamp
 * fallback) into bounded positive seconds (`1..3600`).
 */
export function parseRetryAfterSeconds(
  header: string | null | undefined,
  rateLimitResetHeader?: string | null,
): number | undefined {
  if (header) {
    const trimmed = header.trim();
    if (/^\d+$/.test(trimmed)) {
      const secs = Number(trimmed);
      if (Number.isFinite(secs) && secs >= 0) {
        return Math.min(Math.max(secs, 1), 3600);
      }
    }
    const dateMs = Date.parse(trimmed);
    if (!Number.isNaN(dateMs)) {
      const diff = Math.ceil((dateMs - Date.now()) / 1000);
      if (diff > 0) return Math.min(diff, 3600);
    }
  }
  return parseRateLimitResetSeconds(rateLimitResetHeader);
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
  readonly extractErrorCodes?: (body: unknown) => number[];
  readonly classifyPlatformCode?: PlatformErrorCodeClassifier;
}

function isOutcomeUnknownStatus(
  status: number,
  executionOutcome: GatekeeperExecutionOutcomeSpec | undefined,
): boolean {
  if (!executionOutcome) return false;
  if (executionOutcome.outcomeUnknownHttpStatuses.includes(status)) return true;
  if (status === 408 && !executionOutcome.retryableHttpStatuses.includes(408)) {
    return executionOutcome.unknownOnPostDispatchTransportError;
  }
  if (status >= 500 && status <= 599 && !executionOutcome.retry5xx) {
    return true;
  }
  return false;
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
  const result = classifyUpstreamHttpErrorCore(input);
  return input.routeTemplate !== undefined
    ? { ...result, routeTemplate: input.routeTemplate }
    : result;
}

function classifyUpstreamHttpErrorCore(
  input: ClassifyUpstreamHttpErrorInput,
): ClassifiedUpstreamError {
  const { providerName, dashboardOrigin, status, slice, boundValues, validateDashboardParam } = input;
  const codes = (input.extractErrorCodes ?? extractEnvelopeErrorCodes)(input.body);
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
  if (isOutcomeUnknownStatus(status, input.executionOutcome)) {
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

  // 0b. Transient HTTP statuses (408 / 429 / 5xx) always stay retryable and observerIndeterminate.
  if (status === 408) {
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
    (customPlatformVerdict.kind === "authentication_failed" ||
      customPlatformVerdict.kind === "rate_limited" ||
      customPlatformVerdict.kind === "upstream_transient" ||
      customPlatformVerdict.observerIndeterminate)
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
    const indeterminate =
      forceIndeterminate ||
      status >= 500 ||
      status === 429 ||
      (status === 401 && rule.kind !== "missing_permission") ||
      rule.kind === "authentication_failed" ||
      rule.kind === "invalid_request" ||
      rule.kind === "upstream_transient" ||
      rule.kind === "rate_limited";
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
  if (customPlatformVerdict) return customPlatformVerdict;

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
      observerIndeterminate: false,
      summary: `${slice ? slice.title : providerName} requires an active payment method or paid plan (HTTP 402).`,
      steps: remediation?.enablementSteps ?? [
        `Open ${baseDashboardUrl} to add a payment method or enable the required subscription.`,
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
          ? [`Open ${baseDashboardUrl} if the product requires onboarding or plan activation: ${remediation.enablementSummary}`]
          : [`Open ${baseDashboardUrl} to check account permissions and product enablement.`]),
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
