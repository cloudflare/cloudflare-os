import { Validator, type OutputUnit, type Schema } from "@cfworker/json-schema";
import type { Context, Input, MiddlewareHandler } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Content, Params, Spec, Wire } from "../generate/prepare.ts";
import { baseType, isJson, type JsonType } from "./media.ts";

export type { Schema };
type Target = "param" | "query" | "header" | "json" | "form";
/**
 * Where a value differs from the document. It names fields, and never quotes a value.
 * `expected` is what the document says of the rule, such as the limit.
 */
export type Issue = {
  target: Target | "body";
  at: string;
  rule: string;
  expected?: unknown;
};
type Mismatch = Omit<Issue, "target">;

/** Parameters as a client writes them. */
export type AsText<T> = { [K in keyof T]: AsValue<NonNullable<T[K]>> };
/** One that may be a value or a list may be sent as either. */
type AsValue<T> = T extends readonly unknown[] ? string[] : T extends string ? T : string;
/**
 * Form fields as a client sends them: files as they are, the rest as text or a typed part.
 * `Json` names those whose text is JSON, and so not the string their own type says.
 */
export type AsParts<T, Json = never> = {
  [K in keyof T]: K extends Json ? AsJson<NonNullable<T[K]>> : AsPart<NonNullable<T[K]>>;
};
type AsJson<T> = T extends readonly unknown[] ? (string | File)[] : string | File;
type AsPart<T> = T extends File | string
  ? T
  : T extends readonly (infer Item)[]
    ? AsPart<Item>[]
    : string | File;

/** A media type as the checks compare it: in lower case, without parameters. */
type Base<K> = K extends `${infer Type};${string}`
  ? Base<Type>
  : K extends `${infer Type},${string}`
    ? Base<Type>
    : K extends `${infer Type} `
      ? Base<Type>
      : Lowercase<K & string>;
type JsonOf<T> = {
  [K in keyof T]: Base<K> extends JsonType ? T[K] : never;
}[keyof T];
/** The JSON an operation answers with when it succeeds: `Answer<typeof getItem>`. */
export type Answer<O> = O extends { readonly answers?: infer A }
  ? {
      [S in keyof NonNullable<A>]: S extends `2${string}` ? JsonOf<NonNullable<A>[S]> : never;
    }[keyof NonNullable<A>]
  : never;

export interface Operation<M extends string, P extends string, I extends Input, A = unknown> {
  readonly method: M;
  readonly path: P;
  readonly operationId: string;
  /** Refuses a request that does not fit the document, and sets `c.req.valid(...)`. */
  readonly validate: MiddlewareHandler<any, P, I>;
  /** For `app.on(...route, ...middleware, handler)`. Nothing is served until then. */
  readonly route: readonly [M, P, MiddlewareHandler<any, P, I>];
  /**
   * Checks a JSON body without a request, such as one that was stored. Needs the
   * `contentType` it was sent with when the operation's JSON types differ in schema.
   */
  readonly checkJson: (body: unknown, contentType?: string) => Issue[];
  /** Only a type, for `Answer`: what the API answers, by status and media type. */
  readonly answers?: A;
}

/** Deeper than any real request, and far from where checking one overflows the stack. */
const MAX_DEPTH = 32;
/** A value with more parts than this is told one mismatch. */
const MAX_EXPLAINED = 1000;
/** A refusal names this many mismatches at most. */
const MAX_ISSUES = 20;
/** And this much of where one is: a caller chooses its keys, and every mismatch repeats them. */
const MAX_AT = 200;
/**
 * What JSON Schema cannot say of a value: how deep it is, and whether a number kept its
 * digits. Counts the value's parts on the way.
 */
function flaw(
  value: unknown,
  count: { parts: number },
  at = "",
  depth = 0,
): { at: string; rule: string } | undefined {
  // A mismatch repeats its whole path, so a part under long keys counts for more.
  count.parts += 1 + (at.length >> 8);
  if (Number.isNaN(value)) return { at, rule: "a number that rounds to a whole one" };
  if (
    typeof value === "number" &&
    (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)))
  )
    return { at, rule: "a number too large to keep exactly" };
  if (typeof value !== "object" || value === null || value instanceof File) return undefined;
  if (depth === MAX_DEPTH) return { at: "", rule: `nested more than ${MAX_DEPTH} levels deep` };
  for (const [key, inner] of Object.entries(value)) {
    const found = flaw(
      inner,
      count,
      `${at}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`,
      depth + 1,
    );
    if (found) return found;
  }
  return undefined;
}

