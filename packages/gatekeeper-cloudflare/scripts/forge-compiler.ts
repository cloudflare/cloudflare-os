/**
 * Vendor-agnostic build-time `@cloudflare/forge` + `x-gatekeeper` OpenAPI
 * overlay compiler and ASCII-safe catalog code generator.
 *
 * Lives strictly under `packages/gatekeeper-cloudflare/scripts/*` so `@cloudflare/forge`'s
 * Rust/Wasm parser runs only in Node build/test tasks and never enters deployed
 * Gatekeeper Worker bundles.
 */

import {
  parse,
  type Field,
  type Forge,
  type Method,
  type Model,
  type Type,
} from "@cloudflare/forge";
import {
  NON_IDEMPOTENT_WRITE_OUTCOME,
  POLICY_TODO,
  type CompiledActionPolicy,
  type CompiledForgeCatalog,
  type CompiledFullReplaceFieldRule,
  type CompiledFullReplaceProjection,
  type CompiledOperationMetadata,
  type GatekeeperActionVariantSpec,
  type GatekeeperBlobTransportSpec,
  type GatekeeperConfinementSpec,
  type GatekeeperExecutionOutcomeSpec,
  type GatekeeperFullReplaceProjectionSource,
  type GatekeeperOperationExtension,
  type GatekeeperOverlayDocument,
  type GatekeeperResponseProjectionSpec,
  type GatekeeperStateMapping,
  type GatekeeperVerifiedSpecOmission,
  type GatekeeperWriteOnlyRedactionSpec,
  type MetadataActionPolicyHints,
  type PayloadCodecKind,
  type ResourceUrlParamSpec,
  type SliceMetadataInput,
  type SliceMetadataSpec,
} from "../src/metadata/overlay-policy.ts";
import {
  isSensitivePathCoveredByRedactionPattern,
  parseRedactionPathPattern,
  type RedactionPathSegment,
} from "../src/metadata/redaction-path.ts";

const HTTP_VERBS = new Set(["get", "post", "put", "patch", "delete", "head", "options"]);

const FAIL_CLOSED_POLICY_HINTS: MetadataActionPolicyHints = {
  effect: "destructive",
  reversibility: "irreversible",
  blastRadius: "account",
  costImpact: "dynamic",
  permissionChange: true,
  dataExposure: "public",
};

/** Minimal structural shape of an OpenAPI 3.x document accepted by the overlay compiler. */
export interface RawOpenApiDocument {
  openapi?: string;
  info?: Record<string, unknown>;
  paths?: Record<string, Record<string, unknown>>;
  [key: string]: unknown;
}

/** Options controlling `injectGatekeeperExtensions` and `compileWithForge`. */
export interface CompileWithForgeOptions {
  readonly forgePackageVersion?: string;
  /**
   * Optional upstream `[path, httpVerbLower]` entries with duplicate operation
   * names that fail Forge's strict uniqueness check and should be marked
   * `x-forge-skip: true` when not referenced by the overlay.
   */
  readonly openApiCollisions?: readonly (readonly [path: string, methodLower: string])[];
  /** Optional source URL of the OpenAPI specification compiled into provenance. */
  readonly openApiUrl?: string;
  /** Optional SHA-256 hex digest of the OpenAPI specification compiled into provenance. */
  readonly openApiSha256?: string;
  /** Optional SHA-256 hex digest of the Gatekeeper policy overlay compiled into provenance. */
  readonly overlaySha256?: string;
}

/** Options controlling `renderCompiledCatalogModule`. */
export interface RenderCompiledCatalogOptions {
  /** Regeneration command shown in the generated `DO NOT EDIT` header. */
  readonly regenerateCommand?: string;
  /** Import specifier for catalog schema types (defaults to `"../overlay-policy"`). */
  readonly schemaImportPath?: string;
  /** Exported constant identifier for provenance metadata (defaults to `"FORGE_PROVENANCE"`). */
  readonly provenanceExportName?: string;
  /** Exported constant identifier for slice metadata (defaults to `"GATEKEEPER_SLICES"`). */
  readonly slicesExportName?: string;
  /** Exported constant identifier for operation metadata (defaults to `"GATEKEEPER_OPERATIONS"`). */
  readonly operationsExportName?: string;
  /** Exported constant identifier for action policies (defaults to `"GATEKEEPER_ACTIONS"`). */
  readonly actionsExportName?: string;
}

function normalizeMethodKey(httpMethod: string, path: string): string {
  return `${httpMethod.toUpperCase()} ${path}`;
}

type SensitivePathSegment =
  | { readonly kind: "prop"; readonly name: string }
  | { readonly kind: "array" }
  | { readonly kind: "wildcard" };

