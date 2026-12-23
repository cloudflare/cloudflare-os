/** Compile-time `responseProjection` validation reusing `forge/sensitive-fields.ts`. */

import type { Method, Model } from "@cloudflare/forge";
import type { GatekeeperOperationExtension, GatekeeperResponseProjectionSpec } from "../src/policy.ts";
import { parseResponseProjectionPath, type ResponseProjectionSegment } from "../src/policy-l1.ts";
import { isPlainRecord, lookupOpenApiOperation, type RawOpenApiDocument } from "./openapi-prep.ts";
import { assertNoUnsupportedDynamicRef, collectOpenApiSchemaSensitiveFields, collectSensitiveFieldsFromType, resolveLocalRef, resolveOpenApiObjectOrRef } from "./sensitive-fields.ts";

const BARE_PROP_RE = /^[A-Za-z_$][A-Za-z0-9_$-]*$/;
const isSuccessStatus = (s: string): boolean => s.toUpperCase() === "2XX" || /^2\d\d$/.test(s);
const isSensitiveNode = (n: Record<string, unknown>): boolean => n["x-forge-sensitive"] === true || n["x-sensitive"] === true;

/** Returns `true` when an OpenAPI media-type key can carry JSON (`application/json`, `+json`, `application/*`, or wildcard). */
export function isJsonCapableMediaType(mediaType: string): boolean {
  const norm = (mediaType.split(";", 1)[0] ?? "").trim().toLowerCase();
  return norm === "application/json" || norm.endsWith("+json") || norm === "application/*" || norm === "*/*";
}

/** Formats structured `ResponseProjectionSegment`s into canonical dot/bracket notation. */
export function formatResponseProjectionPath(segments: readonly ResponseProjectionSegment[]): string {
  let out = "";
  for (const seg of segments) {
    if (seg.kind === "array") out += "[]";
    else if (seg.kind === "wildcard") out = out ? `${out}.*` : "*";
    else {
      const part = BARE_PROP_RE.test(seg.name) ? seg.name : JSON.stringify(seg.name);
      out = out ? `${out}.${part}` : part;
    }
  }
  return out || "<root>";
}

/** Parses a path emitted by the sensitive-field collectors. */
export function parseSensitiveFieldPath(raw: string): ResponseProjectionSegment[] {
  const out: ResponseProjectionSegment[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === ".") { i += 1; continue; }
    if (raw.startsWith("[]", i)) { out.push({ kind: "array" }); i += 2; continue; }
    if (raw[i] === "[") {
      if (raw[i + 1] === '"') {
        let j = i + 2;
        while (j < raw.length && raw[j] !== '"') j += raw[j] === "\\" ? 2 : 1;
        if (j >= raw.length || raw[j] !== '"' || raw[j + 1] !== "]") throw new Error(`Malformed quoted sensitive field path "${raw}".`);
        out.push({ kind: "prop", name: JSON.parse(raw.slice(i + 1, j + 1)) as string });
        i = j + 2;
      } else {
        const close = raw.indexOf("]", i + 1);
        if (close < 0) throw new Error(`Malformed sensitive field path "${raw}".`);
        out.push({ kind: "prop", name: JSON.parse(raw.slice(i + 1, close)) as string });
        i = close + 1;
      }
      continue;
    }
    let j = i;
    while (j < raw.length && raw[j] !== "." && raw[j] !== "[") j += 1;
    const token = raw.slice(i, j);
    out.push(token === "*" ? { kind: "wildcard" } : { kind: "prop", name: token });
    i = j;
  }
  return out;
}

