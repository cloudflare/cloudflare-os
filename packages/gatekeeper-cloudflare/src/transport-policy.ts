/**
 * Multipart/blob transport policy, binary/MIME detection, write-only secret
 * redaction, and 3-outcome pre-dispatch vs post-dispatch mutation classification
 * and execution helpers.
 */

import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import type { ActionFieldSyntax } from "@gadgets/workshop-shared/gatekeeper";
import type {
  GatekeeperBlobDownloadSpec,
  GatekeeperExecutionOutcomeSpec,
  GatekeeperMultipartUploadSpec,
  GatekeeperWriteOnlyRedactionSpec,
} from "./metadata/overlay-policy.js";
import {
  isSensitivePathCoveredByRedactionPattern,
  parseRedactionPathPattern,
  type RedactionPathSegment,
} from "./metadata/redaction-path.js";

export {
  isSensitivePathCoveredByRedactionPattern,
  parseRedactionPathPattern,
  type RedactionPathSegment,
};

// ============================================================================
// 1. Multipart Upload Validation, Binary/MIME & Preview Helpers
// ============================================================================

/**
 * Validates and normalizes an uploaded multipart module/blob part filename
 * against path-traversal segments, leading slashes, and provider-reserved part names.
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
  const segments = filename.split(/[\\/]/);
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
  return raw.split(";")[0]?.trim().toLowerCase() ?? "";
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
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "text/html";
  if (lower.endsWith(".css")) return "text/css";
  if (lower.endsWith(".xml")) return "application/xml";
  if (lower.endsWith(".txt") || lower.endsWith(".md")) return "text/plain";
  return "application/octet-stream";
}

/** Maps a filename extension to an `ActionFieldSyntax` hint supported by approval cards. */
export function inferPreviewSyntaxFromFilename(filename: string): ActionFieldSyntax | undefined {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".html") || lower.endsWith(".htm")) return "html";
  if (lower.endsWith(".md")) return "markdown";
  if (lower.endsWith(".sql")) return "sql";
  return undefined;
}

/**
 * Classifies whether a downloaded or uploaded blob part is binary (Wasm,
 * octet-stream, images, etc.) vs UTF-8 text source code.
 */
export function isBinaryBlobPart(
  filename: string,
  contentType: string | undefined,
  spec: GatekeeperBlobDownloadSpec,
): boolean {
  const lowerFilename = filename.toLowerCase();
  if (spec.binaryExtensions.some((ext) => lowerFilename.endsWith(ext.toLowerCase()))) {
    return true;
  }

  const normalizedType = normalizeMediaType(contentType);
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
    normalizedType === "application/xhtml+xml" ||
    normalizedType.endsWith("+json") ||
    normalizedType.endsWith("+xml")
  ) {
    return false;
  }

  return Boolean(normalizedType);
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

// ============================================================================
// 2. Write-Only Secret Redaction Helpers
// ============================================================================

/** Formats a known write-only secret byte length for approval cards and state diffs. */
export function formatWriteOnlyRedactionLength(
  byteLength: number,
  spec: GatekeeperWriteOnlyRedactionSpec,
): string {
  return spec.redactedFormat === "length-only"
    ? `[redacted, ${byteLength} bytes]`
    : "[redacted]";
}

/** Formats a single write-only secret value for approval cards and state diffs. */
export function formatWriteOnlyRedaction(
  value: string,
  spec: GatekeeperWriteOnlyRedactionSpec,
): string {
  return formatWriteOnlyRedactionLength(new TextEncoder().encode(value).byteLength, spec);
}

/** Result of redacting write-only secret fields from a payload and checking for leaks. */
export interface RedactedWriteOnlyPayload {
  readonly redactedPayload: Record<string, unknown>;
  readonly leaked: boolean;
  readonly leakedCount: number;
  readonly matchedIndexes: readonly number[];
}

const ARRAY_SEG = Symbol("redaction.array");
type PathSeg = string | typeof ARRAY_SEG;

function matchesPath(path: readonly PathSeg[], pattern: readonly RedactionPathSegment[]): boolean {
  if (pattern.length === 0 || pattern.length > path.length) return false;
  return pattern.every((seg, i) =>
    seg.kind === "array" ? path[i] === ARRAY_SEG
    : seg.kind === "wildcard" ? path[i] !== ARRAY_SEG
    : path[i] === seg.key,
  );
}

