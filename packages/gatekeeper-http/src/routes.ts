/** Reads a request against the compiled routes, and finds the values that rules name in it. */

import { pathSegment } from "@gadgets/gatekeeper-kit/endpoint";
import { partsOf, type Input, type ReadRule, type Source, type Subresource, type UploadedFile, type WriteRule } from "./policy";
import { bodyProblem, filesOf, isInexact, isObject, queryProblem, textProblem, type Definitions, type JsonSchema, type Param } from "./schema";
import { NotSent } from "./send";
import { formatSubresourceId } from "@gadgets/gatekeeper-kit/subresource-ids";

/** What the compiler keeps of one operation the policy names. */
export type CompiledRoute = {
  /** `METHOD /path`, exactly as the description writes it. */
  route: string;
  path: Record<string, Param>;
  query: Record<string, Param>;
  /** Headers the description requires. A request is refused while the connection does not supply them. */
  headers?: string[];
  /** The description says that a success has no body, so none is shown. On a change with `refusedBy`: that one may have none. */
  empty?: true;
  /**
   * `type` is the JSON media type to send where it is not `application/json`. `unsentOnly` is for a
   * route that takes no body, whose policy adds fields for `check` alone.
   */
  body?: { form?: true; type?: string; required?: boolean; unsentOnly?: true; schema: JsonSchema };
};

/** The compiler's `routes.json`. */
export type CompiledRoutes = {
  /** SHA-256 of the description it was compiled from. */
  source: string;
  definitions: Record<string, JsonSchema>;
  routes: CompiledRoute[];
  /** Routes the policy leaves out that a parameter could spell, as `/items/export` is one of `/items/{id}`. */
  reserved: string[];
};

export type Limits = {
  /** The most a request can hold, files and all. Defaults to 5 MiB. */
  maxBodyBytes: number;
  /** The most files in one form, or with one custom action. Defaults to 20. */
  maxFiles: number;
  /** The most the files of one custom action can hold. Defaults to `maxBodyBytes`. */
  maxActionBytes?: number;
};

export type Parsed = {
  /** What `encode` wrote and the schema allows, which is the body that is sent. */
  encoded?: string;
  compiled: CompiledRoute;
  input: Input;
  files: UploadedFile[];
  /** The path and query the gate builds from the checked values, which is all that is ever sent. */
  target: string;
};

/** The segments of a path, or `undefined` when a server could read them differently than the gate. */
export function decodePath(pathname: string): string[] | undefined {
  // The base URL itself, which is a route like any other where a description has `/`.
  if (pathname === "/") return [""];
  try {
    const segments = pathname.split("/").slice(1).map(decodeURIComponent);
    return segments.some(s => s === "" || s === "." || s === ".." || /[\\\p{Cc}]/u.test(s)) ? undefined : segments;
  } catch {
    return undefined;
  }
}

const paramName = (segment: string): string | undefined => /^\{(.+)\}$/.exec(segment)?.[1];

/** Why a call is refused whose values make its path one of another route, which has its own rules. */
export const misnamed = (named: string, found: string): string => `the path of this "${named}" is one of "${found}"`;

/**
 * Matches a method and path to a route. One that spells out more of the path wins. A path that also
 * spells a word of another route, where this one has a parameter, is refused: which of the two the
 * provider would take it for is its own affair, and the other may be one the policy leaves out.
 */
export function findRoute(
  { routes, reserved }: Pick<CompiledRoutes, "routes" | "reserved">, method: string, segments: readonly string[],
): { compiled: CompiledRoute; path: Record<string, string> } | undefined {
  /** The route's own segments, if the path is one of its paths in any case. */
  const match = (route: string): string[] | undefined => {
    const [verb, ...template] = partsOf(route);
    const fits = verb === method && template.length === segments.length
      && template.every((s, i) => paramName(s) !== undefined || s.toLowerCase() === segments[i]!.toLowerCase());
    return fits ? template : undefined;
  };
  const literals = (template: string[]): number => template.filter(s => paramName(s) === undefined).length;
  const [found] = routes.flatMap(compiled => {
    const template = match(compiled.route);
    return template ? [{ compiled, template }] : [];
  }).toSorted((a, b) => literals(b.template) - literals(a.template));
  // Matched in any case to find another route however a lenient server would, but only the exact
  // spelling is ever offered.
  if (!found || !found.template.every((s, i) => paramName(s) !== undefined || s === segments[i])) return undefined;
  const others = [...reserved, ...routes.map(({ route }) => route)].map(match);
  if (others.some(other => other?.some((s, i) => paramName(s) === undefined && paramName(found.template[i]!) !== undefined))) {
    return undefined;
  }
  const path = found.template.flatMap((s, i) => {
    const name = paramName(s);
    return name === undefined ? [] : [[name, segments[i]!] as const];
  });
  return { compiled: found.compiled, path: Object.fromEntries(path) };
}

