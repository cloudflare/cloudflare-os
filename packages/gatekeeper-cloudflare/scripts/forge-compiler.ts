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
import type {
  CompiledActionPolicy,
  CompiledForgeCatalog,
  CompiledFullReplaceFieldRule,
  CompiledFullReplaceProjection,
  CompiledOperationMetadata,
  ConfiguratorUiModuleSpec,
  GatekeeperActionVariantSpec,
  GatekeeperBlobTransportSpec,
  GatekeeperConfinementSpec,
  GatekeeperExecutionOutcomeSpec,
  GatekeeperFullReplaceProjectionSource,
  GatekeeperOperationExtension,
  GatekeeperOverlayDocument,
  GatekeeperResponseProjectionSpec,
  GatekeeperStateMapping,
  GatekeeperVerifiedSpecOmission,
  GatekeeperWriteOnlyRedactionSpec,
  MetadataActionPolicyHints,
  PayloadCodecKind,
  ResourceUrlParamSpec,
  SliceMetadataSpec,
} from "../src/metadata/overlay-policy.ts";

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

function collectSensitiveFieldsFromType(
  type: Type | undefined,
  seenModels: ReadonlySet<Model>,
  out: Set<string>,
  prefix = "",
): void {
  if (!type) return;
  switch (type.kind) {
    case "model": {
      const model = type.model;
      if (seenModels.has(model)) return;
      const nextSeen = new Set(seenModels);
      nextSeen.add(model);
      collectSensitiveFieldsFromType(model.type, nextSeen, out, prefix);
      break;
    }
    case "array":
      collectSensitiveFieldsFromType(type.elem, seenModels, out, prefix ? `${prefix}[]` : "[]");
      break;
    case "object":
      for (const field of type.fields) {
        const fieldPath = prefix ? `${prefix}.${field.wireName}` : field.wireName;
        if (field.sensitive) {
          out.add(fieldPath);
        }
        collectSensitiveFieldsFromType(field.type, seenModels, out, fieldPath);
      }
      if (type.extra) {
        collectSensitiveFieldsFromType(type.extra, seenModels, out, prefix ? `${prefix}.*` : "*");
      }
      break;
    case "union":
    case "intersection":
      for (const member of type.members) {
        collectSensitiveFieldsFromType(member, seenModels, out, prefix);
      }
      break;
    default:
      break;
  }
}

function collectRequestSensitiveFields(method: Method): string[] {
  const seenModels = new Set<Model>();
  const sensitive = new Set<string>();
  if (method.request) {
    collectSensitiveFieldsFromType(method.request, seenModels, sensitive, "");
  }
  if (method.headers) {
    collectSensitiveFieldsFromType(method.headers, seenModels, sensitive, "");
  }
  if (method.body) {
    for (const content of method.body.contents) {
      collectSensitiveFieldsFromType(content.type, seenModels, sensitive, "");
    }
  }
  return [...sensitive].toSorted();
}

function collectResponseSensitiveFields(method: Method): string[] {
  const seenModels = new Set<Model>();
  const sensitive = new Set<string>();
  for (const response of method.responses) {
    for (const content of response.contents) {
      collectSensitiveFieldsFromType(content.type, seenModels, sensitive, "");
    }
  }
  return [...sensitive].toSorted();
}

function collectMethodSensitiveFields(method: Method): string[] {
  const seenModels = new Set<Model>();
  const sensitive = new Set<string>(collectRequestSensitiveFields(method));
  for (const response of [...method.responses, ...method.errors]) {
    for (const content of response.contents) {
      collectSensitiveFieldsFromType(content.type, seenModels, sensitive, "");
    }
  }
  return [...sensitive].toSorted();
}

function collectRequestMediaTypes(method: Method): string[] {
  if (!method.body) return [];
  return [...new Set(method.body.contents.map((c) => c.mediaType))].toSorted();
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

const MAX_SCHEMA_VARIANTS = 64;

const UNMODELED_SCHEMA_KEYWORDS = [
  "not",
  "if",
  "then",
  "else",
  "dependentRequired",
  "dependentSchemas",
  "dependencies",
  "patternProperties",
  "propertyNames",
  "contains",
  "minContains",
  "maxContains",
  "prefixItems",
  "additionalItems",
  "unevaluatedProperties",
  "unevaluatedItems",
] as const;

interface DereferencedOpenApiSchema {
  readonly type?: string;
  readonly possibleTypes?: readonly string[];
  readonly enumValues?: readonly unknown[];
  readonly items?: DereferencedOpenApiSchema;
  readonly properties: Record<string, unknown>;
  readonly dereferencedProperties?: Readonly<Record<string, DereferencedOpenApiSchema>>;
  readonly required: readonly string[];
  readonly readOnly: boolean;
  readonly writeOnly: boolean;
  readonly additionalProperties?: unknown;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOfs?: readonly number[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly patterns?: readonly string[];
  readonly formats?: readonly string[];
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly minProperties?: number;
  readonly maxProperties?: number;
  readonly collectionType?: string;
  readonly variants?: readonly DereferencedOpenApiSchema[];
  readonly oneOfGroups?: readonly (readonly DereferencedOpenApiSchema[])[];
  readonly unverifiableVariants?: boolean;
  readonly unmodeledKeywords?: readonly string[];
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
      throw new Error(`${context}: OpenAPI $ref "${ref}" could not be resolved at "${segment}".`);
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
  const current = resolveOpenApiJsonPointerValue(openApiDoc, ref, context);
  if (!isPlainRecord(current)) {
    throw new Error(`${context}: OpenAPI $ref "${ref}" did not resolve to a schema object.`);
  }
  return current;
}

function resolveOpenApiSchemaRef(
  openApiDoc: RawOpenApiDocument,
  ref: string,
  context: string,
): Record<string, unknown> | boolean {
  const current = resolveOpenApiJsonPointerValue(openApiDoc, ref, context);
  if (typeof current === "boolean" || isPlainRecord(current)) {
    return current;
  }
  throw new Error(`${context}: OpenAPI $ref "${ref}" did not resolve to a schema object or boolean.`);
}

/**
 * Structural JSON equality per JSON Schema 2020-12 section 4.2.2: object key order is ignored,
 * arrays compare element-by-element, and numbers compare by mathematical value.
 */
function jsonSchemaValuesEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!jsonSchemaValuesEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainRecord(a) && isPlainRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const key of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
      if (!jsonSchemaValuesEqual(a[key], b[key])) return false;
    }
    return true;
  }
  return false;
}

function stripSchemaVariants(schema: DereferencedOpenApiSchema): DereferencedOpenApiSchema {
  if (!schema.variants && !schema.unverifiableVariants && !schema.oneOfGroups) return schema;
  const { variants: _v, unverifiableVariants: _u, oneOfGroups: _o, ...rest } = schema;
  return rest;
}

function attachOneOfGroups(
  schema: DereferencedOpenApiSchema,
  extraGroups: readonly (readonly DereferencedOpenApiSchema[])[] | undefined,
): DereferencedOpenApiSchema {
  if (!extraGroups || extraGroups.length === 0) return schema;
  return {
    ...schema,
    oneOfGroups: [...(schema.oneOfGroups ?? []), ...extraGroups],
  };
}

function mergeAllOfAdditionalProps(a: unknown, b: unknown): unknown {
  if (a === false || b === false) return false;
  if (isPlainRecord(a) && isPlainRecord(b)) return { allOf: [a, b] };
  if (isPlainRecord(a)) return a;
  if (isPlainRecord(b)) return b;
  return b !== undefined ? b : a;
}

function intersectOpenApiTypes(
  aTypes: readonly string[],
  bTypes: readonly string[],
): string[] {
  const result = new Set<string>();
  for (const aType of aTypes) {
    for (const bType of bTypes) {
      if (aType === bType) {
        result.add(aType);
      } else if (
        (aType === "integer" && bType === "number") ||
        (aType === "number" && bType === "integer")
      ) {
        result.add("integer");
      }
    }
  }
  return [...result].toSorted();
}

function mergeAllOfFlatSchemas(
  a: DereferencedOpenApiSchema,
  b: DereferencedOpenApiSchema,
): DereferencedOpenApiSchema {
  let unsatisfiableReason = a.unsatisfiableReason ?? b.unsatisfiableReason;
  const properties: Record<string, unknown> = {};
  const allPropKeys = new Set([...Object.keys(a.properties), ...Object.keys(b.properties)]);
  for (const k of allPropKeys) {
    const inA = k in a.properties;
    const inB = k in b.properties;
    if (inA && inB) {
      properties[k] = { allOf: [a.properties[k], b.properties[k]] };
    } else if (inA) {
      if (b.additionalProperties === false) {
        if (a.required.includes(k)) {
          unsatisfiableReason ??= `allOf branch forbids required property "${k}"`;
        }
      } else if (isPlainRecord(b.additionalProperties)) {
        properties[k] = { allOf: [a.properties[k], b.additionalProperties] };
      } else {
        properties[k] = a.properties[k];
      }
    } else {
      if (a.additionalProperties === false) {
        if (b.required.includes(k)) {
          unsatisfiableReason ??= `allOf branch forbids required property "${k}"`;
        }
      } else if (isPlainRecord(a.additionalProperties)) {
        properties[k] = { allOf: [b.properties[k], a.additionalProperties] };
      } else {
        properties[k] = b.properties[k];
      }
    }
  }
  for (const reqKey of a.required) {
    if (b.additionalProperties === false && !(reqKey in b.properties)) {
      unsatisfiableReason ??= `allOf branch forbids required property "${reqKey}"`;
    }
  }
  for (const reqKey of b.required) {
    if (a.additionalProperties === false && !(reqKey in a.properties)) {
      unsatisfiableReason ??= `allOf branch forbids required property "${reqKey}"`;
    }
  }
  const required = [...new Set([...a.required, ...b.required])].toSorted();
  const readOnly = a.readOnly || b.readOnly;
  const writeOnly = a.writeOnly || b.writeOnly;
  const unmodeledKeywords =
    a.unmodeledKeywords || b.unmodeledKeywords
      ? [...new Set([...(a.unmodeledKeywords ?? []), ...(b.unmodeledKeywords ?? [])])].toSorted()
      : undefined;
  const oneOfGroups =
    a.oneOfGroups || b.oneOfGroups
      ? [...(a.oneOfGroups ?? []), ...(b.oneOfGroups ?? [])]
      : undefined;
  let possibleTypes: readonly string[] | undefined;
  if (a.possibleTypes && b.possibleTypes) {
    const intersection = intersectOpenApiTypes(a.possibleTypes, b.possibleTypes);
    if (intersection.length === 0) {
      unsatisfiableReason ??= `incompatible allOf type intersection (${a.possibleTypes.join("|")} & ${b.possibleTypes.join("|")})`;
      possibleTypes = [];
    } else {
      possibleTypes = intersection;
    }
  } else {
    possibleTypes = a.possibleTypes ?? b.possibleTypes;
  }
  const type =
    possibleTypes && possibleTypes.length > 0
      ? (possibleTypes.find((t) => t !== "null") ?? possibleTypes[0])
      : unsatisfiableReason
        ? undefined
        : (a.type ?? b.type);
  const resolvedPossibleTypes = possibleTypes ?? (type ? [type] : undefined);
  let enumValues: readonly unknown[] | undefined;
  if (a.enumValues !== undefined && b.enumValues !== undefined) {
    enumValues = a.enumValues.filter((av) =>
      b.enumValues!.some((bv) => jsonSchemaValuesEqual(bv, av)),
    );
    if (enumValues.length === 0) {
      unsatisfiableReason ??= "empty allOf enum intersection";
    }
  } else {
    enumValues = a.enumValues ?? b.enumValues;
  }
  const items =
    a.items && b.items ? combineAllOfSchemas(a.items, b.items) : (a.items ?? b.items);
  const additionalProperties = mergeAllOfAdditionalProps(
    a.additionalProperties,
    b.additionalProperties,
  );
  const minimum =
    a.minimum !== undefined && b.minimum !== undefined
      ? Math.max(a.minimum, b.minimum)
      : (a.minimum ?? b.minimum);
  const maximum =
    a.maximum !== undefined && b.maximum !== undefined
      ? Math.min(a.maximum, b.maximum)
      : (a.maximum ?? b.maximum);
  const exclusiveMinimum =
    a.exclusiveMinimum !== undefined && b.exclusiveMinimum !== undefined
      ? Math.max(a.exclusiveMinimum, b.exclusiveMinimum)
      : (a.exclusiveMinimum ?? b.exclusiveMinimum);
  const exclusiveMaximum =
    a.exclusiveMaximum !== undefined && b.exclusiveMaximum !== undefined
      ? Math.min(a.exclusiveMaximum, b.exclusiveMaximum)
      : (a.exclusiveMaximum ?? b.exclusiveMaximum);
  const multipleOfs =
    a.multipleOfs || b.multipleOfs
      ? [...new Set([...(a.multipleOfs ?? []), ...(b.multipleOfs ?? [])])].toSorted((x, y) => x - y)
      : undefined;
  const minLength =
    a.minLength !== undefined && b.minLength !== undefined
      ? Math.max(a.minLength, b.minLength)
      : (a.minLength ?? b.minLength);
  const maxLength =
    a.maxLength !== undefined && b.maxLength !== undefined
      ? Math.min(a.maxLength, b.maxLength)
      : (a.maxLength ?? b.maxLength);
  const patterns =
    a.patterns || b.patterns
      ? [...new Set([...(a.patterns ?? []), ...(b.patterns ?? [])])].toSorted()
      : undefined;
  const formats =
    a.formats || b.formats
      ? [...new Set([...(a.formats ?? []), ...(b.formats ?? [])])].toSorted()
      : undefined;
  const minItems =
    a.minItems !== undefined && b.minItems !== undefined
      ? Math.max(a.minItems, b.minItems)
      : (a.minItems ?? b.minItems);
  const maxItems =
    a.maxItems !== undefined && b.maxItems !== undefined
      ? Math.min(a.maxItems, b.maxItems)
      : (a.maxItems ?? b.maxItems);
  const uniqueItems = Boolean(a.uniqueItems || b.uniqueItems);
  const minProperties =
    a.minProperties !== undefined && b.minProperties !== undefined
      ? Math.max(a.minProperties, b.minProperties)
      : (a.minProperties ?? b.minProperties);
  const maxProperties =
    a.maxProperties !== undefined && b.maxProperties !== undefined
      ? Math.min(a.maxProperties, b.maxProperties)
      : (a.maxProperties ?? b.maxProperties);
  if (
    (minimum !== undefined && maximum !== undefined && minimum > maximum) ||
    (exclusiveMinimum !== undefined && maximum !== undefined && exclusiveMinimum >= maximum) ||
    (minimum !== undefined && exclusiveMaximum !== undefined && minimum >= exclusiveMaximum) ||
    (exclusiveMinimum !== undefined &&
      exclusiveMaximum !== undefined &&
      exclusiveMinimum >= exclusiveMaximum)
  ) {
    unsatisfiableReason ??= "empty numeric range intersection";
  }
  if (minLength !== undefined && maxLength !== undefined && minLength > maxLength) {
    unsatisfiableReason ??= "empty string length range intersection";
  }
  if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) {
    unsatisfiableReason ??= "empty array length range intersection";
  }
  if (minProperties !== undefined && maxProperties !== undefined && minProperties > maxProperties) {
    unsatisfiableReason ??= "empty object property count range intersection";
  }
  const collectionType = a.collectionType ?? b.collectionType;
  return {
    ...(type ? { type } : {}),
    ...(resolvedPossibleTypes ? { possibleTypes: resolvedPossibleTypes } : {}),
    ...(enumValues !== undefined ? { enumValues } : {}),
    ...(items ? { items } : {}),
    properties,
    required,
    readOnly,
    writeOnly,
    ...(additionalProperties !== undefined ? { additionalProperties } : {}),
    ...(minimum !== undefined ? { minimum } : {}),
    ...(maximum !== undefined ? { maximum } : {}),
    ...(exclusiveMinimum !== undefined ? { exclusiveMinimum } : {}),
    ...(exclusiveMaximum !== undefined ? { exclusiveMaximum } : {}),
    ...(multipleOfs && multipleOfs.length > 0 ? { multipleOfs } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(maxLength !== undefined ? { maxLength } : {}),
    ...(patterns && patterns.length > 0 ? { patterns } : {}),
    ...(formats && formats.length > 0 ? { formats } : {}),
    ...(minItems !== undefined ? { minItems } : {}),
    ...(maxItems !== undefined ? { maxItems } : {}),
    ...(uniqueItems ? { uniqueItems } : {}),
    ...(minProperties !== undefined ? { minProperties } : {}),
    ...(maxProperties !== undefined ? { maxProperties } : {}),
    ...(collectionType ? { collectionType } : {}),
    ...(oneOfGroups && oneOfGroups.length > 0 ? { oneOfGroups } : {}),
    ...(unmodeledKeywords && unmodeledKeywords.length > 0 ? { unmodeledKeywords } : {}),
    ...(unsatisfiableReason ? { unsatisfiableReason } : {}),
  };
}

