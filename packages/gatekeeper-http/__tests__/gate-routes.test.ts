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
import { definePolicy, type AnyPolicy } from "../src/policy";
import { findRoute } from "../src/routes";
import { bodyProblem, filesOf, textProblem } from "../src/schema";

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
  it("writes each definition once, and gives the tests all of them", () => {
    const written = (name: string) => JSON.parse(readFileSync(join(fixture, "generated", name), "utf8"));
    const [routes, testing] = [written("routes.json"), written("routes.testing.json")];
    for (const [name, schema] of Object.entries(testing.definitions)) expect(schema).not.toEqual(routes.definitions[name]);
    const named = JSON.stringify(testing).matchAll(/"\$ref":"([^"]+)"/g);
    for (const [, name] of named) expect({ ...routes.definitions, ...testing.definitions }).toHaveProperty([name!]);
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
const takes = (content: object, required = true) => ({ requestBody: { required, content }, responses: answers() });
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
      .toMatch(/\(\{\s*name: string;\s*\} & Record<string, string \| "\[hidden\]">\)\[\]/);
  });

  it("asks about a marked field of a refusal that is passed on", () => {
    const refused = { type: "object", properties: { message: text, recovery: { type: "string", writeOnly: true } } };
    const at = (rule: object, more: object = {}) => make({ "/a": { get: { responses: { ...answers(), 422: answers(refused)[200] } } } },
      { ...more, reads: { "GET /a": { ...plain, name: "a.get", ...rule } } }).problems;
    expect(at({ providerErrors: true })).toContain("passes on what could be a credential: recovery");
    expect(at({ providerErrors: true }, { redact: ["recovery"] })).toBe("");
    expect(at({})).toBe("");
  });

  it.each([["additionalProperties", "unevaluatedProperties"], ["unevaluatedProperties", "additionalProperties"]])("lets additionalProperties decide in either order (%s first)", (first, second) => {
    const values: Record<string, boolean> = { additionalProperties: false, unevaluatedProperties: true };
    const schema = { type: "object", properties: { a: text }, [first]: values[first], [second]: values[second] };
    const { compiled } = make({ "/a": { post: takes({ "application/json": { schema } }) } }, { writes: { "POST /a": { ...change, name: "a.add" } } });
    expect(compiled.routes.routes[0]!.body!.schema.additionalProperties).toBe(false);
  });

  it("asks about a marked flag of a refusal, which its name does not hide", () => {
    const refused = { type: "object", properties: { has_token: { type: ["boolean", "null"], "x-forge-sensitive": true } } };
    const at = (more: object) => make({ "/a": { get: { responses: { ...answers(), 422: answers(refused)[200] } } } },
      { ...more, reads: { "GET /a": { ...plain, name: "a.get", providerErrors: true } } }).problems;
    expect(at({})).toContain("passes on what could be a credential: has_token");
    expect(at({ redact: ["has_token"] })).toBe("");
  });

  it("takes a field that is a text or a flag for a credential", () => {
    const schema = { type: "object", properties: { api_token: { anyOf: [text, { type: "boolean" }] } } };
    const at = (rule: object) => make({ "/a": { get: { responses: answers(schema) } } }, { reads: { "GET /a": { ...plain, name: "a.get", ...rule } } }).problems;
    expect(at({})).toContain("could be a credential: api_token");
    expect(at({ waive: { api_token: "for a test" } })).toBe("");
  });

  it("types a hidden field described beside a $ref as one", () => {
    const schema = { $ref: "#/components/schemas/Base", properties: { pin_code: { type: "number" } } };
    const { types } = make({ "/a": { get: { responses: answers(schema) } } }, { redact: ["pin_code"], reads: { "GET /a": { ...plain, name: "a.get" } } },
      { schemas: { Base: { type: "object", properties: { id: text } } } });
    expect(types()).toMatch(/pin_code\?: number \| "\[hidden\]"/);
  });

  it("lets a header that looks like a credential be waived", () => {
    const at = (waive: object) => make({ "/a": { get: { responses: answers() } } }, { reads: { "GET /a": { ...plain, name: "a.get", headers: ["X-Continuation-Token"], waive } } }).problems;
    expect(at({ "x-continuation-token": "A page" })).toBe("");
    expect(at({ "x-other-token": "A page" })).toContain("matches nothing");
  });

  it("asks about a marked flag that another answer has as text", () => {
    const flag = { type: "boolean", "x-forge-sensitive": true };
    const at = (first: object, second: object, rule: object = {}) => make({ "/a": { get: { responses: {
      ...answers(), 422: { description: "", content: { "application/json": { schema: { oneOf: [first, second].map(has_token => ({ type: "object", properties: { has_token } })) } } } },
    } } } }, { reads: { "GET /a": { ...plain, name: "a.get", providerErrors: true, ...rule } } }).problems;
    expect(at(flag, text)).toContain("passes on what could be a credential: has_token");
    expect(at(text, flag)).toContain("passes on what could be a credential: has_token");
  });

  it("fills in a bound field only as what every ID can be", () => {
    const at = (schema: object) => {
      const { types } = make({ "/a": { post: takes({ "application/json": { schema: { type: "object", required: ["project_id"], properties: { project_id: schema, note: text } } } }) } },
        { bind: ["project"], writes: { "POST /a": { ...change, name: "a.add", bind: { project: "body:project_id" } } } });
      return types();
    };
    expect(at(text)).toMatch(/project_id\?:/);
    expect(at({ type: "integer" })).toMatch(/project_id\?:/);
    expect(at({ oneOf: [{ type: "integer" }, text] })).toMatch(/project_id\?:/);
    expect(at({ oneOf: [{ type: "integer" }, { type: "string", enum: ["automatic"] }] })).toMatch(/project_id:/);
  });

  it("holds a query parameter to what it can check only where a caller or the policy can set it", () => {
    const odd = { name: "n", in: "query", schema: { type: "integer", if: { minimum: 1 }, else: { maximum: 5 } } };
    const at = (rule: object, more: object = {}) => make({ "/a": { post: { ...takes({ "application/json": { schema: { type: "object", properties: { note: text } } } }), parameters: [{ ...odd, ...more }] } } },
      { writes: { "POST /a": { ...change, name: "a.add", ...rule } } }).problems;
    expect(at({ query: [] })).toBe("");
    expect(at({})).toBe("");
    expect(at({ query: ["n"] })).toContain("cannot check");
    expect(at({ fixedQuery: { n: "1" } })).toContain("cannot check");
    expect(at({ query: [] }, { required: true })).toContain("cannot check");
  });

  it("lets nothing into a parameter that the policy did not offer when this was generated", () => {
    const { compiled } = make({ "/a": { get: { parameters: [{ name: "n", in: "query", schema: { type: "integer" } }], responses: answers() } } }, { reads: { "GET /a": { ...plain, name: "a.get", query: [] } } });
    for (const value of ["1", "abc", ""]) expect(textProblem(compiled.routes.routes[0]!.query.n!, "n", [value], {})).toBeDefined();
  });

  it("needs a schema for every JSON success, not just for one", () => {
    const at = (created: object, rule: object = {}) => make({ "/a": { get: { responses: { ...answers(), 201: { description: "", content: created } } } } },
      { reads: { "GET /a": { ...plain, name: "a.get", ...rule } } }).problems;
    expect(at({ "application/json": {} })).toContain("has no schema");
    expect(at({ "application/json": { schema: { type: "object" } } })).toBe("");
    expect(at({ "text/plain": {} })).toBe("");
    const empty = make({ "/a": { get: { responses: { ...answers(), 204: { description: "", content: { "application/json": {} } } } } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(empty.problems).toBe("");
  });

  it("leaves out a field that one part requires and another marks read-only", () => {
    const at = (...allOf: object[]) => {
      const { body } = make({ "/a": { post: takes({ "application/json": { schema: { allOf } } }) } }, { writes: { "POST /a": { ...change, name: "a.add" } } }).compiled.routes.routes[0]!;
      return (value: unknown) => bodyProblem(body!.schema, value, {});
    };
    const needs = { type: "object", required: ["id"], properties: { note: text } }, marked = { type: "object", properties: { id: { ...text, readOnly: true } } };
    for (const check of [at(needs, marked), at(marked, needs), at(needs, { allOf: [marked] })]) {
      expect(check({ note: "x" })).toBeUndefined();
      expect(check({ note: "x", id: "1" })).toContain("id");
    }
    // An alternative that the body is not says nothing of it.
    const either = at({ ...needs, properties: { a: text, b: text } }, { oneOf: [
      { type: "object", required: ["a"], properties: { a: text, id: text } },
      { type: "object", required: ["b"], properties: { b: text, id: { ...text, readOnly: true } } },
    ] });
    expect(either({ a: "x" })).toContain("id is required");
    expect(either({ b: "x" })).toBeUndefined();
    // Restated without the mark, it is what the change is about.
    const restated = at({ ...needs, properties: { id: text } }, marked);
    expect(restated({ id: "1" })).toBeUndefined();
    expect(restated({})).toContain("id is required");
  });

  it.each([
    [{ contentMediaType: "image/png" }, true], [{ contentMediaType: "application/octet-stream" }, true],
    [{ type: "string", contentMediaType: "image/png" }, false], [{ contentMediaType: "image/png", contentEncoding: "base64" }, false],
    [{ contentMediaType: "application/json" }, false],
  ])("takes a form field described as %j for a file: %s", (image, file) => {
    const made = make({ "/a": { post: takes({ "multipart/form-data": { schema: { type: "object", required: ["image"], properties: { image } } } }) } }, { writes: { "POST /a": { ...change, name: "a.add" } } });
    expect(filesOf(made.compiled.routes.routes[0]!.body!.schema.properties!.image!, {}) !== undefined).toBe(file);
    expect(made.types().includes("FormFile<\"image\">")).toBe(file);
  });

  it("asks for a base that is https", () => {
    expect(make({ "/a": { get: { responses: answers() } } }, { baseUrl: "http://t.test", reads: { "GET /a": { ...plain, name: "a.get" } } }).problems).toContain("baseUrl has to be https");
  });

  it("offers no query that only an object or null can fill", () => {
    const { compiled, types } = make({ "/a": { get: { parameters: [query("filter", { anyOf: [{ type: "object" }, { type: "null" }] })], responses: answers() } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(compiled.routes.routes[0]!.query).toEqual({});
    expect(types()).not.toContain("filter");
  });

  it("says that a map can hold a hidden value, and leaves it out of what hooks get", () => {
    const { types, policyTypes } = make({ "/a": { get: { responses: answers({ type: "object", additionalProperties: { type: "integer" } }) } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(types()).toContain('Record<string, number | "[hidden]">');
    expect(policyTypes()).toContain("Record<string, number>");
  });

  it("refuses an optional source in everyRead, which would leave a read open to all", () => {
    expect(make({ "/a": { get: { responses: answers() } } }, { everyRead: [{ account: "binding:account?" }], reads: { "GET /a": { ...plain, name: "a.get" } } }).problems)
      .toContain("cannot be optional");
  });

  it.each([{ minProperties: 1 }, { maxProperties: 2 }, { allOf: [{ minProperties: 1 }] }])("refuses unsent fields where the API counts them: %j", more => {
    expect(make({ "/a": { post: takes({ "application/json": { schema: { type: "object", properties: { a: text }, ...more } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add", unsent: { confirm: "Say yes" }, check: async () => undefined, subresources: [] } } }).problems).toContain("unsent needs a body");
  });

  it.each([[{ type: "object", properties: { id: text } }, false], [{ type: "array", items: text }, false], [{ type: "boolean" }, false],
    [{ type: "integer" }, true], [{ type: ["object", "null"] }, false], [{ anyOf: [{ type: "object" }, text] }, true], [{}, true]])("takes %j for an ID: %s", (owner, fits) => {
    const { problems } = make({ "/a": { get: { responses: answers({ type: "object", properties: { owner } }) } } }, { reads: { "GET /a": { ...plain, name: "a.get", subresources: [{ owner: "response:owner" }] } } });
    if (fits) expect(problems).not.toContain("cannot be an ID"); else expect(problems).toContain("cannot be an ID");
  });

  it("lets additionalProperties decide beside alternatives as well", () => {
    const schema = { type: "object", properties: { a: text }, additionalProperties: false, unevaluatedProperties: false, anyOf: [{ required: ["a"] }, { properties: { a: text } }] };
    expect(make({ "/a": { post: takes({ "application/json": { schema } }) } }, { writes: { "POST /a": { ...change, name: "a.add" } } }).problems).not.toContain("unevaluatedProperties");
  });

  it("offers no object for a query whose named type text can also fill", () => {
    const { types } = make({ "/a": { get: { parameters: [query("filter", { $ref: "#/components/schemas/Filter" })], responses: answers() } } }, { reads: { "GET /a": { ...plain, name: "a.get", query: ["filter"] } } },
      { schemas: { Filter: { oneOf: [text, { type: "object", properties: { deep: text } }] } } });
    expect(types()).toMatch(/filter\?: string;/);
  });

  it("offers no object for a query that text can also fill", () => {
    const filter = { oneOf: [text, { type: "object", properties: { deep: text } }, { $ref: "#/components/schemas/Filter" }] };
    const { types } = make({ "/a": { get: { parameters: [query("filter", filter)], responses: answers() } } }, { reads: { "GET /a": { ...plain, name: "a.get", query: ["filter"] } } },
      { schemas: { Filter: { type: "object", properties: { deep: text } } } });
    expect(types()).toMatch(/filter\?: string;/);
  });

  it("tells a hook that an optional body can be missing", () => {
    type Api = { "/a": { post: [{ path: "/a"; body?: { note?: string }; response: unknown }]; put: [{ path: "/a"; body: { note?: string }; response: unknown }] } };
    const write = { kind: { tag: "add", label: "Add" }, autoApprovable: false, retryPolicy: "never" as const, card: () => ({ title: "Add" }) };
    definePolicy<Api["/a"]>()({ provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], reads: {}, writes: {
      // @ts-expect-error -- `body` can be undefined here.
      "POST /a": { ...write, check: async ({ body }) => { void body.note; } },
      "PUT /a": { ...write, check: async ({ body }) => { void body.note; } },
    } });
  });

  it("lets a refusal be about no item only where the request names none", () => {
    const over = (path: string, rule: object) => make({ [path]: { get: { parameters: [...path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({ name, in: "path", required: true, schema: text })), responses: answers({ type: "object", properties: { id: text } }) } } },
      { bind: ["account"], reads: { [`GET ${path}`]: { ...plain, name: "a.get", providerErrors: "everyRead", ...rule } } }).problems;
    const at = (rule: object) => over("/a", { unbound: { account: "x" }, ...rule });
    expect(at({ subresources: [{ item: "query:q", more: "response:id" }] })).toContain("a refusal can be about it");
    expect(at({ subresources: [{ account: "binding:account" }] })).toBe("");
    expect(at({ subresources: [{ item: "response:id" }] })).toBe("");
    expect(at({ subresources: [() => []] })).toBe("");
    expect(over("/a/{id}", { subresources: [{ item: "path:id" }] })).toContain("a refusal can be about it");
    expect(over("/a/{id}", { subresources: [{ item: "response:id" }] })).toContain("takes id from the request");
    expect(over("/a/{account}", { subresources: [{ item: "response:id" }] })).toBe("");
    expect(over("/a/{account}", { subresources: [{ account: "path:account", item: "response:id" }] })).toBe("");
    const wide = { bind: ["account", "project"], reads: { "GET /a/{project}": { ...plain, name: "a.get", providerErrors: "everyRead", unbound: { account: "x" } } } };
    expect(make({ "/a/{project}": { get: { parameters: [{ ...id, name: "project" }], responses: answers() } } }, wide).problems).toContain("takes project from the request");
    expect(at({ bind: { account: { read: "GET /a", from: "response:id" } } })).toContain("has to ask whose item");
    expect(at({ subresources: [{ item: "response:id" }], providerErrors: true })).toContain("cannot pass on providerErrors");
    expect(at({ subresources: [{ item: "response:id" }], bind: { project: "response:id" } })).toContain("cannot pass on providerErrors");
  });

  it("takes a refusal's own scope from the request and the connection only", () => {
    const at = (subresources: unknown, rule: object = {}, failure: object = { type: "object", properties: { message: text } }) =>
      make({ "/a/{id}": { get: { parameters: [id], responses: { ...answers({ type: "object", properties: { id: text } }), 404: answers(failure)[200] } } } },
        { bind: ["account"], reads: { "GET /a/{id}": { ...plain, name: "a.get", unbound: { account: "x" }, subresources: [{ item: "response:id" }], providerErrors: { subresources }, ...rule } } }).problems;
    expect(at([{ account: "binding:account" }])).toBe("");
    expect(at([{ holder: "path:id" }, () => ["log/1"]])).toBe("");
    expect(at([{ item: "response:id" }])).toContain('providerErrors names "response:id"');
    expect(at([{ item: "path:other" }])).toContain("path:other");
    expect(at([{ item: "binding:other" }])).toContain("binding:other");
    expect(at([])).toContain("has to name whose data a refusal is");
    expect(at([() => ["log/1"]], { unbound: undefined, bind: { account: "response:id" } })).toContain("cannot pass on providerErrors");
    expect(at([() => ["log/1"]], {}, { type: "object", properties: { recovery: { type: "string", writeOnly: true } } })).toContain("passes on what could be a credential: recovery");
  });

  it("offers a refusal's scope no answer", () => {
    type Api = { "/a/{id}": { get: [{ path: "/a/{id}"; response: { id: string } }] } };
    const read = { title: "A", subresources: [{ item: "response:id" }] } as const;
    const scoped = () => definePolicy<Api["/a/{id}"]>()({ provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], writes: {}, reads: {
      "GET /a/{id}": { ...read, providerErrors: { subresources: [({ path }, binding) => [`log/${path.id}/${binding.account}`], { item: "path:id" }] } },
    } });
    definePolicy<Api["/a/{id}"]>()({ provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], writes: {}, reads: {
      // @ts-expect-error -- a refusal has no answer to read.
      "GET /a/{id}": { ...read, providerErrors: { subresources: [{ item: "response:id" }] } },
    } });
    definePolicy<Api["/a/{id}"]>()({ provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], writes: {}, reads: {
      // @ts-expect-error -- nor does a function get one.
      "GET /a/{id}": { ...read, providerErrors: { subresources: [(_input: unknown, _response: { id: string }, _binding: unknown) => ["log/1"]] } },
    } });
    definePolicy<Api["/a/{id}"]>()({ provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], writes: {}, reads: {
      // @ts-expect-error -- naming nothing is what "everyRead" says.
      "GET /a/{id}": { ...read, providerErrors: { subresources: [] } },
    } });
    expect(scoped().provider).toBe("T");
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

  const shaped = (schema: object, more: object = {}) => make({ "/a": { get: { responses: answers(schema) } } }, { reads: { "GET /a": { ...plain, name: "a.get", ...more } } });
  const marked = { type: "string", "x-forge-sensitive": true };

  it.each([["a value", marked], ["the entries of a list", { type: "array", items: marked }],
    ["the values of a map", { type: "object", additionalProperties: marked }]])("refuses %s marked as a credential, which has no name to hide it by", (_, schema) => {
    expect(shaped(schema).problems).toContain("only a field with a name can be hidden");
    const { problems } = make({ "/a": { get: { responses: { ...answers(), 422: answers(schema)[200] } } } }, { reads: { "GET /a": { ...plain, name: "a.get", providerErrors: true, subresources: [{ item: "path:id" }] } } });
    expect(problems).toContain("only a field with a name can be hidden");
  });

  it.each([{ prefixItems: [{ properties: { token: text } }] }, { patternProperties: { "^x": { properties: { token: text } } } },
    { contains: { properties: { token: text } } }, { dependentSchemas: { a: { properties: { token: text } } } }, JSON.parse('{"if":{},"then":{"properties":{"token":{"type":"string"}}}}'),
    { else: { properties: { token: text } } }, { type: "array", unevaluatedItems: { properties: { token: text } } }])("finds what could be a credential in %j", schema => {
    expect(shaped({ type: "object", properties: { list: schema } }).problems).toContain("could be a credential");
  });

  it("refuses two names that differ only in case, as the generator writes them alike", () => {
    const get = { responses: answers() };
    const { problems } = make({ "/a": { get }, "/b": { get } }, { reads: { "GET /a": { ...plain, name: "getURL" }, "GET /b": { ...plain, name: "getUrl.details" } } });
    expect(problems).toContain("Give one of them another name");
  });

  it("refuses a TRACE, which cannot be sent", () => {
    expect(make({ "/a": { trace: { responses: answers() } } }, { reads: { "TRACE /a": { ...plain, name: "a.trace" } } }).problems).toContain("TRACE");
  });

  it("refuses [*] outside bind", () => {
    const list = { type: "array", items: { type: "object", properties: { id: text } } };
    expect(shaped(list, { subresources: [{ item: "response:[*].id" }] }).problems).toContain("which only bind has");
    expect(shaped(list, { subresources: [{ item: "response:[].id" }] }).problems).toBe("");
  });

  it("does not follow the parameters of a route the policy leaves out", () => {
    const { problems } = make({ "/a": { get: { responses: answers() } }, "/b": { get: { parameters: [{ $ref: "#/nowhere" }], responses: answers() } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(problems).toBe("");
  });

  it.each(["application/*", "*/*"])("looks through an answer described as %s", type => {
    const { problems } = make({ "/a": { get: { responses: { 200: { description: "", content: { [type]: { schema: { type: "object", properties: { token: text } } } } } } } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(problems).toContain("could be a credential");
  });

  it("refuses to change an answer that is text", () => {
    const { problems } = make({ "/a": { get: { responses: answers() }, post: takes({ "application/json": { schema: { type: "object", properties: { note: text } } } }) } },
      { reads: { "GET /a": { ...plain, name: "a.get", text: true } }, writes: { "POST /a": { ...change, name: "a.add", subresources: [], overlay: { "GET /a": (live: unknown) => live } } } });
    expect(problems).toContain("which answers with text");
  });

  it("leaves null out of what a path or a query can hold", () => {
    const nullable = { type: "string", nullable: true };
    const { types } = make({ "/a": { get: { parameters: [query("q", nullable), query("ids", { type: "array", items: { type: ["integer", "null"] } })], responses: answers() } } },
      { reads: { "GET /a": { ...plain, name: "a.get", query: ["q", "ids"] } } });
    expect(types()).toMatch(/q\?: string;/);
    expect(types()).not.toMatch(/(q|ids)\?:[^;]*null/);
  });

  it.each([["GET /a", { 204: { description: "" } }], ["HEAD /a", answers()]])("types %s without a body as undefined, and needs no description of one", (route, responses) => {
    const { compiled, problems, types } = make({ "/a": { [route.split(" ")[0]!.toLowerCase()]: { responses } } }, { reads: { [route]: { ...plain, name: "a.ask" } } });
    expect(problems).toBe("");
    expect(compiled.routes.routes[0]!.empty).toBe(true);
    expect(types()).toContain("Promise<Read<undefined>>");
  });

  it("still asks about an answer that is neither JSON nor without a body", () => {
    const { problems } = make({ "/a": { get: { responses: { 200: { description: "", content: { "text/csv": {} } }, 204: { description: "" } } } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(problems).toContain("describes no JSON answer");
  });

  it("reserves a path by its decoded text, which is how a request is read", () => {
    const get = { responses: answers() };
    const reads = { "GET /items/{id}": { ...plain, name: "items.get" } };
    const { compiled } = make({ "/items/{id}": { get: { parameters: [id], ...get } }, "/items/caf%C3%A9": { get } }, { reads });
    expect(compiled.routes.reserved).toEqual(["GET /items/café"]);
    const { problems } = make({ "/items/{id}": { get: { parameters: [id], ...get } }, "/items/a%2Fb": { get } }, { reads });
    expect(problems).toContain("whose escaped text the gate cannot compare");
  });

  it("refuses an ID taken from a parameter that no caller can give", () => {
    const paths = { "/a": { get: { parameters: [query("folder", text)], responses: answers() } } };
    const asked = (more: object) => make(paths, { reads: { "GET /a": { ...plain, name: "a.get", subresources: [{ folder: "query:folder" }], ...more } } }).problems;
    expect(asked({ query: [] })).toContain("no caller can give");
    expect(asked({})).toBe("");
    expect(asked({ query: ["folder"] })).toBe("");
    expect(asked({ fixedQuery: { folder: "x" } })).toBe("");
  });

  it.each([{ type: "object", properties: { a: text } }, { type: "array", items: text }])("leaves out a form field that would be sent another way: %j", schema => {
    const form = (required: string[], encoding?: object) => make({ "/a": { post: takes({ "multipart/form-data": { schema: { type: "object", required, properties: { note: text, extra: schema } }, ...(encoding && { encoding }) } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } });
    expect(form(["extra"]).problems).toContain('form field "extra"');
    const left = form([]);
    expect(left.problems).toBe("");
    expect(Object.keys(left.compiled.routes.routes[0]!.body!.schema.properties!)).toEqual(["note"]);
    expect(form(["extra"], { extra: { contentType: "text/plain" } }).problems).toBe("");
  });

  it.each([
    { unevaluatedProperties: false, patternProperties: { "^x": { properties: { token: text } } } },
    { unevaluatedProperties: { properties: { token: text } } },
    { unevaluatedProperties: { properties: { token: text } }, additionalProperties: { type: "object" } },
    { $ref: "#/components/schemas/Any", unevaluatedProperties: false, patternProperties: { "^x": { properties: { token: text } } } },
  ])("looks past unevaluatedProperties for what could be a credential: %j", schema => {
    const { problems } = make({ "/a": { get: { responses: answers({ type: "object", ...schema }) } } },
      { reads: { "GET /a": { ...plain, name: "a.get" } } }, { schemas: { Any: { type: "object" } } });
    expect(problems).toContain("could be a credential");
  });

  it.each(["my%20export", "caf%C3%A9"])("reserves %s beside an offered path of the same decoded text or a parameter", escaped => {
    const get = { responses: answers() };
    const offered = escaped.startsWith("caf") ? "/caf\u00e9/{id}" : "/items/{id}";
    const denied = escaped.startsWith("caf") ? `/${escaped}/export` : `/items/${escaped}`;
    const { compiled } = make({ [offered]: { get: { parameters: [id], ...get } }, [denied]: { get } }, { reads: { [`GET ${offered}`]: { ...plain, name: "a.get" } } });
    expect(compiled.routes.reserved).toEqual([`GET ${decodeURIComponent(denied)}`]);
    const [, ...segments] = decodeURIComponent(denied).split("/");
    expect(findRoute(compiled.routes, "GET", segments)).toBeUndefined();
    expect(findRoute(compiled.routes, "GET", [segments[0]!, "7"])).toBeDefined();
  });

  it("does not take an escaped literal for a parameter", () => {
    const get = { responses: answers() };
    const { problems } = make({ "/{id}": { get: { parameters: [id], ...get } }, "/%7Bid%7D": { get } }, { reads: { "GET /{id}": { ...plain, name: "a.get" } } });
    expect(problems).toContain("whose escaped text the gate cannot compare");
  });

  it("takes a success for what it says of itself, whatever an error looks like", () => {
    const failed = { default: { description: "", content: { "application/json": { schema: { type: "object", properties: { message: text } } } } } };
    const of = (success: object) => make({ "/a": { get: { responses: { 200: { description: "", ...success }, ...failed } } } }, { reads: { "GET /a": { ...plain, name: "a.get" } } });
    expect(of({}).compiled.routes.routes[0]!.empty).toBe(true);
    expect(of({ content: { "application/json": {} } }).problems).toContain("describes no JSON answer");
    expect(of({ content: { "text/csv": {} } }).problems).toContain("describes no JSON answer");
  });

  it.each(["default", "enum", "example"])("follows the $ref of a field called %s", name => {
    const { types } = make({ "/a": { get: { responses: answers({ type: "object", properties: { [name]: { $ref: "#/components/schemas/Plain" } } }) } } },
      { reads: { "GET /a": { ...plain, name: "a.get" } } }, { schemas: { Plain: { type: "object", properties: { width: text } } } });
    expect(types()).toContain("width?: string");
  });
});

describe("what the compiler refuses that the gate could not hold", () => {
  const nothing = { 204: { description: "" } };
  it("takes no path for limited that only everyRead names", () => {
    const at = (more: object) => make({ "/a/{account}": { get: { parameters: [{ ...id, name: "account" }], responses: answers() } } },
      { reads: { "GET /a/{account}": { ...plain, name: "a.get", providerErrors: "everyRead", ...more } } }).problems;
    expect(at({})).toContain("takes account from the request");
    expect(at({ subresources: [{ account: "path:account" }] })).toContain("names its item in the request");
    expect(at({ bind: { account: "path:account" } })).toBe("");
  });

  it("refuses unsent fields on a change without a body to hold them", () => {
    const at = (method: string) => make({ "/a": { [method]: { responses: answers() } } },
      { writes: { [`${method.toUpperCase()} /a`]: { ...change, name: "a.go", unsent: { confirm: "Say yes" }, check: async () => undefined, subresources: [] } } }).problems;
    expect(at("get")).toContain("no body to carry");
    expect(at("delete")).toBe("");
  });

  it("refuses a form whose schema rules out what its files and text make together", () => {
    const file = { type: "string", format: "binary" };
    const at = (more: object) => make({ "/a": { post: takes({ "multipart/form-data": { schema: { type: "object", properties: { file, note: text }, ...more } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } }).problems;
    expect(at({ not: { required: ["file", "note"] } })).toContain("combines schemas");
    expect(at({})).toBe("");
  });

  it("refuses to change an answer without a body", () => {
    const at = (responses: object) => make({ "/a": { get: { responses }, post: { responses: nothing } } },
      { reads: { "GET /a": { ...plain, name: "a.get" } }, writes: { "POST /a": { ...change, name: "a.add", subresources: [], overlay: { "GET /a": (live: unknown) => live } } } }).problems;
    expect(at(nothing)).toContain("answers without a body");
    expect(at({ ...answers(), ...nothing })).toBe("");
  });

  it("asks about a marked header that a read passes on, wherever the mark is", () => {
    const at = (header: object, more: object = {}, components: object = {}) => make({ "/a": { get: { responses: { ...answers(), 429: { description: "", headers: { "X-Recovery": header } } } } } },
      { reads: { "GET /a": { ...plain, name: "a.get", headers: ["x-recovery"], ...more } }, ...("redact" in more && { redact: more.redact }) }, components).problems;
    const marked = { schema: { ...text, "x-forge-sensitive": true } };
    expect(at({ schema: text })).toBe("");
    const contained = { content: { "text/plain": marked } };
    const beside = { schema: { $ref: "#/components/schemas/Plain" }, "x-forge-sensitive": true };
    for (const header of [marked, { schema: text, "x-forge-sensitive": true }, contained, beside]) {
      expect(at(header, {}, { schemas: { Plain: text } })).toContain('passes on the header "X-Recovery"');
    }
    expect(at({ $ref: "#/components/headers/R" }, {}, { headers: { R: { schema: { $ref: "#/components/schemas/S" } } }, schemas: { S: marked.schema } })).toContain("X-Recovery");
    expect(at(marked, { headers: ["link"] })).toBe("");
    expect(at(marked, { waive: { "x-recovery": "A page" } })).toBe("");
    expect(at(marked, { redact: ["X-Recovery"] })).toBe("");
  });

  it("keeps what stands beside a $ref in the method it writes", () => {
    const fields = { $ref: "#/components/schemas/A/properties/in", required: ["name"], properties: { name: text } };
    const types = make({ "/a": { post: takes({ "application/json": { schema: fields } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } },
      { schemas: { A: { properties: { in: { type: "object", properties: { note: text } } } } } }).types();
    expect(types).toContain("name: string");
    expect(types).toContain("note?: string");
  });

  it("prints `null` for a $ref that allows it, and each schema once however they lead to each other", () => {
    const names = Array.from({ length: 6 }, (_, at) => `M${at}`);
    const schemas = Object.fromEntries(names.map(name => [name, { type: "object", properties:
      Object.fromEntries(names.map(other => [other.toLowerCase(), { $ref: `#/components/schemas/${other}`, nullable: true }])) }]));
    const types = make({ "/a": { get: { responses: answers({ $ref: "#/components/schemas/M0" }) } } },
      { reads: { "GET /a": { ...plain, name: "a.get" } } }, { schemas }).types();
    expect(types).toMatch(/m1\?: M1 \| null;/);
    expect(types.length).toBeLessThan(10_000);
  });

  it("keeps the fields of a body that points inside another schema when `unsent` adds one", () => {
    const schemas = { A: { type: "object", properties: { in: { allOf: [{ type: "object", properties: { note: text } }], type: "object", required: ["label"], properties: { label: text } } } } };
    const types = make({ "/a": { post: takes({ "application/json": { schema: { $ref: "#/components/schemas/A/properties/in" } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add", check: async () => undefined, unsent: { confirm: "Say yes" } } } }, { schemas }).types();
    for (const field of ["label: string", "note?: string", "confirm?: string"]) expect(types).toContain(field);
  });

  it("keeps what stands beside a body's $ref when `unsent` adds a field", () => {
    const schemas = { A: { type: "object", properties: { name: text, note: text } } };
    const types = make({ "/a": { post: takes({ "application/json": { schema: { $ref: "#/components/schemas/A", required: ["name"] } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add", check: async () => undefined, unsent: { confirm: "Say yes" } } } }, { schemas }).types();
    for (const field of ["name: string", "note?: string", "confirm?: string"]) expect(types).toContain(field);
  });

  it("refuses a parameter named body beside a body", () => {
    const at = (rule: object) => make({ "/a": { post: {
      ...takes({ "application/json": { schema: { type: "array", items: text } } }), parameters: [query("body", text)],
    } } }, { writes: { "POST /a": { ...change, name: "a.add", ...rule } } }).problems;
    expect(at({ query: ["body"] })).toContain('has a parameter named "body" beside its body');
    for (const rule of [{}, { fixedQuery: { body: "x" } }]) expect(at(rule)).not.toContain("beside its body");
  });

  it("does not promise an answer a field that is only sent, wherever that is said", () => {
    const schemas = {
      Secret: { type: "string", writeOnly: true },
      A: { type: "object", required: ["id", "key", "token", "pin"], properties: {
        id: text, key: { ...text, writeOnly: true, description: "Signs what the webhook delivers." },
        token: { $ref: "#/components/schemas/Secret" }, pin: { allOf: [{ $ref: "#/components/schemas/Secret" }] },
      } },
    };
    const A = { $ref: "#/components/schemas/A" };
    const body = takes({ "application/json": { schema: { type: "object", properties: { one: A } } } });
    const made = make({ "/a": { get: { responses: answers(A) }, post: body } }, {
      redact: ["key", "token", "pin"],
      reads: { "GET /a": { ...plain, name: "a.get" } }, writes: { "POST /a": { ...change, name: "a.add" } },
    }, { schemas });
    for (const types of [made.types(), made.policyTypes()]) {
      const [answer, request] = ["A", "AInput"].map(name => new RegExp(`export type ${name} = \\{[^}]*\\}`).exec(types)![0]);
      expect(answer).toContain("id: string");
      for (const field of ["key", "token", "pin"]) {
        expect(answer).toContain(`${field}?: `);
        expect(request).toContain(`${field}: `);
      }
      expect(types).toContain("Signs what the webhook delivers.");
      expect(types).not.toContain(String.fromCharCode(0xe002));
    }
    expect(made.types().match(/\| "\[hidden\]"/g)).toHaveLength(3);
  });

  it("refuses to limit a change by a field that is only checked", () => {
    const at = (bind: object) => make({
      "/a": { post: takes({ "application/json": { schema: { type: "object", properties: { note: text } } } }) },
      "/i/{id}": { get: { parameters: [id], responses: answers() } },
    }, { bind: ["account"], reads: { "GET /i/{id}": { ...plain, name: "i.get", bind: { account: "response:id" } } }, writes: { "POST /a": {
      ...change, name: "a.add", check: async () => undefined, unsent: { confirm: "Say yes" }, bind,
    } } }).problems;
    expect(at({ account: "body:confirm" })).toContain('"body:confirm" is checked and never sent');
    expect(at({ account: { read: "GET /i/{id}", from: "response:id", with: { id: "body:confirm" } } })).toContain("never sent");
    expect(at({ account: "body:note" })).not.toContain("never sent");
  });

  it("takes an optional form whole or not at all", () => {
    const at = (required: string[], needed = false) => make({ "/a": { post: {
      ...takes({ "multipart/form-data": { schema: { type: "object", required, properties: { label: text, file: { type: "string", format: "binary" } } } } }, needed),
    } } }, { writes: { "POST /a": { ...change, name: "a.add" } } }).types().replace(/\s+/g, " ");
    expect(at(["label", "file"])).toMatch(/request\?: \{ \} & \(\{ body: \{ label: string; \}; \/\*\* Has to hold "file"\. \*\/ files: FormFile<"file">\[\]; \} \| \{ body\?: undefined; files\?: undefined \}\)/);
    expect(at(["label"])).toMatch(/body: \{ label: string; \}; files\?: FormFile/);
    expect(at(["file"])).toContain('Has to hold "file", if any of the form is sent. */ files?: FormFile');
    expect(at(["label", "file"], true)).toMatch(/request: \{ label: string; \/\*\* Has to hold "file"\. \*\/ files: FormFile/);
  });

  it("refuses a JSON body it has no schema for", () => {
    const at = (media: object) => make({ "/a": { post: takes({ "application/json": media }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } }).problems;
    expect(at({})).toContain("its body has no schema");
    expect(at({ schema: {} })).toBe("");
  });

  it("says when a change with refusedBy can succeed without a body", () => {
    const empty = (responses: object, rule: object): unknown => make({ "/a": { post: { responses } } },
      { writes: { "POST /a": { ...change, name: "a.add", ...rule } } }).compiled.routes.routes[0]!.empty;
    const none = { 204: { description: "" } };
    const refusedBy = () => undefined;
    expect([empty(none, { refusedBy }), empty({ ...answers({}), ...none }, { refusedBy })]).toEqual([true, true]);
    expect([empty(answers({}), { refusedBy }), empty(none, {})]).toEqual([undefined, undefined]);
  });

  it("refuses two labels for one tag", () => {
    const at = (label: string) => make(
      { "/a": { post: { responses: answers() } }, "/b": { post: { responses: answers() } } },
      { writes: {
        "POST /a": { ...change, name: "a.add" },
        "POST /b": { ...change, name: "b.add", kind: { tag: "add", label } },
      } }).problems;
    expect(at("Add")).toBe("");
    const { kind: _, ...bare } = { ...change, name: "a.add" };
    expect(make({ "/a": { post: { responses: answers() } } }, { writes: { "POST /a": bare } }).problems).toContain("has no kind");
    expect(at("Append")).toContain('calls "add" "Append", which POST /a calls "Add"');
  });

  it("notes a success with no body where the rule needs a field of it", () => {
    const at = (rule: object, more: object = nothing) => make(
      { "/a": { get: { responses: { ...answers(), ...more } } } },
      { reads: { "GET /a": { ...plain, name: "a.get", ...rule } } }).compiled.notes.join();
    expect(at({ subresources: [{ item: "response:id" }] })).toContain('no "response:id"');
    expect(at({ subresources: [{ item: "response:id?" }] })).not.toContain("no body");
    expect(at({ subresources: [{ item: "response:id" }] }, {})).not.toContain("no body");
  });

  it("asks about a marked field inside a header that holds JSON", () => {
    const content = { "application/json": {
      schema: { type: "object", properties: { key: { ...text, "x-forge-sensitive": true } } },
    } };
    const at = (more: object) => make(
      { "/a": { get: { responses: { 200: { ...(answers() as any)[200], headers: { "X-Info": { content } } } } } } },
      { reads: { "GET /a": { ...plain, name: "a.get", headers: ["X-Info"], ...more } } }).problems;
    expect(at({})).toContain('passes on the header "X-Info"');
    expect(at({ waive: { "x-info": "A page" } })).toBe("");
  });

  it("offers the card's preview to the frame, and not to an agent", () => {
    const compare = async () => ({ comparison: [], subresources: [] });
    const spec = make({ "/a": { post: { responses: answers() } } },
      { writes: { "POST /a": { ...change, name: "a.add", compare, subresources: [] } } });
    expect(spec.types()).not.toContain("previewChange");
    expect(readFileSync(join(fixture, "generated", "caller.ts"), "utf8")).toContain("previewChange(");
  });

  it("follows a $ref to a schema that is only true or false, and no loop", () => {
    const at = (schemas: object) => make({ "/a": { get: { responses: answers({ type: "object", properties: { any: { $ref: "#/components/schemas/A" } } }) } } },
      { reads: { "GET /a": { ...plain, name: "a.get" } } }, { schemas });
    expect(at({ A: true }).problems).toBe("");
    expect(at({ A: { $ref: "#/components/schemas/B" }, B: false }).problems).toBe("");
    expect(at({ A: true }).types()).toContain("any?:");
    expect(() => at({ A: { $ref: "#/components/schemas/B" }, B: { $ref: "#/components/schemas/A" } })).toThrow("cannot be followed");
    expect(() => at({})).toThrow("points to nothing");
  });

  it("describes no body beside the files of a form that has nothing else", () => {
    const file = { type: "string", format: "binary" };
    const at = (properties: object) => make({ "/a": { post: takes({ "multipart/form-data": { schema: { type: "object", required: ["file"], properties } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } }).types();
    expect(at({ file })).toMatch(/add\(request: \{[^}]*files: FormFile/);
    expect(at({ file })).not.toContain("body");
    expect(at({ file, note: text })).toContain("note?:");
    // One whose files are all optional can be sent without any, which only a body says.
    const optional = make({ "/a": { post: takes({ "multipart/form-data": { schema: { type: "object", properties: { file } } } }) } },
      { writes: { "POST /a": { ...change, name: "a.add" } } }).types();
    expect(optional).toContain("body:");
  });
});
