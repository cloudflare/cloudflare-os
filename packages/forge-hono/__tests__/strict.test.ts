import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { expect, test } from "vitest";
import { document } from "../generate/document.ts";
import { prepare, type Given } from "../generate/prepare.ts";
import { operation, type Issue } from "../src/runtime.ts";

const text = { type: "string" };
const object = (properties: object, more: object = {}) => ({ type: "object", properties, ...more });
const literal = { edition: "standard" };
const schemas = {
  Literal: { const: literal },
  Named: object({ b: text }, { required: ["b"] }),
  Base: object({ id: { ...text, readOnly: true }, name: text }, { required: ["id", "name"] }),
  Tree: object({ kids: { type: "array", items: { $ref: "#/components/schemas/Tree" } } }),
  Kind: {
    oneOf: [
      object({ type: { type: "string", enum: ["x"] }, x: text }, { required: ["type"] }),
      object({ type: { type: "string", enum: ["y"] }, y: text }, { required: ["type"] }),
    ],
  },
};
function made(schema: object, { strict = true, openapi = "3.0.3", more = {} } = {}) {
  const post = {
    operationId: "post",
    requestBody: { required: true, content: { "application/json": { schema } } },
    responses: {},
    ...more,
  };
  const doc = document(
    { openapi, components: { schemas }, paths: { "/p": { post } } },
    { operations: { post: "post" }, strict },
  );
  const { operations, schemas: defs } = prepare(doc["x-hono"] as Given);
  return operation(operations["POST /p"]!.spec, defs);
}
const check = (schema: object, body: unknown, options = {}) =>
  made(schema, options)
    .checkJson(body)
    .map(({ at, rule }) => `${at}: ${rule}`);
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });

test.each<[string, object, unknown, string[]]>([
  ["a field no schema lists", ref("Tree"), { z: 1 }, ["/z: unknown field"]],
  [
    "one deep in a schema that refers to itself",
    ref("Tree"),
    { kids: [{ kids: [{ z: 1 }] }] },
    ["/kids/0/kids/0/z: unknown field"],
  ],
  [
    "one beside an allOf",
    { allOf: [ref("Tree"), object({ b: text })] },
    { b: "b", z: 1 },
    ["/z: unknown field"],
  ],
  [
    "one deep in an allOf, without blaming its neighbors",
    { allOf: [object({ n: object({ m: text }), k: text }), object({ b: text })] },
    { n: { z: 1 }, k: "k", b: "b" },
    ["/n/z: unknown field"],
  ],
  ["fields of two alternatives", ref("Kind"), { type: "x", y: "y" }, ["/y: unknown field"]],
  [
    "fields of two closed alternatives",
    {
      anyOf: [
        object({ a: text }, { additionalProperties: false }),
        object({ b: text }, { additionalProperties: false }),
      ],
    },
    { a: "a", b: "b" },
    [": anyOf"],
  ],
  ["a field only the server sets", ref("Base"), { id: "i", name: "n" }, ["/id: may not be set"]],
  [
    "one the server sets in an allOf",
    object({ a: { allOf: [{ ...text, readOnly: true }] } }),
    { a: "a" },
    ["/a: may not be set"],
  ],
  [
    "a field of a schema without any",
    object({ any: { type: "object" } }),
    { any: { a: 1 } },
    ["/any/a: unknown field"],
  ],
])("refuses %s", (_name, schema, body, why) => expect(check(schema, body)).toEqual(why));

test.each<[string, object, unknown]>([
  [
    "a map's own keys",
    object({ m: { type: "object", additionalProperties: text } }),
    { m: { a: "1", b: "2" } },
  ],
  [
    "any JSON where the schema says so",
    object({ any: { type: "object", additionalProperties: true } }),
    { any: { a: { b: [1] } } },
  ],
  ["each part of an allOf", { allOf: [ref("Base"), object({ b: text })] }, { name: "n", b: "b" }],
  ["an alternative", ref("Kind"), { type: "y", y: "y" }],
  ["a body without the fields the server sets", ref("Base"), { name: "n" }],
  ["null where it may be", object({ a: { ...text, nullable: true } }), { a: null }],
])("accepts %s", (_name, schema, body) => expect(check(schema, body)).toEqual([]));
test("a map's values are still checked, and a closed one reports the value", () => {
  expect(
    check(object({ m: { type: "object", additionalProperties: text } }), { m: { a: 1 } }),
  ).toEqual(["/m/a: type"]);
});
test.each<[string, object]>([
  ["written in place", object({ b: text }, { required: ["b"] })],
  ["by reference", ref("Named")],
])("a `not` still rules out a value with more fields than it lists, %s", (_name, inner) => {
  const known = object({ a: object({ b: text, c: text }) });
  const schema = { ...known, not: object({ a: inner }, { required: ["a"] }) };
  expect(check(schema, { a: { b: "b", c: "c" } })).toEqual([": not"]);
  expect(check(schema, { a: { c: "c" } })).toEqual([]);
});
test("two parts that refuse a value for one reason report it once", () => {
  expect(check({ allOf: [object({ a: text }), object({ a: text })] }, { a: 1 })).toEqual([
    "/a: type",
  ]);
});
test("a field the server sets in one part may be missing though another requires it", () => {
  const schema = { allOf: [ref("Base")], ...object({ b: text }, { required: ["id", "b"] }) };
  expect(check(schema, { name: "n", b: "b" })).toEqual([]);
});
test("without strict, the document decides", () => {
  const loose = { strict: false };
  expect(check(ref("Base"), { id: "i", name: "n", z: 1 }, loose)).toEqual([]);
  expect(check(object({}, { additionalProperties: false }), { z: 1 }, loose)).toEqual([
    "/z: unknown field",
  ]);
});

