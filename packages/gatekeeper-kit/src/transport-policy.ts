/**
 * Vendor-agnostic multipart/blob transport policy, binary/MIME detection,
 * and 3-outcome pre-dispatch vs post-dispatch mutation classifier and runner
 * driven by declarative policy metadata from `@gadgets/gatekeeper-kit/policy`.
 */

import type { ActionFieldSyntax } from "@gadgets/workshop-shared/gatekeeper";
import { ActionApplyError, ActionOutcomeUnknownError } from "./actions";
import type {
  GatekeeperBlobDownloadSpec,
  GatekeeperExecutionOutcomeSpec,
  GatekeeperMultipartUploadSpec,
} from "./policy";

// ---------------------------------------------------------------------------
// 1. Multipart Upload Validation, Binary/MIME & Preview Helpers
// ---------------------------------------------------------------------------

/**
 * Validates and normalizes an uploaded multipart module/blob part filename
 * against path-traversal segments, leading slashes, and provider-reserved part
 * names.
 */
export function validateUploadBlobPartFilename(
  raw: string,
  spec: GatekeeperMultipartUploadSpec,
): string {
  const filename = raw;
  if (!filename || !filename.trim()) {
    throw new Error("Module filename must be non-empty.");
  }
  if (!filename.isWellFormed()) {
    throw new Error("Module filename must be valid Unicode (no unpaired UTF-16 surrogates).");
  }
  if (filename.startsWith("/") || filename.startsWith("\\")) {
    throw new Error(`Module filename "${filename}" must be a relative path.`);
  }
  // A control character in a multipart `filename` parameter can end the header
  // line early or truncate the name, so the provider would store a different
  // module than the one the approval card showed.
  if ([...filename].some((ch) => ch < " " || ch === "\u007f")) {
    throw new Error("Module filename must not contain control characters.");
  }
  // WHATWG FormData encodes `"` as `%22` in Content-Disposition parameters,
  // which would collide `a"b.js` with `a%22b.js` or break mainModule matching.
  if (filename.includes('"')) {
    throw new Error("Module filename must not contain double quotes.");
  }
  // Workerd FormData escapes `\` as `\\` in Content-Disposition parameters
  // while WHATWG FormData leaves it literal, so backslashes cannot round-trip
  // identically across runtimes or match POSIX Worker module paths.
  if (filename.includes("\\")) {
    throw new Error("Module filename must not contain backslashes.");
  }
  const lower = filename.toLowerCase();
  const reserved = [spec.metadataPartName, ...spec.reservedPartNames];
  if (reserved.some((name) => name.toLowerCase() === lower)) {
    throw new Error(
      `Module filename "${filename}" is reserved for multipart upload metadata (${reserved.join(", ")}).`,
    );
  }
  const segments = filename.split(/[/\\]/);
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Module filename "${filename}" contains an invalid path segment.`);
    }
  }
  return filename;
}

/**
 * Returns true when an uploaded text part fits within both the per-part and
 * cumulative approval-card source preview budgets.
 */
export function computeUploadPreviewAllowance(
  partBytes: number,
  previewedBytesSoFar: number,
  spec: GatekeeperMultipartUploadSpec,
): boolean {
  if (!Number.isFinite(partBytes) || partBytes < 0) return false;
  if (!Number.isFinite(previewedBytesSoFar) || previewedBytesSoFar < 0) return false;
  if (partBytes > spec.maxPartPreviewBytes) return false;
  return previewedBytesSoFar + partBytes <= spec.maxTotalPreviewBytes;
}

/** Strips parameters (`; charset=utf-8`) and lowercases an HTTP media type header. */
export function normalizeMediaType(raw: string | null | undefined): string {
  if (!raw) return "";
  return raw.split(";")[0]!.trim().toLowerCase() ?? "";
}

/**
 * Infers a deterministic MIME type from a filename extension when an upstream
 * multipart response omits `Content-Type` on string parts.
 */
export function inferContentTypeFromFilename(filename: string): string {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".mjs") || lower.endsWith(".js")) return "application/javascript+module";
  if (lower.endsWith(".ts") || lower.endsWith(".tsx")) return "application/typescript";
  // Cloudflare's worker-versions-upload-version multipart contract lists text/plain for text
  // modules and omits application/json from encoding.files.contentType.
  if (lower.endsWith(".json")) return "text/plain";
  if (lower.endsWith(".map")) return "application/source-map";
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".html")) return "text/html";
  if (lower.endsWith(".css")) return "text/css";
  if (lower.endsWith(".xml")) return "application/xml";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain";
  return "application/octet-stream";
}

/** Maps a filename extension to an `ActionFieldSyntax` hint supported by approval cards. */
export function inferPreviewSyntaxFromFilename(filename: string): ActionFieldSyntax | undefined {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".html")) return "html";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".sql")) return "sql";
  return undefined;
}

/**
 * Classifies whether a downloaded or uploaded blob part is binary (Wasm,
 * octet-stream, images, etc.) vs UTF-8 text source code.
 *
 * Explicit provider media types take precedence over filename extensions so
 * Wrangler module rules (e.g., `message.bin` declared as `text/plain`) are
 * honored; `binaryExtensions` is used as a fallback only when `contentType`
 * is omitted/empty.
 */
export function isBinaryBlobPart(
  filename: string,
  contentType: string | undefined,
  spec: GatekeeperBlobDownloadSpec,
): boolean {
  const normalizedType = normalizeMediaType(contentType);
  if (normalizedType) {
    if (spec.binaryMediaTypes.some((mediaType) => mediaType.toLowerCase() === normalizedType)) {
      return true;
    }
    if (normalizedType.startsWith("text/")) return false;
    if (
      normalizedType === "application/javascript" ||
      normalizedType === "application/javascript+module" ||
      normalizedType === "application/ecmascript" ||
      normalizedType === "application/typescript" ||
      normalizedType === "application/json" ||
      normalizedType === "application/source-map" ||
      normalizedType === "application/xml" ||
      normalizedType.endsWith("+json") ||
      normalizedType.endsWith("+xml")
    ) {
      return false;
    }
    return true;
  }
  const lowerFilename = filename.toLowerCase();
  return spec.binaryExtensions.some((ext) => lowerFilename.endsWith(ext.toLowerCase()));
}

const BASE64_CHUNK_BYTES = 0x8000;

/** Encodes raw bytes to standard base64 in both Node and Cloudflare Workers (`workerd`). */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < bytes.byteLength; offset += BASE64_CHUNK_BYTES) {
    const slice = bytes.subarray(offset, Math.min(offset + BASE64_CHUNK_BYTES, bytes.byteLength));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/** Decodes standard base64 to raw bytes in both Node and Cloudflare Workers (`workerd`). */
export function base64ToUint8Array(base64: string): Uint8Array {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Single source of truth for whether an HTTP status on a mutating operation leaves
 * the upstream outcome unknown under `executionOutcome`. Shared by both HTTP
 * remediation (`classifyUpstreamHttpError`) and the 3-outcome mutation runner
 * (`classifyMutationOutcome`) so `202`, `3xx`, `408`, non-retryable `5xx`, and
 * ambiguous `2xx` responses always emit `verify_state` and `ActionOutcomeUnknownError`
 * before envelope-based classification can suggest another write.
 */
export function isOutcomeUnknownStatus(
  status: number,
  executionOutcome: GatekeeperExecutionOutcomeSpec | undefined,
  options?: { readonly explicitEnvelopeFailure?: boolean },
): boolean {
  if (!executionOutcome) return false;
  if (executionOutcome.outcomeUnknownHttpStatuses.includes(status)) return true;
  if (status >= 500 && status <= 599 && !executionOutcome.retry5xx) return true;
  if (
    !executionOutcome.unknownOnPostDispatchTransportError ||
    executionOutcome.retryableHttpStatuses.includes(status)
  ) {
    return false;
  }
  if (status === 408 || status === 202 || (status >= 300 && status < 400)) return true;
  return status >= 200 && status < 300 && !options?.explicitEnvelopeFailure;
}

/**
 * Canonical 3-outcome classification under `@gadgets/gatekeeper-kit/actions`:
 * - `"retryable_pre_dispatch"` -> ordinary `Error` (`restorePending`, safe to retry)
 * - `"failed_pre_dispatch"` -> `ActionApplyError` (terminal failure, never applied)
 * - `"outcome_unknown"` -> `ActionOutcomeUnknownError` (terminal ambiguous state, never re-dispatched)
 */
export type MutationOutcomeKind =
  | "retryable_pre_dispatch"
  | "failed_pre_dispatch"
  | "outcome_unknown";

/** Common provider failure signals shared by pre- and post-dispatch outcome classification. */
export interface CommonOutcomeSignals {
  readonly httpStatus?: number;
  readonly isAuthUnavailable?: boolean;
  /** True when request construction or client-side validation failed before dispatch. */
  readonly isPreDispatchRefusal?: boolean;
  /** Optional provider-classified rate limit (for example, HTTP 200 `{ success: false, code: 971 }`). */
  readonly explicitRateLimit?: boolean;
  /** Optional provider-classified refusal (for example, HTTP 200 `{ success: false }`). */
  readonly explicitRefusal?: boolean;
  /** True when the provider returned an exact-code permission refusal on an HTTP 401/403. */
  readonly confirmedPermissionRefusal?: boolean;
  /** True when an upstream edge/WAF interstitial challenge was returned instead of a provider API response. */
  readonly interstitialChallenge?: boolean;
  /** True when the upstream HTTP response body failed to read before error codes could be inspected. */
  readonly unreadableErrorBody?: boolean;
  /** True when the provider returned a known transient routing failure code (for example, Cloudflare 7000/7003). */
  readonly routingFailure?: boolean;
  /** True when HTTP 404 could not be confirmed as an authoritative missing resource. */
  readonly unconfirmedNotFound?: boolean;
}

/** Post-dispatch failure signals inspected by `classifyMutationOutcome`. */
export interface ClassifyMutationOutcomeInput extends CommonOutcomeSignals {
  /** True when the caller's signal was already aborted before the upstream request was dispatched. */
  readonly isPreDispatchAbort?: boolean;
  readonly isAlreadyTerminalApply?: boolean;
  readonly isAlreadyOutcomeUnknown?: boolean;
}

/** Pre-dispatch failure signals inspected by `classifyPreDispatchOutcome`. */
export interface ClassifyPreDispatchOutcomeInput extends CommonOutcomeSignals {
  readonly isAbortOrTimeout?: boolean;
}

/** Classified 3-outcome mutation decision with human-readable diagnostic reason. */
export interface MutationOutcomeDecision {
  readonly outcome: MutationOutcomeKind;
  readonly retryable: boolean;
  readonly reason: string;
}

function outcomeDecision(outcome: MutationOutcomeKind, reason: string): MutationOutcomeDecision {
  return { outcome, retryable: outcome === "retryable_pre_dispatch", reason };
}

/**
 * Classifies an error caught during or after dispatching an upstream mutation into
 * one of the three `ActionJournal` apply outcomes.
 */
export function classifyMutationOutcome(
  spec: GatekeeperExecutionOutcomeSpec,
  input: ClassifyMutationOutcomeInput,
): MutationOutcomeDecision {
  if (input.isAlreadyTerminalApply) {
    return outcomeDecision("failed_pre_dispatch", "Already classified as terminal ActionApplyError.");
  }
  if (input.isAlreadyOutcomeUnknown) {
    return outcomeDecision("outcome_unknown", "Already classified as ActionOutcomeUnknownError.");
  }
  if (input.isAuthUnavailable) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      "Pre-request auth unavailable; mutation was never sent upstream.",
    );
  }
  if (input.isPreDispatchAbort) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      "Request was aborted before dispatch; mutation was never sent upstream.",
    );
  }
  if (input.isPreDispatchRefusal) {
    return outcomeDecision(
      "failed_pre_dispatch",
      "Request validation failed before dispatch; mutation was never sent upstream.",
    );
  }
  if (input.interstitialChallenge) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      `Upstream edge interstitial challenge${input.httpStatus !== undefined ? ` (HTTP ${input.httpStatus})` : ""}; mutation was blocked before reaching provider API.`,
    );
  }
  const status = input.httpStatus;
  if (status === undefined) {
    return spec.unknownOnPostDispatchTransportError
      ? outcomeDecision(
          "outcome_unknown",
          "Post-dispatch transport timeout or network error; remote state unknown.",
        )
      : outcomeDecision(
          "retryable_pre_dispatch",
          "Transient transport error on retryable operation.",
        );
  }
  // Outcome-unknown statuses (202, 3xx, non-envelope 2xx, 408, non-retryable 5xx)
  // take precedence over provider rate-limit codes so an ambiguous post-dispatch
  // response is never replayed.
  if (
    isOutcomeUnknownStatus(status, spec, {
      explicitEnvelopeFailure: Boolean(input.explicitRefusal || input.explicitRateLimit),
    })
  ) {
    return outcomeDecision(
      "outcome_unknown",
      `HTTP ${status} leaves remote mutation outcome unknown.`,
    );
  }
  if (input.confirmedPermissionRefusal && status < 500) {
    return outcomeDecision(
      "failed_pre_dispatch",
      `Confirmed permission refusal (HTTP ${status}); not retryable.`,
    );
  }
  if (input.routingFailure || input.unconfirmedNotFound) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      `HTTP ${status} (${input.routingFailure ? "routing failure" : "unconfirmed 404"}) is transient; safe to retry.`,
    );
  }
  if (spec.retryableHttpStatuses.includes(status)) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      `HTTP ${status} is retryable per executionOutcome policy.`,
    );
  }
  if (input.explicitRateLimit && status < 500 && spec.retryableHttpStatuses.includes(429)) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      `Provider rate-limit refusal (HTTP ${status}) is retryable per executionOutcome policy.`,
    );
  }
  if (input.unreadableErrorBody && status === 403 && spec.retryableHttpStatuses.includes(429)) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      "HTTP 403 error response body could not be read to rule out a retryable rate limit; safe to retry.",
    );
  }
  if (status >= 500 && status <= 599) {
    const reason = input.explicitRateLimit
      ? `Provider rate-limit refusal (HTTP ${status}) is retryable per executionOutcome policy.`
      : `HTTP ${status} is retryable per executionOutcome policy.`;
    return outcomeDecision("retryable_pre_dispatch", reason);
  }
  if (status >= 400 && status < 500) {
    return outcomeDecision(
      "failed_pre_dispatch",
      `Deterministic client error (HTTP ${status}); mutation rejected by provider.`,
    );
  }
  if (input.explicitRefusal && status < 500) {
    return outcomeDecision(
      "failed_pre_dispatch",
      `Deterministic provider refusal (HTTP ${status}); mutation rejected by provider.`,
    );
  }
  return spec.unknownOnPostDispatchTransportError
    ? outcomeDecision(
        "outcome_unknown",
        `Unexpected HTTP ${status}; remote mutation outcome unknown.`,
      )
    : outcomeDecision(
        "retryable_pre_dispatch",
        `Unexpected HTTP ${status}; retryable per executionOutcome policy.`,
      );
}

/**
 * Classifies an error thrown BEFORE a mutating request is dispatched upstream
 * (for example during a pre-flight drift check or live snapshot fetch). Because
 * no mutation was transmitted, `"outcome_unknown"` is impossible here.
 */
export function classifyPreDispatchOutcome(
  spec: GatekeeperExecutionOutcomeSpec,
  input: ClassifyPreDispatchOutcomeInput,
): MutationOutcomeDecision {
  if (input.isAuthUnavailable) {
    return outcomeDecision("retryable_pre_dispatch", "Upstream auth unavailable prior to dispatch.");
  }
  if (input.isAbortOrTimeout) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      "Pre-dispatch read timed out or aborted; safe to retry.",
    );
  }
  if (input.isPreDispatchRefusal) {
    return outcomeDecision(
      "failed_pre_dispatch",
      "Pre-dispatch request validation failed; not retryable.",
    );
  }
  if (input.interstitialChallenge) {
    const suffix = input.httpStatus !== undefined ? ` (HTTP ${input.httpStatus})` : "";
    return outcomeDecision(
      "retryable_pre_dispatch",
      `Pre-dispatch edge interstitial challenge${suffix} is transient; safe to retry.`,
    );
  }
  const status = input.httpStatus;
  if (status === undefined) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      "Pre-dispatch network or transport failure; safe to retry.",
    );
  }
  if (input.confirmedPermissionRefusal && status < 500) {
    return outcomeDecision(
      "failed_pre_dispatch",
      `Pre-dispatch confirmed permission refusal (HTTP ${status}).`,
    );
  }
  if (input.unreadableErrorBody) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      `Pre-dispatch HTTP ${status} error response body could not be read; safe to retry.`,
    );
  }
  if (input.routingFailure || input.unconfirmedNotFound) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      `Pre-dispatch HTTP ${status} (${input.routingFailure ? "routing failure" : "unconfirmed 404"}) is transient; safe to retry.`,
    );
  }
  if (
    spec.preDispatchRetryableStatuses.includes(status) ||
    input.explicitRateLimit ||
    status >= 500
  ) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      `Pre-dispatch HTTP ${status} is transient; safe to retry.`,
    );
  }
  if ((status >= 400 && status < 500) || (input.explicitRefusal && status < 500)) {
    return outcomeDecision(
      "failed_pre_dispatch",
      `Pre-dispatch HTTP ${status} is deterministic refusal.`,
    );
  }
  return outcomeDecision(
    "retryable_pre_dispatch",
    `Pre-dispatch HTTP ${status} did not mutate remote state.`,
  );
}

/** Provider error adapter callbacks for `classifyPreDispatchToActionError` and `runMutationWithOutcome`. */
export interface MutationErrorAdapter {
  /** Extracts HTTP status and safe agent remediation message from a provider upstream error. */
  extractUpstreamError(err: unknown): {
    readonly httpStatus: number;
    readonly agentMessage?: string;
    readonly explicitRateLimit?: boolean;
    readonly explicitRefusal?: boolean;
    readonly confirmedPermissionRefusal?: boolean;
    readonly interstitialChallenge?: boolean;
    readonly unreadableErrorBody?: boolean;
    readonly routingFailure?: boolean;
    readonly unconfirmedNotFound?: boolean;
  } | null;
  /** Returns true when `err` indicates pre-request OAuth/credential acquisition failed. */
  isAuthUnavailable?(err: unknown): boolean;
  /** Returns true when `err` indicates the caller's signal was already aborted before dispatch. */
  isPreDispatchAbort?(err: unknown): boolean;
  /** Returns true when `err` indicates client-side request validation failed before dispatch. */
  isPreDispatchRefusal?(err: unknown): boolean;
  /** Optional guidance message applied when an HTTP 403 refusal is classified without altering its action outcome. */
  readonly forbiddenMessage?: string;
  /** Safe fallback message when a non-upstream error leaves post-dispatch mutation outcome unknown. */
  readonly unknownOutcomeFallbackMessage?: string;
}

/**
 * Converts a pre-dispatch error (thrown before any mutating HTTP call is sent) into
 * either terminal `ActionApplyError` or a retryable `Error`.
 */
export function classifyPreDispatchToActionError(
  err: unknown,
  spec: GatekeeperExecutionOutcomeSpec,
  adapter: MutationErrorAdapter,
): Error {
  if (err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError) return err;
  const upstream = adapter.extractUpstreamError(err);
  const decision = classifyPreDispatchOutcome(spec, {
    ...upstream,
    ...(upstream ? { httpStatus: upstream.httpStatus } : {}),
    isAuthUnavailable: adapter.isAuthUnavailable?.(err) ?? false,
    isAbortOrTimeout:
      err instanceof DOMException && err.name === "TimeoutError",
    isPreDispatchRefusal: adapter.isPreDispatchRefusal?.(err) ?? false,
  });
  if (decision.outcome === "failed_pre_dispatch") {
    const message =
      upstream?.agentMessage ?? (err instanceof Error ? err.message : String(err));
    return new ActionApplyError(message, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Executes an upstream mutation under `@gadgets/gatekeeper-kit/actions`'s 3-outcome
 * contract (`ActionApplyError` vs retryable `Error` vs `ActionOutcomeUnknownError`).
 */
export async function runMutationWithOutcome<T>(
  op: () => Promise<T>,
  spec: GatekeeperExecutionOutcomeSpec,
  adapter: MutationErrorAdapter,
): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError) throw err;
    if (adapter.isAuthUnavailable?.(err) || adapter.isPreDispatchAbort?.(err)) throw err;
    const upstream = adapter.extractUpstreamError(err);
    const status = upstream?.httpStatus;
    const confirmedForbiddenOverride =
      status === 403 &&
      adapter.forbiddenMessage &&
      upstream?.confirmedPermissionRefusal === true &&
      !upstream.explicitRateLimit &&
      !upstream.interstitialChallenge &&
      !upstream.unreadableErrorBody &&
      !upstream.routingFailure
        ? adapter.forbiddenMessage
        : undefined;
    const decision = classifyMutationOutcome(spec, {
      ...upstream,
      ...(status !== undefined ? { httpStatus: status } : {}),
      isAuthUnavailable: false,
      isPreDispatchAbort: false,
      isPreDispatchRefusal: adapter.isPreDispatchRefusal?.(err) ?? false,
      isAlreadyTerminalApply: false,
      isAlreadyOutcomeUnknown: false,
    });
    if (decision.outcome === "retryable_pre_dispatch") {
      throw err instanceof Error ? err : new Error(String(err), { cause: err });
    }
    if (decision.outcome === "failed_pre_dispatch") {
      const message =
        confirmedForbiddenOverride ??
        upstream?.agentMessage ??
        (err instanceof Error ? err.message : decision.reason);
      throw new ActionApplyError(message, { cause: err });
    }
    const baseUnknownMessage =
      adapter.unknownOutcomeFallbackMessage ??
      "Upstream failure left the mutation outcome unknown; check the live state before submitting again.";
    const message =
      status !== undefined
        ? `${baseUnknownMessage} (HTTP ${status})`
        : baseUnknownMessage;
    throw new ActionOutcomeUnknownError(message, { cause: err });
  }
}
