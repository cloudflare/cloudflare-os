import { describe, expect, it } from "vitest";
import { parse } from "@cloudflare/forge";
import { compile } from "../forge/gate/compile";
import { describe as describeForForge } from "../forge/gate/document";
import { files } from "../forge/plugin/index";
import { call, type CallShape, type FormRequest } from "../src/caller";
import { createHttpGate, NotSent, Refused } from "../src/gate";
import type { AnyPolicy } from "../src/policy";
import { FakeQueue, memoryStorage } from "../src/testing";

const text = { type: "string" };
const answers = (schema: object = { type: "object" }) =>
  ({ responses: { 200: { description: "", content: { "application/json": { schema } } } } });
const takes = (schema: object) => ({ requestBody: { required: true, content: { "application/json": { schema } } } });
const read = { title: "T", subresources: "everyRead" };
const write = { kind: { tag: "t", label: "T" }, autoApprovable: true, retryPolicy: "never", card: () => ({ title: "T" }) };

const policyOf = (rules: object): AnyPolicy =>
  ({ provider: "V", baseUrl: "https://v.test", everyRead: [{ account: "binding:account" }], reads: {}, ...rules }) as never;

async function open(paths: object, rules: object, reply: () => Response = () => Response.json({}), binding: Record<string, string | undefined> = { account: "a" }) {
  const policy = policyOf(rules);
  const queue = new FakeQueue();
  const sent: Request[] = [];
  const gate = createHttpGate({
    policy, routes: compile({ openapi: "3.0.0", paths }, policy, "").routes, binding, storage: memoryStorage(), vendorId: "v",
    connect: async () => ({ generation: "one", headers: {}, secrets: [] }),
    fetch: async request => { sent.push(request.clone() as Request); return reply(); },
  });
  const session = await gate.open(queue.stub());
  return { queue, sent, session, call: (shape: CallShape, request?: unknown) => call(session, shape, request as FormRequest) };
}

describe("a generated method's call", () => {
  const paths = {
    "/i": { get: { parameters: [
      { name: "ids", in: "query", explode: false, schema: { type: "array", items: text } },
      { name: "q", in: "query", schema: text },
    ], ...answers() } },
    "/i/{i}": { put: {
      parameters: [{ name: "i", in: "path", required: true, schema: text }],
      ...takes({ type: "object", properties: { body: text, size: { type: "number", nullable: true }, map: { type: "object" } } }), ...answers(),
    } },
    "/list": { post: { ...takes({ type: "array", items: text }), ...answers() } },
  };
  const rules = { reads: { "GET /i": read }, writes: { "PUT /i/{i}": write, "POST /list": write } };
  const LIST: CallShape = { route: "GET /i", query: ["ids", "q"] };
  const PUT: CallShape = { route: "PUT /i/{i}", change: true, path: ["i"], body: "fields", required: true };

  it("refuses a wrong field as a bad request, not as a missing sign-in", async () => {
    const session = { binding: {}, request: async () => { throw new Error("Asked."); } } as any;
    for (const request of [{}, { i: undefined }, { i: "1", more: "x" }]) {
      const error = await (async () => call(session, { ...PUT, body: undefined, required: undefined } as any, request as any))().catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Refused);
      expect(error).not.toBeInstanceOf(NotSent);
      expect(error).toMatchObject({ status: 422 });
    }
  });

  it("sends each field where it goes, one named `body` included", async () => {
    const { call, queue } = await open(paths, rules);
    expect(await call(PUT, { i: "1", body: "hello", size: undefined })).toEqual({ queued: true, actionId: 1, repeated: false });
    const card = JSON.stringify(queue.submitted[0]!.description);
    expect(card).toContain("/i/1");
    expect(card).toContain("hello");
    await call({ route: "POST /list", change: true, body: "whole", required: true }, { body: ["a"] });
    expect(queue.submitted).toHaveLength(2);
  });

  it("leaves out what is undefined, and joins a list the API wants joined", async () => {
    const { call, sent } = await open(paths, rules);
    expect(await call(LIST, { q: undefined, ids: ["a", "b"] })).toEqual({ data: {} });
    expect(new URL(sent[0]!.url).search).toBe("?ids=a%2Cb");
  });

  it.each([
    ["a field the method does not take", LIST, { other: "1" }, "takes no"],
    ["a comma inside one of a joined list", LIST, { ids: ["a,b"] }, "cannot contain"],
    ["an object in the query", LIST, { q: { a: 1 } }, "has to be text"],
    ["a number JSON lacks", PUT, { i: "1", size: NaN }, "cannot carry"],
    ["a Map", PUT, { i: "1", map: new Map([["a", 1]]) }, "cannot carry"],
    ["a function", PUT, { i: "1", body: () => "x" }, "cannot carry"],
    ["a field the API does not have", PUT, JSON.parse('{ "i": "1", "__proto__": { "body": "x" } }'), "__proto__"],
  ])("refuses %s", async (_, shape, request, why) => {
    const { call, sent, queue } = await open(paths, rules);
    await expect(call(shape, request)).rejects.toThrow(why);
    expect([...sent, ...queue.submitted]).toEqual([]);
  });

  it("refuses a joined list given twice, of which the rules would see one", async () => {
    const { session, sent } = await open(paths, rules);
    expect((await session.fetch(new Request("https://v.test/i?ids=a&ids=b"))).status).toBe(422);
    expect(sent).toEqual([]);
  });

  it("answers with the headers a policy passes on, and no others", async () => {
    const { call } = await open(paths, { reads: { "GET /i": { ...read, headers: ["link"] } } },
      () => Response.json({}, { headers: { link: "<next>", "retry-after": "1" } }));
    expect(await call({ ...LIST, headers: ["link"] }, {})).toEqual({ data: {}, headers: { link: "<next>" } });
  });
});

