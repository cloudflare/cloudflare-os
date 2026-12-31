/**
 * Reads what the gate has to know about a policy's routes out of an OpenAPI description. It holds
 * facts about the API and nothing about the gatekeeper: what the description gets wrong is corrected
 * in an OpenAPI Overlay, and what the gatekeeper decides stays in its policy.
 */

import { bindSources, partsOf, templateOf, type AnyPolicy } from "../../src/policy.ts";
import type { CompiledRoute, CompiledRoutes } from "../../src/routes.ts";
import { canonical, fieldsOf, filesOf, resolveSchema, type JsonSchema, type Param } from "../../src/schema.ts";

export type Node = Record<string, unknown>;

/** One operation. `parameters` adds those of its path item, and follows their `$ref`s only when asked. */
export type Operation = { route: string; id?: string; node: Node; parameters: () => Node[] };

/** What the generated tests need and a Worker does not: `routes.testing.json`. */
export type TestingRoutes = {
  definitions: Record<string, JsonSchema>;
  /** What each read answers with, by route. */
  responses: Record<string, JsonSchema>;
  /** Every other operation of the API, all of which the gate has to refuse. */
  denied: string[];
};

export const METHODS = ["get", "post", "put", "patch", "delete", "head", "options", "trace"];

export const isNode = (value: unknown): value is Node =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** What a `$ref` points to in `doc`. */
export function pointee(ref: string, doc: Node): unknown {
  if (!ref.startsWith("#/")) throw new Error(`"${ref}" cannot be followed.`);
  return ref.slice(2).split("/").map(key => decodeURIComponent(key).replaceAll("~1", "/").replaceAll("~0", "~"))
    .reduce<unknown>((at, key) => (isNode(at) || Array.isArray(at) ? (at as Node)[key] : undefined), doc);
}

/** `node`, or what its `$ref` points to in `doc`, which for a schema can be `true` or `false`. */
export function follow(node: unknown, doc: Node): unknown {
  for (let hops = 0; isNode(node) && typeof node.$ref === "string"; hops++) {
    if (hops > 20) throw new Error(`"${node.$ref}" cannot be followed.`);
    node = pointee(node.$ref, doc);
  }
  return node;
}

/** As `follow`, for what has to be an object. */
export function deref(node: unknown, doc: Node): Node {
  const found = follow(node, doc);
  if (!isNode(found)) throw new Error("A $ref points to nothing.");
  return found;
}

/** A path item with what its `$ref` names. What stands beside the `$ref` is kept, and wins. */
function pathItem(node: unknown, doc: Node, hops = 0): Node {
  if (!isNode(node) || typeof node.$ref !== "string" || hops > 20) return deref(node, doc);
  const { $ref, ...own } = node;
  return { ...pathItem(pointee($ref as string, doc), doc, hops + 1), ...own };
}

/** Every operation of the description, by route. */
export function operationsOf(doc: Node): Map<string, Operation> {
  const found = new Map<string, Operation>();
  for (const [path, value] of Object.entries(doc.paths as Node)) {
    // An extension beside the paths can hold anything.
    if (!path.startsWith("/")) continue;
    const item = pathItem(value, doc);
    for (const method of METHODS) {
      if (!isNode(item[method])) continue;
      const node = item[method];
      // Later, since one that a policy leaves out can be broken without harm.
      const parameters = (): Node[] => {
        const own = ((node.parameters ?? []) as unknown[]).map(one => deref(one, doc));
        const shared = ((item.parameters ?? []) as unknown[]).map(one => deref(one, doc))
          .filter(one => !own.some(other => other.name === one.name && other.in === one.in));
        return [...shared, ...own];
      };
      const route = `${method.toUpperCase()} ${path}`;
      found.set(route, { route, node, parameters, ...(typeof node.operationId === "string" && { id: node.operationId }) });
    }
  }
  return found;
}

