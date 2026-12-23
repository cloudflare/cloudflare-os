/**
 * Forge IR introspection helpers: request media types, compact TypeScript
 * signature rendering, and fail-closed `POLICY_TODO` blank scaffolding.
 */

import { scaffoldWriteOnlyRedaction } from "./write-only-redaction.ts";
import { parse, type Field, type Forge, type Method, type Model, type Type } from "@cloudflare/forge";
import {
  NON_IDEMPOTENT_WRITE_OUTCOME,
  POLICY_TODO,
  type GatekeeperOverlayDocument,
  type OpenApiSchemaTransform,
  type PayloadCodecKind,
} from "../src/policy.ts";
import {
  assertGatekeeperAudience,
  cloneWithInlinedPathItems,
  isOperationAllowedForGatekeeperAudience,
  isPlainRecord,
  mapOpenApiMediaTypeToCodec,
  normalizeMethodKey,
  normalizeOpenApiMediaType,
  prepareOpenApiForForge,
  type CompileWithForgeOptions,
  type RawOpenApiDocument,
} from "./openapi-prep.ts";
import { applySchemaTransformsToOpenApiDocument } from "./openapi-transforms.ts";
import {
  collectMethodSensitiveFields,
  collectRequestSensitiveFields,
  collectResponseSensitiveFields,
} from "./sensitive-fields.ts";

export {
  collectMethodSensitiveFields,
  collectRequestSensitiveFields,
  collectResponseSensitiveFields,
};

export function readRawForgeConfirmation(rec: Record<string, unknown> | undefined): string | undefined {
  const val = rec?.["x-forge-require-confirmation"];
  return typeof val === "string" ? val : val === true ? "" : undefined;
}

export function collectRequestMediaTypes(method: Method): string[] {
  return method.body ? [...new Set(method.body.contents.map((c) => c.mediaType))].toSorted() : [];
}

function isSuccessResponseStatus(status: string): boolean {
  if (status === "2XX" || status === "2xx") return true;
  const code = Number(status);
  return Number.isInteger(code) && code >= 200 && code <= 299;
}

export function collectResponseMediaTypes(method: Method): string[] {
  const mediaTypes = new Set<string>();
  for (const response of method.responses) {
    if (!isSuccessResponseStatus(response.status)) continue;
    for (const content of response.contents.values()) {
      mediaTypes.add(content.mediaType);
    }
  }
  return [...mediaTypes].toSorted();
}

export function extractApiTokenGroups(method: Method, rawOp?: Readonly<Record<string, unknown>>): string[] {
  const raw =
    rawOp !== undefined && Object.hasOwn(rawOp, "x-api-token-group")
      ? rawOp["x-api-token-group"]
      : method.extension("x-api-token-group");
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string") : [];
}

interface CompactTsType {
  readonly text: string;
  readonly isUnion: boolean;
}

function formatCompactTsType(type: Type, seenModels: ReadonlySet<Model> = new Set()): CompactTsType {
  switch (type.kind) {
    case "scalar":
      if (type.scalar === "number" || type.scalar === "boolean" || type.scalar === "null" || type.scalar === "unknown") {
        return { text: type.scalar, isUnion: false };
      }
      return { text: "string", isUnion: false };
    case "enum": {
      const unique = [...new Set(type.values.map((v) => JSON.stringify(v)))];
      return unique.length === 0 ? { text: "unknown", isUnion: false } : { text: unique.join(" | "), isUnion: unique.length > 1 };
    }
    case "array":
      return { text: `Array<${formatCompactTsType(type.elem, seenModels).text}>`, isUnion: false };
    case "object":
      return { text: "Record<string, unknown>", isUnion: false };
    case "model": {
      if (type.model.type.kind === "object") return { text: "Record<string, unknown>", isUnion: false };
      if (seenModels.has(type.model)) return { text: "unknown", isUnion: false };
      const nextSeen = new Set(seenModels);
      nextSeen.add(type.model);
      return formatCompactTsType(type.model.type, nextSeen);
    }
    case "union":
    case "intersection": {
      const unique: CompactTsType[] = [];
      const seen = new Set<string>();
      for (const m of type.members) {
        const rendered = formatCompactTsType(m, seenModels);
        if (!seen.has(rendered.text)) {
          seen.add(rendered.text);
          unique.push(rendered);
        }
      }
      if (type.kind === "union") {
        if (unique.length === 0) return { text: "unknown", isUnion: false };
        return unique.length === 1 ? unique[0]! : { text: unique.map((u) => u.text).join(" | "), isUnion: true };
      }
      const simplified = unique.filter((u) => u.text !== "unknown");
      const effective = simplified.length > 0 ? simplified : unique;
      if (effective.length === 0) return { text: "unknown", isUnion: false };
      if (effective.length === 1) return effective[0]!;
      return { text: effective.map((u) => (u.isUnion ? `(${u.text})` : u.text)).join(" & "), isUnion: false };
    }
    default:
      return { text: "unknown", isUnion: false };
  }
}

