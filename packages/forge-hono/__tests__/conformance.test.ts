import { Hono } from "hono";
import { hc } from "hono/client";
import { expect, test, vi } from "vitest";
import { document } from "../generate/document.ts";
import { generate } from "../generate/index.ts";
import { prepare, type Given } from "../generate/prepare.ts";
import {
  operation,
  type Answer,
  type AsParts,
  type AsText,
  type Operation,
} from "../src/runtime.ts";

type Node = { [key: string]: any };
const text = { type: "string" };
const binary = { type: "string", format: "binary" };
const object = (properties: object, more: object = {}) => ({ type: "object", properties, ...more });
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const FORM = "multipart/form-data";
const URLENCODED = "application/x-www-form-urlencoded";

type Options = { openapi?: string; strict?: boolean; schemas?: Node; required?: boolean };
const source = (content: Node, { openapi = "3.1.0", schemas = {}, required = true }: Options) => ({
  openapi,
  info: { title: "t", version: "1" },
  components: { schemas },
  paths: {
    "/p": { post: { operationId: "p", requestBody: { required, content }, responses: {} } },
  },
});
function taking(content: Node, options: Options = {}) {
  const { strict = true } = options;
  const doc = document(source(content, options), { operations: { p: "p" }, strict });
  const { operations, schemas } = prepare(doc["x-hono"] as Given);
  return operation(operations["POST /p"]!.spec, schemas);
}
const json = (schema: unknown, options?: Options) =>
  taking({ "application/json": { schema } }, options);

async function send(op: Operation<string, string, any>, init: RequestInit) {
  const app = new Hono().on(op.method, op.path, op.validate, (c) => c.text("accepted"));
  const answer = await app.request("/p", { method: "POST", ...init });
  return `${answer.status} ${await answer.text()}`;
}
const typed = (type: string, body?: string) => ({ headers: { "content-type": type }, body });
/** What a request with this JSON gets, having seen `checkJson` say the same. */
async function sendJson(op: Operation<string, string, any>, value: unknown) {
  const answer = await send(op, typed("application/json", JSON.stringify(value)));
  expect(op.checkJson(value, "application/json").length === 0).toBe(answer === "200 accepted");
  return answer;
}

test.each<[string, string, unknown]>([
  ["a text limit", "text/plain", { ...text, maxLength: 3 }],
  ["another encoding", "application/xml", object({ a: text })],
  ["a range that takes JSON too", "*/*", object({ a: text })],
  ["a limit on bytes", "application/octet-stream", { ...binary, maxLength: 3 }],
  ["no body at all", "text/plain", false],
  ["a type text cannot have", "text/plain", { type: "object" }],
  ["a type that only starts like JSON", "application/json-seq", object({ a: text })],
])("a body whose schema would go unchecked is not generated: %s", (_name, type, schema) => {
  expect(() => taking({ [type]: { schema } })).toThrow("only JSON and forms are checked");
});
test.each<[string, unknown]>([
  ["no schema", undefined],
  ["a file", binary],
  ["a named file", ref("File")],
  ["any text", { ...text, description: "d", example: "e" }],
])("a body any bytes fit is left unread: %s", async (_name, schema) => {
  const op = taking({ "text/plain": { schema } }, { schemas: { File: binary } });
  expect(await send(op, typed("text/plain", "abcdef"))).toBe("200 accepted");
});

test("a schema of `false` refuses every body, and `true` none", async () => {
  expect(await sendJson(json(false), { a: 1 })).toBe("400 json: may not be set");
  expect(await sendJson(json(true), { a: 1 })).toBe("200 accepted");
  const body = new FormData();
  body.append("a", "1");
  expect(await send(taking({ [FORM]: { schema: false } }), { body })).toMatch(/^400 /);
});

test("3.1 reads what is beside each `$ref` of a chain, 3.0 does not", async () => {
  const schemas = {
    Name: { ...text, pattern: "^a" },
    Short: { ...ref("Name"), maxLength: 3 },
    Alias: { ...ref("Short"), description: "d" },
  };
  for (const name of ["Short", "Alias"]) {
    const op = json(object({ n: ref(name) }), { schemas });
    expect(await sendJson(op, { n: "abc" })).toBe("200 accepted");
    expect(await sendJson(op, { n: "abcd" })).toBe("400 json/n: maxLength 3");
    expect(await sendJson(op, { n: "b" })).toBe('400 json/n: pattern "^a"');
    const old = json(object({ n: ref(name) }), { schemas, openapi: "3.0.3" });
    expect(await sendJson(old, { n: "abcd" })).toBe("200 accepted");
  }
});
test("`unevaluatedProperties` beside a `$ref` knows the fields behind it", async () => {
  const schemas = { Base: object({ a: text }) };
  for (const strict of [true, false]) {
    const op = json({ ...ref("Base"), unevaluatedProperties: false }, { schemas, strict });
    expect(await sendJson(op, { a: "a" })).toBe("200 accepted");
    expect(await sendJson(op, { a: "a", z: 1 })).toBe("400 json/z: unknown field");
  }
});
test("a field marked along a chain of `$ref`s is still the server's", async () => {
  const schemas = { Id: text, Own: { ...ref("Id"), readOnly: true } };
  const op = json(object({ id: ref("Own") }, { required: ["id"] }), { schemas });
  expect(await sendJson(op, {})).toBe("200 accepted");
  expect(await sendJson(op, { id: "i" })).toBe("400 json/id: may not be set");
});
test("a chain without an end is refused", () => {
  const schemas = { A: ref("B"), B: { ...ref("A"), maxLength: 1 } };
  expect(() => json(ref("A"), { schemas })).toThrow("cannot be followed");
});
test("a list behind a `$ref` with a limit beside it still reads its items", async () => {
  const schemas = { Ids: { type: "array", items: { type: "integer" } } };
  const schema = object({ ids: { ...ref("Ids"), maxItems: 2 } });
  const op = taking({ [URLENCODED]: { schema } }, { schemas });
  expect(await send(op, typed(URLENCODED, "ids=1&ids=2"))).toBe("200 accepted");
  expect(await send(op, typed(URLENCODED, "ids=1&ids=2&ids=3"))).toBe("400 form/ids: maxItems 2");
});

const named = object({ name: text });
const mailed = object({ email: text });
const both = "described in two places";
test("without strict, two closed parts are as the document wrote them", () => {
  const closed = [named, mailed].map((one) => ({ ...one, unevaluatedProperties: false }));
  const schema = { allOf: closed.map((c) => object({ c })) };
  expect(() => json(schema, { strict: false })).not.toThrow();
  expect(() => json(schema)).toThrow(both);
});
test.each<[string, unknown]>([
  ["a field", { allOf: [object({ c: named }), object({ c: mailed })] }],
  ["a field beside an allOf", { ...object({ c: named }), allOf: [object({ c: mailed })] }],
  ["a field beside alternatives", { ...object({ c: named }), oneOf: [object({ c: mailed })] }],
  ["a field beside a $ref", { ...object({ c: mailed }), ...ref("Named") }],
  ["a field one part does not describe", { allOf: [ref("Named"), object({ c: {} })] }],
  [
    "the items of a list",
    {
      allOf: [named, mailed].map((items) => object({ c: { type: "array", items } })),
    },
  ],
  ["a map", { allOf: [object({ c: named }), { type: "object", additionalProperties: mailed }] }],
  ["deeper down", object({ d: { allOf: [object({ c: named }), object({ c: mailed })] } })],
  ["in a definition", object({ d: ref("Split") })],
])("strict mode does not generate what it would seal apart: %s", async (_name, schema) => {
  const schemas = {
    Named: object({ c: named }),
    Split: { allOf: [object({ c: named }), object({ c: mailed })] },
  };
  expect(() => json(schema, { schemas })).toThrow(both);
  expect(() => json(schema, { schemas, strict: false })).not.toThrow();
});
test.each<[string, unknown, unknown]>([
  [
    "the same schema twice",
    { allOf: [object({ c: named }), object({ c: named })] },
    { c: { name: "n" } },
  ],
  ["a scalar", { allOf: [object({ c: text }), object({ c: { minLength: 1 } })] }, { c: "c" }],
  [
    "a scalar or null",
    { allOf: [object({ c: { anyOf: [text, { type: "null" }] } }), object({ c: {} })] },
    { c: null },
  ],
  [
    "different fields",
    { allOf: [object({ c: named }), object({ d: mailed })] },
    { c: { name: "n" } },
  ],
  ["alternatives", { oneOf: [object({ c: named }), object({ c: mailed })] }, { c: { email: "e" } }],
  ["a union whose member names it", ref("Pet"), undefined],
])("strict mode still takes %s", async (_name, schema, value) => {
  const Cat = { allOf: [ref("Pet"), object({ c: named })] };
  const op = json(schema, { schemas: { Pet: { oneOf: [ref("Cat")] }, Cat } });
  if (value !== undefined) expect(await sendJson(op, value)).toBe("200 accepted");
});

test("3.0's `nullable` adds null to a type, and nothing else gives way", async () => {
  const fields = {
    plain: { ...text, nullable: true },
    listed: { ...text, nullable: true, enum: ["a"] },
    withNull: { ...text, nullable: true, enum: ["a", null] },
    limited: { ...text, nullable: true, allOf: [{ type: "string" }] },
    untyped: { nullable: true, enum: ["a"] },
  };
  const op = json(object(fields), { openapi: "3.0.3" });
  const takes = async (name: string, value: unknown) =>
    (await sendJson(op, { [name]: value })) === "200 accepted";
  for (const name of Object.keys(fields)) expect(await takes(name, "a"), name).toBe(true);
  expect(await takes("plain", null)).toBe(true);
  expect(await takes("withNull", null)).toBe(true);
  for (const name of ["listed", "limited", "untyped"])
    expect(await takes(name, null), name).toBe(false);
});