function collectSecretLeafStrings(value: unknown, out: string[]): string {
  const serialized = JSON.stringify(value) ?? String(value);
  const visit = (node: unknown): void => {
    if (typeof node === "string") { if (node.length > 0) out.push(node); }
    else if (typeof node === "number" || typeof node === "bigint") out.push(String(node));
    else if (Array.isArray(node)) { for (const item of node) visit(item); }
    else if (typeof node === "object" && node !== null) {
      for (const child of Object.values(node)) visit(child);
    }
  };
  visit(value);
  if (serialized.length > 0) out.push(serialized);
  return serialized;
}

/**
 * Redacts every configured write-only field in `payload` with its redacted marker and
 * scans retained payload values to verify zero raw secret substrings remain.
 */
export function redactWriteOnlyPayload<T extends Record<string, unknown>>(
  payload: T,
  spec: GatekeeperWriteOnlyRedactionSpec,
): RedactedWriteOnlyPayload {
  const bareFields = new Set(
    spec.fields.filter((f) => !f.includes(".") && !f.includes("[") && f !== "*" && f === f.trim()),
  );
  const patterns: (readonly RedactionPathSegment[])[] = [];
  for (const field of spec.fields) {
    const parsed = parseRedactionPathPattern(field);
    if (parsed) patterns.push(parsed);
  }
  const matchesRedactedField = (path: readonly PathSeg[], key: string): boolean =>
    bareFields.has(key) || patterns.some((pat) => matchesPath(path, pat));
  const matchesRedactedArrayElement = (path: readonly PathSeg[]): boolean =>
    patterns.some((pat) => matchesPath(path, pat));

  const secrets: string[] = [];
  const redactValue = (val: unknown): string => {
    if (typeof val === "string") {
      if (val.length > 0) secrets.push(val);
      return formatWriteOnlyRedaction(val, spec);
    }
    const serialized = collectSecretLeafStrings(val, secrets);
    return formatWriteOnlyRedaction(serialized, spec);
  };
  const redactNode = (value: unknown, path: readonly PathSeg[]): { value: unknown; retained: unknown } => {
    if (Array.isArray(value)) {
      const nextPath: PathSeg[] = [...path, ARRAY_SEG];
      if (matchesRedactedArrayElement(nextPath)) {
        const redactedItems = value.map((item) =>
          item !== undefined && item !== null ? redactValue(item) : item,
        );
        return { value: redactedItems, retained: [] };
      }
      const items = value.map((item) => redactNode(item, nextPath));
      return { value: items.map((i) => i.value), retained: items.map((i) => i.retained) };
    }
    if (typeof value === "object" && value !== null) {
      const record = value as Record<string, unknown>;
      const out: [string, unknown][] = [];
      const retained: [string, unknown][] = [];
      for (const [key, val] of Object.entries(record)) {
        const fieldPath = [...path, key];
      if (matchesRedactedField(fieldPath, key) && val !== undefined && val !== null) {
        out.push([key, redactValue(val)]);
        // Retain the key itself (with undefined value) so dynamic map keys kept in
        // the redacted preview are still checked for leaked secret material.
        retained.push([key, undefined]);
      } else {
        const res = redactNode(val, fieldPath);
        out.push([key, res.value]);
        retained.push([key, res.retained]);
      }
      }
      return { value: Object.fromEntries(out), retained: Object.fromEntries(retained) };
    }
    return { value, retained: value };
  };

  const { value: redactedValue, retained } = redactNode(payload, []);
  const redactedPayload = redactedValue as Record<string, unknown>;
  if (secrets.length === 0) {
    return { redactedPayload, leaked: false, leakedCount: 0, matchedIndexes: [] };
  }

  const targets = secrets.map((secret) => ({ secret, escaped: JSON.stringify(secret).slice(1, -1) }));
  const matched = new Set<number>();
  const scanStr = (s: string): void => {
    if (s.length === 0 || matched.size === targets.length) return;
    for (let i = 0; i < targets.length; i++) {
      if (matched.has(i)) continue;
      const t = targets[i]!;
      if (s.includes(t.secret) || (t.escaped !== t.secret && s.includes(t.escaped))) matched.add(i);
    }
  };
  const scan = (node: unknown): void => {
    if (matched.size === targets.length) return;
    if (typeof node === "string") scanStr(node);
    else if (Array.isArray(node)) { for (const item of node) scan(item); }
    else if (typeof node === "object" && node !== null) {
      for (const [k, v] of Object.entries(node)) { scanStr(k); scan(v); }
    } else if (node !== undefined && node !== null) scanStr(String(node));
  };
  scan(retained);
  const matchedIndexes = [...matched].toSorted((a, b) => a - b);
  return { redactedPayload, leaked: matchedIndexes.length > 0, leakedCount: matchedIndexes.length, matchedIndexes };
}