function formatSensitivePath(segments: readonly SensitivePathSegment[]): string {
  if (segments.length === 0) return "<root>";
  let out = "";
  for (const seg of segments) {
    if (seg.kind === "array") {
      out += "[]";
    } else if (seg.kind === "wildcard") {
      out += out ? ".*" : "*";
    } else if (/[.[\]*"'\s]/.test(seg.name)) {
      out += `[${JSON.stringify(seg.name)}]`;
    } else {
      out += out ? `.${seg.name}` : seg.name;
    }
  }
  return out;
}

function sensitivePathKey(segments: readonly SensitivePathSegment[]): string {
  return JSON.stringify(segments);
}

function collectSensitivePathsFromType(
  type: Type | undefined,
  seenModels: ReadonlySet<Model>,
  out: Map<string, readonly SensitivePathSegment[]>,
  prefix: readonly SensitivePathSegment[] = [],
  checkCycleSensitivity = true,
): void {
  if (!type) return;
  switch (type.kind) {
    case "model": {
      const model = type.model;
      if (seenModels.has(model)) {
        if (checkCycleSensitivity) {
          const sub = new Map<string, readonly SensitivePathSegment[]>();
          collectSensitivePathsFromType(model.type, new Set([model]), sub, [], false);
          if (sub.size > 0) out.set(sensitivePathKey(prefix), prefix);
        }
        return;
      }
      const nextSeen = new Set(seenModels);
      nextSeen.add(model);
      collectSensitivePathsFromType(model.type, nextSeen, out, prefix, checkCycleSensitivity);
      break;
    }
    case "array":
      collectSensitivePathsFromType(
        type.elem,
        seenModels,
        out,
        [...prefix, { kind: "array" }],
        checkCycleSensitivity,
      );
      break;
    case "object":
      for (const field of type.fields) {
        const fieldPath: readonly SensitivePathSegment[] = [
          ...prefix,
          { kind: "prop", name: field.wireName },
        ];
        if (field.sensitive) {
          out.set(sensitivePathKey(fieldPath), fieldPath);
        }
        collectSensitivePathsFromType(
          field.type,
          seenModels,
          out,
          fieldPath,
          checkCycleSensitivity,
        );
      }
      if (type.extra) {
        collectSensitivePathsFromType(
          type.extra,
          seenModels,
          out,
          [...prefix, { kind: "wildcard" }],
          checkCycleSensitivity,
        );
      }
      break;
    case "union":
    case "intersection":
      for (const member of type.members) {
        collectSensitivePathsFromType(member, seenModels, out, prefix, checkCycleSensitivity);
      }
      break;
    default:
      break;
  }
}

function collectOpenApiRequestSensitivePaths(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  out: Map<string, readonly SensitivePathSegment[]>,
): void {
  const spaceIdx = opKey.indexOf(" ");
  if (spaceIdx <= 0) return;
  const verb = opKey.slice(0, spaceIdx).toLowerCase();
  const path = opKey.slice(spaceIdx + 1);
  const pathItem = openApiDoc.paths?.[path];
  const opObj = isPlainRecord(pathItem) ? pathItem[verb] : undefined;
  if (!isPlainRecord(opObj)) return;

  const context = `Operation "${opKey}" writeOnlyRedaction`;
  const rawParams: unknown[] = [
    ...(isPlainRecord(pathItem) && Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(opObj.parameters) ? opObj.parameters : []),
  ];
  for (const rawParam of rawParams) {
    const param =
      isPlainRecord(rawParam) && typeof rawParam.$ref === "string"
        ? resolveOpenApiJsonPointer(openApiDoc, rawParam.$ref, context)
        : rawParam;
    if (!isPlainRecord(param)) continue;
    const paramName =
      typeof param.name === "string" && param.name.length > 0 ? param.name : undefined;
    const prefix: readonly SensitivePathSegment[] = paramName
      ? [{ kind: "prop", name: paramName }]
      : [];
    if (param["x-forge-sensitive"] === true) {
      out.set(sensitivePathKey(prefix), prefix);
    }
    if (param.schema !== undefined) {
      collectOpenApiSchemaSensitivePaths(
        openApiDoc,
        param.schema,
        `${context} parameter "${paramName ?? "<unnamed>"}"`,
        out,
        prefix,
      );
    }
    if (isPlainRecord(param.content)) {
      for (const [mediaType, mediaObj] of Object.entries(param.content)) {
        if (isPlainRecord(mediaObj) && mediaObj.schema !== undefined) {
          collectOpenApiSchemaSensitivePaths(
            openApiDoc,
            mediaObj.schema,
            `${context} parameter "${paramName ?? "<unnamed>"}" (${mediaType})`,
            out,
            prefix,
          );
        }
      }
    }
  }

  const rawReqBody = opObj.requestBody;
  const reqBody =
    isPlainRecord(rawReqBody) && typeof rawReqBody.$ref === "string"
      ? resolveOpenApiJsonPointer(openApiDoc, rawReqBody.$ref, context)
      : rawReqBody;
  if (isPlainRecord(reqBody) && isPlainRecord(reqBody.content)) {
    for (const [mediaType, mediaObj] of Object.entries(reqBody.content)) {
      if (isPlainRecord(mediaObj) && mediaObj.schema !== undefined) {
        collectOpenApiSchemaSensitivePaths(
          openApiDoc,
          mediaObj.schema,
          `${context} requestBody (${mediaType})`,
          out,
        );
      }
    }
  }
}

function collectRequestSensitivePaths(
  method: Method,
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): (readonly SensitivePathSegment[])[] {
  const seenModels = new Set<Model>();
  const sensitive = new Map<string, readonly SensitivePathSegment[]>();
  if (method.request) {
    collectSensitivePathsFromType(method.request, seenModels, sensitive);
  }
  if (method.headers) {
    collectSensitivePathsFromType(method.headers, seenModels, sensitive);
  }
  if (method.body) {
    for (const content of method.body.contents) {
      collectSensitivePathsFromType(content.type, seenModels, sensitive);
    }
  }
  collectOpenApiRequestSensitivePaths(openApiDoc, opKey, sensitive);
  return [...sensitive.values()].toSorted((a, b) =>
    formatSensitivePath(a).localeCompare(formatSensitivePath(b)),
  );
}

function collectOpenApiSchemaSensitivePaths(
  openApiDoc: RawOpenApiDocument,
  rawSchema: unknown,
  context: string,
  out: Map<string, readonly SensitivePathSegment[]>,
  prefix: readonly SensitivePathSegment[] = [],
  seenRefs: ReadonlySet<string> = new Set(),
  checkCycleSensitivity = true,
): void {
  if (!isPlainRecord(rawSchema)) return;

  if (rawSchema["x-forge-sensitive"] === true) {
    out.set(sensitivePathKey(prefix), prefix);
  }

  const walk = (child: unknown, nextPrefix: readonly SensitivePathSegment[]) =>
    collectOpenApiSchemaSensitivePaths(openApiDoc, child, context, out, nextPrefix, seenRefs, checkCycleSensitivity);
  const markIfSubtreeSensitive = (target: unknown, subCtx: string, subSeen: ReadonlySet<string>, subCheckCycle: boolean) => {
    const sub = new Map<string, readonly SensitivePathSegment[]>();
    collectOpenApiSchemaSensitivePaths(openApiDoc, target, subCtx, sub, [], subSeen, subCheckCycle);
    if (sub.size > 0) out.set(sensitivePathKey(prefix), prefix);
  };

  if (typeof rawSchema.$ref === "string") {
    const ref = rawSchema.$ref;
    const target = resolveOpenApiJsonPointer(openApiDoc, ref, context);
    if (!seenRefs.has(ref)) {
      collectOpenApiSchemaSensitivePaths(openApiDoc, target, `${context} -> ${ref}`, out, prefix, new Set([...seenRefs, ref]), checkCycleSensitivity);
    } else if (checkCycleSensitivity) {
      markIfSubtreeSensitive(target, `${context} -> ${ref}`, new Set([ref]), false);
    }
  }

  for (const compositeKey of ["allOf", "anyOf", "oneOf"] as const) {
    const branches = rawSchema[compositeKey];
    if (Array.isArray(branches)) for (const branch of branches) walk(branch, prefix);
  }
  for (const condKey of ["if", "then", "else"] as const) {
    if (isPlainRecord(rawSchema[condKey])) walk(rawSchema[condKey], prefix);
  }
  if (isPlainRecord(rawSchema.dependentSchemas)) {
    for (const depSchema of Object.values(rawSchema.dependentSchemas)) walk(depSchema, prefix);
  }
  for (const opaqueKey of ["not", "contentSchema", "propertyNames"] as const) {
    if (isPlainRecord(rawSchema[opaqueKey])) markIfSubtreeSensitive(rawSchema[opaqueKey], context, seenRefs, checkCycleSensitivity);
  }
  if (isPlainRecord(rawSchema.properties)) {
    for (const [propName, propSchema] of Object.entries(rawSchema.properties)) walk(propSchema, [...prefix, { kind: "prop", name: propName }]);
  }

  const arrayPrefix: readonly SensitivePathSegment[] = [...prefix, { kind: "array" }];
  for (const list of [rawSchema.items, rawSchema.prefixItems]) {
    if (Array.isArray(list)) for (const itemSchema of list) walk(itemSchema, arrayPrefix);
    else if (isPlainRecord(list)) walk(list, arrayPrefix);
  }
  for (const arrKey of ["contains", "unevaluatedItems"] as const) {
    if (isPlainRecord(rawSchema[arrKey])) walk(rawSchema[arrKey], arrayPrefix);
  }

  const wildcardPrefix: readonly SensitivePathSegment[] = [...prefix, { kind: "wildcard" }];
  for (const wildKey of ["additionalProperties", "unevaluatedProperties"] as const) {
    if (isPlainRecord(rawSchema[wildKey])) walk(rawSchema[wildKey], wildcardPrefix);
  }
  if (isPlainRecord(rawSchema.patternProperties)) {
    for (const patternSchema of Object.values(rawSchema.patternProperties)) walk(patternSchema, wildcardPrefix);
  }

}

function collectOpenApiSuccessJsonResponseSchemas(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  context: string,
): Array<{ readonly status: string; readonly mediaType: string; readonly schema: unknown }> {
  const opObj = lookupOpenApiOperation(openApiDoc, opKey, context);
  const responses = isPlainRecord(opObj.responses) ? opObj.responses : undefined;
  if (!responses) return [];
  const has2xxRange = Object.keys(responses).some((s) => s.toUpperCase() === "2XX");
  const out: Array<{ readonly status: string; readonly mediaType: string; readonly schema: unknown }> = [];
  for (const [status, rawResp] of Object.entries(responses)) {
    const isDefaultSuccess = !has2xxRange && status.toLowerCase() === "default";
    if (!isSuccessResponseStatus(status) && !isDefaultSuccess) continue;
    const respObj =
      isPlainRecord(rawResp) && typeof rawResp.$ref === "string"
        ? resolveOpenApiJsonPointer(openApiDoc, rawResp.$ref, `${context} response ${status}`)
        : rawResp;
    if (!isPlainRecord(respObj) || !isPlainRecord(respObj.content)) continue;
    for (const [mediaType, mediaObj] of Object.entries(respObj.content)) {
      const normalized = normalizeOpenApiMediaType(mediaType);
      if (normalized !== "application/json" && !normalized.endsWith("+json")) continue;
      if (!isPlainRecord(mediaObj) || mediaObj.schema === undefined) continue;
      out.push({ status, mediaType: normalized, schema: mediaObj.schema });
    }
  }
  return out;
}

function collectOpenApiResponseSensitivePaths(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  out: Map<string, readonly SensitivePathSegment[]>,
): void {
  for (const { status, mediaType, schema } of collectOpenApiSuccessJsonResponseSchemas(
    openApiDoc,
    opKey,
    `Operation "${opKey}" responseProjection`,
  )) {
    collectOpenApiSchemaSensitivePaths(
      openApiDoc,
      schema,
      `Operation "${opKey}" ${status} ${mediaType}`,
      out,
    );
  }
}

function collectResponseSensitivePaths(
  method: Method,
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): readonly (readonly SensitivePathSegment[])[] {
  const seenModels = new Set<Model>();
  const sensitive = new Map<string, readonly SensitivePathSegment[]>();
  for (const response of method.responses) {
    if (!isSuccessResponseStatus(response.status)) continue;
    for (const content of response.contents) {
      collectSensitivePathsFromType(content.type, seenModels, sensitive);
    }
  }
  collectOpenApiResponseSensitivePaths(openApiDoc, opKey, sensitive);
  return [...sensitive.values()];
}

function collectMethodSensitiveFields(
  method: Method,
  openApiDoc?: RawOpenApiDocument,
  opKey?: string,
): string[] {
  const seenModels = new Set<Model>();
  const sensitive = new Map<string, readonly SensitivePathSegment[]>();
  if (method.request) {
    collectSensitivePathsFromType(method.request, seenModels, sensitive);
  }
  if (method.headers) {
    collectSensitivePathsFromType(method.headers, seenModels, sensitive);
  }
  if (method.body) {
    for (const content of method.body.contents) {
      collectSensitivePathsFromType(content.type, seenModels, sensitive);
    }
  }
  for (const response of [...method.responses, ...method.errors]) {
    for (const content of response.contents) {
      collectSensitivePathsFromType(content.type, seenModels, sensitive);
    }
  }
  if (openApiDoc && opKey) {
    collectOpenApiRequestSensitivePaths(openApiDoc, opKey, sensitive);
    collectOpenApiResponseSensitivePaths(openApiDoc, opKey, sensitive);
  }
  return [...new Set([...sensitive.values()].map(formatSensitivePath))].toSorted();
}

function collectRequestMediaTypes(method: Method): string[] {
  if (!method.body) return [];
  return [...new Set(method.body.contents.map((c) => c.mediaType))].toSorted();
}

function isSuccessResponseStatus(status: string): boolean {
  if (status === "2XX" || status === "2xx") return true;
  const code = Number(status);
  return Number.isInteger(code) && code >= 200 && code <= 299;
}

function collectResponseMediaTypes(method: Method): string[] {
  const mediaTypes = new Set<string>();
  for (const response of method.responses) {
    if (!isSuccessResponseStatus(response.status)) continue;
    for (const content of response.contents) {
      mediaTypes.add(normalizeOpenApiMediaType(content.mediaType));
    }
  }
  return [...mediaTypes].toSorted();
}

function forgeTypeToCompactTs(type: Type, seenModels: ReadonlySet<Model> = new Set()): string {
  switch (type.kind) {
    case "scalar":
      if (type.scalar === "number") return "number";
      if (type.scalar === "boolean") return "boolean";
      if (type.scalar === "null") return "null";
      if (type.scalar === "unknown") return "unknown";
      return "string";
    case "enum":
      return type.values.map((v) => JSON.stringify(v)).join(" | ");
    case "array":
      return `Array<${forgeTypeToCompactTs(type.elem, seenModels)}>`;
    case "object":
      return "Record<string, unknown>";
    case "model": {
      if (seenModels.has(type.model)) return "Record<string, unknown>";
      const nextSeen = new Set(seenModels);
      nextSeen.add(type.model);
      if (type.model.type.kind === "object" || type.model.type.kind === "intersection") {
        return "Record<string, unknown>";
      }
      return forgeTypeToCompactTs(type.model.type, nextSeen);
    }
    case "union":
      return type.members.map((m) => forgeTypeToCompactTs(m, seenModels)).join(" | ");
    case "intersection":
      return "Record<string, unknown>";
    default:
      return "unknown";
  }
}

function collectParameterFields(
  type: Type | undefined,
  method: Method,
  seenModels: Set<Model>,
  out: Field[],
): void {
  if (!type) return;
  switch (type.kind) {
    case "model":
      if (seenModels.has(type.model)) return;
      seenModels.add(type.model);
      collectParameterFields(type.model.type, method, seenModels, out);
      break;
    case "object":
      for (const field of type.fields) {
        if (method.location(field)) {
          out.push(field);
        }
      }
      break;
    case "intersection":
      for (const member of type.members) {
        collectParameterFields(member, method, seenModels, out);
      }
      break;
    default:
      break;
  }
}

function normalizeOpenApiMediaType(rawMediaType: string): string {
  return (rawMediaType.split(";")[0] ?? "").trim().toLowerCase();
}

function isJsonMediaType(rawMediaType: string): boolean {
  const norm = normalizeOpenApiMediaType(rawMediaType);
  return norm === "application/json" || (norm.startsWith("application/") && norm.endsWith("+json"));
}

function selectRequestMediaTypeForCodec(
  mediaTypes: readonly string[],
  opKey: string,
  context: string,
  requestCodec: PayloadCodecKind | undefined,
): string {
  if (mediaTypes.length === 0) {
    throw new Error(`${context}: operation "${opKey}" requestBody has no media types.`);
  }
  if (requestCodec === "none") {
    throw new Error(
      `${context}: operation "${opKey}" declares requestCodec "none" and cannot accept a requestBody.`,
    );
  }
  if (requestCodec !== undefined) {
    const exactMatch = (expected: string): string[] =>
      mediaTypes.filter((k) => normalizeOpenApiMediaType(k) === expected);
    let matched: string[] = [];
    if (requestCodec === "multipart") {
      matched = exactMatch("multipart/form-data");
    } else if (requestCodec === "json") {
      const exactJson = exactMatch("application/json");
      matched = exactJson.length > 0 ? exactJson : mediaTypes.filter((k) => isJsonMediaType(k));
    } else if (requestCodec === "octet-stream") {
      matched = exactMatch("application/octet-stream");
    } else if (requestCodec === "text") {
      const exactText = exactMatch("text/plain");
      matched =
        exactText.length > 0
          ? exactText
          : mediaTypes.filter((k) => normalizeOpenApiMediaType(k).startsWith("text/"));
    }
    if (matched.length === 0) {
      throw new Error(
        `${context}: operation "${opKey}" declares requestCodec "${requestCodec}" but requestBody has no matching media type (available: ${mediaTypes.toSorted().join(", ")}).`,
      );
    }
    if (matched.length > 1) {
      throw new Error(
        `${context}: operation "${opKey}" requestBody has multiple ambiguous media types matching requestCodec "${requestCodec}" (${matched.toSorted().join(", ")}).`,
      );
    }
    return matched[0]!;
  }
  if (mediaTypes.length > 1) {
    throw new Error(
      `${context}: operation "${opKey}" defines multiple requestBody media types (${mediaTypes.toSorted().join(", ")}) without a declared requestCodec.`,
    );
  }
  return mediaTypes[0]!;
}

function renderCompactDtsSignature(
  method: Method,
  methodName: string,
  boundParams: readonly string[],
  opKey: string,
  requestCodec: PayloadCodecKind | undefined,
): string {
  const bound = new Set(boundParams);
  const parts: string[] = [];
  const seenParamNames = new Set<string>();
  if (method.request) {
    const fields: Field[] = [];
    collectParameterFields(method.request, method, new Set<Model>(), fields);
    for (const field of fields) {
      if (bound.has(field.wireName) || seenParamNames.has(field.wireName)) continue;
      seenParamNames.add(field.wireName);
      const opt = field.required ? "" : "?";
      parts.push(`${field.wireName}${opt}: ${forgeTypeToCompactTs(field.type)}`);
    }
  }
  if (method.body) {
    const opt = method.body.required ? "" : "?";
    const contentMediaTypes = method.body.contents.map((c) => c.mediaType);
    let media: string;
    if (contentMediaTypes.length > 0) {
      media = selectRequestMediaTypeForCodec(
        contentMediaTypes,
        opKey,
        `Operation "${opKey}" dtsSignature`,
        requestCodec,
      );
    } else if (requestCodec === "none") {
      throw new Error(
        `Operation "${opKey}" dtsSignature: declares requestCodec "none" on an operation with a request body.`,
      );
    } else if (requestCodec === "multipart") {
      media = "multipart/form-data";
    } else if (requestCodec === "octet-stream") {
      media = "application/octet-stream";
    } else if (requestCodec === "text") {
      media = "text/plain";
    } else {
      media = "application/json";
    }
    const bodyTs = isJsonMediaType(media) ? "Record<string, unknown>" : "string";
    parts.push(`body${opt}: ${bodyTs}`);
  }
  const paramSig = parts.length > 0 ? `params: { ${parts.join("; ")} }` : "";
  return `${methodName}(${paramSig}): Promise<unknown>`;
}

function extractApiTokenGroups(method: Method): string[] {
  const raw = method.extension("x-api-token-group");
  if (!Array.isArray(raw)) return [];
  return raw.filter((x): x is string => typeof x === "string");
}

function normalizePolicyHints(
  raw: MetadataActionPolicyHints | undefined,
): MetadataActionPolicyHints {
  if (!raw) return FAIL_CLOSED_POLICY_HINTS;
  return {
    effect: raw.effect,
    reversibility: raw.reversibility,
    blastRadius: raw.blastRadius,
    costImpact: raw.costImpact,
    permissionChange: raw.permissionChange ?? false,
    dataExposure: raw.dataExposure ?? "none",
  };
}

function mergeStateMapping(
  base: GatekeeperStateMapping | undefined,
  override: GatekeeperStateMapping | undefined,
): GatekeeperStateMapping | undefined {
  if (!base && !override) return undefined;
  const merged: GatekeeperStateMapping = {
    ...(base?.fetch ? { fetch: [...base.fetch] } : {}),
    ...(override?.fetch ? { fetch: [...override.fetch] } : {}),
    ...(base?.patch !== undefined ? { patch: base.patch } : {}),
    ...(override?.patch !== undefined ? { patch: override.patch } : {}),
    ...(base?.provisionalId ? { provisionalId: { ...base.provisionalId } } : {}),
    ...(override?.provisionalId ? { provisionalId: { ...override.provisionalId } } : {}),
    ...(base?.dependsOn ? { dependsOn: [...base.dependsOn] } : {}),
    ...(override?.dependsOn ? { dependsOn: [...override.dependsOn] } : {}),
    ...(base?.staleDiffGuard !== undefined ? { staleDiffGuard: base.staleDiffGuard } : {}),
    ...(override?.staleDiffGuard !== undefined ? { staleDiffGuard: override.staleDiffGuard } : {}),
    ...(base?.fullReplace ? { fullReplace: base.fullReplace } : {}),
    ...(override?.fullReplace ? { fullReplace: override.fullReplace } : {}),
    ...(base?.fullReplaceProjection && !override?.fullReplace
      ? { fullReplaceProjection: base.fullReplaceProjection }
      : {}),
    ...(override?.fullReplaceProjection
      ? { fullReplaceProjection: override.fullReplaceProjection }
      : {}),
  };
  return Object.keys(merged).length > 0 ? merged : undefined;
}

interface DereferencedOpenApiSchema {
  readonly type?: string;
  readonly possibleTypes?: readonly string[];
  readonly enumValues?: readonly unknown[];
  readonly items?: DereferencedOpenApiSchema;
  readonly extraItemSchemas?: readonly DereferencedOpenApiSchema[];
  readonly properties: Record<string, unknown>;
  readonly dereferencedProperties?: Readonly<Record<string, DereferencedOpenApiSchema>>;
  readonly required: readonly string[];
  readonly readOnly: boolean;
  readonly writeOnly: boolean;
  readonly additionalProperties?: unknown;
  readonly extraWildcardSchemas?: readonly unknown[];
  readonly minLength?: number;
  readonly uniqueItems?: boolean;
  readonly collectionType?: string;
  readonly variants?: readonly DereferencedOpenApiSchema[];
  readonly oneOfGroups?: readonly (readonly DereferencedOpenApiSchema[])[];
  readonly unsatisfiableReason?: string;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveOpenApiJsonPointerValue(
  openApiDoc: RawOpenApiDocument,
  ref: string,
  context: string,
): unknown {
  if (!ref.startsWith("#/")) {
    throw new Error(`${context}: unsupported non-local OpenAPI $ref "${ref}".`);
  }
  const segments = ref
    .slice(2)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
  let current: unknown = openApiDoc;
  for (const segment of segments) {
    if (!isPlainRecord(current) || !(segment in current)) {
      throw new Error(`${context}: OpenAPI $ref "${ref}" could not be resolved.`);
    }
    current = current[segment];
  }
  return current;
}

function resolveOpenApiJsonPointer(
  openApiDoc: RawOpenApiDocument,
  ref: string,
  context: string,
): Record<string, unknown> {
  const resolved = resolveOpenApiJsonPointerValue(openApiDoc, ref, context);
  if (!isPlainRecord(resolved)) {
    throw new Error(`${context}: OpenAPI $ref "${ref}" did not resolve to a schema object.`);
  }
  return resolved;
}

function extractBaseTypes(rawSchema: Record<string, unknown>): string[] {
  const types = new Set<string>();
  if (typeof rawSchema.type === "string") {
    types.add(rawSchema.type);
  } else if (Array.isArray(rawSchema.type)) {
    for (const item of rawSchema.type) {
      if (typeof item === "string") types.add(item);
    }
  }
  if (rawSchema.nullable === true && types.size > 0) {
    types.add("null");
  }
  return [...types].toSorted();
}

function mergeDereferencedSchemas(
  parts: readonly DereferencedOpenApiSchema[],
): DereferencedOpenApiSchema {
  const properties: Record<string, unknown> = {};
  const required = new Set<string>();
  let type: string | undefined;
  let possibleTypes: readonly string[] | undefined;
  let enumValues: readonly unknown[] | undefined;
  let items: DereferencedOpenApiSchema | undefined;
  const extraItemSchemas: DereferencedOpenApiSchema[] = [];
  let readOnly = false;
  let writeOnly = false;
  let additionalProperties: unknown;
  const extraWildcardSchemas: unknown[] = [];
  let minLength: number | undefined;
  let uniqueItems: boolean | undefined;
  let collectionType: string | undefined;
  const variants: DereferencedOpenApiSchema[] = [];
  const oneOfGroups: (readonly DereferencedOpenApiSchema[])[] = [];
  let unsatisfiableReason: string | undefined;

  for (const part of parts) {
    if (part.unsatisfiableReason) unsatisfiableReason ??= part.unsatisfiableReason;
    if (part.type) type = part.type;
    if (part.possibleTypes) {
      possibleTypes = possibleTypes
        ? possibleTypes.filter((t) => part.possibleTypes!.includes(t))
        : part.possibleTypes;
    }
    if (part.enumValues) enumValues = part.enumValues;
    if (part.items) items = part.items;
    if (part.extraItemSchemas) extraItemSchemas.push(...part.extraItemSchemas);
    Object.assign(properties, part.properties);
    for (const req of part.required) required.add(req);
    if (part.readOnly) readOnly = true;
    if (part.writeOnly) writeOnly = true;
    if (part.additionalProperties !== undefined) {
      additionalProperties = additionalProperties === false ? false : part.additionalProperties;
    }
    if (part.extraWildcardSchemas) extraWildcardSchemas.push(...part.extraWildcardSchemas);
    if (part.minLength !== undefined) {
      minLength = minLength === undefined ? part.minLength : Math.max(minLength, part.minLength);
    }
    if (part.uniqueItems) uniqueItems = true;
    if (part.collectionType) collectionType = part.collectionType;
    if (part.variants) variants.push(...part.variants);
    if (part.oneOfGroups) oneOfGroups.push(...part.oneOfGroups);
  }

  return {
    ...(type ? { type } : {}),
    ...(possibleTypes ? { possibleTypes } : {}),
    ...(enumValues ? { enumValues } : {}),
    ...(items ? { items } : {}),
    ...(extraItemSchemas.length > 0 ? { extraItemSchemas } : {}),
    properties,
    required: [...required].toSorted(),
    readOnly,
    writeOnly,
    ...(additionalProperties !== undefined ? { additionalProperties } : {}),
    ...(extraWildcardSchemas.length > 0 ? { extraWildcardSchemas } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(uniqueItems !== undefined ? { uniqueItems } : {}),
    ...(collectionType !== undefined ? { collectionType } : {}),
    ...(variants.length > 0 ? { variants } : {}),
    ...(oneOfGroups.length > 0 ? { oneOfGroups } : {}),
    ...(unsatisfiableReason ? { unsatisfiableReason } : {}),
  };
}

function derefOpenApiSchema(
  openApiDoc: RawOpenApiDocument,
  rawSchema: unknown,
  context: string,
  seenRefs: ReadonlySet<string> = new Set(),
): DereferencedOpenApiSchema {
  if (typeof rawSchema === "boolean") {
    return {
      properties: {},
      required: [],
      readOnly: false,
      writeOnly: false,
      ...(rawSchema ? {} : { unsatisfiableReason: "boolean false schema" }),
    };
  }
  if (!isPlainRecord(rawSchema)) {
    return { properties: {}, required: [], readOnly: false, writeOnly: false };
  }

  let nextSeen = seenRefs;
  if (typeof rawSchema.$ref === "string") {
    const ref = rawSchema.$ref;
    if (nextSeen.has(ref)) {
      return { properties: {}, required: [], readOnly: false, writeOnly: false };
    }
    const target = resolveOpenApiJsonPointer(openApiDoc, ref, context);
    const updated = new Set(nextSeen);
    updated.add(ref);
    nextSeen = updated;
    const siblingKeys = Object.keys(rawSchema).filter((k) => k !== "$ref");
    if (siblingKeys.length === 0) {
      return derefOpenApiSchema(openApiDoc, target, context, nextSeen);
    }
    const siblings: Record<string, unknown> = {};
    for (const key of siblingKeys) siblings[key] = rawSchema[key];
    return mergeDereferencedSchemas([
      derefOpenApiSchema(openApiDoc, target, context, nextSeen),
      derefOpenApiSchema(openApiDoc, siblings, context, nextSeen),
    ]);
  }

  const parts: DereferencedOpenApiSchema[] = [];
  if (Array.isArray(rawSchema.allOf)) {
    for (const item of rawSchema.allOf) {
      parts.push(derefOpenApiSchema(openApiDoc, item, context, nextSeen));
    }
  }

  const ownProperties: Record<string, unknown> = {};
  if (isPlainRecord(rawSchema.properties)) {
    for (const [k, v] of Object.entries(rawSchema.properties)) {
      ownProperties[k] = v;
    }
  }
  const ownRequired = Array.isArray(rawSchema.required)
    ? rawSchema.required.filter((k): k is string => typeof k === "string")
    : [];
  const baseTypes = extractBaseTypes(rawSchema);
  const nonNullTypes = baseTypes.filter((t) => t !== "null");
  const resolvedType = nonNullTypes.length === 1 ? nonNullTypes[0] : undefined;
  const enumValues = Array.isArray(rawSchema.enum)
    ? rawSchema.enum
    : "const" in rawSchema
      ? [rawSchema.const]
      : undefined;
  const items =
    rawSchema.items !== undefined &&
    (typeof rawSchema.items === "boolean" || isPlainRecord(rawSchema.items))
      ? derefOpenApiSchema(openApiDoc, rawSchema.items, context, nextSeen)
      : undefined;
  const extraItemSchemas: DereferencedOpenApiSchema[] = [];
  for (const list of [rawSchema.prefixItems, Array.isArray(rawSchema.items) ? rawSchema.items : undefined]) {
    if (Array.isArray(list)) {
      for (const item of list) {
        extraItemSchemas.push(derefOpenApiSchema(openApiDoc, item, context, nextSeen));
      }
    }
  }
  if (isPlainRecord(rawSchema.unevaluatedItems)) {
    extraItemSchemas.push(derefOpenApiSchema(openApiDoc, rawSchema.unevaluatedItems, context, nextSeen));
  }
  const extraWildcardSchemas: unknown[] = [];
  if (isPlainRecord(rawSchema.patternProperties)) {
    extraWildcardSchemas.push(...Object.values(rawSchema.patternProperties));
  }
  if (isPlainRecord(rawSchema.unevaluatedProperties)) {
    extraWildcardSchemas.push(rawSchema.unevaluatedProperties);
  }

  const variants: DereferencedOpenApiSchema[] = [];
  if (Array.isArray(rawSchema.anyOf)) {
    for (const branch of rawSchema.anyOf) {
      variants.push(derefOpenApiSchema(openApiDoc, branch, context, nextSeen));
    }
  }
  for (const condKey of ["then", "else"] as const) {
    if (isPlainRecord(rawSchema[condKey])) {
      variants.push(derefOpenApiSchema(openApiDoc, rawSchema[condKey], context, nextSeen));
    }
  }
  if (isPlainRecord(rawSchema.dependentSchemas)) {
    for (const depSchema of Object.values(rawSchema.dependentSchemas)) {
      variants.push(derefOpenApiSchema(openApiDoc, depSchema, context, nextSeen));
    }
  }
  const oneOfGroups: DereferencedOpenApiSchema[][] = [];
  if (Array.isArray(rawSchema.oneOf)) {
    const group = rawSchema.oneOf.map((branch) =>
      derefOpenApiSchema(openApiDoc, branch, context, nextSeen),
    );
    if (group.length > 0) oneOfGroups.push(group);
  }

  const own: DereferencedOpenApiSchema = {
    ...(resolvedType ? { type: resolvedType } : {}),
    ...(baseTypes.length > 0 ? { possibleTypes: baseTypes } : {}),
    ...(enumValues ? { enumValues } : {}),
    ...(items ? { items } : {}),
    ...(extraItemSchemas.length > 0 ? { extraItemSchemas } : {}),
    properties: ownProperties,
    required: ownRequired,
    readOnly: Boolean(rawSchema.readOnly),
    writeOnly: Boolean(rawSchema.writeOnly),
    ...(rawSchema.additionalProperties !== undefined
      ? { additionalProperties: rawSchema.additionalProperties }
      : {}),
    ...(extraWildcardSchemas.length > 0 ? { extraWildcardSchemas } : {}),
    ...(typeof rawSchema.minLength === "number" ? { minLength: rawSchema.minLength } : {}),
    ...(typeof rawSchema.uniqueItems === "boolean" ? { uniqueItems: rawSchema.uniqueItems } : {}),
    ...(typeof rawSchema["x-stainless-collection-type"] === "string"
      ? { collectionType: rawSchema["x-stainless-collection-type"] }
      : {}),
    ...(variants.length > 0 ? { variants } : {}),
    ...(oneOfGroups.length > 0 ? { oneOfGroups } : {}),
  };

  parts.push(own);
  return parts.length === 1 ? parts[0]! : mergeDereferencedSchemas(parts);
}

function lookupOpenApiOperation(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  context: string,
): Record<string, unknown> {
  const spaceIdx = opKey.indexOf(" ");
  if (spaceIdx <= 0) {
    throw new Error(`${context}: invalid OpenAPI operation key "${opKey}".`);
  }
  const verb = opKey.slice(0, spaceIdx).toLowerCase();
  const path = opKey.slice(spaceIdx + 1);
  const pathItem = openApiDoc.paths?.[path];
  const opObj = isPlainRecord(pathItem) ? pathItem[verb] : undefined;
  if (!isPlainRecord(opObj)) {
    throw new Error(`${context}: OpenAPI operation "${opKey}" was not found.`);
  }
  return opObj;
}

function extractOpenApiReadResponseSchema(
  openApiDoc: RawOpenApiDocument,
  readOpKey: string,
  context: string,
): DereferencedOpenApiSchema {
  const opObj = lookupOpenApiOperation(openApiDoc, readOpKey, context);
  const responses = isPlainRecord(opObj.responses) ? opObj.responses : undefined;
  const raw200 = responses?.["200"];
  const resp200 =
    isPlainRecord(raw200) && typeof raw200.$ref === "string"
      ? resolveOpenApiJsonPointer(openApiDoc, raw200.$ref, context)
      : raw200;
  const content =
    isPlainRecord(resp200) && isPlainRecord(resp200.content) ? resp200.content : undefined;
  const jsonMedia = content?.["application/json"];
  const rawSchema = isPlainRecord(jsonMedia) ? jsonMedia.schema : undefined;
  if (rawSchema === undefined) {
    throw new Error(`${context}: readOperation "${readOpKey}" has no 200 application/json schema.`);
  }
  const envelope = derefOpenApiSchema(openApiDoc, rawSchema, context);
  const unwrapped =
    "result" in envelope.properties
      ? derefOpenApiSchema(openApiDoc, envelope.properties.result, context)
      : envelope;
  if (Object.keys(unwrapped.properties).length === 0) {
    throw new Error(
      `${context}: readOperation "${readOpKey}" 200 schema exposed 0 object properties.`,
    );
  }
  return unwrapped;
}

function extractOpenApiWriteBodySchema(
  openApiDoc: RawOpenApiDocument,
  writeOpKey: string,
  propertyPath: string | undefined,
  context: string,
  requestCodec?: PayloadCodecKind,
): DereferencedOpenApiSchema {
  const opObj = lookupOpenApiOperation(openApiDoc, writeOpKey, context);
  const rawReqBody = opObj.requestBody;
  const reqBody =
    isPlainRecord(rawReqBody) && typeof rawReqBody.$ref === "string"
      ? resolveOpenApiJsonPointer(openApiDoc, rawReqBody.$ref, context)
      : rawReqBody;
  const content =
    isPlainRecord(reqBody) && isPlainRecord(reqBody.content) ? reqBody.content : undefined;
  if (!content) {
    throw new Error(`${context}: writeOperation "${writeOpKey}" has no requestBody content.`);
  }
  const mediaType = selectRequestMediaTypeForCodec(
    Object.keys(content),
    writeOpKey,
    context,
    requestCodec,
  );
  const media = content[mediaType];
  const rawSchema = isPlainRecord(media) ? media.schema : undefined;
  if (rawSchema === undefined) {
    throw new Error(
      `${context}: writeOperation "${writeOpKey}" requestBody media type "${mediaType}" has no schema.`,
    );
  }
  let current = derefOpenApiSchema(openApiDoc, rawSchema, context);
  if (propertyPath !== undefined) {
    const segments = propertyPath
      .split(".")
      .map((s) => s.trim())
      .filter(Boolean);
    if (segments.length === 0) {
      throw new Error(`${context}: writePropertyPath "${propertyPath}" must not be empty.`);
    }
    for (const seg of segments) {
      if (!(seg in current.properties)) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" property "${seg}" (from "${propertyPath}") was not found.`,
        );
      }
      current = derefOpenApiSchema(openApiDoc, current.properties[seg], context);
    }
  }
  if (Object.keys(current.properties).length === 0) {
    throw new Error(`${context}: writeOperation "${writeOpKey}" exposed 0 object properties.`);
  }
  return current;
}

function expandSchemaBranches(schema: DereferencedOpenApiSchema): DereferencedOpenApiSchema[] {
  const branches: DereferencedOpenApiSchema[] = [];
  if (schema.variants && schema.variants.length > 0) {
    for (const v of schema.variants) branches.push(...expandSchemaBranches(v));
  }
  if (schema.oneOfGroups && schema.oneOfGroups.length > 0) {
    for (const group of schema.oneOfGroups) {
      for (const b of group) branches.push(...expandSchemaBranches(b));
    }
  }
  if (branches.length === 0) return [schema];
  const base: DereferencedOpenApiSchema = {
    ...schema,
    variants: undefined,
    oneOfGroups: undefined,
  };
  return branches.map((b) => mergeDereferencedSchemas([base, b]));
}

function getEffectiveSchemaTypes(schema: DereferencedOpenApiSchema): string[] {
  const types = new Set<string>();
  for (const branch of expandSchemaBranches(schema)) {
    const branchTypes = branch.possibleTypes ?? (branch.type ? [branch.type] : []);
    for (const t of branchTypes) {
      if (t !== "null") types.add(t);
    }
    if (branchTypes.length === 0) {
      if (Object.keys(branch.properties).length > 0) types.add("object");
      if (branch.items) types.add("array");
    }
  }
  return [...types];
}

function areSchemaBranchesCompatible(
  openApiDoc: RawOpenApiDocument,
  readBranch: DereferencedOpenApiSchema,
  writeBranch: DereferencedOpenApiSchema,
  context: string,
  depth = 0,
): boolean {
  // Guard against degenerate recursive OpenAPI graphs.
  if (depth > 16) return false;

  const readTypes = getEffectiveSchemaTypes(readBranch);
  const writeTypes = getEffectiveSchemaTypes(writeBranch);
  if (writeTypes.length > 0) {
    if (readTypes.length === 0) return false;
    const typesOk = readTypes.every(
      (rt) => writeTypes.includes(rt) || (rt === "integer" && writeTypes.includes("number")),
    );
    if (!typesOk) return false;
  }
  if (writeBranch.enumValues) {
    if (
      !readBranch.enumValues ||
      !readBranch.enumValues.every((v) => writeBranch.enumValues!.some((w) => Object.is(v, w)))
    ) {
      return false;
    }
  }

  // Recursively verify array item schema compatibility.
  if (writeTypes.includes("array") || writeBranch.items !== undefined) {
    if (writeBranch.items !== undefined) {
      if (readBranch.items === undefined) return false;
      const readItems = derefOpenApiSchema(openApiDoc, readBranch.items, context);
      const writeItems = derefOpenApiSchema(openApiDoc, writeBranch.items, context);
      if (!areSchemasCompatible(openApiDoc, readItems, writeItems, context, depth + 1)) {
        return false;
      }
    }
  }

  // Recursively verify destination-required and shared object properties.
  if (
    writeTypes.includes("object") ||
    Object.keys(writeBranch.properties).length > 0 ||
    writeBranch.required.length > 0
  ) {
    const writeRequiredKeys = getRequestRequiredKeys(openApiDoc, writeBranch, context);
    for (const reqKey of writeRequiredKeys) {
      if (!(reqKey in readBranch.properties)) return false;
      const readSub = derefOpenApiSchema(openApiDoc, readBranch.properties[reqKey], context);
      if (readSub.writeOnly && !readSub.readOnly) return false;
      if (reqKey in writeBranch.properties) {
        const writeSub = derefOpenApiSchema(openApiDoc, writeBranch.properties[reqKey], context);
        if (!areSchemasCompatible(openApiDoc, readSub, writeSub, context, depth + 1)) {
          return false;
        }
      }
    }
    for (const [subKey, rawWriteSub] of Object.entries(writeBranch.properties)) {
      if (!(subKey in readBranch.properties)) continue;
      const writeSub = derefOpenApiSchema(openApiDoc, rawWriteSub, context);
      if (writeSub.readOnly && !writeSub.writeOnly) continue;
      const readSub = derefOpenApiSchema(openApiDoc, readBranch.properties[subKey], context);
      if (readSub.writeOnly && !readSub.readOnly) continue;
      if (!areSchemasCompatible(openApiDoc, readSub, writeSub, context, depth + 1)) {
        return false;
      }
    }
  }

  return true;
}

function areSchemasCompatible(
  openApiDoc: RawOpenApiDocument,
  readSchema: DereferencedOpenApiSchema,
  writeSchema: DereferencedOpenApiSchema,
  context: string,
  depth = 0,
): boolean {
  const readBranches = expandSchemaBranches(readSchema);
  const writeBranches = expandSchemaBranches(writeSchema);
  return readBranches.every((rb) =>
    writeBranches.some((wb) => areSchemaBranchesCompatible(openApiDoc, rb, wb, context, depth)),
  );
}

function deriveAllowedSubkeys(
  openApiDoc: RawOpenApiDocument,
  readSchema: DereferencedOpenApiSchema,
  writeVariants: readonly DereferencedOpenApiSchema[],
  context: string,
): readonly string[] | undefined {
  const isObject =
    getEffectiveSchemaTypes(readSchema).includes("object") ||
    writeVariants.some((w) => getEffectiveSchemaTypes(w).includes("object"));
  if (!isObject) return undefined;
  const allowsArbitrary = writeVariants.some(
    (w) => w.additionalProperties !== false || Object.keys(w.properties).length === 0,
  );
  if (allowsArbitrary) return undefined;

  const readOnlySubkeys = new Set<string>();
  for (const [subKey, rawSub] of Object.entries(readSchema.properties)) {
    const sub = derefOpenApiSchema(openApiDoc, rawSub, context);
    if (sub.readOnly && !sub.writeOnly) readOnlySubkeys.add(subKey);
  }

  const subkeys = new Set<string>();
  for (const variant of writeVariants) {
    for (const [subKey, rawSub] of Object.entries(variant.properties)) {
      const sub = derefOpenApiSchema(openApiDoc, rawSub, context);
      if (!(sub.readOnly && !sub.writeOnly) && !readOnlySubkeys.has(subKey)) {
        subkeys.add(subKey);
      }
    }
  }
  return subkeys.size > 0 ? [...subkeys].toSorted() : undefined;
}

function compileFullReplaceProjection(
  opKey: string,
  fullReplace: GatekeeperFullReplaceProjectionSource,
  fetchOps: readonly string[] | undefined,
  overlayOperations: Readonly<Record<string, GatekeeperOperationExtension>>,
  openApiDoc: RawOpenApiDocument,
): CompiledFullReplaceProjection {
  const context = `Operation "${opKey}" stateMapping.fullReplace`;
  const readOpKey = fullReplace.readOperation.trim();
  if (!readOpKey) throw new Error(`${context}: readOperation must not be empty.`);
  const overlaidRead = overlayOperations[readOpKey];
  if (!overlaidRead || overlaidRead.semantics.access !== "read") {
    throw new Error(`${context}: readOperation ("${readOpKey}") must reference an overlaid read operation.`);
  }
  if (!fetchOps || !fetchOps.includes(readOpKey)) {
    throw new Error(`${context}: readOperation ("${readOpKey}") must also be listed in stateMapping.fetch.`);
  }
  const writeOpKey = (fullReplace.writeOperation ?? opKey).trim();
  if (!writeOpKey) throw new Error(`${context}: writeOperation must not be empty.`);
  const writePropertyPath = fullReplace.writePropertyPath?.trim();
  if (fullReplace.writePropertyPath !== undefined && !writePropertyPath) {
    throw new Error(`${context}: writePropertyPath must not be empty when specified.`);
  }
  const writeOpCodec = overlayOperations[writeOpKey]?.semantics.requestCodec;
  const readSchema = extractOpenApiReadResponseSchema(openApiDoc, readOpKey, context);
  const writeSchema = extractOpenApiWriteBodySchema(
    openApiDoc,
    writeOpKey,
    writePropertyPath,
    context,
    writeOpCodec,
  );

  const managedSet = new Set<string>();
  for (const rawField of fullReplace.managedFields) {
    const field = rawField.trim();
    if (!field) throw new Error(`${context}: managedFields cannot contain empty strings.`);
    if (!(field in readSchema.properties) && !(field in writeSchema.properties)) {
      throw new Error(
        `${context}: managedFields entry "${field}" does not exist in readOperation or writeOperation OpenAPI schema.`,
      );
    }
    managedSet.add(field);
  }

  const verifiedOmissionProps = new Map<string, DereferencedOpenApiSchema>();
  const compiledVerifiedOmissions: Record<string, string> = {};
  if (fullReplace.verifiedSpecOmissions) {
    for (const rawField of Object.keys(fullReplace.verifiedSpecOmissions).toSorted()) {
      const field = rawField.trim();
      if (!field) throw new Error(`${context}: verifiedSpecOmissions cannot contain empty field names.`);
      const omission: GatekeeperVerifiedSpecOmission | undefined =
        fullReplace.verifiedSpecOmissions[rawField];
      if (!omission) continue;
      const reason = omission.reason.trim();
      if (!reason) throw new Error(`${context}: verifiedSpecOmissions["${field}"].reason must not be empty.`);
      if (managedSet.has(field)) {
        throw new Error(`${context}: verifiedSpecOmissions["${field}"] conflicts with managedFields.`);
      }
      if (!(field in readSchema.properties)) {
        throw new Error(
          `${context}: verifiedSpecOmissions["${field}"] does not exist in readOperation ("${readOpKey}") OpenAPI schema.`,
        );
      }
      if (field in writeSchema.properties) {
        throw new Error(
          `${context}: verifiedSpecOmissions["${field}"] is already declared in destination ("${writeOpKey}") OpenAPI schema; remove or review the omission override.`,
        );
      }
      if (omission.schemaFromWriteOperation !== undefined) {
        const refWriteOp = omission.schemaFromWriteOperation.trim();
        if (!refWriteOp) {
          throw new Error(`${context}: verifiedSpecOmissions["${field}"].schemaFromWriteOperation must not be empty.`);
        }
        const refSchema = extractOpenApiWriteBodySchema(
          openApiDoc,
          refWriteOp,
          omission.schemaPropertyPath?.trim() || undefined,
          context,
          overlayOperations[refWriteOp]?.semantics.requestCodec,
        );
        const rawRefProp = refSchema.properties[field];
        if (rawRefProp === undefined) {
          throw new Error(
            `${context}: verifiedSpecOmissions["${field}"] field "${field}" was not found in schemaFromWriteOperation ("${refWriteOp}").`,
          );
        }
        const refProp = derefOpenApiSchema(openApiDoc, rawRefProp, context);
        if (refProp.readOnly && !refProp.writeOnly) {
          throw new Error(
            `${context}: verifiedSpecOmissions["${field}"] borrowed schema from "${refWriteOp}" is marked readOnly and cannot be auto-carried.`,
          );
        }
        verifiedOmissionProps.set(field, refProp);
      } else {
        verifiedOmissionProps.set(
          field,
          derefOpenApiSchema(openApiDoc, readSchema.properties[field], context),
        );
      }
      compiledVerifiedOmissions[field] = reason;
    }
  }

  const compiledDocumentedIgnoredReadFields: Record<string, string> = {};
  if (fullReplace.ignoredReadFields) {
    for (const rawField of Object.keys(fullReplace.ignoredReadFields).toSorted()) {
      const field = rawField.trim();
      if (!field) throw new Error(`${context}: ignoredReadFields cannot contain empty field names.`);
      const reason = fullReplace.ignoredReadFields[rawField]?.trim() ?? "";
      if (!reason) throw new Error(`${context}: ignoredReadFields["${field}"] reason must not be empty.`);
      if (managedSet.has(field)) {
        throw new Error(`${context}: ignoredReadFields["${field}"] conflicts with managedFields.`);
      }
      if (verifiedOmissionProps.has(field)) {
        throw new Error(`${context}: ignoredReadFields["${field}"] conflicts with verifiedSpecOmissions.`);
      }
      if (!(field in readSchema.properties)) {
        throw new Error(
          `${context}: ignoredReadFields["${field}"] does not exist in readOperation ("${readOpKey}") OpenAPI schema.`,
        );
      }
      const readProp = derefOpenApiSchema(openApiDoc, readSchema.properties[field], context);
      if (readProp.readOnly && !readProp.writeOnly) {
        throw new Error(
          `${context}: ignoredReadFields["${field}"] is already marked readOnly in readOperation ("${readOpKey}"); remove the redundant override.`,
        );
      }
      if (field in writeSchema.properties) {
        const writeProp = derefOpenApiSchema(openApiDoc, writeSchema.properties[field], context);
        if (!writeProp.readOnly || writeProp.writeOnly) {
        throw new Error(
          `${context}: ignoredReadFields["${field}"] is already writable in destination ("${writeOpKey}"); declare it in managedFields or let it auto-carry instead of ignoring it.`,
        );
        }
      }
      compiledDocumentedIgnoredReadFields[field] = reason;
    }
  }

  const autoCarryFields: string[] = [];
  const ignoredReadFields: string[] = [];
  const unreadableWriteFieldsSet = new Set<string>();
  const fieldRules: Record<string, CompiledFullReplaceFieldRule> = {};

  for (const propName of Object.keys(readSchema.properties).toSorted()) {
    if (managedSet.has(propName)) continue;
    const readProp = derefOpenApiSchema(openApiDoc, readSchema.properties[propName], context);
    const rawWriteProp = writeSchema.properties[propName];
    const verifiedProp = verifiedOmissionProps.get(propName);
    const writeProp =
      rawWriteProp !== undefined
        ? derefOpenApiSchema(openApiDoc, rawWriteProp, context)
        : verifiedProp;

    if (writeProp && (!writeProp.readOnly || writeProp.writeOnly)) {
      if (readProp.writeOnly && !readProp.readOnly) {
        unreadableWriteFieldsSet.add(propName);
        continue;
      }
      const readBranches = expandSchemaBranches(readProp);
      const writeVariants = expandSchemaBranches(writeProp);
      const allReadBranchesCompatible = readBranches.every((rb) =>
        writeVariants.some((wb) => areSchemaBranchesCompatible(openApiDoc, rb, wb, context)),
      );
      const compatibleVariants = allReadBranchesCompatible
        ? writeVariants.filter((wb) =>
            readBranches.some((rb) => areSchemaBranchesCompatible(openApiDoc, rb, wb, context)),
          )
        : [];
      if (compatibleVariants.length === 0) {
        throw new Error(
          `${context}: field "${propName}" has incompatible read/write OpenAPI schemas. Add an explicit mapping or declare it in managedFields.`,
        );
      }
      autoCarryFields.push(propName);
      const effType =
        getEffectiveSchemaTypes(readProp)[0] ??
        getEffectiveSchemaTypes(compatibleVariants[0]!)[0];
      const destinationRequiresField = writeSchema.required.includes(propName);
      const destinationAllowsOmission = !destinationRequiresField;
      let omitEmptyString = false;
      let omitEmptyObject = false;
      let isSetArray = false;
      let allowedSubkeys: readonly string[] | undefined;
      let requiredSubkeys: readonly string[] | undefined;

      if (effType === "string") {
        if (destinationAllowsOmission && compatibleVariants.some((w) => (w.minLength ?? 0) > 0)) {
          omitEmptyString = true;
        }
      } else if (effType === "array") {
        if (
          readProp.collectionType === "set" ||
          readProp.uniqueItems === true ||
          compatibleVariants.every(
            (w) => w.collectionType === "set" || w.uniqueItems === true,
          )
        ) {
          isSetArray = true;
        }
      } else if (effType === "object") {
        allowedSubkeys = deriveAllowedSubkeys(openApiDoc, readProp, compatibleVariants, context);
        if (
          destinationAllowsOmission &&
          (Object.keys(readProp.properties).length > 0 ||
            compatibleVariants.some((w) => Object.keys(w.properties).length > 0))
        ) {
          omitEmptyObject = true;
        }
        const variantsWithReq = compatibleVariants
          .map((w) => getRequestRequiredKeys(openApiDoc, w, context))
          .filter((req) => req.length > 0);
        if (variantsWithReq.length > 0) {
          const reqSets = variantsWithReq.map((req) => new Set(req));
          const common = [...reqSets[0]!].filter((k) => reqSets.every((s) => s.has(k))).toSorted();
          if (common.length > 0) requiredSubkeys = common;
        }
      }
      if (
        omitEmptyString ||
        omitEmptyObject ||
        isSetArray ||
        allowedSubkeys !== undefined ||
        requiredSubkeys !== undefined
      ) {
        fieldRules[propName] = {
          ...(omitEmptyString ? { omitEmptyString: true } : {}),
          ...(omitEmptyObject ? { omitEmptyObject: true } : {}),
          ...(isSetArray ? { isSetArray: true } : {}),
          ...(allowedSubkeys ? { allowedSubkeys } : {}),
          ...(requiredSubkeys ? { requiredSubkeys } : {}),
        };
      }
    } else if (readProp.writeOnly && !readProp.readOnly) {
      unreadableWriteFieldsSet.add(propName);
    } else if (
      (readProp.readOnly && !readProp.writeOnly) ||
      propName in compiledDocumentedIgnoredReadFields
    ) {
      ignoredReadFields.push(propName);
    } else {
      throw new Error(
        `${context}: read field "${propName}" is not marked readOnly and is absent from destination ("${writeOpKey}") OpenAPI schema. Declare it in managedFields, verifiedSpecOmissions, or ignoredReadFields.`,
      );
    }
  }

  for (const reqKey of getRequestRequiredKeys(openApiDoc, writeSchema, context)) {
    if (managedSet.has(reqKey)) continue;
    const rule = fieldRules[reqKey];
    const mayBeOmitted = Boolean(rule?.omitEmptyString || rule?.omitEmptyObject);
    if (!readSchema.required.includes(reqKey) || mayBeOmitted) {
      throw new Error(
        `${context}: destination "${writeOpKey}" requires writable field "${reqKey}", which is not guaranteed to be auto-carried from readOperation ("${readOpKey}"). Declare it in managedFields.`,
      );
    }
  }

  for (const propName of Object.keys(writeSchema.properties).toSorted()) {
    if (managedSet.has(propName) || propName in readSchema.properties) continue;
    const writeProp = derefOpenApiSchema(openApiDoc, writeSchema.properties[propName], context);
    if (!writeProp.readOnly || writeProp.writeOnly) {
      unreadableWriteFieldsSet.add(propName);
    }
  }

  return {
    autoCarryFields: autoCarryFields.toSorted(),
    managedFields: [...managedSet].toSorted(),
    ignoredReadFields: ignoredReadFields.toSorted(),
    unreadableWriteFields: [...unreadableWriteFieldsSet].toSorted(),
    fieldRules,
    ...(Object.keys(compiledVerifiedOmissions).length > 0
      ? { verifiedSpecOmissions: compiledVerifiedOmissions }
      : {}),
    ...(Object.keys(compiledDocumentedIgnoredReadFields).length > 0
      ? { documentedIgnoredReadFields: compiledDocumentedIgnoredReadFields }
      : {}),
  };
}

function resolveAndValidateStateMapping(
  opKey: string,
  mapping: GatekeeperStateMapping | undefined,
  overlayOperations: Readonly<Record<string, GatekeeperOperationExtension>>,
  openApiDoc: RawOpenApiDocument,
): GatekeeperStateMapping | undefined {
  if (!mapping) return undefined;
  if (mapping.fetch) {
    for (const fetchKey of mapping.fetch) {
      const target = overlayOperations[fetchKey];
      if (!target) {
        throw new Error(
          `Operation "${opKey}" stateMapping.fetch references unknown overlaid operation "${fetchKey}".`,
        );
      }
      if (target.semantics.access !== "read") {
        throw new Error(
          `Operation "${opKey}" stateMapping.fetch "${fetchKey}" must be a read operation (got "${target.semantics.access}").`,
        );
      }
    }
  }
  if (mapping.provisionalId) {
    const { prefix, resultField, responsePath } = mapping.provisionalId;
    if (!prefix.trim() || !resultField.trim() || !responsePath.trim()) {
      throw new Error(
        `Operation "${opKey}" stateMapping.provisionalId must declare non-empty prefix, resultField, and responsePath.`,
      );
    }
    if (responsePath.trim() !== responsePath) {
      throw new Error(
        `Operation "${opKey}" stateMapping.provisionalId.responsePath cannot have leading or trailing whitespace.`,
      );
    }
    const parsedResponsePath = parseOmitFieldPath(responsePath);
    if (!parsedResponsePath || parsedResponsePath.some((seg) => seg.kind !== "prop")) {
      throw new Error(
        `Operation "${opKey}" stateMapping.provisionalId.responsePath "${responsePath}" must resolve to a single scalar string, not an array traversal.`,
      );
    }
    const targetSchemas = resolveOpenApiResponsePathSchemas(
      openApiDoc,
      opKey,
      parsedResponsePath,
      `Operation "${opKey}" stateMapping.provisionalId`,
    );
    if (!targetSchemas || targetSchemas.length === 0) {
      throw new Error(
        `Operation "${opKey}" stateMapping.provisionalId.responsePath "${responsePath}" was not found in OpenAPI 200 application/json response schema.`,
      );
    }
    // Note: upstream schemas (e.g. Cloudflare workers_version-item-short) may leave `result.id` optional;
    // the type must still be strictly non-nullable string, and runtime treats an absent ID as an unknown outcome.
    if (!targetSchemas.every((schema) => schemaIsStrictlyString(schema))) {
      throw new Error(
        `Operation "${opKey}" stateMapping.provisionalId.responsePath "${responsePath}" must resolve to a string in OpenAPI 200 application/json response schema.`,
      );
    }
  }
  if (mapping.fullReplace) {
    const fullReplaceProjection = compileFullReplaceProjection(
      opKey,
      mapping.fullReplace,
      mapping.fetch,
      overlayOperations,
      openApiDoc,
    );
    return {
      ...mapping,
      fullReplaceProjection,
    };
  }
  return mapping;
}

function derefOpenApiJsonRequestBody(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): DereferencedOpenApiSchema | undefined {
  const rawReqBody = lookupOpenApiOperation(openApiDoc, opKey, `Operation "${opKey}"`).requestBody;
  const reqBody =
    isPlainRecord(rawReqBody) && typeof rawReqBody.$ref === "string"
      ? resolveOpenApiJsonPointer(openApiDoc, rawReqBody.$ref, `Operation "${opKey}"`)
      : rawReqBody;
  const content =
    isPlainRecord(reqBody) && isPlainRecord(reqBody.content) ? reqBody.content : undefined;
  const media = content?.["application/json"];
  const rawSchema = isPlainRecord(media) ? media.schema : undefined;
  return rawSchema ? derefOpenApiSchema(openApiDoc, rawSchema, `Operation "${opKey}"`) : undefined;
}

function extractOpenApiRequestViewEnum(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): readonly string[] | undefined {
  const bodySchema = derefOpenApiJsonRequestBody(openApiDoc, opKey);
  if (!bodySchema || !("view" in bodySchema.properties)) return undefined;
  const viewSchema = derefOpenApiSchema(
    openApiDoc,
    bodySchema.properties.view,
    `Operation "${opKey}" view`,
  );
  if (!viewSchema.enumValues || viewSchema.enumValues.length === 0) return undefined;
  const stringViews = viewSchema.enumValues.filter((v): v is string => typeof v === "string");
  return stringViews.length > 0 ? stringViews : undefined;
}

function extractOpenApiRequestFilterCombinationEnum(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): readonly string[] | undefined {
  const bodySchema = derefOpenApiJsonRequestBody(openApiDoc, opKey);
  if (!bodySchema) return undefined;
  const candidates: unknown[] = [];
  if ("filterCombination" in bodySchema.properties) {
    candidates.push(bodySchema.properties.filterCombination);
  }
  if ("parameters" in bodySchema.properties) {
    const paramsSchema = derefOpenApiSchema(
      openApiDoc,
      bodySchema.properties.parameters,
      `Operation "${opKey}" parameters`,
    );
    if ("filterCombination" in paramsSchema.properties) {
      candidates.push(paramsSchema.properties.filterCombination);
    }
  }
  const values = new Set<string>();
  for (const candidate of candidates) {
    const fcSchema = derefOpenApiSchema(
      openApiDoc,
      candidate,
      `Operation "${opKey}" filterCombination`,
    );
    for (const v of fcSchema.enumValues ?? []) {
      if (typeof v === "string") values.add(v);
    }
  }
  return values.size > 0 ? [...values] : undefined;
}

function collectFromSchemaBranches(
  schema: DereferencedOpenApiSchema,
  collectOwn: (s: DereferencedOpenApiSchema, matches: DereferencedOpenApiSchema[]) => void,
): DereferencedOpenApiSchema[] {
  const matches: DereferencedOpenApiSchema[] = [];
  const visit = (s: DereferencedOpenApiSchema) => {
    collectOwn(s, matches);
    for (const variant of s.variants ?? []) visit(variant);
    for (const group of s.oneOfGroups ?? []) {
      for (const branch of group) visit(branch);
    }
  };
  visit(schema);
  return matches;
}

function resolveSchemaPropertyCandidates(
  openApiDoc: RawOpenApiDocument,
  schema: DereferencedOpenApiSchema,
  propName: string,
  context: string,
): DereferencedOpenApiSchema[] {
  return collectFromSchemaBranches(schema, (s, matches) => {
    if (Object.hasOwn(s.properties, propName)) {
      matches.push(derefOpenApiSchema(openApiDoc, s.properties[propName], context));
    }
  });
}

function resolveSchemaArrayItemsCandidates(
  schema: DereferencedOpenApiSchema,
): DereferencedOpenApiSchema[] {
  return collectFromSchemaBranches(schema, (s, matches) => {
    if (s.items) matches.push(s.items);
    if (s.extraItemSchemas) matches.push(...s.extraItemSchemas);
  });
}

function resolveSchemaWildcardCandidates(
  openApiDoc: RawOpenApiDocument,
  schema: DereferencedOpenApiSchema,
  context: string,
): DereferencedOpenApiSchema[] {
  return collectFromSchemaBranches(schema, (s, matches) => {
    if (isPlainRecord(s.additionalProperties)) {
      matches.push(derefOpenApiSchema(openApiDoc, s.additionalProperties, context));
    }
    for (const extra of s.extraWildcardSchemas ?? []) {
      if (isPlainRecord(extra)) matches.push(derefOpenApiSchema(openApiDoc, extra, context));
    }
  });
}

function parseOmitFieldPath(fieldPath: string): readonly SensitivePathSegment[] | undefined {
  const rawSegments = fieldPath.split(".");
  const parsed: SensitivePathSegment[] = [];
  for (const rawSeg of rawSegments) {
    let base = rawSeg;
    let arrayDepth = 0;
    while (base.endsWith("[]")) {
      base = base.slice(0, -2);
      arrayDepth += 1;
    }
    if (base === "*") {
      parsed.push({ kind: "wildcard" });
    } else {
      if (!base || /[[\]*]/.test(base)) return undefined;
      parsed.push({ kind: "prop", name: base });
    }
    for (let i = 0; i < arrayDepth; i++) {
      parsed.push({ kind: "array" });
    }
  }
  return parsed.length > 0 ? parsed : undefined;
}

function resolveOpenApiResponsePathSchemas(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  segments: readonly SensitivePathSegment[],
  context: string,
): DereferencedOpenApiSchema[] | undefined {
  const rootSchemas = collectOpenApiSuccessJsonResponseSchemas(openApiDoc, opKey, context).map(
    ({ schema }) => derefOpenApiSchema(openApiDoc, schema, context),
  );
  if (rootSchemas.length === 0) return undefined;
  let current: DereferencedOpenApiSchema[] = rootSchemas;
  for (const seg of segments) {
    const next: DereferencedOpenApiSchema[] = [];
    if (seg.kind === "prop") {
      for (const candidate of current) {
        next.push(...resolveSchemaPropertyCandidates(openApiDoc, candidate, seg.name, context));
      }
    } else if (seg.kind === "array") {
      for (const candidate of current) {
        next.push(...resolveSchemaArrayItemsCandidates(candidate));
      }
    } else {
      for (const candidate of current) {
        next.push(...resolveSchemaWildcardCandidates(openApiDoc, candidate, context));
      }
    }
    if (next.length === 0) return undefined;
    current = next;
  }
  return current;
}

/**
 * OpenAPI 3.0 treats `readOnly: true` properties in a shared schema's `required` list as
 * response-only, not required on requests (consistent with `normalizeSchemaForRequest`).
 */
function getRequestRequiredKeys(
  openApiDoc: RawOpenApiDocument,
  schema: DereferencedOpenApiSchema,
  context: string,
): readonly string[] {
  return schema.required.filter((reqKey) => {
    const sub =
      schema.dereferencedProperties?.[reqKey] ??
      (reqKey in schema.properties
        ? derefOpenApiSchema(openApiDoc, schema.properties[reqKey], context)
        : undefined);
    return !(sub?.readOnly && !sub.writeOnly);
  });
}

function schemaIsStrictlyString(schema: DereferencedOpenApiSchema): boolean {
  if (schema.unsatisfiableReason !== undefined) return false;
  if (schema.variants && schema.variants.length > 0) {
    return schema.variants.every((v) => schemaIsStrictlyString(v));
  }
  if (schema.oneOfGroups && schema.oneOfGroups.length > 0) {
    return schema.oneOfGroups.every(
      (group) => group.length > 0 && group.every((branch) => schemaIsStrictlyString(branch)),
    );
  }
  if (schema.enumValues && schema.enumValues.length > 0) {
    return schema.enumValues.every((v) => typeof v === "string");
  }
  const types = schema.possibleTypes ?? (schema.type ? [schema.type] : undefined);
  return types !== undefined && types.length === 1 && types[0] === "string";
}

function openApiResponsePathExists(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  segments: readonly SensitivePathSegment[],
): boolean {
  const schemas = resolveOpenApiResponsePathSchemas(
    openApiDoc,
    opKey,
    segments,
    `Operation "${opKey}" responseProjection`,
  );
  return schemas !== undefined && schemas.length > 0;
}

function isResponsePathCoveredByOmit(
  sensitivePath: readonly SensitivePathSegment[],
  omitPath: readonly SensitivePathSegment[],
): boolean {
  if (sensitivePath.length === 0 || omitPath.length === 0) return false;
  if (omitPath.length > sensitivePath.length) return false;
  for (let i = 0; i < omitPath.length; i++) {
    const omitSeg = omitPath[i]!;
    const sensSeg = sensitivePath[i]!;
    if (omitSeg.kind !== sensSeg.kind) return false;
    if (omitSeg.kind === "prop" && sensSeg.kind === "prop" && omitSeg.name !== sensSeg.name) {
      return false;
    }
  }
  return true;
}

function validateResponseProjection(
  opKey: string,
  projection: GatekeeperResponseProjectionSpec | undefined,
  semantics: GatekeeperOperationExtension["semantics"],
  responseSensitivePaths: readonly (readonly SensitivePathSegment[])[],
  openApiDoc: RawOpenApiDocument,
): void {
  const isReadOrDynamic = semantics.access === "read" || semantics.access === "dynamic";
  if (!projection) {
    if (isReadOrDynamic && responseSensitivePaths.length > 0) {
      const formatted = responseSensitivePaths.map(formatSensitivePath);
      throw new Error(
        `Operation "${opKey}" exposes Forge-sensitive response fields [${formatted.join(", ")}] and must declare responseProjection.omitFields covering them.`,
      );
    }
    return;
  }
  if (!isReadOrDynamic) {
    throw new Error(
      `Operation "${opKey}" responseProjection is only valid on read or dynamic operations (got "${semantics.access}").`,
    );
  }
  if (projection.omitFields.length === 0) {
    throw new Error(`Operation "${opKey}" responseProjection.omitFields must be non-empty.`);
  }
  const seen = new Set<string>();
  const parsedOmitPaths: (readonly SensitivePathSegment[])[] = [];
  for (const fieldPath of projection.omitFields) {
    const trimmed = fieldPath.trim();
    if (!trimmed || trimmed !== fieldPath) {
      throw new Error(
        `Operation "${opKey}" responseProjection.omitFields cannot contain empty or padded paths.`,
      );
    }
    if (seen.has(trimmed)) {
      throw new Error(
        `Operation "${opKey}" responseProjection.omitFields contains duplicate path "${trimmed}".`,
      );
    }
    seen.add(trimmed);
    const parsed = parseOmitFieldPath(trimmed);
    if (!parsed) {
      throw new Error(
        `Operation "${opKey}" responseProjection.omitFields contains invalid path syntax "${trimmed}".`,
      );
    }
    if (!openApiResponsePathExists(openApiDoc, opKey, parsed)) {
      throw new Error(
        `Operation "${opKey}" responseProjection.omitFields references path "${trimmed}" not found in OpenAPI 200 application/json response schema.`,
      );
    }
    parsedOmitPaths.push(parsed);
  }
  for (const sensitivePath of responseSensitivePaths) {
    const covered = parsedOmitPaths.some((omitPath) =>
      isResponsePathCoveredByOmit(sensitivePath, omitPath),
    );
    if (!covered) {
      throw new Error(
        `Operation "${opKey}" responseProjection.omitFields must cover Forge-sensitive response field "${formatSensitivePath(sensitivePath)}".`,
      );
    }
  }
}

function validateConfinement(
  opKey: string,
  confinement: GatekeeperConfinementSpec | undefined,
  overlayOperations: Readonly<Record<string, GatekeeperOperationExtension>>,
  openApiDoc: RawOpenApiDocument,
): void {
  if (!confinement) return;
  if (!confinement.scopeField.trim() || !confinement.boundParam.trim()) {
    throw new Error(
      `Operation "${opKey}" confinement must declare non-empty scopeField and boundParam.`,
    );
  }
  if (confinement.filterBounds) {
    const { maxDepth, maxNodes } = confinement.filterBounds;
    if (!Number.isInteger(maxDepth) || maxDepth < 1) {
      throw new Error(
        `Operation "${opKey}" confinement.filterBounds.maxDepth must be a positive integer (got ${maxDepth}).`,
      );
    }
    if (!Number.isInteger(maxNodes) || maxNodes < 1) {
      throw new Error(
        `Operation "${opKey}" confinement.filterBounds.maxNodes must be a positive integer (got ${maxNodes}).`,
      );
    }
  }
  for (const alias of confinement.fieldAliases ?? []) {
    if (!alias.stripPrefix.trim()) {
      throw new Error(
        `Operation "${opKey}" confinement.fieldAliases entries must declare a non-empty stripPrefix.`,
      );
    }
  }
  if (confinement.tokenScopeCoarserThanBoundResource && !confinement.postFilter) {
    throw new Error(
      `Operation "${opKey}" sets confinement.tokenScopeCoarserThanBoundResource=true without confinement.postFilter; local post-response filtering is required when upstream token scope is coarser than the bound resource.`,
    );
  }
  if (confinement.postFilter) {
    if (!confinement.postFilter.rowField.trim() || !confinement.postFilter.logEvent.trim()) {
      throw new Error(
        `Operation "${opKey}" confinement.postFilter must declare non-empty rowField and logEvent.`,
      );
    }
    const rowFieldSegments = confinement.postFilter.rowField.split(".");
    if (
      rowFieldSegments.some(
        (segment) =>
          segment.length === 0 ||
          /\s/.test(segment) ||
          segment === "__proto__" ||
          segment === "prototype" ||
          segment === "constructor",
      )
    ) {
      throw new Error(
        `Operation "${opKey}" confinement.postFilter.rowField must be a valid dot-separated field path.`,
      );
    }
  }
  if (confinement.filterUnreliable && !confinement.fallbackOperation?.trim()) {
    throw new Error(
      `Operation "${opKey}" declares confinement.filterUnreliable=true without a fallbackOperation.`,
    );
  }
  if (confinement.fallbackOperation !== undefined) {
    const fallbackKey = confinement.fallbackOperation.trim();
    if (!fallbackKey) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation must be non-empty when specified.`,
      );
    }
    if (fallbackKey === opKey) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation cannot reference itself.`,
      );
    }
    const target = overlayOperations[fallbackKey];
    if (!target) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation references unknown overlaid operation "${fallbackKey}".`,
      );
    }
    if (
      target.semantics.access !== "read" &&
      !(target.semantics.access === "dynamic" && Boolean(target.quirks?.dynamicEvaluator))
    ) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation "${fallbackKey}" must be a read or dynamic-read operation (got "${target.semantics.access}").`,
      );
    }
    if (target.confinement?.filterUnreliable) {
      throw new Error(
        `Operation "${opKey}" confinement.fallbackOperation "${fallbackKey}" cannot point to another filterUnreliable operation.`,
      );
    }
  }
  const openApiViews = extractOpenApiRequestViewEnum(openApiDoc, opKey);
  const allowedViews = confinement.modePolicies?.allowedViews;
  if (allowedViews !== undefined) {
    if (allowedViews.length === 0) {
      throw new Error(
        `Operation "${opKey}" confinement.modePolicies.allowedViews must not be empty when specified.`,
      );
    }
    const seen = new Set<string>();
    for (const view of allowedViews) {
      if (!view.trim()) {
        throw new Error(
          `Operation "${opKey}" confinement.modePolicies.allowedViews must not contain empty strings.`,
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
          `Operation "${opKey}" confinement.modePolicies.allowedViews includes unknown view "${view}" (OpenAPI enum: ${openApiViews.join(", ")}).`,
        );
      }
    }
    if (confinement.modePolicies?.traces === "reject-when-scoped" && seen.has("traces")) {
      throw new Error(
        `Operation "${opKey}" confinement.modePolicies.allowedViews cannot include "traces" when traces="reject-when-scoped".`,
      );
    }
  } else if (openApiViews && openApiViews.length > 1) {
    throw new Error(
      `Operation "${opKey}" OpenAPI request body defines multiple view modes (${openApiViews.join(", ")}) and must declare confinement.modePolicies.allowedViews so newly added or cross-resource views do not inherit resource-scoped access.`,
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
}

function isPositiveInteger(value: number): boolean {
  return Number.isInteger(value) && value >= 1;
}

function isValidHttpStatus(status: number): boolean {
  return Number.isInteger(status) && status >= 100 && status <= 599;
}

function validateBlobTransport(
  opKey: string,
  spec: GatekeeperBlobTransportSpec | undefined,
  semantics: GatekeeperOperationExtension["semantics"],
  requestMediaTypes: readonly string[],
  responseMediaTypes: readonly string[],
): void {
  const normalizedRequestTypes = requestMediaTypes.map(normalizeOpenApiMediaType);
  const normalizedResponseTypes = responseMediaTypes.map(normalizeOpenApiMediaType);
  const requiresUploadBlob =
    normalizedRequestTypes.includes("multipart/form-data") ||
    normalizedRequestTypes.includes("application/octet-stream") ||
    semantics.requestCodec === "multipart" ||
    semantics.requestCodec === "octet-stream";
  const requiresDownloadBlob =
    normalizedResponseTypes.includes("multipart/form-data") ||
    normalizedResponseTypes.includes("application/octet-stream") ||
    semantics.responseCodec === "multipart" ||
    semantics.responseCodec === "octet-stream";

  if (requiresUploadBlob && requiresDownloadBlob) {
    throw new Error(
      `Operation "${opKey}" uses multipart/binary transport on both request and response, which cannot be validated by a single blobTransport direction.`,
    );
  }

  const requiredDirection: "upload" | "download" | undefined = requiresUploadBlob
    ? "upload"
    : requiresDownloadBlob
      ? "download"
      : undefined;

  if (requiredDirection && !spec) {
    throw new Error(
      `Operation "${opKey}" uses multipart/binary ${requiredDirection === "upload" ? "request" : "response"} transport and must declare blobTransport with direction="${requiredDirection}" in x-gatekeeper.`,
    );
  }
  if (!spec) return;
  if (!requiredDirection) {
    throw new Error(
      `Operation "${opKey}" declares blobTransport (direction="${spec.direction}") but neither its OpenAPI ${spec.direction === "upload" ? "request" : "response"} media types nor semantics use multipart/binary transport.`,
    );
  }
  if (spec.direction !== requiredDirection) {
    throw new Error(
      `Operation "${opKey}" declares blobTransport.direction="${spec.direction}" but requires direction="${requiredDirection}" for its multipart/binary ${requiredDirection === "upload" ? "request" : "response"}.`,
    );
  }

  if (spec.mediaTypes.length === 0 || spec.mediaTypes.some((m) => !m.trim())) {
    throw new Error(
      `Operation "${opKey}" blobTransport.mediaTypes must contain non-empty strings.`,
    );
  }
  const allowedMediaTypes = new Set(spec.mediaTypes.map(normalizeOpenApiMediaType));
  const selectedCodec =
    spec.direction === "upload" ? semantics.requestCodec : semantics.responseCodec;
  const openApiTypes =
    spec.direction === "upload" ? normalizedRequestTypes : normalizedResponseTypes;
  const requiredMediaTypes =
    selectedCodec === "multipart"
      ? ["multipart/form-data"]
      : selectedCodec === "octet-stream"
        ? ["application/octet-stream"]
        : ["multipart/form-data", "application/octet-stream"].filter((t) =>
            openApiTypes.includes(t),
          );
  for (const requiredMediaType of requiredMediaTypes) {
    if (!allowedMediaTypes.has(requiredMediaType)) {
      throw new Error(
        `Operation "${opKey}" blobTransport.mediaTypes must include "${requiredMediaType}" for its ${spec.direction} transport.`,
      );
    }
  }
  if (!isPositiveInteger(spec.maxBytes)) {
    throw new Error(
      `Operation "${opKey}" blobTransport.maxBytes must be a positive integer (got ${spec.maxBytes}).`,
    );
  }
  if (!isPositiveInteger(spec.timeoutMs)) {
    throw new Error(
      `Operation "${opKey}" blobTransport.timeoutMs must be a positive integer (got ${spec.timeoutMs}).`,
    );
  }

  if (spec.direction === "upload") {
    if (!spec.upload) {
      throw new Error(
        `Operation "${opKey}" blobTransport.direction="upload" requires upload spec.`,
      );
    }
    if (spec.download !== undefined) {
      throw new Error(
        `Operation "${opKey}" blobTransport.direction="upload" must not declare download spec.`,
      );
    }
    const u = spec.upload;
    if (!u.metadataPartName.trim() || !u.metadataFilename.trim()) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload must declare non-empty metadataPartName and metadataFilename.`,
      );
    }
    if (!u.reservedPartNames.includes(u.metadataPartName)) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload.reservedPartNames must include metadataPartName "${u.metadataPartName}".`,
      );
    }
    if (!isPositiveInteger(u.maxParts)) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload.maxParts must be a positive integer (got ${u.maxParts}).`,
      );
    }
    if (!isPositiveInteger(u.maxStoredTotalBytes) || u.maxStoredTotalBytes < spec.maxBytes) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload.maxStoredTotalBytes must be a positive integer >= maxBytes.`,
      );
    }
    if (!isPositiveInteger(u.fileSweepGraceMs)) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload.fileSweepGraceMs must be a positive integer.`,
      );
    }
    if (
      !isPositiveInteger(u.maxPartPreviewBytes) ||
      !isPositiveInteger(u.maxTotalPreviewBytes) ||
      u.maxPartPreviewBytes > u.maxTotalPreviewBytes
    ) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload preview limits must be positive integers with maxPartPreviewBytes <= maxTotalPreviewBytes.`,
      );
    }
    if (!isPositiveInteger(u.maxDescriptionBytes)) {
      throw new Error(
        `Operation "${opKey}" blobTransport.upload.maxDescriptionBytes must be a positive integer.`,
      );
    }
    return;
  }

  if (!spec.download) {
    throw new Error(
      `Operation "${opKey}" blobTransport.direction="download" requires download spec.`,
    );
  }
  if (spec.upload !== undefined) {
    throw new Error(
      `Operation "${opKey}" blobTransport.direction="download" must not declare upload spec.`,
    );
  }
  if (
    spec.download.binaryMediaTypes.length === 0 ||
    spec.download.binaryMediaTypes.some((m) => !m.trim())
  ) {
    throw new Error(
      `Operation "${opKey}" blobTransport.download.binaryMediaTypes must contain non-empty strings.`,
    );
  }
  if (spec.download.binaryExtensions.some((ext) => !ext.startsWith(".") || ext.length < 2)) {
    throw new Error(
      `Operation "${opKey}" blobTransport.download.binaryExtensions entries must start with "." (e.g. ".wasm").`,
    );
  }
}