test.each([[2 ** 60], [Infinity]])("refuses %s, whose digits JavaScript cannot keep", (n) => {
  expect(
    check(object({ a: { type: "array", items: { type: "number" } } }), { a: [1.5, n] }),
  ).toEqual(["/a/1: a number too large to keep exactly"]);
});
test("refuses a deep body before walking its schema", () => {
  const nest = (levels: number) => {
    let at = {};
    for (let i = 1; i < levels; i += 2) at = { kids: [at] };
    return at;
  };
  expect(check(ref("Tree"), nest(31))).toEqual([]);
  expect(check(ref("Tree"), nest(33))).toEqual([": nested more than 32 levels deep"]);
  expect(check(ref("Tree"), nest(20_001))).toEqual([": nested more than 32 levels deep"]);
});

async function send(op: ReturnType<typeof made>, init: RequestInit, query = "") {
  let caught: unknown;
  const app = new Hono().on(...op.route, (c) => c.body(null, 204));
  app.onError((error, c) => {
    caught = error;
    return c.body(null, 500);
  });
  await app.request(`/p${query}`, { method: "POST", ...init });
  return caught === undefined
    ? []
    : caught instanceof HTTPException
      ? (caught.cause as Issue[])
      : [caught];
}
const body = { headers: { "content-type": "application/json" }, body: "{}" };
test("refuses a query parameter the document does not list, and one sent twice", async () => {
  const op = made(ref("Tree"), {
    more: {
      parameters: [
        { name: "a", in: "query", schema: text },
        { name: "l", in: "query", schema: { type: "array", items: text } },
      ],
    },
  });
  expect(await send(op, body, "?a=1&l=1&l=2")).toEqual([]);
  expect(await send(op, body, "?a=1&a=2&force=secret")).toEqual([
    { target: "query", at: "/a", rule: "sent more than once" },
    { target: "query", at: "/force", rule: "unknown parameter" },
  ]);
  expect(await send(made(ref("Tree"), { strict: false }), body, "?force=1")).toEqual([]);
});
test("refuses a body where the document has none", async () => {
  const none = { more: { requestBody: undefined } };
  expect(await send(made({}, none), {})).toEqual([]);
  expect(await send(made({}, none), body)).toEqual([
    { target: "body", at: "", rule: "takes no body" },
  ]);
});
test("a form takes other parts only when its schema describes them", async () => {
  const form = (more: object) =>
    made(
      {},
      {
        more: {
          requestBody: {
            required: true,
            content: {
              "multipart/form-data": { schema: object({ metadata: object({ main: text }) }, more) },
            },
          },
        },
      },
    );
  const sent = (metadata: string) => {
    const data = new FormData();
    data.append("metadata", metadata);
    data.append("a.js", new File(["x"], "a.js"));
    return { body: data };
  };
  expect(await send(form({}), sent("{}"))).toEqual([
    { target: "form", at: "/a.js", rule: "unknown field" },
  ]);
  const files = form({ additionalProperties: { type: "string", format: "binary" } });
  expect(await send(files, sent('{"main":"a.js"}'))).toEqual([]);
  expect(await send(files, sent('{"main":"a.js","z":1}'))).toEqual([
    { target: "form", at: "/metadata/z", rule: "unknown field" },
  ]);
});

const taking = (content: object, openapi = "3.0.3") =>
  made({}, { openapi, more: { requestBody: { required: true, content } } });