const KEPT = ["type", "enum", "required", "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum",
  "exclusiveMaximum", "multipleOf", "uniqueItems", "minLength", "maxLength", "minProperties", "maxProperties"];
// `pattern` and `format` are left to the provider: running a description's own regular expressions
// on a caller's text could stall the Worker, and a value that breaks one is refused upstream.
const IGNORED = /^(title|description|examples?|default|deprecated|externalDocs|discriminator|pattern|format|xml|contentEncoding|contentMediaType|contentSchema|\$comment|\$schema|\$id|\$defs|x-.*)$/;

/**
 * `schema` with the rarer keywords that hold schemas written as the usual ones. Only for an answer,
 * which is not checked but looked through for what to hide: there, what might apply is enough.
 */
function plainly(schema: Node): Node {
  const {
    prefixItems, contains, unevaluatedItems, patternProperties, unevaluatedProperties, dependentSchemas, if: when, then, else: otherwise, ...rest
  } = schema;
  const held = (one: unknown): Node[] => (isNode(one) ? Object.values(one) : Array.isArray(one) ? one : []).filter(isNode);
  const entries = held([...(Array.isArray(prefixItems) ? prefixItems : []), contains, unevaluatedItems]);
  const fields = held([...held(patternProperties), unevaluatedProperties]);
  const parts = held([when, then, otherwise, ...held(dependentSchemas)]);
  return {
    ...rest,
    ...(entries.length > 0 && { items: { anyOf: [...entries, ...held([rest.items])] } }),
    ...(fields.length > 0 && { additionalProperties: { anyOf: [...fields, ...held([rest.additionalProperties])] } }),
    ...(parts.length > 0 && { allOf: [...((rest.allOf ?? []) as unknown[]), ...parts.map(part => ({ anyOf: [part, {}] }))] }),
  };
}

/** Copies schemas to the form `schema.ts` checks, gathering the ones they name. */
export class SchemaReader {
  readonly definitions: Record<string, JsonSchema> = {};
  readonly #names = new Map<string, string>();
  readonly #doc: Node;
  readonly #strict: boolean;
  readonly #problem: (message: string) => void;

  /** `strict` reports a keyword the gate cannot check, which matters only for what a caller sends. */
  constructor(doc: Node, strict: boolean, problem: (message: string) => void) {
    this.#doc = doc;
    this.#strict = strict;
    this.#problem = problem;
  }