function combineAllOfSchemas(
  a: DereferencedOpenApiSchema,
  b: DereferencedOpenApiSchema,
): DereferencedOpenApiSchema {
  const combinedOneOfGroups =
    a.oneOfGroups || b.oneOfGroups
      ? [...(a.oneOfGroups ?? []), ...(b.oneOfGroups ?? [])]
      : undefined;
  const flat = attachOneOfGroups(
    mergeAllOfFlatSchemas(stripSchemaVariants(a), stripSchemaVariants(b)),
    combinedOneOfGroups,
  );
  if (a.unverifiableVariants || b.unverifiableVariants) {
    return { ...flat, unverifiableVariants: true };
  }
  if (!a.variants && !b.variants) {
    return flat;
  }
  const leftBranches = a.variants ?? [stripSchemaVariants(a)];
  const rightBranches = b.variants ?? [stripSchemaVariants(b)];
  if (leftBranches.length * rightBranches.length > MAX_SCHEMA_VARIANTS) {
    return { ...flat, unverifiableVariants: true };
  }
  const variants: DereferencedOpenApiSchema[] = [];
  for (const lb of leftBranches) {
    for (const rb of rightBranches) {
      variants.push(mergeAllOfFlatSchemas(lb, rb));
    }
  }
  const satisfiable = variants.filter((v) => !v.unsatisfiableReason);
  if (satisfiable.length === 0) {
    return {
      ...flat,
      unsatisfiableReason:
        variants[0]?.unsatisfiableReason ??
        flat.unsatisfiableReason ??
        "all allOf union combinations are unsatisfiable",
    };
  }
  if (satisfiable.length === 1) {
    return attachOneOfGroups(satisfiable[0]!, combinedOneOfGroups);
  }
  return attachOneOfGroups(buildUnionSchema(satisfiable), combinedOneOfGroups);
}

function buildUnionSchema(
  derefVariants: readonly DereferencedOpenApiSchema[],
): DereferencedOpenApiSchema {
  const satisfiableVariants = derefVariants.filter((v) => !v.unsatisfiableReason);
  if (satisfiableVariants.length === 0 && derefVariants.length > 0) {
    return {
      properties: {},
      required: [],
      readOnly: false,
      writeOnly: false,
      unsatisfiableReason: derefVariants[0]!.unsatisfiableReason,
    };
  }
  const effectiveVariants = satisfiableVariants.length > 0 ? satisfiableVariants : derefVariants;
  if (effectiveVariants.length === 1) {
    return effectiveVariants[0]!;
  }
  const variantReadOnly = effectiveVariants.every((v) => v.readOnly);
  const variantWriteOnly = effectiveVariants.every((v) => v.writeOnly);
  const propBuckets = new Map<string, unknown[]>();
  const collectedTypes = new Set<string>();
  let allVariantsTyped = true;
  const collectedEnums: unknown[] = [];
  let allVariantsHaveEnum = true;
  let variantType: string | undefined;
  let variantItems: DereferencedOpenApiSchema | undefined;
  let variantAdditionalProps: unknown;
  let unverifiableVariants = false;
  const collectedUnmodeled = new Set<string>();
  const flattenedVariants: DereferencedOpenApiSchema[] = [];

  for (const v of effectiveVariants) {
    if (v.unmodeledKeywords) {
      for (const kw of v.unmodeledKeywords) collectedUnmodeled.add(kw);
    }
    if (v.unverifiableVariants) {
      unverifiableVariants = true;
    } else if (v.variants && v.variants.length > 0) {
      for (const sub of v.variants) {
        flattenedVariants.push(attachOneOfGroups(sub, v.oneOfGroups));
      }
    } else {
      flattenedVariants.push(attachOneOfGroups(stripSchemaVariants(v), v.oneOfGroups));
    }
    if (!variantType && v.type) variantType = v.type;
    if (v.possibleTypes && v.possibleTypes.length > 0) {
      for (const t of v.possibleTypes) collectedTypes.add(t);
    } else if (v.type) {
      collectedTypes.add(v.type);
    } else {
      allVariantsTyped = false;
    }
    if (v.enumValues !== undefined) {
      for (const ev of v.enumValues) {
      if (!collectedEnums.some((existing) => jsonSchemaValuesEqual(existing, ev))) {
        collectedEnums.push(ev);
      }
      }
    } else {
      allVariantsHaveEnum = false;
    }
    if (!variantItems && v.items) variantItems = v.items;
    for (const [pk, pv] of Object.entries(v.properties)) {
      const bucket = propBuckets.get(pk) ?? [];
      bucket.push(pv);
      propBuckets.set(pk, bucket);
    }
  }
  const variantCanBeObject = (v: DereferencedOpenApiSchema): boolean => {
    if (v.enumValues !== undefined && v.enumValues.length > 0) {
      return v.enumValues.some((ev) => isPlainRecord(ev));
    }
    return (
      v.type === "object" ||
      (v.possibleTypes?.includes("object") ?? false) ||
      Object.keys(v.properties).length > 0 ||
      v.additionalProperties !== undefined ||
      (v.type === undefined && v.possibleTypes === undefined)
    );
  };
  const additionalPropObjectVariants = effectiveVariants.filter(variantCanBeObject);
  if (additionalPropObjectVariants.length > 0) {
    if (additionalPropObjectVariants.every((v) => v.additionalProperties === false)) {
      variantAdditionalProps = false;
    } else if (
      additionalPropObjectVariants.some(
        (v) => v.additionalProperties === true || v.additionalProperties === undefined,
      )
    ) {
      variantAdditionalProps = true;
    } else {
      const extraSchemas = additionalPropObjectVariants
        .map((v) => v.additionalProperties)
        .filter((ap) => isPlainRecord(ap));
      variantAdditionalProps =
        extraSchemas.length === 1
          ? extraSchemas[0]
          : extraSchemas.length > 1
            ? { anyOf: extraSchemas }
            : undefined;
    }
  }
  const variantProps: Record<string, unknown> = {};
  for (const [pk, bucket] of propBuckets.entries()) {
    const mergedBucket = [...bucket];
    for (const v of additionalPropObjectVariants) {
      if (pk in v.properties) continue;
      if (v.additionalProperties === false) continue;
      if (isPlainRecord(v.additionalProperties)) {
        mergedBucket.push(v.additionalProperties);
      } else {
        // Branch permits arbitrary values for properties it does not explicitly declare.
        mergedBucket.push({});
      }
    }
    variantProps[pk] = mergedBucket.length === 1 ? mergedBucket[0] : { anyOf: mergedBucket };
  }
  const variantCommonRequired: string[] = [];
  if (additionalPropObjectVariants.length > 0) {
    const reqSets = additionalPropObjectVariants.map((v) => new Set(v.required));
    for (const candidate of reqSets[0]!) {
      if (reqSets.every((s) => s.has(candidate))) {
        variantCommonRequired.push(candidate);
      }
    }
  }

  const possibleTypes =
    allVariantsTyped && collectedTypes.size > 0 ? [...collectedTypes].toSorted() : undefined;
  const enumValues =
    allVariantsHaveEnum && collectedEnums.length > 0 ? collectedEnums : undefined;
  const resolvedType = allVariantsTyped ? variantType : undefined;
  if (flattenedVariants.length > MAX_SCHEMA_VARIANTS) {
    unverifiableVariants = true;
  }
  return {
    ...(resolvedType ? { type: resolvedType } : {}),
    ...(possibleTypes ? { possibleTypes } : {}),
    ...(enumValues !== undefined ? { enumValues } : {}),
    ...(variantItems ? { items: variantItems } : {}),
    properties: variantProps,
    required: variantCommonRequired.toSorted(),
    readOnly: variantReadOnly,
    writeOnly: variantWriteOnly,
    ...(variantAdditionalProps !== undefined
      ? { additionalProperties: variantAdditionalProps }
      : {}),
    ...(collectedUnmodeled.size > 0
      ? { unmodeledKeywords: [...collectedUnmodeled].toSorted() }
      : {}),
    ...(unverifiableVariants
      ? { unverifiableVariants: true }
      : flattenedVariants.length > 1
        ? { variants: flattenedVariants }
        : {}),
  };
}

function supportsRefSiblings(openApiVersion: string | undefined): boolean {
  if (typeof openApiVersion !== "string") return false;
  const match = /^(\d+)\.(\d+)(?:\.\d+)?(?=$|[-+])/.exec(openApiVersion.trim());
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 3 || (major === 3 && minor >= 1);
}

function derefOpenApiSchema(
  openApiDoc: RawOpenApiDocument,
  rawSchema: unknown,
  context: string,
  seenRefs: ReadonlySet<string> = new Set(),
): DereferencedOpenApiSchema {
  if (rawSchema === false) {
    return {
      properties: {},
      required: [],
      readOnly: false,
      writeOnly: false,
      unsatisfiableReason: "boolean schema false",
    };
  }
  if (rawSchema === true) {
    return { properties: {}, required: [], readOnly: false, writeOnly: false };
  }
  if (!isPlainRecord(rawSchema)) {
    return {
      properties: {},
      required: [],
      readOnly: false,
      writeOnly: false,
      unmodeledKeywords: ["non-object-schema"],
    };
  }
  let nextSeen = seenRefs;
  let current: DereferencedOpenApiSchema | undefined;
  if (typeof rawSchema.$ref === "string") {
    if (!seenRefs.has(rawSchema.$ref)) {
      const mutableSeen = new Set(seenRefs);
      mutableSeen.add(rawSchema.$ref);
      nextSeen = mutableSeen;
      const target = resolveOpenApiSchemaRef(openApiDoc, rawSchema.$ref, context);
      current = derefOpenApiSchema(openApiDoc, target, context, nextSeen);
    }
    if (!supportsRefSiblings(openApiDoc.openapi)) {
      // OpenAPI 3.0.x Reference Objects forbid extending $ref with sibling keywords;
      // any sibling properties MUST be ignored rather than intersected with the target.
      return current ?? { properties: {}, required: [], readOnly: false, writeOnly: false };
    }
  }

  if (Array.isArray(rawSchema.allOf)) {
    for (const item of rawSchema.allOf) {
      const d = derefOpenApiSchema(openApiDoc, item, context, nextSeen);
      current = current ? combineAllOfSchemas(current, d) : d;
    }
  }

  if (Array.isArray(rawSchema.oneOf) && rawSchema.oneOf.length > 0) {
    const oneOfBranches = rawSchema.oneOf.map((v) =>
      derefOpenApiSchema(openApiDoc, v, context, nextSeen),
    );
    const unionSchema: DereferencedOpenApiSchema = {
      ...buildUnionSchema(oneOfBranches),
      oneOfGroups: [oneOfBranches],
    };
    current = current ? combineAllOfSchemas(current, unionSchema) : unionSchema;
  }

  if (Array.isArray(rawSchema.anyOf) && rawSchema.anyOf.length > 0) {
    const unionSchema = buildUnionSchema(
      rawSchema.anyOf.map((v) => derefOpenApiSchema(openApiDoc, v, context, nextSeen)),
    );
    current = current ? combineAllOfSchemas(current, unionSchema) : unionSchema;
  }

  const ownProps = isPlainRecord(rawSchema.properties) ? rawSchema.properties : {};
  const ownRequired = Array.isArray(rawSchema.required)
    ? rawSchema.required.filter((r): r is string => typeof r === "string")
    : [];
  const rawType = typeof rawSchema.type === "string" ? rawSchema.type : undefined;
  const rawTypeList = Array.isArray(rawSchema.type)
    ? rawSchema.type.filter((t): t is string => typeof t === "string")
    : undefined;
  const ownResolvedType = rawType ?? rawTypeList?.find((t) => t !== "null");
  const rawOwnBaseTypes = rawType
    ? [rawType]
    : rawTypeList && rawTypeList.length > 0
      ? rawTypeList
      : undefined;
  // OpenAPI 3.0.3 `nullable: true` widens this schema object's own `type` before
  // combining with any `allOf` / `oneOf` / `anyOf` / `$ref` schemas.
  const ownBaseTypes =
    rawOwnBaseTypes && rawSchema.nullable === true
      ? [...new Set([...rawOwnBaseTypes, "null"])].toSorted()
      : rawOwnBaseTypes;
  const rawEnum = Array.isArray(rawSchema.enum) ? rawSchema.enum : undefined;
  const ownEnumValues =
    "const" in rawSchema
      ? rawEnum
        ? rawEnum.filter((v) => jsonSchemaValuesEqual(v, rawSchema.const))
        : [rawSchema.const]
      : rawEnum;
  const ownItems =
    rawSchema.items !== undefined &&
    (typeof rawSchema.items === "boolean" || isPlainRecord(rawSchema.items))
      ? derefOpenApiSchema(openApiDoc, rawSchema.items, context, nextSeen)
      : undefined;
  const rawMin = typeof rawSchema.minimum === "number" ? rawSchema.minimum : undefined;
  const rawMax = typeof rawSchema.maximum === "number" ? rawSchema.maximum : undefined;
  const ownMinimum =
    rawMin !== undefined && rawSchema.exclusiveMinimum !== true ? rawMin : undefined;
  const ownExclusiveMinimum =
    typeof rawSchema.exclusiveMinimum === "number"
      ? rawSchema.exclusiveMinimum
      : rawSchema.exclusiveMinimum === true && rawMin !== undefined
        ? rawMin
        : undefined;
  const ownMaximum =
    rawMax !== undefined && rawSchema.exclusiveMaximum !== true ? rawMax : undefined;
  const ownExclusiveMaximum =
    typeof rawSchema.exclusiveMaximum === "number"
      ? rawSchema.exclusiveMaximum
      : rawSchema.exclusiveMaximum === true && rawMax !== undefined
        ? rawMax
        : undefined;
  const ownMultipleOfs =
    typeof rawSchema.multipleOf === "number" && rawSchema.multipleOf > 0
      ? [rawSchema.multipleOf]
      : undefined;
  const ownMinLength = typeof rawSchema.minLength === "number" ? rawSchema.minLength : undefined;
  const ownMaxLength = typeof rawSchema.maxLength === "number" ? rawSchema.maxLength : undefined;
  const ownPatterns = typeof rawSchema.pattern === "string" ? [rawSchema.pattern] : undefined;
  const ownFormats = typeof rawSchema.format === "string" ? [rawSchema.format] : undefined;
  const ownMinItems = typeof rawSchema.minItems === "number" ? rawSchema.minItems : undefined;
  const ownMaxItems = typeof rawSchema.maxItems === "number" ? rawSchema.maxItems : undefined;
  const ownMinProperties =
    typeof rawSchema.minProperties === "number" ? rawSchema.minProperties : undefined;
  const ownMaxProperties =
    typeof rawSchema.maxProperties === "number" ? rawSchema.maxProperties : undefined;
  const ownCollectionType =
    typeof rawSchema["x-stainless-collection-type"] === "string"
      ? rawSchema["x-stainless-collection-type"]
      : undefined;
  const ownUnmodeledKeywords: string[] = UNMODELED_SCHEMA_KEYWORDS.filter(
    (kw) => rawSchema[kw] !== undefined,
  );
  if (
    rawSchema.items !== undefined &&
    typeof rawSchema.items !== "boolean" &&
    !isPlainRecord(rawSchema.items)
  ) {
    ownUnmodeledKeywords.push("items");
  }
  let ownUnsatisfiableReason: string | undefined;
  if (ownEnumValues !== undefined && ownEnumValues.length === 0) {
    ownUnsatisfiableReason = "empty enum/const value domain";
  }
  if (
    (ownMinimum !== undefined && ownMaximum !== undefined && ownMinimum > ownMaximum) ||
    (ownExclusiveMinimum !== undefined &&
      ownMaximum !== undefined &&
      ownExclusiveMinimum >= ownMaximum) ||
    (ownMinimum !== undefined &&
      ownExclusiveMaximum !== undefined &&
      ownMinimum >= ownExclusiveMaximum) ||
    (ownExclusiveMinimum !== undefined &&
      ownExclusiveMaximum !== undefined &&
      ownExclusiveMinimum >= ownExclusiveMaximum)
  ) {
    ownUnsatisfiableReason ??= "empty numeric range";
  }
  if (ownMinLength !== undefined && ownMaxLength !== undefined && ownMinLength > ownMaxLength) {
    ownUnsatisfiableReason ??= "empty string length range";
  }
  if (ownMinItems !== undefined && ownMaxItems !== undefined && ownMinItems > ownMaxItems) {
    ownUnsatisfiableReason ??= "empty array length range";
  }
  if (
    ownMinProperties !== undefined &&
    ownMaxProperties !== undefined &&
    ownMinProperties > ownMaxProperties
  ) {
    ownUnsatisfiableReason ??= "empty object property count range";
  }

  const hasOwnConstraint =
    Object.keys(ownProps).length > 0 ||
    ownRequired.length > 0 ||
    ownBaseTypes !== undefined ||
    ownEnumValues !== undefined ||
    ownItems !== undefined ||
    rawSchema.additionalProperties !== undefined ||
    ownMinimum !== undefined ||
    ownMaximum !== undefined ||
    ownExclusiveMinimum !== undefined ||
    ownExclusiveMaximum !== undefined ||
    ownMultipleOfs !== undefined ||
    ownMinLength !== undefined ||
    ownMaxLength !== undefined ||
    ownPatterns !== undefined ||
    ownFormats !== undefined ||
    ownMinItems !== undefined ||
    ownMaxItems !== undefined ||
    Boolean(rawSchema.uniqueItems) ||
    ownMinProperties !== undefined ||
    ownMaxProperties !== undefined ||
    ownCollectionType !== undefined ||
    ownUnmodeledKeywords.length > 0 ||
    ownUnsatisfiableReason !== undefined ||
    Boolean(rawSchema.readOnly) ||
    Boolean(rawSchema.writeOnly);

  if (hasOwnConstraint || !current) {
    const ownSchema: DereferencedOpenApiSchema = {
      ...(ownResolvedType ? { type: ownResolvedType } : {}),
      ...(ownBaseTypes ? { possibleTypes: [...new Set(ownBaseTypes)].toSorted() } : {}),
      ...(ownEnumValues !== undefined ? { enumValues: ownEnumValues } : {}),
      ...(ownItems ? { items: ownItems } : {}),
      properties: ownProps,
      required: [...new Set(ownRequired)].toSorted(),
      readOnly: Boolean(rawSchema.readOnly),
      writeOnly: Boolean(rawSchema.writeOnly),
      ...(rawSchema.additionalProperties !== undefined
        ? { additionalProperties: rawSchema.additionalProperties }
        : {}),
      ...(ownMinimum !== undefined ? { minimum: ownMinimum } : {}),
      ...(ownMaximum !== undefined ? { maximum: ownMaximum } : {}),
      ...(ownExclusiveMinimum !== undefined ? { exclusiveMinimum: ownExclusiveMinimum } : {}),
      ...(ownExclusiveMaximum !== undefined ? { exclusiveMaximum: ownExclusiveMaximum } : {}),
      ...(ownMultipleOfs ? { multipleOfs: ownMultipleOfs } : {}),
      ...(ownMinLength !== undefined ? { minLength: ownMinLength } : {}),
      ...(ownMaxLength !== undefined ? { maxLength: ownMaxLength } : {}),
      ...(ownPatterns ? { patterns: ownPatterns } : {}),
      ...(ownFormats ? { formats: ownFormats } : {}),
      ...(ownMinItems !== undefined ? { minItems: ownMinItems } : {}),
      ...(ownMaxItems !== undefined ? { maxItems: ownMaxItems } : {}),
      ...(rawSchema.uniqueItems ? { uniqueItems: true } : {}),
      ...(ownMinProperties !== undefined ? { minProperties: ownMinProperties } : {}),
      ...(ownMaxProperties !== undefined ? { maxProperties: ownMaxProperties } : {}),
      ...(ownCollectionType ? { collectionType: ownCollectionType } : {}),
      ...(ownUnmodeledKeywords.length > 0 ? { unmodeledKeywords: ownUnmodeledKeywords } : {}),
      ...(ownUnsatisfiableReason ? { unsatisfiableReason: ownUnsatisfiableReason } : {}),
    };
    current = current ? combineAllOfSchemas(current, ownSchema) : ownSchema;
  }

  return current;
}