// ============================================================================
// 3. Three-Outcome Execution Classification & Mutation Runner
// ============================================================================

/** Canonical 3-outcome classification under `@gadgets/gatekeeper-kit/actions`. */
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
  /** True when the provider returned an exact-code permission refusal on an otherwise retryable status. */
  readonly confirmedPermissionRefusal?: boolean;
  /** True when an edge WAF returned an interstitial challenge (`cf-mitigated: challenge`) before the API ran. */
  readonly interstitialChallenge?: boolean;
  /** True when reading the HTTP error response body failed before error codes could be inspected. */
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

/** Classified 3-outcome decision with human-readable diagnostic reason. */
export interface MutationOutcomeDecision {
  readonly outcome: MutationOutcomeKind;
  readonly retryable: boolean;
  readonly reason: string;
}

function outcomeDecision(outcome: MutationOutcomeKind, reason: string): MutationOutcomeDecision {
  return { outcome, retryable: outcome === "retryable_pre_dispatch", reason };
}

/**
 * Classifies an error caught during or after dispatching an upstream mutation
 * into one of the three `ActionJournal` apply outcomes:
 * - `"retryable_pre_dispatch"` -> ordinary `Error` (`restorePending`, safe to retry)
 * - `"failed_pre_dispatch"` -> `ActionApplyError` (terminal failure, never applied)
 * - `"outcome_unknown"` -> `ActionOutcomeUnknownError` (terminal ambiguous state, never re-dispatched)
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
    return outcomeDecision("retryable_pre_dispatch", "Pre-request auth unavailable; mutation was never sent upstream.");
  }
  if (input.isPreDispatchAbort) {
    return outcomeDecision("retryable_pre_dispatch", "Request was aborted before dispatch; mutation was never sent upstream.");
  }
  if (input.isPreDispatchRefusal) {
    return outcomeDecision("failed_pre_dispatch", "Request validation failed before dispatch; mutation was never sent upstream.");
  }
  if (input.interstitialChallenge) {
    const suffix = input.httpStatus !== undefined ? ` (HTTP ${input.httpStatus})` : "";
    return outcomeDecision("retryable_pre_dispatch", `Edge interstitial challenge${suffix} intercepted request before API execution; safe to retry.`);
  }

  const status = input.httpStatus;
  if (status === undefined) {
    return spec.unknownOnPostDispatchTransportError
      ? outcomeDecision("outcome_unknown", "Post-dispatch transport timeout or network error; remote state unknown.")
      : outcomeDecision("retryable_pre_dispatch", "Transient transport error on retryable operation.");
  }

  // Outcome-unknown statuses (for example HTTP 408 or non-retryable 5xx) take precedence over
  // provider rate-limit codes so an ambiguous post-dispatch response is never replayed.
  if (
    spec.outcomeUnknownHttpStatuses.includes(status) ||
    (status === 408 && !spec.retryableHttpStatuses.includes(408) && spec.unknownOnPostDispatchTransportError) ||
    (status >= 300 &&
      status < 400 &&
      spec.unknownOnPostDispatchTransportError &&
      !spec.retryableHttpStatuses.includes(status)) ||
    (status >= 500 && !spec.retry5xx)
  ) {
    return outcomeDecision("outcome_unknown", `HTTP ${status} leaves remote mutation outcome unknown.`);
  }
  if (input.confirmedPermissionRefusal && status < 500) {
    return outcomeDecision("failed_pre_dispatch", `Confirmed permission refusal (HTTP ${status}) prior to effect.`);
  }
  if (input.routingFailure && status >= 400 && status < 500) {
    return outcomeDecision("retryable_pre_dispatch", `HTTP ${status} routing failure is transient; safe to retry.`);
  }
  if (
    spec.retryableHttpStatuses.includes(status) ||
    (input.explicitRateLimit && status < 500 && spec.retryableHttpStatuses.includes(429)) ||
    (input.unreadableErrorBody && status === 403 && spec.retryableHttpStatuses.includes(429)) ||
    (status >= 500 && spec.retry5xx)
  ) {
    const reason = input.explicitRateLimit
      ? `Provider rate-limit refusal (HTTP ${status}) is retryable per executionOutcome policy.`
      : input.unreadableErrorBody && status === 403
        ? "HTTP 403 error response body could not be read to rule out a retryable rate limit; safe to retry."
        : `HTTP ${status} is retryable per executionOutcome policy.`;
    return outcomeDecision("retryable_pre_dispatch", reason);
  }
  if ((status >= 400 && status < 500 && status !== 408) || (input.explicitRefusal && status < 300)) {
    return outcomeDecision("failed_pre_dispatch", `Deterministic HTTP ${status} refusal prior to effect.`);
  }
  return spec.unknownOnPostDispatchTransportError
    ? outcomeDecision("outcome_unknown", `Unexpected HTTP ${status}; remote mutation outcome unknown.`)
    : outcomeDecision("retryable_pre_dispatch", `Unexpected HTTP ${status}; retryable per executionOutcome policy.`);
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
    return outcomeDecision("retryable_pre_dispatch", "Pre-dispatch probe or read timed out.");
  }
  if (input.isPreDispatchRefusal) {
    return outcomeDecision("failed_pre_dispatch", "Request validation failed before dispatch.");
  }
  if (input.interstitialChallenge) {
    const suffix = input.httpStatus !== undefined ? ` (HTTP ${input.httpStatus})` : "";
    return outcomeDecision("retryable_pre_dispatch", `Pre-dispatch edge interstitial challenge${suffix} is transient; safe to retry.`);
  }
  const status = input.httpStatus;
  if (status === undefined) {
    return outcomeDecision("retryable_pre_dispatch", "Pre-dispatch network or transport failure.");
  }
  if (input.confirmedPermissionRefusal && status < 500) {
    return outcomeDecision("failed_pre_dispatch", `Pre-dispatch confirmed permission refusal (HTTP ${status}).`);
  }
  if (input.unreadableErrorBody) {
    return outcomeDecision("retryable_pre_dispatch", `Pre-dispatch HTTP ${status} error response body could not be read; safe to retry.`);
  }
  if (input.routingFailure || input.unconfirmedNotFound) {
    return outcomeDecision(
      "retryable_pre_dispatch",
      `Pre-dispatch HTTP ${status} ${input.routingFailure ? "routing failure" : "unconfirmed 404"} is transient; safe to retry.`,
    );
  }
  if (
    spec.preDispatchRetryableStatuses.includes(status) ||
    (input.explicitRateLimit && spec.preDispatchRetryableStatuses.includes(429)) ||
    status >= 500
  ) {
    return outcomeDecision("retryable_pre_dispatch", `Pre-dispatch HTTP ${status} is transient; safe to retry.`);
  }
  if ((status >= 400 && status < 500) || (input.explicitRefusal && status < 500)) {
    return outcomeDecision("failed_pre_dispatch", `Pre-dispatch HTTP ${status} is deterministic refusal.`);
  }
  return outcomeDecision("retryable_pre_dispatch", `Pre-dispatch HTTP ${status} did not mutate remote state.`);
}

/** Provider error adapter callbacks for `classifyPreDispatchToActionError` and `runMutationWithOutcome`. */
export interface MutationErrorAdapter {
  /** Extracts HTTP status and safe agent remediation message from a provider upstream error. */
  extractUpstreamError(err: unknown): {
    readonly httpStatus: number;
    readonly agentMessage: string;
    readonly explicitRefusal?: boolean;
    readonly explicitRateLimit?: boolean;
    readonly confirmedPermissionRefusal?: boolean;
    readonly interstitialChallenge?: boolean;
    readonly unreadableErrorBody?: boolean;
    readonly routingFailure?: boolean;
    readonly unconfirmedNotFound?: boolean;
    readonly permissionFailure?: boolean;
  } | null;
  /** Returns true when `err` indicates pre-request OAuth/credential unavailability. */
  isAuthUnavailable?(err: unknown): boolean;
  /** Returns true when `err` indicates the caller's signal was already aborted before dispatch. */
  isPreDispatchAbort?(err: unknown): boolean;
  /** Returns true when `err` indicates client-side request validation failed before dispatch. */
  isPreDispatchRefusal?(err: unknown): boolean;
  /** Optional guidance message applied when an HTTP 403 refusal is classified without altering its action outcome. */
  forbiddenMessage?: string;
  /** Safe fallback message when a non-upstream error leaves post-dispatch mutation outcome unknown. */
  unknownOutcomeFallbackMessage?: string;
}

