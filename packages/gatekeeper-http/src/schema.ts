/**
 * Checks a request against the parts of a provider's OpenAPI schema that the compiler keeps. An
 * input the schema does not describe is refused, so a field nobody reviewed cannot ride along with
 * an approved change.
 */

/** The keywords the gate enforces. The compiler normalizes to these and fails on one it does not know. */
export type JsonSchema = {
  $ref?: string;
  type?: string;
  nullable?: boolean;
  enum?: unknown[];
  readOnly?: boolean;
  writeOnly?: boolean;
  /** Marked `x-forge-sensitive`: the policy has to hide it or say why not. Only in testing data. */
  sensitive?: boolean;
  /** A file's bytes, in a form body. */
  binary?: boolean;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  uniqueItems?: boolean;
  minItems?: number;
  maxItems?: number;
  minimum?: number;
  maximum?: number;
  exclusiveMinimum?: number;
  exclusiveMaximum?: number;
  multipleOf?: number;
  minLength?: number;
  maxLength?: number;
  minProperties?: number;
  maxProperties?: number;
  allOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
  not?: JsonSchema;
};

/** Named schemas, which `$ref` names and which can refer to themselves. */
export type Definitions = Readonly<Record<string, JsonSchema>>;

/** One path or query parameter. `array` is how a list of values is written in a query. */
export type Param = { schema: JsonSchema; required?: boolean; array?: "repeat" | "comma" };

/** The most levels of nesting a request body can have. */
export const MAX_DEPTH = 32;

export const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** JSON with object fields in one order, so that equal values compare equal. */
export const canonical = (value: unknown): string => JSON.stringify(value, (_, inner: unknown) =>
  typeof inner === "object" && inner !== null && !Array.isArray(inner)
    ? Object.fromEntries(Object.entries(inner).toSorted(([a], [b]) => (a < b ? -1 : 1))) : inner) ?? "";

/** `schema`, or the definition it names. */
export function resolveSchema(schema: JsonSchema, definitions: Definitions): JsonSchema {
  for (let seen = 0; schema.$ref !== undefined; seen++) {
    const named = Object.hasOwn(definitions, schema.$ref) ? definitions[schema.$ref] : undefined;
    if (!named || seen > MAX_DEPTH) throw new Error(`No schema is named "${schema.$ref}".`);
    schema = named;
  }
  return schema;
}

/** Whether only the provider sets this field: OpenAPI keeps a `readOnly` field out of requests. */
export function isReadOnly(schema: JsonSchema, definitions: Definitions): boolean {
  const { readOnly, allOf = [] } = resolveSchema(schema, definitions);
  return readOnly === true || allOf.some(part => isReadOnly(part, definitions));
}

function hasType(value: unknown, type: string): boolean {
  if (type === "object") return isObject(value);
  if (type === "array") return Array.isArray(value);
  if (type === "integer") return Number.isInteger(value);
  if (type === "null") return value === null;
  return typeof value === type;
}