test.each<[string, object]>([
  ["a file", { ...binary, readOnly: true }],
  ["a list of files", { type: "array", items: binary, readOnly: true }],
  ["a named file", ref("Own")],
  ["a named list", { ...ref("Files"), readOnly: true }],
])("a strict form refuses %s only the server sets", async (_name, f) => {
  const schema = object({ f }, { required: ["f"] });
  const op = taking(
    { [FORM]: { schema } },
    { schemas: { Own: { ...binary, readOnly: true }, Files: { type: "array", items: binary } } },
  );
  const body = new FormData();
  body.append("other", "x");
  expect(await send(op, { body })).toBe("400 form/other: unknown field");
  const file = new FormData();
  file.append("f", new File(["x"], "f"));
  expect(await send(op, { body: file })).toBe("400 form/f: may not be set");
});
test("a limit on a form's file is not generated, as nothing checks it", () => {
  for (const f of [
    { ...binary, maxLength: 3 },
    { type: "array", items: { ...binary, maxLength: 3 } },
  ])
    expect(() => taking({ [FORM]: { schema: object({ f }) } })).toThrow(
      "limits what a file may hold",
    );
});

const list = { type: "array", items: { type: "integer" } };
test.each<[string, object, object]>([
  ["a list in one value", list, { explode: false }],
  ["another style", list, { style: "spaceDelimited" }],
  ["reserved characters", text, { allowReserved: true }],
  ["an object by field", object({ a: text }), { style: "form" }],
])("a form part in a style nothing reads is not generated: %s", (_name, a, encoding) => {
  const content = { [URLENCODED]: { schema: object({ a }), encoding: { a: encoding } } };
  expect(() => taking(content)).toThrow("encoded in a style");
});
test("a form part whose style is written out as the default is read", async () => {
  const encoding = { a: { style: "form", explode: true, allowReserved: false } };
  const op = taking({ [URLENCODED]: { schema: object({ a: list }), encoding } });
  expect(await send(op, typed(URLENCODED, "a=1&a=2"))).toBe("200 accepted");
});

test("types that differ only in parameters are not generated", () => {
  const schema = object({ a: text });
  for (const other of ["application/json; profile=books", "Application/JSON"])
    expect(() => taking({ "application/json": { schema }, [other]: { schema } })).toThrow(
      "differs from another type only in parameters",
    );
});
test("a key that names two types is not generated, as only one may be JSON", () => {
  const content = { "application/json, text/plain": { schema: object({ a: text }) } };
  expect(() => taking(content)).toThrow("names more than one type");
});
test("an exact type wins over a range, whatever its parameters and place", async () => {
  const schema = object({ a: text });
  const op = taking({ "*/*": {}, "application/json; charset=utf-8": { schema } });
  expect(await sendJson(op, { a: 1 })).toBe('400 json/a: type "string"');
});

test.each(["application/octet-stream", "application/json", "text/plain", undefined])(
  "a required body is missed though %s is named",
  async (type) => {
    const content = { "application/octet-stream": {}, "application/json": {} };
    const init = type === undefined ? {} : typed(type);
    expect(await send(taking(content), init)).toBe("400 body: required");
  },
);
test("a body of length 0, as a server gets one that was not sent, is no body", async () => {
  const empty = (type?: string) => ({
    headers: { "content-length": "0", ...(type && { "content-type": type }) },
    body: new Uint8Array(),
  });
  const doc = source({}, {}) as Node;
  delete doc.paths["/p"].post.requestBody;
  const { operations } = prepare(
    document(doc, { operations: { p: "p" }, strict: true })["x-hono"] as Given,
  );
  const none = operation(operations["POST /p"]!.spec, {});
  expect(await send(none, empty())).toBe("200 accepted");
  expect(await send(none, { body: "x" })).toBe("400 body: takes no body");
  const file = { "application/octet-stream": {} };
  expect(await send(taking(file, { required: false }), empty())).toBe("200 accepted");
  expect(await send(taking(file), empty())).toBe("400 body: required");
  // Here it may be an empty file, which the document allows.
  expect(await send(taking(file), empty("application/octet-stream"))).toBe("200 accepted");
});
test("an empty file is a body, and an optional one may be left out", async () => {
  const type = "application/octet-stream";
  expect(await send(taking({ [type]: {} }), typed(type, ""))).toBe("200 accepted");
  expect(await send(taking({ [type]: {} }, { required: false }), typed(type))).toBe("200 accepted");
});

test("a list sent as one value is typed as the client has to send it", async () => {
  const doc = source({}, {}) as Node;
  const ids = { type: "array", items: { type: "integer" } };
  doc.paths["/p"].post = {
    operationId: "p",
    responses: {},
    parameters: [
      { name: "csv", in: "query", explode: false, required: true, schema: ids },
      { name: "each", in: "query", schema: ids },
      { name: "x-ids", in: "header", schema: ids },
    ],
  };
  const printed = generate(doc, { operations: { p: "p" } })[0]!.content;
  expect(printed).toContain(
    'in: { query: AsText<{ csv: string; each?: (number)[] }>; header: AsText<{ "x-ids"?: string }> }',
  );
  expect(printed).toContain(
    'out: { query: { csv: (number)[]; each?: (number)[] }; header: { "x-ids"?: (number)[] } }',
  );
  type In = { query: { csv: string; each?: string[] }; header: { "x-ids"?: string } };
  type Out = { query: { csv: number[]; each?: number[] }; header: { "x-ids"?: number[] } };
  const { operations, schemas } = prepare(
    document(doc, { operations: { p: "p" } })["x-hono"] as Given,
  );
  const op = operation<"POST", "/p", { in: In; out: Out }>(operations["POST /p"]!.spec, schemas);
  const app = new Hono().post(op.path, op.validate, (c) =>
    c.json({ ...c.req.valid("query"), ...c.req.valid("header") }),
  );
  const client = hc<typeof app>("http://x", { fetch: app.request });
  const answer = await client.p.$post({
    query: { csv: "1,2", each: ["3", "4"] },
    header: { "x-ids": "5,6" },
  });
  expect(await answer.json()).toEqual({ csv: [1, 2], each: [3, 4], "x-ids": [5, 6] });
});

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <_T extends true>() => {};
/** The document with this operation, which has no body unless it says so. */
const posting = (post: Node, schemas: Node = {}, openapi?: string) => {
  const doc = source({}, { schemas, ...(openapi && { openapi }) }) as Node;
  doc.paths["/p"].post = { operationId: "p", responses: {}, ...post };
  return doc;
};
const query = (schema: unknown, more: object = {}) =>
  posting({ parameters: [{ name: "v", in: "query", schema, ...more }] });
const answering = (content: Node, schemas?: Node) =>
  posting({ responses: { 200: { description: "ok", content } } }, schemas);
const sendingTo = (content: Node, schemas?: Node) =>
  posting({ requestBody: { required: true, content } }, schemas);
/** Runs Forge too, as the types come from it. */
const printed = (doc: Node) => generate(doc, { operations: { p: "p" }, strict: true })[0]!.content;
const made = (doc: Node) =>
  prepare(document(doc, { operations: { p: "p" }, strict: true })["x-hono"] as Given);
/** What the handler gets for a query, or why it gets nothing. */
async function asked(doc: Node, search: string) {
  const { operations, schemas } = made(doc);
  const op = operation(operations["POST /p"]!.spec, schemas);
  const app = new Hono().on(op.method, op.path, op.validate, (c) =>
    c.json(c.req.valid("query" as never)),
  );
  const answer = await app.request(`/p?${search}`, { method: "POST" });
  return answer.ok ? ((await answer.json()) as Node).v : await answer.text();
}
const integer = { type: "integer" };

test.each([
  ["*/*", "application/*", "application/json"],
  ["application/json", "application/*", "*/*"],
])("the most specific type wins, listed as %s, %s, %s", async (...order) => {
  const schema = object({ a: text }, { required: ["a"] });
  const contents = order.map((type) => [type, type === "application/json" ? { schema } : {}]);
  const op = taking(Object.fromEntries(contents));
  expect(await sendJson(op, {})).toBe("400 json/a: required");
  // Only a range covers this one, and says nothing of what is in it.
  expect(await send(op, typed("application/x+json", "{}"))).toBe("200 accepted");
});

const Base = object({ id: { ...text, readOnly: true }, name: text });
test("a form may leave out what one part of an allOf leaves to the server", async () => {
  for (const schema of [
    { allOf: [Base, { required: ["id"] }] },
    { allOf: [{ allOf: [{ required: ["id"] }] }, Base] },
    { allOf: [Base, ref("Asks")] },
  ]) {
    const op = taking({ [FORM]: { schema } }, { schemas: { Asks: { required: ["id"] } } });
    const body = new FormData();
    body.append("name", "n");
    expect(await send(op, { body })).toBe("200 accepted");
    body.append("id", "i");
    expect(await send(op, { body })).toMatch(/^400 form\/id: /);
  }
});

test.each<[string, object]>([
  ["by reference", { allOf: [Base, ref("Needs")] }],
  ["in place", { allOf: [Base, object({ id: text }, { required: ["id"] })] }],
  ["beside it", { allOf: [ref("Base")], ...object({ id: text }, { required: ["id"] }) }],
  [
    "in an alternative",
    {
      allOf: [
        ref("Base"),
        {
          oneOf: [
            object({ name: text }, { required: ["id"] }),
            object({ x: text }, { required: ["x"] }),
          ],
        },
      ],
    },
  ],
  ["in an alternative behind a $ref", { allOf: [ref("Base"), ref("Choice")] }],
  ["behind a $ref", ref("Whole")],
  ["in three places", { allOf: [Base, object({ id: text })], required: ["id"] }],
])("a field one part leaves to the server and another asks for is refused, %s", (_name, schema) => {
  const schemas = {
    Base,
    Needs: object({ id: text }, { required: ["id"] }),
    Choice: {
      oneOf: [{ anyOf: [object({ name: text }, { required: ["id"] })] }, object({ x: text })],
    },
    Whole: { allOf: [Base, object({ id: text })], required: ["id"] },
  };
  for (const type of ["application/json", FORM])
    expect(() => made(sendingTo({ [type]: { schema } }, schemas))).toThrow(
      "requires id, which another part marks readOnly",
    );
});

