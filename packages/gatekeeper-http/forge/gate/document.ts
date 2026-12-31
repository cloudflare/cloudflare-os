/**
 * The OpenAPI document Forge reads: a policy's routes, what they refer to, and nothing else. Forge
 * refuses a whole document for one schema it does not cover, and an API has many a policy never asks
 * for. What the plugin has to know of the gate goes in `x-gate`, since a document is all it is given.
 */

import { bindSources, partsOf, templateOf, type AnyPolicy } from "../../src/policy.ts";
import type { GateFacts } from "../plugin/facts.ts";
import { ONLY_SENT, WRITTEN } from "../plugin/types.ts";
import { filesOf } from "../../src/schema.ts";
import { deref, follow, isNode, jsonOf, pointee, successes, type Compiled, type Node, type Operation } from "./compile.ts";
import { sensitivePaths } from "./lint.ts";

/** Names an RPC stub, a promise or JavaScript itself answers to, so no call would arrive. */
const RESERVED = new Set([
  "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString", "toString",
  "valueOf", "then", "catch", "finally", "map", "dup", "onRpcBroken", "__proto__", "previewChange",
].map(name => name.toLowerCase()));

const words = (name: string): string[] =>
  name.replaceAll(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
const singular = (word: string): string => word.replace(/ies$/, "y").replace(/s$/, "");
const camel = (name: string): string =>
  words(name).map((word, i) => i === 0 ? word : word[0]!.toUpperCase() + word.slice(1)).join("");

/**
 * `issues.list` for `listIssues` tagged `Issues`: its tag, and what its ID says beside the tag. Never
 * looks at the other routes, so that offering one more cannot rename a method an agent already calls.
 */
function ownName({ id, node }: Operation): string | undefined {
  if (id === undefined) return undefined;
  const tag = isNode(node) && Array.isArray(node.tags) && typeof node.tags[0] === "string" ? node.tags[0] : "";
  const said = new Set(words(tag).map(singular));
  const left = words(id).filter(word => !said.has(singular(word)) && !["a", "an", "the"].includes(word));
  const method = left.length > 0 ? left.join("-") : words(id).join("-");
  return [camel(tag), camel(method)].filter(Boolean).join(".");
}

/** Whether a property is `writeOnly`, itself or by the schema it stands for. */
function onlyWritten(property: Node, doc: Node): boolean {
  if (property.writeOnly === true) return true;
  const found = follow(property, doc);
  if (isNode(found) && found !== property) return found.writeOnly === true;
  return Array.isArray(property.allOf) && property.allOf.some(part => isNode(part) && onlyWritten(part, doc));
}

/** Forge keys a field by the words of its name, so `+1` and `-1` are one to it: those get another. */
function nameApart(properties: Node): void {
  const seen = new Set<string>();
  for (const [name, property] of Object.entries(properties)) {
    const key = words(name).join(" ");
    if (seen.has(key) && isNode(property)) property["x-forge-property-name"] = `p${Buffer.from(name).toString("hex")}`;
    seen.add(key);
  }
}

/** Every summary and description in the API's own document. */
function textsOf(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(textsOf);
  if (!isNode(node)) return [];
  return Object.entries(node).flatMap(([key, inner]) =>
    typeof inner !== "string" ? textsOf(inner) : key === "summary" || key === "description" ? [inner] : []);
}

export type Described = {
  doc: Node;
  /** What an agent calls each route, such as `issues.list`. */
  names: ReadonlyMap<string, string>;
  problems: string[];
};

/** What says something of a value without limiting it. */
const ANNOTATIONS = ["description", "title", "summary", "example", "examples", "default", "deprecated"];

export function describe(doc: Node, policy: AnyPolicy, compiled: Compiled, session: string, original: Node = doc): Described {
  // By its text and not its place: an overlay that renames a path repeats all the API says under it.
  const said = new Set<unknown>(original === doc ? [] : textsOf(original));
  const guidance = (text: unknown): unknown =>
    original !== doc && typeof text === "string" && text !== "" && !said.has(text) ? WRITTEN.join(text) : text;
  const problems: string[] = [];
  const names = new Map<string, string>();
  const schemas: Node = {};
  const paths: Record<string, Node> = {};
  // One model serves every route, so a field that any read hides may be hidden wherever it is shown.
  const hidden = new Set(policy.redact);
  for (const [route, { waive = {} }] of Object.entries(policy.reads)) {
    const response = compiled.testing.responses[route];
    for (const { path, name } of response ? sensitivePaths(response, compiled.testing.definitions) : []) {
      if (!Object.hasOwn(waive, path) && !Object.hasOwn(waive, `*.${name}`)) hidden.add(name);
    }
  }

  /** Copies a schema, with a `$ref` to anything but a whole schema written out where it stands. */
  const copy = (value: unknown, inside: readonly string[] = []): unknown => {
    if (Array.isArray(value)) return value.map(item => copy(item, inside));
    if (!isNode(value)) return value;
    if (typeof value.$ref === "string") {
      const name = /^#\/components\/schemas\/([^/]+)$/.exec(value.$ref)?.[1];
      const { $ref, nullable, ...beside } = value;
      const bare = nullable === undefined && Object.keys(beside).every(key => ANNOTATIONS.includes(key));
      if (name === undefined) {
        // One that holds itself has no name to be written by.
        if (inside.includes($ref as string)) return {};
        const target = copy(pointee(value.$ref, doc), [...inside, value.$ref]);
        return bare ? target : { allOf: [target, copy(beside, inside)], ...(nullable === true && { nullable }) };
      }
      if (!Object.hasOwn(schemas, name)) {
        schemas[name] = {};
        schemas[name] = copy(pointee(value.$ref, doc));
      }
      // As the gate reads it: what stands beside the `$ref` holds as well. Forge drops that beside a name.
      // The schema keeps its name, or schemas that lead to each other would be written out without end.
      if (!bare) return { allOf: [{ $ref }, copy(beside, inside)], ...(nullable === true && { nullable }) };
    }
    const made = Object.fromEntries(Object.entries(value).map(([key, inner]) =>
      [key, ["example", "examples", "default", "enum", "const"].includes(key) ? inner
        // A field can be called `default` or `enum` too, and is a schema all the same.
        : ["properties", "patternProperties", "dependentSchemas", "$defs"].includes(key) && isNode(inner) ? Object.fromEntries(Object.entries(inner).map(([name, field]) => [name, copy(field, inside)]))
        : key === "description" && typeof inner === "string" ? guidance(inner) : copy(inner, inside)]));
    // Both hold, and one type is made of them: the last one read would win.
    if (Array.isArray(made.enum) && "const" in made) {
      made.enum = [made.const];
      delete made.const;
    }
    if (isNode(made.properties)) {
      for (const [name, property] of Object.entries(made.properties)) {
        if (!isNode(property)) continue;
        delete property["x-forge-sensitive"];
        // Beside a `$ref`, 3.0 has every other key ignored.
        if (hidden.has(name)) (made.properties as Node)[name] = { allOf: [property], "x-forge-sensitive": true };
        // An answer leaves out what is only sent, "required" or not, and no field of Forge's says so.
        if (onlyWritten(property, doc)) {
          const now = (made.properties as Node)[name] as Node;
          (made.properties as Node)[name] = { allOf: [property], ...("x-forge-sensitive" in now && { "x-forge-sensitive": true }),
            description: ONLY_SENT + String(property.description ?? "") };
        }
      }
      nameApart(made.properties);
    }
    return made;
  };

  for (const route of compiled.routes.routes) {
    const operation = compiled.operations.get(route.route)!;
    const { node, parameters } = operation;
    const read = policy.reads[route.route];
    const rule = read ?? policy.writes![route.route]!;
    const say = (message: string): void => { problems.push(`${route.route}: ${message}`); };

    const name = rule.name ?? ownName(operation);
    if (name === undefined || !/^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$/.test(name)) {
      say(`${name === undefined ? "has no operationId" : `cannot be called "${name}"`}. Give it a name, such as "issues.list"`);
      continue;
    }
    const reserved = name.split(".").find(part => RESERVED.has(part.toLowerCase()));
    if (reserved) { say(`"${reserved}" in "${name}" already means something on an RPC stub. Give it another name`); continue; }
    // Without case, as the generator puts its own on them: `getURL` comes out as `getUrl`.
    const plain = `${name.toLowerCase()}.`;
    const taken = [...names].find(([, other]) =>
      plain.startsWith(`${other.toLowerCase()}.`) || `${other.toLowerCase()}.`.startsWith(plain));
    if (taken) { say(`is called "${name}", and ${taken[0]} is "${taken[1]}". Give one of them another name`); continue; }
    names.set(route.route, name);

    const offers = (param: string): boolean => !Object.hasOwn(rule.fixedQuery ?? {}, param)
      && (rule.query ? rule.query.includes(param) : read !== undefined);
    const unsent = policy.writes?.[route.route]?.unsent;

    // Only what always has to be the binding's: a `?` marks a value that changes the request by being there.
    const fixed: Record<string, string[]> = {};
    const own = (policy.bind ?? []).filter(held => Object.hasOwn(route.path, held) && !Object.hasOwn(rule.bind ?? {}, held));
    for (const [held, source] of [...own.map(held => [held, `path:${held}`] as const), ...bindSources(rule.bind)]) {
      // The body is what `encode` writes, and not the caller's to leave out.
      if (typeof source === "string" && (policy.writes?.[route.route]?.encode ? /^(path|query):.*[^?]$/ : /^(path|query|body):.*[^?]$/).test(source)) (fixed[source] ??= []).push(held);
    }
    const facts: GateFacts = {
      session, provider: policy.provider, route: route.route, kind: read ? "read" : "change",
      ...(Object.keys(fixed).length > 0 && { fixed }),
      ...(read?.text && { text: true }),
      ...(read?.headers?.length && { headers: read.headers }),
      ...(policy.writes?.[route.route]?.compare && { compare: true }),
    };
    const made: Node = {
      operationId: route.route, summary: guidance(node.summary), description: guidance(node.description), deprecated: node.deprecated,
      "x-forge-group-name": name.split(".").slice(0, -1).join(".") || undefined,
      "x-forge-method-name": name.split(".").at(-1),
      // Only those the gate lets through: it refuses a header, and a form it cannot check.
      parameters: parameters().filter(({ name: param, in: where }) =>
        Object.hasOwn(where === "path" ? route.path : where === "query" ? route.query : {}, String(param))
        && (where === "path" || offers(String(param))))
        .map(({ style: _, explode: __, content: ___, examples: ____, ...param }) => copy({ schema: {}, ...param })),
      responses: { 204: { description: "" } },
    };
    if (route.body) {
      const request = route.body.unsentOnly ? { content: { "application/json": {} } } : deref(node.requestBody, doc);
      const form = isNode(request.content) ? request.content["multipart/form-data"] : undefined;
      const { schema = {} } = route.body.form ? form as Node : jsonOf(request.content)!;
      let body = copy(schema) as Node;
      if (route.body.form) {
        body = isNode(schema) ? structuredClone(copy(deref(schema, doc)) as Node) : {};
        const properties = isNode(body.properties) ? body.properties as Record<string, Node> : {};
        // As the gate reads them, so a file is never offered as text because a `$ref` describes it.
        const fields = route.body.schema.properties ?? {};
        const files = Object.keys(properties).filter(field =>
          Object.hasOwn(fields, field) && filesOf(fields[field]!, compiled.routes.definitions));
        for (const field of files) delete properties[field];
      for (const field of Object.keys(properties)) if (!Object.hasOwn(fields, field)) delete properties[field];
      // The generated call takes its uploads from `files`, and would send them there instead.
      if (Object.hasOwn(properties, "files") || (made.parameters as Node[]).some(({ name }) => name === "files")) {
        say('has a parameter named "files" beside its uploads, which the generated call cannot tell apart');
      }
      facts.needs = files.filter(field => route.body!.schema.required?.includes(field));
      if (!route.body.required) facts.optional = true;
        if (Array.isArray(body.required)) body.required = body.required.filter(field => !files.includes(field as string));
        facts.files = files;
      }
      if (unsent) {
        const added = { type: "object", properties: Object.fromEntries(Object.entries(unsent).map(
          ([field, description]) => [field, { type: "string", description: `Checked, not sent. ${description}` }])) };
        if (route.body.unsentOnly) body = added;
        // Written beside a `$ref` rather than in its place, which would lose what else stands there.
        else if (isNode(schema) && "$ref" in schema) body = { allOf: [body, added] };
        else body = { ...body, properties: { ...body.properties as Node, ...added.properties } };
      }
      // A form of nothing but files has no other argument to describe, if it cannot be sent without one.
      const needsFile = !route.body.required || (facts.needs?.length ?? 0) > 0;
      if (!route.body.form || !needsFile || Object.keys((body.properties ?? {}) as Node).length > 0) made.requestBody = { required: route.body.required ?? false, content: { "application/json": { schema: body } } };
    }
      if (made.requestBody && (made.parameters as Node[]).some(({ name }) => name === "body")) {
        say('has a parameter named "body" beside its body, which the generated call cannot tell apart. '
          + "Fix it in fixedQuery, or leave it out of query");
      }
    // Every one the gate may answer with. `default` is what most call an error, unless nothing else is described.
    const described = Object.keys((node.responses ?? {}) as Node).some(status => status.startsWith("2"));
    const { schemas: answers, empty, other } = successes(operation, doc, status => described ? status.startsWith("2") : status === "default");
    if (answers.length > 0 && !read?.text) {
      const schema = answers.length > 1 ? { anyOf: answers.map(answer => copy(answer)) } : copy(answers[0]);
      made.responses = { 200: { description: "", content: { "application/json": { schema } } } };
    }
    if (empty && (answers.length > 0 || (described && !other))) facts.empty = true;
    made["x-gate"] = facts;
    const [method, path] = [partsOf(route.route)[0]!, templateOf(route.route)];
    (paths[path] ??= {})[method.toLowerCase()] = made;
  }
  return {
    doc: { openapi: doc.openapi, info: { title: policy.provider, version: "1" }, servers: [{ url: policy.baseUrl }], paths, components: { schemas } },
    names, problems,
  };
}