function toRedactionSegments(
  segments: readonly SensitivePathSegment[],
): readonly RedactionPathSegment[] {
  return segments.map((seg) =>
    seg.kind === "prop" ? { kind: "key", key: seg.name } : seg,
  );
}

function validateWriteOnlyRedaction(
  opKey: string,
  spec: GatekeeperWriteOnlyRedactionSpec | undefined,
  requestSensitivePaths: readonly (readonly SensitivePathSegment[])[],
): void {
  for (const reqPath of requestSensitivePaths) {
    if (reqPath.length === 0 || reqPath[0]!.kind === "array") {
      throw new Error(
        `Operation "${opKey}" has Forge-sensitive request shape "${formatSensitivePath(reqPath)}" that writeOnlyRedaction field paths cannot cover.`,
      );
    }
  }
  if (!spec) {
    if (requestSensitivePaths.length > 0) {
      throw new Error(
        `Operation "${opKey}" accepts Forge-sensitive request fields (${requestSensitivePaths.map(formatSensitivePath).join(", ")}) and must declare writeOnlyRedaction in x-gatekeeper.`,
      );
    }
    return;
  }
  if (spec.fields.length === 0) {
    throw new Error(`Operation "${opKey}" writeOnlyRedaction.fields must be non-empty.`);
  }
  const seen = new Set<string>();
  const parsedPatterns: (readonly RedactionPathSegment[])[] = [];
  for (const field of spec.fields) {
    if (!field.trim()) {
      throw new Error(
        `Operation "${opKey}" writeOnlyRedaction.fields cannot contain empty strings.`,
      );
    }
    if (field !== field.trim()) {
      throw new Error(
        `Operation "${opKey}" writeOnlyRedaction.fields entry "${field}" must not have leading or trailing whitespace.`,
      );
    }
    const parsed = parseRedactionPathPattern(field);
    if (!parsed || parsed.length === 0 || parsed[0]!.kind === "array") {
      throw new Error(
        `Operation "${opKey}" writeOnlyRedaction.fields entry "${field}" has invalid path syntax.`,
      );
    }
    if (seen.has(field)) {
      throw new Error(
        `Operation "${opKey}" writeOnlyRedaction.fields contains duplicate field "${field}".`,
      );
    }
    seen.add(field);
    parsedPatterns.push(parsed);
  }
  for (const reqPath of requestSensitivePaths) {
    const targetSegs = toRedactionSegments(reqPath);
    const covered = parsedPatterns.some((pat) =>
      isSensitivePathCoveredByRedactionPattern(targetSegs, pat),
    );
    if (!covered) {
      throw new Error(
        `Operation "${opKey}" writeOnlyRedaction.fields must cover Forge-sensitive request field "${formatSensitivePath(reqPath)}".`,
      );
    }
  }
  if (!spec.redactInApprovalCard) {
    throw new Error(
      `Operation "${opKey}" writeOnlyRedaction.redactInApprovalCard must be true (fail-closed).`,
    );
  }
  if (!spec.redactInLogsAndErrors) {
    throw new Error(
      `Operation "${opKey}" writeOnlyRedaction.redactInLogsAndErrors must be true (fail-closed).`,
    );
  }
}

