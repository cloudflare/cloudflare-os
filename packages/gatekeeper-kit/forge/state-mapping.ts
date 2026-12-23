/** Build-time `stateMapping` validation and `fullReplaceProjection` OpenAPI schema-intersection compiler. */
import type { CompiledFullReplaceFieldRule, CompiledFullReplaceProjection, CompiledObjectBranchRule, CompiledStateMapping, GatekeeperFullReplaceProjectionSource, GatekeeperOperationExtension, GatekeeperStateMapping, PayloadCodecKind } from "../src/policy.ts";
import { parseResponseProjectionPath, type ResponseProjectionSegment } from "../src/policy-l1.ts";
import { selectRequestMediaTypeForCodec } from "./forge-introspection.ts";
import { isPlainRecord, lookupOpenApiOperation, type RawOpenApiDocument } from "./openapi-prep.ts";
import { isJsonCapableMediaType } from "./response-projection.ts";
import { assertNoUnsupportedDynamicRef, resolveLocalRef, resolveOpenApiObjectOrRef } from "./sensitive-fields.ts";
type Constraints = Readonly<Record<string, number | readonly (string | number)[]>>;
interface SchemaBranchGroup { readonly branches: readonly DerefSchema[]; readonly exclusive: boolean; }
interface DerefSchema { readonly excludes?: readonly DerefSchema[]; readonly types: readonly string[]; readonly nullable: boolean; readonly nullOnly?: boolean; readonly readOnly: boolean; readonly writeOnly: boolean; readonly properties: Readonly<Record<string, unknown>>; readonly required: readonly string[]; readonly items?: unknown; readonly additionalProperties?: unknown; readonly enumValues?: readonly unknown[]; readonly constraints?: Constraints; readonly uniqueItems?: boolean; readonly isSetCollection?: boolean; readonly hasPrefixItems?: boolean; readonly hasPatternProperties?: boolean; readonly hasUnsupportedConstraints?: boolean; readonly oneOfGroups?: readonly SchemaBranchGroup[]; readonly unsatisfiableReason?: string; }
const MAX_SCHEMA_DEPTH = 16, EMPTY_SCHEMA: DerefSchema = { types: [], nullable: true, readOnly: false, writeOnly: false, properties: {}, required: [] }, NULL_SCHEMA: DerefSchema = { ...EMPTY_SCHEMA, nullOnly: true };
const MIN_KEYS = ["minimum", "exclusiveMinimum", "minLength", "minItems", "minProperties"] as const, MAX_KEYS = ["maximum", "exclusiveMaximum", "maxLength", "maxItems", "maxProperties"] as const, EXACT_KEYS = ["multipleOf", "pattern", "format"] as const;
const hasUnsupportedWriteConstraint = (raw: Record<string, unknown>): boolean => (raw["not"] !== undefined && raw["not"] !== false) || raw["contains"] !== undefined || (["dependentRequired", "dependentSchemas", "dependencies", "patternProperties"] as const).some((k) => isPlainRecord(raw[k]) && Object.keys(raw[k]).length > 0) || (["propertyNames", "unevaluatedProperties", "unevaluatedItems", "if", "then", "else"] as const).some((k) => raw[k] === false || (isPlainRecord(raw[k]) && Object.keys(raw[k]).length > 0));
const isReadOnly = (s: DerefSchema): boolean => s.readOnly && !s.writeOnly, isWriteOnly = (s: DerefSchema): boolean => s.writeOnly && !s.readOnly, hasOwn = (obj: Readonly<Record<string, unknown>>, k: string): boolean => Object.hasOwn(obj, k), setOwn = <T>(obj: Record<string, T>, k: string, value: T): void => { Object.defineProperty(obj, k, { value, enumerable: true, writable: true, configurable: true }); }, allowsRefSiblings = (doc: RawOpenApiDocument): boolean => { const m = typeof doc.openapi === "string" ? /^(\d+)\.(\d+)/.exec(doc.openapi.trim()) : null; return m !== null && (Number(m[1]) > 3 || (Number(m[1]) === 3 && Number(m[2]) >= 1)); };
const jsonEq = (a: unknown, b: unknown): boolean => a === b || (typeof a === "object" && a !== null && typeof b === "object" && b !== null && (Array.isArray(a) ? Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonEq(v, b[i])) : !Array.isArray(b) && Object.keys(a).length === Object.keys(b).length && Object.keys(a).every((k) => hasOwn(b as Record<string, unknown>, k) && jsonEq((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))));
const extractEnumValues = (raw: Record<string, unknown>): readonly unknown[] | undefined => { const hasEnum = Array.isArray(raw["enum"]), hasConst = hasOwn(raw, "const"); return hasEnum && hasConst ? (raw["enum"] as readonly unknown[]).filter((v) => jsonEq(v, raw["const"])) : hasConst ? [raw["const"]] : hasEnum ? (raw["enum"] as readonly unknown[]) : undefined; };
function extractConstraints(raw: Record<string, unknown>): Constraints | undefined {
  const c: Record<string, number | readonly (string | number)[]> = {};
  for (const k of [...MIN_KEYS, ...MAX_KEYS]) if (typeof raw[k] === "number" && Number.isFinite(raw[k])) c[k] = raw[k];
  if (raw["exclusiveMinimum"] === true && typeof c["minimum"] === "number") { c["exclusiveMinimum"] = c["minimum"]; delete c["minimum"]; }
  if (raw["exclusiveMaximum"] === true && typeof c["maximum"] === "number") { c["exclusiveMaximum"] = c["maximum"]; delete c["maximum"]; }
  for (const k of EXACT_KEYS) if (k === "multipleOf" ? typeof raw[k] === "number" && Number.isFinite(raw[k]) : typeof raw[k] === "string") c[k] = [raw[k] as string | number];
  return Object.keys(c).length > 0 ? c : undefined;
}
function mergeConstraints(a?: Constraints, b?: Constraints): Constraints | undefined {
  if (!a || !b) return a ?? b; const out: Record<string, number | readonly (string | number)[]> = { ...a };
  for (const k of MIN_KEYS) if (typeof b[k] === "number") out[k] = typeof out[k] === "number" ? Math.max(out[k] as number, b[k] as number) : b[k];
  for (const k of MAX_KEYS) if (typeof b[k] === "number") out[k] = typeof out[k] === "number" ? Math.min(out[k] as number, b[k] as number) : b[k];
  for (const k of EXACT_KEYS) if (Array.isArray(b[k])) out[k] = Array.isArray(out[k]) ? [...new Set([...(out[k] as readonly (string | number)[]), ...(b[k] as readonly (string | number)[])])] : b[k];
  return out;
}
function areConstraintsCompatible(rc?: Constraints, wc?: Constraints): boolean {
  if (!wc) return true;
  const r = rc ?? {}, num = (k: string): number | undefined => (typeof r[k] === "number" ? (r[k] as number) : undefined);
  for (const k of MIN_KEYS) { const w = wc[k]; if (typeof w === "number" && !(k === "minimum" ? (num("minimum") !== undefined && num("minimum")! >= w) || (num("exclusiveMinimum") !== undefined && num("exclusiveMinimum")! >= w) : k === "exclusiveMinimum" ? (num("exclusiveMinimum") !== undefined && num("exclusiveMinimum")! >= w) || (num("minimum") !== undefined && num("minimum")! > w) : num(k) !== undefined && num(k)! >= w)) return false; }
  for (const k of MAX_KEYS) { const w = wc[k]; if (typeof w === "number" && !(k === "maximum" ? (num("maximum") !== undefined && num("maximum")! <= w) || (num("exclusiveMaximum") !== undefined && num("exclusiveMaximum")! <= w) : k === "exclusiveMaximum" ? (num("exclusiveMaximum") !== undefined && num("exclusiveMaximum")! <= w) || (num("maximum") !== undefined && num("maximum")! < w) : num(k) !== undefined && num(k)! <= w)) return false; }
  return EXACT_KEYS.every((k) => !Array.isArray(wc[k]) || (Array.isArray(r[k]) && (wc[k] as readonly (string | number)[]).every((v) => (r[k] as readonly (string | number)[]).includes(v))));
}
const jsonTypeOf = (v: unknown): string => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "number" ? (Number.isInteger(v) ? "integer" : "number") : typeof v), valueMatchesTypes = (v: unknown, types: readonly string[], nullable: boolean, nullOnly?: boolean): boolean => v === null ? nullable : !nullOnly && (types.length === 0 || types.includes(jsonTypeOf(v)) || (jsonTypeOf(v) === "integer" && types.includes("number")));
function normalizeSchemaTypes(raw: Record<string, unknown>, oas31: boolean): { types: string[]; nullable: boolean; nullOnly?: boolean } {
  let nullable = !oas31 && raw["nullable"] === true, explicit = false;
  const types = new Set<string>(), add = (t: string): void => { explicit = true; if (t === "null") nullable = true; else types.add(t); }, rawType = raw["type"];
  if (typeof rawType === "string") add(rawType); else if (Array.isArray(rawType)) for (const e of rawType) if (typeof e === "string") add(e);
  if (types.size === 0 && !explicit) { const vals = extractEnumValues(raw); if (vals) { explicit = true; for (const v of vals) { const t = jsonTypeOf(v); if (t === "null") { if (oas31 || raw["nullable"] !== false) nullable = true; } else if (t !== "undefined") types.add(t); } } else nullable = oas31 || raw["nullable"] !== false; }
  return { types: [...types].toSorted(), nullable, ...(types.size === 0 && nullable && explicit ? { nullOnly: true } : {}) };
}
const mergeSub = (a: unknown, b: unknown): unknown => (a !== undefined && b !== undefined ? { allOf: [a, b] } : (b ?? a));
function mergeDerefSchemas(base: DerefSchema, extra: DerefSchema): DerefSchema {
  let types: readonly string[], unsatisfiableReason = base.unsatisfiableReason ?? extra.unsatisfiableReason, nullOnly = Boolean(base.nullOnly || extra.nullOnly), nullable = base.nullable && extra.nullable;
  if (nullOnly) { types = []; if (!nullable && !unsatisfiableReason) unsatisfiableReason = `conflicting allOf types (${base.nullOnly ? "null" : base.types.join("|")} vs ${extra.nullOnly ? "null" : extra.types.join("|")})`; }
  else if (base.types.length === 0) types = extra.types;
  else if (extra.types.length === 0) types = base.types;
  else {
    const overlap = base.types.filter((t) => extra.types.includes(t) || (t === "integer" && extra.types.includes("number")));
    if (base.types.includes("number") && extra.types.includes("integer") && !overlap.includes("integer")) overlap.push("integer");
    types = overlap;
    if (overlap.length === 0) { if (nullable) nullOnly = true; else if (!unsatisfiableReason) unsatisfiableReason = `conflicting allOf types (${base.types.join("|")} vs ${extra.types.join("|")})`; }
  }
  const rawEnum = base.enumValues && extra.enumValues ? base.enumValues.filter((ev) => extra.enumValues!.some((ev2) => jsonEq(ev, ev2))) : (extra.enumValues ?? base.enumValues); let enumValues = rawEnum?.filter((ev) => valueMatchesTypes(ev, types, nullable, nullOnly));
  if (enumValues) { if (!enumValues.includes(null)) { nullable = false; nullOnly = false; } else if (enumValues.length > 0 && enumValues.every((ev) => ev === null)) { nullOnly = true; types = []; } }
  if (enumValues && enumValues.length === 0 && !unsatisfiableReason) unsatisfiableReason = "conflicting allOf enum values";
  const baseClosed = base.additionalProperties === false && !base.hasPatternProperties, extraClosed = extra.additionalProperties === false && !extra.hasPatternProperties;
  const baseAp = isPlainRecord(base.additionalProperties) ? base.additionalProperties : undefined, extraAp = isPlainRecord(extra.additionalProperties) ? extra.additionalProperties : undefined;
  const properties: Record<string, unknown> = {};
  for (const k of new Set([...Object.keys(base.properties), ...Object.keys(extra.properties)])) {
    const inBase = hasOwn(base.properties, k), inExtra = hasOwn(extra.properties, k);
    if ((inBase && !inExtra && extraClosed) || (!inBase && inExtra && baseClosed)) continue;
    const val = inBase && inExtra ? mergeSub(base.properties[k], extra.properties[k]) : inBase ? (extraAp !== undefined ? mergeSub(base.properties[k], extraAp) : base.properties[k]) : (baseAp !== undefined ? mergeSub(baseAp, extra.properties[k]) : extra.properties[k]);
    setOwn(properties, k, val);
  }
  const additionalProperties = baseClosed || extraClosed ? false : base.additionalProperties === true ? (extra.additionalProperties ?? true) : extra.additionalProperties === true ? (base.additionalProperties ?? true) : mergeSub(base.additionalProperties, extra.additionalProperties);
  const required = [...new Set([...base.required, ...extra.required])].toSorted(), constraints = mergeConstraints(base.constraints, extra.constraints);
  if (!unsatisfiableReason && !nullOnly && types.length === 1 && ((types[0] === "object" && ((typeof constraints?.["maxProperties"] === "number" && (required.length > (constraints["maxProperties"] as number) || ((constraints["minProperties"] as number | undefined) ?? 0) > (constraints["maxProperties"] as number))) || (additionalProperties === false && !(base.hasPatternProperties || extra.hasPatternProperties) && (required.some((k) => !hasOwn(properties, k)) || ((constraints?.["minProperties"] as number | undefined) ?? 0) > Object.keys(properties).length)))) || (types[0] === "string" && typeof constraints?.["minLength"] === "number" && typeof constraints?.["maxLength"] === "number" && constraints["minLength"] > constraints["maxLength"]) || (types[0] === "array" && typeof constraints?.["minItems"] === "number" && typeof constraints?.["maxItems"] === "number" && constraints["minItems"] > constraints["maxItems"]) || ((types[0] === "number" || types[0] === "integer") && ((typeof constraints?.["minimum"] === "number" && typeof constraints?.["maximum"] === "number" && constraints["minimum"] > constraints["maximum"]) || (typeof constraints?.["exclusiveMinimum"] === "number" && typeof constraints?.["maximum"] === "number" && constraints["exclusiveMinimum"] >= constraints["maximum"]) || (typeof constraints?.["minimum"] === "number" && typeof constraints?.["exclusiveMaximum"] === "number" && constraints["minimum"] >= constraints["exclusiveMaximum"]) || (typeof constraints?.["exclusiveMinimum"] === "number" && typeof constraints?.["exclusiveMaximum"] === "number" && constraints["exclusiveMinimum"] >= constraints["exclusiveMaximum"]))))) {     if (nullable) { nullOnly = true; types = []; if (enumValues) enumValues = [null]; } else unsatisfiableReason = "conflicting allOf constraints"; }
  return { types, nullable, ...(types.length === 0 && nullable && nullOnly ? { nullOnly: true } : {}), readOnly: base.readOnly || extra.readOnly, writeOnly: base.writeOnly || extra.writeOnly, properties, required, items: mergeSub(base.items, extra.items), additionalProperties, ...(enumValues !== undefined ? { enumValues } : {}), ...(constraints !== undefined ? { constraints } : {}), ...(base.uniqueItems || extra.uniqueItems ? { uniqueItems: true } : {}), ...(base.isSetCollection || extra.isSetCollection ? { isSetCollection: true } : {}), ...(base.hasPrefixItems || extra.hasPrefixItems ? { hasPrefixItems: true } : {}), ...(base.hasPatternProperties || extra.hasPatternProperties ? { hasPatternProperties: true } : {}), ...(base.hasUnsupportedConstraints || extra.hasUnsupportedConstraints ? { hasUnsupportedConstraints: true } : {}), ...(base.oneOfGroups || extra.oneOfGroups ? { oneOfGroups: [...(base.oneOfGroups ?? []), ...(extra.oneOfGroups ?? [])] } : {}), ...(unsatisfiableReason ? { unsatisfiableReason } : {}) };
}
function derefSchema(doc: RawOpenApiDocument, raw: unknown, seen: ReadonlySet<string> = new Set()): DerefSchema {
  if (!isPlainRecord(raw)) return raw === false ? { ...EMPTY_SCHEMA, nullable: false, unsatisfiableReason: "boolean false schema" } : EMPTY_SCHEMA;
  assertNoUnsupportedDynamicRef(raw); const oas31 = allowsRefSiblings(doc); if (typeof raw["$ref"] === "string" && !oas31) return seen.has(raw["$ref"]) ? EMPTY_SCHEMA : derefSchema(doc, resolveLocalRef(doc, raw["$ref"]), new Set([...seen, raw["$ref"]]));
  const { types: rawTypes, nullable: rawNullable, nullOnly: rawNullOnly } = normalizeSchemaTypes(raw, oas31), rawEnum = extractEnumValues(raw), constraints = extractConstraints(raw), enumValues = rawEnum?.filter((v) => valueMatchesTypes(v, rawTypes, rawNullable, rawNullOnly)), nullable = rawNullable && (!enumValues || enumValues.includes(null)), nullOnly = Boolean((rawNullOnly || (enumValues !== undefined && enumValues.length > 0 && enumValues.every((v) => v === null))) && nullable), types = nullOnly ? [] : rawTypes;
  const local: DerefSchema = { types, nullable, ...(nullOnly ? { nullOnly: true } : {}), readOnly: raw["readOnly"] === true, writeOnly: raw["writeOnly"] === true, properties: isPlainRecord(raw["properties"]) ? { ...raw["properties"] } : {}, required: Array.isArray(raw["required"]) ? raw["required"].filter((r): r is string => typeof r === "string").toSorted() : [], items: raw["items"], additionalProperties: raw["additionalProperties"], ...(enumValues !== undefined ? { enumValues } : {}), ...(enumValues !== undefined && enumValues.length === 0 ? { unsatisfiableReason: "conflicting enum/const values" } : {}), ...(constraints ? { constraints } : {}), ...(raw["uniqueItems"] === true ? { uniqueItems: true } : {}), ...(raw["x-stainless-collection-type"] === "set" ? { isSetCollection: true } : {}), ...(raw["prefixItems"] !== undefined || Array.isArray(raw["items"]) ? { hasPrefixItems: true } : {}), ...(isPlainRecord(raw["patternProperties"]) && Object.keys(raw["patternProperties"]).length > 0 ? { hasPatternProperties: true } : {}), ...(hasUnsupportedWriteConstraint(raw) ? { hasUnsupportedConstraints: true } : {}) };
  let merged: DerefSchema = typeof raw["$ref"] === "string" ? (seen.has(raw["$ref"]) ? local : mergeDerefSchemas(derefSchema(doc, resolveLocalRef(doc, raw["$ref"]), new Set([...seen, raw["$ref"]])), local)) : local;
  if (Array.isArray(raw["allOf"])) for (const part of raw["allOf"]) merged = mergeDerefSchemas(merged, derefSchema(doc, part, seen));
  const branchGroups: SchemaBranchGroup[] = [];
  for (const key of ["oneOf", "anyOf"] as const) if (Array.isArray(raw[key]) && raw[key].length > 0) branchGroups.push({ branches: raw[key].map((b) => derefSchema(doc, b, seen)), exclusive: key === "oneOf" && raw[key].length > 1 });
  return branchGroups.length > 0 ? { ...merged, oneOfGroups: [...(merged.oneOfGroups ?? []), ...branchGroups] } : merged;
}
function expandSchemaBranches(schema: DerefSchema): DerefSchema[] {
  let results: DerefSchema[] = [{ ...schema, oneOfGroups: undefined }];
  for (const group of schema.oneOfGroups ?? []) { const next: DerefSchema[] = []; for (const cur of results) for (const v of group.branches) for (const sub of expandSchemaBranches(v)) {
    const excludes = [...(cur.excludes ?? []), ...(sub.excludes ?? []), ...(group.exclusive ? group.branches.filter((b) => b !== v) : [])];
    next.push({ ...mergeDerefSchemas(cur, sub), ...(excludes.length > 0 ? { excludes } : {}) });
  } results = next; }
  return results;
}
const getRequestRequiredKeys = (doc: RawOpenApiDocument, schema: DerefSchema): string[] => schema.required.filter((k) => !hasOwn(schema.properties, k) || !isReadOnly(derefSchema(doc, schema.properties[k])));
const hasAccessFlagSchema = (doc: RawOpenApiDocument, s: DerefSchema, pred: (b: DerefSchema) => boolean, depth = 0): boolean => depth > MAX_SCHEMA_DEPTH || expandSchemaBranches(s).some((b) => pred(b) || (b.items !== undefined && hasAccessFlagSchema(doc, derefSchema(doc, b.items), pred, depth + 1)) || (isPlainRecord(b.additionalProperties) && hasAccessFlagSchema(doc, derefSchema(doc, b.additionalProperties), pred, depth + 1)) || Object.values(b.properties).some((p) => hasAccessFlagSchema(doc, derefSchema(doc, p), pred, depth + 1))), hasReadOnlySchema = (doc: RawOpenApiDocument, s: DerefSchema, depth = 0): boolean => hasAccessFlagSchema(doc, s, isReadOnly, depth), hasWriteOnlySchema = (doc: RawOpenApiDocument, s: DerefSchema, depth = 0): boolean => hasAccessFlagSchema(doc, s, (b) => b.writeOnly, depth);
function areBranchesCompatible(doc: RawOpenApiDocument, readB: DerefSchema, writeB: DerefSchema, depth = 0): boolean {
  if (depth > MAX_SCHEMA_DEPTH || readB.unsatisfiableReason !== undefined || writeB.unsatisfiableReason !== undefined || isReadOnly(readB) || isReadOnly(writeB) || (depth > 0 && hasReadOnlySchema(doc, readB, depth)) || hasWriteOnlySchema(doc, readB, depth) || hasWriteOnlySchema(doc, writeB, depth)) return false;
  if (writeB.nullOnly || readB.nullOnly) return (!writeB.nullOnly || Boolean(readB.nullOnly)) && writeB.nullable && !writeB.hasUnsupportedConstraints && (!writeB.enumValues || writeB.enumValues.includes(null));
  if (readB.nullable && !writeB.nullable) return false;
  if (writeB.types.length > 0 && (readB.types.length === 0 || !readB.types.every((rt) => writeB.types.includes(rt) || (rt === "integer" && writeB.types.includes("number"))))) return false;
  if (writeB.enumValues && (!readB.enumValues || !readB.enumValues.every((v) => writeB.enumValues!.some((w) => jsonEq(v, w))))) return false;
  if (!areConstraintsCompatible(readB.constraints, writeB.constraints)) return false;
  if (readB.hasPrefixItems || writeB.hasPrefixItems || writeB.hasUnsupportedConstraints) return false;
  const untyped = readB.types.length === 0 && !readB.nullOnly;
  if ((readB.types.includes("array") || untyped) && ((writeB.uniqueItems && !readB.uniqueItems) || (writeB.isSetCollection && !readB.isSetCollection && !readB.uniqueItems) || (writeB.items === false && readB.items !== false) || (readB.items !== undefined && hasReadOnlySchema(doc, derefSchema(doc, readB.items), depth + 1)) || (writeB.items !== undefined && writeB.items !== false && (readB.items === undefined || !areSchemasCompatible(doc, derefSchema(doc, readB.items), derefSchema(doc, writeB.items), depth + 1))))) return false;
  if (readB.types.includes("object") || untyped) {
    if (readB.hasPatternProperties) return false;
    for (const reqKey of getRequestRequiredKeys(doc, writeB)) {
      if (!readB.required.includes(reqKey) || !hasOwn(readB.properties, reqKey)) return false;
      const readSub = derefSchema(doc, readB.properties[reqKey]);
      if (isWriteOnly(readSub) || isReadOnly(readSub) || !areSchemasCompatible(doc, readSub, derefSchema(doc, writeB.properties[reqKey]), depth + 1)) return false;
    }
    const readExtra = isPlainRecord(readB.additionalProperties) ? derefSchema(doc, readB.additionalProperties) : undefined, readFree = readB.additionalProperties === true || readB.additionalProperties === undefined;
    for (const [subKey, rawWriteSub] of Object.entries(writeB.properties)) {
      const writeSub = derefSchema(doc, rawWriteSub);
      if (isReadOnly(writeSub)) { if (hasOwn(readB.properties, subKey) ? !isWriteOnly(derefSchema(doc, readB.properties[subKey])) && (depth > 0 || !isReadOnly(derefSchema(doc, readB.properties[subKey]))) : readB.additionalProperties !== false) return false; continue; }
      if (hasOwn(readB.properties, subKey)) {
        const readSub = derefSchema(doc, readB.properties[subKey]);
        if (isReadOnly(readSub)) { if (depth > 0) return false; continue; } else if (!areSchemasCompatible(doc, readSub, writeSub, depth + 1)) return false;
      } else if (readB.additionalProperties !== false && (!readExtra || !areSchemasCompatible(doc, readExtra, writeSub, depth + 1))) return false;
    }
    const extraReadProps = () => Object.entries(readB.properties).filter(([k, v]) => { const s = derefSchema(doc, v); return !hasOwn(writeB.properties, k) && !(depth === 0 && isReadOnly(s)); });
    if (writeB.additionalProperties === false) { if (readFree || readExtra || extraReadProps().length > 0) return false; }
    else if (isPlainRecord(writeB.additionalProperties)) {
      const writeExtra = derefSchema(doc, writeB.additionalProperties);
      if (readFree || (readExtra && !areSchemasCompatible(doc, readExtra, writeExtra, depth + 1)) || extraReadProps().some(([, v]) => !areSchemasCompatible(doc, derefSchema(doc, v), writeExtra, depth + 1))) return false;
    } else if ((readExtra && hasReadOnlySchema(doc, readExtra, depth + 1)) || extraReadProps().some(([, v]) => hasReadOnlySchema(doc, derefSchema(doc, v), depth + 1))) return false;
  }
    return true;
}
function matchesWriteGroups(doc: RawOpenApiDocument, rb: DerefSchema, base: DerefSchema, groups: readonly SchemaBranchGroup[], depth: number, rule?: CompiledFullReplaceFieldRule): boolean {
  if (groups.length === 0) return areBranchesCompatible(doc, rb, base, depth);
  const [group, ...rest] = groups, matched = group!.branches.filter((b) => matchesWriteGroups(doc, rb, mergeDerefSchemas(base, { ...b, oneOfGroups: undefined }), b.oneOfGroups ? [...b.oneOfGroups, ...rest] : rest, depth, rule));
  return matched.length > 0 && (!group!.exclusive || (matched.length === 1 && group!.branches.every((b) => b === matched[0] || schemasDisjoint(doc, rb, mergeDerefSchemas(base, b), depth, rule))));
}
function normalizeBranchForDisjoint(doc: RawOpenApiDocument, s: DerefSchema, depth: number, rule?: CompiledFullReplaceFieldRule): DerefSchema {
  if (depth > 0 || s.unsatisfiableReason !== undefined || s.nullOnly) return s; let out = s;
  if (rule?.isSetArray && !out.uniqueItems && (out.types.length === 0 || out.types.includes("array"))) { const c = out.constraints && typeof out.constraints["minItems"] === "number" && out.constraints["minItems"] > 1 ? { ...out.constraints, minItems: 1 } : out.constraints; out = { ...out, ...(c ? { constraints: c } : {}) }; delete (out as { enumValues?: readonly unknown[] }).enumValues; if (!c) delete (out as { constraints?: Constraints }).constraints; }
  if (out.types.length === 0 || out.types.includes("object")) {
    const roSet = new Set(rule?.readonlySubkeys ?? []), allowedSet = rule?.allowedSubkeys ? new Set(rule.allowedSubkeys) : undefined;
    const isAlwaysStripped = (k: string, rawSub?: unknown): boolean => roSet.has(k) || (allowedSet !== undefined && !allowedSet.has(k)) || (rawSub !== undefined && isReadOnly(derefSchema(doc, rawSub)));
    const isNullStrippable = (k: string, rawSub?: unknown): boolean => rule !== undefined && (rawSub !== undefined ? schemaAllowsNull(derefSchema(doc, rawSub)) : extraAllowsNull(doc, out)) && (rule.preserveNullSubkeys ? (rule.nonNullableSubkeys?.includes(k) ?? false) : !(rule.nullableSubkeys?.includes(k) ?? false));
    const properties: Record<string, unknown> = {}; let strippedProps = 0, strippedAny = Boolean(rule && (rule.readonlySubkeys || rule.allowedSubkeys || rule.nonNullableSubkeys || !rule.preserveNullSubkeys)), c = out.constraints;
    for (const [k, rawSub] of Object.entries(out.properties)) { const sub = derefSchema(doc, rawSub); if (isAlwaysStripped(k, rawSub) || (sub.nullOnly && isNullStrippable(k, rawSub))) { strippedProps++; strippedAny = true; continue; } setOwn(properties, k, rawSub); }
    const required = out.required.filter((k) => { const rawSub = hasOwn(out.properties, k) ? out.properties[k] : undefined, keep = !isAlwaysStripped(k, rawSub) && !isNullStrippable(k, rawSub); if (!keep) strippedAny = true; return keep; });
    if (c && typeof c["minProperties"] === "number") { const nextMin = rule ? minSurvivingObjectKeys(doc, out, rule) : Math.max(required.length, c["minProperties"] - strippedProps); if (nextMin !== c["minProperties"]) { const nc = { ...c }; if (nextMin > 0) nc["minProperties"] = nextMin; else delete nc["minProperties"]; c = Object.keys(nc).length > 0 ? nc : undefined; } }
    if (strippedAny || c !== out.constraints) { out = { ...out, properties, required, ...(c ? { constraints: c } : {}) }; if (!c) delete (out as { constraints?: Constraints }).constraints; if (strippedAny) delete (out as { enumValues?: readonly unknown[] }).enumValues; }
  } return out;
}
function branchesDisjoint(doc: RawOpenApiDocument, r: DerefSchema, w: DerefSchema, depth = 0, rule?: CompiledFullReplaceFieldRule): boolean {
  const rn = normalizeBranchForDisjoint(doc, r, depth, rule);
  if (rn.unsatisfiableReason !== undefined || w.unsatisfiableReason !== undefined) return true;
  if (rn.nullable && w.nullable) return false;
  if ((rn.nullOnly && w.types.length > 0 && !w.nullable) || (w.nullOnly && rn.types.length > 0 && !rn.nullable) || mergeDerefSchemas(rn, w).unsatisfiableReason !== undefined) return true;
  if (depth < MAX_SCHEMA_DEPTH && rn.types.length === 1 && rn.types[0] === "object" && w.types.length === 1 && w.types[0] === "object") {
    const conflict = (a: DerefSchema, b: DerefSchema): boolean => a.required.some((k) => { const aProp = hasOwn(a.properties, k) ? derefSchema(doc, a.properties[k]) : undefined; if (aProp && isReadOnly(aProp)) return false; if (!hasOwn(b.properties, k)) return (b.additionalProperties === false && !b.hasPatternProperties) || (aProp !== undefined && isPlainRecord(b.additionalProperties) && schemasDisjoint(doc, aProp, derefSchema(doc, b.additionalProperties), depth + 1)); const bProp = derefSchema(doc, b.properties[k]); return !aProp || isReadOnly(bProp) ? false : schemasDisjoint(doc, aProp, bProp, depth + 1); });
    if (conflict(rn, w) || conflict(w, rn)) return true;
  } return false;
}
const schemasDisjoint = (doc: RawOpenApiDocument, r: DerefSchema, w: DerefSchema, depth = 0, rule?: CompiledFullReplaceFieldRule): boolean => expandSchemaBranches(r).every((r2) => expandSchemaBranches(w).every((w2) => branchesDisjoint(doc, r2, w2, depth, rule)));
const areSchemasCompatible = (doc: RawOpenApiDocument, readS: DerefSchema, writeS: DerefSchema, depth = 0, rule?: CompiledFullReplaceFieldRule): boolean => expandSchemaBranches(readS).every((rb) => matchesWriteGroups(doc, rb, { ...writeS, oneOfGroups: undefined }, writeS.oneOfGroups ?? [], depth, rule));
function stripOmitPath(doc: RawOpenApiDocument, raw: unknown, segs: readonly ResponseProjectionSegment[], idx: number, seen: ReadonlySet<string> = new Set()): unknown {
  if (!isPlainRecord(raw) || idx >= segs.length) return raw;
  if (typeof raw["$ref"] === "string") {
    if (seen.has(raw["$ref"])) return raw; const t = resolveLocalRef(doc, raw["$ref"]), ns = new Set([...seen, raw["$ref"]]);
    if (allowsRefSiblings(doc) && Object.keys(raw).length > 1) { const rest = { ...raw }; delete rest["$ref"]; return stripOmitPath(doc, { allOf: [t, rest] }, segs, idx, ns); } return stripOmitPath(doc, t, segs, idx, ns); }
  const out: Record<string, unknown> = { ...raw }, seg = segs[idx]!, isLast = idx === segs.length - 1, mapRec = (r: Record<string, unknown>) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, stripOmitPath(doc, v, segs, idx + 1, seen)]));
  for (const comb of ["allOf", "oneOf", "anyOf"] as const) if (Array.isArray(out[comb])) out[comb] = out[comb].map((b) => stripOmitPath(doc, b, segs, idx, seen));
  delete out["enum"]; delete out["const"];
  if (seg.kind === "array") { if (isLast) { delete out["minItems"]; out["maxItems"] = 0; } else { if (isPlainRecord(out["items"])) out["items"] = stripOmitPath(doc, out["items"], segs, idx + 1, seen); if (Array.isArray(out["prefixItems"])) out["prefixItems"] = out["prefixItems"].map((it) => stripOmitPath(doc, it, segs, idx + 1, seen)); } }
  else if (seg.kind === "wildcard") { if (isLast) { if (isPlainRecord(out["properties"])) out["properties"] = {}; if (Array.isArray(out["required"])) out["required"] = []; if (out["additionalProperties"] !== undefined) out["additionalProperties"] = false; if (isPlainRecord(out["patternProperties"])) out["patternProperties"] = {}; delete out["minProperties"]; } else { if (isPlainRecord(out["properties"])) out["properties"] = mapRec(out["properties"]); if (isPlainRecord(out["additionalProperties"])) out["additionalProperties"] = stripOmitPath(doc, out["additionalProperties"], segs, idx + 1, seen); if (isPlainRecord(out["patternProperties"])) out["patternProperties"] = mapRec(out["patternProperties"]); } }
  else if (isLast) { if (isPlainRecord(out["properties"]) && hasOwn(out["properties"], seg.name)) { const p = { ...out["properties"] }; delete p[seg.name]; out["properties"] = p; } if (Array.isArray(out["required"])) out["required"] = out["required"].filter((r) => r !== seg.name); if (typeof out["minProperties"] === "number") out["minProperties"] = Math.max(0, out["minProperties"] - 1); }
  else if (isPlainRecord(out["properties"]) && hasOwn(out["properties"], seg.name)) out["properties"] = { ...out["properties"], [seg.name]: stripOmitPath(doc, out["properties"][seg.name], segs, idx + 1, seen) };
  else { if (isPlainRecord(out["additionalProperties"])) out["additionalProperties"] = stripOmitPath(doc, out["additionalProperties"], segs, idx + 1, seen); if (isPlainRecord(out["patternProperties"])) out["patternProperties"] = mapRec(out["patternProperties"]); }
  return out;
}
const isSuccessStatus = (s: string): boolean => s.toUpperCase() === "2XX" || /^2\d\d$/.test(s), applyOmitFields = (doc: RawOpenApiDocument, raw: unknown, omitFields?: readonly string[]): DerefSchema => { let out: unknown = raw; for (const f of omitFields ?? []) if (f.trim()) out = stripOmitPath(doc, out, parseResponseProjectionPath(f.trim()), 0); return derefSchema(doc, out); };
function extractSuccessJsonSchemas(doc: RawOpenApiDocument, opKey: string, ctx: string, omitFields?: readonly string[]): DerefSchema[] {
  const op = lookupOpenApiOperation(doc, opKey, ctx), responses = isPlainRecord(op["responses"]) ? op["responses"] : undefined, allKeys = responses ? Object.keys(responses) : [], hasAll2xx = allKeys.some((s) => s.toUpperCase() === "2XX"), statusKeys = allKeys.filter((s) => isSuccessStatus(s) || (!hasAll2xx && s.toLowerCase() === "default"));
  if (statusKeys.length === 0) throw new Error(`${ctx}: operation "${opKey}" has no 2xx response schema.`);
  const schemas: DerefSchema[] = [];
  for (const status of statusKeys) {
    const resp = resolveOpenApiObjectOrRef(doc, responses![status]), content = isPlainRecord(resp?.["content"]) ? resp["content"] : undefined, jsonEntries = content ? Object.entries(content).filter(([mt]) => isJsonCapableMediaType(mt)) : [];
    if (jsonEntries.length === 0) throw new Error(`${ctx}: operation "${opKey}" ${status} response has no JSON response schema.`);
    for (const [mt, mediaObj] of jsonEntries) { if (!isPlainRecord(mediaObj) || mediaObj["schema"] === undefined) throw new Error(`${ctx}: operation "${opKey}" ${status} "${mt}" response has no schema.`); schemas.push(applyOmitFields(doc, mediaObj["schema"], omitFields)); }
  }
  return schemas;
}
function extractWriteBodySchema(doc: RawOpenApiDocument, writeOpKey: string, propPath: string | undefined, requestCodec: PayloadCodecKind | undefined, ctx: string): DerefSchema {
  const op = lookupOpenApiOperation(doc, writeOpKey, ctx), reqBody = resolveOpenApiObjectOrRef(doc, op["requestBody"]), content = isPlainRecord(reqBody?.["content"]) ? reqBody["content"] : undefined;
  if (!content) throw new Error(`${ctx}: writeOperation "${writeOpKey}" has no requestBody content.`);
  const mediaType = selectRequestMediaTypeForCodec(Object.keys(content), writeOpKey, ctx, requestCodec), rawSchema = isPlainRecord(content[mediaType]) ? content[mediaType]["schema"] : undefined;
  if (rawSchema === undefined) throw new Error(`${ctx}: writeOperation "${writeOpKey}" media type "${mediaType}" has no schema.`);
  let current = derefSchema(doc, rawSchema);
  if (current.unsatisfiableReason === undefined && expandSchemaBranches(current).some((b) => b.unsatisfiableReason === undefined && isReadOnly(b))) throw new Error(`${ctx}: writeOperation "${writeOpKey}" request schema is marked readOnly.`);
  if (propPath && current.unsatisfiableReason === undefined) {
    const segments = propPath.split(".").map((s) => s.trim()).filter(Boolean); if (segments.length === 0) throw new Error(`${ctx}: writePropertyPath "${propPath}" must not be empty.`);
    const hasSib = (b: DerefSchema, seg: string): boolean => (b.additionalProperties !== undefined && b.additionalProperties !== true) || b.required.some((k) => k !== seg) || Object.keys(b.properties).some((k) => k !== seg) || b.constraints !== undefined || Boolean(b.hasPatternProperties || b.hasUnsupportedConstraints || b.enumValues !== undefined);
    const descendSeg = (schema: DerefSchema, seg: string): DerefSchema | undefined => {
      if (schema.unsatisfiableReason !== undefined) return undefined;
      if (schema.oneOfGroups?.length) {
        const base = { ...schema, oneOfGroups: undefined }, [group, ...rest] = schema.oneOfGroups, entries = group!.branches.map((b) => ({ p: descendSeg({ ...mergeDerefSchemas(base, { ...b, oneOfGroups: undefined }), ...(b.oneOfGroups || rest.length > 0 ? { oneOfGroups: [...(b.oneOfGroups ?? []), ...rest] } : {}) }, seg), sib: expandSchemaBranches(b).some((sb) => hasSib(sb, seg)) })).filter((e): e is { p: DerefSchema; sib: boolean } => e.p !== undefined);
        if (!group!.exclusive && entries.length > 1 && entries.some((e) => e.sib)) { const free = entries.filter((e) => !e.sib).map((e) => e.p), inter = entries.map((e) => e.p).reduce((a, b) => ({ ...mergeDerefSchemas(a, b), ...(a.oneOfGroups || b.oneOfGroups ? { oneOfGroups: [...(a.oneOfGroups ?? []), ...(b.oneOfGroups ?? [])] } : {}) })), eff = [...free, ...(inter.unsatisfiableReason === undefined ? [inter] : [])]; return eff.length === 0 ? inter : eff.length === 1 ? eff[0]! : { ...EMPTY_SCHEMA, oneOfGroups: [{ branches: eff, exclusive: false }] }; }
        return entries.length === 0 ? undefined : entries.length === 1 ? entries[0]!.p : { ...EMPTY_SCHEMA, oneOfGroups: [{ branches: entries.map((e) => e.p), exclusive: group!.exclusive }] }; }
      if (schema.hasUnsupportedConstraints || schema.enumValues !== undefined) throw new Error(`${ctx}: writeOperation "${writeOpKey}" ancestor for "${seg}" (from "${propPath}") has unsupported constraints.`);
      if (schema.nullOnly || (schema.types.length > 0 && !schema.types.includes("object")) || !hasOwn(schema.properties, seg)) throw new Error(`${ctx}: writeOperation "${writeOpKey}" property "${seg}" (from "${propPath}") was not found.`);
      const reqKeys = getRequestRequiredKeys(doc, schema), maxP = schema.constraints?.["maxProperties"], minP = schema.constraints?.["minProperties"], isUnsat = (s: DerefSchema): boolean => expandSchemaBranches(s).every((b) => b.unsatisfiableReason !== undefined), closed = !schema.hasPatternProperties && (schema.additionalProperties === false || (isPlainRecord(schema.additionalProperties) && isUnsat(derefSchema(doc, schema.additionalProperties)))); if ((typeof maxP === "number" && (reqKeys.includes(seg) ? reqKeys.length : reqKeys.length + 1) > maxP) || (typeof minP === "number" && typeof maxP === "number" && minP > maxP) || (closed && typeof minP === "number" && minP > Object.values(schema.properties).filter((raw) => { const s = derefSchema(doc, raw); return !isReadOnly(s) && !isUnsat(s); }).length) || reqKeys.some((k) => k !== seg && (hasOwn(schema.properties, k) ? isUnsat(derefSchema(doc, schema.properties[k])) : closed))) throw new Error(`${ctx}: writeOperation "${writeOpKey}" ancestor for "${seg}" (from "${propPath}") is unsatisfiable.`);
      const prop = derefSchema(doc, schema.properties[seg]), propBranches = expandSchemaBranches(prop).filter((nb) => nb.unsatisfiableReason === undefined);
      if (propBranches.length === 0) throw new Error(`${ctx}: writeOperation "${writeOpKey}" property "${seg}" (from "${propPath}") is unsatisfiable.`);
      if (propBranches.some(isReadOnly)) throw new Error(`${ctx}: writeOperation "${writeOpKey}" property "${seg}" (from "${propPath}") is marked readOnly.`); return prop;
    };
    for (const seg of segments) { const next = descendSeg(current, seg); if (!next) throw new Error(`${ctx}: writeOperation "${writeOpKey}" property "${seg}" (from "${propPath}") was not found.`); current = next; }
  }
  if (current.unsatisfiableReason === undefined && !expandSchemaBranches(current).some((b) => b.unsatisfiableReason === undefined && Object.keys(b.properties).length > 0)) throw new Error(`${ctx}: writeOperation "${writeOpKey}" exposed 0 object properties.`);
  return current;
}
const deriveAllowedSubkeys = (doc: RawOpenApiDocument, readProps: readonly DerefSchema[], writeVariants: readonly DerefSchema[]): readonly string[] | undefined => { if (writeVariants.length === 0 || writeVariants.some((w) => w.additionalProperties !== false || Object.keys(w.properties).length === 0)) return undefined; const roSubs = new Set(readProps.flatMap((rp) => Object.entries(rp.properties).filter(([, raw]) => isReadOnly(derefSchema(doc, raw))).map(([k]) => k))), subkeys = [...new Set(writeVariants.flatMap((w) => Object.entries(w.properties).filter(([k, raw]) => { const s = derefSchema(doc, raw); return !isReadOnly(s) && s.unsatisfiableReason === undefined && !roSubs.has(k); }).map(([k]) => k)))].toSorted(); return subkeys.length > 0 ? subkeys : undefined; };
const deriveReadonlySubkeys = (doc: RawOpenApiDocument, readProps: readonly DerefSchema[]): readonly string[] | undefined => { const roSubs = readProps.length > 0 ? [...new Set(readProps.flatMap((b) => Object.entries(b.properties).filter(([, raw]) => isReadOnly(derefSchema(doc, raw))).map(([k]) => k)))].toSorted() : []; return roSubs.length > 0 ? roSubs : undefined; };
const schemaAllowsNull = (s: DerefSchema): boolean => expandSchemaBranches(s).some((b) => b.unsatisfiableReason === undefined && b.nullable), destAllowsNull = (doc: RawOpenApiDocument, s: DerefSchema): boolean => areSchemasCompatible(doc, NULL_SCHEMA, s);
const extraAllowsNull = (doc: RawOpenApiDocument, b: DerefSchema, strict = false): boolean => b.additionalProperties !== false && (!isPlainRecord(b.additionalProperties) || (strict ? destAllowsNull(doc, derefSchema(doc, b.additionalProperties)) : schemaAllowsNull(derefSchema(doc, b.additionalProperties))));
function deriveNullableSubkeys(doc: RawOpenApiDocument, readProps: readonly DerefSchema[], writeVariants: readonly DerefSchema[], roSubs: readonly string[] | undefined, allowed: readonly string[] | undefined): { readonly nullableSubkeys?: readonly string[]; readonly nonNullableSubkeys?: readonly string[]; readonly preserveNullSubkeys?: boolean } {
  const roSet = new Set(roSubs ?? []), keys = [...new Set([...readProps.flatMap((rp) => [...Object.keys(rp.properties), ...rp.required]), ...writeVariants.flatMap((w) => [...Object.keys(w.properties), ...w.required])])].filter((k) => !roSet.has(k) && (!allowed || allowed.includes(k))).toSorted();
  const subs = keys.filter((k) => (readProps.every((rp) => !hasOwn(rp.properties, k) && rp.additionalProperties === false) || readProps.some((rp) => (hasOwn(rp.properties, k) ? schemaAllowsNull(derefSchema(doc, rp.properties[k])) : extraAllowsNull(doc, rp)))) && writeVariants.some((w) => (hasOwn(w.properties, k) ? destAllowsNull(doc, derefSchema(doc, w.properties[k])) : extraAllowsNull(doc, w, true))));
  const preserveExtras = !allowed && (readProps.length === 0 || readProps.some((rp) => extraAllowsNull(doc, rp))) && writeVariants.some((w) => extraAllowsNull(doc, w, true)), nonNullable = preserveExtras ? keys.filter((k) => !subs.includes(k)) : [];
  return { ...(subs.length > 0 ? { nullableSubkeys: subs } : {}), ...(nonNullable.length > 0 ? { nonNullableSubkeys: nonNullable } : {}), ...(preserveExtras ? { preserveNullSubkeys: true } : {}) };
}
/**
 * Whether object keys alone decide if a value of branch `w` also matches the
 * overlapping sibling `e`. The runtime rule sees only keys, so any other overlap
 * would make it drop or refuse a value that matches exactly one branch.
 */