function first<T, R>(items: readonly T[], find: (item: T, index: number) => R | undefined): R | undefined {
  for (const [index, item] of items.entries()) {
    const found = find(item, index);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** What describes an object's fields, across the schemas it combines. */
type Fields = { named: Map<string, JsonSchema[]>; others: JsonSchema[]; open: boolean };

/** The alternatives a value is one of, since a field of another says nothing about it. All of them when it is none. */
function fitting(parts: readonly JsonSchema[], value: unknown, definitions: Definitions): readonly JsonSchema[] {
  if (value === undefined) return parts;
  const fit = parts.filter(part => mismatch(part, value, "", definitions) === undefined);
  return fit.length > 0 ? fit : parts;
}

/** Those of the alternatives that `value` is one of, where one is given. */
export function fieldsOf(schema: JsonSchema, definitions: Definitions, value?: unknown): Fields {
  const { properties = {}, additionalProperties, allOf = [], anyOf = [], oneOf = [] } =
    resolveSchema(schema, definitions);
  const named = new Map(Object.entries(properties).map(([name, field]) => [name, [field]]));
  const others = isObject(additionalProperties) ? [additionalProperties] : [];
  let open = additionalProperties === true;
  for (const part of [...allOf, ...fitting(anyOf, value, definitions), ...fitting(oneOf, value, definitions)]) {
    const more = fieldsOf(part, definitions, value);
    for (const [name, found] of more.named) named.set(name, [...(named.get(name) ?? []), ...found]);
    others.push(...more.others);
    open ||= more.open;
  }
  return { named, others, open };
}

/** What describes a list's items, across the schemas it combines. */
function itemsOf(schema: JsonSchema, definitions: Definitions, value?: unknown): JsonSchema[] {
  const { items, allOf = [], anyOf = [], oneOf = [] } = resolveSchema(schema, definitions);
  return [
    ...(items ? [items] : []),
    ...[...allOf, ...fitting(anyOf, value, definitions), ...fitting(oneOf, value, definitions)].flatMap(part => itemsOf(part, definitions, value)),
  ];
}

/** Which files a form's field takes, through `$ref` and `allOf`, or `undefined` when it takes none.
 * One only the provider sets takes none, and is then refused as any such field is. */
export function filesOf(schema: JsonSchema, definitions: Definitions): { list: boolean; min: number; max: number } | undefined {
  const parts = (part: JsonSchema): JsonSchema[] => {
    const resolved = resolveSchema(part, definitions);
    return [resolved, ...(resolved.allOf ?? []).flatMap(parts)];
  };
  const all = parts(schema);
  if (all.some(({ readOnly }) => readOnly)) return undefined;
  if (all.some(({ binary }) => binary)) return { list: false, min: 0, max: 1 };
  if (!all.some(({ items }) => items && parts(items).some(({ binary }) => binary))) return undefined;
  return {
    list: true,
    min: Math.max(...all.map(({ minItems = 0 }) => minItems)),
    max: Math.min(...all.map(({ maxItems = Infinity }) => maxItems)),
  };
}

/** The path of a field that no schema lists, or that only the provider sets, if there is one. */
function unknownField(
  schemas: readonly JsonSchema[], value: unknown, at: string, definitions: Definitions,
): string | undefined {
  // Combined schemas may each describe the value. One that knows all of it is enough.
  const problems = schemas.map(schema => {
    if (Array.isArray(value)) {
      const items = itemsOf(schema, definitions, value);
      if (items.length === 0) return undefined;
      return first(value, (item, i) => unknownField(items, item, `${at}[${i}]`, definitions));
    }
    if (!isObject(value)) return undefined;
    const { named, others, open } = fieldsOf(schema, definitions, value);
    return first(Object.entries(value), ([name, inner]) => {
      const path = at ? `${at}.${name}` : name;
      const known = named.get(name) ?? others;
      // One part may restate a field another marks read-only, to have it sent: PagerDuty names what a
      // change is about by the `id` of a shared reference, which is read-only there.
      const settable = known.filter(field => !isReadOnly(field, definitions));
      if (settable.length > 0) return unknownField(settable, inner, path, definitions);
      return open && known.length === 0 ? undefined : path;
    });
  });
  return problems.includes(undefined) ? undefined : problems[0];
}

function boundsProblem(s: JsonSchema, value: unknown, name: string): string | undefined {
  if (typeof value === "number") {
    if (value < (s.minimum ?? -Infinity) || value > (s.maximum ?? Infinity)
      || value <= (s.exclusiveMinimum ?? -Infinity) || value >= (s.exclusiveMaximum ?? Infinity)) {
      return `${name} is outside ${s.minimum ?? s.exclusiveMinimum ?? "any"} to `
        + `${s.maximum ?? s.exclusiveMaximum ?? "any"}`;
    }
    // Compared with a tolerance: 0.3 / 0.1 is not a whole number in floating point.
    const steps = value / (s.multipleOf ?? value);
    if (s.multipleOf && Math.abs(steps - Math.round(steps)) > 1e-9) {
      return `${name} must be a multiple of ${s.multipleOf}`;
    }
  }
  // JSON Schema counts characters, not UTF-16 units.
  const [size, least, most] = typeof value === "string"
    ? [[...value].length, s.minLength, s.maxLength]
    : Array.isArray(value) ? [value.length, s.minItems, s.maxItems]
      : isObject(value) ? [Object.keys(value).length, s.minProperties, s.maxProperties] : [];
  if (size !== undefined && (size < (least ?? 0) || size > (most ?? Infinity))) {
    return `${name} has ${size} characters or entries, outside ${least ?? 0} to ${most ?? "any"}`;
  }
  return undefined;
}

function mismatch(schema: JsonSchema, value: unknown, at: string, definitions: Definitions, whole = schema): string | undefined {
  const s = resolveSchema(schema, definitions);
  const name = at || "the body";
  // Also where its `enum` leaves `null` out, which GitHub and GitLab do for fields that `null` clears.
  if (value === null && s.nullable) return undefined;
  if (s.type !== undefined && !hasType(value, s.type)) return `${name} must be of type ${s.type}`;
  if (s.enum && !s.enum.some(one => canonical(one) === canonical(value))) return `${name} must be one of ${s.enum.join(", ")}`;
  if (s.not && mismatch(s.not, value, at, definitions) === undefined) {
    return `${name} has a form the API does not allow`;
  }
  const bounds = boundsProblem(s, value, name);
  if (bounds) return bounds;
  if (Array.isArray(value)) {
    if (s.uniqueItems && new Set(value.map(canonical)).size < value.length) {
      return `${name} lists something twice`;
    }
    const { items } = s;
    const problem = items && first(value, (item, i) => mismatch(items, item, `${at}[${i}]`, definitions));
    if (problem) return problem;
  }
  if (isObject(value)) {
    const { properties = {}, additionalProperties } = s;
    // OpenAPI requires a read-only field in responses only.
    const missing = s.required?.find(field => !Object.hasOwn(value, field)
      && !(Object.hasOwn(properties, field) && isReadOnly(properties[field]!, definitions))
      // Another part of the same body can be the one that says so, but not an alternative it is not.
      && !(fieldsOf(whole, definitions, value).named.get(field) ?? [{}]).every(one => isReadOnly(one, definitions)));
    if (missing) return `${at ? `${at}.` : ""}${missing} is required`;
    // `unknownField` takes the fields of every form together, so a body could mix two forms that each
    // refuse the other's: a page's parent and a database's. JSON Schema counts only a schema's own
    // fields here, not those its parts name.
    const extra = additionalProperties === false
      ? Object.keys(value).find(field => !Object.hasOwn(properties, field)) : undefined;
    if (extra !== undefined) return `${at ? `${at}.` : ""}${extra} cannot be set together with the rest`;
    const problem = first(Object.entries(value), ([field, inner]) => {
      const described = Object.hasOwn(properties, field) ? properties[field]
        : isObject(additionalProperties) ? additionalProperties : undefined;
      return described && mismatch(described, inner, at ? `${at}.${field}` : field, definitions);
    });
    if (problem) return problem;
  }
  const all = first(s.allOf ?? [], part => mismatch(part, value, at, definitions, whole));
  if (all) return all;
  if (s.anyOf && !s.anyOf.some(part => mismatch(part, value, at, definitions, whole) === undefined)) {
    return `${at} must match at least one alternative`;
  }
  if (s.oneOf && s.oneOf.filter(part => mismatch(part, value, at, definitions, whole) === undefined).length !== 1) {
    return `${at} must match exactly one alternative`;
  }
  return undefined;
}

function isDeeper(value: unknown, levels: number): boolean {
  if (typeof value !== "object" || value === null) return false;
  return levels === 0 || Object.values(value).some(inner => isDeeper(inner, levels - 1));
}

/** Whether a value holds a whole number that reading it as JSON may already have rounded, as it does a 64-bit ID. */
export const isInexact = (value: unknown): boolean => typeof value === "number" ? !Number.isFinite(value) || Number.isInteger(value) && !Number.isSafeInteger(value)
  : typeof value === "object" && value !== null && Object.values(value).some(isInexact);

/** Why a body does not fit its schema, or `undefined` when it does. */
export function bodyProblem(schema: JsonSchema, body: unknown, definitions: Definitions): string | undefined {
  if (isDeeper(body, MAX_DEPTH)) return `the body is nested more than ${MAX_DEPTH} levels deep`;
  if (isInexact(body)) return "the body holds a whole number too large to send exactly. Write it as text, if the API takes that";
  const unknown = unknownField([schema], body, "", definitions);
  return unknown === undefined ? mismatch(schema, body, "", definitions) : `the body cannot set ${unknown}`;
}

/** Why one value written as text does not fit, reading it as a number or boolean where it is one. */
export function textProblem(
  { schema, array }: Param, name: string, texts: readonly string[], definitions: Definitions,
): string | undefined {
  const forms = (text: string): unknown[] => {
    // Only the canonical spelling, so "1e3" or "01" is not sent where an integer was checked.
    const canonical = text === "true" || text === "false" || String(Number(text)) === text;
    return canonical && text !== "NaN" && !text.endsWith("Infinity") ? [JSON.parse(text), text] : [text];
  };
  // The provider may read every one of them, where a rule would have judged the first.
  if (array === "comma" && texts.length > 1) return `${name} is given more than once`;
  const values = array === "comma" ? texts.flatMap(text => text.split(",")) : texts;
  if (!array) {
    if (values.length > 1) return `${name} is given more than once`;
    const problems = forms(values[0] ?? "").map(value => mismatch(schema, value, name, definitions));
    return problems.includes(undefined) ? undefined : problems[0];
  }
  const items = itemsOf(schema, definitions);
  const wrong = first(values, text => {
    const problems = items.flatMap(item => forms(text).map(value => mismatch(item, value, name, definitions)));
    return problems.length === 0 || problems.includes(undefined) ? undefined : problems[0];
  });
  if (wrong) return wrong;
  // The list as a body would hold it, so that what the schema says of a whole list holds here too.
  // Read once for each alternative, whose entries may be numbers where those of another are text.
  const { anyOf = [], oneOf = [] } = resolveSchema(schema, definitions);
  const lists = [schema, ...anyOf, ...oneOf].map(part => {
    const own = itemsOf(part, definitions);
    return values.map(text => forms(text).find(value => own.some(item => mismatch(item, value, name, definitions) === undefined)) ?? text);
  });
  const problems = lists.map(list => mismatch(schema, list, name, definitions));
  return problems.includes(undefined) ? undefined : problems[0];
}

/** Why a query string does not fit its schema, or `undefined` when it does. */
export function queryProblem(
  params: Readonly<Record<string, Param>>, query: URLSearchParams, definitions: Definitions,
): string | undefined {
  const known = (name: string): Param | undefined => Object.hasOwn(params, name) ? params[name] : undefined;
  return first([...new Set(query.keys())], name => {
    const param = known(name);
    return param ? textProblem(param, name, query.getAll(name), definitions) : `the query cannot set ${name}`;
  }) ?? first(Object.entries(params), ([name, { required }]) =>
    required && !query.has(name) ? `the query must set ${name}` : undefined);
}
