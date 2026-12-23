/**
 * Sensitive field extraction across `@cloudflare/forge` IR types and raw/transformed
 * OpenAPI 3.x schemas (`x-forge-sensitive` / `x-sensitive`, `$ref`, `allOf`/`anyOf`/`oneOf`,
 * `properties`, `items`, `additionalProperties`).
 */

import type { Method, Model, Type } from "@cloudflare/forge";
import { isPlainRecord, resolveOpenApiJsonPointerValue, type RawOpenApiDocument } from "./openapi-prep.ts";

const BARE_SENSITIVE_KEY_RE = /^[^.[\]*"'\\\s]+$/;

function formatSensitiveFieldPath(prefix: string, key: string): string {
  if (BARE_SENSITIVE_KEY_RE.test(key)) return prefix ? `${prefix}.${key}` : key;
  const bracketed = `[${JSON.stringify(key)}]`;
  return prefix ? `${prefix}${bracketed}` : bracketed;
}

function forgeTypeContainsSensitive(type: Type | undefined, visited: Set<Model>): boolean {
  if (!type) return false;
  switch (type.kind) {
    case "model":
      if (visited.has(type.model)) return false;
      visited.add(type.model);
      return forgeTypeContainsSensitive(type.model.type, visited);
    case "array":
      return forgeTypeContainsSensitive(type.elem, visited);
    case "object":
      return (
        type.fields.some((f) => f.sensitive || forgeTypeContainsSensitive(f.type, visited)) ||
        (type.extra ? forgeTypeContainsSensitive(type.extra, visited) : false)
      );
    case "union":
    case "intersection":
      return type.members.some((m) => forgeTypeContainsSensitive(m, visited));
    default:
      return false;
  }
}

export function collectSensitiveFieldsFromType(
  type: Type | undefined,
  seenModels: ReadonlySet<Model>,
  out: Set<string>,
  prefix = "",
): void {
  if (!type) return;
  switch (type.kind) {
    case "model": {
      if (seenModels.has(type.model)) {
        if (forgeTypeContainsSensitive(type.model.type, new Set([type.model]))) out.add(prefix || "*");
        return;
      }
      const nextSeen = new Set(seenModels);
      nextSeen.add(type.model);
      collectSensitiveFieldsFromType(type.model.type, nextSeen, out, prefix);
      break;
    }
    case "array":
      collectSensitiveFieldsFromType(type.elem, seenModels, out, prefix ? `${prefix}[]` : "[]");
      break;
    case "object":
      for (const field of type.fields) {
        const fieldPath = formatSensitiveFieldPath(prefix, field.wireName);
        if (field.sensitive) out.add(fieldPath);
        collectSensitiveFieldsFromType(field.type, seenModels, out, fieldPath);
      }
      if (type.extra) collectSensitiveFieldsFromType(type.extra, seenModels, out, prefix ? `${prefix}.*` : "*");
      break;
    case "union":
    case "intersection":
      for (const member of type.members) collectSensitiveFieldsFromType(member, seenModels, out, prefix);
      break;
  }
}

export function assertNoUnsupportedDynamicRef(schema: Record<string, unknown>): void {
  if (Object.hasOwn(schema, "$dynamicRef") && schema["$dynamicRef"] !== undefined) {
    throw new Error(
      `Unsupported OpenAPI $dynamicRef ${JSON.stringify(schema["$dynamicRef"])}: static sensitivity and response-projection analysis cannot verify dynamic schema references.`,
    );
  }
  if (Object.hasOwn(schema, "$recursiveRef") && schema["$recursiveRef"] !== undefined) {
    throw new Error(
      `Unsupported OpenAPI $recursiveRef ${JSON.stringify(schema["$recursiveRef"])}: static sensitivity and response-projection analysis cannot verify recursive schema references.`,
    );
  }
}

export function resolveLocalRef(openApiDoc: RawOpenApiDocument, ref: unknown): unknown {
  if (typeof ref !== "string") throw new Error(`Invalid OpenAPI $ref value (${JSON.stringify(ref)}).`);
  if (!ref.startsWith("#/")) throw new Error(`Unsupported external OpenAPI $ref "${ref}".`);
  const target = resolveOpenApiJsonPointerValue(openApiDoc, ref);
  if (target === undefined) throw new Error(`Unresolved local OpenAPI $ref "${ref}".`);
  return target;
}

function isSensitiveNode(node: Record<string, unknown>): boolean {
  return node["x-forge-sensitive"] === true || node["x-sensitive"] === true;
}

function openApiSchemaContainsSensitive(
  openApiDoc: RawOpenApiDocument,
  schema: unknown,
  visitedRefs: Set<string>,
  visitedObjects: Set<object>,
): boolean {
  if (!isPlainRecord(schema) || visitedObjects.has(schema)) return false;
  assertNoUnsupportedDynamicRef(schema);
  visitedObjects.add(schema);
  if (isSensitiveNode(schema)) return true;
  if (Object.hasOwn(schema, "$ref")) {
    const ref = schema["$ref"];
    const target = resolveLocalRef(openApiDoc, ref);
    if (!visitedRefs.has(ref as string)) {
      visitedRefs.add(ref as string);
      if (openApiSchemaContainsSensitive(openApiDoc, target, visitedRefs, visitedObjects)) return true;
    }
  }
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    if (Array.isArray(schema[key]) && schema[key].some((b) => openApiSchemaContainsSensitive(openApiDoc, b, visitedRefs, visitedObjects))) {
      return true;
    }
  }
  if (isPlainRecord(schema["dependentSchemas"]) && Object.values(schema["dependentSchemas"]).some((s) => openApiSchemaContainsSensitive(openApiDoc, s, visitedRefs, visitedObjects))) {
    return true;
  }
  for (const key of ["if", "then", "else"] as const) {
    if (isPlainRecord(schema[key]) && openApiSchemaContainsSensitive(openApiDoc, schema[key], visitedRefs, visitedObjects)) return true;
  }
  if (isPlainRecord(schema["properties"]) && Object.values(schema["properties"]).some((p) => openApiSchemaContainsSensitive(openApiDoc, p, visitedRefs, visitedObjects))) {
    return true;
  }
  for (const key of ["items", "prefixItems"] as const) {
    if (schema[key] !== undefined) {
      const items = Array.isArray(schema[key]) ? schema[key] : [schema[key]];
      if (items.some((it) => openApiSchemaContainsSensitive(openApiDoc, it, visitedRefs, visitedObjects))) return true;
    }
  }
  for (const key of ["contains", "additionalItems", "unevaluatedItems", "additionalProperties", "unevaluatedProperties", "propertyNames"] as const) {
    if (isPlainRecord(schema[key]) && openApiSchemaContainsSensitive(openApiDoc, schema[key], visitedRefs, visitedObjects)) return true;
  }
  if (isPlainRecord(schema["patternProperties"]) && Object.values(schema["patternProperties"]).some((p) => openApiSchemaContainsSensitive(openApiDoc, p, visitedRefs, visitedObjects))) {
    return true;
  }
  return false;
}