test("JSON without a schema still has to be readable exactly", async () => {
  const op = taking({ "application/json": {} });
  const large = "400 json: a number too large to keep exactly";
  expect(await send(op, typed("application/json", "9007199254740993"))).toBe(large);
  expect(await sendJson(op, 2 ** 60)).toBe(large);
  expect(op.checkJson(2 ** 60)).toHaveLength(1);
  expect(await sendJson(op, { any: [1] })).toBe("200 accepted");
});

test.each<[string, object, string]>([
  ["a number or a word", { anyOf: [integer, { enum: ["auto"] }] }, "text or integer"],
  ["a flag or limited text", { type: ["boolean", "string"], maxLength: 3 }, "text or boolean"],
  ["a list of both", { type: "array", items: { enum: [1, "a"] } }, "text or number"],
  [
    "a number or a list of words",
    { anyOf: [integer, { type: "array", items: { enum: ["a"] } }] },
    "one value or a list",
  ],
  [
    "text or a list of words",
    { oneOf: [text, { type: "array", items: { enum: ["a"] } }] },
    "one value or a list",
  ],
])("text that could be read two ways is refused: %s", (_name, schema, why) => {
  expect(() => made(query(schema))).toThrow(why);
  expect(() => made(sendingTo({ [URLENCODED]: { schema: object({ v: schema }) } }))).toThrow(why);
});

test("a list that takes no single value, or fields that differ by alternative, are refused", () => {
  for (const item of [integer, text])
    for (const schema of [
      { anyOf: [item, { type: "array", items: item, minItems: 2 }] },
      { anyOf: [item, { type: "array", items: item }], minItems: 2 },
      { anyOf: [item, { allOf: [{ type: "array", items: item }, { minItems: 2 }] }] },
    ])
      expect(() => made(query(schema))).toThrow("one value or a list");
  const word = object({ v: { type: "string", enum: ["auto"] } });
  for (const parts of [
    [object({ v: integer }), word],
    [word, object({ v: integer })],
  ])
    expect(() => made(sendingTo({ [FORM]: { schema: { oneOf: parts } } }))).toThrow(
      "describes v in two ways",
    );
});

test("a form field described twice is read where both read it alike", async () => {
  for (const [a, b] of [
    [text, { minLength: 1 }],
    [text, { description: "d" }],
    [{ type: ["string", "null"] }, text],
    [integer, { type: "number" }],
    [{ type: ["integer", "string"] }, text],
  ]) {
    const schema = { allOf: [object({ v: a }), object({ v: b, toString: text })] };
    const body = new FormData();
    body.append("v", "1");
    body.append("toString", "t");
    expect(await send(taking({ [FORM]: { schema } }), { body })).toBe("200 accepted");
  }
  for (const other of [integer, text]) {
    const schema = { allOf: [object({ v: other }), object({ v: { type: "boolean" } })] };
    expect(() => taking({ [FORM]: { schema } })).toThrow("describes v in two ways");
  }
});

test("a form part that is an object or text is refused, unless it is sent as JSON", () => {
  const schema = object({ v: { anyOf: [object({ a: text }), text] } });
  expect(() => made(sendingTo({ [FORM]: { schema } }))).toThrow("text or object");
  const encoding = { v: { contentType: "application/json" } };
  expect(() => made(sendingTo({ [FORM]: { schema, encoding } }))).not.toThrow();
});

test("text with one reading that fits is still read", async () => {
  const words = { type: "string", enum: ["a", "b"] };
  for (const [schema, sent, value] of [
    [{ anyOf: [integer, text] }, "v=42", "42"],
    [{ allOf: [{ anyOf: [integer, text] }], description: "d" }, "v=42", "42"],
    [{ anyOf: [integer, { type: "boolean" }] }, "v=42", 42],
    [{ anyOf: [integer, { type: "boolean" }] }, "v=true", true],
    [{ oneOf: [words, { type: "array", items: { ...words, description: "d" } }] }, "v=a", ["a"]],
    [{ type: ["integer", "null"] }, "v=42", 42],
    [{ type: "array", items: integer, minItems: 2 }, "v=1&v=2", [1, 2]],
  ] as const)
    expect(await asked(query(schema), sent)).toEqual(value);
});

test("an encoded comma belongs to an item when a plain one parts them", async () => {
  const list = query({ type: "array", items: text, maxItems: 2 }, { explode: false });
  for (const [sent, items] of [
    ["v=red%2Cblue,green", ["red,blue", "green"]],
    ["x%76=1&%76=a+b,c%3Dd", "query/xv: unknown parameter"],
    ["%76=a+b%2C,c%3Dd=e", ["a b,", "c=d=e"]],
    ["v=a,b,c", "query/v: maxItems 2"],
    // All that `URLSearchParams` and Hono's client send: two items, or one with a comma.
    [
      String(new URLSearchParams({ v: "a,b" })),
      "query/v: encoded commas may part items or be in one",
    ],
    ["v=a", ["a"]],
    ["v", [""]],
  ] as const)
    expect(await asked(list, sent)).toEqual(items);
  const path = posting({});
  path.paths = {
    "/p/{v}": {
      post: {
        ...path.paths["/p"].post,
        parameters: [
          { name: "v", in: "path", required: true, schema: { type: "array", items: text } },
        ],
      },
    },
  };
  expect(() => made(path)).toThrow("is a list in a path");
});

test("Hono's client is only offered the types it can send", async () => {
  const a = { schema: object({ a: text }) };
  const input = (content: Node) => /in: (.*); out: /.exec(printed(sendingTo(content)))![1];
  expect(input({ "application/vnd.x+json": a })).toBe("{  }");
  expect(input({ [URLENCODED]: a })).toBe("{  }");
  expect(printed(sendingTo({ [URLENCODED]: a }))).toContain("out: { form: { a?: string } }");
  const b = { schema: object({ b: text }) };
  expect(input({ "application/json": a, "application/vnd.x+json": b })).toBe(
    "{ json?: { a?: string } }",
  );
  // How the README says to send the others.
  const op = taking({ [URLENCODED]: a });
  const app = new Hono().post("/p", op.validate, (c) => c.json(c.req.valid("form" as never)));
  const sent = await hc<typeof app>("http://x", { fetch: app.request }).p.$post(undefined, {
    init: { headers: { "content-type": URLENCODED }, body: new URLSearchParams({ a: "b" }) },
  });
  expect(await sent.json()).toEqual({ a: "b" });
});

test("a list in a form keeps its shape for Hono's client", async () => {
  type Form = { ids?: number[]; files: File[]; words: ("a" | "b")[]; parts: { a: 1 }[]; n: number };
  same<
    Eq<
      AsParts<Form>,
      {
        ids?: (string | File)[];
        files: File[];
        words: ("a" | "b")[];
        parts: (string | File)[];
        n: string | File;
      }
    >
  >();
  const { operations, schemas } = made(
    sendingTo({ [FORM]: { schema: object({ ids: { type: "array", items: integer } }) } }),
  );
  type Ids = { ids?: number[] };
  const op = operation<"POST", "/p", { in: { form: AsParts<Ids> }; out: { form: Ids } }>(
    operations["POST /p"]!.spec,
    schemas,
  );
  const app = new Hono().post(op.path, op.validate, (c) => c.json(c.req.valid("form")));
  const client = hc<typeof app>("http://x", { fetch: app.request });
  expect(await (await client.p.$post({ form: { ids: ["1", "2"] } })).json()).toEqual({
    ids: [1, 2],
  });
});

test("an answer may be what a request may not, as nothing checks it", () => {
  const a = { schema: object({ a: text }) };
  const both = answering({ "application/json": a, "application/x+json": { schema: text } });
  expect(printed(both)).toContain('"application/x+json": string');
  const unknown = answering({ "application/json": { schema: { ...text, unheard: 1 } } });
  expect(() => made(unknown)).not.toThrow();
});

test("an answer's type leaves out what only a client sends", () => {
  const secret = { ...text, writeOnly: true };
  const schemas = {
    Secret: secret,
    Alias: ref("Secret"),
    User: object(
      { name: text, pw: secret, pin: ref("Secret"), key: ref("Alias"), friend: ref("User") },
      { required: ["name", "pw", "pin", "key"] },
    ),
  };
  const content = { "application/json": { schema: ref("User") } };
  const doc = posting(
    {
      requestBody: { required: true, content },
      responses: { 200: { description: "ok", content } },
    },
    schemas,
  );
  const types = printed(doc);
  expect(types).toContain('{ "200": { "application/json": User } }');
  expect(types).toContain("export type User = { name: string; friend?: User };");
  expect(types).toContain("in: { json: UserInput }; out: { json: UserInput }");
  expect(types).toMatch(
    /UserInput = { name: string; pw: string; pin: \w+; key: \w+; friend\?: UserInput }/,
  );
  // Written in the operation, and in a response it shares.
  const inline = {
    description: "ok",
    content: { "application/json": { schema: object({ pw: secret, a: text }) } },
  };
  const own = posting({ responses: { 200: inline, 201: { $ref: "#/components/responses/R" } } });
  own.components.responses = { R: inline };
  expect(printed(own)).toContain(
    '{ "200": { "application/json": { a?: string } }; "201": { "application/json": { a?: string } } }',
  );
  const split = { allOf: [object({ pw: secret }), object({ pw: text }, { required: ["pw"] })] };
  const restated = answering({ "application/json": { schema: split } });
  expect(() => made(restated)).not.toThrow();
});

