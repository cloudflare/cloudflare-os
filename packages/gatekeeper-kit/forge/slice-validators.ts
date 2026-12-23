/**
 * Slice-level compile-time policy validators: `boundParams`, `lifecycle` URL
 * templates/creation transitions, exact/normalized grant pattern collisions, and `remediation`.
 */

import type { Method } from "@cloudflare/forge";
import { satisfiesDualScopeOAuth, type CompiledOperationMetadata, type ResourceUrlParamSpec, type SliceMetadataSpec } from "../src/policy.ts";
import { canonicalizeTemplateLiteralSegment, resolveLifecycleUrlPattern } from "../src/resource-lifecycle.ts";
import { extractMethodPathParams } from "./forge-introspection.ts";

function resolveBoundParamGroups(sliceSpec: SliceMetadataSpec): {
  readonly requiredAncestors: readonly string[];
  readonly resourceIdGroup: readonly string[];
} {
  const aliasSet = new Set(sliceSpec.resourceIdAliases ?? []);
  const nonAliasParams = sliceSpec.boundParams.filter((p) => !aliasSet.has(p));
  const primaryResourceId =
    sliceSpec.dualScope?.idParam ??
    (sliceSpec.observerStrategy === "per-resource-probe"
      ? nonAliasParams.filter((p) => p !== sliceSpec.dualScope?.scopeParam).at(-1)
      : undefined);
  const resourceIdGroup = primaryResourceId ? [primaryResourceId, ...(sliceSpec.resourceIdAliases ?? [])] : [];
  const idGroupSet = new Set(resourceIdGroup);
  const scopeParam = sliceSpec.dualScope?.scopeParam;
  const requiredAncestors = sliceSpec.boundParams.filter((p) => p === scopeParam || !idGroupSet.has(p));
  return { requiredAncestors, resourceIdGroup };
}

/** Validates a slice's `boundParams`, `dualScope`, `resourceIdAliases`, and `subresourceFragments`. */
export function validateSliceBoundParams(sliceId: string, sliceSpec: SliceMetadataSpec): void {
  const seen = new Set<string>();
  for (const param of sliceSpec.boundParams) {
    if (!param.trim() || param !== param.trim()) throw new Error(`Slice "${sliceId}" boundParams contains an empty or padded parameter name "${param}".`);
    if (seen.has(param)) throw new Error(`Slice "${sliceId}" boundParams contains duplicate parameter "${param}".`);
    seen.add(param);
  }
  if (sliceSpec.dualScope?.scopeParam !== undefined && !seen.has(sliceSpec.dualScope.scopeParam)) {
    throw new Error(`Slice "${sliceId}" dualScope.scopeParam "${sliceSpec.dualScope.scopeParam}" must be declared in boundParams.`);
  }
  if (sliceSpec.dualScope?.idParam !== undefined && !seen.has(sliceSpec.dualScope.idParam)) {
    throw new Error(`Slice "${sliceId}" dualScope.idParam "${sliceSpec.dualScope.idParam}" must be declared in boundParams.`);
  }
  if (sliceSpec.resourceIdAliases !== undefined) {
    if (sliceSpec.resourceIdAliases.length === 0) throw new Error(`Slice "${sliceId}" resourceIdAliases must not be empty when specified.`);
    const { resourceIdGroup } = resolveBoundParamGroups(sliceSpec);
    const primaryResourceId = resourceIdGroup[0];
    if (!primaryResourceId) {
      throw new Error(`Slice "${sliceId}" resourceIdAliases requires dualScope.idParam or a per-resource-probe resource parameter.`);
    }
    const seenAliases = new Set<string>();
    for (const alias of sliceSpec.resourceIdAliases) {
      if (!alias.trim() || alias !== alias.trim() || seenAliases.has(alias)) {
        throw new Error(`Slice "${sliceId}" resourceIdAliases entry "${alias}" must be a unique non-empty trimmed name.`);
      }
      if (!seen.has(alias) || alias === sliceSpec.dualScope?.scopeParam || alias === primaryResourceId) {
        throw new Error(`Slice "${sliceId}" resourceIdAliases entry "${alias}" must be a distinct boundParams member.`);
      }
      seenAliases.add(alias);
    }
  }
  if (sliceSpec.subresourceFragments !== undefined) {
    const seenFragments = new Set<string>();
    for (const fragment of sliceSpec.subresourceFragments) {
      if (!fragment.name.trim() || fragment.name !== fragment.name.trim()) {
        throw new Error(`Slice "${sliceId}" subresourceFragments contains an empty or padded fragment name "${fragment.name}".`);
      }
      if (seenFragments.has(fragment.name)) {
        throw new Error(`Slice "${sliceId}" subresourceFragments has duplicate fragment name "${fragment.name}".`);
      }
      seenFragments.add(fragment.name);
      if (!fragment.param.trim() || fragment.param !== fragment.param.trim()) {
        throw new Error(`Slice "${sliceId}" subresourceFragments entry "${fragment.name}" contains an empty or padded parameter name "${fragment.param}".`);
      }
      if (!seen.has(fragment.param)) {
        throw new Error(`Slice "${sliceId}" subresourceFragments entry "${fragment.name}" references param "${fragment.param}" which must be declared in boundParams.`);
      }
    }
  }
}