export function collectOpenApiSchemaSensitiveFields(
  openApiDoc: RawOpenApiDocument,
  schema: unknown,
  out: Set<string>,
  prefix: string,
  seenRefs: ReadonlySet<string>,
): void {
  if (!isPlainRecord(schema)) return;
  assertNoUnsupportedDynamicRef(schema);
  if (isSensitiveNode(schema)) out.add(prefix || "*");
  if (Object.hasOwn(schema, "$ref")) {
    const target = resolveLocalRef(openApiDoc, schema["$ref"]);
    const ref = schema["$ref"] as string;
    if (seenRefs.has(ref)) {
      if (openApiSchemaContainsSensitive(openApiDoc, target, new Set([ref]), new Set())) out.add(prefix || "*");
    } else {
      const nextSeen = new Set(seenRefs);
      nextSeen.add(ref);
      collectOpenApiSchemaSensitiveFields(openApiDoc, target, out, prefix, nextSeen);
    }
  }
  for (const key of ["allOf", "anyOf", "oneOf"] as const) {
    if (Array.isArray(schema[key])) {
      for (const branch of schema[key]) collectOpenApiSchemaSensitiveFields(openApiDoc, branch, out, prefix, seenRefs);
    }
  }
  if (isPlainRecord(schema["dependentSchemas"])) {
    for (const depSchema of Object.values(schema["dependentSchemas"])) {
      collectOpenApiSchemaSensitiveFields(openApiDoc, depSchema, out, prefix, seenRefs);
    }
  }
  for (const key of ["if", "then", "else"] as const) {
    if (isPlainRecord(schema[key])) collectOpenApiSchemaSensitiveFields(openApiDoc, schema[key], out, prefix, seenRefs);
  }
  if (isPlainRecord(schema["properties"])) {
    for (const [propName, propSchema] of Object.entries(schema["properties"])) {
      collectOpenApiSchemaSensitiveFields(openApiDoc, propSchema, out, formatSensitiveFieldPath(prefix, propName), seenRefs);
    }
  }
  const itemPrefix = `${prefix}[]`;
  for (const key of ["items", "prefixItems"] as const) {
    if (schema[key] !== undefined) {
      const items = Array.isArray(schema[key]) ? schema[key] : [schema[key]];
      for (const it of items) collectOpenApiSchemaSensitiveFields(openApiDoc, it, out, itemPrefix, seenRefs);
    }
  }
  for (const key of ["contains", "additionalItems", "unevaluatedItems"] as const) {
    if (isPlainRecord(schema[key])) collectOpenApiSchemaSensitiveFields(openApiDoc, schema[key], out, itemPrefix, seenRefs);
  }
  const mapWildcard = prefix ? `${prefix}.*` : "*";
  for (const key of ["additionalProperties", "unevaluatedProperties"] as const) {
    if (isPlainRecord(schema[key])) collectOpenApiSchemaSensitiveFields(openApiDoc, schema[key], out, mapWildcard, seenRefs);
  }
  if (
    isPlainRecord(schema["propertyNames"]) &&
    openApiSchemaContainsSensitive(openApiDoc, schema["propertyNames"], new Set(seenRefs), new Set())
  ) {
    out.add(mapWildcard);
  }
  if (isPlainRecord(schema["patternProperties"])) {
    for (const patSchema of Object.values(schema["patternProperties"])) {
      collectOpenApiSchemaSensitiveFields(openApiDoc, patSchema, out, mapWildcard, seenRefs);
    }
  }
}