test("types and checks agree on which fields are marked", () => {
  for (const mark of ["readOnly", "writeOnly"]) {
    const marked = { ...text, [mark]: true };
    for (const [field, left] of [
      [{ allOf: [ref("Marked"), { description: "d" }] }, true],
      [{ allOf: [ref("Marked")], nullable: true }, true],
      [{ type: "array", items: marked }, false],
      [{ anyOf: [marked, integer] }, false],
    ] as const) {
      const content = {
        "application/json": { schema: object({ n: text, f: field }, { required: ["n", "f"] }) },
      };
      const doc = posting(
        {
          requestBody: { required: true, content },
          responses: { 200: { description: "ok", content } },
        },
        { Marked: marked },
        "3.0.3",
      );
      const source = printed(doc);
      const has = (type: RegExp) => type.exec(source)![1] !== undefined;
      expect(has(/in: \{ json: \{ n: string(; f: )?/)).toBe(!(left && mark === "readOnly"));
      expect(has(/"application\/json": \{ n: string(; f: )?/)).toBe(
        !(left && mark === "writeOnly"),
      );
      const { operations, schemas } = made(doc);
      const op = operation(operations["POST /p"]!.spec, schemas);
      expect(op.checkJson({ n: "n" })).toHaveLength(left && mark === "readOnly" ? 0 : 1);
    }
  }
});

test("a request's types keep their own form through a loop, under a free name", () => {
  const secret = { ...text, writeOnly: true };
  const A = object({ b: ref("B"), pw: secret }, { required: ["pw"] });
  const loop = printed(
    sendingTo({ "application/json": { schema: ref("A") } }, { A, B: object({ a: ref("A") }) }),
  );
  expect(loop).toContain("export type AInput = { b?: BInput; pw: string };");
  expect(loop).toContain("export type BInput = { a?: AInput };");
  const schema = object({ a: ref("User"), b: ref("UserInput") });
  const User = object({ pw: secret });
  const clash = printed(
    sendingTo({ "application/json": { schema } }, { User, UserInput: object({ name: text }) }),
  );
  expect(clash).toContain("json: { a?: UserInputInput; b?: UserInput }");
  const both = printed(
    sendingTo({ "application/json": { schema } }, { User, UserInput: object({ key: secret }) }),
  );
  expect(both).toContain("export type UserInputInput = { pw?: string };");
  expect(both).toContain("export type UserInputInputInput = { key?: string };");
});

test("fields are marked wherever the operation reaches them, and nowhere else", () => {
  const schema = object(
    { id: { ...text, readOnly: true }, name: text },
    { required: ["id", "name"] },
  );
  const doc = posting({ requestBody: { $ref: "#/components/requestBodies/R" } });
  doc.components.requestBodies = {
    R: { required: true, content: { "application/json": { schema } } },
  };
  // Nothing chosen uses it, so what it points to does not matter.
  doc.components.responses = {
    Unused: {
      description: "",
      content: { "application/json": { schema: object({ a: ref("Gone") }) } },
    },
  };
  expect(made(doc).operations["POST /p"]).toBeDefined();
  delete doc.components.responses;
  expect(printed(doc)).toContain("in: { json: { name: string } }");
  // A field may be named like the keyword.
  const Feature = object(
    {
      kind: text,
      properties: object({ a: { ...text, readOnly: true }, b: text }, { required: ["b"] }),
    },
    { required: ["properties"] },
  );
  for (const [given, schemas] of [
    [ref("properties"), { properties: Feature }],
    [Feature, {}],
  ] as const)
    expect(printed(sendingTo({ "application/json": { schema: given } }, schemas))).toMatch(
      /\{ kind\?: string; properties: \{ b: string \} \}/,
    );
});

const ambiguous = "query/v: encoded commas may part items or be in one";
const words = { enum: ["a", "b", "c"] };
const listOf = (items: unknown, more: object = {}) => ({ type: "array", items, ...more });
test.each<[string, object, Node?]>([
  ["numbers", listOf(integer)],
  ["numbers or null", listOf({ type: ["number", "null"] })],
  ["numbers, with limits on the list", listOf(integer, { minItems: 2, maxItems: 3 })],
  ["an enum", listOf({ type: "string", enum: ["1", "2", "3"] })],
  ["consts", listOf({ oneOf: [{ const: "1" }, { const: "2" }, { const: "3" }] })],
  ["an enum by $ref", listOf(ref("Word")), { Word: { enum: ["1", "2", "3"] } }],
  ["text that an allOf limits to an enum", listOf({ allOf: [text, { enum: ["1", "2", "3"] }] })],
  ["a list in an allOf", { allOf: [{ type: "array" }, { items: integer }] }],
  ["a list or null", { anyOf: [listOf(integer), { type: "null" }] }],
  ["a list or one word", { anyOf: [{ enum: ["1", "2", "3"] }, listOf({ enum: ["1", "2", "3"] })] }],
])("encoded commas part items that cannot have one: %s", async (_name, schema, schemas) => {
  const doc = query(schema, { explode: false });
  Object.assign(doc.components.schemas, schemas);
  const sent = await asked(doc, String(new URLSearchParams({ v: "1,2,3" })));
  expect(sent).toEqual(await asked(doc, "v=1,2,3"));
  expect(sent).toHaveLength(3);
});

test.each<[string, object]>([
  ["at least two", listOf(text, { minItems: 2 })],
  ["exactly three", listOf(text, { minItems: 3, maxItems: 3 })],
  ["a minimum in an allOf", { allOf: [listOf(text), { minItems: 2 }] }],
  ["one of its items", listOf(text, { contains: { const: "a" } })],
  ["whole values", listOf(text, { enum: [["a", "b", "c"]] })],
  ["not one value", listOf(text, { not: { maxItems: 1 } })],
  ["an enum with a comma in it", listOf({ enum: ["a", "b", "c", "a,b"] }, { minItems: 2 })],
  ["a number or any text", listOf({ anyOf: [integer, text] }, { minItems: 2 })],
  ["an item that is not described", { type: "array", minItems: 2 }],
  ["an alternative that does not say", { anyOf: [listOf(words), { type: "array", minItems: 2 }] }],
  ["first items of their own", listOf(words, { prefixItems: [text, text], minItems: 2 })],
  ["a pattern, which is not worked out", listOf({ type: "string", pattern: "^[a-z]$" })],
  ["short text", listOf({ type: "string", maxLength: 1 })],
])("encoded commas are refused where an item may have one: %s", async (_name, schema) => {
  const list = query(schema, { explode: false });
  expect(await asked(list, "v=a%2Cb%2Cc")).toContain(ambiguous);
  // What can be told apart is read as before, and then goes by the schema.
  expect(await asked(list, "v=a,b,c")).toEqual(["a", "b", "c"]);
});

test("a list with a minimum still reads plain and mixed commas", async () => {
  const list = query(listOf(text, { minItems: 2 }), { explode: false });
  expect(await asked(list, "v=a%2Cb,c")).toEqual(["a,b", "c"]);
  expect(await asked(list, "v=a,b%2Cc")).toEqual(["a", "b,c"]);
  expect(await asked(list, "v=a")).toBe("query/v: minItems 2");
  // Text that may stand for the whole list could have a comma where its items cannot.
  const either = listOf(integer, { type: ["array", "string"] });
  expect(() => made(query(either, { explode: false }))).toThrow("one value or a list");
});

test("a header is not percent-decoded, so there a comma only ever parts items", async () => {
  const doc = posting({
    parameters: [{ name: "x-v", in: "header", schema: { type: "array", items: text } }],
  });
  const { operations, schemas } = made(doc);
  const op = operation<"POST", "/p", any>(operations["POST /p"]!.spec, schemas);
  expect(await send(op, { headers: { "x-v": "a%2Cb,c" } })).toBe("200 accepted");
  expect(await send(op, { headers: { "x-v": "a,b" } })).toBe("200 accepted");
  doc.paths["/p"].post.parameters[0].schema = listOf(integer);
  const { wire } = made(doc).operations["POST /p"]!.spec.header!.fields["x-v"]!;
  expect(wire).toEqual({ types: ["integer"], list: true, csv: true });
});

test("Hono's client can send a list of free text with plain commas", async () => {
  const { operations, schemas } = made(query({ type: "array", items: text }, { explode: false }));
  const op = operation<
    "POST",
    "/p",
    { in: { query: { v: string } }; out: { query: { v: string[] } } }
  >(operations["POST /p"]!.spec, schemas);
  const app = new Hono().post("/p", op.validate, (c) => c.json(c.req.valid("query").v));
  class PlainCommas extends URLSearchParams {
    override toString = () => super.toString().replaceAll("%2C", ",");
  }
  const client = hc<typeof app>("http://localhost", {
    fetch: app.request,
    buildSearchParams: (sent) =>
      new PlainCommas(
        Object.entries(sent).flatMap(([name, value]) =>
          [value ?? []].flat().map((one) => [name, one]),
        ),
      ),
  });
  // One that is not set stays unsent, rather than sent as the word.
  const sent = { v: "a,b", unset: undefined };
  expect(await (await client.p.$post({ query: sent })).json()).toEqual(["a", "b"]);
});

const near = "1.0000000000000000001";
test.each([
  [near, false],
  [`-${near}`, false],
  ["4503599627370496.5", false],
  ["1e-400", false],
  ["10000000000000000001e-19", false],
  ["0.99999999999999999999", false],
  ["1.0", true],
  ["1.00000000000000000000", true],
  ["0.0000000000000000000", true],
  ["0e-5", true],
  ["1.5e1", true],
  ["150e-1", true],
  ["1000000000000000000e-18", true],
])("a whole number is what was sent, not what it was rounded to: %s", async (sent, whole) => {
  const schema = object({ n: integer });
  const json = await send(
    taking({ "application/json": { schema } }),
    typed("application/json", `{"n":${sent}}`),
  );
  expect(json).toBe(whole ? "200 accepted" : "400 json/n: a number that rounds to a whole one");
  // Also where nothing says that it has to be whole.
  const any = await send(taking({ "application/json": {} }), typed("application/json", sent));
  expect(any).toBe(whole ? "200 accepted" : "400 json: a number that rounds to a whole one");
  const part = new FormData();
  part.append("j", `{"n":${sent}}`);
  const form = await send(taking({ [FORM]: { schema: object({ j: schema }) } }), { body: part });
  expect(form).toBe(whole ? "200 accepted" : "400 form/j/n: a number that rounds to a whole one");
  const asText = await asked(query(integer), `v=${sent}`);
  expect(asText).toEqual(whole ? Number(sent) : 'query/v: type "integer"');
});

test("a fraction is read as JavaScript reads it", async () => {
  const op = taking({ "application/json": { schema: object({ n: { type: "number" } }) } });
  for (const n of ["0.1", "0.30000000000000004", "0.1234567890123456789", "1.5e-9"])
    expect(await send(op, typed("application/json", `{"n":${n}}`))).toBe("200 accepted");
  // Only numbers are looked at, not text that looks like one.
  expect(await sendJson(taking({ "application/json": {} }), { [near]: near })).toBe("200 accepted");
});

test("strict mode lets a declared query key through, and hands it to nobody", async () => {
  const doc = query(text);
  doc.components.securitySchemes = {
    key: { type: "apiKey", in: "query", name: "api_key" },
    other: { type: "apiKey", in: "query", name: "other_key" },
    sent: { type: "apiKey", in: "header", name: "x-key" },
    linked: { $ref: "#/components/securitySchemes/key" },
  };
  const unknown = (name: string) => `query/${name}: unknown parameter`;
  const post = doc.paths["/p"].post;
  for (const [all, own, sent, value] of [
    [[{ key: [] }], undefined, "v=a&api_key=s", "a"],
    [[{ linked: [] }], undefined, "v=a&api_key=s", "a"],
    [[{ sent: [] }, { sent: [], key: [] }], undefined, "v=a&api_key=s", "a"],
    [[{ key: [] }], [{ other: [] }], "v=a&other_key=s", "a"],
    [[{ key: [] }], [{ other: [] }], "v=a&api_key=s", unknown("api_key")],
    [[{ key: [] }], [], "v=a&api_key=s", unknown("api_key")],
    [[{ sent: [], gone: [] }], undefined, "v=a&x-key=s", unknown("x-key")],
    [undefined, undefined, "v=a&api_key=s", unknown("api_key")],
  ] as const) {
    doc.security = all;
    post.security = own;
    expect(await asked(doc, sent)).toEqual(value);
  }
  doc.security = [{ key: [] }];
  delete post.security;
  const { operations, schemas } = made(doc);
  const op = operation<"POST", "/p", any>(operations["POST /p"]!.spec, schemas);
  const app = new Hono().post("/p", op.validate, (c) => c.json(c.req.valid("query" as never)));
  const answer = await app.request("/p?v=a&api_key=s", { method: "POST" });
  expect(await answer.json()).toEqual({ v: "a" });
  // Nothing is written where nothing is to be let through.
  expect(operations["POST /p"]!.spec.queryKeys).toEqual(["api_key"]);
  const route = (given: Node, strict: boolean) =>
    prepare(document(given, { operations: { p: "p" }, strict })["x-hono"]).operations["POST /p"]!;
  expect(route(doc, false).spec).not.toHaveProperty("queryKeys");
  // Only strict mode has to know where a key goes.
  doc.components.securitySchemes.key = { $ref: "./common.json#/key" };
  expect(route(doc, false).spec).not.toHaveProperty("queryKeys");
  expect(() => route(doc, true)).toThrow("cannot be followed");
  expect(route(query(text), true).spec).not.toHaveProperty("queryKeys");
  // Whether a key was sent is the app's to check.
  expect((await app.request("/p?v=a", { method: "POST" })).status).toBe(200);
});

const image = { contentMediaType: "image/png" };
test.each<[string, object, object?]>([
  ["only a media type", image],
  ["text with a media type", { ...text, ...image }],
  ["a list of them", { type: "array", items: image }],
  ["one in an allOf", { allOf: [{ description: "d" }, image] }],
  ["a file or null", { anyOf: [binary, { type: "null" }] }],
  ["no schema, but an image's encoding", {}, { contentType: "image/png" }],
  ["no schema, but a PDF's encoding", {}, { contentType: "application/pdf" }],
  ["no schema, and text or an image", {}, { contentType: "text/csv, image/png" }],
])("a file that would arrive as text, or be typed as it, is refused: %s", (_name, file, said) => {
  const schema = object({ v: file });
  const encoding = said && { v: said };
  expect(() => made(sendingTo({ [FORM]: { schema, encoding } }))).toThrow("may have a file");
});

test("a part with a media type that is not a raw file is still read", () => {
  for (const [value, said] of [
    [{ ...text, ...image, contentEncoding: "base64" }, undefined],
    [{}, { contentType: "text/csv" }],
    [{}, { contentType: "application/xml; charset=utf-8" }],
    [{}, { contentType: "text/csv, image/svg+xml" }],
    [text, { contentType: "image/png" }],
    [object({ a: text }, image), undefined],
    [{}, { contentType: "application/json" }],
    [{ type: ["string", "null"], format: "binary" }, { contentType: "image/png" }],
  ] as const)
    expect(() =>
      made(sendingTo({ [FORM]: { schema: object({ v: value }), encoding: said && { v: said } } })),
    ).not.toThrow();
});

test("a form field that only a pattern describes has to be text", async () => {
  const form = (more: object) => () =>
    taking({ [URLENCODED]: { schema: { type: "object", ...more } } });
  for (const more of [
    { patternProperties: { "^n": integer } },
    { patternProperties: { "^n": { type: "array", items: text } } },
    { patternProperties: { "^n": text }, additionalProperties: integer },
    { allOf: [{ patternProperties: { "^n": integer } }] },
    { unevaluatedProperties: integer },
  ])
    expect(form(more), JSON.stringify(more)).toThrow("by a pattern, which is not read");
  const limit = { properties: { n: integer }, patternProperties: { "^n": { minimum: 2 } } };
  expect(form(limit)).toThrow("has `minimum` but no type");
  const sent = typed(URLENCODED, "n=3");
  for (const more of [
    { patternProperties: { "^n": text, "^x": false } },
    { patternProperties: { "^n": integer }, additionalProperties: integer },
    {
      properties: { n: integer },
      patternProperties: { "^n": { type: "integer", minimum: 2 } },
      additionalProperties: integer,
    },
    { properties: { n: integer }, if: { required: ["n"] }, else: { properties: { n: false } } },
  ])
    expect(await send(form(more)(), sent), JSON.stringify(more)).toBe("200 accepted");
});

test("an answer's type goes by the JSON types that are checked", () => {
  type Answered<T> = Answer<Operation<"GET", "/", object, { "200": T }>>;
  type A = { a: string };
  same<Eq<Answered<{ "application/json; charset=utf-8": A }>, A>>();
  same<Eq<Answered<{ "Application/JSON": A }>, A>>();
  same<Eq<Answered<{ "application/vnd.x+json ; v=1; w=2": A }>, A>>();
  same<Eq<Answered<{ "application/json": A; "application/notjson": unknown }>, A>>();
  same<Eq<Answered<{ "application/json, text/plain": A }>, A>>();
  same<Eq<Answered<{ "text/json": A }>, never>>();
});

const aSchema = { type: "object", properties: { n: ref("Gone"), k: ref("Kept") } };
test.each<[string, Node]>([
  ["an example of a body", { schema: object({ a: text }), example: aSchema }],
  ["named examples", { schema: object({ a: text }), examples: { one: { value: aSchema } } }],
  ["an example in a schema", { schema: object({ a: text }, { example: aSchema }) }],
  ["examples in a schema", { schema: object({ a: text }, { examples: [aSchema] }) }],
  ["a default", { schema: object({ a: { ...text, default: aSchema } }) }],
  ["an extension", { schema: object({ a: text }, { "x-sample": aSchema }) }],
  [
    "a value to choose",
    { schema: object({ a: { enum: ["v", aSchema], additionalProperties: true } }) },
  ],
])("what looks like a schema in data is left as it is: %s", async (_name, content) => {
  const doc = sendingTo({ "application/json": content }, { Kept: text });
  const given = document(doc, { operations: { p: "p" } });
  expect(given["x-hono"].schemas).toEqual({});
  // Forge gets it as it was written too, without the marks that only properties have.
  const forge = JSON.stringify(given.paths["/p"].post.requestBody);
  expect(forge).toContain(JSON.stringify(aSchema));
  expect(printed(doc)).toContain("export const p =");
  expect(await sendJson(taking({ "application/json": content }), { a: "v" })).toBe("200 accepted");
});
test("a field named like a keyword for data still holds a schema", async () => {
  const names = ["example", "examples", "default", "enum", "const"];
  for (const name of names) {
    const op = json(object({ [name]: ref("Count") }), { schemas: { Count: integer } });
    expect(await sendJson(op, { [name]: 1 })).toBe("200 accepted");
    expect(await sendJson(op, { [name]: "x" })).toBe(`400 json/${name}: type "integer"`);
  }
});

test.each(["constructor", "toString", "hasOwnProperty"])(
  "a schema may be named like what every object has: %s",
  async (name) => {
    const schemas = { [name]: object({ n: integer, inner: ref(name) }) };
    const op = json(ref(name), { schemas });
    expect(await sendJson(op, { n: 1, inner: { n: 2 } })).toBe("200 accepted");
    expect(await sendJson(op, { inner: { n: "x" } })).toBe('400 json/inner/n: type "integer"');
    expect(() => json(ref(name))).toThrow("points to nothing");
    const absent = sendingTo({ "application/json": { schema: object({ a: ref(name) }) } }, {});
    expect(() => document(absent, { operations: { p: "p" } })).toThrow("points to nothing");
    // Nor is it a field that the second part lists, which would refuse the mark.
    const marked = { properties: { [name]: { ...text, readOnly: true } } };
    const needed = object({ n: integer }, { required: [name] });
    expect(await sendJson(json({ allOf: [marked, needed] }), {})).toBe("200 accepted");
  },
);
test("a name that an object literal cannot hold is refused, and a value may mention it", () => {
  const proto = JSON.parse('{ "__proto__": { "type": "integer" } }') as Node;
  for (const doc of [
    sendingTo({ "application/json": { schema: ref("__proto__") } }, proto),
    sendingTo({ "application/json": { schema: { type: "object", properties: proto } } }),
    sendingTo({ [URLENCODED]: { schema: { type: "object", properties: proto } } }),
    posting({ parameters: [{ name: "__proto__", in: "query", schema: integer }] }),
  ])
    expect(() => printed(doc)).toThrow("`__proto__`, which cannot be written");
  const said = { enum: ["__proto__", '"__proto__":'] };
  expect(printed(sendingTo({ "application/json": { schema: said } }))).toContain("__proto__");
});

const READ = /not read by position|not told apart/;
const tuple = (prefixItems: unknown[], more: object = {}) => ({
  type: "array",
  prefixItems,
  items: false,
  ...more,
});
test.each<[string, Node]>([
  ["a number and a boolean", tuple([integer, { type: "boolean" }])],
  ["text and a number", tuple([text, integer])],
  ["numbers that more of anything may follow", { type: "array", prefixItems: [integer] }],
  ["text, then numbers", tuple([text], { items: integer })],
  ["text, then numbers by another part", { allOf: [tuple([text, integer])], type: "array" }],
  ["a tuple or text", { anyOf: [tuple([integer, { type: "boolean" }]), { type: "null" }] }],
  ["a word or a number", tuple([{ enum: ["auto", 1] }])],
  ["a file", tuple([binary])],
  ["words, or a number alone", { anyOf: [integer, tuple([{ enum: ["asc", "desc"] }])] }],
])(
  "a tuple that needs more than one reading is refused where items are read alike: %s",
  (_name, schema) => {
    expect(() => made(query(schema))).toThrow(READ);
    expect(() => made(query(schema, { explode: false }))).toThrow(READ);
    const form = { schema: object({ v: schema }) };
    expect(() => taking({ [FORM]: form })).toThrow(READ);
  },
);
test("a tuple with one reading is read, and so is any tuple that is JSON", async () => {
  const words = tuple([text, { enum: ["asc", "desc"] }]);
  for (const schema of [words, { type: "array", prefixItems: [text] }]) {
    expect(await asked(query(schema), "v=1&v=asc")).toEqual(["1", "asc"]);
    expect(await asked(query(schema, { explode: false }), "v=1,asc")).toEqual(["1", "asc"]);
  }
  expect(await asked(query(words), "v=1&v=up")).toMatch(/^query\/v\/1: enum/);
  const pair = tuple([integer, { type: ["number", "null"] }], { items: { type: "number" } });
  expect(await asked(query(pair, { explode: false }), "v=1,2.5")).toEqual([1, 2.5]);
  expect(await asked(query(pair), "v=1.5&v=2")).toBe('query/v/0: type "integer"');
  const mixed = tuple([integer, { type: "boolean" }]);
  expect(await sendJson(json(mixed), [3, true])).toBe("200 accepted");
  expect(await sendJson(json(mixed), [true, 3])).toMatch(/^400 /);
  const op = taking({
    [FORM]: { schema: object({ v: mixed }), encoding: { v: { contentType: "application/json" } } },
  });
  const body = new FormData();
  for (const item of ["3", "true"]) body.append("v", item);
  expect(await send(op, { body })).toBe("200 accepted");
});

const part = (schema: unknown, contentType: string) => () =>
  taking({ [FORM]: { schema: object({ v: schema }), encoding: { v: { contentType } } } });
test("a form part is not read by whichever of its types is listed first", async () => {
  const either = { anyOf: [object({ a: integer }), text] };
  for (const schema of [either, text, object({ a: integer }), listOf(either)])
    for (const types of ["application/json, text/plain", "text/plain,application/vnd.x+json"])
      expect(part(schema, types), types).toThrow("sent as JSON or as other text");
  for (const types of ["text/plain", "application/xml", "*/*"])
    expect(part(object({ a: integer }), types), types).toThrow("read only from a part declared as");
  const objectOrList = { anyOf: [object({ a: integer }), listOf(text)] };
  expect(() => taking({ [FORM]: { schema: object({ v: objectOrList }) } })).toThrow(READ);
  const some = object({ a: integer });
  const oneOrMore = taking({ [FORM]: { schema: object({ v: { anyOf: [some, listOf(some)] } }) } });
  const one = new FormData();
  one.append("v", '{"a":1}');
  expect(await send(oneOrMore, { body: one })).toBe("200 accepted");
  // JSON of any kind has one reading, and so has text. A file is handed over unread.
  for (const [schema, types, value, type] of [
    [either, "application/json, application/vnd.x+json", '{"a":1}', "application/vnd.x+json"],
    [text, "text/plain, text/csv", "a", "text/csv"],
    [text, "*/*", "a", "image/png"],
    [binary, "application/json, image/png", "{}", "application/json"],
  ] as const) {
    const body = new FormData();
    body.append("v", new File([value], "v", { type }));
    expect(await send(part(schema, types)(), { body }), types).toBe("200 accepted");
  }
});

test.each([
  ["application/json", true],
  ["Application/Vnd.X+JSON; v=1", true],
  ["model/gltf+json", false],
  ["text/x+json", false],
  ["text/json", false],
  ["application/json-seq", false],
  ["*/*", false],
  ["application/*", false],
])("types promise JSON only where a body is read as JSON: %s", async (type, read) => {
  const source = printed(sendingTo({ [type]: {} }));
  expect(/out: \{ json: /.test(source)).toBe(read);
  const op = taking({ [type]: {} });
  const app = new Hono().on(op.method, op.path, op.validate, (c) =>
    c.text(typeof c.req.valid("json" as never)),
  );
  const sent = type.endsWith("*") ? "application/json" : type;
  const answer = await app.request("/p", { method: "POST", ...typed(sent, "{}") });
  expect(await answer.text()).toBe(read ? "object" : "undefined");
  const content = { [type]: { schema: object({ a: text }) } };
  const answered = printed(posting({ responses: { 200: { description: "ok", content } } }));
  expect(answered).toContain(`${JSON.stringify(type)}: ${read ? "{ a?: string }" : "unknown"}`);
});
test("JSON is bytes like any other where the document only says any type", async () => {
  const op = taking({ "*/*": { schema: binary } });
  expect(await send(op, typed("application/json", "{ not JSON"))).toBe("200 accepted");
  expect(op.checkJson({ a: 1 }, "application/json")).toEqual([]);
});
test.each([
  ["application/json, text/plain", "{ a?: number }"],
  ["application/vnd.x+json, text/plain", "{ a?: number }"],
  ["text/plain, application/json", "unknown"],
  ["application/xml, application/x+json", "unknown"],
])("an answer listed under several types is typed by the first: %s", (type, said) => {
  const source = printed(answering({ [type]: { schema: object({ a: integer }) } }));
  expect(source).toContain(`${JSON.stringify(type)}: ${said} }`);
});
test("a list where a schema belongs is refused, as Forge does", () => {
  const schema = object({ a: { type: "array", items: [text, integer] } });
  const content = { "application/json": { schema } };
  const doc = posting({ responses: { 200: { description: "ok", content } } }, {});
  expect(() => printed(doc)).toThrow();
});
test("a comma in a quoted parameter does not name a second type", async () => {
  const encoding = { v: { contentType: String.raw`application/json; profile="a,b\",c"` } };
  const op = taking({ [FORM]: { schema: object({ v: object({ a: integer }) }), encoding } });
  const body = new FormData();
  body.append("v", '{"a":1}');
  expect(await send(op, { body })).toBe("200 accepted");
});
test("a null among the values is no object", async () => {
  expect(await asked(query({ enum: ["a", null] }), "v=a")).toBe("a");
  expect(await asked(query({ enum: [1, null] }), "v=1")).toBe(1);
  const listOrNull = { anyOf: [listOf(text), { const: null }] };
  expect(await asked(query(listOrNull), "v=a&v=b")).toEqual(["a", "b"]);
});
test("a value on its own is held to the first place of a tuple only", async () => {
  const word = { enum: ["a", "b"] };
  const schema = query({ anyOf: [word, tuple([word, { enum: ["c"] }])] });
  expect(await asked(schema, "v=a")).toEqual(["a"]);
  expect(await asked(schema, "v=a&v=c")).toEqual(["a", "c"]);
});

test("bytes inside JSON or a parameter are typed as the text they are", () => {
  const upload = object({ data: binary, name: text });
  const schemas = { Upload: upload };
  const content = (type: string) => ({ [type]: { schema: ref("Upload") } });
  const json = printed(
    posting(
      {
        parameters: [{ name: "v", in: "query", schema: binary }],
        requestBody: { required: true, content: content("application/json") },
        responses: { 200: { description: "ok", content: content("application/json") } },
      },
      schemas,
    ),
  );
  expect(json).toContain("export type Upload = { data?: string; name?: string }");
  expect(json).not.toMatch(/\bFile\b/);
  const both = printed(sendingTo({ ...content("application/json"), ...content(FORM) }, schemas));
  expect(both).toContain("json: Upload | undefined");
  expect(both).toContain("form: { data?: File; name?: string } | undefined");
});
test("a form's files are typed wherever its schema puts them", () => {
  const files = { type: "array", items: binary };
  for (const [schema, type] of [
    [object({ a: files }), "{ a?: (File)[] }"],
    [{ type: "object", additionalProperties: binary }, "{ [key: string]: File }"],
    [ref("Named"), "{ a?: File }"],
    [{ allOf: [ref("Named"), object({ b: text })] }, "({ a?: File }) & ({ b?: string })"],
    [{ oneOf: [ref("Named"), object({ b: text })] }, "({ a?: File }) | ({ b?: string })"],
    [object({ a: ref("Bytes") }), "{ a?: File }"],
  ] as const)
    expect(
      printed(sendingTo({ [FORM]: { schema } }, { Named: object({ a: binary }), Bytes: binary })),
    ).toContain(`form: ${type} }`);
});
test("a form without files keeps the name of its schema", () => {
  const source = printed(
    sendingTo({ [FORM]: { schema: ref("Note") } }, { Note: object({ a: text }) }),
  );
  expect(source).toContain("form: Note }");
});
test("a schema named File does not take the place of the built-in", () => {
  const schema = object({ data: binary, about: ref("File") });
  const encoding = { about: { contentType: "application/json" } };
  const source = printed(
    sendingTo({ [FORM]: { schema, encoding } }, { File: object({ id: text }) }),
  );
  expect(source).toContain("form: { data?: globalThis.File; about?: File }");
  expect(source).toContain("export type File = { id?: string }");
});
test.each(["Schema", "AsParts", "AsText", "PAnswers"])(
  "a schema named %s is refused, as the file has a type of that name",
  (name) => {
    const doc = sendingTo({ "application/json": { schema: ref(name) } }, { [name]: object({}) });
    expect(() => printed(doc)).toThrow(`The schema ${name} has the name of a type`);
  },
);
test("a list's items are read by all that is said of them", async () => {
  const schemas = { Ints: listOf(integer) };
  for (const schema of [
    { ...ref("Ints"), items: { minimum: 1 } },
    { allOf: [ref("Ints"), { items: { minimum: 1 } }] },
    { allOf: [{ items: { minimum: 1 } }, ref("Ints")] },
    { type: "array", items: { minimum: 1 }, anyOf: [ref("Ints")] },
  ]) {
    const inQuery = query(schema);
    inQuery.components = { schemas };
    expect(await asked(inQuery, "v=3&v=4"), JSON.stringify(schema)).toEqual([3, 4]);
    expect(await asked(inQuery, "v=3&v=0")).toBe("query/v/1: minimum 1");
    const form = taking({ [URLENCODED]: { schema: object({ v: schema }) } }, { schemas });
    expect(await send(form, typed(URLENCODED, "v=3&v=4"))).toBe("200 accepted");
    expect(await send(form, typed(URLENCODED, "v=3&v=0"))).toBe("400 form/v/1: minimum 1");
  }
  const mixed = { allOf: [listOf({ type: ["string", "integer"] }), listOf(integer)] };
  expect(() => made(query(mixed))).toThrow("may be text or integer");
});
test("a header's list may have spaces around its commas", async () => {
  const header = (items: Node, name: string) => {
    const { operations, schemas } = made(
      posting({ parameters: [{ name, in: "header", schema: listOf(items) }] }),
    );
    const op = operation(operations["POST /p"]!.spec, schemas);
    const app = new Hono().on(op.method, op.path, op.validate, (c) =>
      c.json(c.req.valid("header" as never)),
    );
    return async (headers: Headers) =>
      (await app.request("/p", { method: "POST", headers })).json();
  };
  const sent = new Headers();
  sent.append("x-ids", "1");
  sent.append("x-ids", "2");
  expect(await (await header(integer, "x-ids"))(sent)).toEqual({ "x-ids": [1, 2] });
  const words = await header(text, "x-words");
  expect(await words(new Headers({ "x-words": "a b \t,\t c,,d" }))).toEqual({
    "x-words": ["a b", "c", "", "d"],
  });
  // In a query a space is part of the item.
  expect(await asked(query(listOf(text), { explode: false }), "v=a,%20b")).toEqual(["a", " b"]);
});
test("a list of files is held to nothing that needs the files", async () => {
  const files = { type: "array", items: binary };
  const form = (schema: Node) => () => taking({ [FORM]: { schema: object({ v: schema }) } });
  for (const more of [
    { uniqueItems: true },
    { allOf: [{ uniqueItems: true }] },
    { contains: { maxLength: 1 } },
    { const: [] },
    // oxlint-disable-next-line unicorn/no-thenable -- A JSON Schema keyword.
    { if: { minItems: 2 }, then: { uniqueItems: true } },
  ])
    expect(form({ ...files, ...more }), JSON.stringify(more)).toThrow("on a list of files");
  const limited = { type: "array", items: { ...binary, maxLength: 3 } };
  expect(form(limited)).toThrow("limits what a file may hold");
  const body = new FormData();
  body.append("v", new File(["a"], "a"));
  const op = form({ ...files, uniqueItems: false, minItems: 2 })();
  expect(await send(op, { body })).toBe("400 form/v: minItems 2");
  body.append("v", new File(["b"], "b"));
  expect(await send(op, { body })).toBe("200 accepted");
});
test.each([
  ["a list of objects", listOf(object({ a: text }))],
  ["a list of objects by a part", { allOf: [listOf({}), listOf(object({ a: text }))] }],
  ["a list of lists", listOf(listOf(text))],
])("%s in a parameter is refused", (_name, schema) => {
  for (const where of ["query", "header"])
    expect(() => made(posting({ parameters: [{ name: "v", in: where, schema }] }))).toThrow(
      /is a list of (objects|lists)/,
    );
});
test("a form field may be named *", async () => {
  const read = async (schema: Node, body: string) => {
    const op = taking({ [URLENCODED]: { schema } });
    const app = new Hono().on(op.method, op.path, op.validate, (c) =>
      c.json(c.req.valid("form" as never)),
    );
    return (await app.request("/p", { method: "POST", ...typed(URLENCODED, body) })).json();
  };
  const open = object({ "*": integer }, { additionalProperties: true });
  expect(await read(open, "*=1&label=123")).toEqual({ "*": 1, label: "123" });
  const inPart = { type: "object", allOf: [{ additionalProperties: integer }] };
  expect(await read(inPart, "label=123")).toEqual({ label: 123 });
  const typedRest = object({ "*": text }, { additionalProperties: integer });
  expect(await read(typedRest, "*=1&label=123")).toEqual({ "*": "1", label: 123 });
});
test("a limit that text would not be held to needs a type", async () => {
  for (const schema of [
    { minimum: 1, maximum: 50 },
    { multipleOf: 2 },
    { minItems: 1 },
    { allOf: [{ maximum: 50 }] },
    { anyOf: [text, { maximum: 50 }] },
    { type: "array", items: { maximum: 50 } },
    { anyOf: [listOf(text), { maximum: 50 }] },
    { not: { minimum: 5 } },
  ]) {
    expect(() => made(query(schema)), JSON.stringify(schema)).toThrow("but no type");
    if (!("not" in schema))
      expect(() => taking({ [URLENCODED]: { schema: object({ v: schema }) } })).toThrow(
        "but no type",
      );
  }
  const limits = { minimum: 1, maximum: 50 };
  expect(await asked(query({ ...integer, ...limits }), "v=9999")).toBe("query/v: maximum 50");
  expect(await asked(query({ allOf: [integer, limits] }), "v=7")).toBe(7);
  expect(await asked(query({ maxLength: 3 }), "v=9999")).toBe("query/v: maxLength 3");
  // JSON says what its values are, so there the limit holds for a number alone.
  const body = json({ minimum: 1 });
  expect(body.checkJson("any")).toEqual([]);
  expect(body.checkJson(0)).toMatchObject([{ rule: "minimum" }]);
});
test("a pattern for names has to be one JavaScript can run", () => {
  expect(() => json({ type: "object", patternProperties: { "^(?i)x": text } })).toThrow(
    "patternProperties.^(?i)x: is not a pattern JavaScript can run",
  );
});

const people = json(listOf(object({ name: text, age: integer }, { required: ["name"] })));
const wrong = (length: number) => Array.from({ length }, () => ({ name: 1, age: "x" }));
test("a small body is told every mismatch, up to a limit", () => {
  expect(people.checkJson(wrong(3)).map(({ at, rule }) => `${at} ${rule}`)).toEqual([
    "/0/name type",
    "/0/age type",
    "/1/name type",
    "/1/age type",
    "/2/name type",
    "/2/age type",
  ]);
  expect(people.checkJson(wrong(50))).toHaveLength(20);
});
test("a large body is told its first mismatch, in time that grows with its size", async () => {
  expect(people.checkJson(wrong(2000))).toEqual([
    { target: "json", at: "/0/name", rule: "type", expected: "string" },
  ]);
  const late = [...wrong(0), ...Array.from({ length: 2000 }, () => ({ name: "a" })), { age: 1 }];
  expect(people.checkJson(late)).toMatchObject([{ at: "/2000/name", rule: "required" }]);
  // Comparing mismatches in pairs took 18 seconds for 8,000 of these.
  const start = performance.now();
  expect(people.checkJson(wrong(20_000))).toHaveLength(1);
  const fields = (length: number) => Object.fromEntries(Array.from({ length }, (_, i) => [i, 1]));
  const closed = json(object({ a: object({}) }));
  expect(closed.checkJson({ a: fields(20_000) })).toHaveLength(1);
  expect(performance.now() - start).toBeLessThan(2000);
  // More than the validator can hand on. It threw, which was answered with 500.
  const answer = await sendJson(closed, { a: fields(300_000) });
  expect(answer).toBe("400 json: has too many parts to check");
});
test("a small body with many alternatives is refused, not failed on", async () => {
  // Each item fails 20 alternatives in 8 ways: more mismatches than can be handed on.
  const names = Array.from({ length: 8 }, (_, i) => `n${i}`);
  const fields = Object.fromEntries(names.map((name) => [name, text]));
  const oneOf = Array.from({ length: 20 }, (_, i) =>
    object({ ...fields, kind: { const: i } }, { required: names }),
  );
  const op = json(object({ list: listOf({ oneOf }) }));
  const list = Array.from({ length: 990 }, () => ({}));
  expect(await sendJson(op, { list })).toBe("400 json/list/0: oneOf");
});
test("a long key is not repeated in full for each mismatch", () => {
  const op = json({ type: "object", additionalProperties: listOf(text) });
  const issues = op.checkJson({ ["k".repeat(100_000)]: Array(900).fill(1) });
  expect(issues).toMatchObject([{ rule: "type" }]);
  expect(issues[0]!.at).toBe(`/${"k".repeat(199)}...`);
});
test("unknown fields under a long key are not each told with it", () => {
  const op = json({ type: "object", additionalProperties: object({ x: text }) });
  // Splitting each path took gigabytes, which ended the process.
  const split = vi.spyOn(String.prototype, "split");
  const issues = op.checkJson({
    ["k".repeat(100_000)]: Object.fromEntries(Object.entries(Array(990).fill(1))),
  });
  const long = split.mock.contexts.filter((one) => String(one).length > 100_000).length;
  split.mockRestore();
  expect(issues).toMatchObject([{ rule: "unknown field" }]);
  expect(long).toBeLessThan(5);
});

test("a large tuple is told only what is wrong with it", () => {
  const op = json({ type: "array", prefixItems: [{ enum: ["asc"] }, text], items: integer });
  expect(op.checkJson([5, "name", ...Array(1000).fill(1)])).toMatchObject([
    { at: "/0", rule: "enum" },
  ]);
  const first = json({ type: "array", prefixItems: [object({ x: text })], items: integer });
  expect(first.checkJson([{ x: "1", junk: 1 }, ...Array(1000).fill(1)])).toMatchObject([
    { at: "/0/junk", rule: "unknown field" },
  ]);
});
test("no alternative is the reason, also where several allow nothing", () => {
  expect(json({ anyOf: [false, false, { enum: ["x", 1] }] }).checkJson("")).toMatchObject([
    { at: "", rule: "anyOf" },
  ]);
});
test("a list that text or JSON can be read into is still generated", async () => {
  const orList = { anyOf: [text, listOf(text)] };
  expect(await asked(query(listOf(orList)), "v=x&v=y")).toEqual(["x", "y"]);
  const ints = listOf(integer);
  const either = { anyOf: [integer, { allOf: [ints, { ...ints, maxItems: 4 }] }] };
  expect(await asked(query(either), "v=1&v=2")).toEqual([1, 2]);
  const form = (v: Node) => taking({ [FORM]: { schema: object({ v }) } }, { strict: false });
  const sent = (...parts: string[]) => {
    const body = new FormData();
    for (const part of parts) body.append("v", part);
    return { body };
  };
  const nested = form(listOf({ type: ["object", "array"] }));
  expect(await send(nested, sent('{"x":1}', "[1]"))).toBe("200 accepted");
  const some = form({ anyOf: [object({ t: text }, { required: ["t"] }), { minProperties: 1 }] });
  expect(await send(some, sent('{"x":1}'))).toBe("200 accepted");
});
test("a form with many wrong fields names a few of them", async () => {
  const body = Array.from({ length: 500 }, (_, i) => `f${i}=1`).join("&");
  const closed = taking({ [URLENCODED]: { schema: object({}) } });
  const answer = await send(closed, typed(URLENCODED, body));
  expect(answer.split("\n")).toHaveLength(20);
  const parts = { schema: object({ a: listOf(object({})) }) };
  // Without a limit this many could not be handed on, which was answered with 500.
  const repeated = "a=x&".repeat(200_000);
  const many = await send(taking({ [URLENCODED]: parts }), typed(URLENCODED, repeated));
  expect(many.split("\n")).toHaveLength(20);
});

test("a schema is found by its name however a `$ref` encodes it", async () => {
  const Book = object({ title: text }, { required: ["title"] });
  for (const [name, encoded] of [
    ["Book", "%42ook"],
    ["A book", "A%20book"],
  ] as const) {
    const op = json(ref(encoded), { schemas: { [name]: Book } });
    expect(await sendJson(op, { title: "Dune" })).toBe("200 accepted");
    expect(await sendJson(op, {})).toMatch("400 json/title: required");
  }
  for (const [name, encoded] of [
    ["a/b", "a~1b"],
    ["a%b", "a%25b"],
  ] as const)
    expect(() => json(ref(encoded), { schemas: { [name]: Book } })).toThrow(
      `${name} is not a name a schema can have`,
    );
});

test("a form part has a style or is JSON, not both", async () => {
  const title =
    (encoding: object, type = URLENCODED, options?: Options) =>
    () =>
      taking(
        { [type]: { schema: object({ title: text }), encoding: { title: encoding } } },
        options,
      );
  const contentType = "application/json";
  for (const style of [{ style: "form" }, { explode: true }, { allowReserved: false }]) {
    expect(title({ ...style, contentType })).toThrow("a style, which rules out the JSON");
    expect(title({ ...style, contentType }, FORM)).toThrow("a style, which rules out the JSON");
    for (const plain of [style, { ...style, contentType: "text/plain" }])
      expect(await send(title(plain)(), typed(URLENCODED, "title=Dune"))).toBe("200 accepted");
    expect(title({ ...style, contentType }, URLENCODED, { openapi: "3.0.3" })).toThrow("a style");
    // 3.0 ignores the style in multipart, and the part is still JSON.
    const old = title({ ...style, contentType }, FORM, { openapi: "3.0.3" })();
    const body = new FormData();
    body.append("title", '"Dune"');
    expect(await send(old, { body })).toBe("200 accepted");
  }
});

test("a list whose encoding is JSON is read from parts, not from URL-encoded text", async () => {
  const schema = object({ counts: { type: "array", items: { type: "integer" } } });
  const encoding = { counts: { contentType: "application/json" } };
  expect(() => taking({ [URLENCODED]: { schema, encoding } })).toThrow("a list sent as JSON");
  const body = new FormData();
  for (const count of ["1", "2"]) body.append("counts", count);
  expect(await send(taking({ [FORM]: { schema, encoding } }), { body })).toBe("200 accepted");
  const one = { schema: object({ counts: object({}) }), encoding };
  expect(await send(taking({ [URLENCODED]: one }), typed(URLENCODED, "counts=%7B%7D"))).toBe(
    "200 accepted",
  );
});

test("a text part that is sent as JSON is typed as its JSON", async () => {
  const binding = { type: "string", enum: ["hardcover", "paper"] };
  const schema = object({ binding, all: { type: "array", items: binding }, plain: binding });
  const contentType = "application/json";
  const content = {
    [FORM]: { schema, encoding: { binding: { contentType }, all: { contentType } } },
  };
  expect(printed(source(content, {}))).toContain(
    ', "binding" | "all"> }; out: { form: { binding?: "h',
  );
  type Binding = "hardcover" | "paper";
  type Form = { binding?: Binding; all?: Binding[]; plain?: Binding };
  const op = taking(content) as unknown as Operation<
    "POST",
    "/p",
    { in: { form: AsParts<Form, "binding" | "all"> }; out: { form: Form } }
  >;
  const app = new Hono().post("/p", op.validate, (c) => c.json(c.req.valid("form")));
  const client = hc<typeof app>("http://x", { fetch: app.request });
  const form = { binding: '"paper"', all: ['"paper"', '"hardcover"'], plain: "paper" } as const;
  const sent = await client.p.$post({ form: { ...form, all: [...form.all] } });
  expect(await sent.json()).toEqual({
    binding: "paper",
    all: ["paper", "hardcover"],
    plain: "paper",
  });
});

test("a query that is a value or a list may be sent as either", async () => {
  const integer = { type: "integer" };
  type Query = { v?: number | number[] };
  const { operations, schemas } = made(
    query({ anyOf: [integer, { type: "array", items: integer }] }),
  );
  const op = operation<"POST", "/p", { in: { query: AsText<Query> }; out: { query: Query } }>(
    operations["POST /p"]!.spec,
    schemas,
  );
  const app = new Hono().post("/p", op.validate, (c) => c.json(c.req.valid("query").v));
  const client = hc<typeof app>("http://x", { fetch: app.request });
  expect(await (await client.p.$post({ query: { v: ["1", "2"] } })).json()).toEqual([1, 2]);
  expect(await (await client.p.$post({ query: { v: "1" } })).json()).toEqual([1]);
  // @ts-expect-error Text is all a query has.
  const wrong: AsText<Query> = { v: 1 };
  expect(wrong).toBeDefined();
});

// The README says to limit a body's size instead. If this fails, a `maxItems` will do.
test("`maxItems` does not spare a long list the comparison `uniqueItems` makes", () => {
  let reads = 0;
  const list = Array.from({ length: 100 }, (_, i) => ({
    get id() {
      reads++;
      return i;
    },
  }));
  const op = json({ type: "array", uniqueItems: true, maxItems: 1 });
  expect(op.checkJson(list).map(({ rule }) => rule)).toContain("maxItems");
  expect(reads).toBeGreaterThan(100 * 99);
});

test("a form with a literal strict mode would refuse is not generated", () => {
  const schema = { allOf: [{ const: { edition: "standard" } }] };
  expect(() => taking({ [URLENCODED]: { schema } })).toThrow("with fields it does not describe");
});