function resolveSuccessResponses(doc: RawOpenApiDocument, opKey: string, context: string): Array<{ status: string; resp: Record<string, unknown> }> {
  const opObj = lookupOpenApiOperation(doc, opKey, context);
  const responses = isPlainRecord(opObj["responses"]) ? opObj["responses"] : undefined;
  if (!responses) return [];
  const hasAll2xx = Object.keys(responses).some((s) => s.toUpperCase() === "2XX");
  const out: Array<{ status: string; resp: Record<string, unknown> }> = [];
  for (const [status, rawResp] of Object.entries(responses)) {
    if (!isSuccessStatus(status) && !(status.toLowerCase() === "default" && !hasAll2xx)) continue;
    const resp = resolveOpenApiObjectOrRef(doc, rawResp);
    if (resp) out.push({ status, resp });
  }
  return out;
}

/** Extracts all 2xx JSON-capable response schemas for an OpenAPI operation. */
export function collectOpenApiSuccessJsonResponseSchemas(openApiDoc: RawOpenApiDocument, opKey: string, context: string): Array<{ readonly status: string; readonly mediaType: string; readonly schema: unknown }> {
  const out: Array<{ readonly status: string; readonly mediaType: string; readonly schema: unknown }> = [];
  for (const { status, resp } of resolveSuccessResponses(openApiDoc, opKey, context)) {
    if (!isPlainRecord(resp["content"])) continue;
    for (const [mediaType, mediaObj] of Object.entries(resp["content"])) {
      if (isJsonCapableMediaType(mediaType) && isPlainRecord(mediaObj) && mediaObj["schema"] !== undefined) out.push({ status, mediaType, schema: mediaObj["schema"] });
    }
  }
  return out;
}

function hasRootResponseSensitivity(doc: RawOpenApiDocument, schema: unknown, seenRefs: ReadonlySet<string> = new Set(), visited: Set<object> = new Set()): boolean {
  if (!isPlainRecord(schema)) return false;
  assertNoUnsupportedDynamicRef(schema);
  if (isSensitiveNode(schema)) return true;
  if (typeof schema["$ref"] === "string" && !seenRefs.has(schema["$ref"])) {
    const next = new Set(seenRefs);
    next.add(schema["$ref"]);
    if (hasRootResponseSensitivity(doc, resolveLocalRef(doc, schema["$ref"]), next, visited)) return true;
  }
  if (visited.has(schema)) return false;
  visited.add(schema);
  return (["allOf", "anyOf", "oneOf"] as const).some((k) => Array.isArray(schema[k]) && schema[k].some((b) => hasRootResponseSensitivity(doc, b, seenRefs, visited)));
}

function hasOpenApiWholeResponseSensitivity(openApiDoc: RawOpenApiDocument, opKey: string, context: string): boolean {
  for (const { resp } of resolveSuccessResponses(openApiDoc, opKey, context)) {
    if (isSensitiveNode(resp)) return true;
    if (!isPlainRecord(resp["content"])) continue;
    for (const mediaObj of Object.values(resp["content"])) {
      if (isPlainRecord(mediaObj) && (isSensitiveNode(mediaObj) || (mediaObj["schema"] !== undefined && hasRootResponseSensitivity(openApiDoc, mediaObj["schema"])))) {
        return true;
      }
    }
  }
  return false;
}

/** Collects all structured sensitive field paths across 2xx JSON-capable responses from Forge IR and OpenAPI. */
export function collectResponseSensitivePaths(method: Method | undefined, openApiDoc: RawOpenApiDocument | undefined, opKey: string, originalDoc?: RawOpenApiDocument): readonly (readonly ResponseProjectionSegment[])[] {
  const seenModels = new Set<Model>();
  const rawPaths = new Set<string>();
  let hasRootSensitive = false;
  if (method) {
    for (const response of method.responses) {
      if (isSuccessStatus(String(response.status))) {
        for (const content of response.contents) collectSensitiveFieldsFromType(content.type, seenModels, rawPaths, "");
      }
    }
  }
  const context = `operation "${opKey}" responseProjection`;
  for (const doc of [openApiDoc, originalDoc]) {
    if (!doc) continue;
    if (hasOpenApiWholeResponseSensitivity(doc, opKey, context)) hasRootSensitive = true;
    for (const { schema } of collectOpenApiSuccessJsonResponseSchemas(doc, opKey, context)) {
      collectOpenApiSchemaSensitiveFields(doc, schema, rawPaths, "", new Set());
    }
  }
  return hasRootSensitive ? [[]] : [...rawPaths].map(parseSensitiveFieldPath);
}

