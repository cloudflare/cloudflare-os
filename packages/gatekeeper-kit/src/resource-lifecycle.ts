/**
 * Pure, vendor-agnostic resource URL template rendering/parsing, creation
 * state-machine transitions, and incremental OAuth scope expansion.
 */

import type { SupportedResource } from "@gadgets/workshop-shared/gatekeeper";
import { pathSegment } from "@gadgets/gatekeeper-kit/endpoint";
import type {
  ResourceLifecycleState,
  ResourceUrlParamSpec,
  SliceLifecycleSpec,
  SliceMetadataSpec,
} from "./policy";

/**
 * Validates and normalizes a single resource URL template parameter in either
 * `"bind"` (existing resource) or `"create"` (stricter naming rules) mode.
 */
export function validateUrlParam(
  paramSpec: ResourceUrlParamSpec,
  rawValue: string,
  mode: "bind" | "create" = "bind",
): string {
  let normalized = rawValue;
  if (paramSpec.normalize === "trim") {
    normalized = normalized.trim();
  } else if (paramSpec.normalize === "lowercase") {
    normalized = rawValue.trim().toLowerCase();
  }

  if (paramSpec.maxLength !== undefined && normalized.length > paramSpec.maxLength) {
    throw new Error(
      `URL param '${paramSpec.name}' exceeds maxLength ${paramSpec.maxLength}`,
    );
  }

  const useCreatable = mode === "create" && paramSpec.creatablePattern !== undefined;
  const pattern = useCreatable ? paramSpec.creatablePattern! : paramSpec.pattern;
  const flags = useCreatable ? (paramSpec.creatableFlags ?? "") : paramSpec.flags;

  const regex = new RegExp(pattern, flags);
  if (!regex.test(normalized)) {
    throw new Error(
      `Invalid URL param '${paramSpec.name}' for mode '${mode}': value does not match pattern /${pattern}/${flags}`,
    );
  }
  return normalized;
}

/**
 * Canonicalizes a single literal path segment from a URL template using WHATWG URL
 * pathname encoding so validation, building, matching, and `URLPattern` derivation
 * agree on the exact encoded segment form.
 *
 * Throws if the segment is empty, contains disallowed control/URL delimiter
 * characters (`\t`, `\r`, `\n`, `?`, `#`, `\`, `/`), or collapses/dot-normalizes
 * (e.g. `.`, `..`, `%2e`, `%2e%2e`).
 */
export function canonicalizeTemplateLiteralSegment(segment: string): string {
  if (segment.length === 0 || /[\t\r\n?#\\/]/.test(segment)) {
    throw new Error(`Invalid URL template literal segment ${JSON.stringify(segment)}`);
  }
  const parsed = new URL(`https://example.invalid/a/${segment}/b`);
  if (parsed.search.length > 0 || parsed.hash.length > 0) {
    throw new Error(`Invalid URL template literal segment ${JSON.stringify(segment)}`);
  }
  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts.length !== 3 || parts[0] !== "a" || parts[2] !== "b" || !parts[1]) {
    throw new Error(
      `URL template literal segment ${JSON.stringify(segment)} must not collapse or dot-normalize`,
    );
  }
  return parts[1];
}

/**
 * Renders a `{paramName}` or `:paramName` URL path template with validated & URI-encoded parameter values
 * and WHATWG-canonicalized literal segments.
 */