/** Validates that an operation's OpenAPI path parameters bind every required ancestor param and resource ID. */
export function validateOperationBoundParams(opKey: string, sliceSpec: SliceMetadataSpec, method: Method): void {
  if (sliceSpec.boundParams.length === 0) return;
  const pathParams = extractMethodPathParams(method);
  const pathParamSet = new Set(pathParams);
  const boundSet = new Set(sliceSpec.boundParams);
  let sawUnbound = false;
  for (const param of pathParams) {
    if (boundSet.has(param)) {
      if (sawUnbound) throw new Error(`Operation "${opKey}" on slice "${sliceSpec.id}" places bound path parameter "${param}" after an unbound path parameter in "${method.path}".`);
    } else {
      sawUnbound = true;
    }
  }
  const { requiredAncestors, resourceIdGroup } = resolveBoundParamGroups(sliceSpec);
  const missingAncestors = requiredAncestors.filter((p) => !pathParamSet.has(p));
  if (missingAncestors.length > 0) {
    throw new Error(`Operation "${opKey}" on slice "${sliceSpec.id}" is missing bound path parameter(s) [${missingAncestors.join(", ")}] in "${method.path}".`);
  }
  const isCreationOp = sliceSpec.lifecycle?.creation?.operationKey === opKey;
  if (!isCreationOp && resourceIdGroup.length > 0 && !resourceIdGroup.some((p) => pathParamSet.has(p))) {
    const desc = resourceIdGroup.length === 1 ? `"${resourceIdGroup[0]}"` : `one of [${resourceIdGroup.join(", ")}]`;
    throw new Error(`Operation "${opKey}" on slice "${sliceSpec.id}" is missing bound resource ID path parameter ${desc} in "${method.path}".`);
  }
}

const WHOLE_SEGMENT_PARAM_RE = /^(?:\{([A-Za-z0-9_]+)\}|:([A-Za-z0-9_]+))$/;
const DOT_SEGMENT_RE = /^(?:\.|%2e){1,2}$/i;

