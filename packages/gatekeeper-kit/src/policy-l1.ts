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
  CompiledFullReplaceFieldRule,
  CompiledFullReplaceProjection,
  CompiledObjectBranchRule,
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
      if (updated !== record[key]) { changed = true; setOwn(copy, key, updated); }
    }
    return changed ? copy : current;
  }
  if (!Object.hasOwn(record, seg.name)) return current;
  if (isLast) { const copy = { ...record }; delete copy[seg.name]; return copy; }
  const updated = omitProjectionPath(record[seg.name], segments, index + 1);
  return updated === record[seg.name] ? current : { ...record, [seg.name]: updated };
}

const getOwn = (obj: Readonly<Record<string, unknown>>, key: string): unknown => (Object.hasOwn(obj, key) ? obj[key] : undefined);
const setOwn = (obj: Record<string, unknown>, key: string, value: unknown): void => { Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true }); };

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

const compareCodeUnits = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
/** Recursively sorts object keys in total UTF-16 code-unit order so canonical `JSON.stringify` equality is key-order invariant. */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => canonicalizeJsonValue(item));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .toSorted(([a], [b]) => compareCodeUnits(a, b))
        .map(([k, v]) => [k, canonicalizeJsonValue(v)]),
    );
  }
  return value;
}

const shouldPreserveNull = (rule?: CompiledFullReplaceFieldRule, override = false): boolean => Boolean(override ? (rule?.overridePreserveNull ?? rule?.preserveNull) : rule?.preserveNull);
function shouldPreserveNullSubkey(subkey: string, rule?: CompiledFullReplaceFieldRule, override = false): boolean {
  const preserve = override ? (rule?.overridePreserveNullSubkeys ?? rule?.preserveNullSubkeys) : rule?.preserveNullSubkeys, nonNull = override ? (rule?.overrideNonNullableSubkeys ?? rule?.nonNullableSubkeys) : rule?.nonNullableSubkeys, nullable = override ? (rule?.overrideNullableSubkeys ?? rule?.nullableSubkeys) : rule?.nullableSubkeys;
  return preserve ? !(nonNull?.includes(subkey) ?? false) : (nullable?.includes(subkey) ?? false);
}

/** Normalizes a single full-replace field value using a compiled `CompiledFullReplaceFieldRule`. */
export function normalizeFullReplaceFieldValue(value: unknown, rule?: CompiledFullReplaceFieldRule, override = false): unknown {
  if (value === undefined) return undefined;
  if (value === null) return shouldPreserveNull(rule, override) ? null : undefined;
  if (rule?.isSetArray && Array.isArray(value)) {
    const byKey = new Map<string, unknown>();
    for (const item of value) if (item !== undefined) { const c = canonicalizeJsonValue(item); byKey.set(JSON.stringify(c), c); }
    return [...byKey.entries()].toSorted(([a], [b]) => compareCodeUnits(a, b)).map(([, v]) => v);
  }
  if (isPlainRecord(value)) {
    let record: Record<string, unknown> = value;
    const preserveSubNull = override ? (rule?.overridePreserveNullSubkeys ?? rule?.preserveNullSubkeys) : rule?.preserveNullSubkeys, nonNullSubs = override ? (rule?.overrideNonNullableSubkeys ?? rule?.nonNullableSubkeys) : rule?.nonNullableSubkeys;
    if (rule && (rule.allowedSubkeys || rule.readonlySubkeys || (nonNullSubs && nonNullSubs.length > 0) || !preserveSubNull)) {
      const allowed = rule.allowedSubkeys ? new Set(rule.allowedSubkeys) : undefined;
      const readonlySet = rule.readonlySubkeys ? new Set(rule.readonlySubkeys) : undefined;
      record = Object.fromEntries(
        Object.entries(value)
          .toSorted(([a], [b]) => compareCodeUnits(a, b))
          .filter(([subKey, subVal]) => (!allowed || allowed.has(subKey)) && !readonlySet?.has(subKey) && subVal !== undefined && (subVal !== null || shouldPreserveNullSubkey(subKey, rule, override)))
          .map(([subKey, subVal]) => [subKey, canonicalizeJsonValue(subVal)]),
      );
    }
    const keys = Object.entries(record).filter(([, v]) => v !== undefined).map(([k]) => k);
    if (rule?.omitEmptyObject && keys.length === 0) return undefined;
    if (rule?.requiredSubkeys && rule.requiredSubkeys.some((req) => { const v = getOwn(record, req); return v === undefined || (v === null && !shouldPreserveNullSubkey(req, rule, override)); })) return undefined;
    if ((rule?.minProperties !== undefined && keys.length < rule.minProperties) || (rule?.maxProperties !== undefined && keys.length > rule.maxProperties)) return undefined;
    if (rule?.objectBranches && !rule.objectBranches.some((b) => matchesObjectBranch(keys, b))) return undefined;
    return record === value ? canonicalizeJsonValue(record) : record;
  }
  if (rule?.omitEmptyString && value === "") return undefined;
  return canonicalizeJsonValue(value);
}

