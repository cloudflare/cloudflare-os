/**
 * Pure, Worker-safe L1 runtime helpers built over compiled `@gadgets/gatekeeper-kit/policy`
 * operation catalogs.
 *
 * Provides deterministic OpenAPI route matching, static-template path sanitization
 * (so caller-supplied path segments never leak into error messages or logs), and
 * declarative `GatekeeperResponseShapeSpec` 2xx result validation without per-route
 * regex tables in provider HTTP clients.
 */

import type {
  CompiledOperationMetadata,
  CompiledPlatformClientOperation,
  GatekeeperConfinementSpec,
  GatekeeperExecutionOutcomeSpec,
  GatekeeperResponseFieldType,
  GatekeeperResponseProjectionSpec,
  GatekeeperResponseResultShape,
  GatekeeperResponseShapeSpec,
} from "./policy";

/** Specificity-ordered OpenAPI path template matcher. */
export interface RoutePathMatcher {
  readonly path: string;
  readonly segments: readonly string[];
  readonly literalCount: number;
}

/** Specificity-ordered compiled OpenAPI operation matcher (method + path). */
export interface CompiledOperationRouteMatcher extends RoutePathMatcher {
  readonly key: string;
  readonly httpMethod: string;
  readonly slice?: string;
  readonly access: "read" | "write" | "dynamic";
  readonly confinement?: GatekeeperConfinementSpec;
  readonly executionOutcome?: GatekeeperExecutionOutcomeSpec;
  readonly responseShape?: GatekeeperResponseShapeSpec;
  readonly responseProjection?: GatekeeperResponseProjectionSpec;
  readonly requiredOAuthScopes?: readonly string[];
  readonly isPlatform?: true;
}

/** Input catalog tables accepted by `buildOperationRouteMatchers`. */
export interface OperationRouteCatalogInput {
  readonly operations: Readonly<Record<string, CompiledOperationMetadata>>;
  readonly platformOperations?: Readonly<Record<string, CompiledPlatformClientOperation>>;
}

/** Result of validating an envelope `result` against a `GatekeeperResponseShapeSpec`. */
export type CompiledResponseResultValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "missing_result" | "unexpected_result" | "invalid_result_shape";
      readonly event?: string;
      readonly message?: string;
    };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_UNRECOGNIZED_PATH = "/unrecognized-api-path";
const compiledPatternCache = new Map<string, RegExp>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function getCompiledPattern(pattern: string): RegExp {
  let re = compiledPatternCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern);
    compiledPatternCache.set(pattern, re);
  }
  return re;
}

function splitTemplateSegments(template: string): {
  readonly segments: readonly string[];
  readonly literalCount: number;
} {
  const segments = template.split("/").filter((s) => s.length > 0);
  const literalCount = segments.filter((s) => !(s.startsWith("{") && s.endsWith("}"))).length;
  return { segments, literalCount };
}