/**
 * Converts a pre-dispatch error (thrown before any mutating HTTP call is sent)
 * into either a terminal `ActionApplyError` (4xx deterministic refusal) or a
 * retryable `Error` (auth outage, 429, 5xx, timeout).
 */
export function classifyPreDispatchToActionError(
  err: unknown,
  spec: GatekeeperExecutionOutcomeSpec,
  adapter: MutationErrorAdapter,
): Error {
  if (err instanceof ActionApplyError || err instanceof ActionOutcomeUnknownError) {
    return err;
  }
  const upstream = adapter.extractUpstreamError(err);
  const decision = classifyPreDispatchOutcome(spec, {
    httpStatus: upstream?.httpStatus,
    isAuthUnavailable: adapter.isAuthUnavailable?.(err) ?? false,
    isAbortOrTimeout: err instanceof DOMException && err.name === "TimeoutError",
    isPreDispatchRefusal: adapter.isPreDispatchRefusal?.(err) ?? false,
    ...upstream,
  });
  if (decision.outcome === "failed_pre_dispatch") {
    const message = upstream?.agentMessage ?? (err instanceof Error ? err.message : String(err));
    return new ActionApplyError(message, { cause: err });
  }
  return err instanceof Error ? err : new Error(String(err));
}

/**
 * Executes an upstream mutation under `@gadgets/gatekeeper-kit/actions`'s
 * 3-outcome contract (`ActionApplyError` vs retryable `Error` vs `ActionOutcomeUnknownError`),
 * driven declaratively by `GatekeeperExecutionOutcomeSpec`.
 */