/** An issue in words: `json/name: maxLength 5`. */
export const describe = ({ target, at, rule, expected }: Issue): string =>
  `${target}${at}: ${rule}${expected === undefined ? "" : ` ${JSON.stringify(expected)}`}`;

type Definitions = { [name: string]: Schema | boolean };
/** Checks values against schemas that share `$defs`. Each is compiled when first used. */
function checker($defs: Definitions) {
  const validators = { full: new Map<object, Validator>(), brief: new Map<object, Validator>() };
  const compiled = (schema: Schema, mode: "full" | "brief"): Validator => {
    const known = validators[mode].get(schema);
    if (known) return known;
    const made = new Validator({ ...schema, $defs } as Schema, "2020-12", mode === "brief");
    validators[mode].set(schema, made);
    return made;
  };
  return (target: Issue["target"], schema: Schema | boolean, value: unknown): Issue[] => {
    const count = { parts: 0 };
    const broken = flaw(value, count);
    if (broken) return [{ target, ...broken }];
    if (typeof schema === "boolean")
      return schema ? [] : [{ target, at: "", rule: "may not be set" }];
    // The validator reports every mismatch or stops at the first, with nothing between.
    // Reporting all of them would let a large body decide how much a refusal costs.
    for (const mode of ["full", "brief"] as const) {
      if (mode === "full" && count.parts > MAX_EXPLAINED) continue;
      try {
        const { valid, errors } = compiled(schema, mode).validate(value);
        if (valid) return [];
        const most = mode === "full" ? MAX_ISSUES : 1;
        return explain(errors, schema, $defs, most).map((issue) => ({ target, ...issue }));
      } catch (error) {
        // It passes mismatches on as arguments, and a hundred thousand overflow the
        // stack. A small value gets there too, when each part has many alternatives.
        if (!(error instanceof RangeError)) throw error;
      }
    }
    return [{ target, at: "", rule: "has too many parts to check" }];
  };
}

const UNKNOWN = "unknown field";
const QUOTED = new Set([
  "type",
  "enum",
  "const",
  "pattern",
  "multipleOf",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "minLength",
  "maxLength",
  "minItems",
  "maxItems",
  "minProperties",
  "maxProperties",
]);
/** What a schema holds at a validator's location, which goes on through each `$ref`. */
const saidAt = (location: string, schema: Schema, $defs: Definitions): unknown =>
  location
    .split("/")
    .slice(1)
    .reduce((at: any, key) => {
      const inner = at?.[key.replaceAll("~1", "/").replaceAll("~0", "~")];
      return key === "$ref" && typeof inner === "string"
        ? $defs[inner.slice("#/$defs/".length)]
        : inner;
    }, schema);
