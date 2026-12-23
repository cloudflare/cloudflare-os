/**
 * Compact schema-node helpers for `compileSchemaTransformsToOverlay`.
 * Supports the direct OpenAPI patterns used by policy transforms and fails
 * closed on unsupported composition shapes.
 */

import type { OpenApiSchemaTransform } from "../src/policy.ts";
import { defineOwnJsonProperty, isPlainRecord } from "./openapi-prep.ts";

export function cloneJsonRecord(value: Record<string, unknown>): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

export function normalizeSchemaRef(nameOrRef: string): string {
  return nameOrRef.startsWith("#/components/schemas/")
    ? nameOrRef
    : `#/components/schemas/${nameOrRef}`;
}

export function formatJsonPathMember(key: string): string {
  return /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) ? `.${key}` : `['${key.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}']`;
}

/** Recursively strips `readOnly` markers from an inline schema node. */
export function stripReadOnlyFromSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((item) => stripReadOnlyFromSchemaNode(item));
  if (!isPlainRecord(node)) return node;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(node)) {
    if (key === "readOnly") continue;
    if (key === "properties" && isPlainRecord(val)) {
      const nextProps: Record<string, unknown> = {};
      for (const [propName, propSchema] of Object.entries(val)) {
        defineOwnJsonProperty(nextProps, propName, stripReadOnlyFromSchemaNode(propSchema));
      }
      defineOwnJsonProperty(out, key, nextProps);
    } else if (key === "items" || key === "additionalProperties" || key === "allOf" || key === "oneOf" || key === "anyOf") {
      defineOwnJsonProperty(out, key, stripReadOnlyFromSchemaNode(val));
    } else {
      defineOwnJsonProperty(out, key, val);
    }
  }
  return out;
}

/**
 * Rewrites explicit `discriminator.mapping` entries for replaced `oneOf`
 * variants. Fails closed if a discriminated union has no explicit mapping for
 * a replaced variant.
 */
export function rewriteUnionDiscriminator(
  sourceSchema: string,
  cloned: Record<string, unknown>,
  replacements: ReadonlyMap<string, string>,
): void {
  if (!isPlainRecord(cloned["discriminator"])) return;
  const disc = cloned["discriminator"];
  if (!isPlainRecord(disc["mapping"])) {
    throw new Error(
      `rewriteDiscriminatedUnion on "${sourceSchema}" requires an explicit discriminator.mapping when discriminator is present.`,
    );
  }
  const mapping = disc["mapping"];
  const remapped = new Set<string>();
  for (const [discKey, targetRef] of Object.entries(mapping)) {
    if (typeof targetRef !== "string") continue;
    const normalized = normalizeSchemaRef(targetRef);
    const replacement = replacements.get(normalized);
    if (replacement !== undefined) {
      defineOwnJsonProperty(mapping, discKey, replacement);
      remapped.add(normalized);
    }
  }
  for (const fromRef of replacements.keys()) {
    if (!remapped.has(fromRef)) {
      throw new Error(
        `rewriteDiscriminatedUnion on "${sourceSchema}" did not find replaced variant "${fromRef}" in discriminator.mapping.`,
      );
    }
  }
}

/** Resolves the unique parameter index on `paths[path][method].parameters` matching `(parameterName, in)`. */
export function resolveOperationParameterRemovalIndex(
  doc: Record<string, unknown>,
  transform: Extract<OpenApiSchemaTransform, { readonly kind: "removeOperationParameter" }>,
  resolvePointer: (pointer: string) => unknown,
): number {
  const paths = isPlainRecord(doc["paths"]) ? doc["paths"] : undefined;
  const rawPathItem = paths ? paths[transform.path] : undefined;
  const pathItem = isPlainRecord(rawPathItem) ? rawPathItem : undefined;
  const refPathItem = pathItem && typeof pathItem["$ref"] === "string" ? resolvePointer(pathItem["$ref"]) : undefined;
  const matchesParam = (raw: unknown): boolean => {
    const param = isPlainRecord(raw) && typeof raw["$ref"] === "string" ? resolvePointer(raw["$ref"]) : raw;
    return isPlainRecord(param) && param["name"] === transform.parameterName && (transform.parameterIn === undefined || param["in"] === transform.parameterIn);
  };
  for (const pi of [pathItem, isPlainRecord(refPathItem) ? refPathItem : undefined]) {
    if (pi && Array.isArray(pi["parameters"]) && pi["parameters"].some(matchesParam)) {
      throw new Error(`removeOperationParameter "${transform.parameterName}" on "${transform.method.toUpperCase()} ${transform.path}" matches shared path-item parameter.`);
    }
  }
  const rawOp = pathItem ? pathItem[transform.method] : undefined;
  const op = isPlainRecord(rawOp) ? rawOp : undefined;
  if (!op || !Array.isArray(op["parameters"])) {
    throw new Error(`removeOperationParameter "${transform.parameterName}" could not find parameters array on "${transform.method.toUpperCase()} ${transform.path}".`);
  }
  const matches: number[] = [];
  for (let i = 0; i < op["parameters"].length; i++) {
    if (matchesParam(op["parameters"][i])) matches.push(i);
  }
  if (matches.length === 0) {
    throw new Error(`removeOperationParameter "${transform.parameterName}" on "${transform.method.toUpperCase()} ${transform.path}" was not found.`);
  }
  if (matches.length > 1) {
    throw new Error(`removeOperationParameter "${transform.parameterName}" on "${transform.method.toUpperCase()} ${transform.path}" matched ${matches.length} parameters; specify parameterIn.`);
  }
  return matches[0]!;
}