/** Result of extracting auto-carry settings and unmodeled live fields under a compiled projection. */
export interface ExtractedFullReplaceSettings {
  readonly settings: Record<string, unknown>;
  readonly unmodeledKeys: readonly string[];
}

/** Extracts live auto-carry settings and flags any unmodeled live fields/subkeys. */
export function extractFullReplaceSettings(
  raw: Readonly<Record<string, unknown>> | null | undefined,
  spec: CompiledFullReplaceProjection,
  extraIgnoredFields?: ReadonlySet<string>,
): ExtractedFullReplaceSettings {
  const settings: Record<string, unknown> = {};
  const unmodeledKeys: string[] = [];
  if (!raw) return { settings, unmodeledKeys };
  const autoCarry = new Set(spec.autoCarryFields);
  const dropped = new Set(spec.droppedReadFields ?? []);
  const ignored = new Set([...spec.ignoredReadFields, ...spec.managedFields, ...(extraIgnoredFields ?? [])]);
  for (const [key, value] of Object.entries(raw)) {
    const rule = Object.hasOwn(spec.fieldRules, key) ? spec.fieldRules[key] : undefined;
    if (value === undefined || (value === null && !rule?.preserveNull)) continue;
    if (dropped.has(key)) {
      unmodeledKeys.push(key);
    } else if (autoCarry.has(key)) {
      const readonlySet = rule?.readonlySubkeys ? new Set(rule.readonlySubkeys) : undefined;
      if (rule?.allowedSubkeys && isPlainRecord(value)) {
        const allowed = new Set(rule.allowedSubkeys);
        for (const [subkey, subVal] of Object.entries(value)) {
          if (!allowed.has(subkey) && !readonlySet?.has(subkey) && subVal !== undefined && subVal !== null) {
            unmodeledKeys.push(`${key}.${subkey}`);
          }
        }
      }
      const normalized = normalizeFullReplaceFieldValue(value, rule);
      if (normalized !== undefined) {
        setOwn(settings, key, normalized);
      } else if (!(rule?.omitEmptyString && value === "") && !(rule?.omitEmptyObject && isPlainRecord(value) && Object.entries(value).every(([subkey, v]) => v === undefined || (v === null && !shouldPreserveNullSubkey(subkey, rule)) || readonlySet?.has(subkey)))) {
        const hasAllowedData = Boolean(rule?.allowedSubkeys && isPlainRecord(value) && rule.allowedSubkeys.some((sk) => { const v = getOwn(value, sk); return v !== undefined && (v !== null || shouldPreserveNullSubkey(sk, rule)); }));
        if (hasAllowedData || !unmodeledKeys.some((k) => k.startsWith(`${key}.`))) unmodeledKeys.push(key);
      }
    } else if (!ignored.has(key)) {
      unmodeledKeys.push(key);
    }
  }
  return { settings, unmodeledKeys: unmodeledKeys.toSorted(compareCodeUnits) };
}