function isPrimitiveTypeCompatible(readType: string, writeType: string): boolean {
  if (readType === writeType) return true;
  if (readType === "integer" && writeType === "number") return true;
  return false;
}

function isNumericMultipleOf(val: number, divisor: number): boolean {
  const ratio = val / divisor;
  return Number.isFinite(ratio) && Math.abs(ratio - Math.round(ratio)) <= 1e-9;
}

function valueViolatesFlatSchema(val: unknown, schema: DereferencedOpenApiSchema): boolean {
  if (schema.unsatisfiableReason) return true;
  const valType =
    val === null
      ? "null"
      : Array.isArray(val)
        ? "array"
        : typeof val === "number"
          ? Number.isInteger(val)
            ? "integer"
            : "number"
          : typeof val;
  const schemaTypes = schema.possibleTypes ?? (schema.type ? [schema.type] : undefined);
  if (schemaTypes && schemaTypes.length > 0) {
    if (!schemaTypes.some((st) => isPrimitiveTypeCompatible(valType, st))) return true;
  }
  if (schema.enumValues !== undefined) {
    if (!schema.enumValues.some((ev) => jsonSchemaValuesEqual(ev, val))) return true;
  }
  if (typeof val === "number") {
    if (schema.minimum !== undefined && val < schema.minimum) return true;
    if (schema.exclusiveMinimum !== undefined && val <= schema.exclusiveMinimum) return true;
    if (schema.maximum !== undefined && val > schema.maximum) return true;
    if (schema.exclusiveMaximum !== undefined && val >= schema.exclusiveMaximum) return true;
    if (schema.multipleOfs && schema.multipleOfs.some((m) => !isNumericMultipleOf(val, m))) {
      return true;
    }
  }
  if (typeof val === "string") {
    const codePointLen = Array.from(val).length;
    if (schema.minLength !== undefined && codePointLen < schema.minLength) return true;
    if (schema.maxLength !== undefined && codePointLen > schema.maxLength) return true;
  }
  if (Array.isArray(val)) {
    if (schema.minItems !== undefined && val.length < schema.minItems) return true;
    if (schema.maxItems !== undefined && val.length > schema.maxItems) return true;
  }
  if (isPlainRecord(val)) {
    const keys = Object.keys(val);
    if (schema.minProperties !== undefined && keys.length < schema.minProperties) return true;
    if (schema.maxProperties !== undefined && keys.length > schema.maxProperties) return true;
    for (const reqKey of schema.required) {
      if (!(reqKey in val)) return true;
    }
    if (schema.additionalProperties === false) {
      for (const k of keys) {
        if (!(k in schema.properties)) return true;
      }
    }
  }
  return false;
}

/**
 * Normalizes a schema for OpenAPI 3.0.3 request-side matching by stripping properties marked
 * `readOnly: true` (and not `writeOnly: true`) from `required`, recursively across nested
 * properties, `variants`, and `oneOfGroups`. Used before disjointness proofs so a `oneOf` branch
 * that only differs in a `readOnly` required response property is not falsely proven disjoint
 * from a request payload that omits that property.
 */
function normalizeSchemaForRequest(
  openApiDoc: RawOpenApiDocument,
  schema: DereferencedOpenApiSchema,
  context: string,
  depth = 0,
): DereferencedOpenApiSchema {
  if (depth > 8) return schema;
  const resolveProp = (key: string): DereferencedOpenApiSchema | undefined => {
    if (schema.dereferencedProperties && Object.hasOwn(schema.dereferencedProperties, key)) {
      return schema.dereferencedProperties[key];
    }
    if (Object.hasOwn(schema.properties, key)) {
      return derefOpenApiSchema(openApiDoc, schema.properties[key], context);
    }
    if (isPlainRecord(schema.additionalProperties)) {
      return derefOpenApiSchema(openApiDoc, schema.additionalProperties, context);
    }
    return undefined;
  };
  const requestRequired = schema.required.filter((reqKey) => {
    const prop = resolveProp(reqKey);
    return !(prop?.readOnly && !prop.writeOnly);
  });
  const propKeys = new Set<string>([
    ...Object.keys(schema.properties),
    ...(schema.dereferencedProperties ? Object.keys(schema.dereferencedProperties) : []),
  ]);
  let normalizedDerefProps: Record<string, DereferencedOpenApiSchema> | undefined;
  if (propKeys.size > 0) {
    normalizedDerefProps = {};
    for (const key of propKeys) {
      const prop = resolveProp(key);
      if (prop !== undefined) {
        normalizedDerefProps[key] = normalizeSchemaForRequest(
          openApiDoc,
          prop,
          context,
          depth + 1,
        );
      }
    }
  }
  return {
    ...schema,
    required: requestRequired,
    ...(normalizedDerefProps !== undefined
      ? { dereferencedProperties: normalizedDerefProps }
      : {}),
    ...(schema.variants !== undefined
      ? {
          variants: schema.variants.map((v) =>
            normalizeSchemaForRequest(openApiDoc, v, context, depth + 1),
          ),
        }
      : {}),
    ...(schema.oneOfGroups !== undefined
      ? {
          oneOfGroups: schema.oneOfGroups.map((group) =>
            group.map((branch) =>
              normalizeSchemaForRequest(openApiDoc, branch, context, depth + 1),
            ),
          ),
        }
      : {}),
  };
}

function areSchemasProvablyDisjoint(
  openApiDoc: RawOpenApiDocument,
  a: DereferencedOpenApiSchema,
  b: DereferencedOpenApiSchema,
  context: string,
  depth = 0,
): boolean {
  if (depth > 8) return false;
  if (a.unsatisfiableReason || b.unsatisfiableReason) return true;
  if (a.variants && a.variants.length > 0) {
    if (a.unverifiableVariants) return false;
    return a.variants.every((av) =>
      areSchemasProvablyDisjoint(openApiDoc, av, b, context, depth + 1),
    );
  }
  if (b.variants && b.variants.length > 0) {
    if (b.unverifiableVariants) return false;
    return b.variants.every((bv) =>
      areSchemasProvablyDisjoint(openApiDoc, a, bv, context, depth + 1),
    );
  }

  const aTypes = a.possibleTypes ?? (a.type ? [a.type] : undefined);
  const bTypes = b.possibleTypes ?? (b.type ? [b.type] : undefined);
  let commonTypes: readonly string[] | undefined;
  if (aTypes && bTypes) {
    const inter = intersectOpenApiTypes(aTypes, bTypes);
    if (inter.length === 0) return true;
    commonTypes = inter;
  } else {
    commonTypes = aTypes ?? bTypes;
  }

  if (a.enumValues !== undefined && a.enumValues.every((v) => valueViolatesFlatSchema(v, b))) {
    return true;
  }
  if (b.enumValues !== undefined && b.enumValues.every((v) => valueViolatesFlatSchema(v, a))) {
    return true;
  }

  if (
    commonTypes !== undefined &&
    commonTypes.length > 0 &&
    commonTypes.every((t) => t === "integer" || t === "number")
  ) {
    const isIntOnly = commonTypes.every((t) => t === "integer");
    const min =
      a.minimum !== undefined && b.minimum !== undefined
        ? Math.max(a.minimum, b.minimum)
        : (a.minimum ?? b.minimum);
    const max =
      a.maximum !== undefined && b.maximum !== undefined
        ? Math.min(a.maximum, b.maximum)
        : (a.maximum ?? b.maximum);
    const exMin =
      a.exclusiveMinimum !== undefined && b.exclusiveMinimum !== undefined
        ? Math.max(a.exclusiveMinimum, b.exclusiveMinimum)
        : (a.exclusiveMinimum ?? b.exclusiveMinimum);
    const exMax =
      a.exclusiveMaximum !== undefined && b.exclusiveMaximum !== undefined
        ? Math.min(a.exclusiveMaximum, b.exclusiveMaximum)
        : (a.exclusiveMaximum ?? b.exclusiveMaximum);
    const effMin = isIntOnly
      ? Math.max(
          min !== undefined ? Math.ceil(min) : -Infinity,
          exMin !== undefined ? Math.floor(exMin) + 1 : -Infinity,
        )
      : undefined;
    const effMax = isIntOnly
      ? Math.min(
          max !== undefined ? Math.floor(max) : Infinity,
          exMax !== undefined ? Math.ceil(exMax) - 1 : Infinity,
        )
      : undefined;
    if (isIntOnly && effMin !== undefined && effMax !== undefined && effMin > effMax) {
      return true;
    }
    if (
      (min !== undefined && max !== undefined && min > max) ||
      (exMin !== undefined && max !== undefined && exMin >= max) ||
      (min !== undefined && exMax !== undefined && min >= exMax) ||
      (exMin !== undefined && exMax !== undefined && exMin >= exMax)
    ) {
      return true;
    }
  }

  const isStrictlyString = commonTypes?.length === 1 && commonTypes[0] === "string";
  if (isStrictlyString) {
    const minLen =
      a.minLength !== undefined && b.minLength !== undefined
        ? Math.max(a.minLength, b.minLength)
        : (a.minLength ?? b.minLength);
    const maxLen =
      a.maxLength !== undefined && b.maxLength !== undefined
        ? Math.min(a.maxLength, b.maxLength)
        : (a.maxLength ?? b.maxLength);
    if (minLen !== undefined && maxLen !== undefined && minLen > maxLen) return true;
  }

  const isStrictlyArray = commonTypes?.length === 1 && commonTypes[0] === "array";
  if (isStrictlyArray) {
    const minItems =
      a.minItems !== undefined && b.minItems !== undefined
        ? Math.max(a.minItems, b.minItems)
        : (a.minItems ?? b.minItems);
    const maxItems =
      a.maxItems !== undefined && b.maxItems !== undefined
        ? Math.min(a.maxItems, b.maxItems)
        : (a.maxItems ?? b.maxItems);
    if (minItems !== undefined && maxItems !== undefined && minItems > maxItems) return true;
  }

  const isStrictlyObject = commonTypes?.length === 1 && commonTypes[0] === "object";
  if (isStrictlyObject) {
    const minProps =
      a.minProperties !== undefined && b.minProperties !== undefined
        ? Math.max(a.minProperties, b.minProperties)
        : (a.minProperties ?? b.minProperties);
    const maxProps =
      a.maxProperties !== undefined && b.maxProperties !== undefined
        ? Math.min(a.maxProperties, b.maxProperties)
        : (a.maxProperties ?? b.maxProperties);
    if (minProps !== undefined && maxProps !== undefined && minProps > maxProps) return true;

    const checkRequiredAgainstPeer = (
      owner: DereferencedOpenApiSchema,
      peer: DereferencedOpenApiSchema,
    ): boolean => {
      for (const reqKey of owner.required) {
        if (!(reqKey in peer.properties) && peer.additionalProperties === false) {
          return true;
        }
        const ownerRaw =
          reqKey in owner.properties
            ? owner.properties[reqKey]
            : isPlainRecord(owner.additionalProperties)
              ? owner.additionalProperties
              : undefined;
        const peerRaw =
          reqKey in peer.properties
            ? peer.properties[reqKey]
            : isPlainRecord(peer.additionalProperties)
              ? peer.additionalProperties
              : undefined;
    const ownerSub =
      (owner.dereferencedProperties && Object.hasOwn(owner.dereferencedProperties, reqKey)
        ? owner.dereferencedProperties[reqKey]
        : undefined) ??
      (ownerRaw !== undefined
        ? normalizeSchemaForRequest(
            openApiDoc,
            derefOpenApiSchema(openApiDoc, ownerRaw, context),
            context,
            depth + 1,
          )
        : undefined);
    const peerSub =
      (peer.dereferencedProperties && Object.hasOwn(peer.dereferencedProperties, reqKey)
        ? peer.dereferencedProperties[reqKey]
        : undefined) ??
      (peerRaw !== undefined
        ? normalizeSchemaForRequest(
            openApiDoc,
            derefOpenApiSchema(openApiDoc, peerRaw, context),
            context,
            depth + 1,
          )
        : undefined);
    if (ownerSub !== undefined && peerSub !== undefined) {
      if (areSchemasProvablyDisjoint(openApiDoc, ownerSub, peerSub, context, depth + 1)) {
        return true;
      }
    }
      }
      return false;
    };
    if (checkRequiredAgainstPeer(a, b) || checkRequiredAgainstPeer(b, a)) {
      return true;
    }
  }

  return false;
}