function extractOperationForgeOAuthScopes(
  opKey: string,
  method: Method,
  openApiDoc: RawOpenApiDocument,
): readonly string[] | undefined {
  const rawOp = lookupOpenApiOperation(openApiDoc, opKey, `Operation "${opKey}"`);
  const rawScopes =
    "x-forge-oauth-scopes" in rawOp
      ? rawOp["x-forge-oauth-scopes"]
      : method.extension("x-forge-oauth-scopes");
  if (rawScopes === undefined) return undefined;
  if (!Array.isArray(rawScopes)) {
    throw new Error(
      `Operation "${opKey}" declares non-array x-forge-oauth-scopes in OpenAPI.`,
    );
  }
  const normalized = rawScopes
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .map((s) => s.trim());
  return [...new Set(normalized)];
}

function validateOperationOAuthScopes(
  opKey: string,
  sliceSpec: SliceMetadataSpec,
  requiredOAuthScopes: readonly string[] | undefined,
  method: Method,
  openApiDoc: RawOpenApiDocument,
): void {
  if (requiredOAuthScopes !== undefined) {
    if (
      !Array.isArray(requiredOAuthScopes) ||
      requiredOAuthScopes.length === 0 ||
      requiredOAuthScopes.some((s) => typeof s !== "string" || s.trim().length === 0)
    ) {
      throw new Error(
        `Operation "${opKey}" requiredOAuthScopes must be a non-empty array of non-empty strings.`,
      );
    }
  }

  const oauthAnyOf = sliceSpec.dualScope?.oauthAnyOf;
  const baselineScopes: readonly string[] =
    sliceSpec.lifecycle?.baselineOAuthScopes ?? sliceSpec.dualScope?.oauthScopes ?? [];
  const grantableScopes = new Set<string>(baselineScopes);
  if (sliceSpec.lifecycle?.incrementalGrant) {
    for (const s of sliceSpec.lifecycle.incrementalGrant.scopes) grantableScopes.add(s);
  } else {
    for (const group of oauthAnyOf ?? []) {
      for (const s of group) grantableScopes.add(s);
    }
  }

  if (requiredOAuthScopes !== undefined) {
    for (const reqScope of requiredOAuthScopes) {
      if (!grantableScopes.has(reqScope)) {
        throw new Error(
          `Operation "${opKey}" declares requiredOAuthScopes ["${reqScope}"] which is outside slice "${sliceSpec.id}" configured OAuth grants [${[...grantableScopes].toSorted().join(", ")}].`,
        );
      }
      if (
        oauthAnyOf &&
        oauthAnyOf.length > 0 &&
        !oauthAnyOf.some((group) => group.includes(reqScope))
      ) {
        throw new Error(
          `Operation "${opKey}" declares requiredOAuthScopes ["${reqScope}"] which is not admitted by slice "${sliceSpec.id}" oauthAnyOf grant sets.`,
        );
      }
    }
  }

  const specOAuthScopes = extractOperationForgeOAuthScopes(opKey, method, openApiDoc);
  if (specOAuthScopes === undefined) return;
  if (specOAuthScopes.length === 0) {
    throw new Error(
      `Operation "${opKey}" declares an empty x-forge-oauth-scopes list in OpenAPI and cannot be called with OAuth.`,
    );
  }

  if (requiredOAuthScopes !== undefined) {
    const effectiveScopes = new Set<string>([...baselineScopes, ...requiredOAuthScopes]);
    const effectiveSatisfies = [...effectiveScopes].some((s) => specOAuthScopes.includes(s));
    const stepUpSatisfies = requiredOAuthScopes.some((s) => specOAuthScopes.includes(s));
    if (!effectiveSatisfies || !stepUpSatisfies) {
      throw new Error(
        `Operation "${opKey}" requiredOAuthScopes [${requiredOAuthScopes.join(", ")}] (with slice "${sliceSpec.id}" baseline [${baselineScopes.join(", ")}]) do not satisfy OpenAPI x-forge-oauth-scopes [${specOAuthScopes.join(", ")}].`,
      );
    }
    return;
  }

  if (baselineScopes.length > 0) {
    if (!baselineScopes.some((s) => specOAuthScopes.includes(s))) {
      throw new Error(
        `Operation "${opKey}" cannot be satisfied by slice "${sliceSpec.id}" baseline OAuth scopes [${baselineScopes.join(", ")}]; OpenAPI x-forge-oauth-scopes requires one of [${specOAuthScopes.join(", ")}].`,
      );
    }
  } else if (oauthAnyOf && oauthAnyOf.length > 0) {
    for (const group of oauthAnyOf) {
      if (!group.some((s) => specOAuthScopes.includes(s))) {
        throw new Error(
          `Operation "${opKey}" cannot be satisfied by slice "${sliceSpec.id}" oauthAnyOf group [${group.join(", ")}]; OpenAPI x-forge-oauth-scopes requires one of [${specOAuthScopes.join(", ")}].`,
        );
      }
    }
  } else {
    throw new Error(
      `Operation "${opKey}" requires one of OpenAPI x-forge-oauth-scopes [${specOAuthScopes.join(", ")}] but slice "${sliceSpec.id}" declares no baseline OAuth scopes.`,
    );
  }
}