/** Result of projecting live settings + caller overrides for a full-replace write operation. */
export interface ProjectedFullReplaceSettings {
  readonly liveSettings: Record<string, unknown>;
  readonly outgoing: Record<string, unknown>;
  readonly changedKeys: readonly string[];
  readonly clearedKeys: readonly string[];
  readonly unmodeledDroppedKeys: readonly string[];
}

function matchesObjectBranch(keys: readonly string[], branch: CompiledObjectBranchRule, merged?: Readonly<Record<string, unknown>>): boolean {
  if (merged && Object.entries(branch.subkeyValues ?? {}).some(([k, values]) => keys.includes(k) && merged[k] !== null && !values.some((v) => JSON.stringify(canonicalizeJsonValue(v)) === JSON.stringify(canonicalizeJsonValue(merged[k]))))) return false;
  if (branch.allowedSubkeys && keys.some((k) => !branch.allowedSubkeys!.includes(k))) return false;
  if (branch.requiredSubkeys && branch.requiredSubkeys.some((req) => !keys.includes(req))) return false;
  if (branch.minProperties !== undefined && keys.length < branch.minProperties) return false;
  if (branch.maxProperties !== undefined && keys.length > branch.maxProperties) return false;
  return !branch.excludes?.some((sibling) => matchesObjectBranch(keys, sibling, merged));
}
function assertObjectFieldRule(key: string, record: Readonly<Record<string, unknown>>, rule?: CompiledFullReplaceFieldRule, override = false): void {
  if (!rule) return;
  const keys = Object.entries(record).filter(([k, v]) => v !== undefined && (v !== null || shouldPreserveNullSubkey(k, rule, override))).map(([k]) => k);
  if (keys.length === 0 && rule.omitEmptyObject && !rule.required) return;
  if (rule.requiredSubkeys) {
    const missing = rule.requiredSubkeys.filter((req) => !keys.includes(req));
    if (missing.length > 0) throw new Error(`Runtime setting "${key}" requires ${missing.map((m) => `"${m}"`).join(", ")}${keys.length > 0 ? ` when setting ${keys.join(", ")}` : ""}.`);
  }
  if (rule.minProperties !== undefined && keys.length < rule.minProperties) throw new Error(`Runtime setting "${key}" requires at least ${rule.minProperties} propert${rule.minProperties === 1 ? "y" : "ies"} (got ${keys.length}).`);
  if (rule.maxProperties !== undefined && keys.length > rule.maxProperties) throw new Error(`Runtime setting "${key}" allows at most ${rule.maxProperties} propert${rule.maxProperties === 1 ? "y" : "ies"} (got ${keys.length}: ${keys.join(", ")}).`);
  if (rule.objectBranches && !rule.objectBranches.some((b) => matchesObjectBranch(keys, b, record))) throw new Error(`Runtime setting "${key}" subkeys (${keys.join(", ") || "none"}) do not match any allowed schema branch.`);
}
function isEmptySettingValue(value: unknown, rule?: CompiledFullReplaceFieldRule, override = false): boolean {
  if (value === undefined || (value === null && !shouldPreserveNull(rule, override))) return true;
  if (rule?.isSetArray && Array.isArray(value) && value.length === 0) return true;
  if (rule?.omitEmptyObject && isPlainRecord(value) && Object.keys(value).length === 0) return true;
  return false;
}

/**
 * Projects live settings + explicit overrides for a compiled `CompiledFullReplaceProjection`: rejects unknown override
 * subkeys, keeps explicit `null` clears, merges `mergeableKeys` per subkey, and reports changed/cleared keys. Callers
 * must validate override value types and formats first: only key sets and branch enum values are checked here.
 */