function normalizePathname(rawPath: string, stripBasePathPrefix?: RegExp): string | null {
  let normalized = rawPath.trim();
  if (/^https?:\/\//i.test(normalized)) {
    try {
      normalized = new URL(normalized).pathname;
    } catch {
      return null;
    }
  }
  const withoutQuery = normalized.split(/[?#]/, 1)[0] ?? "";
  const stripped = stripBasePathPrefix
    ? withoutQuery.replace(stripBasePathPrefix, "")
    : withoutQuery;
  return stripped.replace(/\/+$/, "");
}

function segmentsMatch(templateSegments: readonly string[], actualSegments: readonly string[]): boolean {
  if (templateSegments.length !== actualSegments.length) return false;
  for (let i = 0; i < templateSegments.length; i++) {
    const expected = templateSegments[i]!;
    if (expected.startsWith("{") && expected.endsWith("}")) continue;
    if (expected !== actualSegments[i]) return false;
  }
  return true;
}

/**
 * Builds specificity-ordered path matchers from an iterable of static OpenAPI
 * path templates (most literal segments first, then longest path, then lexical).
 */
export function buildRoutePathMatchers(templates: Iterable<string>): readonly RoutePathMatcher[] {
  const unique = new Set<string>();
  for (const template of templates) {
    if (template.trim().length > 0) unique.add(template);
  }
  return [...unique]
    .map((path): RoutePathMatcher => {
      const { segments, literalCount } = splitTemplateSegments(path);
      return { path, segments, literalCount };
    })
    .toSorted(
      (a, b) =>
        b.literalCount - a.literalCount ||
        b.segments.length - a.segments.length ||
        a.path.localeCompare(b.path),
    );
}

/**
 * Builds specificity-ordered operation matchers from compiled policy operations
 * and optional read-only platform operations.
 */
export function buildOperationRouteMatchers(
  catalog: OperationRouteCatalogInput,
): readonly CompiledOperationRouteMatcher[] {
  const matchers: CompiledOperationRouteMatcher[] = [];

  for (const op of Object.values(catalog.operations)) {
    const { segments, literalCount } = splitTemplateSegments(op.path);
    matchers.push({
      key: op.key,
      httpMethod: op.httpMethod.toUpperCase(),
      path: op.path,
      segments,
      literalCount,
      slice: op.slice,
      access: op.access,
      ...(op.confinement ? { confinement: op.confinement } : {}),
      ...(op.executionOutcome ? { executionOutcome: op.executionOutcome } : {}),
      ...(op.responseShape ? { responseShape: op.responseShape } : {}),
      ...(op.responseProjection ? { responseProjection: op.responseProjection } : {}),
      ...(op.requiredOAuthScopes ? { requiredOAuthScopes: op.requiredOAuthScopes } : {}),
    });
  }

  for (const op of Object.values(catalog.platformOperations ?? {})) {
    const { segments, literalCount } = splitTemplateSegments(op.path);
      matchers.push({
        key: op.key,
        httpMethod: op.httpMethod.toUpperCase(),
        path: op.path,
        segments,
        literalCount,
        access: "read",
        ...(op.responseShape ? { responseShape: op.responseShape } : {}),
        ...(op.responseProjection ? { responseProjection: op.responseProjection } : {}),
        isPlatform: true,
      });
  }

  return matchers.toSorted(
    (a, b) =>
      b.literalCount - a.literalCount ||
      b.segments.length - a.segments.length ||
      a.path.localeCompare(b.path) ||
      a.httpMethod.localeCompare(b.httpMethod),
  );
}

/**
 * Matches a concrete HTTP method + path against specificity-ordered compiled
 * operation route matchers.
 */
export function matchOperationRoute(
  matchers: readonly CompiledOperationRouteMatcher[],
  method: string,
  rawPath: string,
  options?: { readonly stripBasePathPrefix?: RegExp },
): CompiledOperationRouteMatcher | undefined {
  const upperMethod = method.toUpperCase();
  const normalized = normalizePathname(rawPath, options?.stripBasePathPrefix);
  if (normalized === null) return undefined;
  const actualSegments = normalized.split("/").filter((s) => s.length > 0);
  for (const matcher of matchers) {
    if (matcher.httpMethod !== upperMethod) continue;
    if (segmentsMatch(matcher.segments, actualSegments)) return matcher;
  }
  return undefined;
}

/**
 * Maps a raw API URL or pathname to its static OpenAPI route template so
 * caller-supplied path segments (such as secret names or resource IDs) are
 * never echoed in error messages or telemetry.
 */
export function sanitizeOperationPath(
  matchers: readonly RoutePathMatcher[],
  rawPath: string,
  options?: {
    readonly stripBasePathPrefix?: RegExp;
    readonly fallbackPath?: string;
  },
): string {
  const fallback = options?.fallbackPath ?? DEFAULT_UNRECOGNIZED_PATH;
  const normalized = normalizePathname(rawPath, options?.stripBasePathPrefix);
  if (normalized === null) return fallback;
  const actualSegments = normalized.split("/").filter((s) => s.length > 0);
  for (const matcher of matchers) {
    if (segmentsMatch(matcher.segments, actualSegments)) return matcher.path;
  }
  return fallback;
}

/**
 * Resolves the request timeout for a concrete HTTP method + path: explicit caller
 * override takes precedence, then the matched compiled operation's
 * `executionOutcome.timeoutMs`, falling back to `defaultTimeoutMs`.
 */
export function resolveOperationTimeoutMs(
  matchers: readonly CompiledOperationRouteMatcher[],
  method: string,
  rawPath: string,
  options: {
    readonly explicitTimeoutMs?: number;
    readonly defaultTimeoutMs: number;
    readonly stripBasePathPrefix?: RegExp;
  },
): number {
  if (options.explicitTimeoutMs !== undefined) return options.explicitTimeoutMs;
  const matched = matchOperationRoute(
    matchers,
    method,
    rawPath,
    options.stripBasePathPrefix
      ? { stripBasePathPrefix: options.stripBasePathPrefix }
      : undefined,
  );
  return matched?.executionOutcome?.timeoutMs ?? options.defaultTimeoutMs;
}

/**
 * Returns true when an empty 2xx / HTTP 204 body is permitted for `shape`.
 */
export function allowsEmptyResponseBody(shape?: GatekeeperResponseShapeSpec): boolean {

  return shape?.bodyKind === "no-body" || shape?.allowEmptyBody === true;
}

function matchesResponseFieldType(value: unknown, expected: GatekeeperResponseFieldType): boolean {
  switch (expected) {
    case "string":
      return typeof value === "string";
    case "non-empty-string":
      return typeof value === "string" && value.length > 0;
    case "uuid":
      return typeof value === "string" && UUID_RE.test(value);
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object":
      return isPlainRecord(value);
    case "array":
      return Array.isArray(value);
  }
}

/**
 * Validates a decoded non-null `result` payload against a declarative
 * `GatekeeperResponseResultShape`.
 */
export function validateResponseResultShape(
  shape: GatekeeperResponseResultShape,
  value: unknown,
): boolean {
  switch (shape.kind) {
    case "any":
      return true;
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "object": {
      if (!isPlainRecord(value)) return false;
      for (const field of shape.requiredFields ?? []) {
        if (!Object.hasOwn(value, field) || value[field] === undefined) return false;
      }
      for (const [field, expectedType] of Object.entries(shape.fieldTypes ?? {})) {
        if (!Object.hasOwn(value, field) || value[field] === undefined) continue;
        if (!matchesResponseFieldType(value[field], expectedType)) return false;
      }
      for (const [field, pattern] of Object.entries(shape.fieldPatterns ?? {})) {
        if (!Object.hasOwn(value, field) || value[field] === undefined) continue;
        const fieldValue = value[field];
        if (typeof fieldValue !== "string" || !getCompiledPattern(pattern).test(fieldValue)) {
          return false;
        }
      }
      return true;
    }
  }
}

/**
 * Validates a parsed envelope's `result` field presence and shape against a
 * compiled `GatekeeperResponseShapeSpec`.
 */
export function validateCompiledResponseResult(
  shape: GatekeeperResponseShapeSpec | undefined,
  hasResult: boolean,
  result: unknown,
): CompiledResponseResultValidation {
  const presence = shape?.resultPresence ?? "required";
  const isAbsent = !hasResult || result === undefined;
  const isNull = result === null;

  if (presence === "null-or-absent") {
    if (!isAbsent && !isNull) {
      return { ok: false, reason: "unexpected_result" };
    }
    return { ok: true };
  }

  if (presence === "required") {
    if (isAbsent || isNull) {
      return { ok: false, reason: "missing_result" };
    }
  } else if (presence === "optional") {
    if (isAbsent) return { ok: true };
    if (isNull) {
      return { ok: false, reason: "missing_result" };
    }
  } else if (presence === "nullable") {
    if (isAbsent || isNull) return { ok: true };
  }

  if (shape?.resultShape !== undefined && !validateResponseResultShape(shape.resultShape, result)) {
    return {
      ok: false,
      reason: "invalid_result_shape",
      ...(shape.invalidEvent ? { event: shape.invalidEvent } : {}),
      ...(shape.invalidLogMessage ? { message: shape.invalidLogMessage } : {}),
    };
  }

  return { ok: true };
}

/** Parsed segment of a `GatekeeperResponseProjectionSpec.omitFields` path. */
export type ResponseProjectionSegment =
  | { readonly kind: "prop"; readonly name: string }
  | { readonly kind: "array" }
  | { readonly kind: "wildcard" };

const PROTOTYPE_SEGMENT_NAMES = new Set(["__proto__", "constructor", "prototype"]);

/** Parses a dot-separated response projection path (`[]`, `*`, and backslash escapes), failing closed on malformed or prototype keys. */
export function parseResponseProjectionPath(fieldPath: string): readonly ResponseProjectionSegment[] {
  const fail = (reason: string): never => { throw new Error(`Invalid response projection path "${fieldPath}": ${reason}.`); };
  if (fieldPath.trim().length === 0 || fieldPath.trim() !== fieldPath) fail("path must be non-empty and trimmed");
  const segments: ResponseProjectionSegment[] = [];
  for (let i = 0; i < fieldPath.length; ) {
    let prop = "", hasEscaped = false, sawWildcard = false, arrayDepth = 0;
    while (i < fieldPath.length) {
      const ch = fieldPath[i]!;
      if (ch === ".") { if (i === fieldPath.length - 1) fail("trailing dot"); i += 1; break; }
      if (ch === "\\") {
        if (arrayDepth > 0 || sawWildcard) fail("unexpected escape after wildcard or array suffix");
        if (i + 1 >= fieldPath.length) fail("trailing backslash");
        prop += fieldPath[i + 1]!; hasEscaped = true; i += 2; continue;
      }
      if (ch === "[") { if (fieldPath[i + 1] !== "]") fail("malformed array bracket"); arrayDepth += 1; i += 2; continue; }
      if (ch === "]") fail("unmatched closing bracket");
      if (arrayDepth > 0) fail('unexpected character after "[]"');
      if (ch === "*") {
        if (prop.length > 0 || hasEscaped || sawWildcard) fail('wildcard "*" must occupy its own segment');
        sawWildcard = true; i += 1; continue;
      }
      if (sawWildcard) fail('wildcard "*" must occupy its own segment');
      if (/\s/.test(ch)) fail("whitespace is not allowed in path segments");
      prop += ch; i += 1;
    }
    if (sawWildcard) segments.push({ kind: "wildcard" });
    else if (prop.length > 0) {
      if (PROTOTYPE_SEGMENT_NAMES.has(prop)) fail(`forbidden prototype segment "${prop}"`);
      segments.push({ kind: "prop", name: prop });
    } else if (arrayDepth === 0) fail("empty path segment");
    for (let d = 0; d < arrayDepth; d += 1) segments.push({ kind: "array" });
  }
  if (segments.length === 0) fail("empty path");
  return segments;
}

function omitProjectionPath(current: unknown, segments: readonly ResponseProjectionSegment[], index: number): unknown {
  if (current === null || current === undefined || index >= segments.length) return current;
  const seg = segments[index]!;
  const isLast = index === segments.length - 1;
  if (seg.kind === "array") {
    if (!Array.isArray(current)) return current;
    if (isLast) return [];
    let changed = false;
    const next = current.map((item) => {
      const updated = omitProjectionPath(item, segments, index + 1);
      if (updated !== item) changed = true;
      return updated;
    });
    return changed ? next : current;
  }
  if (typeof current !== "object" || Array.isArray(current)) return current;
  const record = current as Record<string, unknown>;
  if (seg.kind === "wildcard") {
    if (isLast) return {};
    let changed = false;
    const copy: Record<string, unknown> = { ...record };
    for (const key of Object.keys(record)) {
      const updated = omitProjectionPath(record[key], segments, index + 1);
      if (updated !== record[key]) { changed = true; copy[key] = updated; }
    }
    return changed ? copy : current;
  }
  if (!Object.hasOwn(record, seg.name)) return current;
  if (isLast) { const copy = { ...record }; delete copy[seg.name]; return copy; }
  const updated = omitProjectionPath(record[seg.name], segments, index + 1);
  return updated === record[seg.name] ? current : { ...record, [seg.name]: updated };
}

/** Deterministically strips every field path in `omitFields` using copy-on-write cloning. */
export function applyResponseProjection<T>(value: T, omitFields: readonly string[] | undefined): T {
  if (!omitFields || omitFields.length === 0) return value;
  let current: unknown = value;
  for (const fieldPath of omitFields) {
    const segments = parseResponseProjectionPath(fieldPath);
    if (segments.length > 0) current = omitProjectionPath(current, segments, 0);
  }
  return current as T;
}