/** Direct `$ref` + `properties`/`items`/`additionalProperties`/`allOf`/`oneOf`/`anyOf` path check (fail-closed). */
function schemaHasPath(doc: RawOpenApiDocument, schema: unknown, segments: readonly ResponseProjectionSegment[], index: number, seenRefs: ReadonlySet<string> = new Set()): boolean {
  if (index >= segments.length) return schema !== false && (schema === true || isPlainRecord(schema));
  if (schema === true) return true;
  if (!isPlainRecord(schema)) return false;
  assertNoUnsupportedDynamicRef(schema);
  if (typeof schema["$ref"] === "string" && !seenRefs.has(schema["$ref"])) {
    const next = new Set(seenRefs);
    next.add(schema["$ref"]);
    if (schemaHasPath(doc, resolveLocalRef(doc, schema["$ref"]), segments, index, next)) return true;
  }
  for (const k of ["allOf", "anyOf", "oneOf"] as const) {
    if (Array.isArray(schema[k]) && schema[k].some((b) => schemaHasPath(doc, b, segments, index, seenRefs))) return true;
  }
  for (const k of ["if", "then", "else"] as const) {
    if (isPlainRecord(schema[k]) && schemaHasPath(doc, schema[k], segments, index, seenRefs)) return true;
  }
  if (isPlainRecord(schema["dependentSchemas"]) && Object.values(schema["dependentSchemas"]).some((s) => schemaHasPath(doc, s, segments, index, seenRefs))) return true;
  const seg = segments[index]!;
  if (seg.kind === "array") {
    for (const k of ["items", "prefixItems", "additionalItems", "unevaluatedItems", "contains"] as const) {
      const val = schema[k];
      const list = Array.isArray(val) ? val : val !== undefined ? [val] : [];
      if (list.some((s) => s !== false && schemaHasPath(doc, s, segments, index + 1))) return true;
    }
    return false;
  }
  const props = isPlainRecord(schema["properties"]) ? schema["properties"] : undefined;
  const pats = isPlainRecord(schema["patternProperties"]) ? schema["patternProperties"] : undefined;
  const extras = [schema["additionalProperties"], schema["unevaluatedProperties"]].filter((v) => v !== undefined && v !== false);
  if (seg.kind === "wildcard") {
    if (props && Object.values(props).some((p) => schemaHasPath(doc, p, segments, index + 1))) return true;
    if (pats && Object.values(pats).some((p) => schemaHasPath(doc, p, segments, index + 1))) return true;
    return extras.some((e) => schemaHasPath(doc, e, segments, index + 1));
  }
  if (props && Object.hasOwn(props, seg.name)) return schemaHasPath(doc, props[seg.name], segments, index + 1);
  if (pats && Object.entries(pats).some(([pat, s]) => { try { return new RegExp(pat, "u").test(seg.name) && schemaHasPath(doc, s, segments, index + 1); } catch { try { return new RegExp(pat).test(seg.name) && schemaHasPath(doc, s, segments, index + 1); } catch { return false; } } })) return true;
  return extras.some((e) => schemaHasPath(doc, e, segments, index + 1));
}

function openApiResponsePathExists(doc: RawOpenApiDocument, opKey: string, segments: readonly ResponseProjectionSegment[]): boolean {
  return collectOpenApiSuccessJsonResponseSchemas(doc, opKey, `operation "${opKey}"`).some(({ schema }) => schemaHasPath(doc, schema, segments, 0));
}