/** The validator reports a mismatch once for each schema around it. This keeps the one that says why. */
function explain(
  errors: OutputUnit[],
  schema: Schema,
  $defs: Definitions,
  most: number,
): Mismatch[] {
  // A mismatch comes right before those within it, so the last one kept is the
  // only one to compare with: comparing them all is quadratic in the value's size.
  const inner: OutputUnit[] = [];
  let before: OutputUnit | undefined;
  for (let error of errors) {
    if (error.keyword === "false") {
      // A field no schema allows is reported right after the keyword that refused it.
      const { keyword, keywordLocation } = before ?? error;
      error = {
        ...error,
        keyword: keyword === "properties" ? "may not be set" : UNKNOWN,
        keywordLocation: `${keywordLocation}/false`,
      };
    }
    before = error;
    const last = inner.at(-1);
    if (last && error.keywordLocation.startsWith(`${last.keywordLocation}/`)) {
      // Of a list of alternatives that all failed, no one failure is the reason.
      if (last.keyword === "anyOf" || last.keyword === "oneOf") continue;
      inner.pop();
    }
    inner.push(error);
  }
  // A schema that failed does not say which fields it knew, so a field only
  // counts as unknown when nothing else, and nothing further in, is wrong.
  const known = inner.filter(({ keyword }) => keyword !== UNKNOWN);
  const depth = (one: OutputUnit) => one.instanceLocation.split("/").length;
  const deepest =
    known.length > 0 || most === 1 ? 0 : inner.reduce((most, one) => Math.max(most, depth(one)), 0);
  const found = new Map<string, Mismatch>();
  // Told to stop at the first mismatch, the validator still says more: every
  // unknown field, and a tuple's later rules for the item that failed.
  const told =
    most === 1
      ? inner.slice(0, 1)
      : known.length > 0
        ? known
        : inner.filter((one) => depth(one) === deepest);
  for (const { instanceLocation, keyword, keywordLocation, error } of told) {
    if (found.size === most) break;
    // The name is the document's, never the caller's.
    const missing = keyword === "required" ? /"(.*)"/.exec(error)?.[1] : undefined;
    const full = instanceLocation.slice(1) + (missing === undefined ? "" : `/${missing}`);
    const at = full.length > MAX_AT ? `${full.slice(0, MAX_AT)}...` : full;
    const same = `${at}\n${keyword}`;
    if (!found.has(same))
      found.set(same, {
        at,
        rule: keyword,
        ...(QUOTED.has(keyword) && { expected: saidAt(keywordLocation, schema, $defs) }),
      });
  }
  return [...found.values()];
}

const NUMBER = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/;
/** A header's list may have spaces and tabs around its commas, as `Headers` itself writes it. */
function headerItems(text: string): string[] {
  const isPad = (one: string | undefined) => one === " " || one === "\t";
  return text.split(",").map((one) => {
    let [start, end] = [0, one.length];
    while (isPad(one[start])) start++;
    while (end > start && isPad(one[end - 1])) end--;
    return one.slice(start, end);
  });
}
/** The value the text stands for, or the text itself, which the schema then refuses. */
function read(text: string, { types }: Wire): unknown {
  if (types.includes("string") || types.length === 0) return text;
  if (types.includes("boolean") && (text === "true" || text === "false")) return text === "true";
  const number = Number(text);
  if (
    !NUMBER.test(text) ||
    !Number.isFinite(number) ||
    (Number.isInteger(number) && !Number.isSafeInteger(number)) ||
    rounded(text, number)
  )
    return text;
  return types.includes("number") || types.includes("integer") ? number : text;
}
/** Whether a number came out whole only by rounding. `1.0` and `1.5e1` are whole as written. */
function rounded(text: string, number: number): boolean {
  if (!Number.isInteger(number)) return false;
  const [, whole = "", part = "", power = "0"] = /^-?(\d+)(?:\.(\d+))?(?:e(.+))?$/i.exec(text)!;
  const digits = whole + part;
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  return end > 0 && end > whole.length + Number(power);
}
/** What a number needs to be rounded to a whole one: 16 characters, or a negative power. */
const MAY_ROUND = /\d[\d.]{15}|\de-/i;
/**
 * `JSON.parse`, with `NaN` for a number that it would round to a whole one, which
 * `flaw` then refuses. Only a reviver sees the text of a number, and it makes
 * parsing several times slower, so it runs only on text that may need it.
 */
const parseJson = (text: string): unknown =>
  MAY_ROUND.test(text)
    ? JSON.parse(text, (_key, value: unknown, context?: { source: string }) =>
        typeof value === "number" && rounded(context!.source, value) ? NaN : value,
      )
    : JSON.parse(text);
const fits = (type: string, pattern: string) =>
  pattern.split(",").some((one) => {
    const [main, sub] = baseType(one).split("/");
    return (
      (main === "*" || main === type.split("/")[0]) && (sub === "*" || sub === type.split("/")[1])
    );
  });

type Contents = { [mediaType: string]: Content };
/** The most specific type wins, in whatever order the document lists them. */
const typeFor = (contents: Contents, type: string): string | undefined =>
  [type, `${type.split("/")[0]}/*`, "*/*"].find((one) => Object.hasOwn(contents, one));