/** Fills a route's path, encoding each value so that it stays one segment. */
export const fillPath = (route: string, path: Readonly<Record<string, string>>): string =>
  route.slice(route.indexOf(" ") + 1).replace(/\{([^{}]+)\}/g, (_, name: string) => {
    if (!Object.hasOwn(path, name)) throw new Error(`"${route}" needs a ${name}.`);
    return pathSegment(path[name]!);
  });

const FILE_NAME = /^[\w@-][\w@ .-]*(\/[\w@-][\w@ .-]*)*$/;

async function readForm(
  bytes: Uint8Array, contentType: string, schema: JsonSchema, definitions: Definitions, maxFiles: number,
): Promise<{ body: Record<string, unknown>; files: UploadedFile[] } | { refuse: string }> {
  let form: FormData;
  try {
    form = await new Response(bytes, { headers: { "content-type": contentType } }).formData();
  } catch {
    return { refuse: "the body is not a form that can be read" };
  }
  const body: Record<string, unknown> = {};
  const files: UploadedFile[] = [];
  for (const [field, part] of form as unknown as Iterable<[string, string | File]>) {
    const described = Object.hasOwn(schema.properties ?? {}, field) ? schema.properties![field]! : undefined;
    if (!described) return { refuse: `the form cannot set ${field}` };
    const takes = filesOf(described, definitions);
    if (typeof part === "string") {
      if (takes) return { refuse: `${field} has to be a file` };
      if (Object.hasOwn(body, field)) return { refuse: `${field} is given more than once` };
      // With the line ends a form is sent with, or what was approved would not be what is sent.
      const text = part.replace(/\r\n?|\n/g, "\r\n");
      // A form writes numbers and objects as text, so a value is read as what its schema allows.
      let value: unknown = text;
      if (bodyProblem(described, text, definitions) !== undefined) {
        try { value = JSON.parse(text); } catch { /* Stays text, which the schema then refuses. */ }
      }
      body[field] = value;
      continue;
    }
    if (!takes) return { refuse: `${field} cannot be a file` };
    if (files.length === maxFiles) return { refuse: `a form can hold at most ${maxFiles} files` };
    if (!FILE_NAME.test(part.name)) return { refuse: `"${field}" needs a plain file name` };
    if (!takes.list && files.some(file => file.field === field)) return { refuse: `${field} is given more than once` };
    const content = new Uint8Array(await part.arrayBuffer());
    files.push({ field, name: part.name, type: part.type || "application/octet-stream", size: content.length, bytes: content });
  }
  // The fields are taken out of the schema before the rest is checked against it, and their counts too.
  for (const field of new Set(files.map(file => file.field))) {
    const { min, max } = filesOf(schema.properties![field]!, definitions)!;
    const count = files.filter(file => file.field === field).length;
    if (count < min || count > max) {
      return { refuse: `${field} takes ${min > 0 ? `at least ${min}` : "any number of"} files${max < Infinity ? `, ${max} at most` : ""}` };
    }
  }
  return { body, files };
}

/** `schema` with the file fields taken out, which are checked as files rather than values. */
export function withoutFiles(schema: JsonSchema, files: readonly Pick<UploadedFile, "field">[], definitions: Definitions): JsonSchema {
  const values = Object.entries(schema.properties ?? {}).filter(([, s]) => !filesOf(s, definitions));
  const given = new Set(files.map(file => file.field));
  // Taken out of the value too, so they still count towards how many fields it has.
  const { minProperties, maxProperties } = schema;
  return {
    ...schema, properties: Object.fromEntries(values),
    ...(minProperties !== undefined && { minProperties: Math.max(minProperties - given.size, 0) }),
    ...(maxProperties !== undefined && { maxProperties: maxProperties - given.size }),
    required: schema.required?.filter(name => !given.has(name)),
  };
}

