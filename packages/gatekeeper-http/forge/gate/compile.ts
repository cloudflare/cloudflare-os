/**
 * Reads what the gate has to know about a policy's routes out of an OpenAPI description. It holds
 * facts about the API and nothing about the gatekeeper: what the description gets wrong is corrected
 * in an OpenAPI Overlay, and what the gatekeeper decides stays in its policy.
 */

import type { AnyPolicy } from "../../src/policy.ts";
import type { CompiledRoute, CompiledRoutes } from "../../src/routes.ts";
import { fieldsOf, resolveSchema, type JsonSchema, type Param } from "../../src/schema.ts";

export type Node = Record<string, unknown>;

/** One operation, with the parameters of its path item. */
export type Operation = { route: string; id?: string; node: Node; parameters: Node[] };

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

/** `node`, or what its `$ref` points to in `doc`. */
export function deref(node: unknown, doc: Node): Node {
  for (let hops = 0; isNode(node) && typeof node.$ref === "string"; hops++) {
    if (hops > 20 || !node.$ref.startsWith("#/")) throw new Error(`"${node.$ref}" cannot be followed.`);
    node = node.$ref.slice(2).split("/").map(key => decodeURIComponent(key).replaceAll("~1", "/").replaceAll("~0", "~"))
      .reduce<unknown>((at, key) => (isNode(at) || Array.isArray(at) ? (at as Node)[key] : undefined), doc);
  }
  if (!isNode(node)) throw new Error("A $ref points to nothing.");
  return node;
}

/** Every operation of the description, by route. */
export function operationsOf(doc: Node): Map<string, Operation> {
  const found = new Map<string, Operation>();
  for (const [path, value] of Object.entries(doc.paths as Node)) {
    const item = deref(value, doc);
    for (const method of METHODS) {
      if (!isNode(item[method])) continue;
      const node = item[method];
      const own = ((node.parameters ?? []) as unknown[]).map(one => deref(one, doc));
      const shared = ((item.parameters ?? []) as unknown[]).map(one => deref(one, doc))
        .filter(one => !own.some(other => other.name === one.name && other.in === one.in));
      const route = `${method.toUpperCase()} ${path}`;
      found.set(route, { route, node, parameters: [...shared, ...own], ...(typeof node.operationId === "string" && { id: node.operationId }) });
    }
  }
  return found;
}

const KEPT = ["type", "enum", "required", "minItems", "maxItems", "minimum", "maximum", "exclusiveMinimum",
  "exclusiveMaximum", "multipleOf", "uniqueItems", "minLength", "maxLength", "minProperties", "maxProperties"];