const label = { schema: object({ label: text }, { required: ["label"] }) };
const caption = { schema: object({ caption: text }, { required: ["caption"] }) };
const VENDOR = "application/vnd.example+json";
test.each(["3.0.3", "3.1.0"])(
  "a stored body is checked as the request of its type was, OpenAPI %s",
  async (openapi) => {
    const op = taking(
      {
        "application/json": label,
        [VENDOR]: caption,
        "application/merge-patch+json": {},
        "multipart/form-data": label,
      },
      openapi,
    );
    const bodies = [{ label: "l" }, { caption: "c" }, { label: 1 }, { caption: "c", z: 1 }, []];
    const passed = [];
    for (const type of [
      "application/json",
      "Application/JSON; charset=utf-8",
      VENDOR,
      `${VENDOR}; v=1`,
      "application/merge-patch+json",
      "application/other+json",
      "text/plain",
    ])
      for (const value of bodies) {
        const init = { headers: { "content-type": type }, body: JSON.stringify(value) };
        const issues = op.checkJson(value, type);
        expect(issues, `${type} ${init.body}`).toEqual(await send(op, init));
        if (issues.length === 0) passed.push(`${type} ${init.body}`);
      }
    expect(passed).toEqual([
      'application/json {"label":"l"}',
      'Application/JSON; charset=utf-8 {"label":"l"}',
      `${VENDOR} {"caption":"c"}`,
      `${VENDOR}; v=1 {"caption":"c"}`,
      ...bodies.map((value) => `application/merge-patch+json ${JSON.stringify(value)}`),
    ]);
    expect(op.checkJson({ label: "l" }, "multipart/form-data")).toEqual([
      { target: "json", at: "", rule: "takes no JSON" },
    ]);
  },
);
test("a stored body's type may be left out only when it makes no difference", () => {
  const differs = taking({ "application/json": label, [VENDOR]: caption, "text/plain": {} });
  for (const value of [{ label: "l" }, { caption: "c" }])
    expect(differs.checkJson(value)).toEqual([
      { target: "body", at: "", rule: `content-type must be application/json or ${VENDOR}` },
    ]);
  const same = taking({ "application/json": label, [VENDOR]: label });
  expect(same.checkJson({ label: "l" })).toEqual([]);
  expect(same.checkJson({})).toEqual([{ target: "json", at: "/label", rule: "required" }]);
  expect(taking({ "application/json": {} }).checkJson({ z: 1 })).toEqual([]);
  expect(taking({ "text/plain": {} }).checkJson({})).toEqual([
    { target: "json", at: "", rule: "takes no JSON" },
  ]);
});

const closed = object({ edition: text });
const shelf = object({ book: { type: "object" } });
const nested = { book: { title: "x" } };
test.each<[string, object, unknown]>([
  ["a `const`", { const: literal }, literal],
  ["an `enum`", { enum: [literal, "none"] }, literal],
  ["a `$ref` to one", ref("Literal"), literal],
  ["one of several", { anyOf: [{ const: literal }, object({ b: text })] }, literal],
  ["one of exactly one", { oneOf: [{ const: literal }, ref("Named")] }, literal],
  ["part of an allOf", { allOf: [{ const: literal }, { type: "object" }] }, literal],
  // oxlint-disable-next-line unicorn/no-thenable -- a JSON Schema keyword, never awaited
  ["one on a condition", { if: {}, then: { const: literal } }, literal],
  ["one that is the condition", { if: { const: literal }, else: { maxLength: 1 } }, literal],
  ["one without one", { if: false, else: { const: literal } }, literal],
  ["one beside a field", { dependentSchemas: { edition: { const: literal } } }, literal],
  ["a field in one", { ...shelf, const: nested }, nested],
  ["a field of it", object({ it: { const: literal } }), { it: literal }],
  ["a list", { enum: [[literal]], items: { type: "object" } }, [literal]],
])("a literal strict mode would refuse is not generated: %s", (_name, schema, value) => {
  expect(() => made(schema)).toThrow("with fields it does not describe");
  expect(check(schema, value, { strict: false })).toEqual([]);
});
test.each<[string, object]>([
  ["its own", { ...closed, const: literal }],
  ["another part's", { allOf: [{ const: literal }, closed] }],
  ["any field", { type: "object", additionalProperties: true, enum: [literal] }],
  ["an alternative's", { anyOf: [{ ...closed, const: literal }, ref("Tree")] }],
])("a literal whose fields are described is taken: %s", (_name, schema) => {
  expect(check(schema, literal)).toEqual([]);
  expect(check(schema, { ...literal, z: 1 })).not.toEqual([]);
});
test("a literal the document itself refuses does not stop generation", () => {
  const own = { anyOf: [{ const: literal }, ref("Named")], unevaluatedProperties: false };
  expect(check(own, { b: "b" })).toEqual([]);
  expect(check(own, literal)).toEqual(check(own, literal, { strict: false }));
  const both = { allOf: [{ enum: [literal, "a"] }, { enum: ["a", "b"] }] };
  expect(check(both, "a")).toEqual([]);
  const set = {
    properties: { id: { readOnly: true }, b: text },
    enum: [{ id: 1, b: "b" }, { b: "b" }],
  };
  expect(check(set, { b: "b" })).toEqual([]);
  expect(check(set, { id: 1, b: "b" })).toEqual(["/id: may not be set"]);
});

test("a literal goes by the whole value, not by the part that has it", () => {
  const by = object({ book: object({ title: text }) });
  const schema = { anyOf: [{ ...shelf, const: nested }, by] };
  expect(check(schema, nested)).toEqual([]);
  const seal = { oneOf: [{ const: literal }, { type: "object", unevaluatedProperties: false }] };
  expect(() => made(seal)).toThrow("with fields it does not describe");
});