/**
 * JSON that says what `value` does. A `NaN` would be sent as `null`, which clears a field, and a `Map`
 * as `{}`, so either is refused where `JSON.stringify` would let it through.
 */
export function toJson(value: unknown): string {
  return JSON.stringify(value, (name, inner: unknown) => {
    const plain = typeof inner !== "object" || inner === null || Array.isArray(inner) || [Object.prototype, null].includes(Object.getPrototypeOf(inner));
    if (!plain || ["function", "symbol", "bigint"].includes(typeof inner)
      || (typeof inner === "number" && !Number.isFinite(inner))) {
      throw new NotSent(`${name ? `"${name}"` : "the body"} holds a value JSON cannot carry`);
    }
    return inner;
  });
}

/**
 * What `encode` makes of a body, as the JSON that is sent. `undefined` when it cannot. It is given
 * copies, so that it cannot change what the card shows and the gate stores.
 */
function encoded(encode: NonNullable<QueryRule["encode"]>, body: unknown, files: readonly UploadedFile[]): string | undefined {
  try {
    const made: unknown = encode(structuredClone(body), structuredClone(files));
    // Refused below. One that fails later would stop the Worker, as nobody else waits for it.
    JSON.stringify(made, (_, inner: unknown) => { if (inner instanceof Promise) inner.catch(() => {}); return inner; });
    return toJson(made);
  } catch { return undefined; }
}

/** The media type a JSON body goes out as. */
export const encodingOf = ({ body }: CompiledRoute): string => body?.type ?? "application/json";

/** A request's body as its route sends it, whether it reads or changes something. */
export function encodeBody(
  route: CompiledRoute, body: unknown, files: readonly (Pick<UploadedFile, "field" | "name" | "type"> & { bytes: Uint8Array })[],
): { body?: BodyInit; contentType?: string } {
  if (body === undefined && files.length === 0) return {};
  if (!route.body?.form) return { body: JSON.stringify(body), contentType: encodingOf(route) };
  const form = new FormData();
  for (const [name, value] of Object.entries((body ?? {}) as Record<string, unknown>)) {
    form.append(name, typeof value === "string" ? value : JSON.stringify(value));
  }
  for (const { field, name, type, bytes } of files) form.append(field, new File([bytes as BufferSource], name, { type }));
  return { body: form };
}

/** The body to send: what the caller gave, without the fields that are only for `check`. */
export function withoutUnsent(body: unknown, unsent: Readonly<Record<string, string>>, route: CompiledRoute): unknown {
  if (!isObject(body)) return body;
  if (route.body?.unsentOnly) return undefined;
  return Object.fromEntries(Object.entries(body).filter(([name]) => !Object.hasOwn(unsent, name)));
}

/** What a policy says of a route's path and query. */
export type QueryRule = Pick<ReadRule<unknown, unknown>, "slashes" | "symbols" | "query" | "fixedQuery">
  & Pick<WriteRule<unknown, unknown>, "encode">;

/**
 * Checks a request against the route it names. Everything the description does not cover is refused,
 * in words that say what to change.
 */