export function resolveOpenApiObjectOrRef(
  openApiDoc: RawOpenApiDocument,
  candidate: unknown,
  seenRefs: Set<string> = new Set(),
): Record<string, unknown> | undefined {
  if (!isPlainRecord(candidate)) return undefined;
  if (!Object.hasOwn(candidate, "$ref")) return candidate;
  const ref = candidate["$ref"];
  if (typeof ref !== "string") throw new Error(`Invalid OpenAPI $ref value (${JSON.stringify(ref)}).`);
  if (seenRefs.has(ref)) throw new Error(`Circular OpenAPI $ref "${ref}".`);
  seenRefs.add(ref);
  const resolved = resolveOpenApiObjectOrRef(openApiDoc, resolveLocalRef(openApiDoc, ref), seenRefs);
  if (!resolved) throw new Error(`Unresolved local OpenAPI $ref "${ref}".`);
  return isSensitiveNode(candidate) ? { ...resolved, "x-forge-sensitive": true } : resolved;
}

function collectMediaContentSensitive(openApiDoc: RawOpenApiDocument, content: unknown, out: Set<string>): void {
  if (!isPlainRecord(content)) return;
  for (const mediaObj of Object.values(content)) {
    if (!isPlainRecord(mediaObj)) continue;
    if (isSensitiveNode(mediaObj)) out.add("*");
    if (mediaObj["schema"] !== undefined) collectOpenApiSchemaSensitiveFields(openApiDoc, mediaObj["schema"], out, "", new Set());
  }
}