export async function runMutationWithOutcome<T>(
  op: () => Promise<T>,
  spec: GatekeeperExecutionOutcomeSpec,
  adapter: MutationErrorAdapter,
): Promise<T> {
  try {
    return await op();
  } catch (err) {
    if (
      err instanceof ActionApplyError ||
      err instanceof ActionOutcomeUnknownError ||
      adapter.isAuthUnavailable?.(err) ||
      adapter.isPreDispatchAbort?.(err)
    ) {
      throw err;
    }

    const upstream = adapter.extractUpstreamError(err);
    const status = upstream?.httpStatus;
    const forbiddenMessageOverride =
      status === 403 &&
      adapter.forbiddenMessage &&
      (upstream?.permissionFailure ?? true) &&
      !upstream?.explicitRateLimit &&
      !upstream?.interstitialChallenge &&
      !upstream?.unreadableErrorBody &&
      !upstream?.routingFailure
        ? adapter.forbiddenMessage
        : undefined;
    const decision = classifyMutationOutcome(spec, {
      httpStatus: status,
      isAuthUnavailable: false,
      isPreDispatchAbort: false,
      isPreDispatchRefusal: adapter.isPreDispatchRefusal?.(err) ?? false,
      isAlreadyTerminalApply: false,
      isAlreadyOutcomeUnknown: false,
      ...upstream,
    });

    if (decision.outcome === "retryable_pre_dispatch") {
      if (forbiddenMessageOverride) {
        throw new Error(forbiddenMessageOverride, { cause: err });
      }
      throw err instanceof Error ? err : new Error(String(err), { cause: err });
    }

    if (decision.outcome === "failed_pre_dispatch") {
      const message =
        forbiddenMessageOverride ??
        (upstream
          ? upstream.agentMessage
          : err instanceof Error
            ? err.message
            : decision.reason);
      throw new ActionApplyError(message, { cause: err });
    }
    const baseUnknownMessage =
      adapter.unknownOutcomeFallbackMessage ??
      "Upstream failure left the mutation outcome unknown; check the live state before submitting again.";
    const message =
      status !== undefined ? `${baseUnknownMessage} (HTTP ${status})` : baseUnknownMessage;
    throw new ActionOutcomeUnknownError(message, { cause: err });
  }
}
