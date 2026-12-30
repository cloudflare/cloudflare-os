/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parse } from "@cloudflare/forge";
import { compile, type Node } from "../forge/gate/compile";
import { describe as describeApi } from "../forge/gate/document";
import { lint } from "../forge/gate/lint";
import { files } from "../forge/plugin/index";
import { doc } from "../forge/plugin/types";
import type { AnyPolicy } from "../src/policy";
import { bodyProblem } from "../src/schema";

const fixture = join(import.meta.dirname, "fixtures");
const bin = join(import.meta.dirname, "..", "bin", "gate-routes.ts");
const dir = mkdtempSync(join(tmpdir(), "gate-routes-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const run = (...args: string[]) => spawnSync(process.execPath, [bin, join(fixture, "openapi.json"), ...args], { encoding: "utf8" });
const read = (root: string) => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory()).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(root.length + 1), readFileSync(path, "utf8")];
  }));

it("keeps what limits a value or a method, and leaves out the rest", () => {
  expect(doc("Rows per page. Shown in a table. The maximum is 100.", "", "limit")).toBe("/** Rows per page. The maximum is 100. */\n");
  expect(doc("List issues.\n\n> [!NOTE]\n> Pull requests are listed too.\n\nSee the site.")).toBe("/** List issues. Note: Pull requests are listed too. */\n");
});

describe("gatekeeper-gate-routes", { timeout: 30_000 }, () => {
  it("writes the committed fixture", () => {
    const out = join(dir, "out");
    const { status, stderr } = run("--policy", join(fixture, "policy.ts"), "--out", out, "--session", "TrackerSession");
    expect(status, stderr).toBe(0);
    expect(read(out)).toEqual(read(join(fixture, "generated")));
  });
  it("lists operations", () => {
    expect(run("--list", "export").stdout).toBe("GET /issues/export  exportIssues  Export every issue\n");
  });
  it("stops at a policy that does not fit, and at an overlay that corrects nothing", () => {
    const policy = join(dir, "policy.ts");
    writeFileSync(policy, `export const policy = { provider: "T", baseUrl: "https://t.test", everyRead: [], reads: { "GET /nope": {} } };`);
    const bad = run("--policy", policy, "--out", join(dir, "bad"), "--session", "S");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("GET /nope: the API describes no such route");
    const overlay = join(dir, "overlay.json");
    writeFileSync(overlay, JSON.stringify({ overlay: "1.0.0", info: { title: "x", version: "1" }, actions: [{ target: "$.paths.nope", remove: true }] }));
    expect(run("--list", "--overlay", overlay).status).toBe(1);
  });

  it("keeps what an overlay says whole, and the API's own as short as before", () => {
    const from = join(dir, "long.json"), policy = join(dir, "long.ts"), overlay = join(dir, "guidance.json"), out = join(dir, "long");
    const said = "Finds things. They come in no order.";
    writeFileSync(from, JSON.stringify({ openapi: "3.0.0", paths: { "/x": { get: { operationId: "listThings", tags: ["things"], summary: "List things", description: said,
      parameters: [{ name: "q", in: "query", description: said, schema: { type: "string" } }, { name: "r", in: "query", description: said, schema: { type: "string" } }],
      responses: { 200: { description: "", content: { "application/json": { schema: { type: "object" } } } } } } } } }));
    writeFileSync(policy, `export const policy = { provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], reads: { "GET /x": { title: "T", subresources: "everyRead" } } };`);
    const guidance = "Write one word. Then a colon. Any other shape finds nothing, whatever it says.";
    writeFileSync(overlay, JSON.stringify({ overlay: "1.0.0", info: { title: "x", version: "1" }, actions: [
      { target: "$.paths['/x'].get.parameters[?@.name=='q']", update: { description: guidance } },
      { target: "$.paths['/x'].get", update: { description: "Lists yours only. Ask twice." } }] }));
    const { status, stderr } = spawnSync(process.execPath, [bin, from, "--policy", policy, "--out", out, "--session", "S", "--overlay", overlay], { encoding: "utf8" });
    expect(stderr).not.toContain("does not fit");
    expect(status).toBe(0);
    const types = readFileSync(join(out, "session.d.ts"), "utf8");
    expect(types).toContain("/** List things. Lists yours only. Ask twice. */");
    expect(types).toContain(`/** ${guidance} */`);
    expect(types).toContain("/** Finds things. */\n    r?:");
    expect(types).not.toMatch(/[\uE000\uE001]/);
  });
});