/**
 * The items of a list sent in a query as one value. Beside a plain comma, `%2C`
 * belongs to an item. Without one a client may mean either, as `URLSearchParams`
 * encodes every comma, so then there are none.
 */
function itemsIn(query: string, name: string, text: string): string[] | undefined {
  const pair = query.split("&").find((one) => new URLSearchParams(one).has(name)) ?? "";
  const sent = pair.split("=").slice(1).join("=");
  return sent.includes(",")
    ? sent.split(",").map((item) => new URLSearchParams(`item=${item}`).get("item")!)
    : text.includes(",")
      ? undefined
      : [text];
}
const wrongType = (types: string[]): Issue => ({
  target: "body",
  at: "",
  rule: `content-type must be ${types.join(" or ")}`,
});

/** On Workers, a POST that was sent without a body still has a stream, with nothing in it. */
const hasBody = (c: Context) => c.req.raw.body !== null && c.req.header("content-length") !== "0";

export function operation<M extends string, P extends string, I extends Input, A = unknown>(
  given: Spec,
  $defs: Definitions,
): Operation<M, P, I, A> {
  const spec = given as Spec & { method: M; path: P };
  const check = checker($defs);

  function parameters(
    target: "param" | "query" | "header",
    { schema, fields }: Params,
    get: (name: string) => string[],
    search?: string,
  ) {
    const issues: Issue[] = [];
    const value: { [name: string]: unknown } = {};
    for (const [name, { wire }] of Object.entries(fields)) {
      const sent = get(name);
      if (sent.length === 0) continue;
      if (sent.length > 1 && (!wire.list || wire.csv))
        issues.push({ target, at: `/${name}`, rule: "sent more than once" });
      const text = sent[0]!;
      let texts = sent;
      if (wire.csv) {
        const items = search === undefined ? headerItems(text) : itemsIn(search, name, text);
        if (!items && !wire.commaFree)
          issues.push({
            target,
            at: `/${name}`,
            rule: "encoded commas may part items or be in one",
          });
        texts = items ?? text.split(",");
      }
      value[name] = wire.list ? texts.map((one) => read(one, wire)) : read(text, wire);
    }
    return { value, issues: [...issues, ...check(target, schema, value)] };
  }

  async function form(
    type: string,
    bytes: ArrayBuffer,
    header: string,
    { schema, parts = {}, rest }: Content,
  ) {
    const issues: Issue[] = [];
    let sent: FormData;
    try {
      sent = await new Response(bytes, { headers: { "content-type": header } }).formData();
    } catch {
      return {
        value: undefined,
        issues: [{ target: "body" as const, at: "", rule: `not ${type}` }],
      };
    }
    const value: { [name: string]: unknown } = Object.create(null);
    const shown: { [name: string]: unknown } = Object.create(null);
    // Grouped in one pass: `getAll` goes through the whole form for each name.
    for (const [name, entries] of Map.groupBy(sent, ([name]) => name)) {
      const all = entries.map(([, part]) => part);
      const wire = Object.hasOwn(parts, name) ? parts[name]! : rest;
      const fault = (rule: string) => {
        if (issues.length < MAX_ISSUES) issues.push({ target: "form", at: `/${name}`, rule });
      };
      if (wire && !wire.list && all.length > 1) fault("sent more than once");
      const values = await Promise.all(
        all.map(async (part) => {
          if (!wire) return part;
          if (
            wire.contentType &&
            typeof part !== "string" &&
            !fits(baseType(part.type), wire.contentType)
          )
            fault("contentType");
          if (wire.file) return typeof part === "string" ? (fault("not a file"), part) : part;
          const text = typeof part === "string" ? part : await part.text();
          if (!wire.json) return read(text, wire);
          try {
            return parseJson(text);
          } catch {
            return (fault("not JSON"), text);
          }
        }),
      );
      const view = values.map((one) => (one instanceof File ? "" : one));
      const many = wire ? wire.list === true : all.length > 1;
      value[name] = many ? values : values[0];
      shown[name] = many ? view : view[0];
    }
    return {
      value: { ...value },
      issues: [
        ...issues,
        ...(issues.length === 0 && schema !== undefined ? check("form", schema, { ...shown }) : []),
      ],
    };
  }

  const refuse = (status: 400 | 415, found: Issue[]): never => {
    const issues = found.slice(0, MAX_ISSUES);
    throw new HTTPException(status, { message: issues.map(describe).join("\n"), cause: issues });
  };

  async function body(c: Context): Promise<Issue[]> {
    const { required, contents } = spec.body!;
    const header = c.req.header("content-type") ?? "";
    const type = baseType(header);
    const set = (target: "json" | "form", value: unknown) =>
      c.req.addValidatedData(target, value as {});
    // A type may be named without a body. One that is left unread has to be missed here, except
    // that a server cannot tell an empty file from no body: both arrive with a length of 0.
    if (c.req.raw.body === null ? required || header === "" : header === "" && !hasBody(c))
      return required ? [{ target: "body", at: "", rule: "required" }] : [];
    const named = typeFor(contents, type);
    if (named === undefined) return refuse(415, [wrongType(Object.keys(contents))]);
    const content = contents[named]!;
    // Left unread, so a handler can stream it. That goes by the document, as the types do:
    // JSON sent where it only says `*/*` is bytes like any other.
    if (!isJson(named) && !content.parts) return [];
    // Read as bytes first: Hono keeps those, and `c.req.arrayBuffer()` then
    // still gives a handler exactly what was sent rather than a copy of it.
    const bytes = await c.req.arrayBuffer();
    if (bytes.byteLength === 0 && !required) return [];
    if (content.parts) {
      const { value, issues } = await form(type, bytes, header, content);
      set("form", value);
      return issues;
    }
    let value: unknown;
    try {
      value = parseJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    } catch {
      return [{ target: "json", at: "", rule: "not JSON" }];
    }
    set("json", value);
    return check("json", content.schema ?? true, value);
  }

  const validate = (async (c: Context, next) => {
    const issues: Issue[] = [];
    const url = new URL(c.req.url);
    const gets = {
      param: (name: string) => [c.req.param(name)].filter((value) => value !== undefined),
      query: (name: string) => url.searchParams.getAll(name),
      header: (name: string) => [c.req.header(name)].filter((value) => value !== undefined),
    };
    for (const target of ["param", "query", "header"] as const) {
      const own = spec[target];
      if (!own) continue;
      const found = parameters(
        target,
        own,
        gets[target],
        target === "query" ? url.search.slice(1) : undefined,
      );
      c.req.addValidatedData(target, found.value);
      issues.push(...found.issues);
    }
    if (spec.strict) {
      const known = spec.query?.fields ?? {};
      for (const name of new Set(url.searchParams.keys()))
        // A key is let through but not handed on: checking it is up to the app.
        if (!Object.hasOwn(known, name) && !spec.queryKeys?.includes(name))
          issues.push({ target: "query", at: `/${name}`, rule: "unknown parameter" });
      if (!spec.body && hasBody(c)) issues.push({ target: "body", at: "", rule: "takes no body" });
    }
    if (issues.length === 0 && spec.body) issues.push(...(await body(c)));
    if (issues.length > 0) refuse(400, issues);
    await next();
  }) as MiddlewareHandler<any, P, I>;

  function checkJson(value: unknown, contentType?: string): Issue[] {
    const contents = spec.body?.contents ?? {};
    const types = Object.keys(contents).filter(isJson);
    let content: Content | undefined = contents[types[0] ?? ""];
    if (contentType !== undefined) {
      const type = baseType(contentType);
      const named = typeFor(contents, type);
      if (named === undefined) return [wrongType(Object.keys(contents))];
      content = contents[named];
      if (!isJson(type)) content = undefined;
    } else if (new Set(types.map((type) => JSON.stringify(contents[type]))).size > 1)
      // Picking one would check the body against a schema it was not sent under.
      return [wrongType(types)];
    if (!content) return [{ target: "json", at: "", rule: "takes no JSON" }];
    return check("json", content.schema ?? true, value);
  }

  return {
    method: spec.method,
    path: spec.path,
    operationId: spec.operationId,
    validate,
    route: [spec.method, spec.path, validate],
    checkJson,
  };
}