function forgeTypeToCompactTs(type: Type): string {
  return formatCompactTsType(type).text;
}

function collectParameterFields(type: Type | undefined, method: Method, seen: Set<Model>, out: Field[]): void {
  if (!type) return;
  if (type.kind === "model") {
    if (seen.has(type.model)) return;
    seen.add(type.model);
    collectParameterFields(type.model.type, method, seen, out);
  } else if (type.kind === "object") {
    for (const field of type.fields) if (method.location(field)) out.push(field);
  } else if (type.kind === "intersection") {
    for (const member of type.members) collectParameterFields(member, method, seen, out);
  }
}

export function selectRequestMediaTypeForCodec(
  mediaTypes: readonly string[],
  opKey: string,
  context: string,
  requestCodec: PayloadCodecKind | undefined,
): string {
  if (mediaTypes.length === 0) throw new Error(`${context}: operation "${opKey}" requestBody has no media types.`);
  if (requestCodec === "none") throw new Error(`${context}: operation "${opKey}" declares requestCodec "none" with a requestBody.`);
  if (requestCodec !== undefined) {
    let matched: string[];
    if (requestCodec === "multipart") {
      matched = mediaTypes.filter((k) => normalizeOpenApiMediaType(k) === "multipart/form-data");
    } else if (requestCodec === "json") {
      const exactJson = mediaTypes.filter((k) => normalizeOpenApiMediaType(k) === "application/json");
      matched = exactJson.length > 0 ? exactJson : mediaTypes.filter((k) => mapOpenApiMediaTypeToCodec(k) === "json");
    } else {
      matched = mediaTypes.filter((k) => mapOpenApiMediaTypeToCodec(k) === requestCodec);
    }
    if (matched.length === 0) {
      throw new Error(`${context}: operation "${opKey}" declares requestCodec "${requestCodec}" but requestBody has no matching media type (available: ${mediaTypes.toSorted().join(", ")}).`);
    }
    if (matched.length > 1) {
      throw new Error(`${context}: operation "${opKey}" declares requestCodec "${requestCodec}" but requestBody has multiple ambiguous media types matching requestCodec "${requestCodec}" (${matched.toSorted().join(", ")}).`);
    }
    return matched[0]!;
  }
  if (mediaTypes.length > 1) {
    throw new Error(`${context}: operation "${opKey}" defines multiple requestBody media types (${mediaTypes.toSorted().join(", ")}) without requestCodec.`);
  }
  return mediaTypes[0]!;
}

const TS_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const OPENAPI_PATH_PARAM_RE = /\{([^}]+)\}/g;

export function isValidTsIdentifier(name: string): boolean {
  return TS_IDENTIFIER_RE.test(name);
}

function formatTsPropertyKey(name: string): string {
  return TS_IDENTIFIER_RE.test(name) ? name : JSON.stringify(name);
}

export function extractMethodPathParams(method: Method): readonly string[] {
  const names: string[] = [];
  const seen = new Set<string>();
  for (const match of method.path.matchAll(OPENAPI_PATH_PARAM_RE)) {
    const name = match[1]?.trim();
    if (name && !seen.has(name)) { seen.add(name); names.push(name); }
  }
  if (method.request) {
    const fields: Field[] = [];
    collectParameterFields(method.request, method, new Set(), fields);
    for (const field of fields) {
      if (method.location(field)?.in === "path" && !seen.has(field.wireName)) {
        seen.add(field.wireName);
        names.push(field.wireName);
      }
    }
  }
  return names;
}