export async function parseRequest(
  request: Request, base: string, compiled: CompiledRoutes, rules: (route: string) => QueryRule, limits: Limits, attached: readonly UploadedFile[] = [],
): Promise<Parsed | { refuse: string; status?: number }> {
  const url = new URL(request.url);
  const root = new URL(base);
  const prefix = root.pathname.replace(/\/$/, "");
  if (url.origin !== root.origin || !url.pathname.startsWith(`${prefix}/`) || url.username || url.password) {
    // Without the address: a self-hosted one can hold a credential.
    return { refuse: "that address is outside the API this connection reaches" };
  }
  const segments = decodePath(url.pathname.slice(prefix.length));
  if (!segments) return { refuse: "the path is ambiguous" };
  const match = findRoute(compiled, request.method, segments);
  if (!match) return { refuse: `${request.method} ${url.pathname.slice(prefix.length)} is not offered here` };
  const { compiled: route, path } = match;
  const { definitions } = compiled;
  const { slashes = [], symbols = [], query: offered, fixedQuery = {}, encode } = rules(route.route);
  for (const [name, value] of Object.entries(path)) {
    if (value.includes("/") && !slashes.includes(name)) return { refuse: `${name} cannot contain "/"` };
    if (/[#%?]/.test(value) && !symbols.includes(name)) return { refuse: `${name} cannot contain "#", "%" or "?"` };
    // A server that decodes twice would read "%2F" as a slash. A "%" that starts no escape is safe.
    if (/%[\da-f]{2}/i.test(value)) return { refuse: `${name} cannot contain a percent escape` };
    if (value.split("/").some(part => part === "" || part === "." || part === "..")) return { refuse: `${name} is not a plain path` };
    const problem = textProblem(route.path[name]!, name, [value], definitions);
    if (problem) return { refuse: problem };
  }
  for (const name of url.searchParams.keys()) {
    if (!Object.hasOwn(route.query, name)) continue;
    if (Object.hasOwn(fixedQuery, name)) return { refuse: `the query cannot set ${name}, which is always "${fixedQuery[name]}"` };
    if (offered && !offered.includes(name)) return { refuse: `the query cannot set ${name} here` };
  }
  // Added before anything is checked or drawn, so the card and the request are the same.
  for (const [name, value] of Object.entries(fixedQuery)) url.searchParams.set(name, value);
  const badQuery = queryProblem(route.query, url.searchParams, definitions);
  if (badQuery) return { refuse: badQuery };

  const bytes = await readBody(request, limits.maxBodyBytes);
  if (!bytes) return { refuse: `a request can hold at most ${limits.maxBodyBytes} bytes`, status: 413 };
  let body: unknown;
  let files: UploadedFile[] = [];
  if (bytes.length > 0) {
    if (!route.body) return { refuse: "this route takes no body" };
    const type = request.headers.get("content-type") ?? "";
    if (route.body.form) {
      if (!type.toLowerCase().startsWith("multipart/form-data")) return { refuse: "this route takes a form" };
      const form = await readForm(bytes, type, route.body.schema, definitions, limits.maxFiles);
      if ("refuse" in form) return form;
      ({ body, files } = form);
    } else {
      try {
        body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
      } catch {
        return { refuse: "the body is not JSON" };
      }
    }
    const problem = !encode
      && bodyProblem(route.body.form ? withoutFiles(route.body.schema, files, definitions) : route.body.schema, body, definitions);
    if (problem) return { refuse: problem };
  } else if (route.body?.required && !encode) {
    return { refuse: "this route needs a body" };
  }
  let sent: string | undefined;
  if (encode && route.body) {
    // Only what the card shows of a file, or `encode` could send more of it.
    files = attached.map(({ field, name, type, bytes }) => ({ field, name, type, size: bytes.byteLength, bytes }));
    if (files.length > limits.maxFiles) return { refuse: `a change can hold at most ${limits.maxFiles} files` };
    const odd = files.find(({ name }) => !FILE_NAME.test(name));
    if (odd) return { refuse: `"${odd.field}" needs a plain file name` };
    // Before `encode`, which can write each file out several times over.
    if (files.reduce((sum, { size }) => sum + size, 0) > limits.maxBodyBytes) return { refuse: `a request can hold at most ${limits.maxBodyBytes} bytes`, status: 413 };
    sent = encoded(encode, body, files);
    if (sent === undefined) return { refuse: "its body could not be written for the API" };
    if (Math.max(new TextEncoder().encode(sent).length, files.reduce((sum, { size }) => sum + size, 0)) > limits.maxBodyBytes) {
      return { refuse: `a request can hold at most ${limits.maxBodyBytes} bytes`, status: 413 };
    }
    const problem = bodyProblem(route.body.schema, JSON.parse(sent), definitions);
    if (problem) return { refuse: problem };
  }
  // Sorted, so that one request has one spelling to approve and to compare.
  const names = [...new Set(url.searchParams.keys())].toSorted();
  const query = new URLSearchParams(names.flatMap(name => url.searchParams.getAll(name).map(value => [name, value])));
  const search = query.toString().replaceAll("+", "%20");
  return {
    compiled: route, ...(sent !== undefined && { encoded: sent }),
    input: {
      path, body, files: files.map(({ bytes: _, ...info }) => info),
      query: Object.fromEntries(names.map(name => {
        const all = query.getAll(name);
        const { array } = route.query[name]!;
        return [name, array === "repeat" ? all : array === "comma" ? all[0]!.split(",") : all[0]!];
      })),
    },
    files,
    target: fillPath(route.route, path) + (search && `?${search}`),
  };
}

/** A request's whole body, or `undefined` as soon as it is over `max`. */
async function readBody(request: Request, max: number): Promise<Uint8Array | undefined> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of request.body ?? []) {
    size += chunk.byteLength;
    if (size > max) return undefined;
    chunks.push(chunk);
  }
  const whole = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) { whole.set(chunk, at); at += chunk.byteLength; }
  return whole;
}