function validateExecutionOutcome(
  opKey: string,
  access: GatekeeperOperationExtension["semantics"]["access"],
  spec: GatekeeperExecutionOutcomeSpec | undefined,
): void {
  if ((access === "write" || access === "dynamic") && !spec) {
    throw new Error(
      `Write/dynamic operation "${opKey}" must declare executionOutcome in x-gatekeeper.`,
    );
  }
  if (!spec) return;

  const retryableSet = new Set<number>();
  for (const status of spec.retryableHttpStatuses) {
    if (!isValidHttpStatus(status)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.retryableHttpStatuses contains invalid HTTP status ${status}.`,
      );
    }
    if (status >= 200 && status <= 299) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.retryableHttpStatuses cannot include 2xx status ${status}; incomplete 2xx responses must remain outcome-unknown.`,
      );
    }
    retryableSet.add(status);
  }
  for (const status of spec.outcomeUnknownHttpStatuses) {
    if (!isValidHttpStatus(status)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.outcomeUnknownHttpStatuses contains invalid HTTP status ${status}.`,
      );
    }
    if (retryableSet.has(status)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome status ${status} cannot appear in both retryableHttpStatuses and outcomeUnknownHttpStatuses.`,
      );
    }
  }
  for (const status of spec.preDispatchRetryableStatuses) {
    if (!isValidHttpStatus(status)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.preDispatchRetryableStatuses contains invalid HTTP status ${status}.`,
      );
    }
  }

  if (!spec.retry5xx) {
    const forbidden5xx = spec.retryableHttpStatuses.filter((status) => status >= 500 && status <= 599);
    if (forbidden5xx.length > 0) {
      throw new Error(
        `Operation "${opKey}" executionOutcome.retryableHttpStatuses cannot include 5xx status(es) [${forbidden5xx.join(", ")}] when retry5xx=false.`,
      );
    }
  }

  if (spec.idempotent !== true) {
    if (spec.retry5xx) {
      throw new Error(
        `Operation "${opKey}" executionOutcome cannot set retry5xx=true unless idempotent=true.`,
      );
    }
    if (!spec.unknownOnPostDispatchTransportError) {
      throw new Error(
        `Operation "${opKey}" executionOutcome cannot set unknownOnPostDispatchTransportError=false unless idempotent=true.`,
      );
    }
    if (retryableSet.has(408)) {
      throw new Error(
        `Operation "${opKey}" executionOutcome cannot include 408 in retryableHttpStatuses unless idempotent=true.`,
      );
    }
  }

  if (spec.claimBeforeApply) {
    if (!spec.unknownOnPostDispatchTransportError) {
      throw new Error(
        `Operation "${opKey}" with claimBeforeApply=true must set unknownOnPostDispatchTransportError=true (fail-closed).`,
      );
    }
    if (spec.retry5xx) {
      throw new Error(
        `Operation "${opKey}" with claimBeforeApply=true must set retry5xx=false (fail-closed).`,
      );
    }
    if (!spec.outcomeUnknownHttpStatuses.includes(408)) {
      throw new Error(
        `Operation "${opKey}" with claimBeforeApply=true must include 408 in outcomeUnknownHttpStatuses (fail-closed).`,
      );
    }
  } else if (
    spec.unknownOnPostDispatchTransportError ||
    spec.outcomeUnknownHttpStatuses.length > 0 ||
    !spec.retry5xx
  ) {
    throw new Error(
      `Operation "${opKey}" executionOutcome can report ActionOutcomeUnknownError and must set claimBeforeApply=true.`,
    );
  }

  if (spec.timeoutMs !== undefined && !isPositiveInteger(spec.timeoutMs)) {
    throw new Error(
      `Operation "${opKey}" executionOutcome.timeoutMs must be a positive integer when provided (got ${spec.timeoutMs}).`,
    );
  }
}

function compileActionFromSpec(
  opKey: string,
  slice: string,
  spec: GatekeeperActionVariantSpec,
  forgeConfirmation: string | undefined,
  dynamicEvaluator?: string,
): CompiledActionPolicy {
  const forgeRequiresConfirmation = typeof forgeConfirmation === "string";
  // Fail-closed invariant: upstream x-forge-require-confirmation always disables auto-approval.
  const autoApprovable = forgeRequiresConfirmation ? false : spec.autoApprovable;
  const clampedByForgeConfirmation = forgeRequiresConfirmation && spec.autoApprovable;
  return {
    tag: spec.actionKind.tag,
    label: spec.actionKind.label,
    operationKey: opKey,
    slice,
    delivery: spec.delivery,
    autoApprovable,
    policyHints: normalizePolicyHints(spec.risk),
    forgeRequiresConfirmation,
    ...(forgeRequiresConfirmation && forgeConfirmation.trim().length > 0
      ? { forgeConfirmationText: forgeConfirmation }
      : {}),
    clampedByForgeConfirmation,
    ...(dynamicEvaluator ? { dynamicEvaluator } : {}),
    ...(spec.stateMapping ? { stateMapping: spec.stateMapping } : {}),
  };
}

function extractTemplateParams(template: string): string[] {
  const params: string[] = [];
  const regex = /\{([a-zA-Z0-9_]+)\}|:([a-zA-Z0-9_]+)/g;
  for (const match of template.matchAll(regex)) {
    const param = match[1] ?? match[2];
    if (param) params.push(param);
  }
  return params;
}

function validateUrlParamsAndTemplates(
  context: string,
  urlOrigin: string,
  urlParams: readonly ResourceUrlParamSpec[],
  templates: readonly string[],
): void {
  if (!urlOrigin.startsWith("https://")) {
    throw new Error(`${context}: urlOrigin "${urlOrigin}" must use https://.`);
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(urlOrigin);
  } catch {
    throw new Error(`${context}: invalid urlOrigin "${urlOrigin}".`);
  }
  if (parsedOrigin.origin !== urlOrigin) {
    throw new Error(
      `${context}: urlOrigin "${urlOrigin}" must not include path or trailing slash.`,
    );
  }
  if (urlParams.length === 0) {
    throw new Error(`${context}: urlParams must not be empty.`);
  }
  const declaredNames = new Set<string>();
  for (const param of urlParams) {
    if (!param.name.trim()) {
      throw new Error(`${context}: urlParam.name must not be empty.`);
    }
    if (declaredNames.has(param.name)) {
      throw new Error(`${context}: duplicate urlParam "${param.name}".`);
    }
    declaredNames.add(param.name);
    try {
      const compiledPattern = new RegExp(param.pattern, param.flags);
      void compiledPattern;
    } catch (err) {
      throw new Error(
        `${context}: invalid regex for urlParam "${param.name}": ${err instanceof Error ? err.message : String(err)}`,
        { cause: err },
      );
    }
    if (param.creatablePattern !== undefined) {
      try {
        const compiledCreatable = new RegExp(param.creatablePattern, param.creatableFlags);
        void compiledCreatable;
      } catch (err) {
        throw new Error(
          `${context}: invalid creatablePattern regex for urlParam "${param.name}": ${err instanceof Error ? err.message : String(err)}`,
          { cause: err },
        );
      }
    }
  }
  for (const template of templates) {
    if (!template.startsWith("/")) {
      throw new Error(`${context}: template "${template}" must start with "/".`);
    }
    for (const paramName of extractTemplateParams(template)) {
      if (!declaredNames.has(paramName)) {
        throw new Error(
          `${context}: template "${template}" references undeclared urlParam "${paramName}".`,
        );
      }
    }
  }
}

