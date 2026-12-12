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
  GatekeeperStateMapping,
  GatekeeperWriteOnlyRedactionSpec,
  MetadataActionPolicyHints,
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
  seenModels: Set<Model>,
  out: Set<string>,
): void {
  if (!type) return;
  switch (type.kind) {
    case "model": {
      const model = type.model;
      if (seenModels.has(model)) return;
      seenModels.add(model);
      collectSensitiveFieldsFromType(model.type, seenModels, out);
      break;
    }
    case "array":
      collectSensitiveFieldsFromType(type.elem, seenModels, out);
      break;
    case "object":
      for (const field of type.fields) {
        if (field.sensitive) {
          out.add(field.wireName);
        }
        collectSensitiveFieldsFromType(field.type, seenModels, out);
      }
      if (type.extra) {
        collectSensitiveFieldsFromType(type.extra, seenModels, out);
      }
      break;
    case "union":
    case "intersection":
      for (const member of type.members) {
        collectSensitiveFieldsFromType(member, seenModels, out);
      }
      break;
    default:
      break;
  }
}

function collectMethodSensitiveFields(method: Method): string[] {
  const seenModels = new Set<Model>();
  const sensitive = new Set<string>();
  if (method.request) {
    collectSensitiveFieldsFromType(method.request, seenModels, sensitive);
  }
  if (method.body) {
    for (const content of method.body.contents) {
      collectSensitiveFieldsFromType(content.type, seenModels, sensitive);
    }
  }
  for (const response of method.responses) {
    for (const content of response.contents) {
      collectSensitiveFieldsFromType(content.type, seenModels, sensitive);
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

function renderCompactDtsSignature(
  method: Method,
  methodName: string,
  boundParams: readonly string[],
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
    const media = method.body.contents[0]?.mediaType ?? "application/json";
    const bodyTs = media.includes("json") ? "Record<string, unknown>" : "string";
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
  readonly properties: Record<string, unknown>;
  readonly required: readonly string[];
  readonly readOnly: boolean;
  readonly writeOnly: boolean;
  readonly additionalProperties?: unknown;
  readonly minLength?: number;
  readonly uniqueItems?: boolean;
  readonly collectionType?: string;
}
function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveOpenApiJsonPointer(
  openApiDoc: RawOpenApiDocument,
  ref: string,
  context: string,
): Record<string, unknown> {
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
  if (!isPlainRecord(current)) {
    throw new Error(`${context}: OpenAPI $ref "${ref}" did not resolve to a schema object.`);
  }
  return current;
}

function derefOpenApiSchema(
  openApiDoc: RawOpenApiDocument,
  rawSchema: unknown,
  context: string,
  seenRefs: ReadonlySet<string> = new Set(),
): DereferencedOpenApiSchema {
  if (!isPlainRecord(rawSchema)) {
    return { properties: {}, required: [], readOnly: false, writeOnly: false };
  }
  let base: DereferencedOpenApiSchema = {
    properties: {},
    required: [],
    readOnly: false,
    writeOnly: false,
  };
  let nextSeen = seenRefs;
  if (typeof rawSchema.$ref === "string") {
    if (!seenRefs.has(rawSchema.$ref)) {
      const mutableSeen = new Set(seenRefs);
      mutableSeen.add(rawSchema.$ref);
      nextSeen = mutableSeen;
      const target = resolveOpenApiJsonPointer(openApiDoc, rawSchema.$ref, context);
      base = derefOpenApiSchema(openApiDoc, target, context, nextSeen);
    }
  }

  const allOfProps: Record<string, unknown> = {};
  const allOfRequired = new Set<string>();
  let allOfReadOnly = false;
  let allOfWriteOnly = false;
  let allOfType: string | undefined;
  let allOfPossibleTypes: string[] | undefined;
  let allOfEnumValues: readonly unknown[] | undefined;
  let allOfItems: DereferencedOpenApiSchema | undefined;
  let allOfAdditionalProps: unknown;
  let allOfMinLength: number | undefined;
  let allOfUniqueItems = false;
  let allOfCollectionType: string | undefined;

  if (Array.isArray(rawSchema.allOf)) {
    for (const item of rawSchema.allOf) {
      const d = derefOpenApiSchema(openApiDoc, item, context, nextSeen);
      Object.assign(allOfProps, d.properties);
      for (const req of d.required) allOfRequired.add(req);
      if (d.readOnly) allOfReadOnly = true;
      if (d.writeOnly) allOfWriteOnly = true;
      if (!allOfType && d.type) allOfType = d.type;
      if (d.possibleTypes && d.possibleTypes.length > 0) {
        if (!allOfPossibleTypes) {
          allOfPossibleTypes = [...d.possibleTypes];
        } else {
          const intersection = allOfPossibleTypes.filter((t) => d.possibleTypes!.includes(t));
          if (intersection.length > 0) allOfPossibleTypes = intersection;
        }
      }
      if (d.enumValues !== undefined) {
        allOfEnumValues = allOfEnumValues
          ? allOfEnumValues.filter((v) =>
              d.enumValues!.some((ev) => JSON.stringify(ev) === JSON.stringify(v)),
            )
          : d.enumValues;
      }
      if (!allOfItems && d.items) allOfItems = d.items;
      if (d.additionalProperties !== undefined) allOfAdditionalProps = d.additionalProperties;
      if (d.minLength !== undefined) {
        allOfMinLength = Math.max(allOfMinLength ?? 0, d.minLength);
      }
      if (d.uniqueItems) allOfUniqueItems = true;
      if (!allOfCollectionType && d.collectionType) allOfCollectionType = d.collectionType;
    }
  }

  const variantLists: unknown[] = [
    ...(Array.isArray(rawSchema.oneOf) ? rawSchema.oneOf : []),
    ...(Array.isArray(rawSchema.anyOf) ? rawSchema.anyOf : []),
  ];
  const variantProps: Record<string, unknown> = {};
  const variantCommonRequired: string[] = [];
  let variantType: string | undefined;
  let variantPossibleTypes: string[] | undefined;
  let variantEnumValues: readonly unknown[] | undefined;
  let variantItems: DereferencedOpenApiSchema | undefined;
  let variantReadOnly = false;
  let variantWriteOnly = false;
  let variantAdditionalProps: unknown;

  if (variantLists.length > 0) {
    const derefVariants = variantLists.map((v) =>
      derefOpenApiSchema(openApiDoc, v, context, nextSeen),
    );
    variantReadOnly = derefVariants.every((v) => v.readOnly);
    variantWriteOnly = derefVariants.every((v) => v.writeOnly);
    const objectVariants = derefVariants.filter((v) => Object.keys(v.properties).length > 0);
    const propBuckets = new Map<string, unknown[]>();
    const collectedTypes = new Set<string>();
    let allVariantsTyped = true;
    const collectedEnums: unknown[] = [];
    let allVariantsHaveEnum = true;
    for (const v of derefVariants) {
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
          if (!collectedEnums.some((existing) => JSON.stringify(existing) === JSON.stringify(ev))) {
            collectedEnums.push(ev);
          }
        }
      } else {
        allVariantsHaveEnum = false;
      }
      if (!variantItems && v.items) variantItems = v.items;
      if (v.additionalProperties === true || isPlainRecord(v.additionalProperties)) {
        variantAdditionalProps = v.additionalProperties;
      } else if (variantAdditionalProps === undefined && v.additionalProperties === false) {
        variantAdditionalProps = false;
      }
      for (const [pk, pv] of Object.entries(v.properties)) {
        const bucket = propBuckets.get(pk) ?? [];
        bucket.push(pv);
        propBuckets.set(pk, bucket);
      }
    }
    if (allVariantsTyped && collectedTypes.size > 0) {
      variantPossibleTypes = [...collectedTypes].toSorted();
    }
    if (allVariantsHaveEnum && collectedEnums.length > 0) {
      variantEnumValues = collectedEnums;
    }
    for (const [pk, bucket] of propBuckets.entries()) {
      if (bucket.length === 1) {
        variantProps[pk] = bucket[0];
      } else {
        variantProps[pk] = { oneOf: bucket };
      }
    }
    if (objectVariants.length > 0) {
      const reqSets = objectVariants.map((v) => new Set(v.required));
      for (const candidate of reqSets[0]!) {
        if (reqSets.every((s) => s.has(candidate))) {
          variantCommonRequired.push(candidate);
        }
      }
    }
  }

  const ownProps = isPlainRecord(rawSchema.properties) ? rawSchema.properties : {};
  const ownRequired = Array.isArray(rawSchema.required)
    ? rawSchema.required.filter((r): r is string => typeof r === "string")
    : [];

  const mergedProps: Record<string, unknown> = {
    ...base.properties,
    ...allOfProps,
    ...variantProps,
    ...ownProps,
  };
  const mergedRequired = [
    ...new Set([...base.required, ...allOfRequired, ...variantCommonRequired, ...ownRequired]),
  ].toSorted();

  const rawType = typeof rawSchema.type === "string" ? rawSchema.type : undefined;
  const rawTypeList = Array.isArray(rawSchema.type)
    ? rawSchema.type.filter((t): t is string => typeof t === "string")
    : undefined;
  const resolvedType =
    rawType ??
    rawTypeList?.find((t) => t !== "null") ??
    base.type ??
    allOfType ??
    variantType ??
    (Object.keys(mergedProps).length > 0 ? "object" : undefined);

  const ownPossibleTypes = rawType
    ? [rawType]
    : rawTypeList && rawTypeList.length > 0
      ? rawTypeList
      : undefined;
  const basePossibleTypes =
    ownPossibleTypes ??
    base.possibleTypes ??
    allOfPossibleTypes ??
    variantPossibleTypes ??
    (resolvedType ? [resolvedType] : undefined);
  const possibleTypes = basePossibleTypes
    ? [
        ...new Set([...basePossibleTypes, ...(rawSchema.nullable === true ? ["null"] : [])]),
      ].toSorted()
    : undefined;

  const ownEnumValues = Array.isArray(rawSchema.enum)
    ? rawSchema.enum
    : rawSchema.const !== undefined
      ? [rawSchema.const]
      : undefined;
  const enumValues = ownEnumValues ?? base.enumValues ?? allOfEnumValues ?? variantEnumValues;

  const ownItems =
    rawSchema.items !== undefined && isPlainRecord(rawSchema.items)
      ? derefOpenApiSchema(openApiDoc, rawSchema.items, context, nextSeen)
      : undefined;
  const items = ownItems ?? base.items ?? allOfItems ?? variantItems;

  const additionalProperties =
    rawSchema.additionalProperties !== undefined
      ? rawSchema.additionalProperties
      : variantAdditionalProps !== undefined
        ? variantAdditionalProps
        : allOfAdditionalProps !== undefined
          ? allOfAdditionalProps
          : base.additionalProperties;

  const minLength =
    typeof rawSchema.minLength === "number"
      ? rawSchema.minLength
      : (allOfMinLength ?? base.minLength);
  const uniqueItems = Boolean(rawSchema.uniqueItems || allOfUniqueItems || base.uniqueItems);
  const collectionType =
    typeof rawSchema["x-stainless-collection-type"] === "string"
      ? rawSchema["x-stainless-collection-type"]
      : (allOfCollectionType ?? base.collectionType);

  return {
    ...(resolvedType ? { type: resolvedType } : {}),
    ...(possibleTypes ? { possibleTypes } : {}),
    ...(enumValues !== undefined ? { enumValues } : {}),
    ...(items ? { items } : {}),
    properties: mergedProps,
    required: mergedRequired,
    readOnly: Boolean(rawSchema.readOnly || allOfReadOnly || base.readOnly || variantReadOnly),
    writeOnly: Boolean(rawSchema.writeOnly || allOfWriteOnly || base.writeOnly || variantWriteOnly),
    ...(additionalProperties !== undefined ? { additionalProperties } : {}),
    ...(minLength !== undefined ? { minLength } : {}),
    ...(uniqueItems ? { uniqueItems } : {}),
    ...(collectionType ? { collectionType } : {}),
  };
}

function isPrimitiveTypeCompatible(readType: string, writeType: string): boolean {
  if (readType === writeType) return true;
  if (readType === "integer" && writeType === "number") return true;
  return false;
}

function describeReadWriteSchemaIncompatibility(
  openApiDoc: RawOpenApiDocument,
  readSchema: DereferencedOpenApiSchema,
  writeSchema: DereferencedOpenApiSchema,
  fieldPath: string,
  context: string,
  depth = 0,
): string | undefined {
  if (depth > 6) return undefined;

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

  if (writeSchema.enumValues !== undefined) {
    if (readSchema.enumValues === undefined) {
      return `${fieldPath}: read schema is unconstrained while write schema restricts enum values`;
    }
    for (const rv of readSchema.enumValues) {
      const allowed = writeSchema.enumValues.some(
        (wv) => JSON.stringify(wv) === JSON.stringify(rv),
      );
      if (!allowed) {
        return `${fieldPath}: read enum value ${JSON.stringify(rv)} is not allowed by write schema`;
      }
    }
  }

  const readIsArray = readTypes?.includes("array") ?? false;
  const writeIsArray = writeTypes?.includes("array") ?? false;
  if (readIsArray && writeIsArray && readSchema.items && writeSchema.items) {
    const itemErr = describeReadWriteSchemaIncompatibility(
      openApiDoc,
      readSchema.items,
      writeSchema.items,
      `${fieldPath}[]`,
      context,
      depth + 1,
    );
    if (itemErr) return itemErr;
  }

  const readIsObject = readTypes?.includes("object") ?? false;
  const writeIsObject = writeTypes?.includes("object") ?? false;
  if (readIsObject && writeIsObject) {
    for (const reqKey of writeSchema.required) {
      if (!(reqKey in readSchema.properties)) {
        return `${fieldPath}.${reqKey}: required by write schema but absent from read schema`;
      }
      const readSub = derefOpenApiSchema(openApiDoc, readSchema.properties[reqKey], context);
      if (readSub.writeOnly) {
        return `${fieldPath}.${reqKey}: required by write schema but marked writeOnly in read schema`;
      }
      if (reqKey in writeSchema.properties) {
        const writeSub = derefOpenApiSchema(openApiDoc, writeSchema.properties[reqKey], context);
        if (writeSub.readOnly) {
          return `${fieldPath}.${reqKey}: required by write schema but marked readOnly in write schema`;
        }
      }
    }
    for (const subKey of Object.keys(readSchema.properties).toSorted()) {
      if (!(subKey in writeSchema.properties)) continue;
      const readSub = derefOpenApiSchema(openApiDoc, readSchema.properties[subKey], context);
      const writeSub = derefOpenApiSchema(openApiDoc, writeSchema.properties[subKey], context);
      if (readSub.readOnly || writeSub.readOnly || writeSub.writeOnly) continue;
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
  if (!rawSchema) {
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

function extractOpenApiWriteBodySchema(
  openApiDoc: RawOpenApiDocument,
  writeOpKey: string,
  propertyPath: string | undefined,
  context: string,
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
  const media =
    content["application/json"] ?? content["multipart/form-data"] ?? Object.values(content)[0];
  const rawSchema = isPlainRecord(media) ? media.schema : undefined;
  if (!rawSchema) {
    throw new Error(`${context}: writeOperation "${writeOpKey}" requestBody has no schema.`);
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
    for (const seg of segments) {
      if (!(seg in current.properties)) {
        throw new Error(
          `${context}: writeOperation "${writeOpKey}" schema is missing property "${seg}" from writePropertyPaths.`,
        );
      }
      current = derefOpenApiSchema(openApiDoc, current.properties[seg], context);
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
  const writeSchema = extractOpenApiWriteBodySchema(
    openApiDoc,
    writeOpKey,
    writePropertyPath,
    context,
  );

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
  if (fullReplace.verifiedSpecOmissions) {
    for (const rawField of Object.keys(fullReplace.verifiedSpecOmissions).toSorted()) {
      const field = rawField.trim();
      if (!field) {
        throw new Error(`${context}.verifiedSpecOmissions cannot contain empty field names.`);
      }
      const omission = fullReplace.verifiedSpecOmissions[rawField]!;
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
      const alreadyWritableInDestination = existingWriteVariants.some(
        (w) => !w.readOnly && !w.writeOnly,
      );
      if (alreadyWritableInDestination) {
        throw new Error(
          `${context}.verifiedSpecOmissions["${field}"] is already writable in destination "${writeOpKey}" OpenAPI schema; remove the redundant override.`,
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
        const refSchema = extractOpenApiWriteBodySchema(
          openApiDoc,
          refWriteOp,
          omission.schemaPropertyPath?.trim() || undefined,
          `${context}.verifiedSpecOmissions["${field}"]`,
        );
        const rawRefProp = refSchema.properties[field];
        if (!rawRefProp) {
          throw new Error(
            `${context}.verifiedSpecOmissions["${field}"] field "${field}" was not found in schemaFromWriteOperation ("${refWriteOp}").`,
          );
        }
        bucket.push(
          derefOpenApiSchema(
            openApiDoc,
            rawRefProp,
            `${context}.verifiedSpecOmissions["${field}"]`,
          ),
        );
      }
      verifiedOmissionProps.set(field, bucket);
      compiledVerifiedOmissions[field] = reason;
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
      if (effectiveWritableVariants.length > 0) {
        const incompatibilities = effectiveWritableVariants.map((w) =>
          describeReadWriteSchemaIncompatibility(openApiDoc, readProp, w, propName, context),
        );
        if (incompatibilities.every((err) => err !== undefined)) {
          throw new Error(
            `${context}: field "${propName}" has incompatible read/write OpenAPI schemas (${incompatibilities.join("; ")}). Add an explicit mapping or declare it in managedFields.`,
          );
        }
        compatibleWritableVariants = effectiveWritableVariants.filter(
          (_, i) => incompatibilities[i] === undefined,
        );
      }
      autoCarryFields.push(propName);
      const effType = readProp.type ?? compatibleWritableVariants.find((w) => w.type)?.type;
      let omitEmptyString: boolean | undefined;
      let omitEmptyObject: boolean | undefined;
      let isSetArray: boolean | undefined;
      let allowedSubkeys: string[] | undefined;
      let requiredSubkeys: string[] | undefined;
      if (effType === "string") {
        const hasPositiveMinLength =
          (readProp.minLength ?? 0) > 0 ||
          compatibleWritableVariants.some((w) => (w.minLength ?? 0) > 0);
        if (hasPositiveMinLength) omitEmptyString = true;
      } else if (effType === "array") {
        if (
          readProp.uniqueItems ||
          readProp.collectionType === "set" ||
          compatibleWritableVariants.some((w) => w.uniqueItems || w.collectionType === "set")
        ) {
          isSetArray = true;
        }
      } else if (effType === "object") {
        if (
          Object.keys(readProp.properties).length > 0 ||
          compatibleWritableVariants.some((w) => Object.keys(w.properties).length > 0)
        ) {
          omitEmptyObject = true;
        }
        const allowsArbitrarySubkeys = compatibleWritableVariants.some(
          (w) => w.additionalProperties === true || isPlainRecord(w.additionalProperties),
        );
        if (!allowsArbitrarySubkeys) {
          const subkeys = new Set<string>();
          const sources = compatibleWritableVariants.some(
            (w) => Object.keys(w.properties).length > 0,
          )
            ? compatibleWritableVariants
            : [readProp];
          for (const src of sources) {
            for (const [subKey, rawSubSchema] of Object.entries(src.properties)) {
              const subProp = derefOpenApiSchema(openApiDoc, rawSubSchema, context);
              if (!subProp.readOnly) subkeys.add(subKey);
            }
          }
          if (subkeys.size > 0) {
            allowedSubkeys = [...subkeys].toSorted();
          }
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
    } else {
      ignoredReadFields.push(propName);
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

function validateConfinement(
  opKey: string,
  confinement: GatekeeperConfinementSpec | undefined,
  overlayOperations: Readonly<Record<string, GatekeeperOperationExtension>>,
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
): void {
  if (!spec) return;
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
        clonedItem[verb] = { ...(op as Record<string, unknown>) };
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
      opRec["x-forge-aliases"] = opRec["x-forge-aliases"].map((alias) =>
        isPlainRecord(alias) ? { ...alias, "x-gatekeeper": ext } : alias,
      );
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

  for (const group of forge.groups) {
    const groupPath = group.path.map((segment) => segment.snake()).join(".");
    for (const method of group.methods) {
      totalForgeMethods++;
      if (method.hidden) totalHiddenMethods++;
      if (method.confirmation !== undefined) totalConfirmationMethods++;
      const rawExt = method.extension("x-gatekeeper");
      if (!rawExt || typeof rawExt !== "object") continue;

      const ext = rawExt as unknown as GatekeeperOperationExtension;
      const opKey = normalizeMethodKey(method.httpMethod, method.path);
      if (matchedKeys.has(opKey)) continue;
      if (!overlay.slices[ext.slice]) {
        throw new Error(
          `Operation "${opKey}" references unknown slice "${ext.slice}" not defined in overlay.slices.`,
        );
      }

      if (method.hidden && !ext.quirks?.allowHidden) {
        throw new Error(
          `Operation "${opKey}" is marked x-forge-hidden=true by Forge and requires quirks.allowHidden=true to admit.`,
        );
      }

      const requestMediaTypes = collectRequestMediaTypes(method);
      validateConfinement(opKey, ext.confinement, overlay.operations);
      validateBlobTransport(opKey, ext.blobTransport, ext.semantics, requestMediaTypes);
      validateWriteOnlyRedaction(opKey, ext.writeOnlyRedaction);
      validateExecutionOutcome(opKey, ext.semantics.access, ext.executionOutcome);
      if (ext.requiredOAuthScopes !== undefined) {
        if (
          !Array.isArray(ext.requiredOAuthScopes) ||
          ext.requiredOAuthScopes.length === 0 ||
          ext.requiredOAuthScopes.some((s) => typeof s !== "string" || s.trim().length === 0)
        ) {
          throw new Error(
            `Operation "${opKey}" requiredOAuthScopes must be a non-empty array of non-empty strings.`,
          );
        }
      }

      const actionTags: string[] = [];
      let resolvedPrimaryStateMapping = ext.stateMapping;
      if (ext.semantics.access === "read" && method.confirmation !== undefined) {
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
          method.confirmation,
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
              method.confirmation,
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

      matchedKeys.add(opKey);
      operations[opKey] = {
        key: opKey,
        httpMethod: method.httpMethod,
        path: method.path,
        forgeGroup: groupPath || "root",
        forgeMethod: method.name.camel(),
        summary: method.summary,
        deprecated: method.deprecated,
        ...(method.availability ? { availability: method.availability } : {}),
        hidden: method.hidden,
        ...(method.confirmation !== undefined ? { confirmation: method.confirmation } : {}),
        apiTokenGroups: extractApiTokenGroups(method),
        requestMediaTypes,
        sensitiveFields: [
          ...new Set([
            ...collectMethodSensitiveFields(method),
            ...(ext.writeOnlyRedaction?.fields ?? []),
          ]),
        ].toSorted(),
        family: ext.family,
        slice: ext.slice,
        methodName: ext.methodName,
        dtsSignature: renderCompactDtsSignature(
          method,
          ext.methodName,
          overlay.slices[ext.slice]?.boundParams ?? [],
        ),
        access: ext.semantics.access,
        dataExposure: ext.semantics.dataExposure,
        actionTags,
        ...(ext.quirks ? { quirks: ext.quirks } : {}),
        ...(resolvedPrimaryStateMapping ? { stateMapping: resolvedPrimaryStateMapping } : {}),
        ...(ext.confinement ? { confinement: ext.confinement } : {}),
        ...(ext.blobTransport ? { blobTransport: ext.blobTransport } : {}),
        ...(ext.writeOnlyRedaction ? { writeOnlyRedaction: ext.writeOnlyRedaction } : {}),
        ...(ext.executionOutcome ? { executionOutcome: ext.executionOutcome } : {}),
        ...(ext.requiredOAuthScopes ? { requiredOAuthScopes: ext.requiredOAuthScopes } : {}),
      };
    }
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

  return {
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

/** Recursively sanitizes all strings in a JSON-compatible value to pure ASCII (`<= U+007F`). */
export function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === "string") return sanitizeAsciiString(value);
  if (Array.isArray(value)) return value.map(sanitizeJsonValue);
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[sanitizeAsciiString(k)] = sanitizeJsonValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Renders a `CompiledForgeCatalog` as a deterministic, ASCII-only TypeScript
 * module exporting `FORGE_PROVENANCE`, `CF_SLICES`, `CF_OPERATIONS`, and `CF_ACTIONS`.
 */
export function renderCompiledCatalogModule(
  catalog: CompiledForgeCatalog,
  options?: RenderCompiledCatalogOptions,
): string {
  const safe = sanitizeJsonValue(catalog) as CompiledForgeCatalog;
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