it("keeps an optional body with required fields separate in the generated method", () => {
  const from = join(dir, "optional.json"), policy = join(dir, "optional.ts"), out = join(dir, "optional");
  const schema = { type: "object", required: ["label"], properties: { label: { type: "string" } } };
  const post = { operationId: "recordItems", requestBody: { required: false, content: { "application/json": { schema } } }, responses: { 204: { description: "Done" } } };
  writeFileSync(from, JSON.stringify({ openapi: "3.0.0", paths: { "/items": { post } } }));
  writeFileSync(policy, `export const policy = { provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], reads: {}, writes: { "POST /items": { kind: { tag: "add", label: "Add item" }, autoApprovable: false, retryPolicy: "never", card: () => ({ title: "Add item" }) } } };`);
  const result = spawnSync(process.execPath, [bin, from, "--policy", policy, "--out", out, "--session", "S"], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(out, "session.d.ts"), "utf8")).toMatch(/recordItems\(request\?:\s*\{\s*body\?:/);
});

const text = { type: "string" };
const answers = (schema: object = { type: "object", properties: { id: text } }) => ({ 200: { description: "", content: { "application/json": { schema } } } });
const query = (name: string, schema: object, required = false) => ({ name, in: "query", required, schema });
const id = { name: "id", in: "path", required: true, schema: text };
const plain = { title: "It", subresources: "everyRead" };
const change = { kind: { tag: "add", label: "Add" }, autoApprovable: false, retryPolicy: "never", card: () => ({ title: "Add" }) };
const takes = (content: object) => ({ requestBody: { required: true, content }, responses: answers() });
/** What the compiler makes of `paths` under a policy, and what it says is wrong. */
function make(paths: object, rules: object, components: object = {}) {
  const spec: Node = { openapi: "3.1.0", info: { title: "T", version: "1" }, paths, components };
  const policy = { provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], reads: {}, ...rules } as unknown as AnyPolicy;
  const compiled = compile(spec, policy, "");
  const described = describeApi(spec, policy, compiled, "Session");
  return { compiled, problems: [...lint(policy, compiled), ...described.problems].join("\n"),
    types: () => files(parse(JSON.stringify(described.doc))).find(({ path }) => path === "session.d.ts")!.content as string,
    policyTypes: () => files(parse(JSON.stringify(described.doc))).find(({ path }) => path === "api.d.ts")!.content as string };
}