/**
 * Validates a slice's `lifecycle` spec against compiled operations.
 */
export function validateSliceLifecycle(
  sliceId: string,
  slice: SliceMetadataSpec,
  compiledOperations: Readonly<Record<string, CompiledOperationMetadata>>,
): void {
  if (!slice.lifecycle) return;
  const lc = slice.lifecycle;
  if (!lc.urlTemplate.startsWith("/")) {
    throw new Error(
      `Slice "${sliceId}" lifecycle.urlTemplate "${lc.urlTemplate}" must start with "/".`,
    );
  }
  if (lc.baselineOAuthScopes.length === 0) {
    throw new Error(`Slice "${sliceId}" lifecycle.baselineOAuthScopes must not be empty.`);
  }
  validateUrlParamsAndTemplates(`Slice "${sliceId}" lifecycle`, lc.urlOrigin, lc.urlParams, [
    lc.urlTemplate,
  ]);
  if (lc.incrementalGrant) {
    const grant = lc.incrementalGrant;
    if (!grant.grantPattern.startsWith(lc.urlOrigin)) {
      throw new Error(
        `Slice "${sliceId}" lifecycle.incrementalGrant.grantPattern "${grant.grantPattern}" must start with "${lc.urlOrigin}".`,
      );
    }
    if (grant.scopes.length === 0) {
      throw new Error(`Slice "${sliceId}" lifecycle.incrementalGrant.scopes must not be empty.`);
    }
    if (grant.pollMs <= 0 || grant.waitMs <= 0) {
      throw new Error(
        `Slice "${sliceId}" lifecycle.incrementalGrant pollMs and waitMs must be > 0.`,
      );
    }
  }
  if (lc.creatable) {
    if (!lc.creation) {
      throw new Error(
        `Slice "${sliceId}" declares lifecycle.creatable=true but creation spec is missing.`,
      );
    }
    const creation = lc.creation;
    if (!compiledOperations[creation.operationKey]) {
      throw new Error(
        `Slice "${sliceId}" lifecycle.creation.operationKey "${creation.operationKey}" does not exist in compiled operations.`,
      );
    }
    if (!creation.fenceStorageKey || !creation.receiptStorageKey || !creation.fencePrefix) {
      throw new Error(
        `Slice "${sliceId}" lifecycle.creation must declare non-empty fenceStorageKey, receiptStorageKey, and fencePrefix.`,
      );
    }
    if (
      creation.conflictHttpStatus < 400 ||
      creation.conflictHttpStatus >= 600 ||
      creation.forbiddenHttpStatus < 400 ||
      creation.forbiddenHttpStatus >= 600
    ) {
      throw new Error(`Slice "${sliceId}" lifecycle.creation HTTP statuses must be 4xx/5xx.`);
    }
    validateUrlParamsAndTemplates(
      `Slice "${sliceId}" lifecycle.creation`,
      lc.urlOrigin,
      lc.urlParams,
      [creation.parentUrlTemplate, ...(creation.acceptedParentUrlTemplates ?? [])],
    );
    const hasCreationTransition = creation.transitions.some(
      (t) => t.from === "pending-creation" && t.to === "bound",
    );
    if (!hasCreationTransition) {
      throw new Error(
        `Slice "${sliceId}" lifecycle.creation.transitions must include a pending-creation -> bound transition.`,
      );
    }
  } else if (lc.creation) {
    throw new Error(`Slice "${sliceId}" lifecycle.creation is present while creatable is false.`);
  }
}

const ACCOUNT_OR_ZONE_SCOPE_RE = /(?:^|\/)\{account_or_zone\}\/\{account_or_zone_id\}(?:\/|$)/;

/**
 * Returns `true` when an OpenAPI path uses Cloudflare's combined
 * `{account_or_zone}/{account_or_zone_id}` adjacent path parameters (as used by
 * DNS, WAF, Rulesets, and similar dual-scoped endpoints).
 */
export function hasAccountOrZoneScope(path: string): boolean {
  return ACCOUNT_OR_ZONE_SCOPE_RE.test(path);
}

/**
 * Returns `true` when an OpenAPI operation's `x-fern-audiences` metadata allows
 * public/SDK Gatekeeper usage. Operations without `x-fern-audiences` (or with an
 * empty list) are public by default; once restricted, the operation must include
 * `"sdk"` (excluding Terraform-only or internal-only audiences).
 */
export function isOperationAllowedForGatekeeperAudience(
  rawOp: Record<string, unknown>,
): boolean {
  const audiences = rawOp["x-fern-audiences"];
  if (audiences === undefined || audiences === null) return true;
  if (typeof audiences === "string") return audiences === "sdk";
  if (Array.isArray(audiences)) {
    return audiences.length === 0 || audiences.includes("sdk");
  }
  return false;
}

/**
 * Fails closed when a policy or scaffold targets an OpenAPI operation restricted
 * to a non-SDK `x-fern-audiences` audience (for example `["terraform"]`).
 */
export function assertGatekeeperAudience(
  rawOp: Record<string, unknown>,
  context: string,
  opKey: string,
): void {
  if (!isOperationAllowedForGatekeeperAudience(rawOp)) {
    throw new Error(
      `${context} entry "${opKey}" targets non-SDK x-fern-audiences (${JSON.stringify(rawOp["x-fern-audiences"])}); only public/SDK Cloudflare API operations are allowed.`,
    );
  }
}

function mirrorSensitiveAnnotationsInValue(
  value: unknown,
  seen = new WeakMap<object, unknown>(),
): unknown {
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    let changed = false;
    const next = value.map((item) => {
      const updated = mirrorSensitiveAnnotationsInValue(item, seen);
      if (updated !== item) changed = true;
      return updated;
    });
    const result = changed ? next : value;
    seen.set(value, result);
    return result;
  }
  const rec = value as Record<string, unknown>;
  const needsMirror = rec["x-sensitive"] === true && rec["x-forge-sensitive"] === undefined;
  let changed = needsMirror;
  let nextObj: Record<string, unknown> | undefined = needsMirror
    ? { ...rec, "x-forge-sensitive": true }
    : undefined;
  for (const [k, v] of Object.entries(rec)) {
    const updated = mirrorSensitiveAnnotationsInValue(v, seen);
    if (updated !== v) {
      if (!nextObj) nextObj = { ...rec };
      nextObj[k] = updated;
      changed = true;
    }
  }
  const result = changed && nextObj ? nextObj : value;
  seen.set(value, result);
  return result;
}

function resolveLocalParameter(
  openApiDoc: RawOpenApiDocument,
  parameter: unknown,
): Record<string, unknown> | undefined {
  if (!isPlainRecord(parameter)) return undefined;
  if (typeof parameter["$ref"] === "string") {
    const ref = parameter["$ref"];
    if (!ref.startsWith("#/")) return undefined;
    try {
      const resolved = resolveOpenApiJsonPointerValue(
        openApiDoc,
        ref,
        "prepareAccountOrZoneOperations",
      );
      return isPlainRecord(resolved) ? resolved : undefined;
    } catch {
      return undefined;
    }
  }
  return parameter;
}

function repairAccountOrZoneParameters(
  openApiDoc: RawOpenApiDocument,
  owner: Record<string, unknown>,
): void {
  const params = owner["parameters"];
  if (!Array.isArray(params)) return;
  const resolved = params.map((param) => resolveLocalParameter(openApiDoc, param));
  const hasScopeParam = resolved.some(
    (param) => param?.["in"] === "path" && param?.["name"] === "account_or_zone",
  );
  if (!hasScopeParam) return;
  const accountIdIndex = resolved.findIndex(
    (param) => param?.["in"] === "path" && param?.["name"] === "account_id",
  );
  if (accountIdIndex < 0) return;
  const targetParam = resolved[accountIdIndex];
  if (!targetParam) return;
  const clonedParams = [...params];
  clonedParams[accountIdIndex] = {
    ...targetParam,
    name: "account_or_zone_id",
  };
  owner["parameters"] = clonedParams;
}

/**
 * Clones an OpenAPI 3.x document and applies pre-Forge upstream spec repairs
 * (adopted from Cloudflare's CLI generator) without mutating the input:
 *
 * 1. Mirrors OpenAPI `x-sensitive: true` onto `x-forge-sensitive: true` when not
 *    already set so Forge exposes standard sensitive fields to redaction checks.
 * 2. Marks hidden operations lacking any `2xx` response with `x-forge-skip: true`
 *    so Forge does not choke on invalid hidden specs.
 * 3. Prepares combined `{account_or_zone}/{account_or_zone_id}` operations by
 *    synthesizing missing `operationId`s, clearing `x-forge-hidden` for active
 *    SDK-grouped endpoints, and repairing paired `account_id` path parameters.
 * 4. Marks known upstream collision entries with `x-forge-skip: true`.
 */
export function prepareOpenApiForForge(
  openApiDoc: RawOpenApiDocument,
  options?: Pick<CompileWithForgeOptions, "openApiCollisions">,
): RawOpenApiDocument {
  const srcPaths = openApiDoc.paths;
  if (!srcPaths || typeof srcPaths !== "object") {
    throw new Error("OpenAPI document is missing a top-level `paths` object.");
  }

  const mirroredComponents =
    openApiDoc["components"] !== undefined
      ? mirrorSensitiveAnnotationsInValue(openApiDoc["components"])
      : undefined;

  const clonedPaths: Record<string, Record<string, unknown>> = {};
  for (const [pathKey, rawPathItem] of Object.entries(srcPaths)) {
    if (!rawPathItem || typeof rawPathItem !== "object") continue;
    const mirroredItem = mirrorSensitiveAnnotationsInValue(rawPathItem) as Record<string, unknown>;
    const clonedItem: Record<string, unknown> = { ...mirroredItem };
    const isAccountOrZone = hasAccountOrZoneScope(pathKey);
    if (isAccountOrZone) {
      repairAccountOrZoneParameters(openApiDoc, clonedItem);
    }

    for (const [verb, op] of Object.entries(mirroredItem)) {
      const verbLower = verb.toLowerCase();
      if (!HTTP_VERBS.has(verbLower) || !op || typeof op !== "object" || Array.isArray(op)) {
        continue;
      }
      const clonedOp: Record<string, unknown> = { ...(op as Record<string, unknown>) };

      // Skip invalid hidden operations that define no 2xx response.
      if (clonedOp["x-forge-hidden"] === true) {
        const responses = isPlainRecord(clonedOp["responses"]) ? clonedOp["responses"] : {};
        const hasSuccessResponse = Object.keys(responses).some((code) => /^2\d\d$/.test(code));
        if (!hasSuccessResponse) {
          clonedOp["x-forge-skip"] = true;
        }
      }

      // Prepare dual-scoped {account_or_zone}/{account_or_zone_id} operations.
      if (isAccountOrZone) {
        const group = clonedOp["x-fern-sdk-group-name"];
        const hasCommandGroup =
          (typeof group === "string" && group.length > 0) ||
          (Array.isArray(group) && group.some((g) => typeof g === "string" && g.length > 0));
        const generatesCommand =
          hasCommandGroup &&
          clonedOp["x-fern-ignore"] !== true &&
          clonedOp["availability"] !== "deprecated";
        if (generatesCommand) {
          if (typeof clonedOp["operationId"] !== "string" || clonedOp["operationId"].length === 0) {
            clonedOp["operationId"] = `${verbLower}:${pathKey}`;
          }
          clonedOp["x-forge-hidden"] = false;
        }
        repairAccountOrZoneParameters(openApiDoc, clonedOp);
      }

      clonedItem[verb] = clonedOp;
    }
    clonedPaths[pathKey] = clonedItem;
  }

  for (const [collisionPath, collisionVerb] of options?.openApiCollisions ?? []) {
    const item = clonedPaths[collisionPath];
    const op = item?.[collisionVerb];
    if (op && typeof op === "object" && !Array.isArray(op)) {
      (op as Record<string, unknown>)["x-forge-skip"] = true;
    }
  }

  return {
    ...openApiDoc,
    ...(mirroredComponents !== undefined ? { components: mirroredComponents } : {}),
    paths: clonedPaths,
  };
}