it.each([
  [{}, "no", "no such item"], [{ "retry-after": "9" }, "no", "could not be checked"], [{ "x-ratelimit-remaining": "0" }, "no", "could not be checked"],
  [{}, "You have exceeded a secondary rate limit", "could not be checked"],
])("takes a 403 with %j and %j for what it is", async (headers, text, why) => {
    const { call } = await open({ "/a": { post: answers() } },
      { writes: { "POST /a": { ...write, check: async (_: unknown, get: (path: string) => Promise<unknown>) => void await get("/x") } } },
      () => new Response(text, { status: 403, headers: headers as Record<string, string> }));
    await expect(call({ route: "POST /a" })).rejects.toThrow(why);
  });

describe("a value the binding fixes", () => {
  const paths = {
    "/p/{project}": { get: {
      parameters: [
        { name: "project", in: "path", required: true, schema: { type: "integer" } },
        { name: "team[]", in: "query", schema: { type: "array", items: text } },
      ], ...answers(),
    } },
    "/i": { post: { ...takes({ type: "object", required: ["project_id"], properties: { project_id: { type: "integer" }, to: text } }), ...answers() } },
  };
  const rules = {
    bind: ["project", "team"],
    reads: { "GET /p/{project}": { ...read, bind: { team: "query:team[]" } } },
    writes: { "POST /i": { ...write, bind: { project: "body:project_id" }, unbound: { team: "None" } } },
  };
  const GET: CallShape = { route: "GET /p/{project}", path: ["project"], query: ["team[]"], fixed: { project: ["project"], "team[]": ["team"] } };
  const POST: CallShape = { route: "POST /i", change: true, body: "fields", required: true, fixed: { project_id: ["project"] }, numbers: ["project_id"] };
  const bound = { account: "a", project: "7", team: "T" };
  const reply = () => Response.json({});

  it("is filled in where it is left out", async () => {
    const { call, sent, queue } = await open(paths, rules, reply, bound);
    await call(GET);
    expect(sent[0]!.url).toBe("https://v.test/p/7?team%5B%5D=T");
    expect(await call(POST, { to: "x" })).toMatchObject({ queued: true });
    expect(JSON.stringify(queue.submitted[0]!.description)).toContain("7");
  });

  it.each<[string, object, object | undefined]>([
    ["a number by $ref", { $ref: "#/components/schemas/Id" }, { project_id: 7 }],
    ["one of some numbers", { enum: [7, 8] }, { project_id: 7 }],
    ["a number or null", { type: ["integer", "null"] }, { project_id: 7 }],
    ["text or a number", { anyOf: [text, { type: "integer" }] }, { project_id: "7" }],
    ["a list", { type: "array", items: text }, undefined],
  ])("is filled in as %s, or asked for", async (_, schema, body) => {
    const doc = { openapi: "3.1.0", components: { schemas: { Id: { type: "integer" } } }, paths: {
      "/i": { post: { ...takes({ type: "object", required: ["project_id"], properties: { project_id: schema } }), ...answers() } },
    } };
    const policy = policyOf({ bind: ["project"], writes: { "POST /i": { ...write, name: "i.add", bind: { project: "body:project_id" } } } });
    const compiled = compile(doc, policy, "");
    const made = files(parse(JSON.stringify(describeForForge(doc, policy, compiled, "Session").doc)));
    const [types, caller] = ["session.d.ts", "caller.ts"].map(name => made.find(({ path }) => path === name)!.content as string);
    const shape = JSON.parse(/call\(this\.#session, (\{.*\}), request\)/.exec(caller!)![1]!) as CallShape;
    expect(/project_id\?:/.test(types!)).toBe(body !== undefined);
    const sent: unknown[] = [];
    const gate = createHttpGate({
      policy, routes: compiled.routes, binding: { account: "a", project: "7" }, storage: memoryStorage(), vendorId: "V",
      connect: async () => ({ generation: "one", headers: {}, secrets: [] }),
      fetch: async request => { sent.push(await request.json()); return Response.json({}); },
    });
    const asked = call(await gate.open(new FakeQueue().stub()), shape, {} as FormRequest);
    if (!body) return expect(asked).rejects.toThrow("project_id");
    await asked;
    expect(await gate.applyActions({ branch: null }, [1])).toEqual({ applied: [1] });
    expect(sent).toEqual([body]);
  });

  it("is refused where it is another", async () => {
    const { call, sent, queue } = await open(paths, rules, reply, bound);
    await expect(call(GET, { project: 8 })).rejects.toThrow();
    await expect(call(GET, { "team[]": ["T", "U"] })).rejects.toThrow();
    await expect(call(POST, { project_id: 8 })).rejects.toThrow();
    expect([...sent, ...queue.submitted]).toEqual([]);
  });

  it("is not filled in for a lookup that found nothing", async () => {
    const { call, sent, queue } = await open(paths, rules, reply, bound);
    await expect(call(GET, { project: undefined })).rejects.toThrow('"project" is undefined');
    await expect(call(POST, { project_id: undefined })).rejects.toThrow('"project_id" is undefined');
    expect([...sent, ...queue.submitted]).toEqual([]);
  });

  it("is still the caller's to give where the binding leaves it open", async () => {
    const { call, sent } = await open(paths, rules, reply, { account: "a", project: undefined, team: undefined });
    await expect(call(GET)).rejects.toThrow('needs "project"');
    expect(sent).toEqual([]);
    await call(GET, { project: 8 });
    expect(sent[0]!.url).toBe("https://v.test/p/8");
  });
});

describe("a method's name", () => {
  const described = (operations: Record<string, { id?: string; tag?: string; name?: string }>, schema?: object, policy: object = {}) => {
    const paths = Object.fromEntries(Object.entries(operations).map(([path, { id, tag }]) =>
      [path, { get: { operationId: id, ...(tag && { tags: [tag] }), ...answers(schema) } }]));
    const rules = policyOf({ ...policy, reads: Object.fromEntries(Object.entries(operations).map(([path, { name }]) =>
      [`GET ${path}`, { ...read, ...(name && { name }) }])) });
    const doc = { openapi: "3.0.0", paths };
    return describeForForge(doc, rules, compile(doc, rules, ""), "Session");
  };

  it.each([
    ["listIssues", "Issues", "issues.list"],
    ["issues/list-comments", "issues", "issues.listComments"],
    ["retrieve-a-page", "Pages", "pages.retrieve"],
    ["getCurrentUser", "Users", "users.getCurrent"],
    ["search", "Search", "search.search"],
    ["listThings", undefined, "listThings"],
  ])("%s tagged %s is %s", (id, tag, name) => {
    expect([...described({ "/a": { id, tag } }).names.values()]).toEqual([name]);
  });

  it("does not change when a policy offers another route", () => {
    const { names, problems } = described({ "/a": { id: "getApp", tag: "Apps" }, "/b": { id: "getApps", tag: "Apps" } });
    expect(names.get("GET /a")).toBe("apps.get");
    expect(problems.join()).toContain('GET /b: is called "apps.get", and GET /a is "apps.get"');
  });

  it.each([
    [{ "/a": { id: undefined } }, "no operationId"],
    [{ "/a": { name: "issues.then" } }, "RPC stub"],
    [{ "/a": { name: "Issues list" } }, "cannot be called"],
    [{ "/a": { name: "issues" }, "/b": { name: "issues.list" } }, "another name"],
  ])("has to be one RPC can carry: %j", (operations, why) => {
    expect(described(operations).problems.join()).toContain(why);
  });

  it("types a field as hidden where the gate hides it", () => {
    const schema = { type: "object", properties: { has_token: { type: "boolean" }, token: text, secret: text, title: text } };
    const { doc } = described({ "/a": { id: "a" } }, schema, { redact: ["title"] });
    const { properties } = (doc.paths as any)["/a"].get.responses[200].content["application/json"].schema;
    expect(Object.keys(properties).filter(name => properties[name]["x-forge-sensitive"])).toEqual(["token", "secret", "title"]);
  });
});
