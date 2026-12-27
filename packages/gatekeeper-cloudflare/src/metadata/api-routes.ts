/**
 * Matches a request to its route in `routes.ts`, names it in errors without echoing IDs, and checks
 * its reply.
 */

import type {
  OperationRoute,
  PlatformRoute,
  GatekeeperResponseFieldType,
  GatekeeperResponseResultShape,
  GatekeeperResponseShapeSpec,
} from "./types";

/** Specificity-ordered OpenAPI path template matcher. */
export interface RoutePathMatcher {
  readonly path: string;
  readonly segments: readonly string[];
  readonly literalCount: number;
}

/** Specificity-ordered route matcher (method + path). */
export interface OperationRouteMatcher extends RoutePathMatcher {
  readonly key: string;
  readonly httpMethod: string;
  readonly slice?: string;
  readonly access?: "read" | "write" | "dynamic";
  readonly responseShape?: GatekeeperResponseShapeSpec;
  readonly openapiClient?: false;
  readonly isPlatform?: true;
}

/** Route tables accepted by `buildOperationRouteMatchers`. */
export interface OperationRoutes {
  readonly operations: Readonly<Record<string, OperationRoute>>;
  readonly platformOperations?: Readonly<Record<string, PlatformRoute>>;
}

/** Result of validating an envelope `result` against a `GatekeeperResponseShapeSpec`. */
export type ResponseResultValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "missing_result" | "invalid_result_shape";
    };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_UNRECOGNIZED_PATH = "/unrecognized-api-path";
const patternCache = new Map<string, RegExp>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function patternOf(pattern: string): RegExp {
  let re = patternCache.get(pattern);
  if (!re) {
    re = new RegExp(pattern);
    patternCache.set(pattern, re);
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
 * Builds specificity-ordered matchers from declared operations
 * and optional read-only platform operations.
 */
export function buildOperationRouteMatchers(
  routes: OperationRoutes,
): readonly OperationRouteMatcher[] {
  const matchers: OperationRouteMatcher[] = [];

  for (const [key, op] of Object.entries(routes.operations)) {
    const [httpMethod = "", path = ""] = key.split(" ");
    const { segments, literalCount } = splitTemplateSegments(path);
    matchers.push({
      key,
      httpMethod,
      path,
      segments,
      literalCount,
      slice: op.slice,
      access: op.access ?? (httpMethod === "GET" ? "read" : "write"),
      ...(op.responseShape ? { responseShape: op.responseShape } : {}),
      ...(op.openapiClient === false ? { openapiClient: false as const } : {}),
    });
  }

  for (const [key, op] of Object.entries(routes.platformOperations ?? {})) {
    const [httpMethod = "", path = ""] = key.split(" ");
    const { segments, literalCount } = splitTemplateSegments(path);
    matchers.push({
      key,
      httpMethod,
      path,
      segments,
      literalCount,
      access: "read",
      ...(op.responseShape ? { responseShape: op.responseShape } : {}),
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
 * Matches a concrete HTTP method + path against specificity-ordered
 * operation route matchers.
 */
export function matchOperationRoute(
  matchers: readonly OperationRouteMatcher[],
  method: string,
  rawPath: string,
  options?: { readonly stripBasePathPrefix?: RegExp },
): OperationRouteMatcher | undefined {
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
        if (typeof fieldValue !== "string" || !patternOf(pattern).test(fieldValue)) {
          return false;
        }
      }
      return true;
    }
  }
}

/**
 * Validates a parsed envelope's `result` field presence and shape against a
 * `GatekeeperResponseShapeSpec`.
 */
export function validateResponseResult(
  shape: GatekeeperResponseShapeSpec | undefined,
  hasResult: boolean,
  result: unknown,
): ResponseResultValidation {
  const presence = shape?.resultPresence ?? "required";
  const isAbsent = !hasResult || result === undefined;
  const isNull = result === null;

  // An optional result may be left out, but `null` where a value belongs is still malformed.
  if (isAbsent && presence === "optional") return { ok: true };
  if (isAbsent || isNull) return { ok: false, reason: "missing_result" };
  if (shape?.resultShape !== undefined && !validateResponseResultShape(shape.resultShape, result)) {
    return { ok: false, reason: "invalid_result_shape" };
  }

  return { ok: true };
}
