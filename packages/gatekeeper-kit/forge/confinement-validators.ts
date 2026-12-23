/**
 * Compile-time OpenAPI schema inspection and confinement policy validation.
 * Kept separate from `policy-validators.ts` so each validator module stays concise.
 */

import type {
  GatekeeperConfinementSpec,
  GatekeeperOperationExtension,
} from "../src/policy.ts";
import {
  isJsonMediaType,
  isPlainRecord,
  lookupOpenApiOperation,
  normalizeMethodKey,
  resolveOpenApiJsonPointerValue,
  type RawOpenApiDocument,
} from "./openapi-prep.ts";

function resolveOpenApiJsonPointerObject(
  openApiDoc: RawOpenApiDocument,
  ref: string,
): Record<string, unknown> | undefined {
  const resolved = resolveOpenApiJsonPointerValue(openApiDoc, ref);
  return isPlainRecord(resolved) ? resolved : undefined;
}

function unwrapSchemaRef(
  openApiDoc: RawOpenApiDocument,
  schema: Record<string, unknown>,
  context: string,
  seenRefs: ReadonlySet<string>,
): {
  readonly target: Record<string, unknown>;
  readonly siblings?: Record<string, unknown>;
  readonly nextSeen: ReadonlySet<string>;
} | undefined {
  if (typeof schema["$ref"] !== "string") return undefined;
  const ref = schema["$ref"];
  if (seenRefs.has(ref)) return undefined;
  const target = resolveOpenApiJsonPointerObject(openApiDoc, ref);
  if (!target) {
    throw new Error(`${context}: unresolved OpenAPI $ref "${ref}".`);
  }
  const nextSeen = new Set(seenRefs);
  nextSeen.add(ref);
  const { $ref: _ignored, ...siblings } = schema;
  return {
    target,
    ...(Object.keys(siblings).length > 0 ? { siblings } : {}),
    nextSeen,
  };
}

function collectObjectPropertySchemas(
  openApiDoc: RawOpenApiDocument,
  schema: unknown,
  propName: string,
  context: string,
  seenRefs: ReadonlySet<string> = new Set(),
): readonly unknown[] {
  if (!isPlainRecord(schema)) return [];
  const unwrapped = unwrapSchemaRef(openApiDoc, schema, context, seenRefs);
  if (unwrapped) {
    const out: unknown[] = [
      ...collectObjectPropertySchemas(
        openApiDoc,
        unwrapped.target,
        propName,
        context,
        unwrapped.nextSeen,
      ),
    ];
    if (unwrapped.siblings) {
      out.push(
        ...collectObjectPropertySchemas(
          openApiDoc,
          unwrapped.siblings,
          propName,
          context,
          unwrapped.nextSeen,
        ),
      );
    }
    return out;
  }
  const out: unknown[] = [];
  if (isPlainRecord(schema["properties"]) && Object.hasOwn(schema["properties"], propName)) {
    out.push(schema["properties"][propName]);
  }
  for (const combinator of ["allOf", "oneOf", "anyOf"] as const) {
    const branches = schema[combinator];
    if (Array.isArray(branches)) {
      for (const branch of branches) {
        out.push(...collectObjectPropertySchemas(openApiDoc, branch, propName, context, seenRefs));
      }
    }
  }
  return out;
}

interface ExtractedStringEnum {
  readonly values?: readonly string[];
  readonly nullableOnly?: boolean;
}

function intersectStringValues(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
  context: string,
): readonly string[] | undefined {
  if (left === undefined) return right;
  if (right === undefined) return left;
  const rightSet = new Set(right);
  const intersection = left.filter((v) => rightSet.has(v));
  if (intersection.length === 0) {
    throw new Error(
      `${context}: composed OpenAPI schema has an empty intersection of allowed string values.`,
    );
  }
  return intersection;
}