function collectReadOnlyObjectSubkeys(
  openApiDoc: RawOpenApiDocument,
  schema: DereferencedOpenApiSchema,
  context: string,
  depth = 0,
): Set<string> {
  const readOnlyKeys = new Set<string>();
  if (depth > 8) return readOnlyKeys;
  if (schema.variants && schema.variants.length > 0) {
    for (const variant of schema.variants) {
      for (const key of collectReadOnlyObjectSubkeys(openApiDoc, variant, context, depth + 1)) {
        readOnlyKeys.add(key);
      }
    }
  }
  if (schema.oneOfGroups && schema.oneOfGroups.length > 0) {
    for (const group of schema.oneOfGroups) {
      for (const branch of group) {
        for (const key of collectReadOnlyObjectSubkeys(openApiDoc, branch, context, depth + 1)) {
          readOnlyKeys.add(key);
        }
      }
    }
  }
  for (const [subKey, rawSubSchema] of Object.entries(schema.properties)) {
    const subProp = derefOpenApiSchema(openApiDoc, rawSubSchema, context);
    if (subProp.readOnly) readOnlyKeys.add(subKey);
  }
  return readOnlyKeys;
}

function schemaAllowsArbitrarySubkeys(schema: DereferencedOpenApiSchema): boolean {
  if (schema.additionalProperties !== false) return true;
  if (schema.variants && schema.variants.some((v) => schemaAllowsArbitrarySubkeys(v))) return true;
  return false;
}

function schemaHasObjectKeywords(schema: DereferencedOpenApiSchema): boolean {
  return (
    Object.keys(schema.properties).length > 0 ||
    schema.required.length > 0 ||
    schema.additionalProperties !== undefined ||
    schema.minProperties !== undefined ||
    schema.maxProperties !== undefined
  );
}

function schemaHasArrayKeywords(schema: DereferencedOpenApiSchema): boolean {
  return (
    schema.items !== undefined ||
    schema.minItems !== undefined ||
    schema.maxItems !== undefined ||
    schema.uniqueItems === true
  );
}

function projectEnumValuesForAllowedSubkeys(
  enumValues: readonly unknown[],
  allowedSubkeys: ReadonlySet<string>,
): unknown[] {
  return enumValues.map((val) => {
    if (!isPlainRecord(val)) return val;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (allowedSubkeys.has(k)) out[k] = v;
    }
    return out;
  });
}

function projectSchemaForAllowedSubkeys(
  schema: DereferencedOpenApiSchema,
  allowedSubkeys: ReadonlySet<string>,
): DereferencedOpenApiSchema {
  const isObjectCandidate =
    schema.type === "object" ||
    schema.possibleTypes?.includes("object") === true ||
    schemaHasObjectKeywords(schema);
  if (!isObjectCandidate && !schema.variants && !schema.oneOfGroups) {
    return schema;
  }
  const properties: Record<string, unknown> = {};
  let strippableNamedKeys = 0;
  for (const [k, rawProp] of Object.entries(schema.properties)) {
    if (allowedSubkeys.has(k)) {
      properties[k] = rawProp;
    } else {
      strippableNamedKeys += 1;
    }
  }
  const readAllowsArbitrary = schema.additionalProperties !== false;
  if (readAllowsArbitrary) {
    const extraPropSchema = isPlainRecord(schema.additionalProperties)
      ? schema.additionalProperties
      : {};
    for (const allowedKey of allowedSubkeys) {
      if (!(allowedKey in properties)) {
        properties[allowedKey] = extraPropSchema;
      }
    }
  }
  const required = schema.required.filter((k) => allowedSubkeys.has(k));
  const projectedMinProperties =
    schema.minProperties !== undefined
      ? readAllowsArbitrary
        ? required.length
        : Math.max(required.length, schema.minProperties - strippableNamedKeys)
      : required.length > 0
        ? required.length
        : undefined;
  const projectedMaxProperties =
    schema.maxProperties !== undefined
      ? Math.min(schema.maxProperties, allowedSubkeys.size)
      : allowedSubkeys.size;
  const projectedEnumValues =
    schema.enumValues !== undefined
      ? projectEnumValuesForAllowedSubkeys(schema.enumValues, allowedSubkeys)
      : undefined;
  const { minProperties: _origMinProperties, ...restSchema } = schema;
  return {
    ...restSchema,
    properties,
    required,
    additionalProperties: false,
    ...(projectedMinProperties !== undefined ? { minProperties: projectedMinProperties } : {}),
    maxProperties: projectedMaxProperties,
    ...(projectedEnumValues !== undefined ? { enumValues: projectedEnumValues } : {}),
    ...(schema.variants !== undefined
      ? {
          variants: schema.variants.map((v) => projectSchemaForAllowedSubkeys(v, allowedSubkeys)),
        }
      : {}),
    ...(schema.oneOfGroups !== undefined
      ? {
          oneOfGroups: schema.oneOfGroups.map((group) =>
            group.map((branch) => projectSchemaForAllowedSubkeys(branch, allowedSubkeys)),
          ),
        }
      : {}),
  };
}

function deriveProjectedAllowedSubkeys(
  openApiDoc: RawOpenApiDocument,
  readProp: DereferencedOpenApiSchema,
  writeVariants: readonly DereferencedOpenApiSchema[],
  context: string,
): string[] | undefined {
  const effType = readProp.type ?? writeVariants.find((w) => w.type)?.type;
  const isObjectCandidate =
    effType === "object" ||
    (effType === undefined &&
      (schemaHasObjectKeywords(readProp) || writeVariants.some(schemaHasObjectKeywords)));
  if (!isObjectCandidate) return undefined;
  const allowsArbitrarySubkeys =
    writeVariants.length > 0
      ? writeVariants.some((w) => schemaAllowsArbitrarySubkeys(w))
      : schemaAllowsArbitrarySubkeys(readProp);
  if (allowsArbitrarySubkeys) return undefined;
  const readOnlyReadSubkeys = collectReadOnlyObjectSubkeys(openApiDoc, readProp, context);
  const subkeys = new Set<string>();
  const sources = writeVariants.some((w) => Object.keys(w.properties).length > 0)
    ? writeVariants
    : [readProp];
  for (const src of sources) {
    for (const [subKey, rawSubSchema] of Object.entries(src.properties)) {
      const subProp = derefOpenApiSchema(openApiDoc, rawSubSchema, context);
      if (!subProp.readOnly && !readOnlyReadSubkeys.has(subKey)) {
        subkeys.add(subKey);
      }
    }
  }
  if (subkeys.size > 0) return [...subkeys].toSorted();
  if (
    readOnlyReadSubkeys.size > 0 ||
    sources.some((src) => Object.keys(src.properties).length > 0)
  ) {
    return [];
  }
  return undefined;
}