function extractStrictTemplateParams(context: string, template: string): string[] {
  if (!template.startsWith("/") || template.includes("?") || template.includes("#") || template.includes("\\") || template.includes("//") || (template.length > 1 && template.endsWith("/"))) {
    throw new Error(`${context}: invalid template "${template}" (must start with "/", no query/fragment/backslash/empty or trailing slash).`);
  }
  const segments = template === "/" ? [] : template.slice(1).split("/");
  const params: string[] = [];
  const seen = new Set<string>();
  for (const segment of segments) {
    const match = WHOLE_SEGMENT_PARAM_RE.exec(segment);
    if (match) {
      const param = (match[1] ?? match[2])!;
      if (seen.has(param)) throw new Error(`${context}: template "${template}" contains duplicate placeholder "${param}".`);
      seen.add(param);
      params.push(param);
      continue;
    }
    if (DOT_SEGMENT_RE.test(segment)) throw new Error(`${context}: template "${template}" must not contain dot path segment "${segment}".`);
    if (segment.includes("{") || segment.includes("}") || /:[A-Za-z0-9_]/.test(segment)) {
      throw new Error(`${context}: template "${template}" contains invalid segment "${segment}".`);
    }
    try {
      canonicalizeTemplateLiteralSegment(segment);
    } catch (err) {
      throw new Error(`${context}: template "${template}" has invalid literal segment "${segment}": ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }
  return params;
}

function validateUrlParamsAndTemplates(
  context: string,
  urlOrigin: string,
  urlParams: readonly ResourceUrlParamSpec[],
  templates: readonly string[],
): void {
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(urlOrigin);
  } catch (err) {
    throw new Error(`${context}: invalid urlOrigin "${urlOrigin}".`, { cause: err });
  }
  if (parsedOrigin.origin !== urlOrigin) throw new Error(`${context}: urlOrigin "${urlOrigin}" must not include path or trailing slash.`);
  if (urlParams.length === 0) throw new Error(`${context}: urlParams must not be empty.`);
  const declared = new Set<string>();
  for (const p of urlParams) {
    if (!p.name.trim() || declared.has(p.name)) throw new Error(`${context}: invalid or duplicate urlParam "${p.name}".`);
    declared.add(p.name);
    try {
      const compiledPattern = new RegExp(p.pattern, p.flags);
      const compiledCreatable = p.creatablePattern !== undefined ? new RegExp(p.creatablePattern, p.flags) : undefined;
      if (!compiledPattern && !compiledCreatable) throw new Error("unreachable");
    } catch (err) {
      throw new Error(`${context}: invalid regex for urlParam "${p.name}": ${err instanceof Error ? err.message : String(err)}`, { cause: err });
    }
  }
  for (const template of templates) {
    for (const paramName of extractStrictTemplateParams(context, template)) {
      if (!declared.has(paramName)) throw new Error(`${context}: template "${template}" references undeclared urlParam "${paramName}".`);
    }
  }
}

function normalizePatternForCollision(pattern: string): string {
  return pattern.trim().replace(/\{\/\*\}\?$/, "").replace(/\/+$/, "").replace(/:[A-Za-z0-9_]+/g, ":*").toLowerCase();
}

function grantPatternsCollide(patternA: string, patternB: string): boolean {
  return normalizePatternForCollision(patternA) === normalizePatternForCollision(patternB);
}

/** Validates a slice's `lifecycle` spec against compiled operations. */
export function validateSliceLifecycle(
  sliceId: string,
  sliceSpec: SliceMetadataSpec,
  compiledOperations: Readonly<Record<string, CompiledOperationMetadata>>,
): void {
  if (!sliceSpec.lifecycle) return;
  const lc = sliceSpec.lifecycle;
  if (!lc.urlTemplate.startsWith("/")) throw new Error(`Slice "${sliceId}" lifecycle.urlTemplate must start with "/".`);
  if (lc.baselineOAuthScopes.length === 0) throw new Error(`Slice "${sliceId}" lifecycle.baselineOAuthScopes must not be empty.`);
  if (sliceSpec.dualScope && !satisfiesDualScopeOAuth(sliceSpec.dualScope, lc.baselineOAuthScopes)) {
    throw new Error(`Slice "${sliceId}" lifecycle.baselineOAuthScopes [${lc.baselineOAuthScopes.join(", ")}] does not satisfy slice.dualScope.`);
  }
  validateUrlParamsAndTemplates(`Slice "${sliceId}" lifecycle`, lc.urlOrigin, lc.urlParams, [lc.urlTemplate]);

  const canonicalUrlPattern = resolveLifecycleUrlPattern({ ...lc, urlPattern: undefined });
  if (lc.urlPattern !== undefined && lc.urlPattern !== canonicalUrlPattern) {
    throw new Error(`Slice "${sliceId}" lifecycle.urlPattern "${lc.urlPattern}" does not match canonical pattern "${canonicalUrlPattern}".`);
  }
  const URLPatternCtor = (globalThis as { URLPattern?: new (pattern: string) => { search: string; hash: string } }).URLPattern;
  if (URLPatternCtor) {
    const parsedCanonical = new URLPatternCtor(canonicalUrlPattern);
    if (parsedCanonical.search !== "*" || parsedCanonical.hash !== "*") {
      throw new Error(`Slice "${sliceId}" lifecycle urlPattern must not include query or hash.`);
    }
  }

  if (lc.incrementalGrant) {
    const grant = lc.incrementalGrant;
    if (!grant.grantPattern.startsWith(`${lc.urlOrigin}/`)) {
      throw new Error(`Slice "${sliceId}" lifecycle.incrementalGrant.grantPattern "${grant.grantPattern}" must start with "${lc.urlOrigin}/".`);
    }
    const grantPath = grant.grantPattern.slice(lc.urlOrigin.length);
    if (grantPath.includes("//")) {
      throw new Error(`Slice "${sliceId}" lifecycle.incrementalGrant.grantPattern "${grant.grantPattern}" must not contain empty path segments.`);
    }
    if (/\{[A-Za-z0-9_]+\}/.test(grantPath)) {
      throw new Error(`Slice "${sliceId}" lifecycle.incrementalGrant.grantPattern "${grant.grantPattern}" must use URLPattern syntax.`);
    }
    if (URLPatternCtor) {
      const parsedGrant = new URLPatternCtor(grant.grantPattern);
      if (parsedGrant.search !== "*" || parsedGrant.hash !== "*") {
        throw new Error(`Slice "${sliceId}" lifecycle.incrementalGrant.grantPattern must not specify query or fragment components.`);
      }
    }
    if (grantPatternsCollide(grant.grantPattern, canonicalUrlPattern)) {
      throw new Error(`Slice "${sliceId}" lifecycle.incrementalGrant.grantPattern collides with baseline urlPattern.`);
    }
    if (grant.scopes.length === 0 || grant.pollMs <= 0 || grant.waitMs <= 0) {
      throw new Error(`Slice "${sliceId}" lifecycle.incrementalGrant requires non-empty scopes and positive pollMs/waitMs.`);
    }
  }

  if (lc.creatable) {
    const creation = lc.creation;
    if (!creation) throw new Error(`Slice "${sliceId}" declares lifecycle.creatable=true but creation spec is missing.`);
    const creationOp = Object.hasOwn(compiledOperations, creation.operationKey) ? compiledOperations[creation.operationKey] : undefined;
    if (!creationOp) throw new Error(`Slice "${sliceId}" lifecycle.creation.operationKey "${creation.operationKey}" does not exist in compiled operations.`);
    if (creationOp.slice !== sliceId) {
      throw new Error(`Slice "${sliceId}" lifecycle.creation.operationKey "${creation.operationKey}" belongs to slice "${creationOp.slice}", not "${sliceId}".`);
    }
    if (creationOp.access !== "write" || creationOp.actionTags.length === 0) {
      throw new Error(`Slice "${sliceId}" lifecycle.creation.operationKey "${creation.operationKey}" must be a write operation with a compiled action in this slice.`);
    }
    if (!creation.fenceStorageKey || !creation.receiptStorageKey || !creation.fencePrefix) {
      throw new Error(`Slice "${sliceId}" lifecycle.creation requires non-empty fence/receipt keys and prefix.`);
    }
    if (creation.conflictHttpStatus < 400 || creation.conflictHttpStatus >= 600 || creation.forbiddenHttpStatus < 400 || creation.forbiddenHttpStatus >= 600) {
      throw new Error(`Slice "${sliceId}" lifecycle.creation HTTP statuses must be 4xx/5xx.`);
    }
    validateUrlParamsAndTemplates(`Slice "${sliceId}" lifecycle.creation`, lc.urlOrigin, lc.urlParams, [
      creation.parentUrlTemplate,
      ...(creation.acceptedParentUrlTemplates ?? []),
    ]);
    const requiredParentParams = extractStrictTemplateParams(`Slice "${sliceId}" lifecycle.creation`, creation.parentUrlTemplate);
    for (const aliasTemplate of creation.acceptedParentUrlTemplates ?? []) {
      const aliasParams = new Set(extractStrictTemplateParams(`Slice "${sliceId}" lifecycle.creation`, aliasTemplate));
      const missingParams = requiredParentParams.filter((p) => !aliasParams.has(p));
      if (missingParams.length > 0) {
        throw new Error(`Slice "${sliceId}" lifecycle.creation.acceptedParentUrlTemplates entry "${aliasTemplate}" must capture all parentUrlTemplate parameter(s) [${requiredParentParams.join(", ")}] (missing: [${missingParams.join(", ")}]).`);
      }
    }
    if (!creation.transitions.some((t) => t.from === "pending-creation" && t.to === "bound")) {
      throw new Error(`Slice "${sliceId}" lifecycle.creation.transitions must include pending-creation -> bound.`);
    }
  } else if (lc.creation) {
    throw new Error(`Slice "${sliceId}" lifecycle.creation is present while creatable is false.`);
  }
}

/** Validates that no two slices share colliding baseline or incremental OAuth grant URL patterns. */
export function validateCatalogGrantPatterns(slices: Readonly<Record<string, SliceMetadataSpec>>): void {
  const baselinePatterns: Array<{ sliceId: string; pattern: string }> = [];
  for (const [sliceId, slice] of Object.entries(slices)) {
    if (!slice.lifecycle) continue;
    const pattern = resolveLifecycleUrlPattern(slice.lifecycle);
    for (const existing of baselinePatterns) {
      if (grantPatternsCollide(pattern, existing.pattern)) {
        throw new Error(`Slice "${sliceId}" baseline urlPattern "${pattern}" collides with baseline urlPattern "${existing.pattern}" of slice "${existing.sliceId}".`);
      }
    }
    baselinePatterns.push({ sliceId, pattern });
  }
  const incrementalPatterns: Array<{ sliceId: string; pattern: string }> = [];
  for (const [sliceId, slice] of Object.entries(slices)) {
    const grant = slice.lifecycle?.incrementalGrant;
    if (!grant) continue;
    for (const baseline of baselinePatterns) {
      if (grantPatternsCollide(grant.grantPattern, baseline.pattern)) {
        throw new Error(`Slice "${sliceId}" incrementalGrant "${grant.grantPattern}" collides with baseline urlPattern "${baseline.pattern}" of slice "${baseline.sliceId}".`);
      }
    }
    for (const existing of incrementalPatterns) {
      if (grantPatternsCollide(grant.grantPattern, existing.pattern)) {
        throw new Error(`Slice "${sliceId}" incrementalGrant "${grant.grantPattern}" collides with incrementalGrant.grantPattern "${existing.pattern}" of slice "${existing.sliceId}".`);
      }
    }
    incrementalPatterns.push({ sliceId, pattern: grant.grantPattern });
  }
}

const TEMPLATE_PARAM_RE = /\{([A-Za-z0-9_]+)\}/g;

function validateDashboardTemplatePath(context: string, dashboardPath: string, allowedParams: ReadonlySet<string>): void {
  if (!dashboardPath.startsWith("/")) throw new Error(`${context} dashboardPath "${dashboardPath}" must start with "/".`);
  for (const match of dashboardPath.matchAll(TEMPLATE_PARAM_RE)) {
    if (!allowedParams.has(match[1]!)) throw new Error(`${context} dashboardPath "${dashboardPath}" references undeclared param "{${match[1]!}}".`);
  }
}

/** Validates a slice's declarative `remediation` metadata at compile time. */
export function validateSliceRemediation(sliceId: string, sliceSpec: SliceMetadataSpec): void {
  const remediation = sliceSpec.remediation;
  if (!remediation) return;
  const allowedParams = new Set<string>(sliceSpec.boundParams);
  if (sliceSpec.lifecycle) for (const p of sliceSpec.lifecycle.urlParams) allowedParams.add(p.name);
  validateDashboardTemplatePath(`Slice "${sliceId}" remediation`, remediation.dashboardPath, allowedParams);
  if (!remediation.enablementSummary.trim()) throw new Error(`Slice "${sliceId}" remediation.enablementSummary must be non-empty.`);
  if (remediation.enablementSteps.some((step) => !step.trim())) throw new Error(`Slice "${sliceId}" remediation.enablementSteps must not contain empty entries.`);
  for (const [code, rule] of Object.entries(remediation.errorCodes ?? {})) {
    if (!/^[1-9]\d*$/.test(code)) throw new Error(`Slice "${sliceId}" remediation.errorCodes key "${code}" must be a positive ASCII integer.`);
    if (!rule.summary.trim() || rule.steps.length === 0 || rule.steps.some((s) => !s.trim())) {
      throw new Error(`Slice "${sliceId}" remediation.errorCodes["${code}"] requires non-empty summary and steps.`);
    }
    if (rule.dashboardPath !== undefined) {
      validateDashboardTemplatePath(`Slice "${sliceId}" remediation.errorCodes["${code}"]`, rule.dashboardPath, allowedParams);
    }
  }
}