function extractSchemaStringEnumValues(
  openApiDoc: RawOpenApiDocument,
  schema: unknown,
  context: string,
  seenRefs: ReadonlySet<string> = new Set(),
): ExtractedStringEnum {
  if (!isPlainRecord(schema)) {
    throw new Error(`${context}: unsupported non-object OpenAPI schema.`);
  }
  for (const unsupported of ["not", "if", "then", "else"] as const) {
    if (Object.hasOwn(schema, unsupported)) {
      throw new Error(
        `${context}: unsupported OpenAPI schema keyword "${unsupported}"; cannot validate finite string enum values.`,
      );
    }
  }
  const unwrapped = unwrapSchemaRef(openApiDoc, schema, context, seenRefs);
  if (unwrapped) {
    const targetResult = extractSchemaStringEnumValues(
      openApiDoc,
      unwrapped.target,
      context,
      unwrapped.nextSeen,
    );
    if (!unwrapped.siblings) return targetResult;
    const siblingResult = extractSchemaStringEnumValues(
      openApiDoc,
      unwrapped.siblings,
      context,
      unwrapped.nextSeen,
    );
    const values = intersectStringValues(targetResult.values, siblingResult.values, context);
    return values
      ? { values }
      : targetResult.nullableOnly || siblingResult.nullableOnly
        ? { nullableOnly: true }
        : {};
  }

  let constrained: readonly string[] | undefined;
  let nullableOnly = false;

  if (Array.isArray(schema["enum"])) {
    const strings: string[] = [];
    let sawNull = false;
    for (const v of schema["enum"]) {
      if (v === null) {
        sawNull = true;
      } else if (typeof v === "string") {
        if (!strings.includes(v)) strings.push(v);
      } else {
        throw new Error(
          `${context}: unsupported non-string value in OpenAPI enum (${JSON.stringify(v)}).`,
        );
      }
    }
    if (strings.length > 0) {
      constrained = intersectStringValues(constrained, strings, context);
    } else if (sawNull) {
      nullableOnly = true;
    } else {
      throw new Error(`${context}: OpenAPI enum must not be empty.`);
    }
  }

  if (Object.hasOwn(schema, "const")) {
    const value = schema["const"];
    if (value === null) {
      nullableOnly = true;
    } else if (typeof value === "string") {
      constrained = intersectStringValues(constrained, [value], context);
    } else {
      throw new Error(
        `${context}: unsupported non-string value in OpenAPI const (${JSON.stringify(value)}).`,
      );
    }
  }

  if (Array.isArray(schema["allOf"])) {
    if (schema["allOf"].length === 0) {
      throw new Error(`${context}: OpenAPI allOf must not be empty.`);
    }
    for (const branch of schema["allOf"]) {
      const res = extractSchemaStringEnumValues(openApiDoc, branch, context, seenRefs);
      if (res.values) {
        constrained = intersectStringValues(constrained, res.values, context);
      } else if (res.nullableOnly) {
        nullableOnly = true;
      }
    }
  }

  for (const combinator of ["oneOf", "anyOf"] as const) {
    if (Object.hasOwn(schema, combinator)) {
      const branches = schema[combinator];
      if (!Array.isArray(branches) || branches.length === 0) {
        throw new Error(`${context}: OpenAPI ${combinator} must be a non-empty array.`);
      }
      const unionValues: string[] = [];
      let sawNullBranch = false;
      for (const branch of branches) {
        const res = extractSchemaStringEnumValues(openApiDoc, branch, context, seenRefs);
        if (res.values) {
          for (const v of res.values) {
            if (!unionValues.includes(v)) unionValues.push(v);
          }
        } else if (res.nullableOnly) {
          sawNullBranch = true;
        } else {
          throw new Error(
            `${context}: unsupported or unconstrained OpenAPI ${combinator} branch; expected finite string enum/const alternatives.`,
          );
        }
      }
      if (unionValues.length > 0) {
        constrained = intersectStringValues(constrained, unionValues, context);
      } else if (sawNullBranch) {
        nullableOnly = true;
      }
    }
  }

  if (constrained) return { values: constrained };
  if (nullableOnly || schema["type"] === "null") return { nullableOnly: true };
  return {};
}