function describeReadWriteSchemaIncompatibility(
  openApiDoc: RawOpenApiDocument,
  readSchema: DereferencedOpenApiSchema,
  writeSchema: DereferencedOpenApiSchema,
  fieldPath: string,
  context: string,
  depth = 0,
  projectedAllowedSubkeys?: ReadonlySet<string>,
): string | undefined {
  if (depth > 8) {
    return `${fieldPath}: schema nesting exceeds maximum verifiable depth`;
  }
  if (readSchema.unsatisfiableReason) {
    return `${fieldPath}: read schema is unsatisfiable (${readSchema.unsatisfiableReason})`;
  }
  if (writeSchema.unsatisfiableReason) {
    return `${fieldPath}: write schema is unsatisfiable (${writeSchema.unsatisfiableReason})`;
  }
  if (readSchema.unverifiableVariants || writeSchema.unverifiableVariants) {
    return `${fieldPath}: union variant space exceeds maximum verifiable size (${MAX_SCHEMA_VARIANTS})`;
  }
  if (readSchema.unmodeledKeywords && readSchema.unmodeledKeywords.length > 0) {
    return `${fieldPath}: read schema uses unmodeled JSON Schema keyword(s) [${readSchema.unmodeledKeywords.join(", ")}]`;
  }
  if (writeSchema.unmodeledKeywords && writeSchema.unmodeledKeywords.length > 0) {
    return `${fieldPath}: write schema uses unmodeled JSON Schema keyword(s) [${writeSchema.unmodeledKeywords.join(", ")}]`;
  }
  if (readSchema.variants && readSchema.variants.length > 0) {
    for (let i = 0; i < readSchema.variants.length; i += 1) {
      const branchErr = describeReadWriteSchemaIncompatibility(
        openApiDoc,
        readSchema.variants[i]!,
        writeSchema,
        `${fieldPath}[variant ${i}]`,
        context,
        depth + 1,
        projectedAllowedSubkeys,
      );
      if (branchErr) return branchErr;
    }
    return undefined;
  }
  if (writeSchema.oneOfGroups && writeSchema.oneOfGroups.length > 0) {
    for (const group of writeSchema.oneOfGroups) {
      let matchedAny = false;
      let matchedExclusive = false;
      const groupErrors: string[] = [];
      for (let i = 0; i < group.length; i += 1) {
        const matchErr = describeReadWriteSchemaIncompatibility(
          openApiDoc,
          readSchema,
          group[i]!,
          fieldPath,
          context,
          depth + 1,
          projectedAllowedSubkeys,
        );
        if (matchErr !== undefined) {
          groupErrors.push(matchErr);
          continue;
        }
        matchedAny = true;
        const projectedRead = normalizeSchemaForRequest(
          openApiDoc,
          projectedAllowedSubkeys !== undefined
            ? projectSchemaForAllowedSubkeys(readSchema, projectedAllowedSubkeys)
            : readSchema,
          context,
        );
        const disjointFromSiblings = group.every(
          (sibling, j) =>
            j === i ||
            areSchemasProvablyDisjoint(
              openApiDoc,
              projectedRead,
              normalizeSchemaForRequest(openApiDoc, sibling, context),
              context,
              depth + 1,
            ),
        );
        if (disjointFromSiblings) {
          matchedExclusive = true;
          break;
        }
      }
      if (!matchedAny) {
        return `${fieldPath}: read schema matches none of the ${group.length} write schema variants (${groupErrors[0]})`;
      }
      if (!matchedExclusive) {
        return `${fieldPath}: read schema cannot be proven to match exactly one of ${group.length} write oneOf branches`;
      }
    }
  }
  if (writeSchema.variants && writeSchema.variants.length > 0) {
    const variantErrors: string[] = [];
    for (const writeVariant of writeSchema.variants) {
      const err = describeReadWriteSchemaIncompatibility(
        openApiDoc,
        readSchema,
        writeVariant,
        fieldPath,
        context,
        depth + 1,
        projectedAllowedSubkeys,
      );
      if (!err) return undefined;
      variantErrors.push(err);
    }
    return `${fieldPath}: read schema matches none of the ${writeSchema.variants.length} write schema variants (${variantErrors[0]})`;
  }

  const readTypes = readSchema.possibleTypes ?? (readSchema.type ? [readSchema.type] : undefined);
  const writeTypes =
    writeSchema.possibleTypes ?? (writeSchema.type ? [writeSchema.type] : undefined);

  if (writeTypes && writeTypes.length > 0) {
    if (!readTypes || readTypes.length === 0) {
      return `${fieldPath}: read schema has untyped value while write schema requires ${writeTypes.join(" | ")}`;
    }
    for (const rt of readTypes) {
      if (!writeTypes.some((wt) => isPrimitiveTypeCompatible(rt, wt))) {
        return `${fieldPath}: read type "${rt}" is incompatible with write type(s) ${writeTypes.join(" | ")}`;
      }
    }
  }

  const effectiveReadEnumValues =
    readSchema.enumValues !== undefined && projectedAllowedSubkeys !== undefined
      ? projectEnumValuesForAllowedSubkeys(readSchema.enumValues, projectedAllowedSubkeys)
      : readSchema.enumValues;

  if (writeSchema.enumValues !== undefined) {
    if (effectiveReadEnumValues === undefined) {
      return `${fieldPath}: read schema is unconstrained while write schema restricts enum values`;
    }
    for (const rv of effectiveReadEnumValues) {
      const allowed = writeSchema.enumValues.some((wv) => jsonSchemaValuesEqual(wv, rv));
      if (!allowed) {
        return `${fieldPath}: read enum value ${JSON.stringify(rv)} is not allowed by write schema`;
      }
    }
  }

  const readIsIntegerOnly =
    readTypes !== undefined &&
    readTypes.length > 0 &&
    readTypes.every((t) => t === "integer");
  const hasReadEnum = readSchema.enumValues !== undefined && readSchema.enumValues.length > 0;
  if (writeSchema.minimum !== undefined) {
    const subsumedByEnum =
      hasReadEnum &&
      readSchema.enumValues!.every((v) => typeof v !== "number" || v >= writeSchema.minimum!);
    const subsumedByBounds =
      (readSchema.minimum !== undefined && readSchema.minimum >= writeSchema.minimum) ||
      (readSchema.exclusiveMinimum !== undefined &&
        (readSchema.exclusiveMinimum >= writeSchema.minimum ||
          (readIsIntegerOnly && Math.floor(readSchema.exclusiveMinimum) + 1 >= writeSchema.minimum)));
    if (!subsumedByEnum && !subsumedByBounds) {
      return `${fieldPath}: write schema requires minimum ${writeSchema.minimum} which read schema does not guarantee`;
    }
  }
  if (writeSchema.exclusiveMinimum !== undefined) {
    const subsumedByEnum =
      hasReadEnum &&
      readSchema.enumValues!.every((v) => typeof v !== "number" || v > writeSchema.exclusiveMinimum!);
    const subsumedByBounds =
      (readSchema.exclusiveMinimum !== undefined &&
        readSchema.exclusiveMinimum >= writeSchema.exclusiveMinimum) ||
      (readSchema.minimum !== undefined &&
        (readSchema.minimum > writeSchema.exclusiveMinimum ||
          (readIsIntegerOnly && Math.ceil(readSchema.minimum) > writeSchema.exclusiveMinimum)));
    if (!subsumedByEnum && !subsumedByBounds) {
      return `${fieldPath}: write schema requires exclusiveMinimum ${writeSchema.exclusiveMinimum} which read schema does not guarantee`;
    }
  }
  if (writeSchema.maximum !== undefined) {
    const subsumedByEnum =
      hasReadEnum &&
      readSchema.enumValues!.every((v) => typeof v !== "number" || v <= writeSchema.maximum!);
    const subsumedByBounds =
      (readSchema.maximum !== undefined && readSchema.maximum <= writeSchema.maximum) ||
      (readSchema.exclusiveMaximum !== undefined &&
        (readSchema.exclusiveMaximum <= writeSchema.maximum ||
          (readIsIntegerOnly && Math.ceil(readSchema.exclusiveMaximum) - 1 <= writeSchema.maximum)));
    if (!subsumedByEnum && !subsumedByBounds) {
      return `${fieldPath}: write schema requires maximum ${writeSchema.maximum} which read schema does not guarantee`;
    }
  }
  if (writeSchema.exclusiveMaximum !== undefined) {
    const subsumedByEnum =
      hasReadEnum &&
      readSchema.enumValues!.every((v) => typeof v !== "number" || v < writeSchema.exclusiveMaximum!);
    const subsumedByBounds =
      (readSchema.exclusiveMaximum !== undefined &&
        readSchema.exclusiveMaximum <= writeSchema.exclusiveMaximum) ||
      (readSchema.maximum !== undefined &&
        (readSchema.maximum < writeSchema.exclusiveMaximum ||
          (readIsIntegerOnly && Math.floor(readSchema.maximum) < writeSchema.exclusiveMaximum)));
    if (!subsumedByEnum && !subsumedByBounds) {
      return `${fieldPath}: write schema requires exclusiveMaximum ${writeSchema.exclusiveMaximum} which read schema does not guarantee`;
    }
  }
  if (writeSchema.multipleOfs) {
    for (const wMul of writeSchema.multipleOfs) {
      const subsumedByEnum =
        hasReadEnum &&
        readSchema.enumValues!.every((v) => typeof v !== "number" || isNumericMultipleOf(v, wMul));
      const subsumedByBounds =
        readSchema.multipleOfs !== undefined &&
        readSchema.multipleOfs.some((rMul) => rMul >= wMul && isNumericMultipleOf(rMul, wMul));
      if (!subsumedByEnum && !subsumedByBounds) {
        return `${fieldPath}: write schema requires multipleOf ${wMul} which read schema does not guarantee`;
      }
    }
  }
  if (writeSchema.minLength !== undefined) {
    const subsumedByEnum =
      hasReadEnum &&
      readSchema.enumValues!.every(
        (v) => typeof v !== "string" || Array.from(v).length >= writeSchema.minLength!,
      );
    const subsumedByBounds =
      readSchema.minLength !== undefined && readSchema.minLength >= writeSchema.minLength;
    if (!subsumedByEnum && !subsumedByBounds) {
      return `${fieldPath}: write schema requires minLength ${writeSchema.minLength} which read schema does not guarantee`;
    }
  }
  if (writeSchema.maxLength !== undefined) {
    const subsumedByEnum =
      hasReadEnum &&
      readSchema.enumValues!.every(
        (v) => typeof v !== "string" || Array.from(v).length <= writeSchema.maxLength!,
      );
    const subsumedByBounds =
      readSchema.maxLength !== undefined && readSchema.maxLength <= writeSchema.maxLength;
    if (!subsumedByEnum && !subsumedByBounds) {
      return `${fieldPath}: write schema requires maxLength ${writeSchema.maxLength} which read schema does not guarantee`;
    }
  }
  if (writeSchema.patterns) {
    for (const wPat of writeSchema.patterns) {
      if (!readSchema.patterns?.includes(wPat)) {
        return `${fieldPath}: write schema requires pattern ${JSON.stringify(wPat)} which read schema does not guarantee`;
      }
    }
  }
  if (writeSchema.formats) {
    for (const wFmt of writeSchema.formats) {
      if (!readSchema.formats?.includes(wFmt)) {
        return `${fieldPath}: write schema requires format ${JSON.stringify(wFmt)} which read schema does not guarantee`;
      }
    }
  }

  const readCouldBeArray = readTypes === undefined || readTypes.includes("array");
  const writeAppliesArrayConstraints =
    (writeTypes?.includes("array") ?? false) || schemaHasArrayKeywords(writeSchema);
  if (writeSchema.minItems !== undefined) {
    if (readSchema.minItems === undefined || readSchema.minItems < writeSchema.minItems) {
      return `${fieldPath}: write schema requires minItems ${writeSchema.minItems} which read schema does not guarantee`;
    }
  }
  if (writeSchema.maxItems !== undefined) {
    if (readSchema.maxItems === undefined || readSchema.maxItems > writeSchema.maxItems) {
      return `${fieldPath}: write schema requires maxItems ${writeSchema.maxItems} which read schema does not guarantee`;
    }
  }
  if (writeSchema.uniqueItems === true && readSchema.uniqueItems !== true) {
    return `${fieldPath}: write schema requires uniqueItems=true which read schema does not guarantee`;
  }
  if (readCouldBeArray && writeAppliesArrayConstraints && writeSchema.items) {
    const readItemSchema: DereferencedOpenApiSchema = readSchema.items ?? {
      properties: {},
      required: [],
      readOnly: false,
      writeOnly: false,
    };
    const itemErr = describeReadWriteSchemaIncompatibility(
      openApiDoc,
      readItemSchema,
      writeSchema.items,
      `${fieldPath}[]`,
      context,
      depth + 1,
    );
    if (itemErr) return itemErr;
  }
  if (writeSchema.minProperties !== undefined) {
    const readObj = readTypes === undefined || readTypes.includes("object");
    const writeObj =
      (writeTypes?.includes("object") ?? false) || schemaHasObjectKeywords(writeSchema);
    if (readObj && writeObj) {
      let guaranteedRequiredSurviving = 0;
      let strippableNamedReadKeys = 0;
      for (const [subKey, rawSub] of Object.entries(readSchema.properties)) {
        const readSub = derefOpenApiSchema(openApiDoc, rawSub, context);
        const isStripped =
          readSub.readOnly ||
          (projectedAllowedSubkeys !== undefined && !projectedAllowedSubkeys.has(subKey));
        if (isStripped) {
          strippableNamedReadKeys++;
        } else if (!readSub.writeOnly && readSchema.required.includes(subKey)) {
          guaranteedRequiredSurviving++;
        }
      }
      const readExtra = isPlainRecord(readSchema.additionalProperties)
        ? derefOpenApiSchema(openApiDoc, readSchema.additionalProperties, context)
        : undefined;
      for (const reqKey of readSchema.required) {
        if (reqKey in readSchema.properties) continue;
        if (projectedAllowedSubkeys === undefined || projectedAllowedSubkeys.has(reqKey)) {
          if (!readExtra?.readOnly && !readExtra?.writeOnly) {
            guaranteedRequiredSurviving++;
          }
        }
      }
      let guaranteedFromReadMin = 0;
      if (readSchema.minProperties !== undefined) {
        const readAllowsUnlistedKeys = readSchema.additionalProperties !== false;
        const unlistedKeysMayBeStripped =
          readAllowsUnlistedKeys &&
          (projectedAllowedSubkeys !== undefined || Boolean(readExtra?.readOnly));
        if (!unlistedKeysMayBeStripped) {
          guaranteedFromReadMin = Math.max(0, readSchema.minProperties - strippableNamedReadKeys);
        }
      }
      const guaranteedProjectedMin = Math.max(guaranteedRequiredSurviving, guaranteedFromReadMin);
      if (guaranteedProjectedMin < writeSchema.minProperties) {
        return `${fieldPath}: write schema requires minProperties ${writeSchema.minProperties} which projected read schema does not guarantee (guaranteed ${guaranteedProjectedMin} after projection)`;
      }
    } else if (
      readSchema.minProperties === undefined ||
      readSchema.minProperties < writeSchema.minProperties
    ) {
      return `${fieldPath}: write schema requires minProperties ${writeSchema.minProperties} which read schema does not guarantee`;
    }
  }
  if (writeSchema.maxProperties !== undefined) {
    if (
      readSchema.maxProperties === undefined ||
      readSchema.maxProperties > writeSchema.maxProperties
    ) {
      return `${fieldPath}: write schema requires maxProperties ${writeSchema.maxProperties} which read schema does not guarantee`;
    }
  }

  const readCouldBeObject = readTypes === undefined || readTypes.includes("object");
  const writeAppliesObjectConstraints =
    (writeTypes?.includes("object") ?? false) || schemaHasObjectKeywords(writeSchema);
  if (readCouldBeObject && writeAppliesObjectConstraints) {
    for (const reqKey of writeSchema.required) {
      if (!(reqKey in readSchema.properties)) {
        return `${fieldPath}.${reqKey}: required by write schema but absent from read schema`;
      }
      if (!readSchema.required.includes(reqKey)) {
        return `${fieldPath}.${reqKey}: required by write schema but optional in read schema`;
      }
      const readSub = derefOpenApiSchema(openApiDoc, readSchema.properties[reqKey], context);
      if (readSub.writeOnly) {
        return `${fieldPath}.${reqKey}: required by write schema but marked writeOnly in read schema`;
      }
      if (
        readSub.readOnly &&
        projectedAllowedSubkeys !== undefined &&
        !projectedAllowedSubkeys.has(reqKey)
      ) {
        return `${fieldPath}.${reqKey}: required by write schema but stripped as readOnly from read schema`;
      }
      if (reqKey in writeSchema.properties) {
        const writeSub = derefOpenApiSchema(openApiDoc, writeSchema.properties[reqKey], context);
        if (writeSub.readOnly) {
          return `${fieldPath}.${reqKey}: required by write schema but marked readOnly in write schema`;
        }
      }
    }

    const readAllowsArbitrarySubkeys = readSchema.additionalProperties !== false;
    const writeAllowsArbitrarySubkeys = writeSchema.additionalProperties !== false;

    for (const subKey of Object.keys(readSchema.properties).toSorted()) {
      const readSub = derefOpenApiSchema(openApiDoc, readSchema.properties[subKey], context);
      const isStrippedByProjection =
        projectedAllowedSubkeys !== undefined && !projectedAllowedSubkeys.has(subKey);
      if (readSub.readOnly && isStrippedByProjection) continue;
      if (!(subKey in writeSchema.properties)) {
        if (readSub.readOnly) {
          return `${fieldPath}.${subKey}: readOnly in read schema but cannot be stripped when write schema allows arbitrary additionalProperties`;
        }
        if (writeAllowsArbitrarySubkeys) {
          if (isPlainRecord(writeSchema.additionalProperties)) {
            const extraWrite = derefOpenApiSchema(
              openApiDoc,
              writeSchema.additionalProperties,
              context,
            );
            const subErr = describeReadWriteSchemaIncompatibility(
              openApiDoc,
              readSub,
              extraWrite,
              `${fieldPath}.${subKey}`,
              context,
              depth + 1,
            );
            if (subErr) return subErr;
          }
          continue;
        }
        return `${fieldPath}.${subKey}: present in read schema (not readOnly) but absent from write schema`;
      }
      const writeSub = derefOpenApiSchema(openApiDoc, writeSchema.properties[subKey], context);
      if (writeSub.readOnly || writeSub.writeOnly) {
        return `${fieldPath}.${subKey}: writable in read schema but marked ${writeSub.readOnly ? "readOnly" : "writeOnly"} in write schema`;
      }
      if (!readSub.readOnly && isStrippedByProjection) {
        return `${fieldPath}.${subKey}: writable read subkey is excluded from projected allowedSubkeys`;
      }
      const subErr = describeReadWriteSchemaIncompatibility(
        openApiDoc,
        readSub,
        writeSub,
        `${fieldPath}.${subKey}`,
        context,
        depth + 1,
      );
      if (subErr) return subErr;
    }
    if (readAllowsArbitrarySubkeys && writeSchema.additionalProperties === false) {
      return `${fieldPath}: read schema allows arbitrary additional properties while write schema forbids additionalProperties`;
    }
    if (readAllowsArbitrarySubkeys) {
      const readExtraSchema: DereferencedOpenApiSchema = isPlainRecord(
        readSchema.additionalProperties,
      )
        ? derefOpenApiSchema(openApiDoc, readSchema.additionalProperties, context)
        : { properties: {}, required: [], readOnly: false, writeOnly: false };
      if (!readExtraSchema.readOnly) {
        if (isPlainRecord(writeSchema.additionalProperties)) {
          const writeExtraSchema = derefOpenApiSchema(
            openApiDoc,
            writeSchema.additionalProperties,
            context,
          );
          if (writeExtraSchema.readOnly || writeExtraSchema.writeOnly) {
            return `${fieldPath}.*: additionalProperties writable in read schema but marked ${writeExtraSchema.readOnly ? "readOnly" : "writeOnly"} in write schema`;
          }
          const extraErr = describeReadWriteSchemaIncompatibility(
            openApiDoc,
            readExtraSchema,
            writeExtraSchema,
            `${fieldPath}.*`,
            context,
            depth + 1,
          );
          if (extraErr) return extraErr;
        }
        for (const writeKey of Object.keys(writeSchema.properties).toSorted()) {
          if (writeKey in readSchema.properties) continue;
          const writeSub = derefOpenApiSchema(openApiDoc, writeSchema.properties[writeKey], context);
          if (writeSub.readOnly || writeSub.writeOnly) {
            return `${fieldPath}.${writeKey}: arbitrary read key collides with ${writeSub.readOnly ? "readOnly" : "writeOnly"} write property`;
          }
          const subErr = describeReadWriteSchemaIncompatibility(
            openApiDoc,
            readExtraSchema,
            writeSub,
            `${fieldPath}.${writeKey}`,
            context,
            depth + 1,
          );
          if (subErr) return subErr;
        }
      }
    }
  }

  return undefined;
}