/**
 * Clones an OpenAPI 3.x document, runs pre-Forge upstream spec repairs, and
 * injects `x-gatekeeper` extensions (plus optional `x-forge-skip` collision
 * markers and `forgeBridge` overrides) before handing the document to
 * `@cloudflare/forge`'s parser.
 */
export function injectGatekeeperExtensions(
  openApiDoc: RawOpenApiDocument,
  overlay: GatekeeperOverlayDocument,
  options?: CompileWithForgeOptions,
): RawOpenApiDocument {
  const prepared = prepareOpenApiForForge(openApiDoc, options);
  const clonedPaths = prepared.paths as Record<string, Record<string, unknown>>;

  for (const pathItem of Object.values(clonedPaths)) {
    for (const [verb, op] of Object.entries(pathItem)) {
      if (
        HTTP_VERBS.has(verb.toLowerCase()) &&
        op &&
        typeof op === "object" &&
        !Array.isArray(op)
      ) {
        const clonedOp = op as Record<string, unknown>;
        delete clonedOp["x-gatekeeper"];
        if (Array.isArray(clonedOp["x-forge-aliases"])) {
          clonedOp["x-forge-aliases"] = clonedOp["x-forge-aliases"].map((alias) => {
            if (!isPlainRecord(alias)) return alias;
            const clonedAlias = { ...alias };
            delete clonedAlias["x-gatekeeper"];
            return clonedAlias;
          });
        }
      }
    }
  }

  for (const [opKey, ext] of Object.entries(overlay.operations)) {
    const spaceIdx = opKey.indexOf(" ");
    if (spaceIdx <= 0) {
      throw new Error(`Invalid overlay operation key "${opKey}"; expected "METHOD /path".`);
    }
    const verb = opKey.slice(0, spaceIdx).toLowerCase();
    const path = opKey.slice(spaceIdx + 1);
    const op = clonedPaths[path]?.[verb];
    if (!op || typeof op !== "object" || Array.isArray(op)) {
      throw new Error(`Overlay operation "${opKey}" was not found in the OpenAPI specification.`);
    }
    const opRec = op as Record<string, unknown>;
    assertGatekeeperAudience(opRec, "Overlay operation", opKey);
    opRec["x-gatekeeper"] = ext;
    if (Array.isArray(opRec["x-forge-aliases"])) {
      const parentConfirm = opRec["x-forge-require-confirmation"];
      const parentHidden = opRec["x-forge-hidden"];
      opRec["x-forge-aliases"] = opRec["x-forge-aliases"].map((alias) => {
        if (!isPlainRecord(alias)) return alias;
        return {
          ...alias,
          "x-gatekeeper": ext,
          ...(parentConfirm !== undefined && alias["x-forge-require-confirmation"] === undefined
            ? { "x-forge-require-confirmation": parentConfirm }
            : {}),
          ...(parentHidden === true && alias["x-forge-hidden"] === undefined
            ? { "x-forge-hidden": true }
            : {}),
        };
      });
    }
    if (ext.forgeBridge?.groupName) {
      opRec["x-forge-group-name"] = ext.forgeBridge.groupName;
    }
    if (ext.forgeBridge?.operationId && !opRec["operationId"]) {
      opRec["operationId"] = ext.forgeBridge.operationId;
    }
  }

  return {
    ...prepared,
    paths: clonedPaths,
  };
}

/**
 * Verifies that a policy document exported from `policy.config.ts` (or JSON)
 * is pure JSON-serializable data with zero functions, getters, symbols, class
 * instances, or unfilled `POLICY_TODO` blanks.
 */
export function assertPurePolicyData(
  value: unknown,
  path = "policy",
  seen = new Set<object>(),
): void {
  if (value === null) return;
  if (typeof value === "string") {
    if (value === POLICY_TODO || value.includes(POLICY_TODO)) {
      throw new Error(
        `Policy contains unfilled POLICY_TODO blank at ${path}. Fill all blanks before compiling.`,
      );
    }
    return;
  }
  if (typeof value === "boolean") return;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error(`Policy value at ${path} must be a finite number.`);
    }
    return;
  }
  if (
    typeof value === "function" ||
    typeof value === "symbol" ||
    typeof value === "bigint"
  ) {
    throw new Error(`Policy must be pure data; disallowed ${typeof value} at ${path}.`);
  }
  if (typeof value === "undefined") {
    throw new Error(`Policy contains undefined value at ${path}.`);
  }
  if (typeof value === "object") {
    if (seen.has(value)) {
      throw new Error(`Policy contains circular reference at ${path}.`);
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        for (let i = 0; i < value.length; i++) {
          assertPurePolicyData(value[i], `${path}[${i}]`, seen);
        }
        return;
      }
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) {
        throw new Error(
          `Policy must contain only plain objects; non-plain object at ${path}.`,
        );
      }
      if (Object.getOwnPropertySymbols(value).length > 0) {
        throw new Error(`Policy must not contain symbol keys at ${path}.`);
      }
      for (const key of Object.keys(value)) {
        const desc = Object.getOwnPropertyDescriptor(value, key);
        if (desc?.get || desc?.set) {
          throw new Error(
            `Policy must be pure data; accessor property at ${path}.${key}.`,
          );
        }
        const propVal = (value as Record<string, unknown>)[key];
        if (propVal !== undefined) {
          assertPurePolicyData(propVal, `${path}.${key}`, seen);
        }
      }
    } finally {
      seen.delete(value);
    }
  }
}

/**
 * Resolves authoring-time `SliceMetadataInput` records from `policy.config.ts`
 * into compiled `SliceMetadataSpec` records by deriving `id` from the map key
 * when omitted.
 */
export function resolvePolicySlices(
  slices: Readonly<Record<string, SliceMetadataInput>>,
): Record<string, SliceMetadataSpec> {
  const resolved: Record<string, SliceMetadataSpec> = {};
  for (const [sliceKey, sliceInput] of Object.entries(slices)) {
    if (sliceInput.id !== undefined && sliceInput.id !== sliceKey) {
      throw new Error(
        `Slice key "${sliceKey}" does not match declared slice.id "${sliceInput.id}".`,
      );
    }
    const { id: _omittedId, ...rest } = sliceInput;
    resolved[sliceKey] = {
      id: sliceKey,
      ...rest,
    };
  }
  return resolved;
}

/**
 * Compiles Gatekeeper runtime metadata by running `@cloudflare/forge`'s
 * Rust/Wasm `parse()` over the enriched OpenAPI document and walking the
 * resulting `Forge` IR while enforcing all fail-closed safety invariants.
 */
export function compileWithForge(
  openApiDoc: RawOpenApiDocument,
  overlay: GatekeeperOverlayDocument,
  options?: CompileWithForgeOptions,
): CompiledForgeCatalog {
  assertPurePolicyData(overlay);
  const resolvedSlices = resolvePolicySlices(overlay.slices);
  validatePlatformClientOperations(openApiDoc, overlay);
  const enriched = injectGatekeeperExtensions(openApiDoc, overlay, options);
  const forge: Forge = parse(JSON.stringify(enriched));

  let totalForgeMethods = 0;
  let totalHiddenMethods = 0;
  let totalConfirmationMethods = 0;

  const operations: Record<string, CompiledOperationMetadata> = {};
  const actions: Record<string, CompiledActionPolicy> = {};
  const matchedKeys = new Set<string>();
  const overlayOperations = new Map<
    string,
    { readonly rawKey: string; readonly ext: GatekeeperOperationExtension }
  >();
  for (const [rawKey, ext] of Object.entries(overlay.operations)) {
    const spaceIdx = rawKey.indexOf(" ");
    if (spaceIdx > 0) {
      overlayOperations.set(
        normalizeMethodKey(rawKey.slice(0, spaceIdx), rawKey.slice(spaceIdx + 1)),
        { rawKey, ext },
      );
    }
  }

  const matchedMethodsByOpKey = new Map<
    string,
    Array<{ groupPath: string; method: (typeof forge.groups)[number]["methods"][number] }>
  >();
  for (const group of forge.groups) {
    const groupPath = group.path.map((segment) => segment.snake()).join(".");
    for (const method of group.methods) {
      totalForgeMethods++;
      if (method.hidden) totalHiddenMethods++;
      if (method.confirmation !== undefined) totalConfirmationMethods++;
      const opKey = normalizeMethodKey(method.httpMethod, method.path);
      if (!overlayOperations.has(opKey)) continue;
      let list = matchedMethodsByOpKey.get(opKey);
      if (!list) {
        list = [];
        matchedMethodsByOpKey.set(opKey, list);
      }
      list.push({ groupPath, method });
    }
  }

  for (const [opKey, matches] of matchedMethodsByOpKey.entries()) {
    const overlayEntry = overlayOperations.get(opKey);
    if (!overlayEntry || matchedKeys.has(overlayEntry.rawKey)) continue;

    // Look up the canonical OpenAPI operation so Forge aliases cannot drop
    // upstream x-forge-require-confirmation or x-forge-hidden metadata.
    const spaceIdx = opKey.indexOf(" ");
    const verb = opKey.slice(0, spaceIdx).toLowerCase();
    const rawPath = opKey.slice(spaceIdx + 1);
    const rawOpCandidate = openApiDoc.paths?.[rawPath]?.[verb];
    const rawOp = isPlainRecord(rawOpCandidate) ? rawOpCandidate : undefined;
    const rawConfirmVal = rawOp?.["x-forge-require-confirmation"];
    const rawConfirmation =
      typeof rawConfirmVal === "string"
        ? rawConfirmVal
        : rawConfirmVal === true
          ? ""
          : undefined;
    const effectiveHidden =
      matches.some((m) => m.method.hidden) || rawOp?.["x-forge-hidden"] === true;
    const effectiveConfirmation =
      rawConfirmation ??
      matches.find((m) => m.method.confirmation !== undefined)?.method.confirmation;
    const primaryMatch =
      matches.find((m) => m.method.confirmation !== undefined) ?? matches[0]!;
    const { groupPath, method } = primaryMatch;

    const ext = overlayEntry.ext;
    if (!resolvedSlices[ext.slice]) {
      throw new Error(
        `Operation "${opKey}" references unknown slice "${ext.slice}" not defined in overlay.slices.`,
      );
    }

    if (effectiveHidden && !ext.quirks?.allowHidden) {
      throw new Error(
        `Operation "${opKey}" is marked x-forge-hidden=true by Forge and requires quirks.allowHidden=true to admit.`,
      );
    }

    const requestMediaTypes = collectRequestMediaTypes(method);
    const responseMediaTypes = collectResponseMediaTypes(method);
      const requestSensitivePaths = collectRequestSensitivePaths(method, enriched, opKey);
      const responseSensitivePaths = collectResponseSensitivePaths(method, enriched, opKey);
    validateConfinement(opKey, ext.confinement, overlay.operations, openApiDoc);
    validateResponseProjection(
      opKey,
      ext.responseProjection,
      ext.semantics,
      responseSensitivePaths,
      openApiDoc,
    );
    validateBlobTransport(
      opKey,
      ext.blobTransport,
      ext.semantics,
      requestMediaTypes,
      responseMediaTypes,
    );
    validateWriteOnlyRedaction(
      opKey,
      ext.writeOnlyRedaction,
      requestSensitivePaths,
    );
    validateExecutionOutcome(opKey, ext.semantics.access, ext.executionOutcome);
    validateOperationOAuthScopes(
      opKey,
      resolvedSlices[ext.slice]!,
      ext.requiredOAuthScopes,
      method,
      openApiDoc,
    );

    const actionTags: string[] = [];
    let resolvedPrimaryStateMapping = ext.stateMapping;
    if (ext.semantics.access === "read" && effectiveConfirmation !== undefined) {
      throw new Error(
        `Operation "${opKey}" declares upstream x-forge-require-confirmation and cannot be classified as access="read"; declare it as a manual write action.`,
      );
    }
    if (ext.semantics.access === "write" || ext.semantics.access === "dynamic") {
      if (!ext.actionKind || !ext.delivery || !ext.risk) {
        throw new Error(
          `Write operation "${opKey}" must declare actionKind, delivery, and risk in x-gatekeeper.`,
        );
      }
      resolvedPrimaryStateMapping = resolveAndValidateStateMapping(
        opKey,
        ext.stateMapping,
        overlay.operations,
        openApiDoc,
      );
      const primaryAction = compileActionFromSpec(
        opKey,
        ext.slice,
        {
          actionKind: ext.actionKind,
          delivery: ext.delivery,
          risk: ext.risk,
          autoApprovable: ext.autoApprovable ?? false,
          ...(resolvedPrimaryStateMapping ? { stateMapping: resolvedPrimaryStateMapping } : {}),
        },
        effectiveConfirmation,
        ext.quirks?.dynamicEvaluator,
      );
      if (actions[primaryAction.tag]) {
        throw new Error(`Duplicate compiled action tag "${primaryAction.tag}" from "${opKey}".`);
      }
      actions[primaryAction.tag] = primaryAction;
      actionTags.push(primaryAction.tag);

      if (ext.variants) {
        for (const variantSpec of Object.values(ext.variants)) {
          const mergedVariantMapping = mergeStateMapping(
            resolvedPrimaryStateMapping,
            variantSpec.stateMapping,
          );
          const variantStateMapping = resolveAndValidateStateMapping(
            opKey,
            mergedVariantMapping,
            overlay.operations,
            openApiDoc,
          );
          const compiledVariant = compileActionFromSpec(
            opKey,
            ext.slice,
            {
              ...variantSpec,
              ...(variantStateMapping ? { stateMapping: variantStateMapping } : {}),
            },
            effectiveConfirmation,
            ext.quirks?.dynamicEvaluator,
          );
          if (actions[compiledVariant.tag]) {
            throw new Error(
              `Duplicate compiled variant action tag "${compiledVariant.tag}" from "${opKey}".`,
            );
          }
          actions[compiledVariant.tag] = compiledVariant;
          actionTags.push(compiledVariant.tag);
        }
      }
    }

    matchedKeys.add(overlayEntry.rawKey);
    operations[opKey] = {
      key: opKey,
      httpMethod: method.httpMethod,
      path: method.path,
      forgeGroup: groupPath || "root",
      forgeMethod: method.name.camel(),
      summary: method.summary,
      deprecated: method.deprecated,
      ...(method.availability ? { availability: method.availability } : {}),
      hidden: effectiveHidden,
      ...(effectiveConfirmation !== undefined ? { confirmation: effectiveConfirmation } : {}),
      apiTokenGroups: extractApiTokenGroups(method),
      requestMediaTypes,
      sensitiveFields: [
        ...new Set([
          ...collectMethodSensitiveFields(method, enriched, opKey),
          ...(ext.writeOnlyRedaction?.fields ?? []),
          ...(ext.responseProjection?.omitFields ?? []),
        ]),
      ].toSorted(),
      family: ext.family,
      slice: ext.slice,
      methodName: ext.methodName,
      dtsSignature: renderCompactDtsSignature(
        method,
        ext.methodName,
        resolvedSlices[ext.slice]?.boundParams ?? [],
        opKey,
        ext.semantics.requestCodec,
      ),
      access: ext.semantics.access,
      dataExposure: ext.semantics.dataExposure,
      actionTags,
      ...(ext.quirks ? { quirks: ext.quirks } : {}),
      ...(resolvedPrimaryStateMapping ? { stateMapping: resolvedPrimaryStateMapping } : {}),
      ...(ext.confinement ? { confinement: ext.confinement } : {}),
      ...(ext.responseProjection
        ? {
            responseProjection: {
              omitFields: [...ext.responseProjection.omitFields].toSorted(),
            },
          }
        : {}),
      ...(ext.blobTransport ? { blobTransport: ext.blobTransport } : {}),
      ...(ext.writeOnlyRedaction ? { writeOnlyRedaction: ext.writeOnlyRedaction } : {}),
      ...(ext.executionOutcome ? { executionOutcome: ext.executionOutcome } : {}),
      ...(ext.requiredOAuthScopes ? { requiredOAuthScopes: ext.requiredOAuthScopes } : {}),
    };
  }

  const missingFromForge = Object.keys(overlay.operations).filter((k) => !matchedKeys.has(k));
  if (missingFromForge.length > 0) {
    throw new Error(
      `The following overlaid operations were not emitted by @cloudflare/forge parse(): ${missingFromForge.join(", ")}`,
    );
  }

  const sortedOperations: Record<string, CompiledOperationMetadata> = {};
  for (const key of Object.keys(operations).toSorted()) {
    sortedOperations[key] = operations[key]!;
  }
  const sortedActions: Record<string, CompiledActionPolicy> = {};
  for (const key of Object.keys(actions).toSorted()) {
    sortedActions[key] = actions[key]!;
  }
  const sortedSlices: Record<string, SliceMetadataSpec> = {};
  for (const id of Object.keys(resolvedSlices).toSorted()) {
    const sliceSpec = resolvedSlices[id]!;
    if (sliceSpec.dualScope) {
      const hasOAuthScopes = (sliceSpec.dualScope.oauthScopes?.length ?? 0) > 0;
      const hasOAuthAnyOf = (sliceSpec.dualScope.oauthAnyOf?.length ?? 0) > 0;
      if (!hasOAuthScopes && !hasOAuthAnyOf) {
        throw new Error(
          `Slice "${id}" dualScope must declare non-empty oauthScopes or oauthAnyOf.`,
        );
      }
      if (
        sliceSpec.dualScope.oauthScopes !== undefined &&
        sliceSpec.dualScope.oauthScopes.length === 0
      ) {
        throw new Error(`Slice "${id}" dualScope.oauthScopes must not be empty.`);
      }
      if (
        sliceSpec.dualScope.oauthAnyOf !== undefined &&
        (sliceSpec.dualScope.oauthAnyOf.length === 0 ||
          sliceSpec.dualScope.oauthAnyOf.some(
            (group) => group.length === 0 || group.some((s) => !s.trim()),
          ))
      ) {
        throw new Error(
          `Slice "${id}" dualScope.oauthAnyOf must contain only non-empty scope alternatives.`,
        );
      }
    }
    validateSliceLifecycle(id, sliceSpec, sortedOperations);
    sortedSlices[id] = sliceSpec;
  }

  const catalog: CompiledForgeCatalog = {
    provenance: {
      forgePackage: `@cloudflare/forge@${options?.forgePackageVersion ?? "0.4.0"}`,
      overlayVersion: overlay.overlay,
      openApiVersion: forge.version,
      ...(options?.openApiUrl ? { openApiUrl: options.openApiUrl } : {}),
      ...(options?.openApiSha256 ? { openApiSha256: options.openApiSha256 } : {}),
      ...(options?.overlaySha256 ? { overlaySha256: options.overlaySha256 } : {}),
      totalForgeGroups: forge.groups.length,
      totalForgeMethods,
      totalHiddenMethods,
      totalConfirmationMethods,
      overlaidOperations: Object.keys(sortedOperations).length,
      compiledActions: Object.keys(sortedActions).length,
      compiledSlices: Object.keys(sortedSlices).length,
    },
    slices: sortedSlices,
    operations: sortedOperations,
    actions: sortedActions,
  };
  return sanitizeCompiledCatalog(catalog);
}