export function renderUrlTemplate(
  template: string,
  paramSpecs: readonly ResourceUrlParamSpec[],
  params: Readonly<Record<string, string>>,
  mode: "bind" | "create" = "bind",
): string {
  if (!template.startsWith("/")) {
    throw new Error(`URL template '${template}' must start with '/'`);
  }
  if (template === "/") return "/";
  const byName = new Map(paramSpecs.map((p) => [p.name, p]));
  const rendered = template
    .slice(1)
    .split("/")
    .map((segment) => {
      const paramMatch = /^(?:\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+))$/.exec(segment);
      if (paramMatch) {
        const paramName = (paramMatch[1] ?? paramMatch[2])!;
        const spec = byName.get(paramName);
        if (!spec) {
          throw new Error(`Unknown URL param '${paramName}' in template '${template}'`);
        }
        const raw = params[paramName];
        if (raw === undefined) {
          throw new Error(`Missing required URL param '${paramName}'`);
        }
        const validated = validateUrlParam(spec, raw, mode);
        return pathSegment(validated);
      }
      return canonicalizeTemplateLiteralSegment(segment);
    });
  return `/${rendered.join("/")}`;
}

/** Matches a raw URL against an expected origin + `{paramName}` / `:paramName` path template. */
export function matchUrlTemplate(
  origin: string,
  template: string,
  paramSpecs: readonly ResourceUrlParamSpec[],
  rawUrl: string,
  trailingOptionalPath: boolean,
): Record<string, string> | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (parsed.origin !== origin) {
    return null;
  }

  const byName = new Map(paramSpecs.map((p) => [p.name, p]));
  const templateSegments = template.split("/").filter(Boolean);
  const actualSegments = parsed.pathname.split("/").filter(Boolean);

  if (trailingOptionalPath) {
    if (actualSegments.length < templateSegments.length) return null;
  } else if (actualSegments.length !== templateSegments.length) {
    return null;
  }

  const result: Record<string, string> = {};
  for (let i = 0; i < templateSegments.length; i++) {
    const tplSeg = templateSegments[i]!;
    const actualSeg = actualSegments[i]!;
    const paramMatch = /^(?:\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+))$/.exec(tplSeg);
    if (paramMatch) {
      const paramName = (paramMatch[1] ?? paramMatch[2])!;
      const spec = byName.get(paramName);
      if (!spec) return null;
      let decoded: string;
      try {
        decoded = decodeURIComponent(actualSeg);
      } catch {
        return null;
      }
      try {
        const validated = validateUrlParam(spec, decoded, "bind");
        pathSegment(validated);
        if (Object.hasOwn(result, paramName)) return null;
        result[paramName] = validated;
      } catch {
        return null;
      }
    } else {
      let canonicalTplSeg: string;
      try {
        canonicalTplSeg = canonicalizeTemplateLiteralSegment(tplSeg);
      } catch {
        return null;
      }
      if (canonicalTplSeg !== actualSeg) {
        return null;
      }
    }
  }
  return result;
}

/** Builds a canonical bound resource URL from a slice's `SliceLifecycleSpec`. */
export function buildResourceUrlFromSpec(
  spec: SliceLifecycleSpec,
  params: Readonly<Record<string, string>>,
): string {
  const path = renderUrlTemplate(spec.urlTemplate, spec.urlParams, params, "bind");
  return `${spec.urlOrigin}${path}`;
}

/** Parses and validates a bound resource URL against a slice's `SliceLifecycleSpec`. */
export function parseResourceUrlFromSpec(
  spec: SliceLifecycleSpec,
  rawUrl: string,
): Record<string, string> | null {
  return matchUrlTemplate(
    spec.urlOrigin,
    spec.urlTemplate,
    spec.urlParams,
    rawUrl,
    spec.trailingOptionalPath ?? false,
  );
}

/** Builds the parent container URL used when minting a pending-creation Gatekeeper. */
export function buildParentCreationUrlFromSpec(
  spec: SliceLifecycleSpec,
  params: Readonly<Record<string, string>>,
): string {
  if (!spec.creation) {
    throw new Error("Slice lifecycle does not declare creation spec");
  }
  const path = renderUrlTemplate(spec.creation.parentUrlTemplate, spec.urlParams, params, "bind");
  return `${spec.urlOrigin}${path}`;
}