  read(schema: unknown, composed = false, varied = varies(schema, this.#doc)): JsonSchema {
    if (schema === true || schema === undefined) return { additionalProperties: true };
    if (!isNode(schema)) return { not: {} };
    const { $ref, ...beside } = schema;
    if (typeof $ref === "string") {
      const named = { $ref: this.#define($ref) };
      const rest = this.read(beside, true, varies(schema, this.#doc));
      // OpenAPI 3.1 lets keywords stand beside a `$ref`, and 3.0 descriptions do it anyway.
      if (Object.keys(rest).length === 0) return named;
      const { nullable, readOnly, writeOnly, ...others } = rest;
      return {
        allOf: [named, ...(Object.keys(others).length > 0 ? [others] : [])],
        ...(nullable && { nullable }), ...(readOnly && { readOnly }), ...(writeOnly && { writeOnly }),
      };
    }
    const node = this.#strict ? schema : plainly(schema);
    composed ||= ["allOf", "anyOf", "oneOf"].some(key => key in node);
    const kept: Node = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "enum" && "const" in node) continue;
      if (KEPT.includes(key)) kept[key] = value;
      else if (["readOnly", "writeOnly", "nullable"].includes(key)) { if (value === true) kept[key] = true; }
      else if (key === "const") {
        // Beside an `enum` both have to hold, whichever is written first.
        if (Array.isArray(node.enum) && !node.enum.some(one => canonical(one) === canonical(value))) {
          this.#problem("no value can be both its const and in its enum");
        }
        kept.enum = [value];
      } else if (key === "x-forge-sensitive") {
        if (value === true && !this.#strict) kept.sensitive = true;
      }
      else if (key === "properties") {
        kept.properties = Object.fromEntries(Object.entries(value as Node).map(([name, field]) => [name, this.read(field)]));
      } else if (key === "items" || key === "not") kept[key] = this.read(value);
      else if (key === "additionalProperties" || key === "unevaluatedProperties") {
        // Beside each other, `additionalProperties` decides: it leaves no field for the other to see.
        if (key === "unevaluatedProperties" && Object.hasOwn(node, "additionalProperties")) continue;
        // Beside other schemas it leaves out the fields those describe, which `additionalProperties`
        // does not. An answer is not checked, so there it only has to be looked through.
        if (key === "unevaluatedProperties" && composed && this.#strict) {
          // `false` is what the gate does with any field no part describes. Beside alternatives it means
          // the fields of the one that matched, which the gate does not work out.
          const plain = value === true || value === false && !varied;
          if (!plain) this.#problem("the gate cannot check unevaluatedProperties beside other schemas");
          continue;
        }
        kept.additionalProperties = typeof value === "boolean" ? value
          : isNode(value) && Object.keys(value).length === 0 ? true : this.read(value);
      } else if (["allOf", "anyOf", "oneOf"].includes(key)) kept[key] = (value as unknown[]).map(part => this.read(part));
      else if (!IGNORED.test(key) && this.#strict) this.#problem(`the gate cannot check the schema keyword "${key}"`);
    }
    // OpenAPI 3.1 describes a raw file by its media type alone, with neither a type nor an encoding.
    if (node.format === "binary" || node.contentMediaType === "application/octet-stream"
      || (typeof node.contentMediaType === "string" && !isJson(node.contentMediaType) && node.type === undefined && node.contentEncoding === undefined)) kept.binary = true;
    if (!Array.isArray(kept.required)) delete kept.required;
    // 3.0 writes an exclusive bound as a flag beside the bound.
    for (const [flag, bound] of [["exclusiveMinimum", "minimum"], ["exclusiveMaximum", "maximum"]] as const) {
      if (typeof kept[flag] !== "boolean") continue;
      if (kept[flag] && kept[bound] !== undefined) { kept[flag] = kept[bound]; delete kept[bound]; } else delete kept[flag];
    }
    if (Array.isArray(kept.type)) {
      const types = kept.type as string[];
      if (!types.length) this.#problem("a type array cannot be empty");
      delete kept.type;
      if (types.length === 1) kept.type = types[0];
      else if (types.length > 1) kept.allOf = [...(kept.allOf as JsonSchema[] ?? []), { anyOf: types.map(type => ({ type })) }];
    }
    return kept as JsonSchema;
  }

  #define(ref: string): string {
    const known = this.#names.get(ref);
    if (known !== undefined) return known;
    const base = decodeURIComponent(ref.split("/").at(-1)!);
    let name = base;
    for (let n = 2; Object.hasOwn(this.definitions, name); n++) name = `${base}_${n}`;
    this.#names.set(ref, name);
    // Entered before it is read, since it can name itself.
    this.definitions[name] = {};
    // One step at a time, so what stands beside a `$ref` on the way is kept. `deref` refuses a loop.
    if (typeof follow({ $ref: ref }, this.#doc) !== "boolean") deref({ $ref: ref }, this.#doc);
    this.definitions[name] = this.read(pointee(ref, this.#doc));
    return name;
  }
}

const isJson = (type: string): boolean => /^application\/([\w.-]+\+)?json\s*(;|$)/i.test(type);
const isPlainJson = (type: string): boolean => /^application\/json\s*(;|$)/i.test(type);
/** The JSON media type to use of those an operation lists, `application/json` where it is one. */
const jsonType = (content: Node): string | undefined => {
  const types = Object.keys(content).filter(isJson);
  return types.find(isPlainJson) ?? types[0];
};
export const jsonOf = (content: unknown): Node | undefined => {
  if (!isNode(content)) return undefined;
  const type = jsonType(content);
  return type === undefined ? undefined : content[type] as Node;
};

// A range covers JSON too, which is what the provider may then answer with.
const mayBeJson = (media: string): boolean => isJson(media) || /^(\*|application)\/\*/i.test(media);

/**
 * The JSON an operation answers with, one schema per status and media type. `empty` says that one
 * has no body, and `other` that one has a body this found no JSON for.
 */
export function successes(
  { node, route }: Operation, doc: Node, counts: (status: string) => boolean,
): { schemas: unknown[]; empty: boolean; other: boolean; bare: boolean } {
  const schemas = new Map<string, unknown>();
  let empty = false;
  let other = false;
  let bare = false;
  for (const [status, response] of Object.entries((node.responses ?? {}) as Node)) {
    if (!counts(status)) continue;
    const { content } = deref(response, doc);
    // No answer to a HEAD has a body, nor one with these statuses, whatever is described.
    if (route.startsWith("HEAD ") || ["204", "205"].includes(status) || !isNode(content) || Object.keys(content).length === 0) { empty = true; continue; }
    const found = Object.entries(content).flatMap(([media, variant]) =>
      mayBeJson(media) && isNode(variant) && variant.schema !== undefined ? [variant.schema] : []);
    if (found.length === 0) other = true;
    bare ||= Object.entries(content).some(([media, variant]) => mayBeJson(media) && (variant as Node | undefined)?.schema === undefined);
    for (const schema of found) schemas.set(JSON.stringify(schema), schema);
  }
  return { schemas: [...schemas.values()], empty, other, bare };
}

/** What the API says of the headers a read passes on, in any answer. A mark can sit on the header or on its schema. */
function passedOn({ node }: Operation, names: readonly string[], doc: Node, reader: SchemaReader): [string, JsonSchema][] {
  const passed = new Set(names.map(name => name.toLowerCase()));
  return Object.values((node.responses ?? {}) as Node).flatMap(response =>
    Object.entries((deref(response, doc).headers ?? {}) as Node).flatMap(([name, described]): [string, JsonSchema][] => {
      if (!passed.has(name.toLowerCase())) return [];
      const { schema, content, "x-forge-sensitive": sensitive } = deref(described, doc);
      const schemas = [schema, ...Object.values((content ?? {}) as Node).map(media => (media as Node).schema)].filter(one => one !== undefined);
      // A mark beside a `$ref` is dropped when that is resolved, so the header's own stands outside it.
      return [[name, { allOf: schemas.map(one => reader.read(one)), ...(sensitive === true && { sensitive }) }]];
    }));
}

/** Whether which fields a value may have depends on which alternative it matched, here or in what this includes. */
function varies(schema: unknown, doc: Node, seen = new Set<unknown>()): boolean {
  if (!isNode(schema) || seen.has(schema)) return false;
  seen.add(schema);
  return "anyOf" in schema || "oneOf" in schema
    || (Array.isArray(schema.allOf) && schema.allOf.some(part => varies(part, doc, seen)))
    || (typeof schema.$ref === "string" && varies(pointee(schema.$ref, doc), doc, seen));
}

/**
 * Every answer the gate could show as a success, for the audit: `default` covers
 * a 2xx that is not described. It says nothing of one that is, so a success with
 * no JSON of its own has no schema here, however `default` describes an error.
 */
export function responseSchema(operation: Operation, doc: Node): { schema: unknown; bodiless: boolean; orNone?: boolean; bare?: boolean } {
  const described = Object.keys((operation.node.responses ?? {}) as Node).some(status => status.startsWith("2"));
  const own = successes(operation, doc, status => described ? status.startsWith("2") : status === "default");
  if (own.schemas.length === 0) return { schema: undefined, bodiless: own.empty && !own.other };
  const { schemas } = successes(operation, doc, status => status.startsWith("2") || status === "default");
  return { schema: schemas.length > 1 ? { anyOf: schemas } : schemas[0], bodiless: false, orNone: own.empty, bare: own.bare };
}

// The gate or the connection sends these for every request.
const SENT_ANYWAY = /^(accept|content-type|authorization)$/i;

function compileRoute(
  operation: Operation, doc: Node, reader: SchemaReader, problem: (message: string) => void, note: (message: string) => void,
  offers: (query: string) => boolean,
): CompiledRoute {
  const path: Record<string, Param> = {};
  const query: Record<string, Param> = {};
  const headers: string[] = [];
  for (const parameter of operation.parameters()) {
    const { name, in: where, required, style, explode } = parameter as { name: string; in: string; required?: boolean; style?: string; explode?: boolean };
    if (where === "header") {
      if (required && !SENT_ANYWAY.test(name)) headers.push(name);
      continue;
    }
    if (where === "cookie" && required) problem(`requires the cookie "${name}", which the gate cannot send`);
    if (where !== "path" && where !== "query") continue;
    const refuse = (): void => (where === "path" || required ? problem : note)(
      `${where} parameter "${name}" has a form the gate cannot check, so setting it is refused`);
    // The gate refuses it whatever it holds, so what the description says of it does not matter.
    // Should the policy offer it later, nothing fits it until this is generated again.
    if (where === "query" && !required && !offers(name)) { query[name] = { schema: { not: {} } }; continue; }
    if (parameter.content || (style !== undefined && style !== (where === "path" ? "simple" : "form"))) { refuse(); continue; }
    const schema = reader.read(parameter.schema);
    if (!isText(schema, reader.definitions, where === "query")) { refuse(); continue; }
    if (where === "path") path[name] = { schema };
    else {
      const array = isArraySchema(schema, reader.definitions);
      // One value of either kind is written the same, so nothing says which was meant.
      if (array === undefined) { refuse(); continue; }
      query[name] = { schema, ...(required && { required }), ...(array && { array: explode === false ? "comma" : "repeat" }) };
    }
  }
  for (const [, name] of operation.route.matchAll(/\{([^{}]+)\}/g)) {
    if (!path[name!]) { note(`path parameter "${name}" is not described, so any text is accepted`); path[name!] = { schema: { type: "string" } }; }
  }
  let body: CompiledRoute["body"];
  const bodiless = /^(GET|HEAD) /.test(operation.route);
  if (bodiless && operation.node.requestBody !== undefined) {
    // `fetch` refuses to make such a request at all.
    if (deref(operation.node.requestBody, doc).required === true) problem("requires a body, which a GET or HEAD cannot send");
    else note("its body is left out, since a GET or HEAD cannot send one");
  } else if (operation.node.requestBody !== undefined) {
    const request = deref(operation.node.requestBody, doc);
    const json = jsonOf(request.content);
    const form = isNode(request.content) ? request.content["multipart/form-data"] as Node | undefined : undefined;
    if (!json && !form) problem("its body is neither JSON nor a form, which the gate cannot check");
    else {
      // Unlike an empty one, a schema that is missing is a gap in the description and not its word.
      if ((json ?? form)!.schema === undefined) problem("its body has no schema, so the gate would let any through. Describe it in an overlay");
      let schema = reader.read((json ?? form)!.schema);
      if (!json) while (schema.$ref !== undefined) schema = reader.definitions[schema.$ref]!;
      if (!json && (schema.allOf ?? schema.anyOf ?? schema.oneOf ?? schema.not)) {
        problem("its form combines schemas, so the gate cannot tell its fields apart");
      }
      if (!json) schema = withoutEncoded(schema, isNode(form!.encoding) ? form!.encoding : {}, reader.definitions, problem, note);
      const type = json && jsonType(request.content as Node);
      body = { schema, ...(!json && { form: true }), ...(type && !isPlainJson(type) && { type }), ...(request.required === true && { required: true }) };
    }
  }
  return { route: operation.route, path, query, ...(headers.length > 0 && { headers }), ...(body && { body }) };
}

/**
 * Leaves out the parts of a form that need a media type or headers of their own. `FormData` gives a
 * part a type only if it is a file, so a provider that wants JSON there would refuse the request.
 */
function withoutEncoded(
  schema: JsonSchema, encoding: Node, definitions: Record<string, JsonSchema>, problem: (message: string) => void, note: (message: string) => void,
): JsonSchema {
  const properties = { ...schema.properties };
  for (const [name, field] of Object.entries(properties)) {
    const how = Object.hasOwn(encoding, name) && isNode(encoding[name]) ? encoding[name] : {};
    // Unless it says otherwise, an object is sent as JSON and a list as one part for each entry.
    const typed = typeof how.contentType === "string"
      ? !/(^|,)\s*(text\/(plain|\*)|\*\/\*)/i.test(how.contentType) : !isText(field, definitions, false);
    if (!how.headers && (!typed || filesOf(field, definitions))) continue;
    (schema.required?.includes(name) ? problem : note)(`form field "${name}" needs its own media type or headers, which the gate cannot send, so setting it is refused`);
    delete properties[name];
  }
  return { ...schema, properties };
}

/** Whether a field added to an object of `schema` leaves it one, whatever parts it is made of. */
function takesMore(schema: JsonSchema, definitions: Record<string, JsonSchema>): boolean {
  if (schema.type !== undefined && schema.type !== "object") return false;
  // Counted with the added fields, a body could pass that is too small once they are taken out again.
  if (schema.minProperties !== undefined || schema.maxProperties !== undefined) return false;
  return [...(schema.allOf ?? []), ...(schema.anyOf ?? []), ...(schema.oneOf ?? [])].map(part => resolveSchema(part, definitions))
    .every(part => part.additionalProperties !== false && takesMore(part, definitions));
}

/** Adds the fields only `check` reads to the body a route takes, or gives it a body for them. */
function withUnsent(
  body: CompiledRoute["body"], unsent: Readonly<Record<string, string>>, definitions: Record<string, JsonSchema>, problem: (message: string) => void,
): CompiledRoute["body"] {
  const schema = resolveSchema(body?.schema ?? { type: "object" }, definitions);
  const { named } = fieldsOf(schema, definitions);
  if (!takesMore(schema, definitions)) problem("unsent needs a body that is an object, with no part that allows only its own fields or counts them");
  for (const name of Object.keys(unsent)) {
    if (named.has(name)) problem(`unsent.${name} is a field the API takes, so leaving it out would change the request`);
  }
  const added = Object.fromEntries(Object.keys(unsent).map(name => [name, { type: "string" }]));
  return { ...(body ?? { unsentOnly: true }), schema: { ...schema, properties: { ...schema.properties, ...added } } };
}

/** Whether some value of `schema` can be written as text, or where `list` says so as a list of texts. */
function isText(schema: JsonSchema, definitions: Record<string, JsonSchema>, list: boolean): boolean {
  const { type, properties, items, allOf = [], anyOf = [], oneOf = [] } = resolveSchema(schema, definitions);
  if (type === "object" || type === "null" || properties) return false;
  if (type === "array") return list && (items === undefined || isText(items, definitions, false));
  const some = (parts: readonly JsonSchema[]): boolean => parts.length === 0 || parts.some(part => isText(part, definitions, list));
  return allOf.every(part => isText(part, definitions, list)) && some(anyOf) && some(oneOf);
}

/** Whether a query parameter is a list. Unset where some alternatives are and others are not. */
function isArraySchema(schema: JsonSchema, definitions: Record<string, JsonSchema>): boolean | undefined {
  while (schema.$ref !== undefined) schema = definitions[schema.$ref]!;
  if (schema.type === "array") return true;
  const kinds = (parts: JsonSchema[] = []): (boolean | undefined)[] =>
    parts.filter(({ type }) => type !== "null").map(part => isArraySchema(part, definitions));
  const all = kinds(schema.allOf);
  if (all.includes(true)) return true;
  const [first = false, ...rest] = kinds([...(schema.anyOf ?? []), ...(schema.oneOf ?? [])]);
  return all.includes(undefined) || rest.some(kind => kind !== first) ? undefined : first;
}

/** Whether some path fits both routes, and spells a word of `other` where `offered` has a parameter. */
function couldSpell(offered: string, other: string): boolean {
  // In any case, as `findRoute` looks for a conflict: some servers read `/Items` as `/items`.
  const [a, b] = [offered, other].map(route => partsOf(route.toLowerCase())) as [string[], string[]];
  const free = (segment: string): boolean => /^\{[^{}]+\}$/.test(segment);
  return a.length === b.length && a.every((s, i) => free(s) || free(b[i]!) || s === b[i])
    && a.some((s, i) => free(s) && !free(b[i]!));
}

/** `route` with its text as the gate reads a request's: decoded. `undefined` where that would change its segments. */
function unescaped(route: string): string | undefined {
  try {
    const raw = route.split("/");
    const parts = raw.map(part => /^\{[^{}]+\}$/.test(part) ? part : decodeURIComponent(part));
    return parts.some((part, at) => at > 0 && !/^\{[^{}]+\}$/.test(raw[at]!) && /[/{}]/.test(part)) ? undefined : parts.join("/");
  } catch {
    return undefined;
  }
}

export type Compiled = {
  routes: CompiledRoutes;
  testing: TestingRoutes;
  /** What the reads that pass on a refusal can be refused with. Only `lint` needs it. */
  refusals: Pick<TestingRoutes, "definitions" | "responses"> & {
    /** Each header a read passes on, by route and name, wherever the API describes it. */
    headers: Record<string, [name: string, schema: JsonSchema][]>;
  };
  operations: Map<string, Operation>;
  problems: string[];
  notes: string[];
};

/** Compiles the routes a policy names. `source` is the SHA-256 of the description. */
export function compile(doc: Node, policy: AnyPolicy, source: string): Compiled {
  const problems: string[] = [];
  const notes: string[] = [];
  const operations = operationsOf(doc);
  let at = "";
  const problem = (message: string): void => { problems.push(`${at}: ${message}`); };
  const note = (message: string): void => { notes.push(`${at}: ${message}`); };
  const requests = new SchemaReader(doc, true, problem);
  const responses = new SchemaReader(doc, false, problem);
  const errors = new SchemaReader(doc, false, problem);
  const refusals: Record<string, JsonSchema> = {};
  const headers: Compiled["refusals"]["headers"] = {};
  const compiled: CompiledRoute[] = [];
  const answers: Record<string, JsonSchema> = {};
  const named = [...Object.keys(policy.reads), ...Object.keys(policy.writes ?? {})];
  for (const route of named.toSorted()) {
    at = route;
    const operation = operations.get(route);
    if (!operation) {
      const near = [...operations.keys()].filter(known =>
        templateOf(known).replace(/\{[^{}]+\}/g, "{}") === templateOf(route).replace(/\{[^{}]+\}/g, "{}"));
      problem(`the API describes no such route${near.length > 0 ? `. It has ${near.join(", ")}` : ""}`);
      continue;
    }
    const given = policy.reads[route] ?? { query: [], ...policy.writes?.[route] };
    const made = compileRoute(operation, doc, requests, problem, note, name =>
      (given.query?.includes(name) ?? true) || Object.hasOwn(given.fixedQuery ?? {}, name));
    if (route.startsWith("TRACE ")) problem("is a TRACE, which `fetch` never sends");
    // The gate refuses a path with such a part, or reads it as other text than this.
    if (templateOf(route) !== "/" && templateOf(route).split("/").slice(1).some(part => /^\.{0,2}$|[%?#\\\p{Cc}]/u.test(part))) {
      problem("its path has an empty, relative or escaped segment, which the gate always refuses");
    }
    const unsent = policy.writes?.[route]?.unsent;
    if (unsent && /^(GET|HEAD) /.test(route)) problem("has unsent fields, which a GET or HEAD has no body to carry");
    else if (unsent) made.body = withUnsent(made.body, unsent, requests.definitions, problem);
    compiled.push(made);
    const rule = policy.reads[route];
    if (rule?.headers) headers[route] = passedOn(operation, rule.headers, doc, errors);
    if (rule?.providerErrors) {
      const { schemas } = successes(operation, doc, status => !status.startsWith("2"));
      if (schemas.length > 0) refusals[route] = { anyOf: schemas.map(schema => errors.read(schema)) };
    }
    if (policy.writes?.[route]?.refusedBy) {
      const { bodiless, orNone } = responseSchema(operation, doc);
      if (bodiless || orNone) made.empty = true;
    }
    if (!rule || rule.text) continue;
    const { schema, bodiless, orNone, bare } = responseSchema(operation, doc);
    if (bare) problem("one of its successful JSON answers has no schema, so nothing in that one can be checked. Describe it in an overlay");
    if (schema !== undefined) answers[route] = responses.read(schema);
    if (bodiless) made.empty = true;
    const reported = rule.subresources === "everyRead" ? [] : (rule.subresources ?? []).flatMap(one => typeof one === "function" ? [] : Object.values(one));
    const needed = [...bindSources(rule.bind).map(([, source]) => source), ...reported]
      .find(source => typeof source === "string" && /^response:.*[^?]$/.test(source));
    if (orNone && needed) note(`can also succeed with no body, which has no "${needed}", so the gate withholds that answer`);
  }
  // Only whole segments can be reserved at runtime. One that mixes text and a parameter, such as
  // `search(q='{q}')`, is a problem where an offered route could hold it. Text that differs cannot.
  const parted = (route: string): string[] => route.toLowerCase().split(/[ /]+/);
  const mixed = (part: string): boolean => /[{}]/.test(part) && !/^\{[^{}]+\}$/.test(part);
  const meets = (part: string, offered: string): boolean => {
    if (/[{}]/.test(offered) || /^\{[^{}]+\}$/.test(part)) return true;
    const [first = "", ...rest] = part.split(/\{[^{}]*\}/);
    return rest.length === 0 ? part === offered : offered.length >= part.replace(/\{[^{}]*\}/g, "").length
      && offered.startsWith(first) && offered.endsWith(rest.at(-1)!);
  };
  for (const route of operations.keys()) {
    const parts = parted(route);
    if (!parts.some(mixed)) continue;
    const overlaps = named.some(name => {
      const offered = parted(name);
      return offered.length === parts.length && parts.every((part, at) => meets(part, offered[at]!));
    });
    if (overlaps) problems.push(`${route}: path parameters must occupy a whole segment`);
  }
  const denied = [...operations.keys()].filter(route => !named.includes(route)).toSorted();
  const reserved = denied.flatMap(route => {
    // Compared as a request's path is, decoded: `/caf%C3%A9` is what `/café` spells.
    const plain = unescaped(route);
    if (!named.some(offered => couldSpell(offered, plain ?? route))) return [];
    if (plain === undefined) problems.push(`${route}: an offered route could hold this path, whose escaped text the gate cannot compare`);
    return plain ?? route;
  });
  return {
    routes: {
      source, definitions: requests.definitions, routes: compiled,
      reserved,
    },
    testing: { definitions: responses.definitions, responses: answers, denied },
    refusals: { definitions: errors.definitions, responses: refusals, headers },
    operations, problems, notes,
  };
}