describe("what the compiler makes of a description", () => {
  it("reserves a route that differs from an offered one only in case", () => {
    const { compiled } = make({ "/Items/{id}": { get: { parameters: [id], responses: answers() } }, "/items/export": { get: { responses: answers() } } },
      { reads: { "GET /Items/{id}": { ...plain, name: "items.get" } } });
    expect(compiled.routes.reserved).toEqual(["GET /items/export"]);
    const mixed = make({ "/Items/{id}": { get: { parameters: [id], responses: answers() } }, "/items/{id}.json": { get: { responses: answers() } } },
      { reads: { "GET /Items/{id}": { ...plain, name: "items.get" } } });
    expect(mixed.problems).toContain("GET /items/{id}.json: path parameters must occupy a whole segment");
  });

  it("passes over a mixed segment whose text no offered route holds", () => {
    const paths = (offered: string) => ({ "/me/search(q='{q}')": { get: { responses: answers() } }, [offered]: { get: { responses: answers() } } });
    const problems = (offered: string) => make(paths(offered), { reads: { [`GET ${offered}`]: { ...plain, name: "a.get" } } }).problems;
    expect(problems("/me/messages")).toBe("");
    for (const offered of ["/me/{id}", "/me/Search(q='x')"]) expect(problems(offered)).toContain("whole segment");
  });

  it.each(["allOf", "anyOf", "oneOf"])("asks about a field that is writeOnly inside %s", key => {
    const schema = { type: "object", properties: { note: { [key]: [{ type: "string" }, { writeOnly: true }] } } };
    expect(make({ "/a": { get: { responses: answers(schema) } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } }).problems).toContain("note");
  });

  it("asks about a list or map whose entries are writeOnly", () => {
    const hidden = { type: "string", writeOnly: true };
    const schema = { type: "object", properties: { notes: { type: "array", items: hidden }, marks: { type: "object", additionalProperties: hidden } } };
    const { problems } = make({ "/a": { get: { responses: answers(schema) } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(problems).toContain("notes");
    expect(problems).toContain("marks");
  });

  it("types every success, and one without a body as undefined, but not an error", () => {
    const of = (name: string) => ({ description: "", content: { "application/json": { schema: { type: "object", required: [name], properties: { [name]: text } } } } });
    const { types, policyTypes } = make({
      "/a": { get: { responses: { 200: of("whole"), 204: { description: "" }, 206: of("part"), default: of("error") } } },
      "/b": { get: { responses: { default: of("only") } } },
    }, { reads: { "GET /a": { ...plain, name: "a.get" }, "GET /b": { ...plain, name: "b.get" } } });
    for (const made of [types(), policyTypes()]) {
      expect(made).toMatch(/whole: string[^]*\|[^]*part: string[^]*\| undefined/);
      expect(made).not.toContain("error: string");
      expect(made).toContain("only: string");
    }
  });

  it("refuses a needed parameter that no query can write, and leaves out one that is not needed", () => {
    const rules = { reads: { "GET /a": { ...plain, name: "a.get", query: undefined } } };
    const where = { type: "object", properties: { name: text } };
    expect(make({ "/a": { get: { parameters: [query("where", where, true)], responses: answers() } } }, rules).problems).toContain("\"where\" has a form");
    expect(make({ "/a": { get: { parameters: [query("where", { type: "array", items: where }, true)], responses: answers() } } }, rules).problems).toContain("\"where\" has a form");
    const { compiled, problems } = make({ "/a": { get: { parameters: [
      query("where", where), query("ids", { type: "array", items: { type: "integer" } }), query("any", { oneOf: [where, text] }),
    ], responses: answers() } } }, rules);
    expect(problems).toBe("");
    expect(Object.keys(compiled.routes.routes[0]!.query)).toEqual(["ids", "any"]);
  });

  it("asks about a field marked x-forge-sensitive, whatever it is called", () => {
    const marked = { "x-forge-sensitive": true };
    for (const field of [{ type: "string", ...marked }, { $ref: "#/components/schemas/Hidden", ...marked }]) {
      const schema = { type: "object", properties: { recovery: field } };
      const paths = { "/a": { get: { responses: answers(schema) } } };
      const rules = (more: object) => ({ reads: { "GET /a": { ...plain, name: "a.get", ...more } } });
      const extra = { schemas: { Hidden: { type: "string" } } };
      expect(make(paths, rules({}), extra).problems).toContain("recovery");
      expect(make(paths, rules({ waive: { "*.recovery": "Shown to its owner" } }), extra).problems).toBe("");
      expect(make(paths, { ...rules({}), redact: ["recovery"] }, extra).problems).toBe("");
    }
  });

  it("matches redact with the whole of a name that holds a dot, as the gate does", () => {
    const paths = { "/a": { get: { responses: answers({ type: "object", properties: { "auth.token": text } }) } } };
    const redact = (name: string) => make(paths, { redact: [name], reads: { "GET /a": { ...plain, name: "a.get" } } }).problems;
    expect(redact("token")).toContain("auth.token");
    expect(redact("auth.token")).toBe("");
  });

  it("refuses a GET that needs a body, and leaves out one it can do without", () => {
    const at = (required: boolean) => make({ "/a": { get: { ...takes({ "application/json": { schema: { type: "object" } } }), requestBody: { required, content: { "application/json": { schema: { type: "object" } } } } } } },
      { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(at(true).problems).toContain("a GET or HEAD cannot send");
    expect(at(false).problems).toBe("");
    expect(at(false).compiled.routes.routes[0]!.body).toBeUndefined();
  });

  it.each(["oneOf", "anyOf"])("leaves out a query parameter that is a text or a list by %s", key => {
    const at = (parts: object[]) => make({ "/a": { get: { parameters: [query("tag", { [key]: parts })], responses: answers() } } },
      { reads: { "GET /a": { ...plain, name: "a.get" } } }).compiled.routes.routes[0]!.query;
    const list = { type: "array", items: text };
    expect(at([text, list])).toEqual({});
    expect(at([list, { type: "null" }])).toMatchObject({ tag: { array: "repeat" } });
    expect(at([text, { type: "integer" }])).toHaveProperty("tag");
  });

  it.each([[["const", "enum"]], [["enum", "const"]]])("holds a value to its const and its enum, written %s", order => {
    const both = (one: string) => Object.fromEntries(order.map(key => [key, key === "const" ? one : ["red", "blue"]]));
    const at = (one: string) => make({ "/a": { post: takes({ "application/json": { schema: { type: "object", properties: { color: both(one) } } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } });
    expect(at("red").compiled.routes.routes[0]!.body!.schema.properties!.color).toMatchObject({ enum: ["red"] });
    expect(at("red").types()).not.toContain("blue");
    expect(at("green").problems).toContain("both its const");
  });

  it("keeps what stands beside a $ref on the way to another", () => {
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const schemas = { Base: { type: "integer", minimum: 1 }, Named: { ...ref("Base"), maximum: 10 }, Round: ref("Trip"), Trip: ref("Round") };
    const at = (name: string) => make({ "/a": { post: takes({ "application/json": { schema: { type: "object", properties: { size: ref(name) } } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } }, { schemas });
    const { definitions, routes } = at("Named").compiled.routes;
    expect([5, 0, 15].map(size => bodyProblem(routes[0]!.body!.schema, { size }, definitions) === undefined)).toEqual([true, false, false]);
    expect(() => at("Round")).toThrow("cannot be followed");
  });

  it.each([{ contentType: "application/json" }, { headers: { "X-Part": { schema: text } } }])("leaves out a form field that needs %j", how => {
    const at = (required: string[], encoding: object) => make({ "/a": { post: takes({ "multipart/form-data": {
      schema: { type: "object", required, properties: { metadata: { type: "object", additionalProperties: text }, note: text } }, encoding } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } });
    expect(at(["metadata"], { metadata: how }).problems).toContain("its own media type or headers");
    const optional = at([], { metadata: how, note: { contentType: "text/plain; charset=utf-8" } });
    expect(optional.problems).toBe("");
    expect(Object.keys(optional.compiled.routes.routes[0]!.body!.schema.properties!)).toEqual(["note"]);
    expect(optional.types()).not.toContain("metadata");
  });

  it.each(["/tags/", "/a//b", "/a/%2e"])("refuses to offer %s, which the gate never lets through", path => {
    expect(make({ [path]: { get: { responses: answers() } } }, { reads: { [`GET ${path}`]: { ...plain, name: "a.get" } } }).problems).toContain("always refuses");
  });

  it("asks for the files a form has to have, and only those", () => {
    const file = { type: "string", format: "binary" };
    const at = (required: string[]) => make({ "/a": { post: takes({ "multipart/form-data": { schema: { type: "object", required, properties: { file, more: file, note: text } } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } }).types();
    expect(at(["file"])).toMatch(/add\(request: \{[^}]*Has to hold "file"\. \*\/\n\s*files: FormFile/);
    expect(at([])).toMatch(/add\(request\?: \{[^}]*files\?: FormFile/);
  });

  it("types a list of maps with named fields as a list of both", () => {
    const item = { type: "object", required: ["name"], properties: { name: text }, additionalProperties: text };
    expect(make({ "/a": { get: { responses: answers({ type: "array", items: item }) } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } }).types())
      .toMatch(/\(\{\s*name: string;\s*\} & Record<string, string>\)\[\]/);
  });

  it("asks about a marked field of a refusal that is passed on", () => {
    const refused = { type: "object", properties: { message: text, recovery: { type: "string", writeOnly: true } } };
    const at = (rule: object, more: object = {}) => make({ "/a": { get: { responses: { ...answers(), 422: answers(refused)[200] } } } },
      { ...more, reads: { "GET /a": { ...plain, name: "a.get", ...rule } } }).problems;
    expect(at({ providerErrors: true })).toContain("passes on what could be a credential: recovery");
    expect(at({ providerErrors: true }, { redact: ["recovery"] })).toBe("");
    expect(at({})).toBe("");
  });

  it("refuses unevaluatedProperties that a nested alternative decides", () => {
    const either = { anyOf: [{ type: "object", properties: { a: text }, required: ["a"] }, { type: "object", properties: { b: text } }] };
    const at = (schema: object) => make({ "/a": { post: takes({ "application/json": { schema: { type: "object", unevaluatedProperties: false, ...schema } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } }, { schemas: { Either: either, Plain: { type: "object", properties: { a: text } } } }).problems;
    for (const schema of [{ allOf: [either] }, { allOf: [{ $ref: "#/components/schemas/Either" }] }, { $ref: "#/components/schemas/Either" }]) {
      expect(at(schema)).toContain("unevaluatedProperties");
    }
    expect(at({ allOf: [{ $ref: "#/components/schemas/Plain" }] })).toBe("");
  });

  it("refuses a parameter named files beside uploads", () => {
    const at = (name: string) => make({ "/a": { post: { parameters: [query(name, text, true)], ...takes({ "multipart/form-data": { schema: { type: "object", properties: { file: { type: "string", format: "binary" } } } } }) } } },
      { writes: { "POST /a": { ...change, name: "a.add", query: [name] } } }).problems;
    expect(at("files")).toContain('named "files"');
    expect(at("tag")).toBe("");
  });

  it.each(["a.onRPCBroken", "a.Then", "a.has_own_property"])("refuses the name %s, which Forge writes as one a stub already has", name => {
    expect(make({ "/a": { get: { responses: answers() } } }, { reads: { "GET /a": { ...plain, name } } }).problems).toMatch(/already means something|cannot be called/);
  });

  it("refuses an operation that needs a cookie", () => {
    const at = (required: boolean) => make({ "/a": { get: { parameters: [{ name: "locale", in: "cookie", required, schema: text }], responses: answers() } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } }).problems;
    expect(at(true)).toContain('the cookie "locale"');
    expect(at(false)).toBe("");
  });

  it("refuses unsent fields where the body cannot hold them", () => {
    const at = (schema: object) => make({ "/a": { post: takes({ "application/json": { schema } }) } },
      { writes: { "POST /a": { ...change, name: "a.add", unsent: { confirm: "Say yes" }, check: async () => undefined, subresources: [] } } }).problems;
    const open = { type: "object", properties: { title: text } };
    for (const schema of [{ type: "array", items: text }, { allOf: [{ ...open, additionalProperties: false }] }]) expect(at(schema)).toContain("unsent needs a body");
    expect(at(open)).toBe("");
    expect(at({ allOf: [open] })).toBe("");
  });

  it("types an index so that the named fields fit it", () => {
    const schema = { type: "object", required: ["title"], properties: { title: text }, additionalProperties: { type: "integer" } };
    const types = (value: object) => make({ "/a": { post: takes({ "application/json": { schema: value } }) } }, { writes: { "POST /a": { ...change, name: "a.add" } } }).types();
    expect(types(schema)).toContain("Record<string, number | string>");
    expect(types({ ...schema, properties: { title: { type: "object", properties: { a: text } } } })).toContain("Record<string, unknown>");
  });

  it("offers the base URL itself", () => {
    expect(make({ "/": { get: { responses: answers() } } }, { reads: { "GET /": { ...plain, name: "root.get" } } }).problems).toBe("");
  });

  it("offers a file as a file when a $ref describes it", () => {
    const schemas = { File: { type: "string", format: "binary" } };
    const form = { type: "object", required: ["file"], properties: {
      file: { $ref: "#/components/schemas/File" }, more: { type: "array", items: { $ref: "#/components/schemas/File" } }, note: text,
    } };
    const { types, problems } = make({ "/a": { post: takes({ "multipart/form-data": { schema: form } }) } }, { writes: { "POST /a": { ...change, name: "a.add" } } }, { schemas });
    expect(problems).toBe("");
    expect(types()).toContain('FormFile<"file" | "more">');
    expect(types()).not.toMatch(/^ *(file|more)\??: /m);
    const parts = { allOf: [form, { type: "object" }] };
    expect(make({ "/a": { post: takes({ "multipart/form-data": { schema: parts } }) } }, { writes: { "POST /a": { ...change, name: "a.add" } } }, { schemas }).problems)
      .toContain("form combines schemas");
  });

  it("keeps the operations beside a path's $ref, and passes over extensions", () => {
    const { compiled, problems } = make({
      "/a/{id}": { $ref: "#/components/pathItems/Shared", parameters: [id], head: { responses: answers() } }, "x-notes": "not a path",
    }, { reads: { "GET /a/{id}": { ...plain, name: "a.get" } } }, { pathItems: { Shared: { get: { responses: answers() } } } });
    expect(problems).toBe("");
    expect([...compiled.operations.keys()]).toEqual(["GET /a/{id}", "HEAD /a/{id}"]);
    expect(compiled.testing.denied).toEqual(["HEAD /a/{id}"]);
  });

  it("sends the JSON media type a route takes, application/json where it is one of them", () => {
    const schema = { type: "object", properties: { a: text } };
    const type = (...types: string[]) => make({ "/a": { post: takes(Object.fromEntries(types.map(one => [one, { schema }]))) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } });
    expect(type("application/merge-patch+json").compiled.routes.routes[0]!.body).toMatchObject({ type: "application/merge-patch+json" });
    expect(type("application/json-patch+json", "application/json; charset=utf-8").compiled.routes.routes[0]!.body).not.toHaveProperty("type");
    expect(type("application/json-seq").problems).toContain("neither JSON nor a form");
  });

  it("refuses to bind through a read that needs a parameter nothing gives it", () => {
    const paths = {
      "/items/{id}": { get: { parameters: [id, query("scope", text, true)], responses: answers({ type: "object", properties: { account: text } }) },
        delete: { parameters: [id], responses: answers() } },
    };
    const rules = (fixed: object) => ({ bind: ["account"], reads: { "GET /items/{id}": { ...plain, name: "items.get", bind: { account: "response:account" }, query: ["scope"], ...fixed } },
      writes: { "DELETE /items/{id}": { ...change, name: "items.remove", bind: { account: { read: "GET /items/{id}", from: "response:account" } } } } });
    expect(make(paths, rules({})).problems).toContain('needs the query parameter "scope"');
    expect(make(paths, rules({ query: undefined, fixedQuery: { scope: "all" } })).problems).toBe("");
  });

  it.each([
    [{ allOf: [{ properties: { score: { type: "integer" } } }], unevaluatedProperties: text }, true],
    [{ allOf: [{ properties: { score: { type: "integer" } } }], unevaluatedProperties: true }, false],
    [{ $ref: "#/components/schemas/Score", unevaluatedProperties: false }, false],
    [{ allOf: [{ properties: { score: { type: "integer" } } }], unevaluatedProperties: false }, false],
    [{ oneOf: [{ properties: { score: { type: "integer" } } }], unevaluatedProperties: false }, true],
    [{ properties: { score: { type: "integer" } }, unevaluatedProperties: text }, false],
  ])("refuses unevaluatedProperties only where it means more than additionalProperties", (schema, refused) => {
    const { problems } = make({ "/a": { post: takes({ "application/json": { schema: { type: "object", ...schema } } }) } }, { writes: { "POST /a": { ...change, name: "a.add" } } },
      { schemas: { Score: { type: "object", properties: { score: { type: "integer" } } } } });
    if (refused) expect(problems).toContain("cannot check unevaluatedProperties"); else expect(problems).toBe("");
  });

  it("gives two groups whose names join to the same word an interface each", () => {
    const { types } = make({ "/a": { get: { responses: answers() } }, "/b": { get: { responses: answers() } } },
      { reads: { "GET /a": { ...plain, name: "records.lineItems.first" }, "GET /b": { ...plain, name: "recordsLineItems.second" } } });
    const made = types();
    const names = [...made.matchAll(/interface (RecordsLineItemsMethods\d*) /g)].map(([, name]) => name);
    expect(new Set(names).size).toBe(2);
    for (const name of names) expect(made.match(new RegExp(`: ${name};`, "g"))).toHaveLength(1);
  });
});
