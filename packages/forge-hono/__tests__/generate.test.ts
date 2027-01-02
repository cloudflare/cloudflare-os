import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { parse } from "@cloudflare/forge";
import { document } from "../generate/document.ts";
import { generate, stale, write } from "../generate/index.ts";
import { plugin } from "../generate/plugin.ts";
import { prepare, type Given } from "../generate/prepare.ts";
import { edge, folder, options } from "./generated.ts";

const only = (name: string, id = name) => ({ operations: { [name]: id } });
const made = (doc: object, more = {}) => generate(doc, { ...options, ...more });

test("the committed output matches, and a schema changed upstream is noticed", () => {
  expect(stale(made(edge()), folder)).toEqual([]);
  const tighter = edge();
  tighter.components.schemas.NewItem.properties.name.maxLength = 4;
  expect(stale(made(tighter), folder)).toEqual(["operations.ts"]);
  const answer = edge();
  answer.components.schemas.Item.properties.id.type = "integer";
  expect(stale(made(answer), folder)).toEqual(["operations.ts"]);
});
test("an operation added upstream is not generated, and one removed is an error", () => {
  const more = edge();
  more.paths["/new"] = { get: { operationId: "getNew", responses: { 204: { description: "x" } } } };
  expect(stale(made(more), folder)).toEqual([]);
  expect(() => generate(edge(), only("getItem", "gone"))).toThrow(
    "The document no longer has: gone",
  );
});
test("an operation never goes missing quietly", () => {
  const twice = { operations: { one: "getItem", two: "getItem" } };
  expect(() => generate(edge(), twice)).toThrow("getItem: is named both one and two");
  const same = edge();
  same.paths["/items/{item_id}"].post.operationId = "getItem";
  expect(() => generate(same, only("getItem"))).toThrow("getItem: names two operations");
  const doc = document(edge(), options);
  delete doc.paths["/items/{item_id}"].get;
  expect(() => plugin.generate(parse(JSON.stringify(doc)))).toThrow("Forge did not read: getItem");
  delete doc["x-hono"];
  expect(() => plugin.generate(parse(JSON.stringify(doc)))).toThrow("The document has no x-hono");
});
test("what a $ref points to is read, and an operation's own parameter wins", () => {
  const doc = edge();
  const { parameters, post } = doc.paths["/items/{item_id}"];
  const [own] = parameters;
  Object.assign(doc.components, {
    parameters: { own },
    requestBodies: { body: post.requestBody },
    responses: { made: post.responses[201] },
  });
  post.parameters = [{ $ref: "#/components/parameters/own" }];
  post.requestBody = { $ref: "#/components/requestBodies/body" };
  post.responses[201] = { $ref: "#/components/responses/made" };
  doc.paths["/items/{item_id}"].parameters = [
    { ...own, schema: { $ref: "#/components/schemas/Unused" } },
  ];
  doc.components.schemas.Unused = { type: "integer" };
  for (const verb of ["get", "patch"])
    (doc.paths["/items/{item_id}"][verb].parameters ??= []).push(own);
  expect(stale(made(doc), folder)).toEqual([]);

  // A schema only another schema leads to.
  const { NewItem } = doc.components.schemas;
  doc.components.schemas.Name = NewItem.properties.name;
  NewItem.properties.name = { $ref: "#/components/schemas/Name" };
  expect(made(doc).find(({ path }) => path === "operations.ts")?.content).toContain(
    '"Name": {"type":"string","minLength":1,"maxLength":5}',
  );
});
test("output is the same each time, and a missing file is out of date", () => {
  const scratch = mkdtempSync(join(tmpdir(), "forge-hono-"));
  const files = made(edge());
  expect(stale(files, scratch)).toEqual(["operations.ts", "source.ts"]);
  write(files, scratch);
  expect(stale(made(edge()), scratch)).toEqual([]);
  rmSync(scratch, { recursive: true });
});
test("operations an SDK leaves out, or gives one name, are generated", () => {
  const doc = edge();
  for (const method of ["get", "post"])
    Object.assign(doc.paths["/items/{item_id}"][method], {
      "x-forge-group-name": "items",
      "x-forge-method-name": "get",
    });
  doc.paths["/items/{item_id}"].patch["x-forge-skip"] = true;
  expect(stale(made(doc), folder)).toEqual([]);
});

