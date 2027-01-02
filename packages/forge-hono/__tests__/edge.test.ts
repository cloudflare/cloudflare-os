import { Hono, type MiddlewareHandler } from "hono";
import { hc } from "hono/client";
import { defineMiddleware } from "hono/handler";
import { HTTPException } from "hono/http-exception";
import { expect, test } from "vitest";
import type { Answer } from "../src/runtime.ts";
import * as edge from "./generated/operations.ts";

type Eq<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
const same = <_T extends true>() => {};
const { createItem, getItem, patchItem, putFile, uploadItem } = edge;
const pass: MiddlewareHandler = async (_c, next) => {
  await next();
};
const user = defineMiddleware<{ Variables: { user: number } }>(async (c, next) => {
  c.set("user", 7);
  await next();
});
const json = (body: string, type = "application/json") => ({
  method: "POST",
  headers: { "content-type": type },
  body,
});
const hex = (bytes: ArrayBuffer) => Buffer.from(bytes).toString("hex");

const app = new Hono()
  .on(...getItem.route, (c) =>
    c.json({
      param: c.req.valid("param"),
      query: c.req.valid("query"),
      header: c.req.valid("header"),
    }),
  )
  .on(...createItem.route, user, async (c) => {
    const body = c.req.valid("json");
    same<Eq<typeof body, edge.NewItem>>();
    same<Eq<typeof c.var.user, number>>();
    // @ts-expect-error this operation takes no form
    c.req.valid("form");
    return c.json({ body, user: c.var.user, raw: hex(await c.req.arrayBuffer()) }, 201);
  })
  .on(...patchItem.route, (c) => {
    const body = c.req.valid("json");
    same<Eq<typeof body, { name?: string } | undefined>>();
    return c.json({ body: body ?? null });
  })
  .on(...putFile.route, async (c) => c.text(hex(await c.req.raw.arrayBuffer())))
  .on(...uploadItem.route, async (c) => {
    const { metadata, files = [] } = c.req.valid("form");
    const main: string = metadata.main;
    return c.json({
      main,
      files: await Promise.all(
        files.map(async (file) => [file.name, file.type, hex(await file.arrayBuffer())]),
      ),
      raw: hex(await c.req.arrayBuffer()),
    });
  });