export function renderCompactDtsSignature(
  method: Method,
  methodName: string,
  boundParams: readonly string[],
  opKey: string,
  requestCodec: PayloadCodecKind | undefined,
): string {
  if (!isValidTsIdentifier(methodName)) {
    throw new Error(`Operation "${opKey}" declares invalid methodName ${JSON.stringify(methodName)}.`);
  }
  const bound = new Set(boundParams);
  const parts: string[] = [];
  const pathParts: string[] = [];
  const queryParts: string[] = [];
  let hasRequiredQuery = false;
  const seenPath = new Set<string>();
  const seenQuery = new Set<string>();
  if (method.request) {
    const fields: Field[] = [];
    collectParameterFields(method.request, method, new Set(), fields);
    for (const field of fields) {
      const loc = method.location(field)?.in;
      const opt = field.required ? "" : "?";
      if (loc === "path" && !bound.has(field.wireName) && !seenPath.has(field.wireName)) {
        seenPath.add(field.wireName);
        pathParts.push(`${formatTsPropertyKey(field.wireName)}${opt}: ${forgeTypeToCompactTs(field.type)}`);
      } else if (loc === "query" && !seenQuery.has(field.wireName)) {
        seenQuery.add(field.wireName);
        if (field.required) hasRequiredQuery = true;
        queryParts.push(`${formatTsPropertyKey(field.wireName)}${opt}: ${forgeTypeToCompactTs(field.type)}`);
      }
    }
  }
  if (pathParts.length > 0) parts.push(`pathParams: { ${pathParts.join("; ")} }`);
  if (queryParts.length > 0) parts.push(`query${hasRequiredQuery ? "" : "?"}: { ${queryParts.join("; ")} }`);
  const headerFields = method.headers?.fields ?? [];
  if (headerFields.length > 0) {
    const headerParts = headerFields.map((field) => {
      const headerTs =
        field.type.kind === "enum" && field.type.values.every((v) => typeof v === "string")
          ? forgeTypeToCompactTs(field.type)
          : "string";
      return `${formatTsPropertyKey(field.wireName)}${field.required ? "" : "?"}: ${headerTs}`;
    });
    parts.push(`headers${headerFields.some((f) => f.required) ? "" : "?"}: { ${headerParts.join("; ")} }`);
  }
  if (method.body) {
    const media = selectRequestMediaTypeForCodec(
      method.body.contents.map((c) => c.mediaType),
      opKey,
      `Operation "${opKey}" dtsSignature`,
      requestCodec,
    );
    const mediaCodec = mapOpenApiMediaTypeToCodec(media);
    const selected = method.body.contents.find((c) => c.mediaType === media);
    const bodyTs =
      mediaCodec === "json"
        ? selected ? forgeTypeToCompactTs(selected.type) : "Record<string, unknown>"
        : mediaCodec === "multipart"
          ? "FormData"
          : mediaCodec === "octet-stream"
            ? "Uint8Array | ArrayBuffer"
            : mediaCodec === "text"
              ? "string"
              : "unknown";
    parts.push(`body${method.body.required ? "" : "?"}: ${bodyTs}`);
  } else if (requestCodec !== undefined && requestCodec !== "none") {
    throw new Error(`Operation "${opKey}" declares requestCodec "${requestCodec}" but defines no requestBody.`);
  }
  return `${methodName}(${parts.length > 0 ? `params: { ${parts.join("; ")} }` : ""}): Promise<unknown>`;
}

export function filterMethodsByGatekeeperAudience<T>(
  items: readonly T[],
  getMethod: (item: T) => Method,
  context: string,
  opKey: string,
  allowedAudiences?: readonly string[],
): readonly T[] {
  if (allowedAudiences === undefined) return items;
  const allowed = items.filter((item) =>
    isOperationAllowedForGatekeeperAudience(Object.fromEntries(getMethod(item).extensions), allowedAudiences),
  );
  if (allowed.length === 0) {
    throw new Error(`${context} entry "${opKey}" targets disallowed x-fern-audiences across all @cloudflare/forge emitted aliases.`);
  }
  return allowed;
}

export interface ScaffoldedOperationBlank {
  readonly key: string;
  readonly requiresConfirmation: boolean;
  readonly sensitiveRequestFields: readonly string[];
  readonly sensitiveResponseFields: readonly string[];
  readonly policy: Record<string, unknown>;
}