export function projectFullReplaceSettings(params: {
  readonly liveRaw: Readonly<Record<string, unknown>> | null | undefined;
  readonly overrides: Readonly<Record<string, unknown>>;
  readonly spec: CompiledFullReplaceProjection;
  readonly mergeableKeys?: ReadonlySet<string>;
  readonly emptySetEqualsOmittedKeys?: ReadonlySet<string>;
  readonly extraIgnoredFields?: ReadonlySet<string>;
}): ProjectedFullReplaceSettings {
  const { settings: liveSettings, unmodeledKeys } = extractFullReplaceSettings(
    params.liveRaw,
    params.spec,
    params.extraIgnoredFields,
  );
  const outgoing: Record<string, unknown> = { ...liveSettings };
  const changedKeys: string[] = [];
  const clearedKeys: string[] = [];
  for (const [key, val] of Object.entries(params.overrides)) {
    if (val === undefined) continue;
    const rule = Object.hasOwn(params.spec.fieldRules, key) ? params.spec.fieldRules[key] : undefined;
    if (rule?.allowedSubkeys && isPlainRecord(val)) {
      const allowed = new Set(rule.allowedSubkeys);
      for (const subkey of Object.keys(val)) {
        if (!allowed.has(subkey)) {
          throw new Error(
            `Runtime setting "${key}" does not allow subkey "${subkey}". Allowed subkeys: ${rule.allowedSubkeys.join(", ")}.`,
          );
        }
      }
    }
    if (rule?.readonlySubkeys && isPlainRecord(val)) {
      const readonlySet = new Set(rule.readonlySubkeys);
      for (const subkey of Object.keys(val)) {
        if (readonlySet.has(subkey)) throw new Error(`Runtime setting "${key}" does not allow read-only subkey "${subkey}".`);
      }
    }
    const prev = getOwn(liveSettings, key);
    let nextValue: unknown;
    let clearedSubkey = false;
    if (val === null) {
      nextValue = shouldPreserveNull(rule, true) ? null : undefined;
    } else if (params.mergeableKeys?.has(key) && isPlainRecord(val)) {
      const merged: Record<string, unknown> = isPlainRecord(prev) ? { ...prev } : {};
      for (const [subkey, subVal] of Object.entries(val)) {
        if (subVal === null && !shouldPreserveNullSubkey(subkey, rule, true)) {
          if (Object.hasOwn(merged, subkey)) clearedSubkey = true;
          delete merged[subkey];
        } else if (subVal !== undefined) {
          setOwn(merged, subkey, subVal);
        }
      }
      assertObjectFieldRule(key, merged, rule, true);
      nextValue = normalizeFullReplaceFieldValue(merged, rule, true);
    } else {
      if (isPlainRecord(val)) assertObjectFieldRule(key, val, rule, true);
      nextValue = normalizeFullReplaceFieldValue(val, rule, true);
    }
    if (nextValue === undefined) { if (rule?.required) throw new Error(`Runtime setting "${key}" is required and cannot be cleared.`); delete outgoing[key]; }
    else setOwn(outgoing, key, nextValue);
    const emptySetEqualsOmitted = Boolean(rule?.isSetArray && params.emptySetEqualsOmittedKeys?.has(key));
    const comparablePrev = emptySetEqualsOmitted && prev === undefined ? [] : prev;
    const comparableNext = emptySetEqualsOmitted && nextValue === undefined ? [] : nextValue;
    const prevWasNonEmpty = !isEmptySettingValue(prev, rule);
    const nextIsEmpty = isEmptySettingValue(nextValue, rule, true);
    if (JSON.stringify(canonicalizeJsonValue(comparablePrev)) !== JSON.stringify(canonicalizeJsonValue(comparableNext))) {
      changedKeys.push(key);
      if ((nextIsEmpty && prevWasNonEmpty) || clearedSubkey) clearedKeys.push(key);
    }
  }
  for (const [key, rule] of Object.entries(params.spec.fieldRules)) if (rule.required && (!Object.hasOwn(outgoing, key) || outgoing[key] === undefined)) throw new Error(`Runtime setting "${key}" is required and cannot be omitted.`);
  return {
    liveSettings,
    outgoing,
    changedKeys: changedKeys.toSorted(compareCodeUnits),
    clearedKeys: clearedKeys.toSorted(compareCodeUnits),
    unmodeledDroppedKeys: unmodeledKeys,
  };
}