/** What rules read values from. `response` is as the provider sent it, before anything is hidden. */
export type Values = { input: Input; binding: Readonly<Record<string, string>>; response?: unknown };

/** A value, and which entry of each list on the way to it was taken, by the path of the list. */
type Found = { at: Readonly<Record<string, number>>; value: unknown };

/** Each value at a source, with the list entries that led to it. */
function valuesAt(source: Source, { input, binding, response }: Values): { found: Found[]; optional: boolean } {
  const optional = source.endsWith("?");
  const [, where, path] = /^(\w+):(.*?)\??$/.exec(source)!;
  // Names of these can hold dots and brackets, as `team_ids[]` does.
  if (where !== "body" && where !== "response") {
    const value = (where === "binding" ? binding : where === "query" ? input.query : input.path)[path!];
    return { found: [value ?? undefined].flat().map((one, i) => ({ at: Array.isArray(value) ? { [source]: i } : {}, value: one })), optional };
  }
  let found: Found[] = [{ at: {}, value: where === "body" ? input.body : response }];
  let walked = `${where}:`;
  for (const step of path!.split(/\.|(?=\[\])/).filter(Boolean)) {
    walked += `${step}.`;
    const list = walked;
    found = found.flatMap(({ at, value }) => step === "[]"
      ? Array.isArray(value) ? value.map((item, i) => ({ at: { ...at, [list]: i }, value: item })) : [{ at, value: undefined }]
      : [{ at, value: isObject(value) && Object.hasOwn(value, step) ? value[step] : undefined }]);
  }
  return { found, optional };
}

/** Whether a value names something. A number JSON has rounded may name something else. */
export const isId = (value: unknown): value is string | number =>
  (typeof value === "string" && value !== "") || (typeof value === "number" && !isInexact(value));

/** A rule named a value that is not there, so nothing can say whose data this is. */
export class MissingValue extends Error {}

/** Every value at `source`, as text. Throws {@link MissingValue} for one that has to be there and is not. */
export function readSource(source: Source, values: Values): string[] {
  const { found, optional } = valuesAt(source, values);
  return found.flatMap(({ value }) => {
    if (isId(value)) return [String(value)];
    if (optional && (value === undefined || value === null)) return [];
    throw new MissingValue(`There is no ${source}.`);
  });
}

/**
 * The IDs a rule reports. Values from the same entry of the same list go together, so an issue is
 * never paired with another issue's repository, and values from unrelated lists each go with all of
 * the other's. Where a list is empty or an optional value is absent, what the rest names is reported.
 */
export function subresourceIds(rule: Subresource, values: Values): string[] {
  let rows: { at: Found["at"]; fragments: { name: string; id: string }[] }[] = [{ at: {}, fragments: [] }];
  for (const [name, source] of Object.entries(rule)) {
    const { found, optional } = valuesAt(source, values);
    rows = rows.flatMap(row => {
      const joined = found.filter(({ at }) => Object.entries(at).every(([list, i]) => (row.at[list] ?? i) === i));
      if (joined.length === 0) return [row];
      return joined.map(({ at, value }) => {
        const both = { ...row.at, ...at };
        if (isId(value)) return { at: both, fragments: [...row.fragments, { name, id: String(value) }] };
        if (optional && (value === undefined || value === null)) return { at: both, fragments: row.fragments };
        throw new MissingValue(`There is no ${source}.`);
      });
    });
  }
  return [...new Set(rows.filter(({ fragments }) => fragments.length > 0).map(({ fragments }) => formatSubresourceId({ fragments })))];
}
