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
  const filename = raw.trim();
  if (!filename) {
    throw new Error("Module filename must be non-empty.");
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
  if (lower.endsWith(".json")) return "application/json";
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

/** Bounded approval-card text preview result with explicit completeness flag. */
export interface TextPreviewSlice {
  readonly preview: string;
  readonly complete: boolean;
}

/** Bounds long text values for approval previews without silently truncating. */
export function previewTextForApproval(text: string, maxChars = 512): TextPreviewSlice {
  if (text.length <= maxChars) return { preview: text, complete: true };
  // Cut on a code point boundary so the preview never ends in half a pair.
  const last = text.charCodeAt(maxChars - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? maxChars - 1 : maxChars;
  return {
    preview: `${text.slice(0, end)}\n... [truncated ${text.length - end} characters]`,
    complete: false,
  };
}

// ============================================================================
// 2. Write-Only Secret Redaction Helpers
// ============================================================================

/** Formats a single write-only secret value for approval cards and state diffs. */
export function formatWriteOnlyRedaction(
  value: string,
  spec: GatekeeperWriteOnlyRedactionSpec,
): string {
  if (spec.redactedFormat === "length-only") {
    return `[redacted, ${value.length} chars]`;
  }
  return "[redacted]";
}

/** Result of redacting write-only secret fields from a payload and checking for leaks. */
export interface RedactedWriteOnlyPayload {
  readonly redactedPayload: Record<string, unknown>;
  readonly leaked: boolean;
  readonly leakedCount: number;
  readonly matchedIndexes: readonly number[];
}

const VALID_JWK_KTY = new Set(["oct", "RSA", "EC", "OKP"]);
const VALID_JWK_USE = new Set(["sig", "enc"]);
const VALID_JWK_KEY_OPS = new Set([
  "sign",
  "verify",
  "encrypt",
  "decrypt",
  "wrapKey",
  "unwrapKey",
  "deriveKey",
  "deriveBits",
]);
const VALID_JWK_CRV = new Set([
  "P-256",
  "P-384",
  "P-521",
  "Ed25519",
  "Ed448",
  "X25519",
  "X448",
  "secp256k1",
]);
const VALID_JWK_ALG = new Set([
  "HS256",
  "HS384",
  "HS512",
  "RS256",
  "RS384",
  "RS512",
  "PS256",
  "PS384",
  "PS512",
  "ES256",
  "ES384",
  "ES512",
  "EdDSA",
  "RSA-OAEP",
  "RSA-OAEP-256",
  "RSA-OAEP-384",
  "RSA-OAEP-512",
  "A128GCM",
  "A192GCM",
  "A256GCM",
  "A128CBC",
  "A192CBC",
  "A256CBC",
  "A128CTR",
  "A192CTR",
  "A256CTR",
  "A128KW",
  "A192KW",
  "A256KW",
  "A128GCMKW",
  "A192GCMKW",
  "A256GCMKW",
]);

function isJwkCandidate(fieldKey: string, value: unknown): value is Record<string, unknown> {
  if (fieldKey !== "key_jwk" || typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return typeof record.kty === "string" && VALID_JWK_KTY.has(record.kty);
}

function isSafePublicJwkMetadataEntry(key: string, val: unknown): boolean {
  switch (key) {
    case "kty":
      return typeof val === "string" && VALID_JWK_KTY.has(val);
    case "use":
      return typeof val === "string" && VALID_JWK_USE.has(val);
    case "ext":
      return typeof val === "boolean";
    case "crv":
      return typeof val === "string" && VALID_JWK_CRV.has(val);
    case "alg":
      return typeof val === "string" && VALID_JWK_ALG.has(val);
    case "key_ops":
      return (
        Array.isArray(val) &&
        val.every((item) => typeof item === "string" && VALID_JWK_KEY_OPS.has(item))
      );
    default:
      return false;
  }
}

function collectStructuredSecretStrings(
  value: unknown,
  out: string[],
  fieldKey: string,
): string {
  const serialized = JSON.stringify(value) ?? String(value);
  const isJwk = isJwkCandidate(fieldKey, value);
  let hasNonPublicEntry = !isJwk;
  const visit = (node: unknown, skipPublicJwkKeys: boolean): void => {
    if (typeof node === "string") {
      if (node.length > 0) out.push(node);
      return;
    }
    if (typeof node === "number" || typeof node === "bigint") {
      out.push(String(node));
      return;
    }
    if (Array.isArray(node)) {
      for (const item of node) visit(item, false);
      return;
    }
    if (typeof node === "object" && node !== null) {
      for (const [k, child] of Object.entries(node)) {
        if (skipPublicJwkKeys && isSafePublicJwkMetadataEntry(k, child)) {
          continue;
        }
        hasNonPublicEntry = true;
        visit(child, false);
      }
    }
  };
  visit(value, isJwk);
  // Only include the full serialized object when it is non-JWK or contains at least one
  // non-public entry so public-only JWK metadata never triggers a false-positive leak report.
  if (serialized.length > 0 && hasNonPublicEntry) {
    out.push(serialized);
  }
  return serialized;
}

/**
 * Redacts every configured write-only field in `payload` with its redacted marker and
 * scans retained payload values (excluding generated markers and validated public JWK
 * metadata) to verify zero raw secret substrings remain.
 */
export function redactWriteOnlyPayload<T extends Record<string, unknown>>(
  payload: T,
  spec: GatekeeperWriteOnlyRedactionSpec,
): RedactedWriteOnlyPayload {
  const fieldSet = new Set(spec.fields);
  const forbiddenValues: string[] = [];
  const retainedStrings: string[] = [];

  const redactNode = (
    value: unknown,
  ): { readonly value: unknown; readonly retained: unknown } => {
    if (Array.isArray(value)) {
      const items = value.map((item) => redactNode(item));
      const outArr = items.map((res) => res.value);
      const retainedArr = items.map((res) => res.retained);
      if (retainedArr.length > 0) {
        const serializedArr = JSON.stringify(retainedArr);
        if (serializedArr) retainedStrings.push(serializedArr);
      }
      return { value: outArr, retained: retainedArr };
    }
    if (typeof value === "object" && value !== null) {
      const out: Record<string, unknown> = {};
      const retainedOut: Record<string, unknown> = {};
      let hasRetainedProp = false;
      for (const [key, val] of Object.entries(value)) {
        if (fieldSet.has(key) && val !== undefined && val !== null) {
          if (typeof val === "string") {
            if (val.length > 0) {
              forbiddenValues.push(val);
            }
            out[key] = formatWriteOnlyRedaction(val, spec);
          } else {
            const serializedVal = collectStructuredSecretStrings(val, forbiddenValues, key);
            out[key] = formatWriteOnlyRedaction(serializedVal, spec);
          }
        } else {
          if (key.length > 0) retainedStrings.push(key);
          const res = redactNode(val);
          out[key] = res.value;
          retainedOut[key] = res.retained;
          hasRetainedProp = true;
        }
      }
      if (hasRetainedProp) {
        const serializedObj = JSON.stringify(retainedOut);
        if (serializedObj) retainedStrings.push(serializedObj);
      }
      return { value: out, retained: retainedOut };
    }
    if (typeof value === "string") {
      if (value.length > 0) retainedStrings.push(value);
    } else if (value !== undefined && value !== null) {
      retainedStrings.push(String(value));
    }
    return { value, retained: value };
  };

  const redactedPayload = redactNode(payload).value as Record<string, unknown>;
  const matchedIndexes: number[] = [];
  for (let i = 0; i < forbiddenValues.length; i++) {
    const secret = forbiddenValues[i]!;
    // A secret holding a quote, backslash or control character may appear JSON-escaped inside a retained string value.
    const escaped = JSON.stringify(secret).slice(1, -1);
    const found = retainedStrings.some(
      (retained) => retained.includes(secret) || retained.includes(escaped),
    );
    if (found) {
      matchedIndexes.push(i);
    }
  }
  return {
    redactedPayload,
    leaked: matchedIndexes.length > 0,
    leakedCount: matchedIndexes.length,
    matchedIndexes,
  };
}

// ============================================================================
// 3. Three-Outcome Execution Classification & Mutation Runner
// ============================================================================

/** Canonical 3-outcome classification under `@gadgets/gatekeeper-kit/actions`. */
export type MutationOutcomeKind =
  | "retryable_pre_dispatch"
  | "failed_pre_dispatch"
  | "outcome_unknown";

/** Post-dispatch failure signals inspected by `classifyMutationOutcome`. */
export interface ClassifyMutationOutcomeInput {
  readonly httpStatus?: number;
  readonly isAuthUnavailable?: boolean;
  /** True when the caller's signal was already aborted before the upstream request was dispatched. */
  readonly isPreDispatchAbort?: boolean;
  readonly isAlreadyTerminalApply?: boolean;
  readonly isAlreadyOutcomeUnknown?: boolean;
  readonly hasForbiddenMessageOverride?: boolean;
  /** Optional provider-classified rate limit (for example, HTTP 200 `{ success: false, code: 971 }`). */
  readonly explicitRateLimit?: boolean;
  /** Optional provider-classified refusal (for example, HTTP 200 `{ success: false }`). */
  readonly explicitRefusal?: boolean;
  /**
   * True when the provider returned an exact-code permission refusal on a status
   * otherwise listed as retryable (for example HTTP 401 with Cloudflare code 10023).
   */
  readonly confirmedPermissionRefusal?: boolean;
}
/** Pre-dispatch failure signals inspected by `classifyPreDispatchOutcome`. */
export interface ClassifyPreDispatchOutcomeInput {
  readonly httpStatus?: number;
  readonly isAuthUnavailable?: boolean;
  readonly isAbortOrTimeout?: boolean;
  readonly explicitRefusal?: boolean;
  readonly explicitRateLimit?: boolean;
  /**
   * True when the provider returned an exact-code permission refusal on a status
   * otherwise listed as retryable (for example HTTP 401 with Cloudflare code 10023).
   */
  readonly confirmedPermissionRefusal?: boolean;
}

/** Classified 3-outcome decision with human-readable diagnostic reason. */
export interface MutationOutcomeDecision {
  readonly outcome: MutationOutcomeKind;
  readonly retryable: boolean;
  readonly reason: string;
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
    return {
      outcome: "failed_pre_dispatch",
      retryable: false,
      reason: "Already classified as terminal ActionApplyError.",
    };
  }
  if (input.isAlreadyOutcomeUnknown) {
    return {
      outcome: "outcome_unknown",
      retryable: false,
      reason: "Already classified as ActionOutcomeUnknownError.",
    };
  }
  if (input.isAuthUnavailable) {
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: "Pre-request auth unavailable; mutation was never sent upstream.",
    };
  }
  if (input.isPreDispatchAbort) {
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: "Request was aborted before dispatch; mutation was never sent upstream.",
    };
  }

  const status = input.httpStatus;
  if (status === undefined) {
    if (spec.unknownOnPostDispatchTransportError) {
      return {
        outcome: "outcome_unknown",
        retryable: false,
        reason: "Post-dispatch transport timeout or network error; remote state unknown.",
      };
    }
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: "Transient transport error on retryable operation.",
    };
  }

  if (status === 403 && input.hasForbiddenMessageOverride) {
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: "HTTP 403 forbidden with explicit policy message override.",
    };
  }

  // Outcome-unknown statuses (for example HTTP 408 or non-retryable 5xx) take
  // precedence over provider rate-limit codes so an ambiguous post-dispatch
  // response is never replayed.
  if (
    spec.outcomeUnknownHttpStatuses.includes(status) ||
    (status === 408 &&
      !spec.retryableHttpStatuses.includes(408) &&
      spec.unknownOnPostDispatchTransportError) ||
    (status >= 500 && !spec.retry5xx && spec.unknownOnPostDispatchTransportError)
  ) {
    return {
      outcome: "outcome_unknown",
      retryable: false,
      reason: `HTTP ${status} leaves remote mutation outcome unknown.`,
    };
  }

  if (input.confirmedPermissionRefusal && status < 500) {
    return {
      outcome: "failed_pre_dispatch",
      retryable: false,
      reason: `Confirmed permission refusal (HTTP ${status}) prior to effect.`,
    };
  }

  if (
    spec.retryableHttpStatuses.includes(status) ||
    (input.explicitRateLimit && status < 500 && spec.retryableHttpStatuses.includes(429)) ||
    (status >= 500 && spec.retry5xx)
  ) {
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: input.explicitRateLimit
        ? `Provider rate-limit refusal (HTTP ${status}) is retryable per executionOutcome policy.`
        : `HTTP ${status} is retryable per executionOutcome policy.`,
    };
  }

  if (
    (status >= 400 && status < 500 && status !== 408) ||
    (input.explicitRefusal && status < 500)
  ) {
    return {
      outcome: "failed_pre_dispatch",
      retryable: false,
      reason: `Deterministic HTTP ${status} refusal prior to effect.`,
    };
  }
  if (spec.unknownOnPostDispatchTransportError) {
    return {
      outcome: "outcome_unknown",
      retryable: false,
      reason: `Unexpected HTTP ${status}; remote mutation outcome unknown.`,
    };
  }

  return {
    outcome: "retryable_pre_dispatch",
    retryable: true,
    reason: `Unexpected HTTP ${status}; retryable per executionOutcome policy.`,
  };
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
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: "Upstream auth unavailable prior to dispatch.",
    };
  }
  if (input.isAbortOrTimeout) {
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: "Pre-dispatch probe or read timed out.",
    };
  }
  const status = input.httpStatus;
  if (status === undefined) {
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: "Pre-dispatch network or transport failure.",
    };
  }
  if (input.confirmedPermissionRefusal && status < 500) {
    return {
      outcome: "failed_pre_dispatch",
      retryable: false,
      reason: `Pre-dispatch confirmed permission refusal (HTTP ${status}).`,
    };
  }
  if (
    spec.preDispatchRetryableStatuses.includes(status) ||
    (input.explicitRateLimit && spec.preDispatchRetryableStatuses.includes(429)) ||
    status >= 500
  ) {
    return {
      outcome: "retryable_pre_dispatch",
      retryable: true,
      reason: `Pre-dispatch HTTP ${status} is transient; safe to retry.`,
    };
  }
  if ((status >= 400 && status < 500) || (input.explicitRefusal && status < 500)) {
    return {
      outcome: "failed_pre_dispatch",
      retryable: false,
      reason: `Pre-dispatch HTTP ${status} is deterministic refusal.`,
    };
  }
  return {
    outcome: "retryable_pre_dispatch",
    retryable: true,
    reason: `Pre-dispatch HTTP ${status} did not mutate remote state.`,
  };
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
  } | null;
  /** Returns true when `err` indicates pre-request OAuth/credential unavailability. */
  isAuthUnavailable?(err: unknown): boolean;
  /** Returns true when `err` indicates the caller's signal was already aborted before dispatch. */
  isPreDispatchAbort?(err: unknown): boolean;
  /** Optional message thrown when a 403 indicates missing incremental scope (kept retryable for reconnect). */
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
    explicitRefusal: upstream?.explicitRefusal,
    explicitRateLimit: upstream?.explicitRateLimit,
    confirmedPermissionRefusal: upstream?.confirmedPermissionRefusal,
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
    const isAlreadyTerminalApply = err instanceof ActionApplyError;
    const isAlreadyOutcomeUnknown = err instanceof ActionOutcomeUnknownError;
    const isAuthUnavailable = adapter.isAuthUnavailable?.(err) ?? false;
    const isPreDispatchAbort = adapter.isPreDispatchAbort?.(err) ?? false;
    if (
      isAlreadyTerminalApply ||
      isAlreadyOutcomeUnknown ||
      isAuthUnavailable ||
      isPreDispatchAbort
    ) {
      throw err;
    }

    const upstream = adapter.extractUpstreamError(err);
    const status = upstream?.httpStatus;
    if (status === 403 && adapter.forbiddenMessage) {
      throw new Error(adapter.forbiddenMessage, { cause: err });
    }
    const decision = classifyMutationOutcome(spec, {
      httpStatus: status,
      isAuthUnavailable,
      isPreDispatchAbort,
      isAlreadyTerminalApply,
      isAlreadyOutcomeUnknown,
      hasForbiddenMessageOverride: Boolean(status === 403 && adapter.forbiddenMessage),
      explicitRefusal: upstream?.explicitRefusal,
      explicitRateLimit: upstream?.explicitRateLimit,
      confirmedPermissionRefusal: upstream?.confirmedPermissionRefusal,
    });

    if (decision.outcome === "retryable_pre_dispatch") {
      throw err instanceof Error ? err : new Error(String(err), { cause: err });
    }

    if (decision.outcome === "failed_pre_dispatch") {
      const message = upstream
        ? upstream.agentMessage
        : err instanceof Error
          ? err.message
          : decision.reason;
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