export interface PreparedOpenApiDocuments {
  readonly originalDoc: RawOpenApiDocument;
  readonly transformedDoc: RawOpenApiDocument;
  readonly hasSchemaTransforms: boolean;
  readonly originalPrepared: RawOpenApiDocument | undefined;
  readonly preparedDoc: RawOpenApiDocument;
}

export function prepareOpenApiWithSchemaTransforms(
  openApiDoc: RawOpenApiDocument,
  options?: {
    readonly schemaTransforms?: readonly OpenApiSchemaTransform[];
    readonly sensitiveSchemas?: readonly string[];
    readonly openApiCollisions?: CompileWithForgeOptions["openApiCollisions"];
    readonly originalDoc?: RawOpenApiDocument;
  },
): PreparedOpenApiDocuments {
  const originalDoc = options?.originalDoc ?? cloneWithInlinedPathItems(openApiDoc);
  const hasSchemaTransforms = Boolean(options?.schemaTransforms && options.schemaTransforms.length > 0);
  const transformedDoc = hasSchemaTransforms
    ? cloneWithInlinedPathItems(applySchemaTransformsToOpenApiDocument(openApiDoc, options!.schemaTransforms!))
    : originalDoc;
  const rawOriginalSchemas =
    isPlainRecord(originalDoc.components) && isPlainRecord(originalDoc.components["schemas"])
      ? originalDoc.components["schemas"]
      : undefined;
  const originalSensitiveSchemas = options?.sensitiveSchemas?.filter(
    (name) => rawOriginalSchemas !== undefined && Object.hasOwn(rawOriginalSchemas, name),
  );
  const originalPrepared = hasSchemaTransforms
    ? prepareOpenApiForForge(originalDoc, {
        ...(options?.openApiCollisions ? { openApiCollisions: options.openApiCollisions } : {}),
        ...(originalSensitiveSchemas && originalSensitiveSchemas.length > 0 ? { sensitiveSchemas: originalSensitiveSchemas } : {}),
      })
    : undefined;
  const preparedDoc = prepareOpenApiForForge(transformedDoc, {
    ...(options?.openApiCollisions ? { openApiCollisions: options.openApiCollisions } : {}),
    ...(options?.sensitiveSchemas ? { sensitiveSchemas: options.sensitiveSchemas } : {}),
  });
  return { originalDoc, transformedDoc, hasSchemaTransforms, originalPrepared, preparedDoc };
}