/**
 * Strips any non-ASCII code points (`> U+007F`) from upstream OpenAPI summary
 * prose so Worker release bundle validation (`build-release.ts`) stays ASCII-clean.
 */
export function sanitizeAsciiString(text: string): string {
  const normalized = text
    .replaceAll("\u2018", "'")
    .replaceAll("\u2019", "'")
    .replaceAll("\u201C", '"')
    .replaceAll("\u201D", '"')
    .replaceAll("\u2013", "-")
    .replaceAll("\u2014", "-")
    .replaceAll("\u2026", "...")
    .replaceAll("\u00A0", " ");
  let out = "";
  for (let i = 0; i < normalized.length; i++) {
    if (normalized.charCodeAt(i) <= 0x7f) {
      out += normalized[i];
    }
  }
  return out;
}

function isAsciiOnly(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

const PROSE_CATALOG_STRING_FIELDS = new Set([
  "summary",
  "confirmation",
  "forgeConfirmationText",
  "label",
  "title",
  "description",
  "reason",
]);

const PROSE_MAP_VALUE_FIELDS = new Set([
  "verifiedSpecOmissions",
  "documentedIgnoredReadFields",
]);

const RECORD_MAP_FIELDS = new Set([
  "slices",
  "operations",
  "actions",
  "fieldRules",
  "verifiedSpecOmissions",
  "documentedIgnoredReadFields",
]);

function sanitizeCatalogTree(
  value: unknown,
  path: string,
  options: { proseString: boolean; mapValuesAreProse: boolean; insideRecordMap: boolean },
): unknown {
  if (typeof value === "string") {
    if (options.proseString) {
      return sanitizeAsciiString(value);
    }
    if (!isAsciiOnly(value)) {
      throw new Error(
        `Compiled catalog identifier at "${path}" contains unsupported non-ASCII characters: ${JSON.stringify(value)}.`,
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      sanitizeCatalogTree(item, `${path}[${idx}]`, {
        proseString: options.proseString,
        mapValuesAreProse: false,
        insideRecordMap: false,
      }),
    );
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!isAsciiOnly(k)) {
        throw new Error(
          `Compiled catalog key at "${path}.${k}" contains unsupported non-ASCII characters: ${JSON.stringify(k)}.`,
        );
      }
      const childPath = `${path}.${k}`;
      const childIsProse =
        options.mapValuesAreProse ||
        (!options.insideRecordMap && PROSE_CATALOG_STRING_FIELDS.has(k));
      const childMapValuesAreProse =
        !options.insideRecordMap && PROSE_MAP_VALUE_FIELDS.has(k);
      const childInsideRecordMap =
        !options.insideRecordMap && RECORD_MAP_FIELDS.has(k);
      out[k] = sanitizeCatalogTree(v, childPath, {
        proseString: childIsProse,
        mapValuesAreProse: childMapValuesAreProse,
        insideRecordMap: childInsideRecordMap,
      });
    }
    return out;
  }
  return value;
}

/**
 * Normalizes prose strings in a `CompiledForgeCatalog` to pure ASCII while
 * rejecting non-ASCII machine-readable identifiers and object keys instead of
 * lossily mutating wire field names.
 */
export function sanitizeCompiledCatalog(catalog: CompiledForgeCatalog): CompiledForgeCatalog {
  return sanitizeCatalogTree(catalog, "catalog", {
    proseString: false,
    mapValuesAreProse: false,
    insideRecordMap: false,
  }) as CompiledForgeCatalog;
}

/**
 * Renders a `CompiledForgeCatalog` as a deterministic, ASCII-only TypeScript
 * module exporting `FORGE_PROVENANCE`, `CF_SLICES`, `CF_OPERATIONS`, and `CF_ACTIONS`.
 */
export function renderCompiledCatalogModule(
  catalog: CompiledForgeCatalog,
  options?: RenderCompiledCatalogOptions,
): string {
  const safe = sanitizeCompiledCatalog(catalog);
  const regenerateCmd = options?.regenerateCommand ?? "pnpm run compile:metadata";
  const schemaImport = options?.schemaImportPath ?? "../overlay-policy";
  const provenanceExport = options?.provenanceExportName ?? "FORGE_PROVENANCE";
  const slicesExport = options?.slicesExportName ?? "GATEKEEPER_SLICES";
  const operationsExport = options?.operationsExportName ?? "GATEKEEPER_OPERATIONS";
  const actionsExport = options?.actionsExportName ?? "GATEKEEPER_ACTIONS";
  return [
    "// Generated by scripts/forge-compiler.ts via @cloudflare/forge.",
    `// DO NOT EDIT BY HAND. Run \`${regenerateCmd}\`.`,
    "",
    "import type {",
    "  CompiledActionPolicy,",
    "  CompiledOperationMetadata,",
    "  ForgeCatalogProvenance,",
    "  SliceMetadataSpec,",
    `} from ${JSON.stringify(schemaImport)};`,
    "",
    `/** Provenance metadata recorded during @cloudflare/forge catalog compilation. */`,
    `export const ${provenanceExport}: ForgeCatalogProvenance = ${JSON.stringify(safe.provenance, null, 2)};`,
    "",
    `/** Compiled capability slice specifications indexed by slice ID. */`,
    `export const ${slicesExport}: Readonly<Record<string, SliceMetadataSpec>> = ${JSON.stringify(safe.slices, null, 2)};`,
    "",
    `/** Compiled OpenAPI operation metadata indexed by "METHOD /path". */`,
    `export const ${operationsExport}: Readonly<Record<string, CompiledOperationMetadata>> = ${JSON.stringify(safe.operations, null, 2)};`,
    "",
    `/** Compiled mutating action policies indexed by ActionKind.tag. */`,
    `export const ${actionsExport}: Readonly<Record<string, CompiledActionPolicy>> = ${JSON.stringify(safe.actions, null, 2)};`,
    "",
  ].join("\n");
}

export interface DerivedOpenApiClientOperation {
  readonly operationId: string;
  readonly method: string;
  readonly path: string;
  readonly hidden?: true;
}

const PLATFORM_CLIENT_READ_METHODS = new Set(["get"]);

function parseOperationKey(rawKey: string, context: string): {
  readonly method: string;
  readonly verb: string;
  readonly path: string;
  readonly normalizedKey: string;
} {
  const spaceIdx = rawKey.indexOf(" ");
  if (spaceIdx <= 0 || spaceIdx >= rawKey.length - 1) {
    throw new Error(`Invalid ${context} key "${rawKey}"; expected "METHOD /path".`);
  }
  const verb = rawKey.slice(0, spaceIdx).toLowerCase();
  const path = rawKey.slice(spaceIdx + 1);
  if (!HTTP_VERBS.has(verb) || !path.startsWith("/")) {
    throw new Error(`Invalid ${context} key "${rawKey}"; expected "METHOD /path".`);
  }
  const method = verb.toUpperCase();
  return { method, verb, path, normalizedKey: `${method} ${path}` };
}

function isRawOpenApiOperationHidden(rawOp: Record<string, unknown>): boolean {
  if (rawOp["x-forge-hidden"] === true) {
    return true;
  }
  const aliases = rawOp["x-forge-aliases"];
  if (Array.isArray(aliases)) {
    const named = aliases.filter(
      (alias): alias is Record<string, unknown> =>
        isPlainRecord(alias) &&
        alias["x-forge-skip"] !== true &&
        ((typeof alias["operationId"] === "string" && alias["operationId"].length > 0) ||
          (typeof alias["x-forge-method-name"] === "string" &&
            alias["x-forge-method-name"].length > 0)),
    );
    if (named.length > 0) {
      return named.every((alias) => alias["x-forge-hidden"] === true);
    }
  }
  return false;
}

function validatePlatformClientOperations(
  openApiDoc: RawOpenApiDocument,
  overlay: GatekeeperOverlayDocument,
): void {
  const platformOps = overlay.platformClientOperations;
  if (!platformOps) return;

  const policyOpKeys = new Set<string>();
  for (const rawKey of Object.keys(overlay.operations)) {
    const spaceIdx = rawKey.indexOf(" ");
    if (spaceIdx > 0) {
      policyOpKeys.add(
        normalizeMethodKey(rawKey.slice(0, spaceIdx), rawKey.slice(spaceIdx + 1)),
      );
    }
  }

  const seen = new Set<string>();
  for (const rawKey of platformOps) {
    const { verb, path, normalizedKey } = parseOperationKey(
      rawKey,
      "platformClientOperations",
    );
    if (!PLATFORM_CLIENT_READ_METHODS.has(verb)) {
      throw new Error(
        `platformClientOperations entry "${normalizedKey}" must be a read-only HTTP method (GET/HEAD/OPTIONS); mutating endpoints require a full policy entry in operations.`,
      );
    }
    if (seen.has(normalizedKey)) {
      throw new Error(`Duplicate platformClientOperations entry "${normalizedKey}".`);
    }
    seen.add(normalizedKey);
    if (policyOpKeys.has(normalizedKey)) {
      throw new Error(
        `platformClientOperations entry "${normalizedKey}" is already declared in operations; remove it from platformClientOperations.`,
      );
    }
    const rawOpCandidate = openApiDoc.paths?.[path]?.[verb];
    if (!isPlainRecord(rawOpCandidate)) {
      throw new Error(
        `platformClientOperations entry "${normalizedKey}" was not found in the OpenAPI document.`,
      );
    }
    if (
      typeof rawOpCandidate["operationId"] !== "string" ||
      rawOpCandidate["operationId"].length === 0
    ) {
      throw new Error(
        `platformClientOperations entry "${normalizedKey}" is missing a string operationId in the OpenAPI document.`,
      );
    }
    if (isRawOpenApiOperationHidden(rawOpCandidate)) {
      throw new Error(
        `platformClientOperations entry "${normalizedKey}" is marked x-forge-hidden in the OpenAPI document.`,
      );
    }
    assertGatekeeperAudience(rawOpCandidate, "platformClientOperations", normalizedKey);
  }
}

/**
 * Derives the exact allowlist of JSON REST OpenAPI operations passed to
 * `gatekeeper-openapi-schema --operations` directly from `policy.config.ts`,
 * eliminating any separate hand-maintained `openapi-operations.jsonl` file.
 *
 * Includes:
 * 1. Every read-only internal entry in `overlay.platformClientOperations`.
 * 2. Every operation in `overlay.operations` whose `openapiClient` flag
 *    resolves to `true` (default: `true` when `blobTransport` is absent,
 *    `false` when `blobTransport` is present).
 */
export function deriveOpenApiClientOperations(
  openApiDoc: RawOpenApiDocument,
  overlay: GatekeeperOverlayDocument,
): readonly DerivedOpenApiClientOperation[] {
  assertPurePolicyData(overlay);
  validatePlatformClientOperations(openApiDoc, overlay);

  const entries: DerivedOpenApiClientOperation[] = [];
  const seenOpIds = new Set<string>();

  const appendEntry = (
    rawKey: string,
    context: string,
    allowHidden: boolean,
  ): void => {
    const { method, verb, path, normalizedKey } = parseOperationKey(rawKey, context);
    const rawOpCandidate = openApiDoc.paths?.[path]?.[verb];
    if (!isPlainRecord(rawOpCandidate)) {
      throw new Error(
        `${context} entry "${normalizedKey}" was not found in the OpenAPI document.`,
      );
    }
    const operationId = rawOpCandidate["operationId"];
    if (typeof operationId !== "string" || operationId.length === 0) {
      throw new Error(
        `${context} entry "${normalizedKey}" is missing a string operationId in the OpenAPI document.`,
      );
    }
    if (seenOpIds.has(operationId)) {
      throw new Error(
        `Duplicate OpenAPI operationId "${operationId}" while deriving OpenAPI client allowlist.`,
      );
    }
    seenOpIds.add(operationId);

    const hidden = isRawOpenApiOperationHidden(rawOpCandidate);
    if (hidden && !allowHidden) {
      throw new Error(
        `${context} entry "${normalizedKey}" is marked x-forge-hidden and requires quirks.allowHidden=true.`,
      );
    }
    assertGatekeeperAudience(rawOpCandidate, context, normalizedKey);
    entries.push({
      operationId,
      method,
      path,
      ...(hidden ? { hidden: true as const } : {}),
    });
  };

  for (const rawKey of overlay.platformClientOperations ?? []) {
    appendEntry(rawKey, "platformClientOperations", false);
  }

  for (const [rawKey, ext] of Object.entries(overlay.operations)) {
    const includeInClient = ext.openapiClient ?? ext.blobTransport === undefined;
    if (!includeInClient) continue;
    appendEntry(rawKey, "operations", ext.quirks?.allowHidden === true);
  }

  return entries.toSorted((a, b) => a.operationId.localeCompare(b.operationId));
}

export interface ScaffoldedOperationBlank {
  readonly key: string;
  readonly requiresConfirmation: boolean;
  readonly sensitiveRequestFields: readonly string[];
  readonly sensitiveResponseFields: readonly string[];
  readonly policy: Record<string, unknown>;
}

/**
 * Generates fail-closed `POLICY_TODO` blanks for OpenAPI operations not yet
 * present in `existingPolicy.operations`. Existing operations are preserved
 * untouched; `compileWithForge` rejects any remaining `POLICY_TODO` sentinel.
 */
export function scaffoldPolicyBlanks(
  openApiDoc: RawOpenApiDocument,
  targetOperationKeys: readonly string[],
  existingPolicy?: GatekeeperOverlayDocument,
  options?: Pick<CompileWithForgeOptions, "openApiCollisions">,
): readonly ScaffoldedOperationBlank[] {
  const existingKeys = new Set(
    Object.keys(existingPolicy?.operations ?? {}).map((rawKey) => {
      const spaceIdx = rawKey.indexOf(" ");
      return spaceIdx > 0
        ? normalizeMethodKey(rawKey.slice(0, spaceIdx), rawKey.slice(spaceIdx + 1))
        : rawKey;
    }),
  );

  const preparedDoc = prepareOpenApiForForge(openApiDoc, options);
  const forge: Forge = parse(JSON.stringify(preparedDoc));
  const methodsByKey = new Map<string, Method>();
  for (const group of forge.groups) {
    for (const method of group.methods) {
      const opKey = normalizeMethodKey(method.httpMethod, method.path);
      if (!methodsByKey.has(opKey)) {
        methodsByKey.set(opKey, method);
      }
    }
  }

  const blanks: ScaffoldedOperationBlank[] = [];
  for (const rawKey of targetOperationKeys) {
    const spaceIdx = rawKey.indexOf(" ");
    if (spaceIdx <= 0) {
      throw new Error(`Invalid operation key "${rawKey}"; expected "METHOD /path".`);
    }
    const opKey = normalizeMethodKey(rawKey.slice(0, spaceIdx), rawKey.slice(spaceIdx + 1));
    if (existingKeys.has(opKey)) continue;

    const verb = opKey.slice(0, opKey.indexOf(" ")).toLowerCase();
    const rawPath = opKey.slice(opKey.indexOf(" ") + 1);
    const rawOpCandidate = preparedDoc.paths?.[rawPath]?.[verb];
    const rawOp = isPlainRecord(rawOpCandidate) ? rawOpCandidate : undefined;
    if (!rawOp) {
      throw new Error(`Operation "${opKey}" not found in OpenAPI document.`);
    }
    assertGatekeeperAudience(rawOp, "Scaffold target", opKey);

    const method = methodsByKey.get(opKey);
    const isMutating = verb !== "get" && verb !== "head" && verb !== "options";
    const requiresConfirmation =
      rawOp["x-forge-require-confirmation"] !== undefined ||
      method?.confirmation !== undefined;
    const sensitiveRequestFields = method
      ? collectRequestSensitivePaths(method, preparedDoc, opKey)
          .map(formatSensitivePath)
          .toSorted()
      : [];
    const sensitiveResponseFields = method
      ? collectResponseSensitivePaths(method, preparedDoc, opKey)
          .map(formatSensitivePath)
          .toSorted()
      : [];
    const rawOpId = typeof rawOp["operationId"] === "string" ? rawOp["operationId"] : undefined;
    const rawSummary = typeof rawOp["summary"] === "string" ? rawOp["summary"] : undefined;
    const methodName = rawOpId
      ? rawOpId.replace(/[-_.]+([a-zA-Z0-9])/g, (_, ch: string) => ch.toUpperCase())
      : POLICY_TODO;

    const policy: Record<string, unknown> = {
      family: POLICY_TODO,
      slice: POLICY_TODO,
      methodName,
      semantics: {
        access: isMutating || requiresConfirmation ? "write" : "read",
        dataExposure: POLICY_TODO,
      },
    };

    if (isMutating || requiresConfirmation) {
      policy["actionKind"] = {
        tag: POLICY_TODO,
        label: rawSummary ?? POLICY_TODO,
      };
      policy["delivery"] = "await-decision";
      policy["risk"] = {
        effect: POLICY_TODO,
        reversibility: POLICY_TODO,
        blastRadius: POLICY_TODO,
        costImpact: POLICY_TODO,
        permissionChange: true,
      };
      policy["autoApprovable"] = false;
      policy["executionOutcome"] = NON_IDEMPOTENT_WRITE_OUTCOME;
    }

    if (sensitiveRequestFields.length > 0) {
      policy["writeOnlyRedaction"] = {
        fields: sensitiveRequestFields,
        redactedFormat: "length-only",
        redactInApprovalCard: true,
        redactInLogsAndErrors: true,
        neverReadBack: true,
      };
    }

    if (!isMutating && !requiresConfirmation && sensitiveResponseFields.length > 0) {
      policy["responseProjection"] = {
        omitFields: sensitiveResponseFields,
      };
    }

    blanks.push({
      key: opKey,
      requiresConfirmation,
      sensitiveRequestFields,
      sensitiveResponseFields,
      policy,
    });
  }

  return blanks;
}
