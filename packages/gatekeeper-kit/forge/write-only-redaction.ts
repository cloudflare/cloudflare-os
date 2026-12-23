import type { Method } from "@cloudflare/forge";
import { WRITE_ONLY_SECRET_DEFAULTS, type GatekeeperWriteOnlyRedactionSpec } from "../src/policy.ts";
import { parseResponseProjectionPath, type ResponseProjectionSegment } from "../src/policy-l1.ts";
import { isPlainRecord, lookupOpenApiOperation, type RawOpenApiDocument } from "./openapi-prep.ts";
import { formatResponseProjectionPath, isResponsePathCoveredByOmit, parseSensitiveFieldPath } from "./response-projection.ts";
import { collectOpenApiSchemaSensitiveFields, collectRequestSensitiveFields, resolveLocalRef } from "./sensitive-fields.ts";

const SCHEMA_MAP_KEYWORDS = new Set(["properties", "patternProperties", "dependentSchemas", "$defs", "definitions"]);
const ANNOTATION_KEYWORDS = new Set(["default", "example", "examples"]);

/** Finds a `propertyNames` schema that marks the map keys themselves as sensitive. */
function hasSensitivePropertyNames(doc: RawOpenApiDocument, node: unknown, seen: Set<unknown>): boolean {
  if (typeof node !== "object" || node === null || seen.has(node)) return false;
  seen.add(node);
  if (Array.isArray(node)) return node.some((item) => hasSensitivePropertyNames(doc, item, seen));
  const record = node as Record<string, unknown>;
  if (isPlainRecord(record["propertyNames"])) {
    const found = new Set<string>();
    collectOpenApiSchemaSensitiveFields(doc, record["propertyNames"], found, "", new Set());
    if (found.size > 0) return true;
  }
  if (typeof record["$ref"] === "string" && hasSensitivePropertyNames(doc, resolveLocalRef(doc, record["$ref"]), seen)) return true;
  return Object.entries(record).some(([key, child]) => {
    // Keys of these maps are field names, so a field called `default` is a schema
    // to check, while the `default` keyword next to them holds only sample data.
    if (SCHEMA_MAP_KEYWORDS.has(key) && isPlainRecord(child)) return Object.values(child).some((schema) => hasSensitivePropertyNames(doc, schema, seen));
    return !ANNOTATION_KEYWORDS.has(key) && hasSensitivePropertyNames(doc, child, seen);
  });
}

/** Renders a path in the grammar `writeOnlyRedaction.fields` accepts, escaping literal keys. */
const toFieldPath = (path: readonly ResponseProjectionSegment[]): string => path.reduce((out, s) => (s.kind === "array" ? `${out}[]` : `${out}${out ? "." : ""}${s.kind === "wildcard" ? "*" : s.name.replace(/[\\.[\]*\s]/g, "\\$&")}`), "");

const isAcceptedFieldPath = (field: string): boolean => { try { parseResponseProjectionPath(field); return true; } catch { return false; } };

/** The spec a scaffolded write needs, or undefined when nothing is sensitive or no spec could hide it. */
export function scaffoldWriteOnlyRedaction(sensitiveRequestFields: readonly string[]): GatekeeperWriteOnlyRedactionSpec | undefined {
  const paths = sensitiveRequestFields.map((field) => parseSensitiveFieldPath(field));
  if (paths.length === 0 || paths.some((path) => path[0]?.kind !== "prop")) return undefined;
  const fields = paths.map(toFieldPath);
  // Some keys have no accepted spelling, such as one that ends in a space.
  return fields.every(isAcceptedFieldPath) ? { fields, ...WRITE_ONLY_SECRET_DEFAULTS } : undefined;
}

/** Fails the build unless every sensitive request field is covered by a fail-closed redaction spec. */
export function validateWriteOnlyRedaction(opKey: string, spec: GatekeeperWriteOnlyRedactionSpec | undefined, method: Method, docs: readonly (RawOpenApiDocument | undefined)[], rawPath: string, verb: string): void {
  const ctx = `Operation "${opKey}" writeOnlyRedaction`;
  const present = docs.filter((doc): doc is RawOpenApiDocument => doc !== undefined);
  const raw = new Set([...collectRequestSensitiveFields(method, undefined, rawPath, verb), ...present.flatMap((doc) => collectRequestSensitiveFields(undefined, doc, rawPath, verb))]);
  const sensitive = [...raw].toSorted().map((field) => parseSensitiveFieldPath(field));
  // Redaction replaces values, and leak detection compares values. A secret map
  // key would pass both unnoticed, so refuse the schema instead.
  if (present.some((doc) => { const op = lookupOpenApiOperation(doc, opKey, ctx); return isPlainRecord(op) && hasSensitivePropertyNames(doc, [op["requestBody"], op["parameters"], doc.paths?.[rawPath]?.["parameters"]], new Set()); })) {
    throw new Error(`${ctx} cannot protect a request schema whose propertyNames are sensitive.`);
  }
  // The runtime redacts named fields of an object payload. A secret body or a
  // top-level array has no field to name, so no spec could hide it.
  const root = sensitive.find((path) => path[0]?.kind !== "prop");
  if (root) throw new Error(`${ctx} cannot protect sensitive request body "${formatResponseProjectionPath(root)}"; wrap it in a named field.`);
  if (!spec) {
    if (sensitive.length > 0) throw new Error(`Operation "${opKey}" accepts sensitive request fields [${sensitive.map(toFieldPath).join(", ")}] and must declare writeOnlyRedaction.`);
    return;
  }
  for (const flag of ["redactInApprovalCard", "redactInLogsAndErrors", "neverReadBack"] as const) if (spec[flag] !== true) throw new Error(`${ctx}.${flag} must be true.`);
  if (spec.redactedFormat !== "length-only" && spec.redactedFormat !== "constant") throw new Error(`${ctx}.redactedFormat must be "length-only" or "constant".`);
  if (!Array.isArray(spec.fields) || spec.fields.length === 0) throw new Error(`${ctx}.fields must be non-empty.`);
  if (new Set(spec.fields).size !== spec.fields.length) throw new Error(`${ctx}.fields contains a duplicate path.`);
  const patterns = spec.fields.map((field): readonly ResponseProjectionSegment[] => {
    try { return parseResponseProjectionPath(field); } catch (cause) { throw new Error(`${ctx}.fields contains invalid path "${field}".`, { cause }); }
  });
  for (const path of sensitive) if (!patterns.some((pattern) => isResponsePathCoveredByOmit(path, pattern))) throw new Error(`${ctx}.fields must cover sensitive request field "${toFieldPath(path)}".`);
}