export function scaffoldPolicyBlanks(
  openApiDoc: RawOpenApiDocument,
  targetOperationKeys: readonly string[],
  existingPolicy?: GatekeeperOverlayDocument,
  options?: Pick<CompileWithForgeOptions, "openApiCollisions" | "allowedFernAudiences">,
): readonly ScaffoldedOperationBlank[] {
  const existingKeys = new Set(
    Object.keys(existingPolicy?.operations ?? {}).map((k) => {
      const sp = k.indexOf(" ");
      return sp > 0 ? normalizeMethodKey(k.slice(0, sp), k.slice(sp + 1)) : k;
    }),
  );
  const parsedTargets: Array<{ verb: string; rawPath: string; opKey: string }> = [];
  for (const rawKey of targetOperationKeys) {
    const sp = rawKey.indexOf(" ");
    if (sp <= 0) throw new Error(`Invalid operation key "${rawKey}"; expected "METHOD /path".`);
    const verb = rawKey.slice(0, sp).toLowerCase();
    const rawPath = rawKey.slice(sp + 1);
    const opKey = normalizeMethodKey(verb, rawPath);
    if (!existingKeys.has(opKey)) parsedTargets.push({ verb, rawPath, opKey });
  }

  const originalDoc = cloneWithInlinedPathItems(openApiDoc);
  const { transformedDoc, originalPrepared, preparedDoc } = prepareOpenApiWithSchemaTransforms(openApiDoc, {
    originalDoc,
    ...(existingPolicy?.schemaTransforms ? { schemaTransforms: existingPolicy.schemaTransforms } : {}),
    ...(existingPolicy?.sensitiveSchemas ? { sensitiveSchemas: existingPolicy.sensitiveSchemas } : {}),
    ...(options?.openApiCollisions ? { openApiCollisions: options.openApiCollisions } : {}),
  });

  const forge: Forge = parse(JSON.stringify(preparedDoc));
  const methodsByKey = new Map<string, Method[]>();
  for (const group of forge.groups) {
    for (const method of group.methods) {
      const k = normalizeMethodKey(method.httpMethod, method.path);
      const list = methodsByKey.get(k) ?? [];
      list.push(method);
      methodsByKey.set(k, list);
    }
  }

  const blanks: ScaffoldedOperationBlank[] = [];
  for (const { verb, rawPath, opKey } of parsedTargets) {
    const rawOp = isPlainRecord(originalDoc.paths?.[rawPath]?.[verb]) ? (originalDoc.paths![rawPath]![verb] as Record<string, unknown>) : undefined;
    const transformedOp = isPlainRecord(transformedDoc.paths?.[rawPath]?.[verb]) ? (transformedDoc.paths![rawPath]![verb] as Record<string, unknown>) : undefined;
    if (!transformedOp) throw new Error(`Operation "${opKey}" not found in OpenAPI document.`);
    if (rawOp) assertGatekeeperAudience(rawOp, "Scaffold target", opKey, options?.allowedFernAudiences);
    if (transformedOp !== rawOp) assertGatekeeperAudience(transformedOp, "Scaffold target", opKey, options?.allowedFernAudiences);
    const matched = methodsByKey.get(opKey);
    if (!matched || matched.length === 0) throw new Error(`Scaffold target "${opKey}" was not emitted by @cloudflare/forge parse().`);

    const allOps = [rawOp, transformedOp].filter((x): x is Record<string, unknown> => x !== undefined);
    const allAliases = allOps.flatMap((op) => (Array.isArray(op["x-forge-aliases"]) ? op["x-forge-aliases"].filter(isPlainRecord) : []));
    const rawConfirmation =
      allOps.map(readRawForgeConfirmation).find((c) => c !== undefined) ??
      allAliases.map(readRawForgeConfirmation).find((c) => c !== undefined);
    const requiresConfirmation = rawConfirmation !== undefined || matched.some((m) => m.confirmation !== undefined);
    const allowedMethods = filterMethodsByGatekeeperAudience(matched, (m) => m, "Scaffold target", opKey, options?.allowedFernAudiences);
    const primary = allowedMethods.find((m) => m.confirmation !== undefined) ?? allowedMethods[0]!;
    const sensitiveRequestFields = [...new Set([
      ...collectRequestSensitiveFields(primary, preparedDoc, rawPath, verb),
      ...(originalPrepared ? collectRequestSensitiveFields(undefined, originalPrepared, rawPath, verb) : []),
    ])].toSorted();
    const sensitiveResponseFields = [...new Set([
      ...collectResponseSensitiveFields(primary, preparedDoc, rawPath, verb),
      ...(originalPrepared ? collectResponseSensitiveFields(undefined, originalPrepared, rawPath, verb) : []),
    ])].toSorted();
    const rawSummary =
      (typeof transformedOp["summary"] === "string" ? transformedOp["summary"] : undefined) ??
      (typeof rawOp?.["summary"] === "string" ? rawOp["summary"] : undefined);
    const forgeName = primary.name.camel();
    const isMutating = verb !== "get";
    const policy: Record<string, unknown> = {
      family: POLICY_TODO,
      slice: POLICY_TODO,
      methodName: isValidTsIdentifier(forgeName) ? forgeName : POLICY_TODO,
      semantics: { access: isMutating || requiresConfirmation ? "write" : "read", dataExposure: POLICY_TODO },
    };
    if (isMutating || requiresConfirmation) {
      policy["actionKind"] = { tag: POLICY_TODO, label: rawSummary ?? POLICY_TODO };
      policy["delivery"] = "await-decision";
      policy["risk"] = { effect: POLICY_TODO, reversibility: POLICY_TODO, blastRadius: POLICY_TODO, costImpact: POLICY_TODO, permissionChange: true };
      policy["autoApprovable"] = false;
      policy["executionOutcome"] = NON_IDEMPOTENT_WRITE_OUTCOME;
      const redaction = scaffoldWriteOnlyRedaction(sensitiveRequestFields);
      if (redaction) policy["writeOnlyRedaction"] = redaction;
    }
    blanks.push({ key: opKey, requiresConfirmation, sensitiveRequestFields, sensitiveResponseFields, policy });
  }
  return blanks;
}
