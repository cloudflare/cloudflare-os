// Prepares an OpenAPI document for the plugin. Forge gives a plugin its own model of the document,
// without the keywords a server checks, so this copies the chosen operations and the schemas they
// reach into `x-hono`, as they are written. What they mean is the plugin's to say. This can go once
// Forge gives plugins whole schemas.

import {
  entry,
  fail,
  follower,
  isNode,
  mapped,
  marker,
  MARKS,
  pointer,
  unescaped,
  within,
  type Given,
  type Node,
} from "./prepare.ts";

/** The JSON Schema the runtime checks by, and OpenAPI's own names for it. */
const DIALECT =
  /^https:\/\/(json-schema\.org\/draft\/2020-12\/schema|spec\.openapis\.org\/oas\/3\.\d\/dialect\/[\w-]+)#?$/;
const METHODS = ["get", "put", "post", "delete", "options", "head", "patch", "trace"];

export type Options = {
  /** What to generate: a name for each operation, and its `operationId`. Nothing else is. */
  operations: { readonly [name: string]: string };
  /** Refuses what the document does not describe, and fields only the server sets. */
  strict?: boolean;
  /** The module the generated code imports the runtime from. */
  runtime?: string;
  /** Says which document this is, such as its version or commit. Written to `source.ts`. */
  source?: string;
};

/** The document with only the chosen operations, and what Forge leaves out of them in `x-hono`. */
export function document(
  doc: Node,
  { operations, strict = false, runtime = "@gadgets/forge-hono", source }: Options,
): Node {
  const dialect: string | undefined = doc.jsonSchemaDialect;
  if (dialect !== undefined && !DIALECT.test(dialect))
    fail(dialect, "is a JSON Schema dialect this target does not check by");
  const follow = follower(doc);
  const target = pointer(doc);
  const schemas: Node = Object.create(null);
  /** Copies every component schema that `schema` leads to. */
  const collect = (schema: any): void => {
    if (!isNode(schema)) return;
    const ref =
      typeof schema.$ref === "string" && /^#\/components\/schemas\/([^/]+)/.exec(schema.$ref);
    const name = ref && unescaped(ref[1]!);
    const found = name && entry(doc.components?.schemas, name);
    if (name && found !== undefined && !(name in schemas)) {
      schemas[name] = found;
      collect(found);
    }
    within(schema, collect);
  };
  /** A body or an answer with `each` applied to the schema of each type it may have. */
  const withSchemas = (given: Node, each: (schema: any) => unknown): Node =>
    given?.content === undefined
      ? given
      : {
          ...given,
          content: mapped(given.content, (one) =>
            one.schema === undefined ? one : { ...one, schema: each(one.schema) },
          ),
        };
  const marked = marker(doc);
  /** A copy whose properties say what they are marked, by the rule the checks go by. */
  const flagged = (schema: any): any => {
    if (!isNode(schema)) return schema;
    const copy = within(schema, flagged);
    for (const [name, one] of Object.entries<any>(schema.properties ?? {}))
      if (typeof one === "object" && one !== null)
        copy.properties[name][MARKS] = ["readOnly", "writeOnly"].filter((flag) =>
          marked(one, flag),
        );
    return copy;
  };

  const names = new Map(Object.entries(operations).map(([name, id]) => [id, name]));
  const missing = new Set(names.keys());
  for (const [name, id] of Object.entries(operations)) {
    if (names.get(id) !== name) fail(id, `is named both ${name} and ${names.get(id)}`);
  }
  const paths: Node = {};
  const chosen: Given["operations"] = {};
  for (const [path, given] of Object.entries(doc.paths as Node)) {
    if (!path.startsWith("/")) continue;
    const last = follow(given);
    /** Every item with a `$ref` on the way. Following it loses what is written beside it. */
    const way: Node[] = [];
    for (let at = given; at !== last; at = target(at)) way.push(at);
    const item: Node = Object.assign({}, ...way, last);
    for (const verb of METHODS) {
      const operation = item[verb];
      if (!operation) continue;
      const method = verb.toUpperCase();
      const id: string = operation.operationId ?? `${method} ${path}`;
      const name = names.get(id);
      if (name === undefined) continue;
      if (!missing.delete(id)) fail(id, "names two operations");
      if (way.some((at) => verb in at || at.parameters?.length > 0))
        fail(path, `has its \`${verb}\` or \`parameters\` beside a \`$ref\`, which is not read`);
      const shared = (item.parameters ?? []).map(follow);
      const own = (operation.parameters ?? []).map(follow);
      const body = operation.requestBody && follow(operation.requestBody);
      const one = {
        name,
        operationId: id,
        method,
        path,
        parameters: [
          ...shared.filter((a: Node) => !own.some((b: Node) => a.name === b.name && a.in === b.in)),
          ...own,
        ],
        queryKeys: ((strict && (operation.security ?? doc.security)) || [])
          .flatMap(Object.keys)
          .map((scheme: string) => follow(doc.components?.securitySchemes?.[scheme] ?? {}))
          .filter((scheme: Node) => scheme.in === "query")
          .map((scheme: Node) => scheme.name),
        ...(body && { requestBody: body }),
      };
      // Only Forge reads these, for the types: nothing checks what an API answers.
      const responses = mapped(operation.responses ?? {}, follow);
      for (const parameter of one.parameters) collect(parameter.schema);
      for (const given of [body, ...Object.values<Node>(responses)]) withSchemas(given, collect);
      chosen[`${method} ${path}`] = one;
      (paths[path] ??= {})[verb] = {
        // These say how an SDK names an operation, or that it leaves it out. Neither
        // decides what a server may serve.
        ...Object.fromEntries(
          Object.entries(operation).filter(([key]) => !key.startsWith("x-") && key !== "tags"),
        ),
        operationId: name,
        // In place of a `$ref` to one, so that only what is used is read.
        parameters: one.parameters,
        ...(body && { requestBody: withSchemas(body, flagged) }),
        responses: mapped(responses, (given) => withSchemas(given, flagged)),
      };
    }
  }
  if (missing.size > 0) throw new Error(`The document no longer has: ${[...missing].join(", ")}`);
  const given: Given = {
    openapi: String(doc.openapi),
    strict,
    runtime,
    ...(source !== undefined && { source }),
    operations: chosen,
    schemas,
  };
  const components = {
    ...doc.components,
    schemas: { ...doc.components?.schemas, ...mapped(schemas, flagged) },
  };
  return { ...doc, components, paths, "x-hono": given };
}