/** Parses a parent container URL (primary or accepted alias) for resource creation. */
export function parseParentCreationUrlFromSpec(
  spec: SliceLifecycleSpec,
  rawUrl: string,
): Record<string, string> | null {
  if (!spec.creation) {
    return null;
  }
  const direct = matchUrlTemplate(
    spec.urlOrigin,
    spec.creation.parentUrlTemplate,
    spec.urlParams,
    rawUrl,
    false,
  );
  if (direct) return direct;

  for (const template of spec.creation.acceptedParentUrlTemplates ?? []) {
    const matched = matchUrlTemplate(spec.urlOrigin, template, spec.urlParams, rawUrl, false);
    if (matched) return matched;
  }
  return null;
}

/** Asserts that a lifecycle state transition (`from -> to` via optional trigger) is allowed. */
export function assertLifecycleTransition(
  spec: SliceLifecycleSpec,
  from: ResourceLifecycleState,
  to: ResourceLifecycleState,
  via?: string,
): void {
  const allowed =
    spec.creation?.transitions.some(
      (t) => t.from === from && t.to === to && (via === undefined || t.via === via),
    ) ?? false;
  if (!allowed) {
    throw new Error(
      `Invalid lifecycle transition from '${from}' to '${to}'${via ? ` via '${via}'` : ""}`,
    );
  }
}

/** Summary of baseline vs incremental OAuth scope grants held for a slice. */
export interface IncrementalGrantEvaluation {
  readonly hasBaseline: boolean;
  readonly hasIncrementalGrant: boolean;
  readonly missingBaselineScopes: readonly string[];
  readonly missingIncrementalScopes: readonly string[];
}

/** Evaluates whether `grantedScopes` satisfies a slice's baseline and incremental OAuth scopes. */
export function evaluateIncrementalGrantStatus(
  spec: SliceLifecycleSpec,
  grantedScopes: readonly string[],
): IncrementalGrantEvaluation {
  const granted = new Set(grantedScopes);
  const missingBaselineScopes = spec.baselineOAuthScopes.filter((s) => !granted.has(s));
  const incrementalScopes = spec.incrementalGrant?.scopes ?? [];
  const missingIncrementalScopes = incrementalScopes.filter((s) => !granted.has(s));
  return {
    hasBaseline: missingBaselineScopes.length === 0,
    hasIncrementalGrant:
      incrementalScopes.length === 0 || missingIncrementalScopes.length === 0,
    missingBaselineScopes,
    missingIncrementalScopes,
  };
}

/**
 * Escapes WHATWG `URLPattern` pathname syntax metacharacters in a literal path
 * segment so derived resource URL patterns match the literal segment verbatim.
 */
function escapeUrlPatternLiteralSegment(segment: string): string {
  return segment.replace(/[\\():*?+{}]/g, "\\$&");
}

/**
 * Resolves the canonical URLPattern string for a slice lifecycle spec.
 * When `lifecycle.urlPattern` is omitted, derives named URLPattern segments
 * (`:param`) from `urlOrigin` + `urlTemplate` (escaping `URLPattern` syntax
 * metacharacters in literal segments) so the resulting pattern is a valid
 * `URLPattern` accepted by `matchesResourceUrlPattern`.
 */
export function resolveLifecycleUrlPattern(lifecycle: SliceLifecycleSpec): string {
  if (lifecycle.urlPattern) return lifecycle.urlPattern;
  const normalizedTemplate =
    lifecycle.urlTemplate === "/"
      ? "/"
      : lifecycle.urlTemplate.startsWith("/")
        ? `/${lifecycle.urlTemplate
            .slice(1)
            .split("/")
            .map((segment) => {
              const paramMatch = /^(?:\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+))$/.exec(segment);
              return paramMatch
                ? `:${paramMatch[1] ?? paramMatch[2]}`
                : escapeUrlPatternLiteralSegment(canonicalizeTemplateLiteralSegment(segment));
            })
            .join("/")}`
        : lifecycle.urlTemplate;
  const basePattern =
    normalizedTemplate.startsWith("http://") || normalizedTemplate.startsWith("https://")
      ? normalizedTemplate
      : `${lifecycle.urlOrigin}${normalizedTemplate}`;
  if (!lifecycle.trailingOptionalPath) return basePattern;
  return basePattern.endsWith("/") ? `${basePattern}*` : `${basePattern}{/*}?`;
}