/** Returns `true` when `omitPath` removes or strictly encloses `sensitivePath`. */
export function isResponsePathCoveredByOmit(sensitivePath: readonly ResponseProjectionSegment[], omitPath: readonly ResponseProjectionSegment[]): boolean {
  if (sensitivePath.length === 0 || sensitivePath.length < omitPath.length) return false;
  for (let i = 0; i < omitPath.length; i += 1) {
    const o = omitPath[i]!;
    const s = sensitivePath[i]!;
    if (o.kind === "wildcard") { if (s.kind === "array") return false; }
    else if (o.kind === "array") { if (s.kind !== "array") return false; }
    else if (s.kind !== "prop" || s.name !== o.name) return false;
  }
  return true;
}

/** Validates `responseProjection` against Forge/OpenAPI sensitive paths and 2xx JSON response schemas. */
export function validateResponseProjection(opKey: string, projection: GatekeeperResponseProjectionSpec | undefined, semantics: GatekeeperOperationExtension["semantics"], responseSensitivePaths: readonly (readonly ResponseProjectionSegment[])[], openApiDoc: RawOpenApiDocument, originalDoc?: RawOpenApiDocument): void {
  const isReadOrDynamic = semantics.access === "read" || semantics.access === "dynamic";
  if (projection && !isReadOrDynamic) throw new Error(`Operation "${opKey}" responseProjection is only valid on read or dynamic operations (got "${semantics.access}").`);
  if (isReadOrDynamic && responseSensitivePaths.some((p) => p.length === 0)) {
    throw new Error(`Operation "${opKey}" exposes whole-response Forge-sensitive data ("<root>") that cannot be redacted by responseProjection.omitFields.`);
  }
  if (!projection) {
    if (isReadOrDynamic && responseSensitivePaths.length > 0) {
      throw new Error(`Operation "${opKey}" exposes Forge-sensitive response fields [${responseSensitivePaths.map(formatResponseProjectionPath).toSorted().join(", ")}] and must declare responseProjection.omitFields covering them.`);
    }
    return;
  }
  if (!Array.isArray(projection.omitFields) || projection.omitFields.length === 0) {
    throw new Error(`Operation "${opKey}" responseProjection.omitFields must be non-empty.`);
  }
  const seen = new Set<string>();
  const parsedOmitPaths: (readonly ResponseProjectionSegment[])[] = [];
  for (const fieldPath of projection.omitFields) {
    const trimmed = typeof fieldPath === "string" ? fieldPath.trim() : "";
    if (!trimmed || trimmed !== fieldPath) throw new Error(`Operation "${opKey}" responseProjection.omitFields cannot contain empty or padded paths.`);
    if (seen.has(trimmed)) throw new Error(`Operation "${opKey}" responseProjection.omitFields contains duplicate path "${trimmed}".`);
    seen.add(trimmed);
    let parsed: readonly ResponseProjectionSegment[];
    try { parsed = parseResponseProjectionPath(trimmed); } catch { throw new Error(`Operation "${opKey}" responseProjection.omitFields contains invalid path syntax "${trimmed}".`); }
    const exists = openApiResponsePathExists(openApiDoc, opKey, parsed) || (originalDoc !== undefined && openApiResponsePathExists(originalDoc, opKey, parsed));
    if (!exists) throw new Error(`Operation "${opKey}" responseProjection.omitFields references path "${trimmed}" not found in OpenAPI 2xx JSON-capable response schema.`);
    parsedOmitPaths.push(parsed);
  }
  for (const sensitivePath of responseSensitivePaths) {
    if (sensitivePath.length === 0) throw new Error(`Operation "${opKey}" exposes whole-response Forge-sensitive data ("<root>") that cannot be redacted by responseProjection.omitFields.`);
    if (!parsedOmitPaths.some((omitPath) => isResponsePathCoveredByOmit(sensitivePath, omitPath))) {
      throw new Error(`Operation "${opKey}" responseProjection.omitFields must cover Forge-sensitive response field "${formatResponseProjectionPath(sensitivePath)}".`);
    }
  }
}