function resolveJsonRequestBodyRawSchema(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): Record<string, unknown> | undefined {
  const rawOp = lookupOpenApiOperation(openApiDoc, opKey, `Operation "${opKey}"`);
  let requestBody: unknown = rawOp["requestBody"];
  if (isPlainRecord(requestBody) && typeof requestBody["$ref"] === "string") {
    requestBody = resolveOpenApiJsonPointerObject(openApiDoc, requestBody["$ref"]);
  }
  if (!isPlainRecord(requestBody) || !isPlainRecord(requestBody["content"])) {
    return undefined;
  }
  const content = requestBody["content"] as Record<string, unknown>;
  const jsonKey = Object.keys(content).find((mt) => isJsonMediaType(mt));
  if (!jsonKey) return undefined;
  const media = content[jsonKey];
  if (!isPlainRecord(media) || !isPlainRecord(media["schema"])) return undefined;
  return media["schema"];
}

function mergePropertyEnumCandidates(
  openApiDoc: RawOpenApiDocument,
  candidates: readonly unknown[],
  context: string,
): readonly string[] | undefined {
  if (candidates.length === 0) return undefined;
  const values: string[] = [];
  let sawUnconstrained = false;
  for (const candidate of candidates) {
    const extracted = extractSchemaStringEnumValues(openApiDoc, candidate, context);
    if (extracted.values) {
      for (const v of extracted.values) {
        if (!values.includes(v)) values.push(v);
      }
    } else if (!extracted.nullableOnly) {
      sawUnconstrained = true;
    }
  }
  if (values.length > 0 && sawUnconstrained) {
    throw new Error(
      `${context}: composed OpenAPI schema mixes constrained string enum values with an unconstrained branch.`,
    );
  }
  return values.length > 0 ? values : undefined;
}

/**
 * Extracts string enum values for a top-level `view` property in an operation's
 * JSON request body schema, if present. Supports `$ref`, `allOf`, `oneOf`, and `anyOf`,
 * and fails closed on unconstrained or unsupported composed schemas.
 */
export function extractOpenApiRequestViewEnum(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): readonly string[] | undefined {
  const bodySchema = resolveJsonRequestBodyRawSchema(openApiDoc, opKey);
  if (!bodySchema) return undefined;
  const viewSchemas = collectObjectPropertySchemas(
    openApiDoc,
    bodySchema,
    "view",
    `Operation "${opKey}" requestBody`,
  );
  return mergePropertyEnumCandidates(
    openApiDoc,
    viewSchemas,
    `Operation "${opKey}" requestBody.view`,
  );
}

/**
 * Extracts string enum values for `filterCombination` (top-level or nested under
 * `parameters.filterCombination`) in an operation's JSON request body schema.
 * Supports `$ref`, `allOf`, `oneOf`, and `anyOf`, and fails closed on unconstrained
 * or unsupported composed schemas.
 */
export function extractOpenApiRequestFilterCombinationEnum(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): readonly string[] | undefined {
  const bodySchema = resolveJsonRequestBodyRawSchema(openApiDoc, opKey);
  if (!bodySchema) return undefined;
  const candidates: unknown[] = [
    ...collectObjectPropertySchemas(
      openApiDoc,
      bodySchema,
      "filterCombination",
      `Operation "${opKey}" requestBody`,
    ),
  ];
  const paramSchemas = collectObjectPropertySchemas(
    openApiDoc,
    bodySchema,
    "parameters",
    `Operation "${opKey}" requestBody`,
  );
  for (const paramSchema of paramSchemas) {
    candidates.push(
      ...collectObjectPropertySchemas(
        openApiDoc,
        paramSchema,
        "filterCombination",
        `Operation "${opKey}" requestBody.parameters`,
      ),
    );
  }
  return mergePropertyEnumCandidates(
    openApiDoc,
    candidates,
    `Operation "${opKey}" requestBody.filterCombination`,
  );
}