/** Computes all resource URL patterns (including private incremental grant patterns) unlocked by `grantedScopes`. */
export function computeGrantedResourcePatterns(
  slices: Readonly<Record<string, SliceMetadataSpec>>,
  grantedScopes: readonly string[],
): string[] {
  const patterns = new Set<string>();
  for (const slice of Object.values(slices)) {
    const lifecycle = slice.lifecycle;
    if (!lifecycle) continue;
    const status = evaluateIncrementalGrantStatus(lifecycle, grantedScopes);
    if (status.hasBaseline) {
      patterns.add(resolveLifecycleUrlPattern(lifecycle));
    }
    if (lifecycle.incrementalGrant && status.hasIncrementalGrant) {
      patterns.add(lifecycle.incrementalGrant.grantPattern);
    }
  }
  return [...patterns];
}

/** Options controlling `computeOAuthScopesForResourcePatterns`. */
export interface ComputeOAuthScopesOptions {
  readonly includePrivateGrants?: boolean;
  readonly onlySliceIds?: readonly string[];
}

/**
 * Derives `SupportedResource[]` entries directly from compiled capability slices
 * that declare both `lifecycle` and `resourceDescriptor`.
 */
export function deriveSupportedResources(
  slices: Readonly<Record<string, SliceMetadataSpec>>,
  sliceIds?: readonly string[],
): SupportedResource[] {
  const orderedIds = sliceIds ?? Object.keys(slices);
  const resources: SupportedResource[] = [];
  for (const id of orderedIds) {
    const slice = slices[id];
    if (!slice?.lifecycle || !slice.resourceDescriptor) continue;
    const desc = slice.resourceDescriptor;
    resources.push({
      id: slice.id,
      urlPattern: resolveLifecycleUrlPattern(slice.lifecycle),
      title: desc.title ?? slice.title,
      description: desc.description,
      ...(desc.grantable !== undefined ? { grantable: desc.grantable } : {}),
      ...(slice.lifecycle.creatable ? { creatable: true } : {}),
      ...(desc.creationConfigurator ? { creationConfigurator: true } : {}),
      ...(desc.creationConfigurationDescription !== undefined
        ? { creationConfigurationDescription: desc.creationConfigurationDescription }
        : {}),
    });
  }
  return resources;
}

/** Computes the minimal union of OAuth scopes required for a set of resource URL patterns. */
export function computeOAuthScopesForResourcePatterns(
  slices: Readonly<Record<string, SliceMetadataSpec>>,
  resourceUrlPatterns: readonly string[],
  options?: ComputeOAuthScopesOptions,
): string[] {
  const requested = new Set(resourceUrlPatterns);
  const scopes = new Set<string>();
  const includePrivateGrants = options?.includePrivateGrants ?? false;
  const onlySliceIds = options?.onlySliceIds ? new Set(options.onlySliceIds) : null;

  for (const [sliceId, slice] of Object.entries(slices)) {
    if (onlySliceIds && !onlySliceIds.has(sliceId)) continue;
    const lifecycle = slice.lifecycle;
    if (!lifecycle) continue;
    const urlPattern = resolveLifecycleUrlPattern(lifecycle);
    if (requested.has(urlPattern)) {
      for (const scope of lifecycle.baselineOAuthScopes) {
        scopes.add(scope);
      }
    }
    if (
      includePrivateGrants &&
      lifecycle.incrementalGrant &&
      requested.has(lifecycle.incrementalGrant.grantPattern)
    ) {
      for (const scope of lifecycle.incrementalGrant.scopes) {
        scopes.add(scope);
      }
    }
  }

  return [...scopes];
}