function lookupOpenApiOperation(
  openApiDoc: RawOpenApiDocument,
  targetOpKey: string,
  context: string,
): Record<string, unknown> {
  const spaceIdx = targetOpKey.indexOf(" ");
  if (spaceIdx <= 0) {
    throw new Error(`${context}: invalid OpenAPI operation key "${targetOpKey}".`);
  }
  const verb = targetOpKey.slice(0, spaceIdx).toLowerCase();
  const pathKey = targetOpKey.slice(spaceIdx + 1).trim();
  const pathItem = isPlainRecord(openApiDoc.paths) ? openApiDoc.paths[pathKey] : undefined;
  const opObj = isPlainRecord(pathItem) ? pathItem[verb] : undefined;
  if (!isPlainRecord(opObj)) {
    throw new Error(`${context}: OpenAPI operation "${targetOpKey}" was not found.`);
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
    envelope.properties.result !== undefined
      ? derefOpenApiSchema(openApiDoc, envelope.properties.result, context)
      : envelope;
  if (Object.keys(unwrapped.properties).length === 0) {
    throw new Error(
      `${context}: readOperation "${readOpKey}" 200 schema exposed 0 object properties.`,
    );
  }
  return unwrapped;
}

function selectWriteBodyMedia(
  content: Record<string, unknown>,
  writeOpKey: string,
  context: string,
  requestCodec: PayloadCodecKind | undefined,
): { mediaType: string; media: unknown } {
  const mediaType = selectRequestMediaTypeForCodec(
    Object.keys(content),
    writeOpKey,
    context,
    requestCodec,
  );
  return { mediaType, media: content[mediaType] };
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
  const { mediaType, media } = selectWriteBodyMedia(
    content,
    writeOpKey,
    context,
    requestCodec,
  );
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
      throw new Error(`${context}: writePropertyPaths["${writeOpKey}"] must not be empty.`);
    }
    const isMultipartWrapper = mediaType.toLowerCase() === "multipart/form-data";
    const assertProjectableOuterObject = (
      schema: DereferencedOpenApiSchema,
      seg: string,
      scopeLabel: string,
    ): void => {
      if (schema.unverifiableVariants) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" ${scopeLabel} schema union space exceeds maximum verifiable size (${MAX_SCHEMA_VARIANTS}).`,
        );
      }
      if (schema.unsatisfiableReason) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" ${scopeLabel} schema is unsatisfiable (${schema.unsatisfiableReason}).`,
        );
      }
      if (schema.unmodeledKeywords && schema.unmodeledKeywords.length > 0) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" ${scopeLabel} before "${propertyPath}" uses unmodeled JSON Schema keyword(s) [${schema.unmodeledKeywords.join(", ")}]; cannot safely project.`,
        );
      }
      if (schema.readOnly) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" ${scopeLabel} before "${propertyPath}" is marked readOnly; cannot safely project.`,
        );
      }
      const schemaTypes =
        schema.possibleTypes && schema.possibleTypes.length > 0
          ? schema.possibleTypes
          : schema.type
            ? [schema.type]
            : undefined;
      if (schemaTypes && !schemaTypes.includes("object")) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" ${scopeLabel} before "${propertyPath}" does not accept object type (${schemaTypes.join(" | ")}); cannot safely project.`,
        );
      }
      const outerConstraints: string[] = [];
      if (schema.minProperties !== undefined) {
        outerConstraints.push(`minProperties=${schema.minProperties}`);
      }
      if (schema.maxProperties !== undefined) {
        outerConstraints.push(`maxProperties=${schema.maxProperties}`);
      }
      if (schema.enumValues !== undefined) {
        outerConstraints.push("enum");
      }
      if (
        isMultipartWrapper &&
        schema.additionalProperties !== undefined &&
        schema.additionalProperties !== true
      ) {
        outerConstraints.push("additionalProperties");
      }
      if (outerConstraints.length > 0) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" ${scopeLabel} before "${propertyPath}" declares outer object constraint(s) [${outerConstraints.join(", ")}] that cannot be verified after projecting into "${seg}".`,
        );
      }
      const extraRequired = schema.required.filter((reqKey) => reqKey !== seg);
      if (extraRequired.length > 0) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" ${scopeLabel} requires additional outer field(s) [${extraRequired.join(", ")}] alongside "${seg}" before "${propertyPath}"; cannot safely project.`,
        );
      }
    };
    const projectOneOfGroupsThroughProperty = (
      groups: readonly (readonly DereferencedOpenApiSchema[])[],
      seg: string,
    ): readonly (readonly DereferencedOpenApiSchema[])[] => {
      const projectedGroups: (readonly DereferencedOpenApiSchema[])[] = [];
      for (const group of groups) {
        const candidates: DereferencedOpenApiSchema[] = [];
        for (const branch of group) {
          if (branch.unsatisfiableReason) continue;
          const branchTypes =
            branch.possibleTypes && branch.possibleTypes.length > 0
              ? branch.possibleTypes
              : branch.type
                ? [branch.type]
                : undefined;
          if (branchTypes && !branchTypes.includes("object")) continue;
          if (branch.unmodeledKeywords && branch.unmodeledKeywords.length > 0) {
            throw new Error(
              `${context}: writeOperation "${writeOpKey}" has an outer oneOf branch with unmodeled keywords [${branch.unmodeledKeywords.join(", ")}] before "${propertyPath}"; cannot prove oneOf exclusivity.`,
            );
          }
          if (
            branch.readOnly ||
            branch.required.some((reqKey) => reqKey !== seg) ||
            branch.minProperties !== undefined ||
            branch.maxProperties !== undefined ||
            branch.enumValues !== undefined ||
            (isMultipartWrapper &&
              branch.additionalProperties !== undefined &&
              branch.additionalProperties !== true)
          ) {
            throw new Error(
              `${context}: writeOperation "${writeOpKey}" has an outer oneOf branch with outer object constraints before "${propertyPath}"; cannot prove oneOf exclusivity.`,
            );
          }
          if (seg in branch.properties) {
            candidates.push(derefOpenApiSchema(openApiDoc, branch.properties[seg], context));
          } else if (branch.additionalProperties === false) {
            // An outer request containing `seg` provably cannot match this branch.
            continue;
          } else if (isPlainRecord(branch.additionalProperties)) {
            candidates.push(
              derefOpenApiSchema(openApiDoc, branch.additionalProperties, context),
            );
          } else {
            // Branch allows arbitrary additional properties, so an outer object with `seg` can still match it.
            candidates.push({
              properties: {},
              required: [],
              readOnly: false,
              writeOnly: false,
            });
          }
        }
        if (candidates.length === 0) {
          throw new Error(
            `${context}: writeOperation "${writeOpKey}" has an outer oneOf group with no branch accepting property "${seg}" from writePropertyPaths.`,
          );
        }
        if (candidates.length > 1) {
          projectedGroups.push(candidates);
        }
      }
      return projectedGroups;
    };

    for (const seg of segments) {
      assertProjectableOuterObject(current, seg, "outer schema");
      const projectedOuterOneOf =
        current.oneOfGroups && current.oneOfGroups.length > 0
          ? projectOneOfGroupsThroughProperty(current.oneOfGroups, seg)
          : undefined;
      if (current.variants && current.variants.length > 0) {
        const matchingBranches = current.variants.filter((v) => {
          if (v.unsatisfiableReason) return false;
          const vTypes =
            v.possibleTypes && v.possibleTypes.length > 0
              ? v.possibleTypes
              : v.type
                ? [v.type]
                : undefined;
          if (vTypes && !vTypes.includes("object")) return false;
          return seg in v.properties;
        });
        if (matchingBranches.length === 0) {
          throw new Error(
            `${context}: writeOperation "${writeOpKey}" schema is missing property "${seg}" from writePropertyPaths.`,
          );
        }
        const branchSchemas = matchingBranches.map((v) => {
          assertProjectableOuterObject(v, seg, "variant");
          const inner = derefOpenApiSchema(openApiDoc, v.properties[seg], context);
          const branchOuterOneOf =
            v.oneOfGroups && v.oneOfGroups.length > 0
              ? projectOneOfGroupsThroughProperty(v.oneOfGroups, seg)
              : undefined;
          return attachOneOfGroups(inner, branchOuterOneOf);
        });
        const nextCurrent =
          branchSchemas.length === 1 ? branchSchemas[0]! : buildUnionSchema(branchSchemas);
        current = attachOneOfGroups(nextCurrent, projectedOuterOneOf);
      } else {
        if (!(seg in current.properties)) {
          throw new Error(
            `${context}: writeOperation "${writeOpKey}" schema is missing property "${seg}" from writePropertyPaths.`,
          );
        }
        current = attachOneOfGroups(
          derefOpenApiSchema(openApiDoc, current.properties[seg], context),
          projectedOuterOneOf,
        );
      }
    }
  }
  if (Object.keys(current.properties).length === 0) {
    throw new Error(
      `${context}: writeOperation "${writeOpKey}" resolved requestBody schema exposed 0 object properties.`,
    );
  }
  return current;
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
  if (!readOpKey) {
    throw new Error(`${context}.readOperation must not be empty.`);
  }
  const overlaidRead = overlayOperations[readOpKey];
  if (!overlaidRead || overlaidRead.semantics.access !== "read") {
    throw new Error(
      `${context}.readOperation ("${readOpKey}") must reference an overlaid read operation.`,
    );
  }
  if (!fetchOps || !fetchOps.includes(readOpKey)) {
    throw new Error(
      `${context}.readOperation ("${readOpKey}") must also be listed in stateMapping.fetch.`,
    );
  }

  const writeOpKey = (fullReplace.writeOperation ?? opKey).trim();
  if (!writeOpKey) {
    throw new Error(`${context}.writeOperation must not be empty.`);
  }
  const writePropertyPath = fullReplace.writePropertyPath?.trim();
  if (fullReplace.writePropertyPath !== undefined && !writePropertyPath) {
    throw new Error(`${context}.writePropertyPath must not be empty when specified.`);
  }

  const readSchema = extractOpenApiReadResponseSchema(openApiDoc, readOpKey, context);
  const writeOpCodec = overlayOperations[writeOpKey]?.semantics.requestCodec;
  const writeSchema = extractOpenApiWriteBodySchema(
    openApiDoc,
    writeOpKey,
    writePropertyPath,
    context,
    writeOpCodec,
  );
  if (readSchema.unverifiableVariants || writeSchema.unverifiableVariants) {
    throw new Error(
      `${context}: OpenAPI schema union space exceeds maximum verifiable size (${MAX_SCHEMA_VARIANTS}); cannot safely derive full-replace projection.`,
    );
  }
  if (
    (readSchema.unmodeledKeywords && readSchema.unmodeledKeywords.length > 0) ||
    (writeSchema.unmodeledKeywords && writeSchema.unmodeledKeywords.length > 0)
  ) {
    const keywords = [
      ...(readSchema.unmodeledKeywords ?? []),
      ...(writeSchema.unmodeledKeywords ?? []),
    ];
    throw new Error(
      `${context}: OpenAPI schema uses unmodeled JSON Schema keyword(s) [${[...new Set(keywords)].toSorted().join(", ")}]; cannot safely derive full-replace projection.`,
    );
  }
  if (readSchema.unsatisfiableReason || writeSchema.unsatisfiableReason) {
    throw new Error(
      `${context}: OpenAPI schema is unsatisfiable (${readSchema.unsatisfiableReason ?? writeSchema.unsatisfiableReason}); cannot safely derive full-replace projection.`,
    );
  }

  const destinationWriteProps = new Map<string, DereferencedOpenApiSchema[]>();
  for (const [propName, rawPropSchema] of Object.entries(writeSchema.properties)) {
    const bucket = destinationWriteProps.get(propName) ?? [];
    bucket.push(derefOpenApiSchema(openApiDoc, rawPropSchema, context));
    destinationWriteProps.set(propName, bucket);
  }

  const managedSet = new Set<string>();
  for (const rawField of fullReplace.managedFields) {
    const field = rawField.trim();
    if (!field) {
      throw new Error(`${context}.managedFields cannot contain empty strings.`);
    }
    if (managedSet.has(field)) {
      throw new Error(`${context}.managedFields contains duplicate field "${field}".`);
    }
    if (!(field in readSchema.properties) && !destinationWriteProps.has(field)) {
      throw new Error(
        `${context}.managedFields entry "${field}" does not exist in readOperation or destination writeOperation OpenAPI schemas.`,
      );
    }
    managedSet.add(field);
  }

  // Validate explicit, documented upstream OpenAPI spec omissions.
  const verifiedOmissionProps = new Map<string, DereferencedOpenApiSchema[]>();
  const compiledVerifiedOmissions: Record<string, string> = {};
  const verifiedSpecOmissions = fullReplace.verifiedSpecOmissions;
  if (verifiedSpecOmissions) {
    for (const rawField of Object.keys(verifiedSpecOmissions).toSorted()) {
      const field = rawField.trim();
      if (!field) {
        throw new Error(`${context}.verifiedSpecOmissions cannot contain empty field names.`);
      }
      const omission: GatekeeperVerifiedSpecOmission | undefined = verifiedSpecOmissions[rawField];
      if (!omission) continue;
      const reason = omission.reason.trim();
      if (!reason) {
        throw new Error(`${context}.verifiedSpecOmissions["${field}"].reason must not be empty.`);
      }
      if (managedSet.has(field)) {
        throw new Error(
          `${context}.verifiedSpecOmissions["${field}"] conflicts with managedFields.`,
        );
      }
      if (!(field in readSchema.properties)) {
        throw new Error(
          `${context}.verifiedSpecOmissions["${field}"] does not exist in readOperation ("${readOpKey}") OpenAPI schema.`,
        );
      }
      const existingWriteVariants = destinationWriteProps.get(field) ?? [];
      if (existingWriteVariants.length > 0) {
        throw new Error(
          `${context}.verifiedSpecOmissions["${field}"] is already declared in destination "${writeOpKey}" OpenAPI schema; remove or review the omission override.`,
        );
      }
      const bucket: DereferencedOpenApiSchema[] = [];
      if (omission.schemaFromWriteOperation !== undefined) {
        const refWriteOp = omission.schemaFromWriteOperation.trim();
        if (!refWriteOp) {
          throw new Error(
            `${context}.verifiedSpecOmissions["${field}"].schemaFromWriteOperation must not be empty.`,
          );
        }
        const refWriteOpCodec = overlayOperations[refWriteOp]?.semantics.requestCodec;
        const refSchema = extractOpenApiWriteBodySchema(
          openApiDoc,
          refWriteOp,
          omission.schemaPropertyPath?.trim() || undefined,
          `${context}.verifiedSpecOmissions["${field}"]`,
          refWriteOpCodec,
        );
        const rawRefProp = refSchema.properties[field];
        if (!rawRefProp) {
          throw new Error(
            `${context}.verifiedSpecOmissions["${field}"] field "${field}" was not found in schemaFromWriteOperation ("${refWriteOp}").`,
          );
        }
        const refProp = derefOpenApiSchema(
          openApiDoc,
          rawRefProp,
          `${context}.verifiedSpecOmissions["${field}"]`,
        );
        if (refProp.readOnly || refProp.writeOnly) {
          throw new Error(
            `${context}.verifiedSpecOmissions["${field}"] borrowed schema from "${refWriteOp}" is marked ${refProp.readOnly ? "readOnly" : "writeOnly"} and cannot be auto-carried from readOperation.`,
          );
        }
        bucket.push(refProp);
      }
      verifiedOmissionProps.set(field, bucket);
      compiledVerifiedOmissions[field] = reason;
    }
  }

  // Validate explicit, documented non-readOnly read fields intentionally excluded from auto-carry.
  const compiledDocumentedIgnoredReadFields: Record<string, string> = {};
  if (fullReplace.ignoredReadFields) {
    for (const rawField of Object.keys(fullReplace.ignoredReadFields).toSorted()) {
      const field = rawField.trim();
      if (!field) {
        throw new Error(`${context}.ignoredReadFields cannot contain empty field names.`);
      }
      const reason = fullReplace.ignoredReadFields[rawField]!.trim();
      if (!reason) {
        throw new Error(`${context}.ignoredReadFields["${field}"] reason must not be empty.`);
      }
      if (managedSet.has(field)) {
        throw new Error(`${context}.ignoredReadFields["${field}"] conflicts with managedFields.`);
      }
      if (verifiedOmissionProps.has(field)) {
        throw new Error(
          `${context}.ignoredReadFields["${field}"] conflicts with verifiedSpecOmissions.`,
        );
      }
      if (!(field in readSchema.properties)) {
        throw new Error(
          `${context}.ignoredReadFields["${field}"] does not exist in readOperation ("${readOpKey}") OpenAPI schema.`,
        );
      }
      const readProp = derefOpenApiSchema(openApiDoc, readSchema.properties[field], context);
      if (readProp.readOnly && !readProp.writeOnly) {
        throw new Error(
          `${context}.ignoredReadFields["${field}"] is already marked readOnly in readOperation ("${readOpKey}"); remove the redundant override.`,
        );
      }
      const existingWriteVariants = destinationWriteProps.get(field) ?? [];
      const alreadyWritableInDestination = existingWriteVariants.some(
        (w) => !w.readOnly && !w.writeOnly,
      );
      if (alreadyWritableInDestination) {
        throw new Error(
          `${context}.ignoredReadFields["${field}"] is already writable in destination "${writeOpKey}" OpenAPI schema; remove the redundant override.`,
        );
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
    const writePropVariants = destinationWriteProps.get(propName) ?? [];
    const writableVariants = writePropVariants.filter((w) => !w.readOnly && !w.writeOnly);
    const verifiedVariants = verifiedOmissionProps.get(propName);
    const effectiveWritableVariants =
      writableVariants.length > 0
        ? writableVariants
        : verifiedVariants
          ? verifiedVariants.filter((w) => !w.readOnly && !w.writeOnly)
          : [];
    if (
      !readProp.readOnly &&
      !readProp.writeOnly &&
      (writableVariants.length > 0 || verifiedVariants !== undefined)
    ) {
      let compatibleWritableVariants = effectiveWritableVariants;
      let allowedSubkeys: string[] | undefined;
      if (
        writableVariants.length === 0 &&
        verifiedVariants !== undefined &&
        effectiveWritableVariants.length === 0
      ) {
        throw new Error(
          `${context}: verifiedSpecOmissions["${propName}"] provides no writable schema variants and cannot be auto-carried from readOperation.`,
        );
      }
      if (effectiveWritableVariants.length > 0) {
        const incompatibilities = effectiveWritableVariants.map((w) => {
          const variantAllowed = deriveProjectedAllowedSubkeys(openApiDoc, readProp, [w], context);
          return describeReadWriteSchemaIncompatibility(
            openApiDoc,
            readProp,
            w,
            propName,
            context,
            0,
            variantAllowed ? new Set(variantAllowed) : undefined,
          );
        });
        if (incompatibilities.every((err) => err !== undefined)) {
          throw new Error(
            `${context}: field "${propName}" has incompatible read/write OpenAPI schemas (${incompatibilities.join("; ")}). Add an explicit mapping or declare it in managedFields.`,
          );
        }
        compatibleWritableVariants = effectiveWritableVariants.filter(
          (_, i) => incompatibilities[i] === undefined,
        );
        allowedSubkeys = deriveProjectedAllowedSubkeys(
          openApiDoc,
          readProp,
          compatibleWritableVariants,
          context,
        );
        if (compatibleWritableVariants.length > 1) {
          const finalAllowedSet = allowedSubkeys ? new Set(allowedSubkeys) : undefined;
          const finalIncompatibilities = compatibleWritableVariants.map((w) =>
            describeReadWriteSchemaIncompatibility(
              openApiDoc,
              readProp,
              w,
              propName,
              context,
              0,
              finalAllowedSet,
            ),
          );
          if (finalIncompatibilities.every((err) => err !== undefined)) {
            throw new Error(
              `${context}: field "${propName}" has incompatible read/write OpenAPI schemas under projected allowedSubkeys (${finalIncompatibilities.join("; ")}). Add an explicit mapping or declare it in managedFields.`,
            );
          }
          compatibleWritableVariants = compatibleWritableVariants.filter(
            (_, i) => finalIncompatibilities[i] === undefined,
          );
        }
      } else {
        allowedSubkeys = deriveProjectedAllowedSubkeys(openApiDoc, readProp, [], context);
      }
      autoCarryFields.push(propName);
      const effType = readProp.type ?? compatibleWritableVariants.find((w) => w.type)?.type;
      const destinationRequiresField =
        writeSchema.required.includes(propName) ||
        (writeSchema.variants !== undefined &&
          writeSchema.variants.some((v) => v.required.includes(propName))) ||
        (writeSchema.oneOfGroups !== undefined &&
          writeSchema.oneOfGroups.some((group) =>
            group.some((b) => b.required.includes(propName)),
          ));
      const destinationAllowsOmission = !destinationRequiresField;
      let omitEmptyString: boolean | undefined;
      let omitEmptyObject: boolean | undefined;
      let isSetArray: boolean | undefined;
      let requiredSubkeys: string[] | undefined;
      if (effType === "string") {
        const hasPositiveMinLength =
          (readProp.minLength ?? 0) > 0 ||
          compatibleWritableVariants.some((w) => (w.minLength ?? 0) > 0);
        if (destinationAllowsOmission && hasPositiveMinLength) omitEmptyString = true;
      } else if (effType === "array") {
        if (
          readProp.collectionType === "set" ||
          (compatibleWritableVariants.length > 0 &&
            compatibleWritableVariants.every((w) => w.collectionType === "set"))
        ) {
          isSetArray = true;
        }
      } else if (
        effType === "object" ||
        (effType === undefined &&
          (schemaHasObjectKeywords(readProp) ||
            compatibleWritableVariants.some(schemaHasObjectKeywords)))
      ) {
        if (
          destinationAllowsOmission &&
          (Object.keys(readProp.properties).length > 0 ||
            compatibleWritableVariants.some((w) => Object.keys(w.properties).length > 0))
        ) {
          omitEmptyObject = true;
        }
        const variantsWithReq = compatibleWritableVariants.filter((w) => w.required.length > 0);
        if (variantsWithReq.length > 0) {
          const reqSets = variantsWithReq.map((w) => new Set(w.required));
          const common = [...reqSets[0]!].filter((k) => reqSets.every((s) => s.has(k))).toSorted();
          if (common.length > 0) {
            requiredSubkeys = common;
          }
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
    } else if (readProp.readOnly && !readProp.writeOnly) {
      ignoredReadFields.push(propName);
    } else if (
      readProp.writeOnly ||
      (writePropVariants.length > 0 && writePropVariants.every((w) => w.readOnly || w.writeOnly))
    ) {
      unreadableWriteFieldsSet.add(propName);
    } else if (propName in compiledDocumentedIgnoredReadFields) {
      ignoredReadFields.push(propName);
    } else {
      throw new Error(
        `${context}: read field "${propName}" is not marked readOnly and is absent from destination "${writeOpKey}" OpenAPI schema. Declare it in managedFields, verifiedSpecOmissions, or ignoredReadFields (with a documented reason) after verifying whether the destination endpoint drops or preserves it.`,
      );
    }
  }

  const autoCarrySet = new Set(autoCarryFields);
  const describeAssembledObjectConstraintViolation = (
    targetSchema: DereferencedOpenApiSchema,
  ): string | undefined => {
    if (targetSchema.unsatisfiableReason) {
      return `destination schema is unsatisfiable (${targetSchema.unsatisfiableReason})`;
    }
    if (targetSchema.unmodeledKeywords && targetSchema.unmodeledKeywords.length > 0) {
      return `destination schema uses unmodeled object constraint keywords [${targetSchema.unmodeledKeywords.join(", ")}]`;
    }
    if (targetSchema.readOnly && !targetSchema.writeOnly) {
      return "destination schema is readOnly";
    }
    const targetTypes =
      targetSchema.possibleTypes && targetSchema.possibleTypes.length > 0
        ? targetSchema.possibleTypes
        : targetSchema.type
          ? [targetSchema.type]
          : undefined;
    if (targetTypes && !targetTypes.includes("object")) {
      return `destination schema only permits types [${targetTypes.join(", ")}] rather than object`;
    }
    if (targetSchema.enumValues !== undefined) {
      return "destination schema constrains the assembled object with enum/const values that cannot be proven against auto-carried fields";
    }
    if (targetSchema.maxProperties !== undefined) {
      let writableManagedCount = 0;
      for (const managedField of managedSet) {
        if (managedField in targetSchema.properties) {
          const prop = derefOpenApiSchema(
            openApiDoc,
            targetSchema.properties[managedField],
            context,
          );
          if (!prop.readOnly || prop.writeOnly) writableManagedCount++;
        } else if (targetSchema.additionalProperties !== false) {
          writableManagedCount++;
        }
      }
      const maxAssembledProperties = autoCarryFields.length + writableManagedCount;
      if (maxAssembledProperties > targetSchema.maxProperties) {
        return `assembled payload can include up to ${maxAssembledProperties} properties (${autoCarryFields.length} auto-carried + ${writableManagedCount} managed), exceeding destination maxProperties=${targetSchema.maxProperties}`;
      }
    }
    if (targetSchema.minProperties !== undefined) {
      let guaranteedAutoCarryCount = 0;
      for (const field of autoCarryFields) {
        if (!readSchema.required.includes(field)) continue;
        const rule = fieldRules[field];
        if (rule?.omitEmptyString || rule?.omitEmptyObject) continue;
        guaranteedAutoCarryCount++;
      }
      let guaranteedManagedCount = 0;
      for (const reqKey of targetSchema.required) {
        if (!managedSet.has(reqKey)) continue;
        if (reqKey in targetSchema.properties) {
          const prop = derefOpenApiSchema(openApiDoc, targetSchema.properties[reqKey], context);
          if (prop.readOnly && !prop.writeOnly) continue;
        }
        guaranteedManagedCount++;
      }
      const minAssembledProperties = guaranteedAutoCarryCount + guaranteedManagedCount;
      if (minAssembledProperties < targetSchema.minProperties) {
        return `assembled payload only guarantees ${minAssembledProperties} properties (${guaranteedAutoCarryCount} required auto-carried + ${guaranteedManagedCount} required managed), below destination minProperties=${targetSchema.minProperties}`;
      }
    }
    return undefined;
  };
  const projectedReadProps: Record<string, unknown> = {};
  const projectedDerefProps: Record<string, DereferencedOpenApiSchema> = {};
  for (const field of autoCarryFields) {
    if (field in readSchema.properties) {
      const rawReadProp = readSchema.properties[field];
      projectedReadProps[field] = rawReadProp;
      const derefReadProp = derefOpenApiSchema(openApiDoc, rawReadProp, context);
      const fieldAllowedSubkeys = fieldRules[field]?.allowedSubkeys;
      projectedDerefProps[field] =
        fieldAllowedSubkeys !== undefined
          ? projectSchemaForAllowedSubkeys(derefReadProp, new Set(fieldAllowedSubkeys))
          : derefReadProp;
    }
  }
  const projectedReadSchema: DereferencedOpenApiSchema = {
    type: "object",
    possibleTypes: ["object"],
    properties: projectedReadProps,
    dereferencedProperties: projectedDerefProps,
    required: readSchema.required.filter((k) => {
      if (!autoCarrySet.has(k)) return false;
      const rule = fieldRules[k];
      return !(rule?.omitEmptyString || rule?.omitEmptyObject);
    }),
    readOnly: false,
    writeOnly: false,
    ...(managedSet.size === 0 ? { additionalProperties: false } : {}),
  };

  const writableManagedFields = [...managedSet]
    .filter((field) => {
      const variants = destinationWriteProps.get(field);
      return variants !== undefined && variants.some((w) => !w.readOnly || w.writeOnly);
    })
    .toSorted();

  const branchAcceptsAutoCarry = (branch: DereferencedOpenApiSchema): boolean => {
    if (describeAssembledObjectConstraintViolation(branch) !== undefined) return false;
    for (const managedField of writableManagedFields) {
      if (managedField in branch.properties) {
        const writeProp = derefOpenApiSchema(openApiDoc, branch.properties[managedField], context);
        if (writeProp.readOnly && !writeProp.writeOnly) return false;
      } else if (branch.additionalProperties === true) {
        // Branch explicitly allows arbitrary additional properties.
      } else if (isPlainRecord(branch.additionalProperties)) {
        const writeExtra = derefOpenApiSchema(openApiDoc, branch.additionalProperties, context);
        if (writeExtra.readOnly && !writeExtra.writeOnly) return false;
      } else {
        return false;
      }
    }
    for (const reqKey of branch.required) {
      if (managedSet.has(reqKey)) continue;
      const reqProp =
        reqKey in branch.properties
          ? derefOpenApiSchema(openApiDoc, branch.properties[reqKey], context)
          : undefined;
      if (reqProp?.readOnly && !reqProp.writeOnly) continue;
      const reqRule = fieldRules[reqKey];
      if (
        !autoCarrySet.has(reqKey) ||
        !readSchema.required.includes(reqKey) ||
        reqRule?.omitEmptyString ||
        reqRule?.omitEmptyObject
      ) {
        return false;
      }
    }
    for (const field of autoCarryFields) {
      if (verifiedOmissionProps.has(field)) continue;
      const readProp = derefOpenApiSchema(openApiDoc, readSchema.properties[field], context);
      const fieldAllowedSubkeys = fieldRules[field]?.allowedSubkeys;
      const projectedAllowed = fieldAllowedSubkeys ? new Set(fieldAllowedSubkeys) : undefined;
      if (field in branch.properties) {
        const writeProp = derefOpenApiSchema(openApiDoc, branch.properties[field], context);
        if (writeProp.readOnly || writeProp.writeOnly) return false;
        if (
          describeReadWriteSchemaIncompatibility(
            openApiDoc,
            readProp,
            writeProp,
            field,
            context,
            0,
            projectedAllowed,
          ) !== undefined
        ) {
          return false;
        }
      } else if (branch.additionalProperties === true) {
        // Branch explicitly allows arbitrary additional properties.
      } else if (isPlainRecord(branch.additionalProperties)) {
        const writeExtra = derefOpenApiSchema(openApiDoc, branch.additionalProperties, context);
        if (writeExtra.readOnly || writeExtra.writeOnly) return false;
        if (
          describeReadWriteSchemaIncompatibility(
            openApiDoc,
            readProp,
            writeExtra,
            field,
            context,
            0,
            projectedAllowed,
          ) !== undefined
        ) {
          return false;
        }
      } else {
        return false;
      }
    }
    if (branch.oneOfGroups && branch.oneOfGroups.length > 0) {
      if (checkOneOfGroups(branch.oneOfGroups) !== undefined) return false;
    }
    return true;
  };

  const checkOneOfGroups = (
    groups: readonly (readonly DereferencedOpenApiSchema[])[],
  ): string | undefined => {
    for (const group of groups) {
      let matchedAny = false;
      let matchedExclusive = false;
      for (let i = 0; i < group.length; i += 1) {
        const branch = group[i]!;
        if (!branchAcceptsAutoCarry(branch)) continue;
        matchedAny = true;
        const requestProjectedRead = normalizeSchemaForRequest(
          openApiDoc,
          projectedReadSchema,
          context,
        );
        if (
          group.every(
            (sibling, j) =>
              j === i ||
              areSchemasProvablyDisjoint(
                openApiDoc,
                requestProjectedRead,
                normalizeSchemaForRequest(openApiDoc, sibling, context),
                context,
              ),
          )
        ) {
          matchedExclusive = true;
          break;
        }
      }
      if (!matchedAny) {
        return `${context}: destination write schema has ${group.length} union variants and no single variant accepts all auto-carried fields [${autoCarryFields.join(", ")}], managed fields [${writableManagedFields.join(", ")}], and required fields. Declare branch-specific mappings when variant combinations differ.`;
      }
      if (!matchedExclusive) {
        return `${context}: destination write schema has a oneOf group of ${group.length} branches and auto-carried fields [${autoCarryFields.join(", ")}] cannot be proven to match exactly one branch. Declare branch-specific fields in managedFields.`;
      }
    }
    return undefined;
  };

  if (writeSchema.oneOfGroups && writeSchema.oneOfGroups.length > 0) {
    const oneOfError = checkOneOfGroups(writeSchema.oneOfGroups);
    if (oneOfError !== undefined) {
      throw new Error(oneOfError);
    }
  }
  if (writeSchema.variants && writeSchema.variants.length > 0) {
    const matchingVariant = writeSchema.variants.some((variant) =>
      branchAcceptsAutoCarry(variant),
    );
    if (!matchingVariant) {
      throw new Error(
        `${context}: destination write schema has ${writeSchema.variants.length} union variants and no single variant accepts all auto-carried fields [${autoCarryFields.join(", ")}], managed fields [${writableManagedFields.join(", ")}], and required fields. Declare branch-specific mappings when variant combinations differ.`,
      );
    }
  } else {
    const objectConstraintViolation = describeAssembledObjectConstraintViolation(writeSchema);
    if (objectConstraintViolation !== undefined) {
      throw new Error(
        `${context}: destination "${writeOpKey}" ${objectConstraintViolation}. Declare constrained fields in managedFields or adjust the destination schema projection.`,
      );
    }
    for (const reqKey of writeSchema.required) {
      if (managedSet.has(reqKey)) continue;
      const reqProp =
        reqKey in writeSchema.properties
          ? derefOpenApiSchema(openApiDoc, writeSchema.properties[reqKey], context)
          : undefined;
      if (reqProp?.readOnly && !reqProp.writeOnly) continue;
      const reqRule = fieldRules[reqKey];
      const mayBeOmitted = Boolean(reqRule?.omitEmptyString || reqRule?.omitEmptyObject);
      if (!autoCarrySet.has(reqKey) || !readSchema.required.includes(reqKey) || mayBeOmitted) {
        const reason = !autoCarrySet.has(reqKey)
          ? "is not auto-carried from readOperation"
          : mayBeOmitted
            ? "may be omitted when empty by fieldRules"
            : `is optional in readOperation ("${readOpKey}")`;
        throw new Error(
          `${context}: destination "${writeOpKey}" requires writable field "${reqKey}", which ${reason}. Declare it in managedFields.`,
        );
      }
    }
  }
  for (const [propName, writePropVariants] of destinationWriteProps.entries()) {
    if (managedSet.has(propName) || propName in readSchema.properties) continue;
    if (writePropVariants.some((w) => !w.readOnly)) {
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
    if (responsePath.split(".").some((seg) => seg.endsWith("[]"))) {
      throw new Error(
        `Operation "${opKey}" stateMapping.provisionalId.responsePath "${responsePath}" must resolve to a single scalar string, not an array traversal.`,
      );
    }
    const targetSchemas = resolveOpenApiResponsePathSchemas(
      openApiDoc,
      opKey,
      responsePath,
      `Operation "${opKey}" stateMapping.provisionalId`,
    );
    if (!targetSchemas || targetSchemas.length === 0) {
      throw new Error(
        `Operation "${opKey}" stateMapping.provisionalId.responsePath "${responsePath}" was not found in OpenAPI 200 application/json response schema.`,
      );
    }
    if (!targetSchemas.some((schema) => schemaAllowsString(schema))) {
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

function extractOpenApiRequestViewEnum(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
): readonly string[] | undefined {
  const opObj = lookupOpenApiOperation(openApiDoc, opKey, `Operation "${opKey}"`);
  const rawReqBody = opObj.requestBody;
  const reqBody =
    isPlainRecord(rawReqBody) && typeof rawReqBody.$ref === "string"
      ? resolveOpenApiJsonPointer(openApiDoc, rawReqBody.$ref, `Operation "${opKey}"`)
      : rawReqBody;
  const content =
    isPlainRecord(reqBody) && isPlainRecord(reqBody.content) ? reqBody.content : undefined;
  const media = content?.["application/json"];
  const rawSchema = isPlainRecord(media) ? media.schema : undefined;
  if (!rawSchema) return undefined;
  const bodySchema = derefOpenApiSchema(openApiDoc, rawSchema, `Operation "${opKey}"`);
  if (!("view" in bodySchema.properties)) return undefined;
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
  const opObj = lookupOpenApiOperation(openApiDoc, opKey, `Operation "${opKey}"`);
  const rawReqBody = opObj.requestBody;
  const reqBody =
    isPlainRecord(rawReqBody) && typeof rawReqBody.$ref === "string"
      ? resolveOpenApiJsonPointer(openApiDoc, rawReqBody.$ref, `Operation "${opKey}"`)
      : rawReqBody;
  const content =
    isPlainRecord(reqBody) && isPlainRecord(reqBody.content) ? reqBody.content : undefined;
  const media = content?.["application/json"];
  const rawSchema = isPlainRecord(media) ? media.schema : undefined;
  if (!rawSchema) return undefined;
  const bodySchema = derefOpenApiSchema(openApiDoc, rawSchema, `Operation "${opKey}"`);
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

function resolveSchemaPropertyCandidates(
  openApiDoc: RawOpenApiDocument,
  schema: DereferencedOpenApiSchema,
  propName: string,
  context: string,
): DereferencedOpenApiSchema[] {
  const matches: DereferencedOpenApiSchema[] = [];
  if (propName in schema.properties) {
    matches.push(derefOpenApiSchema(openApiDoc, schema.properties[propName], context));
  }
  for (const variant of schema.variants ?? []) {
    matches.push(...resolveSchemaPropertyCandidates(openApiDoc, variant, propName, context));
  }
  for (const group of schema.oneOfGroups ?? []) {
    for (const branch of group) {
      matches.push(...resolveSchemaPropertyCandidates(openApiDoc, branch, propName, context));
    }
  }
  return matches;
}

function resolveSchemaArrayItemsCandidates(
  schema: DereferencedOpenApiSchema,
): DereferencedOpenApiSchema[] {
  const matches: DereferencedOpenApiSchema[] = [];
  if (schema.items) matches.push(schema.items);
  for (const variant of schema.variants ?? []) {
    matches.push(...resolveSchemaArrayItemsCandidates(variant));
  }
  for (const group of schema.oneOfGroups ?? []) {
    for (const branch of group) {
      matches.push(...resolveSchemaArrayItemsCandidates(branch));
    }
  }
  return matches;
}

function resolveOpenApiResponsePathSchemas(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  fieldPath: string,
  context: string,
): DereferencedOpenApiSchema[] | undefined {
  const opObj = lookupOpenApiOperation(openApiDoc, opKey, context);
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
  if (rawSchema === undefined) return undefined;
  let current: DereferencedOpenApiSchema[] = [derefOpenApiSchema(openApiDoc, rawSchema, context)];
  const segments = fieldPath.split(".");
  for (const rawSeg of segments) {
    const isArraySeg = rawSeg.endsWith("[]");
    const propName = isArraySeg ? rawSeg.slice(0, -2) : rawSeg;
    if (!propName) return undefined;
    const next: DereferencedOpenApiSchema[] = [];
    for (const candidate of current) {
      const propSchemas = resolveSchemaPropertyCandidates(openApiDoc, candidate, propName, context);
      if (isArraySeg) {
        for (const propSchema of propSchemas) {
          next.push(...resolveSchemaArrayItemsCandidates(propSchema));
        }
      } else {
        next.push(...propSchemas);
      }
    }
    if (next.length === 0) return undefined;
    current = next;
  }
  return current;
}

function schemaAllowsString(schema: DereferencedOpenApiSchema): boolean {
  if (schema.unsatisfiableReason !== undefined) return false;
  if (schema.type === "string") return true;
  if (schema.possibleTypes?.includes("string")) return true;
  if (
    schema.enumValues &&
    schema.enumValues.length > 0 &&
    schema.enumValues.some((v) => typeof v === "string")
  ) {
    return true;
  }
  if (schema.variants?.some((v) => schemaAllowsString(v))) return true;
  if (schema.oneOfGroups?.some((group) => group.some((branch) => schemaAllowsString(branch)))) {
    return true;
  }
  return false;
}

function openApiResponsePathExists(
  openApiDoc: RawOpenApiDocument,
  opKey: string,
  fieldPath: string,
): boolean {
  const schemas = resolveOpenApiResponsePathSchemas(
    openApiDoc,
    opKey,
    fieldPath,
    `Operation "${opKey}" responseProjection`,
  );
  return schemas !== undefined && schemas.length > 0;
}

function isResponsePathCoveredByOmit(sensitivePath: string, omitPath: string): boolean {
  const omitSegs = omitPath.split(".");
  const sensSegs = sensitivePath.split(".");
  if (omitSegs.length > sensSegs.length) return false;
  for (let i = 0; i < omitSegs.length - 1; i++) {
    if (omitSegs[i] !== sensSegs[i]) return false;
  }
  const lastIdx = omitSegs.length - 1;
  const lastOmit = omitSegs[lastIdx]!;
  const lastSens = sensSegs[lastIdx]!;
  if (lastOmit === lastSens) return true;
  if (!lastOmit.endsWith("[]") && lastSens === `${lastOmit}[]`) return true;
  return false;
}

function validateResponseProjection(
  opKey: string,
  projection: GatekeeperResponseProjectionSpec | undefined,
  semantics: GatekeeperOperationExtension["semantics"],
  responseSensitiveFields: readonly string[],
  openApiDoc: RawOpenApiDocument,
): void {
  const isReadOrDynamic = semantics.access === "read" || semantics.access === "dynamic";
  if (!projection) {
    if (isReadOrDynamic && responseSensitiveFields.length > 0) {
      throw new Error(
        `Operation "${opKey}" exposes Forge-sensitive response fields [${responseSensitiveFields.join(", ")}] and must declare responseProjection.omitFields covering them.`,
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
    if (!openApiResponsePathExists(openApiDoc, opKey, trimmed)) {
      throw new Error(
        `Operation "${opKey}" responseProjection.omitFields references path "${trimmed}" not found in OpenAPI 200 application/json response schema.`,
      );
    }
  }
  for (const sensitivePath of responseSensitiveFields) {
    const covered = projection.omitFields.some((omitPath) =>
      isResponsePathCoveredByOmit(sensitivePath, omitPath),
    );
    if (!covered) {
      throw new Error(
        `Operation "${opKey}" responseProjection.omitFields must cover Forge-sensitive response field "${sensitivePath}".`,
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
): void {
  const requiresBlobTransport =
    requestMediaTypes.includes("multipart/form-data") ||
    semantics.requestCodec === "multipart" ||
    semantics.requestCodec === "octet-stream" ||
    semantics.responseCodec === "multipart" ||
    semantics.responseCodec === "octet-stream";

  if (requiresBlobTransport && !spec) {
    throw new Error(
      `Operation "${opKey}" uses multipart/binary transport and must declare blobTransport in x-gatekeeper.`,
    );
  }
  if (!spec) return;

  if (spec.mediaTypes.length === 0 || spec.mediaTypes.some((m) => !m.trim())) {
    throw new Error(
      `Operation "${opKey}" blobTransport.mediaTypes must contain non-empty strings.`,
    );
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

function validateWriteOnlyRedaction(
  opKey: string,
  spec: GatekeeperWriteOnlyRedactionSpec | undefined,
  access: GatekeeperOperationExtension["semantics"]["access"],
  requestSensitiveFields: readonly string[],
): void {
  if (!spec) {
    if ((access === "write" || access === "dynamic") && requestSensitiveFields.length > 0) {
      throw new Error(
        `Operation "${opKey}" accepts Forge-sensitive request fields (${requestSensitiveFields.join(", ")}) and must declare writeOnlyRedaction in x-gatekeeper.`,
      );
    }
    return;
  }
  if (spec.fields.length === 0) {
    throw new Error(`Operation "${opKey}" writeOnlyRedaction.fields must be non-empty.`);
  }
  const seen = new Set<string>();
  for (const field of spec.fields) {
    const trimmed = field.trim();
    if (!trimmed) {
      throw new Error(
        `Operation "${opKey}" writeOnlyRedaction.fields cannot contain empty strings.`,
      );
    }
    if (seen.has(trimmed)) {
      throw new Error(
        `Operation "${opKey}" writeOnlyRedaction.fields contains duplicate field "${trimmed}".`,
      );
    }
    seen.add(trimmed);
  }
  for (const reqField of requestSensitiveFields) {
    const covered =
      seen.has(reqField) ||
      [...seen].some(
        (entry) => reqField.startsWith(`${entry}.`) || reqField.startsWith(`${entry}[`),
      );
    if (!covered) {
      throw new Error(
        `Operation "${opKey}" writeOnlyRedaction.fields must cover Forge-sensitive request field "${reqField}".`,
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
 * Validates a slice's `lifecycle` and `configurator` specs against compiled
 * operations and enforces globally unique configurator output filenames.
 */
export function validateSliceLifecycleAndConfigurator(
  sliceId: string,
  slice: SliceMetadataSpec,
  compiledOperations: Readonly<Record<string, CompiledOperationMetadata>>,
  seenConfiguratorFiles: Set<string> = new Set(),
): void {
  if (slice.lifecycle) {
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

  if (slice.configurator) {
    const validateUiModule = (ui: ConfiguratorUiModuleSpec, role: string): void => {
      if (!ui.fileName.endsWith(".tsx")) {
        throw new Error(
          `Slice "${sliceId}" configurator.${role}.fileName "${ui.fileName}" must end with ".tsx".`,
        );
      }
      if (seenConfiguratorFiles.has(ui.fileName)) {
        throw new Error(`Duplicate configurator fileName "${ui.fileName}" across slices.`);
      }
      seenConfiguratorFiles.add(ui.fileName);
      validateUrlParamsAndTemplates(
        `Slice "${sliceId}" configurator.${role}`,
        ui.urlOrigin,
        ui.urlParams,
        [ui.urlTemplate, ...(ui.acceptedPrefillTemplates ?? [])],
      );
      if (ui.fields.length === 0) {
        throw new Error(`Slice "${sliceId}" configurator.${role}.fields must not be empty.`);
      }
      const fieldByName = new Map(ui.fields.map((f) => [f.name, f]));
      const seenFields = new Set<string>();
      for (const field of ui.fields) {
        if (field.dependsOn) {
          if (!seenFields.has(field.dependsOn)) {
            throw new Error(
              `Slice "${sliceId}" configurator.${role} field "${field.name}" dependsOn "${field.dependsOn}" which is not declared earlier.`,
            );
          }
          const parentField = fieldByName.get(field.dependsOn)!;
          if (!(parentField.clearOnParentChange ?? []).includes(field.name)) {
            throw new Error(
              `Slice "${sliceId}" configurator.${role} parent field "${field.dependsOn}" must include "${field.name}" in clearOnParentChange.`,
            );
          }
        }
        seenFields.add(field.name);
      }
      if (ui.prefillNotice) {
        if (!fieldByName.has(ui.prefillNotice.field)) {
          throw new Error(
            `Slice "${sliceId}" configurator.${role}.prefillNotice.field "${ui.prefillNotice.field}" is not declared in fields.`,
          );
        }
        if (!/^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(ui.prefillNotice.stateField)) {
          throw new Error(
            `Slice "${sliceId}" configurator.${role}.prefillNotice.stateField "${ui.prefillNotice.stateField}" must be a valid identifier.`,
          );
        }
        const reservedStateFields = new Set<string>([
          ...seenFields,
          ...(ui.noticeField ? [ui.noticeField] : []),
          ...(ui.incrementalGrant
            ? [ui.incrementalGrant.statusField, ui.incrementalGrant.errorField]
            : []),
        ]);
        if (reservedStateFields.has(ui.prefillNotice.stateField)) {
          throw new Error(
            `Slice "${sliceId}" configurator.${role}.prefillNotice.stateField "${ui.prefillNotice.stateField}" conflicts with another configurator state field.`,
          );
        }
        if (!ui.prefillNotice.message.trim()) {
          throw new Error(
            `Slice "${sliceId}" configurator.${role}.prefillNotice.message must not be empty.`,
          );
        }
      }
      if (ui.incrementalGrant && slice.lifecycle?.incrementalGrant) {
        if (ui.incrementalGrant.grantPattern !== slice.lifecycle.incrementalGrant.grantPattern) {
          throw new Error(
            `Slice "${sliceId}" configurator.${role}.incrementalGrant.grantPattern "${ui.incrementalGrant.grantPattern}" does not match lifecycle.incrementalGrant.grantPattern "${slice.lifecycle.incrementalGrant.grantPattern}".`,
          );
        }
      }
    };

    validateUiModule(slice.configurator.bindUi, "bindUi");
    if (slice.configurator.createUi) {
      if (!slice.lifecycle?.creatable) {
        throw new Error(
          `Slice "${sliceId}" declares configurator.createUi while lifecycle.creatable is not true.`,
        );
      }
      validateUiModule(slice.configurator.createUi, "createUi");
    }
  }
}

/**
 * Clones an OpenAPI 3.x document and injects `x-gatekeeper` extensions (plus
 * optional `x-forge-skip` collision markers and `forgeBridge` overrides) before
 * handing the document to `@cloudflare/forge`'s parser.
 */
export function injectGatekeeperExtensions(
  openApiDoc: RawOpenApiDocument,
  overlay: GatekeeperOverlayDocument,
  options?: CompileWithForgeOptions,
): RawOpenApiDocument {
  const srcPaths = openApiDoc.paths;
  if (!srcPaths || typeof srcPaths !== "object") {
    throw new Error("OpenAPI document is missing a top-level `paths` object.");
  }

  const clonedPaths: Record<string, Record<string, unknown>> = {};
  for (const [pathKey, pathItem] of Object.entries(srcPaths)) {
    if (!pathItem || typeof pathItem !== "object") continue;
    const clonedItem: Record<string, unknown> = { ...pathItem };
    for (const [verb, op] of Object.entries(pathItem)) {
      if (
        HTTP_VERBS.has(verb.toLowerCase()) &&
        op &&
        typeof op === "object" &&
        !Array.isArray(op)
      ) {
        const clonedOp: Record<string, unknown> = { ...(op as Record<string, unknown>) };
        delete clonedOp["x-gatekeeper"];
        if (Array.isArray(clonedOp["x-forge-aliases"])) {
          clonedOp["x-forge-aliases"] = clonedOp["x-forge-aliases"].map((alias) => {
            if (!isPlainRecord(alias)) return alias;
            const clonedAlias = { ...alias };
            delete clonedAlias["x-gatekeeper"];
            return clonedAlias;
          });
        }
        clonedItem[verb] = clonedOp;
      }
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
    ...openApiDoc,
    paths: clonedPaths,
  };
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
    if (!overlay.slices[ext.slice]) {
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
    const requestSensitiveFields = collectRequestSensitiveFields(method);
    const responseSensitiveFields = collectResponseSensitiveFields(method);
    validateConfinement(opKey, ext.confinement, overlay.operations, openApiDoc);
    validateResponseProjection(
      opKey,
      ext.responseProjection,
      ext.semantics,
      responseSensitiveFields,
      openApiDoc,
    );
    validateBlobTransport(opKey, ext.blobTransport, ext.semantics, requestMediaTypes);
    validateWriteOnlyRedaction(
      opKey,
      ext.writeOnlyRedaction,
      ext.semantics.access,
      requestSensitiveFields,
    );
    validateExecutionOutcome(opKey, ext.semantics.access, ext.executionOutcome);
    validateOperationOAuthScopes(
      opKey,
      overlay.slices[ext.slice]!,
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
          ...collectMethodSensitiveFields(method),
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
        overlay.slices[ext.slice]?.boundParams ?? [],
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
  const seenConfiguratorFiles = new Set<string>();
  const sortedSlices: Record<string, SliceMetadataSpec> = {};
  for (const id of Object.keys(overlay.slices).toSorted()) {
    const sliceSpec = overlay.slices[id]!;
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
    validateSliceLifecycleAndConfigurator(id, sliceSpec, sortedOperations, seenConfiguratorFiles);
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
  "placeholder",
  "disabledPlaceholder",
  "enablementSummary",
  "enablementSteps",
  "steps",
  "reason",
  "missingLabel",
  "retryLabel",
  "missingMessage",
  "waitingMessage",
  "deniedFallbackMessage",
  "timeoutMessage",
]);

const PROSE_MAP_VALUE_FIELDS = new Set([
  "verifiedSpecOmissions",
  "documentedIgnoredReadFields",
]);

const RECORD_MAP_FIELDS = new Set([
  "slices",
  "operations",
  "actions",
  "errorCodes",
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