// `pattern` and `format` are left to the provider: running a description's own regular expressions
// on a caller's text could stall the Worker, and a value that breaks one is refused upstream.
const IGNORED = /^(title|description|examples?|default|deprecated|externalDocs|discriminator|pattern|format|xml|contentEncoding|contentMediaType|contentSchema|\$comment|\$schema|\$id|\$defs|x-.*)$/;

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

  read(schema: unknown): JsonSchema {
    if (schema === true || schema === undefined) return { additionalProperties: true };
    if (!isNode(schema)) return { not: {} };
    const { $ref, ...beside } = schema;
    if (typeof $ref === "string") {
      const named = { $ref: this.#define($ref) };
      const rest = this.read(beside);
      // OpenAPI 3.1 lets keywords stand beside a `$ref`, and 3.0 descriptions do it anyway.
      if (Object.keys(rest).length === 0) return named;
      const { nullable, readOnly, writeOnly, ...others } = rest;
      return {
        allOf: [named, ...(Object.keys(others).length > 0 ? [others] : [])],
        ...(nullable && { nullable }), ...(readOnly && { readOnly }), ...(writeOnly && { writeOnly }),
      };
    }
    const kept: Node = {};
    for (const [key, value] of Object.entries(schema)) {
      if (KEPT.includes(key)) kept[key] = value;
      else if (["readOnly", "writeOnly", "nullable"].includes(key)) { if (value === true) kept[key] = true; }
      else if (key === "const") kept.enum = [value];
      else if (key === "properties") {
        kept.properties = Object.fromEntries(Object.entries(value as Node).map(([name, field]) => [name, this.read(field)]));
      } else if (key === "items" || key === "not") kept[key] = this.read(value);
      else if (key === "additionalProperties" || key === "unevaluatedProperties") {
        kept.additionalProperties ??= typeof value === "boolean" ? value
          : isNode(value) && Object.keys(value).length === 0 ? true : this.read(value);
      } else if (["allOf", "anyOf", "oneOf"].includes(key)) kept[key] = (value as unknown[]).map(part => this.read(part));
      else if (!IGNORED.test(key) && this.#strict) this.#problem(`the gate cannot check the schema keyword "${key}"`);
    }
    if (schema.format === "binary" || schema.contentMediaType === "application/octet-stream") kept.binary = true;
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
    this.definitions[name] = this.read(deref({ $ref: ref }, this.#doc));
    return name;
  }
}

const isJson = (type: string): boolean => /^application\/([\w.-]+\+)?json\b/i.test(type);
export const jsonOf = (content: unknown): Node | undefined => {
  if (!isNode(content)) return undefined;
  const type = Object.keys(content).find(isJson);
  return type === undefined ? undefined : content[type] as Node;
};

/** All declared JSON success variants, including alternate media types and fallback responses. */
export function responseSchema({ node }: Operation, doc: Node): unknown {
  const schemas: unknown[] = [];
  for (const [status, response] of Object.entries((node.responses ?? {}) as Node)) {
    if (!status.startsWith("2") && status !== "default") continue;
    const content = deref(response, doc).content;
    if (!isNode(content)) continue;
    for (const [media, variant] of Object.entries(content)) {
      if (isJson(media) && isNode(variant) && variant.schema !== undefined) schemas.push(variant.schema);
    }
  }
  return schemas.length > 1 ? { anyOf: schemas } : schemas[0];
}

// The gate or the connection sends these for every request.
const SENT_ANYWAY = /^(accept|content-type|authorization)$/i;

function compileRoute(
  operation: Operation, doc: Node, reader: SchemaReader, problem: (message: string) => void, note: (message: string) => void,
): CompiledRoute {
  const path: Record<string, Param> = {};
  const query: Record<string, Param> = {};
  const headers: string[] = [];
  for (const parameter of operation.parameters) {
    const { name, in: where, required, style, explode } = parameter as { name: string; in: string; required?: boolean; style?: string; explode?: boolean };
    if (where === "header") {
      if (required && !SENT_ANYWAY.test(name)) headers.push(name);
      continue;
    }
    if (where !== "path" && where !== "query") continue;
    if (parameter.content || (style !== undefined && style !== (where === "path" ? "simple" : "form"))) {
      const report = where === "path" || required ? problem : note;
      report(`${where} parameter "${name}" has a form the gate cannot check, so setting it is refused`);
      continue;
    }
    const schema = reader.read(parameter.schema);
    if (where === "path") path[name] = { schema };
    else {
      const array = isArraySchema(schema, reader.definitions);
      query[name] = { schema, ...(required && { required }), ...(array && { array: explode === false ? "comma" : "repeat" }) };
    }
  }
  for (const [, name] of operation.route.matchAll(/\{([^}]+)\}/g)) {
    if (!path[name!]) { note(`path parameter "${name}" is not described, so any text is accepted`); path[name!] = { schema: { type: "string" } }; }
  }
  let body: CompiledRoute["body"];
  if (operation.node.requestBody !== undefined) {
    const request = deref(operation.node.requestBody, doc);
    const json = jsonOf(request.content);
    const form = isNode(request.content) ? request.content["multipart/form-data"] as Node | undefined : undefined;
    if (!json && !form) problem("its body is neither JSON nor a form, which the gate cannot check");
    else {
      let schema = reader.read((json ?? form)!.schema);
      if (!json) while (schema.$ref !== undefined) schema = reader.definitions[schema.$ref]!;
      body = { schema, ...(!json && { form: true }), ...(request.required === true && { required: true }) };
    }
  }
  return { route: operation.route, path, query, ...(headers.length > 0 && { headers }), ...(body && { body }) };
}

/** Adds the fields only `check` reads to the body a route takes, or gives it a body for them. */
function withUnsent(
  body: CompiledRoute["body"], unsent: Readonly<Record<string, string>>, definitions: Record<string, JsonSchema>, problem: (message: string) => void,
): CompiledRoute["body"] {
  const schema = resolveSchema(body?.schema ?? { type: "object" }, definitions);
  const { named } = fieldsOf(schema, definitions);
  for (const name of Object.keys(unsent)) {
    if (named.has(name)) problem(`unsent.${name} is a field the API takes, so leaving it out would change the request`);
  }
  const added = Object.fromEntries(Object.keys(unsent).map(name => [name, { type: "string" }]));
  return { ...(body ?? { unsentOnly: true }), schema: { ...schema, properties: { ...schema.properties, ...added } } };
}

function isArraySchema(schema: JsonSchema, definitions: Record<string, JsonSchema>): boolean {
  while (schema.$ref !== undefined) schema = definitions[schema.$ref]!;
  return schema.type === "array" || (schema.allOf ?? []).some(part => isArraySchema(part, definitions));
}

/** Whether some path fits both routes, and spells a word of `other` where `offered` has a parameter. */
function couldSpell(offered: string, other: string): boolean {
  const [a, b] = [offered, other].map(route => route.split(/[ /]+/)) as [string[], string[]];
  const free = (segment: string): boolean => /^\{[^{}]+\}$/.test(segment);
  return a.length === b.length && a.every((s, i) => free(s) || free(b[i]!) || s === b[i])
    && a.some((s, i) => free(s) && !free(b[i]!));
}

export type Compiled = {
  routes: CompiledRoutes;
  testing: TestingRoutes;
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
  const compiled: CompiledRoute[] = [];
  const answers: Record<string, JsonSchema> = {};
  const named = [...Object.keys(policy.reads), ...Object.keys(policy.writes ?? {})];
  for (const route of named.toSorted()) {
    at = route;
    const operation = operations.get(route);
    if (!operation) {
      const path = route.split(" ")[1];
      const near = [...operations.keys()].filter(known => known.split(" ")[1]?.replace(/\{[^}]+\}/g, "{}") === path?.replace(/\{[^}]+\}/g, "{}"));
      problem(`the API describes no such route${near.length > 0 ? `. It has ${near.join(", ")}` : ""}`);
      continue;
    }
    const made = compileRoute(operation, doc, requests, problem, note);
    const unsent = policy.writes?.[route]?.unsent;
    if (unsent) made.body = withUnsent(made.body, unsent, requests.definitions, problem);
    compiled.push(made);
    const rule = policy.reads[route];
    if (!rule || rule.text) continue;
    const schema = responseSchema(operation, doc);
    if (schema !== undefined) answers[route] = responses.read(schema);
  }
  // Only whole segments can be reserved at runtime. Treat mixed segments as wildcards
  // when checking for possible overlap, never as literals that the matcher could miss.
  for (const route of operations.keys()) {
    const parts = route.split(/[ /]+/);
    if (!parts.some(part => /[{}]/.test(part) && !/^\{[^{}]+\}$/.test(part))) continue;
    const overlaps = named.some(name => {
      const offered = name.split(/[ /]+/);
      return offered.length === parts.length && parts.every((part, i) =>
        part === offered[i] || /[{}]/.test(part) || /[{}]/.test(offered[i]!));
    });
    if (overlaps) problems.push(`${route}: path parameters must occupy a whole segment`);
  }
  const denied = [...operations.keys()].filter(route => !named.includes(route)).toSorted();
  return {
    routes: {
      source, definitions: requests.definitions, routes: compiled,
      reserved: denied.filter(route => named.some(offered => couldSpell(offered, route))),
    },
    testing: { definitions: responses.definitions, responses: answers, denied },
    operations, problems, notes,
  };
}