app.onError((error, c) =>
  error instanceof HTTPException ? c.text(error.message, error.status) : c.text(String(error), 500),
);
const ask = async (path: string, init?: RequestInit) => {
  const r = await app.request(path, init);
  return [r.status, await r.text()] as const;
};
const ok = async (path: string, init?: RequestInit) => {
  const [status, text] = await ask(path, init);
  expect([status, text]).toEqual([expect.any(Number), expect.stringMatching(/^{/)]);
  return JSON.parse(text);
};

test("parameters arrive as their types, and no others do", async () => {
  expect(
    await ok("/items/abc?limit=5&deep=false&tag=x&other=1", { headers: { "x-trace": "t" } }),
  ).toEqual({
    param: { item_id: "abc" },
    query: { limit: 5, deep: false, tag: ["x"] },
    header: { "X-Trace": "t" },
  });
  expect((await ok("/items/abc?tag=x&tag=y")).query).toEqual({ tag: ["x", "y"] });
});
test.each([
  ["?limit=51", "query/limit: maximum 50"],
  ["?limit=5px", 'query/limit: type "integer"'],
  ["?limit=0x10", 'query/limit: type "integer"'],
  ["?limit=", 'query/limit: type "integer"'],
  ["?limit=1.5", 'query/limit: type "integer"'],
  ["?deep=1", 'query/deep: type "boolean"'],
  ["?limit=1&limit=2", "query/limit: sent more than once"],
])("refuses %s", async (query, why) => expect(await ask(`/items/abc${query}`)).toEqual([400, why]));
test("checks the path and headers, and reports them together", async () => {
  expect(await ask("/items/ABC?limit=0", { headers: { "x-trace": "secret" } })).toEqual([
    400,
    'param/item_id: pattern "^[a-z0-9]+$"\nquery/limit: minimum 1\nheader/X-Trace: maxLength 4',
  ]);
});

test("a body is neither changed nor lost", async () => {
  const sent = '{ "name":"n",\n"extra": 1.0 }';
  expect(await ok("/items/abc", json(sent))).toEqual({
    body: { name: "n", extra: 1 },
    user: 7,
    raw: Buffer.from(sent).toString("hex"),
  });
});
test.each([
  ['{"name":"toolong"}', "json/name: maxLength 5"],
  ["{}", "json/name: required"],
  ['{"name":"n","parent":{"name":7}}', 'json/parent/name: type "string"'],
  ['{"name":"n","kind":"c"}', 'json/kind: enum ["a","b"]'],
  ["{", "json: not JSON"],
  ["", "json: not JSON"],
])("refuses the body %s", async (body, why) =>
  expect(await ask("/items/abc", json(body))).toEqual([400, why]),
);
test("refuses another media type, and a missing body only when one is required", async () => {
  expect(await ask("/items/abc", json('{"name":"n"}', "text/plain"))).toEqual([
    415,
    "body: content-type must be application/json",
  ]);
  expect(await ask("/items/abc", { method: "POST" })).toEqual([400, "body: required"]);
  expect(await ok("/items/abc", { method: "PATCH" })).toEqual({ body: null });
  expect(
    await ok("/items/abc", {
      ...json('{"name":"n"}', "application/merge-patch+json; charset=utf-8"),
      method: "PATCH",
    }),
  ).toEqual({ body: { name: "n" } });
});

test("bytes pass unread, so a handler can stream them", async () => {
  const body = new Uint8Array([0, 255, 128, 10, 13]);
  expect(
    await ask("/items/abc/file", {
      method: "PUT",
      headers: { "content-type": "application/octet-stream" },
      body,
    }),
  ).toEqual([200, "00ff800a0d"]);
});
test("a form's JSON part is read, its files kept, and its bytes still there", async () => {
  const form = new FormData();
  form.append("metadata", new Blob(['{"main":"a.js"}'], { type: "application/json" }));
  form.append(
    "files",
    new File([new Uint8Array([0, 255])], "a.js", { type: "application/javascript" }),
  );
  form.append("files", new File(["y"], "b.js"));
  const request = new Request("http://x/items/abc/upload", { method: "POST", body: form });
  const sent = await request.clone().arrayBuffer();
  const r = await app.request(request);
  expect(await r.json()).toEqual({
    main: "a.js",
    files: [
      ["a.js", "application/javascript", "00ff"],
      ["b.js", "application/octet-stream", "79"],
    ],
    raw: hex(sent),
  });
});
test.each([
  [{ metadata: "{" }, "form/metadata: not JSON"],
  [{ metadata: "{}" }, "form/metadata/main: required"],
  [{}, "form/metadata: required"],
  [{ metadata: '{"main":"a"}', files: "text" }, "form/files: not a file"],
])("refuses the form %j", async (fields, why) => {
  const body = new FormData();
  for (const [name, value] of Object.entries(fields)) body.append(name, value as string);
  expect(await ask("/items/abc/upload", { method: "POST", body })).toEqual([400, why]);
});

test("serves nothing that was not mounted", async () => {
  expect(new Set(app.routes.map(({ method, path }) => `${method} ${path}`))).not.toContain(
    "GET /items/:item_id/file",
  );
  expect((await app.request("/items/abc/file")).status).toBe(404);
});
test("middleware can run before validation", async () => {
  const deny: MiddlewareHandler = async (c) => c.text("no", 401);
  const closed = new Hono().on(createItem.method, createItem.path, deny, createItem.validate, (c) =>
    c.json(c.req.valid("json")),
  );
  expect((await closed.request("/items/ABC", json("{"))).status).toBe(401);
});
test("works under a prefix and in a sub-app", async () => {
  const inner = new Hono<{ Bindings: { KEY: string } }>().on(...getItem.route, (c) => {
    same<Eq<typeof c.env.KEY, string>>();
    return c.json(c.req.valid("param"));
  });
  expect(await (await new Hono().route("/v4", inner).request("/v4/items/abc")).json()).toEqual({
    item_id: "abc",
  });
  const based = new Hono()
    .basePath("/v4")
    .on(...getItem.route, (c) => c.json(c.req.valid("param")));
  expect(await (await based.request("/v4/items/a%62c")).json()).toEqual({ item_id: "abc" });
});
test("a stored body can be checked without a request", () => {
  expect(createItem.checkJson({ name: "n" })).toEqual([]);
  expect(createItem.checkJson({ name: "toolong" })).toEqual([
    { target: "json", at: "/name", rule: "maxLength", expected: 5 },
  ]);
});
test("types survive eight handlers of one's own, and reach Hono's client", () => {
  new Hono().on(...createItem.route, pass, pass, pass, pass, pass, pass, pass, (c) => {
    same<Eq<ReturnType<typeof c.req.valid<"json">>, edge.NewItem>>();
    return c.body(null);
  });
  const client = hc<typeof app>("http://x");
  const call = () =>
    client.items[":item_id"].$post({ param: { item_id: "a" }, json: { name: "n" } });
  const wrong = () =>
    client.items[":item_id"].$post({
      param: { item_id: "a" },
      // @ts-expect-error a name is text
      json: { name: 1 },
    });
  const read = () =>
    client.items[":item_id"].$get({
      param: { item_id: "a" },
      query: { limit: "5", tag: ["x"] },
      header: {},
    });
  expect([call, wrong, read]).toHaveLength(3);
});

test("each method can be registered by name, with its middleware and types", async () => {
  type Env = { Bindings: { KEY: string }; Variables: { user: number } };
  const named = new Hono<Env>().post(createItem.path, createItem.validate, user, (c) => {
    same<Eq<ReturnType<typeof c.req.valid<"json">>, edge.NewItem>>();
    const id = c.req.param("item_id");
    same<Eq<typeof id, string>>();
    same<Eq<typeof c.env.KEY, string>>();
    same<Eq<typeof c.var.user, number>>();
    return c.json({ ...c.req.valid("json"), id });
  });
  expect(await (await named.request("/items/abc", json('{"name":"n"}'))).json()).toEqual({
    name: "n",
    id: "abc",
  });
});
test("an operation's type says what it answers with", () => {
  same<Eq<Answer<typeof getItem>, edge.Item>>();
});
