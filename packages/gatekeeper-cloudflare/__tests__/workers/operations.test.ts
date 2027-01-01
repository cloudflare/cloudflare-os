// What Cloudflare's own schemas make of a request, through the operations generated from them.
import cf from "cf/package.json" with { type: "json" };
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Answer } from "@gadgets/forge-hono";
import { expect, expectTypeOf, test } from "vitest";
import {
  createDeployment,
  createVersion,
  getContent,
  listDeployments,
  searchLogs,
  uploadVersion,
} from "../../src/workers/generated/operations";
import { source } from "../../src/workers/generated/source";

const ACCOUNT = "0123456789abcdef0123456789abcdef";
const VERSION = { version_id: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", percentage: 100 };
const DEPLOYMENT = { strategy: "percentage", versions: [VERSION] };
const UPLOAD = {
  main_module: "a.js",
  compatibility_date: "2026-01-01",
  modules: [
    { name: "a.js", content_type: "application/javascript+module", content_base64: "eA==" },
  ],
};

const app = new Hono()
  .get(listDeployments.path, listDeployments.validate, (c) => c.json(c.req.valid("param")))
  .post(createDeployment.path, createDeployment.validate, (c) =>
    c.json(c.req.valid("json").versions),
  )
  .post(searchLogs.path, searchLogs.validate, (c) => c.json(c.req.valid("json")))
  .get(getContent.path, getContent.validate, () => new Response(new Uint8Array([0, 255])))
  .post(uploadVersion.path, uploadVersion.validate, async (c) => {
    const { metadata, ...files } = c.req.valid("form");
    const sent = Object.entries(files as Record<string, File>);
    return c.json({
      main: metadata.main_module,
      files: await Promise.all(
        sent.map(async ([name, file]) => [
          name,
          file.type,
          [...new Uint8Array(await file.arrayBuffer())],
        ]),
      ),
    });
  });
app.onError((error, c) =>
  error instanceof HTTPException
    ? c.json(error.cause as object, error.status)
    : c.text(String(error), 500),
);
const script = `/accounts/${ACCOUNT}/workers/scripts/api`;
const post = (path: string, body: unknown) =>
  app.request(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("they are from the document `cf` was built from", () => {
  expect(source.split(" ")[0]).toBe(cf.config.openApiVersion);
});

test.each<[string, { checkJson(body: unknown): object[] }, object, string, string, unknown?]>([
  [
    "a field the schema does not have",
    createDeployment,
    { ...DEPLOYMENT, force: true },
    "/force",
    "unknown field",
  ],
  [
    "one deep in it",
    createDeployment,
    { ...DEPLOYMENT, versions: [{ ...VERSION, note: "x" }] },
    "/versions/0/note",
    "unknown field",
  ],
  [
    "one only Cloudflare sets",
    createDeployment,
    { ...DEPLOYMENT, id: "x" },
    "/id",
    "may not be set",
  ],
  [
    "a number out of range",
    createDeployment,
    { ...DEPLOYMENT, versions: [{ ...VERSION, percentage: 101 }] },
    "/versions/0/percentage",
    "maximum",
    100,
  ],
  [
    "a binding with another's field",
    createVersion,
    { ...UPLOAD, bindings: [{ name: "A", type: "plain_text", text: "x", json: 1 }] },
    "/bindings/0/json",
    "unknown field",
  ],
])("refuses %s", (_name, operation, body, at, rule, expected) => {
  expect(operation.checkJson(body)).toEqual([{ target: "json", at, rule, expected }]);
});
test.each([{ a: { b: [1] } }, [1], 1, "a", true, null])("a json binding takes %j", (json) => {
  const body = { ...UPLOAD, bindings: [{ name: "J", type: "json", json }] };
  expect(createVersion.checkJson(body)).toEqual([]);
});

test("a deployment is typed, and its query is checked too", async () => {
  expectTypeOf<
    Answer<typeof createDeployment>["result"]["versions"][number]["version_id"]
  >().toEqualTypeOf<string>();
  expect(await (await post(`${script}/deployments`, DEPLOYMENT)).json()).toEqual([VERSION]);
  expect(await (await post(`${script}/deployments?skip=1`, DEPLOYMENT)).json()).toEqual([
    { target: "query", at: "/skip", rule: "unknown parameter" },
  ]);
});
test("a Worker can have capital letters in its name", async () => {
  const response = await app.request(`/accounts/${ACCOUNT}/workers/scripts/My-API/deployments`);
  expect(await response.json()).toEqual({ account_id: ACCOUNT, script_name: "My-API" });
});
test.each(["my%20api", "my.api", "-api", "my%2Fapi"])("%s is not a Worker's name", async (name) => {
  const response = await app.request(`/accounts/${ACCOUNT}/workers/scripts/${name}/deployments`);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject([{ target: "param", at: "/script_name" }]);
});
test("a log search gets no defaults", async () => {
  const body = { queryId: "q", timeframe: { from: 1, to: 2 } };
  expect(
    await (await post(`/accounts/${ACCOUNT}/workers/observability/telemetry/query`, body)).json(),
  ).toEqual(body);
});
test("an upload keeps each file, named as it was sent", async () => {
  const form = new FormData();
  form.append("metadata", new Blob(['{"main_module":"a.js"}'], { type: "application/json" }));
  form.append(
    "a.js",
    new File([new Uint8Array([0, 255])], "a.js", { type: "application/javascript+module" }),
  );
  const response = await app.request(`${script}/versions`, { method: "POST", body: form });
  expect(await response.json()).toEqual({
    main: "a.js",
    files: [["a.js", "application/javascript+module", [0, 255]]],
  });
});
test("a download is not touched", async () => {
  const response = await app.request(`${script}/content/v2`);
  expect([...new Uint8Array(await response.arrayBuffer())]).toEqual([0, 255]);
});