function collectOpenApiOperationSensitiveFields(
  openApiDoc: RawOpenApiDocument,
  rawPath: string,
  verb: string,
  direction: "request" | "response",
  out: Set<string>,
): void {
  const pathItem = openApiDoc.paths?.[rawPath];
  if (!isPlainRecord(pathItem)) return;
  const rawOp = pathItem[verb];
  if (!isPlainRecord(rawOp)) return;

  if (direction === "request") {
    const rawParams = [
      ...(Array.isArray(pathItem["parameters"]) ? pathItem["parameters"] : []),
      ...(Array.isArray(rawOp["parameters"]) ? rawOp["parameters"] : []),
    ];
    for (const rawParam of rawParams) {
      const param = resolveOpenApiObjectOrRef(openApiDoc, rawParam);
      if (!param) continue;
      const paramName = typeof param["name"] === "string" && param["name"].length > 0 ? formatSensitiveFieldPath("", param["name"]) : "*";
      if (isSensitiveNode(param)) out.add(paramName);
      if (param["schema"] !== undefined) collectOpenApiSchemaSensitiveFields(openApiDoc, param["schema"], out, paramName, new Set());
      collectMediaContentSensitive(openApiDoc, param["content"], out);
    }
    if (rawOp["requestBody"] !== undefined) {
      const reqBody = resolveOpenApiObjectOrRef(openApiDoc, rawOp["requestBody"]);
      if (reqBody) {
        if (isSensitiveNode(reqBody)) out.add("*");
        collectMediaContentSensitive(openApiDoc, reqBody["content"], out);
      }
    }
  } else if (isPlainRecord(rawOp["responses"])) {
    for (const rawResp of Object.values(rawOp["responses"])) {
      const resp = resolveOpenApiObjectOrRef(openApiDoc, rawResp);
      if (!resp) continue;
      if (isSensitiveNode(resp)) out.add("*");
      if (isPlainRecord(resp["headers"])) {
        for (const [headerName, rawHeader] of Object.entries(resp["headers"])) {
          const header = resolveOpenApiObjectOrRef(openApiDoc, rawHeader);
          if (!header) continue;
          const prefix = headerName.length > 0 ? formatSensitiveFieldPath("", headerName) : "*";
          if (isSensitiveNode(header)) out.add(prefix);
          if (header["schema"] !== undefined) collectOpenApiSchemaSensitiveFields(openApiDoc, header["schema"], out, prefix, new Set());
          collectMediaContentSensitive(openApiDoc, header["content"], out);
        }
      }
      collectMediaContentSensitive(openApiDoc, resp["content"], out);
    }
  }
}

export function collectRequestSensitiveFields(
  method: Method | undefined,
  preparedDoc?: RawOpenApiDocument,
  rawPath?: string,
  verb?: string,
): string[] {
  const seenModels = new Set<Model>();
  const sensitive = new Set<string>();
  if (method?.request) collectSensitiveFieldsFromType(method.request, seenModels, sensitive, "");
  if (method?.headers) collectSensitiveFieldsFromType(method.headers, seenModels, sensitive, "");
  if (method?.body) for (const content of method.body.contents) collectSensitiveFieldsFromType(content.type, seenModels, sensitive, "");
  if (preparedDoc && rawPath !== undefined && verb !== undefined) {
    collectOpenApiOperationSensitiveFields(preparedDoc, rawPath, verb, "request", sensitive);
  }
  return [...sensitive].toSorted();
}

export function collectResponseSensitiveFields(
  method: Method | undefined,
  preparedDoc?: RawOpenApiDocument,
  rawPath?: string,
  verb?: string,
): string[] {
  const seenModels = new Set<Model>();
  const sensitive = new Set<string>();
  if (method) {
    for (const response of [...method.responses, ...method.errors]) {
      for (const content of response.contents) collectSensitiveFieldsFromType(content.type, seenModels, sensitive, "");
    }
  }
  if (preparedDoc && rawPath !== undefined && verb !== undefined) {
    collectOpenApiOperationSensitiveFields(preparedDoc, rawPath, verb, "response", sensitive);
  }
  return [...sensitive].toSorted();
}

export function collectMethodSensitiveFields(
  method: Method | undefined,
  preparedDoc?: RawOpenApiDocument,
  rawPath?: string,
  verb?: string,
): string[] {
  return [...new Set([
    ...collectRequestSensitiveFields(method, preparedDoc, rawPath, verb),
    ...collectResponseSensitiveFields(method, preparedDoc, rawPath, verb),
  ])].toSorted();
}