const broken: [string, (doc: any) => void, string][] = [
  [
    "a cookie",
    (d) => d.paths["/items/{item_id}"].get.parameters.push({ name: "c", in: "cookie", schema: {} }),
    "a parameter in cookie is not read",
  ],
  [
    "a deepObject query",
    (d) =>
      d.paths["/items/{item_id}"].get.parameters.push({
        name: "f",
        in: "query",
        style: "deepObject",
        schema: { type: "object" },
      }),
    "uses a style",
  ],
  [
    "a parameter described by content",
    (d) => d.paths["/items/{item_id}"].get.parameters.push({ name: "f", in: "query", content: {} }),
    "has no schema",
  ],
  [
    "an unknown keyword",
    (d) => {
      d.components.schemas.NewItem.minimun = 1;
    },
    "does not know",
  ],
  [
    "a pattern JavaScript cannot run",
    (d) => {
      d.components.schemas.NewItem.properties.name.pattern = "(?i)a";
    },
    "is not a pattern",
  ],
];
test.each(broken)("refuses to generate %s", (_name, change, why) => {
  const doc = edge();
  change(doc);
  expect(() => made(doc)).toThrow();
  // Forge refuses some of these first. The plugin has to as well, for when Forge no longer does.
  expect(() => prepare(document(doc, options)["x-hono"] as Given)).toThrow(why);
});
test.each([
  ["/f/{a}.{b}", "get", {}, "is not a whole parameter"],
  ["/h", "head", {}, "Hono answers HEAD"],
  ["/m", "post", { requestBody: { content: { "multipart/mixed": {} } } }, "only form-data is read"],
  [
    "/g",
    "get",
    { requestBody: { content: { "application/json": {} } } },
    "cannot carry a body on GET",
  ],
])("refuses to generate %s", (path, method, more, why) => {
  const doc = edge();
  doc.paths[path] = { [method]: { operationId: "odd", responses: {}, ...more } };
  expect(() => generate(doc, only("odd"))).toThrow(why);
  // What is not chosen does not have to be supported.
  expect(stale(made(doc), folder)).toEqual([]);
});

test("what stands beside a path's `$ref` is not lost", () => {
  const at = "/items/{item_id}";
  const split = (beside: object, onTheWay: object = {}) => {
    const doc = edge();
    const { get, ...rest } = doc.paths[at];
    doc.components.pathItems = {
      Last: "get" in beside ? rest : { get, ...rest },
      Way: { $ref: "#/components/pathItems/Last", ...onTheWay },
    };
    doc.paths[at] = { $ref: "#/components/pathItems/Way", ...beside };
    return () => generate(doc, only("getItem", "getItem"));
  };
  const { get } = edge().paths[at];
  const parameters = [{ name: "q", in: "query", schema: { type: "string" } }];
  const why = `${at}: has its \`get\` or \`parameters\` beside a \`$ref\``;
  expect(split({ parameters })).toThrow(why);
  expect(split({ parameters: [] }, { parameters })).toThrow(why);
  expect(split({ get })).toThrow(why);
  // None of these changes what was chosen.
  expect(split({ servers: [], parameters: [], post: get })).not.toThrow();
});

test("a document in another dialect of JSON Schema is refused", () => {
  const said = (jsonSchemaDialect: string) => () => made({ ...edge(), jsonSchemaDialect });
  expect(said("http://json-schema.org/draft-07/schema#")).toThrow("draft-07/schema#: is a JSON");
  expect(said("https://json-schema.org/draft/2020-12/schema")).not.toThrow();
  expect(said("https://spec.openapis.org/oas/3.1/dialect/base")).not.toThrow();
});