function isKeyDecidable(doc: RawOpenApiDocument, w: DerefSchema, e: DerefSchema): boolean {
  if (e.hasPatternProperties || e.excludes?.some((x) => !schemasDisjoint(doc, e, x))) return false;
  const { minProperties: _min, maxProperties: _max, ...constraints } = (e.constraints ?? {}) as Record<string, unknown>;
  const valuesOnly = { ...e, nullable: true, required: [], excludes: undefined, constraints: Object.keys(constraints).length > 0 ? (constraints as Constraints) : undefined, additionalProperties: e.additionalProperties === false ? undefined : e.additionalProperties };
  return areBranchesCompatible(doc, w, valuesOnly);
}
function deriveObjectBounds(ctx: string, doc: RawOpenApiDocument, writeObj: readonly DerefSchema[], roSubs?: readonly string[]): Pick<CompiledFullReplaceFieldRule, "minProperties" | "maxProperties" | "objectBranches"> {
  const ro = new Set(roSubs ?? []), toRule = (w: DerefSchema): CompiledObjectBranchRule => { const b: { -readonly [K in keyof CompiledObjectBranchRule]: CompiledObjectBranchRule[K] } = {}, req = getRequestRequiredKeys(doc, w), minP = w.constraints?.["minProperties"], maxP = w.constraints?.["maxProperties"]; if (w.additionalProperties === false && !w.hasPatternProperties) { const a = Object.keys(w.properties).filter((k) => !ro.has(k) && !isReadOnly(derefSchema(doc, w.properties[k]))).toSorted(); if (a.length > 0) b.allowedSubkeys = a; else b.maxProperties = 0; } if (req.length > 0) b.requiredSubkeys = req;
    for (const [k, raw] of Object.entries(w.properties).filter(([k]) => !ro.has(k))) {
      const p = { ...derefSchema(doc, raw), nullable: false }, peers = writeObj.map((o) => hasOwn(o.properties, k) ? { ...derefSchema(doc, o.properties[k]), nullable: false } : undefined);
      if (peers.some((o) => o && (o.unsatisfiableReason ?? p.unsatisfiableReason) === undefined && !(o.enumValues && p.enumValues) && schemasDisjoint(doc, o, p))) throw new Error(`${ctx} has branches told apart by the type of "${k}", which merged overrides cannot check; use a schemaTransform or list the field in managedFields.`);
      if (p.enumValues && peers.length > 1) b.subkeyValues = { ...b.subkeyValues, [k]: p.enumValues };
    }
    if (typeof minP === "number" && minP > req.length) b.minProperties = minP; if (typeof maxP === "number" && (!b.allowedSubkeys || maxP < b.allowedSubkeys.length)) b.maxProperties = b.maxProperties !== undefined ? Math.min(b.maxProperties, maxP) : maxP; return b; };
  // Merging an override can make a value satisfy a second `oneOf` branch, so
  // each branch carries the siblings it excludes. Siblings the schemas already
  // prove disjoint are dropped: runtime sees only keys and would reject values
  // that a discriminator enum tells apart.
  const branches = writeObj.map((w): CompiledObjectBranchRule => {
    const excludes = (w.excludes ?? []).flatMap(expandSchemaBranches).filter((e) => !e.nullOnly && !schemasDisjoint(doc, { ...w, nullable: false }, { ...e, nullable: false }));
    if (excludes.some((e) => !isKeyDecidable(doc, w, e))) throw new Error(`${ctx} has overlapping oneOf branches that object keys alone cannot tell apart; make them disjoint with a schemaTransform or list the field in managedFields.`);
    return { ...toRule(w), ...(excludes.length > 0 ? { excludes: excludes.map(toRule) } : {}) };
  });
  if (branches.length === 0 || branches.some((b) => Object.keys(b).length === 0)) return {};
  const uniq = [...new Map(branches.map((b) => [JSON.stringify(b), b])).entries()].toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, b]) => b);
  return uniq.length === 1 && !uniq[0]!.excludes && !uniq[0]!.subkeyValues ? { ...(uniq[0]!.minProperties !== undefined ? { minProperties: uniq[0]!.minProperties } : {}), ...(uniq[0]!.maxProperties !== undefined ? { maxProperties: uniq[0]!.maxProperties } : {}) } : { objectBranches: uniq };
}
function minSurvivingObjectKeys(doc: RawOpenApiDocument, rb: DerefSchema, rule: CompiledFullReplaceFieldRule): number {
  const extraNull = extraAllowsNull(doc, rb), roSet = new Set(rule.readonlySubkeys ?? []), allowedSet = rule.allowedSubkeys ? new Set(rule.allowedSubkeys) : undefined, nullSet = new Set(rule.nullableSubkeys ?? []), nonNullSet = new Set(rule.nonNullableSubkeys ?? []);
  const kept = (k: string): boolean => !roSet.has(k) && (!allowedSet || allowedSet.has(k)) && (!(hasOwn(rb.properties, k) ? schemaAllowsNull(derefSchema(doc, rb.properties[k])) : extraNull) || nullSet.has(k) || (rule.preserveNullSubkeys === true && !nonNullSet.has(k)));
  const guaranteedReq = rb.required.filter((k) => (!hasOwn(rb.properties, k) || !isWriteOnly(derefSchema(doc, rb.properties[k]))) && kept(k)).length, readMin = (rb.constraints?.["minProperties"] as number | undefined) ?? 0;
  if (readMin <= guaranteedReq || (rb.additionalProperties !== false && (allowedSet !== undefined || (extraNull && !rule.preserveNullSubkeys)))) return guaranteedReq;
  const strippable = new Set([...Object.keys(rb.properties), ...rb.required, ...(rb.additionalProperties !== false ? [...roSet, ...nonNullSet] : [])].filter((k) => !kept(k)));
  return Math.max(guaranteedReq, readMin - strippable.size);
}
function compileFullReplaceProjection(opKey: string, fullReplace: GatekeeperFullReplaceProjectionSource, overlayOperations: Readonly<Record<string, GatekeeperOperationExtension>>, doc: RawOpenApiDocument, label = "fullReplace"): CompiledFullReplaceProjection {
  const ctx = `Operation "${opKey}" stateMapping.${label}`, readOpKey = fullReplace.readOperation.trim();
  if (!readOpKey) throw new Error(`${ctx}: readOperation must not be empty.`);
  if (overlayOperations[readOpKey]?.semantics.access !== "read") throw new Error(`${ctx}: readOperation "${readOpKey}" must reference an overlaid read operation.`);
  const writeOpKey = (fullReplace.writeOperation ?? opKey).trim(), overlaidWrite = writeOpKey ? overlayOperations[writeOpKey] : undefined;
  if (!overlaidWrite || overlaidWrite.semantics.access === "read") throw new Error(`${ctx}: writeOperation "${writeOpKey}" must reference an overlaid write or dynamic operation.`);
  const writePropertyPath = fullReplace.writePropertyPath?.trim();
  if (fullReplace.writePropertyPath !== undefined && !writePropertyPath) throw new Error(`${ctx}: writePropertyPath must not be empty when specified.`);
  const readShape = overlayOperations[readOpKey]?.responseShape, readCodecs = overlayOperations[readOpKey]?.semantics.responseCodecs, readBodyKind = readShape ? (readShape.bodyKind ?? "envelope") : undefined, readEnvReq = readBodyKind === "envelope" && !readShape?.allowEmptyBody && (readShape?.resultPresence ?? "required") === "required", readEnvObj = readEnvReq && readShape?.resultShape?.kind === "object", isStrictObj = (b: DerefSchema, allowNull = false): boolean => (!b.nullable || allowNull) && !b.nullOnly && b.types.length === 1 && b.types[0] === "object";
  const rawEnvelopes = extractSuccessJsonSchemas(doc, readOpKey, ctx), readOmitFields = overlayOperations[readOpKey]?.responseProjection?.omitFields, envelopes = extractSuccessJsonSchemas(doc, readOpKey, ctx, readOmitFields), badRawEnv = rawEnvelopes.find((e) => e.unsatisfiableReason !== undefined) ?? envelopes.find((e) => e.unsatisfiableReason !== undefined), rawEnvBranches = badRawEnv ? [] : rawEnvelopes.flatMap((e) => expandSchemaBranches(e).filter((b) => b.unsatisfiableReason === undefined)), hasResultEnv = readBodyKind === "raw" ? false : readBodyKind === "envelope" ? true : rawEnvBranches.some((b) => hasOwn(b.properties, "result"));
  if (badRawEnv) throw new Error(`${ctx}: readOperation "${readOpKey}" has unsupported schema intersection (${badRawEnv.unsatisfiableReason}).`);
  if (readShape?.allowEmptyBody || readShape?.bodyKind === "no-body" || (readCodecs !== undefined && readCodecs.some((c) => c !== "json")) || (hasResultEnv && (readShape?.resultPresence === "null-or-absent" || (readShape?.resultShape !== undefined && readShape.resultShape.kind !== "object"))) || (hasResultEnv && rawEnvBranches.some((b) => !readEnvReq ? !isStrictObj(b) || !hasOwn(b.properties, "result") || !b.required.includes("result") : !hasOwn(b.properties, "result") && !b.nullOnly && (b.types.length === 0 || b.types.includes("object")) && (b.additionalProperties !== false || b.hasPatternProperties)))) throw new Error(`${ctx}: readOperation "${readOpKey}" 2xx JSON response schema does not guarantee a non-null object response.`);
  const readTargets = hasResultEnv ? envelopes.flatMap((e) => expandSchemaBranches(e).filter((b) => b.unsatisfiableReason === undefined && hasOwn(b.properties, "result")).map((b) => derefSchema(doc, b.properties["result"]))) : envelopes, badRead = readTargets.find((s) => s.unsatisfiableReason !== undefined), allReadBranches = readTargets.flatMap((s) => expandSchemaBranches(s).filter((rb) => rb.unsatisfiableReason === undefined)), readSchemaBranches = hasResultEnv && readEnvObj ? allReadBranches.filter((rb) => !rb.nullOnly && (rb.types.length === 0 || rb.types.includes("object"))) : hasResultEnv && readEnvReq ? allReadBranches.filter((rb) => !rb.nullOnly) : allReadBranches;
  if (badRead) throw new Error(`${ctx}: readOperation "${readOpKey}" has unsupported schema intersection (${badRead.unsatisfiableReason}).`);
  if (readSchemaBranches.length === 0 || (!(hasResultEnv && readEnvObj) && readSchemaBranches.some((rb) => !isStrictObj(rb, hasResultEnv && readEnvReq)))) throw new Error(`${ctx}: readOperation "${readOpKey}" 2xx JSON response schema does not guarantee a non-null object response.`);
  const nestedReadOmits = (readOmitFields ?? []).flatMap((f) => { const s = f.trim() ? parseResponseProjectionPath(f.trim()) : []; return !hasResultEnv ? (s.length > 1 ? [s[0]!] : []) : s.length > 2 && (s[0]!.kind === "wildcard" || (s[0]!.kind === "prop" && s[0]!.name === "result")) ? [s[1]!] : []; });
  const allReadProps = [...new Set(readSchemaBranches.flatMap((rb) => Object.keys(rb.properties)))].toSorted(), allReadPropsSet = new Set(allReadProps);
  if (allReadProps.length === 0) throw new Error(`${ctx}: readOperation "${readOpKey}" 2xx JSON response schema exposed 0 object properties.`);
  const writeSchema = extractWriteBodySchema(doc, writeOpKey, writePropertyPath, overlaidWrite.semantics.requestCodec, ctx);
  if (writeSchema.unsatisfiableReason) throw new Error(`${ctx}: writeOperation "${writeOpKey}" has unsupported schema intersection (${writeSchema.unsatisfiableReason}).`);
  const writeSchemaBranches = expandSchemaBranches(writeSchema).filter((wb) => wb.unsatisfiableReason === undefined && !wb.nullOnly && (wb.types.length === 0 || wb.types.includes("object")));
  if (writeSchemaBranches.length === 0) throw new Error(`${ctx}: writeOperation "${writeOpKey}" has no satisfiable object schema branches.`);
  const allWriteProps = [...new Set(writeSchemaBranches.flatMap((wb) => Object.keys(wb.properties)))].toSorted(), allWritePropsSet = new Set(allWriteProps);
  const propsFrom = (branches: readonly DerefSchema[], prop: string): DerefSchema[] => branches.filter((b) => hasOwn(b.properties, prop)).map((b) => derefSchema(doc, b.properties[prop]));
  const managedSet = new Set<string>();
  for (const rawField of fullReplace.managedFields) {
    const field = rawField.trim();
    if (!field || managedSet.has(field)) throw new Error(`${ctx}: invalid or duplicate managedFields entry "${rawField}".`);
    if (!allReadPropsSet.has(field) && !allWritePropsSet.has(field)) throw new Error(`${ctx}: managedFields entry "${field}" does not exist in readOperation or writeOperation OpenAPI schema.`);
    managedSet.add(field);
  }
  const verifiedOmissionProps = new Map<string, readonly DerefSchema[]>(), compiledVerifiedOmissions: Record<string, string> = {};
  for (const rawField of Object.keys(fullReplace.verifiedSpecOmissions ?? {}).toSorted()) {
    const field = rawField.trim(), spec = fullReplace.verifiedSpecOmissions?.[rawField], reason = spec?.reason.trim();
    if (!field || !reason) throw new Error(`${ctx}: verifiedSpecOmissions["${rawField}"] requires a non-empty field name and reason.`);
    if (managedSet.has(field) || !allReadPropsSet.has(field)) throw new Error(`${ctx}: verifiedSpecOmissions["${field}"] ${managedSet.has(field) ? "conflicts with managedFields" : `does not exist in readOperation ("${readOpKey}") OpenAPI schema`}.`);
    if (allWritePropsSet.has(field)) throw new Error(`${ctx}: verifiedSpecOmissions["${field}"] is already declared in destination ("${writeOpKey}") OpenAPI schema; remove the override.`);
    if (spec?.schemaFromWriteOperation !== undefined) {
      const refWriteOp = spec.schemaFromWriteOperation.trim(), refOverlaid = refWriteOp ? overlayOperations[refWriteOp] : undefined;
      if (!refWriteOp || !refOverlaid || refOverlaid.semantics.access === "read") throw new Error(`${ctx}: verifiedSpecOmissions["${field}"].schemaFromWriteOperation ${refWriteOp ? `"${refWriteOp}" must reference an overlaid write or dynamic operation.` : "must not be empty."}`);
      const refSchema = extractWriteBodySchema(doc, refWriteOp, spec.schemaPropertyPath?.trim() || undefined, refOverlaid.semantics.requestCodec, ctx);
      if (refSchema.unsatisfiableReason) throw new Error(`${ctx}: schemaFromWriteOperation "${refWriteOp}" has unsupported schema intersection (${refSchema.unsatisfiableReason}).`);
      const refProps = propsFrom(expandSchemaBranches(refSchema).filter((b) => b.unsatisfiableReason === undefined), field);
      if (refProps.length === 0) throw new Error(`${ctx}: verifiedSpecOmissions["${field}"] was not found in schemaFromWriteOperation "${refWriteOp}".`);
      if (refProps.flatMap(expandSchemaBranches).every(isReadOnly)) throw new Error(`${ctx}: verifiedSpecOmissions["${field}"] borrowed from "${refWriteOp}" is marked readOnly.`);
      verifiedOmissionProps.set(field, refProps);
    } else verifiedOmissionProps.set(field, propsFrom(readSchemaBranches, field));
    setOwn(compiledVerifiedOmissions, field, reason);
  }
  const compileReadExceptions = (kind: "ignoredReadFields" | "droppedReadFields", src: Readonly<Record<string, string>> | undefined, other: Record<string, string>): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const rawField of Object.keys(src ?? {}).toSorted()) {
      const field = rawField.trim(), reason = src?.[rawField]?.trim();
      if (!field || !reason) throw new Error(`${ctx}: ${kind}["${rawField}"] requires a non-empty field name and reason.`);
      if (managedSet.has(field) || verifiedOmissionProps.has(field) || hasOwn(other, field)) throw new Error(`${ctx}: ${kind}["${field}"] conflicts with managedFields, verifiedSpecOmissions, or ${kind === "ignoredReadFields" ? "droppedReadFields" : "ignoredReadFields"}.`);
      if (!allReadPropsSet.has(field)) throw new Error(`${ctx}: ${kind}["${field}"] does not exist in readOperation ("${readOpKey}") OpenAPI schema.`);
      if (propsFrom(readSchemaBranches, field).flatMap(expandSchemaBranches).every(isReadOnly)) throw new Error(`${ctx}: ${kind}["${field}"] is already marked readOnly in readOperation ("${readOpKey}"); remove the redundant override.`);
      if (propsFrom(writeSchemaBranches, field).flatMap(expandSchemaBranches).some((p) => !isReadOnly(p))) throw new Error(`${ctx}: ${kind}["${field}"] is already writable in destination ("${writeOpKey}"); declare it in managedFields or let it auto-carry.`);
      setOwn(out, field, reason);
    } return out;
  }, compiledIgnoredReasons = compileReadExceptions("ignoredReadFields", fullReplace.ignoredReadFields, {}), compiledDroppedReasons = compileReadExceptions("droppedReadFields", fullReplace.droppedReadFields, compiledIgnoredReasons);
  const autoCarryFields: string[] = [], ignoredReadFields: string[] = [], droppedReadFields: string[] = [], unreadableWriteFieldsSet = new Set<string>(), fieldRules: Record<string, CompiledFullReplaceFieldRule> = {};
  for (const propName of allReadProps) {
    if (managedSet.has(propName)) continue;
    if (hasOwn(compiledDroppedReasons, propName)) { droppedReadFields.push(propName); continue; }
    const readProps = propsFrom(readSchemaBranches, propName), writeProps = allWritePropsSet.has(propName) ? propsFrom(writeSchemaBranches, propName) : (verifiedOmissionProps.get(propName) ?? []);
    const readBranches = readProps.flatMap(expandSchemaBranches), allWriteBranches = writeProps.flatMap(expandSchemaBranches), writeBranches = allWriteBranches.filter((p) => !isReadOnly(p));
    if (readBranches.every(isReadOnly)) {
      ignoredReadFields.push(propName);
      if (writeBranches.some((p) => p.unsatisfiableReason === undefined)) unreadableWriteFieldsSet.add(propName);
      continue;
    }
    if (writeBranches.length > 0) {
      if (readBranches.some(isWriteOnly)) { unreadableWriteFieldsSet.add(propName); continue; }
      if (readBranches.some(isReadOnly)) throw new Error(`${ctx}: field "${propName}" has conflicting readOnly semantics across read schema branches. Add an explicit mapping or declare it in managedFields.`);
      if (allWriteBranches.some(isReadOnly)) throw new Error(`${ctx}: field "${propName}" has conflicting readOnly semantics across write schema branches. Add an explicit mapping or declare it in managedFields.`);
      if (nestedReadOmits.some((s) => s.kind === "wildcard" || (s.kind === "prop" && s.name === propName))) throw new Error(`${ctx}: field "${propName}" is partially redacted by readOperation ("${readOpKey}") responseProjection.omitFields; declare it in managedFields.`);
      const compatible = writeBranches.filter((wb) => readBranches.some((rb) => areBranchesCompatible(doc, rb, wb)));
      if (!readBranches.every((rb) => writeProps.some((wp) => areSchemasCompatible(doc, rb, wp))) || compatible.length === 0) throw new Error(`${ctx}: field "${propName}" has incompatible read/write OpenAPI schemas. Add an explicit mapping or declare it in managedFields.`);
      const destRequired = writeSchemaBranches.every((wb) => getRequestRequiredKeys(doc, wb).includes(propName)), isKind = (t: string) => (b: DerefSchema) => b.types.includes(t) || (b.types.length === 0 && !b.nullOnly);
      autoCarryFields.push(propName); const isStr = isKind("string"), isArr = isKind("array"), isObj = isKind("object"), rule: { -readonly [K in keyof CompiledFullReplaceFieldRule]: CompiledFullReplaceFieldRule[K] } = destRequired ? { required: true } : {};
      if (readBranches.some((rb) => rb.nullable) && writeProps.some((wp) => destAllowsNull(doc, wp) && readBranches.some((rb) => rb.nullable && areSchemasCompatible(doc, rb, wp)))) rule.preserveNull = true; else if (writeProps.some((wp) => destAllowsNull(doc, wp))) rule.overridePreserveNull = true;
      if (readBranches.some(isStr) && !destRequired && compatible.some((w) => ((w.constraints?.["minLength"] as number | undefined) ?? 0) > 0) && writeBranches.filter((w) => isStr(w) && w.unsatisfiableReason === undefined).every((w) => ((w.constraints?.["minLength"] as number | undefined) ?? 0) > 0 || (w.enumValues !== undefined && !w.enumValues.includes("")))) rule.omitEmptyString = true;
      const allWriteArr = writeBranches.filter((wb) => isArr(wb) && wb.unsatisfiableReason === undefined);
      if (readBranches.some(isArr) && readBranches.every((rb) => rb.isSetCollection === true) && allWriteArr.length > 0 && allWriteArr.every((wb) => wb.isSetCollection === true && wb.enumValues === undefined && !wb.hasPrefixItems && !wb.hasUnsupportedConstraints && (wb.uniqueItems === true || ((wb.constraints?.["minItems"] as number | undefined) ?? 0) <= 1))) rule.isSetArray = true;
      const allWriteObj = writeBranches.filter((wb) => isObj(wb) && wb.unsatisfiableReason === undefined);
      if (readBranches.some(isObj) || allWriteObj.length > 0) {
        const readObj = readBranches.filter(isObj), writeObj = compatible.filter(isObj), allowedSubkeys = deriveAllowedSubkeys(doc, readObj, allWriteObj), readonlySubkeys = deriveReadonlySubkeys(doc, readObj);
        const { nullableSubkeys, nonNullableSubkeys, preserveNullSubkeys } = deriveNullableSubkeys(doc, readObj, allWriteObj, readonlySubkeys, allowedSubkeys), destNull = deriveNullableSubkeys(doc, [], allWriteObj, readonlySubkeys, allowedSubkeys);
        const eqArr = (a?: readonly string[], b?: readonly string[]) => (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i]), overrideNull = destNull.preserveNullSubkeys ? { ...(!preserveNullSubkeys ? { overridePreserveNullSubkeys: true } : {}), ...(!eqArr(destNull.nonNullableSubkeys, nonNullableSubkeys) ? { overrideNonNullableSubkeys: destNull.nonNullableSubkeys ?? [] } : {}) } : !eqArr(destNull.nullableSubkeys, nullableSubkeys) ? { overrideNullableSubkeys: destNull.nullableSubkeys ?? [] } : {};
        Object.assign(rule, { ...(allowedSubkeys ? { allowedSubkeys } : {}), ...(readonlySubkeys ? { readonlySubkeys } : {}), ...(nullableSubkeys ? { nullableSubkeys } : {}), ...(nonNullableSubkeys ? { nonNullableSubkeys } : {}), ...(preserveNullSubkeys ? { preserveNullSubkeys: true } : {}), ...overrideNull, ...deriveObjectBounds(`${ctx}: field "${propName}"`, doc, allWriteObj, readonlySubkeys) });
        const reqLists = allWriteObj.map((w) => getRequestRequiredKeys(doc, w));
        const strippedReq = [...new Set(reqLists.flat())].filter((k) => (readonlySubkeys?.includes(k) ?? false) || (allowedSubkeys !== undefined && !allowedSubkeys.includes(k))).toSorted();
        if (strippedReq.length > 0) throw new Error(`${ctx}: field "${propName}" strips required destination subkey(s) (${strippedReq.join(", ")}). Add an explicit mapping or declare it in managedFields.`);
        const objPairs = readObj.flatMap((rb) => writeObj.filter((wb) => areBranchesCompatible(doc, rb, wb)).map((wb) => [rb, wb] as const));
        const roConflict = (readonlySubkeys ?? []).filter((k) => objPairs.some(([rb, wb]) => { const rRo = hasOwn(rb.properties, k) && isReadOnly(derefSchema(doc, rb.properties[k])), ws = hasOwn(wb.properties, k) ? derefSchema(doc, wb.properties[k]) : undefined; return !rRo && ((ws !== undefined && !isReadOnly(ws) && ws.unsatisfiableReason === undefined) || ((hasOwn(rb.properties, k) || rb.additionalProperties !== false) && !hasOwn(wb.properties, k) && wb.additionalProperties !== false)); }));
        const nullConflict = (nullableSubkeys ?? []).filter((k) => objPairs.some(([rb, wb]) => (hasOwn(wb.properties, k) || (hasOwn(rb.properties, k) ? schemaAllowsNull(derefSchema(doc, rb.properties[k])) : extraAllowsNull(doc, rb))) && !(hasOwn(wb.properties, k) ? destAllowsNull(doc, derefSchema(doc, wb.properties[k])) : extraAllowsNull(doc, wb, true)))), destNullConflict = (destNull.nullableSubkeys ?? []).filter((k) => allWriteObj.some((wb) => (hasOwn(wb.properties, k) || wb.additionalProperties !== false) && !(hasOwn(wb.properties, k) ? destAllowsNull(doc, derefSchema(doc, wb.properties[k])) : extraAllowsNull(doc, wb, true))));
        if (roConflict.length > 0 || nullConflict.length > 0 || destNullConflict.length > 0 || (preserveNullSubkeys && objPairs.some(([rb, wb]) => (wb.additionalProperties !== false || extraAllowsNull(doc, rb)) && !extraAllowsNull(doc, wb, true))) || (destNull.preserveNullSubkeys && allWriteObj.some((wb) => wb.additionalProperties !== false && !extraAllowsNull(doc, wb, true)))) throw new Error(`${ctx}: field "${propName}" has conflicting subkey readOnly/nullable semantics across schema branches (${[...new Set([...roConflict, ...nullConflict, ...destNullConflict])].join(", ") || "additionalProperties"}). Add an explicit mapping or declare it in managedFields.`);
        if (allWriteObj.some((wb) => wb.enumValues !== undefined) && (allowedSubkeys !== undefined || readonlySubkeys !== undefined || nonNullableSubkeys !== undefined || !preserveNullSubkeys)) throw new Error(`${ctx}: field "${propName}" may violate destination enum after object normalization. Add an explicit mapping or declare it in managedFields.`);
        const common = reqLists.length > 0 ? reqLists[0]!.filter((k) => reqLists.every((s) => s.includes(k))).toSorted() : [];
        if (common.length > 0) rule.requiredSubkeys = common;
        if (!destRequired && allWriteObj.length > 0 && allWriteObj.every((w) => ((w.constraints?.["minProperties"] as number | undefined) ?? 0) > 0 || getRequestRequiredKeys(doc, w).length > 0)) rule.omitEmptyObject = true;
        for (const rb of readBranches.filter(isObj))
          if (!compatible.some((wb) => { const wMin = (wb.constraints?.["minProperties"] as number | undefined) ?? 0; return areBranchesCompatible(doc, rb, wb) && (wMin === 0 || (wMin === 1 && rule.omitEmptyObject === true) || minSurvivingObjectKeys(doc, rb, rule) >= wMin); })) throw new Error(`${ctx}: field "${propName}" may violate destination minProperties after normalization. Add an explicit mapping or declare it in managedFields.`);
      }
      if (Object.keys(rule).length > 0) { if (!readBranches.every((rb) => writeProps.some((wp) => areSchemasCompatible(doc, rb, wp, 0, rule)))) throw new Error(`${ctx}: field "${propName}" has incompatible read/write OpenAPI schemas after normalization. Add an explicit mapping or declare it in managedFields.`); setOwn(fieldRules, propName, rule); }
    } else if (hasOwn(compiledIgnoredReasons, propName)) ignoredReadFields.push(propName);
    else if (readBranches.some(isWriteOnly)) unreadableWriteFieldsSet.add(propName);
    else throw new Error(`${ctx}: read field "${propName}" is not marked readOnly and is absent from destination ("${writeOpKey}") OpenAPI schema. Declare it in managedFields, verifiedSpecOmissions, ignoredReadFields, or droppedReadFields.`);
  }
  const isCarryNonStrippable = (rb: DerefSchema, k: string): boolean => { const r = hasOwn(fieldRules, k) ? fieldRules[k] : undefined; return autoCarryFields.includes(k) && !r?.omitEmptyString && !r?.omitEmptyObject && hasOwn(rb.properties, k) && (r?.preserveNull === true || expandSchemaBranches(derefSchema(doc, rb.properties[k])).every((b) => !b.nullable)); };
  const isReqPreserved = (rb: DerefSchema, reqKey: string): boolean => managedSet.has(reqKey) || (rb.required.includes(reqKey) && isCarryNonStrippable(rb, reqKey));
  for (const reqKey of getRequestRequiredKeys(doc, writeSchema)) if (!readSchemaBranches.every((rb) => isReqPreserved(rb, reqKey))) throw new Error(`${ctx}: destination ("${writeOpKey}") required field "${reqKey}" is not guaranteed to be preserved; declare it in managedFields.`);
  const topObjBoundsOk = (rb: DerefSchema, wb: DerefSchema): boolean => { if (wb.unsatisfiableReason !== undefined || wb.nullOnly || (wb.types.length > 0 && !wb.types.includes("object")) || wb.hasUnsupportedConstraints || wb.enumValues !== undefined) return false; const rbCarry = autoCarryFields.filter((k) => hasOwn(rb.properties, k) || rb.additionalProperties !== false || rb.hasPatternProperties).length, wbManaged = [...managedSet].filter((k) => hasOwn(wb.properties, k) || wb.additionalProperties !== false).length, wbReq = getRequestRequiredKeys(doc, wb), maxP = wb.constraints?.["maxProperties"], minP = wb.constraints?.["minProperties"]; if (typeof maxP === "number") { const rbMax = typeof rb.constraints?.["maxProperties"] === "number" ? Math.min(rbCarry, rb.constraints["maxProperties"]) : rbCarry; if (wbReq.length > maxP || (typeof minP === "number" && minP > maxP) || (rbMax > 0 && rbMax + wbManaged > maxP)) return false; } if (typeof minP === "number") { const reqGuar = rb.required.filter((k) => isCarryNonStrippable(rb, k)).length, rbKeys = [...new Set([...Object.keys(rb.properties), ...rb.required])], rbMin = typeof rb.constraints?.["minProperties"] === "number" ? rb.constraints["minProperties"] : 0, minCarry = rb.additionalProperties === false && !rb.hasPatternProperties ? Math.max(reqGuar, rbMin - rbKeys.filter((k) => !isCarryNonStrippable(rb, k)).length) : reqGuar, wbReqManaged = wbReq.filter((k) => managedSet.has(k)).length; if (minCarry + wbReqManaged < minP) return false; } return true; };
    const branchMatches = (rb: DerefSchema, wb: DerefSchema): boolean => topObjBoundsOk(rb, wb) && getRequestRequiredKeys(doc, wb).every((k) => isReqPreserved(rb, k)) && autoCarryFields.every((k) => { const hasR = hasOwn(rb.properties, k); if (!hasR && rb.additionalProperties === false && !rb.hasPatternProperties) return true; const rSchema = hasR ? derefSchema(doc, rb.properties[k]) : isPlainRecord(rb.additionalProperties) ? derefSchema(doc, rb.additionalProperties) : EMPTY_SCHEMA, d = hasR ? 0 : 1, fr = d === 0 && hasOwn(fieldRules, k) ? fieldRules[k] : undefined; if (!hasR && isPlainRecord(rb.additionalProperties) && (hasReadOnlySchema(doc, rSchema, 1) || hasWriteOnlySchema(doc, rSchema, 1))) return false; return hasOwn(wb.properties, k) ? !isReadOnly(derefSchema(doc, wb.properties[k])) && areSchemasCompatible(doc, rSchema, derefSchema(doc, wb.properties[k]), d, fr) : (hasR ? verifiedOmissionProps.has(k) : verifiedOmissionProps.get(k)?.some((wp) => areSchemasCompatible(doc, rSchema, wp, d, fr)) === true) || (wb.additionalProperties !== false && (!isPlainRecord(wb.additionalProperties) || (!isReadOnly(derefSchema(doc, wb.additionalProperties)) && areSchemasCompatible(doc, rSchema, derefSchema(doc, wb.additionalProperties), d, fr)))); });
  const branchCouldMatch = (rb: DerefSchema, wb: DerefSchema): boolean => !wb.nullOnly && (wb.types.length === 0 || wb.types.includes("object")) && getRequestRequiredKeys(doc, wb).every((k) => managedSet.has(k) || (autoCarryFields.includes(k) && (hasOwn(rb.properties, k) || rb.additionalProperties !== false))) && rb.required.every((k) => { const fr = hasOwn(fieldRules, k) ? fieldRules[k] : undefined; return managedSet.has(k) || !isReqPreserved(rb, k) || (hasOwn(wb.properties, k) ? !schemasDisjoint(doc, derefSchema(doc, rb.properties[k]), derefSchema(doc, wb.properties[k]), 0, fr) : wb.additionalProperties !== false && (!isPlainRecord(wb.additionalProperties) || !schemasDisjoint(doc, derefSchema(doc, rb.properties[k]), derefSchema(doc, wb.additionalProperties), 0, fr))); });
  const rootGroupsMatch = (rb: DerefSchema, base: DerefSchema, groups: readonly SchemaBranchGroup[]): boolean => { if (groups.length === 0) return branchMatches(rb, base); const [group, ...rest] = groups, matched = group!.branches.filter((b) => rootGroupsMatch(rb, mergeDerefSchemas(base, { ...b, oneOfGroups: undefined }), b.oneOfGroups ? [...b.oneOfGroups, ...rest] : rest)), couldExp = group!.exclusive ? group!.branches.map((b) => expandSchemaBranches(mergeDerefSchemas(base, b)).filter((wb) => wb.unsatisfiableReason === undefined && branchCouldMatch(rb, wb))).filter((ea) => ea.length > 0) : []; return matched.length > 0 && (!group!.exclusive || couldExp.length === 1 || (couldExp.length > 0 && couldExp.every((ea, i) => couldExp.every((eb, j) => i === j || ea.every((wa) => eb.every((wb) => schemasDisjoint(doc, wa, wb, 0))))))); };
  for (const rb of readSchemaBranches) {
    if (!writeSchemaBranches.some((wb) => branchMatches(rb, wb))) { const missing = [...new Set(writeSchemaBranches.flatMap((wb) => getRequestRequiredKeys(doc, wb).filter((k) => !isReqPreserved(rb, k))))].toSorted(); throw new Error(`${ctx}: destination ("${writeOpKey}") branch requirements${missing.length > 0 ? ` (${missing.join(", ")})` : ""} are not guaranteed to be preserved; declare them in managedFields.`); }
    if (writeSchema.oneOfGroups?.length && !rootGroupsMatch(rb, { ...writeSchema, oneOfGroups: undefined }, writeSchema.oneOfGroups)) throw new Error(`${ctx}: destination ("${writeOpKey}") oneOf branches are not guaranteed to match exclusively; declare an explicit mapping in managedFields.`);
  }
  const matchedWrite = writeSchemaBranches.filter((wb) => readSchemaBranches.some((rb) => branchMatches(rb, wb))); for (const k of autoCarryFields) { const allReq = matchedWrite.every((wb) => getRequestRequiredKeys(doc, wb).includes(k)), someReq = matchedWrite.some((wb) => getRequestRequiredKeys(doc, wb).includes(k)); if (someReq && !allReq) throw new Error(`${ctx}: field "${k}" is conditionally required across destination ("${writeOpKey}") schema branches; declare it in managedFields.`); if (allReq && !fieldRules[k]?.required) setOwn(fieldRules, k, { ...fieldRules[k], required: true }); }
  for (const propName of allWriteProps) if (!managedSet.has(propName) && !allReadPropsSet.has(propName) && propsFrom(writeSchemaBranches, propName).flatMap(expandSchemaBranches).some((p) => !isReadOnly(p) && p.unsatisfiableReason === undefined)) unreadableWriteFieldsSet.add(propName);
  return { autoCarryFields: autoCarryFields.toSorted(), managedFields: [...managedSet].toSorted(), ignoredReadFields: ignoredReadFields.toSorted(), unreadableWriteFields: [...unreadableWriteFieldsSet].toSorted(), fieldRules, ...(Object.keys(compiledVerifiedOmissions).length > 0 ? { verifiedSpecOmissions: compiledVerifiedOmissions } : {}), ...(Object.keys(compiledIgnoredReasons).length > 0 ? { documentedIgnoredReadFields: compiledIgnoredReasons } : {}), ...(droppedReadFields.length > 0 ? { droppedReadFields: droppedReadFields.toSorted(), documentedDroppedReadFields: compiledDroppedReasons } : {}) };
}
export const mergeStateMapping = (base: GatekeeperStateMapping | undefined, override: GatekeeperStateMapping | undefined): GatekeeperStateMapping | undefined => (!base && !override ? undefined : { ...base, ...override });
export function resolveAndValidateStateMapping(opKey: string, mapping: GatekeeperStateMapping | undefined, overlayOperations: Readonly<Record<string, GatekeeperOperationExtension>>, doc: RawOpenApiDocument): CompiledStateMapping | undefined {
  if (!mapping) return undefined;
  if (hasOwn(mapping as Record<string, unknown>, "fullReplaceProjection") || (mapping as Record<string, unknown>)["fullReplaceProjection"] !== undefined || hasOwn(mapping as Record<string, unknown>, "fallbackFullReplaceProjections") || (mapping as Record<string, unknown>)["fallbackFullReplaceProjections"] !== undefined) throw new Error(`Operation "${opKey}" stateMapping must not supply precompiled fullReplaceProjection in policy source; declare fullReplace instead.`);
  const unsupportedKeys = Object.keys(mapping).filter((k) => k !== "provisionalId" && k !== "fullReplace" && k !== "fallbackFullReplace");
  if (unsupportedKeys.length > 0) throw new Error(`Operation "${opKey}" stateMapping contains unsupported field(s): ${unsupportedKeys.join(", ")}.`);
  if (mapping.provisionalId) {
    const unsupportedPidKeys = Object.keys(mapping.provisionalId).filter((k) => k !== "prefix");
    if (unsupportedPidKeys.length > 0) throw new Error(`Operation "${opKey}" stateMapping.provisionalId contains unsupported field(s): ${unsupportedPidKeys.join(", ")}.`);
    const { prefix } = mapping.provisionalId;
    if (typeof prefix !== "string" || !prefix.trim() || prefix.trim() !== prefix) throw new Error(`Operation "${opKey}" stateMapping.provisionalId must declare trimmed non-empty prefix.`);
  }
  if (mapping.fallbackFullReplace?.length && !mapping.fullReplace) throw new Error(`Operation "${opKey}" stateMapping.fallbackFullReplace requires fullReplace.`);
  const seenReads = new Set(mapping.fullReplace ? [mapping.fullReplace.readOperation.trim()] : []), fallbackFullReplaceProjections = mapping.fallbackFullReplace?.length ? mapping.fallbackFullReplace.map((fb, idx) => { const rk = fb.readOperation.trim(); if (seenReads.has(rk)) throw new Error(`Operation "${opKey}" stateMapping.fallbackFullReplace[${idx}] duplicates readOperation "${rk}".`); seenReads.add(rk); return compileFullReplaceProjection(opKey, fb, overlayOperations, doc, `fallbackFullReplace[${idx}]`); }) : undefined;
  return mapping.fullReplace ? { ...mapping, fullReplaceProjection: compileFullReplaceProjection(opKey, mapping.fullReplace, overlayOperations, doc), ...(fallbackFullReplaceProjections ? { fallbackFullReplaceProjections } : {}) } : mapping;
}