/**
 * Compile-time validation for `confinement` metadata on an operation.
 * Ensures fail-closed invariants (postFilter when token is coarser than bound resource,
 * valid fallbackOperation when upstream filters are unreliable, OpenAPI view enum
 * coverage, and requiredFilterCombination="and" when OpenAPI accepts "or").
 */
export function validateConfinement(
  opKey: string,
  confinement: GatekeeperConfinementSpec | undefined,
  overlayOperations: Readonly<Record<string, GatekeeperOperationExtension>>,
  openApiDoc: RawOpenApiDocument,
): GatekeeperConfinementSpec | undefined {
  if (!confinement) return undefined;

  if (typeof confinement.scopeField !== "string" || confinement.scopeField.trim().length === 0) {
    throw new Error(`Operation "${opKey}" confinement.scopeField must be a non-empty string.`);
  }
  if (typeof confinement.boundParam !== "string" || confinement.boundParam.trim().length === 0) {
    throw new Error(`Operation "${opKey}" confinement.boundParam must be a non-empty string.`);
  }

  if (confinement.filterBounds) {
    const { maxDepth, maxNodes } = confinement.filterBounds;
    if (!Number.isInteger(maxDepth) || maxDepth < 1) {
      throw new Error(
        `Operation "${opKey}" confinement.filterBounds.maxDepth must be a positive integer (got ${String(maxDepth)}).`,
      );
    }
    if (!Number.isInteger(maxNodes) || maxNodes < 1) {
      throw new Error(
        `Operation "${opKey}" confinement.filterBounds.maxNodes must be a positive integer (got ${String(maxNodes)}).`,
      );
    }
  }

  if (confinement.fieldAliases) {
    for (const alias of confinement.fieldAliases) {
      if (typeof alias.stripPrefix !== "string" || alias.stripPrefix.trim().length === 0) {
        throw new Error(
          `Operation "${opKey}" confinement.fieldAliases contains an empty stripPrefix.`,
        );
      }
    }
  }

  if (confinement.tokenScopeCoarserThanBoundResource && !confinement.postFilter) {
    throw new Error(
      `Operation "${opKey}" sets confinement.tokenScopeCoarserThanBoundResource=true without confinement.postFilter; ` +
        `post-filtering is mandatory when the upstream token is broader than the bound resource.`,
    );
  }

  if (confinement.postFilter) {
    const { rowField, logEvent } = confinement.postFilter;
    if (typeof rowField !== "string" || rowField.trim().length === 0) {
      throw new Error(
        `Operation "${opKey}" confinement.postFilter.rowField must be a non-empty field path.`,
      );
    }
    const segments = rowField.split(".");
    if (
      segments.some(
        (seg) =>
          seg.length === 0 ||
          /\s/.test(seg) ||
          seg === "__proto__" ||
          seg === "prototype" ||
          seg === "constructor",
      )
    ) {
      throw new Error(
        `Operation "${opKey}" confinement.postFilter.rowField "${rowField}" is not a valid dot-separated field path.`,
      );
    }
    if (typeof logEvent !== "string" || logEvent.trim().length === 0) {
      throw new Error(
        `Operation "${opKey}" confinement.postFilter.logEvent must be a non-empty string.`,
      );
    }
  }

  if (confinement.filterUnreliable && !confinement.fallbackOperation?.trim()) {
    throw new Error(
      `Operation "${opKey}" declares confinement.filterUnreliable=true without a fallbackOperation.`,
    );
  }

  let canonicalFallback: string | undefined;
  if (confinement.fallbackOperation !== undefined) {
    const rawFallback = confinement.fallbackOperation.trim();
    if (rawFallback.length === 0) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation must be non-empty when specified.`,
      );
    }
    const fallbackSpace = rawFallback.indexOf(" ");
    const normalizedFallback =
      fallbackSpace > 0
        ? normalizeMethodKey(rawFallback.slice(0, fallbackSpace), rawFallback.slice(fallbackSpace + 1))
        : rawFallback;
    canonicalFallback = normalizedFallback;
    if (normalizedFallback === opKey) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation cannot reference itself.`,
      );
    }
    let fallbackEntry: GatekeeperOperationExtension | undefined = overlayOperations[rawFallback];
    if (!fallbackEntry) {
      for (const [k, ext] of Object.entries(overlayOperations)) {
        const sp = k.indexOf(" ");
        if (sp > 0 && normalizeMethodKey(k.slice(0, sp), k.slice(sp + 1)) === normalizedFallback) {
          fallbackEntry = ext;
          break;
        }
      }
    }
    if (!fallbackEntry) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation references unknown overlaid operation "${rawFallback}".`,
      );
    }
    const fallbackAccess = fallbackEntry.semantics.access;
    if (
      fallbackAccess !== "read" &&
      !(fallbackAccess === "dynamic" && Boolean(fallbackEntry.quirks?.dynamicEvaluator))
    ) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation "${rawFallback}" must be a read or dynamic-read operation (got "${fallbackAccess}").`,
      );
    }
    if (fallbackEntry.confinement?.filterUnreliable) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation "${rawFallback}" cannot point to another filterUnreliable operation.`,
      );
    }
  }

  const openApiViews = extractOpenApiRequestViewEnum(openApiDoc, opKey);
  const allowedViews = confinement.modePolicies?.allowedViews;
  if (allowedViews !== undefined) {
    if (allowedViews.length === 0) {
      throw new Error(
        `Operation "${opKey}" confinement.modePolicies.allowedViews must be non-empty when specified.`,
      );
    }
    const seen = new Set<string>();
    for (const view of allowedViews) {
      if (typeof view !== "string" || view.trim().length === 0) {
        throw new Error(
          `Operation "${opKey}" confinement.modePolicies.allowedViews contains an empty view name.`,
        );
      }
      if (seen.has(view)) {
        throw new Error(
          `Operation "${opKey}" confinement.modePolicies.allowedViews contains duplicate view "${view}".`,
        );
      }
      seen.add(view);
      if (openApiViews && !openApiViews.includes(view)) {
        throw new Error(
          `Operation "${opKey}" confinement.modePolicies.allowedViews lists unknown view "${view}" ` +
            `(OpenAPI enum: [${openApiViews.join(", ")}]).`,
        );
      }
    }
    if (
      confinement.modePolicies?.traces === "reject-when-scoped" &&
      allowedViews.includes("traces")
    ) {
      throw new Error(
        `Operation "${opKey}" cannot both list "traces" in allowedViews and set modePolicies.traces="reject-when-scoped".`,
      );
    }
  } else if (openApiViews && openApiViews.length > 1) {
    throw new Error(
      `Operation "${opKey}" declares confinement on an endpoint with OpenAPI view enum [${openApiViews.join(", ")}] ` +
        `but omits confinement.modePolicies.allowedViews; explicitly allowlist supported views.`,
    );
  }

  if (
    confinement.requiredFilterCombination !== undefined &&
    confinement.requiredFilterCombination !== "and"
  ) {
    throw new Error(
      `Operation "${opKey}" confinement.requiredFilterCombination must be "and" (got "${String(confinement.requiredFilterCombination)}").`,
    );
  }

  const openApiFilterCombinations = extractOpenApiRequestFilterCombinationEnum(openApiDoc, opKey);
  if (
    !confinement.filterUnreliable &&
    openApiFilterCombinations?.some((v) => v.toLowerCase() === "or") &&
    confinement.requiredFilterCombination !== "and"
  ) {
    throw new Error(
      `Operation "${opKey}" OpenAPI request body accepts disjunctive filterCombination (${openApiFilterCombinations.join(", ")}) and must declare confinement.requiredFilterCombination: "and" so bound scope filters cannot be bypassed with OR.`,
    );
  }

  return canonicalFallback !== undefined && canonicalFallback !== confinement.fallbackOperation
    ? { ...confinement, fallbackOperation: canonicalFallback }
    : confinement;
}
