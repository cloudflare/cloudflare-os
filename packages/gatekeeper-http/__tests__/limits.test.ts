import { describe, expect, it, vi } from "vitest";
import { compile } from "../forge/gate/compile";
import { lint } from "../forge/gate/lint";
import { createHttpGate, type HttpGateOptions } from "../src/gate";
import type { AnyPolicy, Subresource } from "../src/policy";
import { subresourceIds } from "../src/routes";
import { createGateSecurityTests, FakeQueue, memoryStorage } from "../src/testing";

// Small policies for cases the self-test's gatekeeper does not have.

const MAIN = { branch: null };
const TOKEN = "tok/en==";
const json = (schema: object = { type: "object" }) => ({ responses: { 200: { description: "", content: { "application/json": { schema } } } } });
const body = (properties: object) => ({ requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties } } } } });
const text = { type: "string" };
const path = (name: string) => ({ name, in: "path", required: true, schema: text });
const read = { title: "T", subresources: "everyRead" };
const write = { kind: { tag: "t", label: "T" }, autoApprovable: true, retryPolicy: "never", card: () => ({ title: "T" }) };

function build(paths: object, rules: object) {
  const policy = { provider: "V", baseUrl: "https://v.test", everyRead: [{ account: "binding:account" }], reads: {}, ...rules } as unknown as AnyPolicy;
  const compiled = compile({ openapi: "3.0.0", paths }, policy, "");
  return { policy, compiled, problems: lint(policy, compiled) };
}
async function start(paths: object, rules: object, respond: (request: Request) => Response | Promise<Response>, options: Partial<HttpGateOptions> = {}) {
  const { policy, compiled, problems } = build(paths, rules);
  const queue = new FakeQueue();
  const sent: Request[] = [];
  const gate = createHttpGate({
    policy, routes: compiled.routes, binding: { account: "a" }, storage: memoryStorage(), vendorId: "v",
    connect: async () => ({ generation: "one", headers: { authorization: `Bearer ${TOKEN}` }, secrets: [TOKEN] }),
    fetch: async request => { sent.push(request.clone() as Request); return respond(request); },
    ...options,
  });
  const session = await gate.open(queue.stub());
  const ask = (route: string, call: object = {}) => session.request({ route, ...call });
  const why = (route: string, call: object = {}) => ask(route, call).then(() => undefined, (error: Error) => error.message);
  return { gate, queue, sent, ask, why, problems };
}

describe("the binding", () => {
  const paths = { "/p/{project}": { get: { parameters: [path("project")], ...json() } } };
  const rules = { bind: ["project"], reads: { "GET /p/{project}": read } };
  it.each([[{ account: "a" }], [{ account: "a", projectId: "web" }], [{ account: "a", project: "" }], [{ account: undefined, project: "web" }]])(
    "has to give every name: %j", async binding => {
      await expect(start(paths, rules, () => Response.json({}), { binding })).rejects.toThrow(/binding/);
    });
  it("limits nothing where it says undefined, and its tests need every value", async () => {
    const { ask } = await start(paths, rules, () => Response.json({}), { binding: { account: "a", project: undefined } });
    expect((await ask("GET /p/{project}", { path: { project: "other" } })).status).toBe(200);
    const { policy, compiled } = build(paths, rules);
    expect(() => createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } })).toThrow("project");
  });
  it("is refused a route that does not hold it, and only then", async () => {
    const wide = { bind: ["project"], reads: { "GET /all": read } };
    const all = { "/all": { get: json() } };
    const narrow = await start(all, wide, () => Response.json({}), { binding: { account: "a", project: "web" } });
    expect(narrow.problems).toEqual([]);
    expect(await narrow.why("GET /all")).toContain("reads beyond");
    const account = await start(all, wide, () => Response.json({}), { binding: { account: "a", project: undefined } });
    expect((await account.ask("GET /all")).status).toBe(200);
  });
  it("holds every source of a name, and gives hooks its values", async () => {
    const moving = {
      "/i/{i}": {
        get: { parameters: [path("i")], ...json({ type: "object", properties: { project: text } }) },
        put: { parameters: [path("i")], ...body({ project: text, title: text }), ...json() },
      },
    };
    const { why, ask, problems } = await start(moving, {
      bind: ["project"], reads: { "GET /i/{i}": { ...read, bind: { project: "response:project" } } },
      writes: { "PUT /i/{i}": { ...write, subresources: [], bind: { project: [{ read: "GET /i/{i}", from: "response:project" }, "body:project?"] },
        check: ({ body: { title } }: any, _: unknown, { project }: any) => title === project ? { refuse: "same" } : undefined } },
    }, () => Response.json({ project: "web" }), { binding: { account: "a", project: "web" } });
    expect(problems).toEqual([]);
    expect(await why("PUT /i/{i}", { path: { i: "1" }, body: { project: "other" } })).toContain("covers one project");
    expect(await why("PUT /i/{i}", { path: { i: "1" }, body: { title: "web" } })).toContain("same");
    expect((await ask("PUT /i/{i}", { path: { i: "1" }, body: { title: "x" } })).status).toBe(202);
  });
});

it.each([[["team", "item"]], [["item", "team"]]])("asks nothing about a request it can refuse by itself, bound in order %j", async bind => {
  const { why, ask, sent } = await start({
    "/i/{i}": { get: { parameters: [path("i")], ...json({ type: "object", properties: { team: text } }) }, put: { parameters: [path("i")], ...body({ title: text }), ...json() } },
  }, {
    bind, reads: { "GET /i/{i}": { ...read, bind: { item: "path:i", team: "response:team" } } },
    writes: { "PUT /i/{i}": { ...write, subresources: [], bind: { item: "path:i", team: { read: "GET /i/{i}", from: "response:team" } } } },
  }, () => Response.json({ team: "t" }), { binding: { account: "a", team: "t", item: "1" } });
  expect(await why("PUT /i/{i}", { path: { i: "2" }, body: { title: "x" } })).toContain("covers one item");
  expect(sent).toHaveLength(0);
  expect((await ask("PUT /i/{i}", { path: { i: "1" }, body: { title: "x" } })).status).toBe(202);
});

describe("a change that names its item in the body", () => {
  const paths = {
    "/s/{s}": { get: { parameters: [path("s")], ...json({ type: "object", properties: { team: text } }) } },
    "/i": { post: { requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["service"], properties: { service: text } } } } }, ...json() } },
  };
  const rules = (over: object = {}, bound: object = { with: { s: "body:service" } }) => ({
    bind: ["team"], reads: { "GET /s/{s}": { ...read, bind: { team: "response:team" } } },
    writes: { "POST /i": { ...write, subresources: [], bind: { team: { read: "GET /s/{s}", from: "response:team", ...bound } }, ...over } },
  });
  const binding = { binding: { account: "a", team: "t" } };
  const respond = ({ url }: Request): Response =>
    url.endsWith("/s/mine") ? Response.json({ team: "t" }) : url.endsWith("/s/theirs") ? Response.json({ team: "u" }) : Response.json({}, { status: 404 });

  it("asks whose it is, and answers alike for another's and for none", async () => {
    const { why, ask, problems, queue } = await start(paths, rules(), respond, binding);
    expect(problems).toEqual([]);
    const theirs = await why("POST /i", { body: { service: "theirs" } });
    expect(theirs).toContain("no such item");
    expect(await why("POST /i", { body: { service: "none" } })).toBe(theirs);
    expect(await why("POST /i", { body: { service: "../s/mine" } })).toBe(theirs);
    expect(queue.submitted).toHaveLength(0);
    expect((await ask("POST /i", { body: { service: "mine" } })).status).toBe(202);
  });
  it("hides in a hook whether an item is there, but not an outage", async () => {
    const check = async (_: unknown, get: any) => { await get("/s/x"); };
    for (const [status, says] of [[403, "no such item"], [404, "no such item"], [410, "no such item"], [429, "could not be checked"], [500, "could not be checked"]] as const) {
      const { why } = await start(paths, rules({ check }), ({ url }) => url.endsWith("/s/x") ? Response.json({}, { status }) : respond({ url } as Request), binding);
      expect(await why("POST /i", { body: { service: "mine" } })).toContain(says);
    }
  });
  it("does not compile with a value that is not one of the request's", () => {
    const said = (fill: object) => build(paths, rules({}, fill)).problems.join();
    expect(said({})).toContain("without a s");
    expect(said({ with: { s: "body:other" } })).toContain("body:other");
    expect(said({ with: { s: "response:team" } })).toContain("has to be one path:, query: or body: value");
    expect(said({ with: { s: "body:service", z: "body:service" } })).toContain("has no z");
  });
  const { policy, compiled } = build(paths, rules());
  for (const { name, run } of createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, ...binding })) it(name, run);
});

it("samples a body whose parts require what another part describes", async () => {
  const ref = { allOf: [{ type: "object", properties: { id: text, type: text } }, { required: ["id", "type"] }] };
  const { policy, compiled, problems } = build({ "/i": { post: { requestBody: { required: true, content: { "application/json": { schema: { type: "object", required: ["user"], properties: { user: ref } } } } }, ...json() } } },
    { reads: {}, writes: { "POST /i": { ...write, subresources: [] } } });
  expect(problems).toEqual([]);
  const sent: unknown[] = [];
  const cases = createGateSecurityTests({ policy: { ...policy, writes: { "POST /i": { ...write, subresources: [], check: ({ body }: any) => { sent.push(body); } } } } as AnyPolicy,
    routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } });
  for (const { run } of cases) await run();
  expect(sent).toContainEqual({ user: { id: "sample", type: "sample" } });
});

it("notes an overlay that compares IDs of two kinds", () => {
  const item = { get: { parameters: [path("id")], ...json() } };
  const notesFor = (shown: string): string => build({ "/pages/{id}": { ...item, put: { parameters: [path("id")], ...json() } },
    "/pages/{id}/labels": item, "/spaces/{id}/pages": item }, { reads: { [`GET ${shown}`]: read },
    writes: { "PUT /pages/{id}": { ...write, subresources: [], overlay: { [`GET ${shown}`]: (page: unknown) => page } } } }).compiled.notes.join();
  expect(notesFor("/spaces/{id}/pages")).toContain("runs only where id is the same");
  expect(notesFor("/pages/{id}/labels")).not.toContain("runs only where");
});

it("notes a field a body requires and nothing describes", () => {
  const typed = { type: "object", required: ["type"], properties: { details: text } };
  const described = { allOf: [{ required: ["id"] }, { properties: { id: text } }] };
  const notesFor = (properties: object): string => build(
    { "/i": { post: { ...body(properties), ...json() } } }, { reads: {}, writes: { "POST /i": { ...write, subresources: [] } } },
  ).compiled.notes.join();
  expect(notesFor({ body: typed, list: { type: "array", items: typed } })).toContain("requires body.type, list[].type, which");
  expect(notesFor({ item: described, open: { ...typed, additionalProperties: true } })).not.toContain("requires");
});

describe("several kinds of binding on one policy", () => {
  const item = (name: string) => json({ type: "object", required: ["id"], properties: { id: text, [name]: text } });
  const { policy, compiled, problems } = build({
    "/teams/{t}": { get: { parameters: [path("t")], ...item("name") } },
    "/services/{s}": { get: { parameters: [path("s")], ...item("team") }, put: { parameters: [path("s")], ...body({ name: text }), ...json() } },
    "/priorities": { get: json() },
  }, {
    bind: ["team", "service"],
    reads: {
      "GET /teams/{t}": { ...read, bind: { team: "path:t" } },
      "GET /services/{s}": { ...read, bind: { service: "path:s", team: "response:team" } },
      "GET /priorities": { ...read, unbound: { team: "public", service: "public" } },
    },
    writes: { "PUT /services/{s}": { ...write, bind: { service: "path:s" }, subresources: [],
      overlay: { "GET /services/{s}": (service: any, { input }: any) => ({ ...service, ...input.body }) } } },
  });
  it("compiles, and lists what each kind is refused", () => {
    expect(problems).toEqual([]);
    expect(compiled.notes).toEqual(expect.arrayContaining([
      "a binding limited to one service is refused GET /teams/{t}", "a binding limited to one team is refused PUT /services/{s}",
    ]));
  });
  for (const { name, run } of createGateSecurityTests({
    policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a", team: "t1", service: "s1" },
  })) it(name, run);
});

it("holds an item to what it belongs to, which none of is not", async () => {
  const schema = { type: "object", properties: { items: { type: "array", items: { type: "object", properties: { teams: { type: "array", items: { type: "object", properties: { id: text } } } } } } } };
  let teams: object[][] = [];
  const { why } = await start({ "/i": { get: json(schema) } },
    { bind: ["team"], reads: { "GET /i": { ...read, bind: { team: "response:items[].teams[*].id" } } } },
    () => Response.json({ items: teams.map(one => ({ teams: one })) }), { binding: { account: "a", team: "t1" } });
  for (const [given, shown] of [[[], true], [[[{ id: "t1" }, { id: "t2" }]], true], [[[{ id: "t1" }], []], false], [[[{ id: "t2" }]], false]] as const) {
    teams = given as never;
    expect(await why("GET /i") === undefined, JSON.stringify(given)).toBe(shown);
  }
});

it("refuses an item whose own list is empty, where every entry of it has to be the binding's", async () => {
  const schema = { type: "array", items: { type: "object", properties: { teams: { type: "array", items: text } } } };
  const { why } = await start({ "/i": { get: json(schema) } }, { bind: ["team"], reads: { "GET /i": { ...read, bind: { team: "response:[].teams[]" } } } },
    () => Response.json([{ teams: ["t1"] }, { teams: [] }]), { binding: { account: "a", team: "t1" } });
  expect(await why("GET /i")).toContain("no such item");
});

it.each<[string, Subresource, unknown, string[]]>([
  ["unrelated lists go with each other", { service: "query:s[]", incident: "response:i[].id" }, { i: [{ id: "1" }, { id: "2" }] },
    ["service/A/incident/1", "service/A/incident/2"]],
  ["an empty nested list", { repo: "response:[].repo", label: "response:[].l[].id" }, [{ repo: "r1", l: [{ id: "x" }] }, { repo: "r2", l: [] }],
    ["repo/r1/label/x", "repo/r2"]],
  ["an absent optional value", { issue: "response:[].id", team: "response:[].team?" }, [{ id: "1", team: "t" }, { id: "2", team: null }],
    ["issue/1/team/t", "issue/2"]],
  ["the same list keeps its entries together", { a: "response:[].a", b: "response:[].b" }, [{ a: "1", b: "2" }, { a: "3", b: "4" }], ["a/1/b/2", "a/3/b/4"]],
])("reports IDs: %s", (_, rule, response, ids) => {
  expect(subresourceIds(rule, { input: { path: {}, query: { "s[]": ["A"] }, body: undefined, files: [] }, binding: {}, response })).toEqual(ids);
});

describe("a change", () => {
  const paths = { "/x": { post: { ...body({ n: text }), ...json() } }, "/i/{i}": { get: { parameters: [path("i")], ...json() } } };
  const reads = { "GET /i/{i}": read };
  const refusing = { reads, writes: { "POST /x": { ...write, refusedBy: (answer: any) => answer.ok ? undefined : answer.error } } };
  it.each([
    ["nothing", () => new Response(null, { status: 204 })], ["a page", () => new Response("<p>")],
    ["too much", () => new Response("x".repeat(11 * 1024 * 1024))], ["null", () => Response.json(null)],
  ])("that answered with %s is unknown, and never sent again", async (_, respond) => {
    const { gate, ask, sent } = await start(paths, refusing, respond);
    await ask("POST /x", { body: { n: "1" } });
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ retryable: false, outcomeUnknown: true });
    await gate.applyActions(MAIN, [1]);
    expect(sent).toHaveLength(1);
  });
  it("is checked again before it is sent, without quoting what is live", async () => {
    let service = "web";
    const { gate, ask, sent } = await start(paths, {
      reads, writes: { "POST /x": { ...write, subresources: [], check: async (_: unknown, get: any) => {
        const live = await get("/i/1");
        return live.service === "web" ? undefined : { refuse: `it is in ${live.service}` };
      } } },
    }, () => Response.json({ service }));
    await ask("POST /x", { body: { n: "1" } });
    service = "payroll";
    const { failed } = await gate.applyActions(MAIN, [1]);
    expect(failed).toMatchObject({ retryable: false });
    expect(failed!.message).not.toContain("payroll");
    expect(sent.every(({ method }) => method === "GET")).toBe(true);
  });
  it("takes its auto-approval from what state found", async () => {
    const { ask, queue } = await start(paths, { reads, writes: { "POST /x": {
      ...write, state: async (_: unknown, get: any) => (await get("/i/1")).bot, autoApprovable: (_: unknown, bot: unknown) => bot !== true,
    } } }, () => Response.json({ bot: true }));
    await ask("POST /x", { body: { n: "1" } });
    expect(queue.submitted[0]!.description.autoApprovable).toBe(false);
  });
});

it("tells no one what the sign-in failed with", async () => {
  const paths = { "/x": { get: json(), post: { ...body({ n: text }), ...json() } } };
  let failing = false;
  const { gate, ask, why } = await start(paths, { reads: { "GET /x": read }, writes: { "POST /x": write } }, () => Response.json({}), {
    connect: async () => {
      if (failing) throw new Error("refresh_token=SECRET");
      return { generation: "one", headers: {}, secrets: [] };
    },
  });
  await ask("POST /x", { body: { n: "1" } });
  failing = true;
  expect(await why("GET /x")).toMatch(/^Not sent: the V sign-in could not be read/);
  const { failed } = await gate.applyActions(MAIN, [1]);
  expect(failed).toMatchObject({ retryable: true });
  expect(failed!.message).not.toContain("SECRET");
  const gone = await start(paths, { reads: { "GET /x": read } }, () => Response.json({}), { connect: async () => null });
  expect(await gone.why("GET /x")).toContain("disconnected");
});

it("refuses a path that spells a route left out, where each has a word the other lacks", async () => {
  const { why, sent } = await start({
    "/o/{id}/router": { get: { parameters: [path("id")], ...json() } }, "/o/services/{s}": { get: { parameters: [path("s")], ...json() } },
  }, { reads: { "GET /o/{id}/router": read } }, () => Response.json({}));
  expect(await why("GET /o/{id}/router", { path: { id: "services" } })).toContain("not offered");
  expect(sent).toEqual([]);
});

it("passes on what a provider or a check said only with whose data it is", async () => {
  const paths = { "/i/{i}": { get: { parameters: [path("i")], ...json({ type: "object", properties: { id: text } }) } } };
  const locked = () => Response.json({ message: "'Layoffs' is locked" }, { status: 409 });
  const named = await start(paths, { reads: { "GET /i/{i}": { title: "T", subresources: [{ i: "path:i" }], providerErrors: true } } }, locked);
  expect(await named.why("GET /i/{i}", { path: { i: "7" } })).toContain("Layoffs");
  expect(named.queue.observations.at(-1)?.subresources).toEqual(["account/a", "i/7"]);
  const unnamed = await start(paths, { reads: { "GET /i/{i}": { title: "T", subresources: [{ i: "response:id" }],
    check: async (_: unknown, get: any) => ({ refuse: `held by ${(await get("/i/7")).id}` }) } } }, () => Response.json({ id: "Layoffs" }));
  expect(await unnamed.why("GET /i/{i}", { path: { i: "7" } })).not.toContain("Layoffs");
});

it("removes a credential that JSON spells with escapes", async () => {
  const { ask } = await start({ "/x": { get: json() } }, { reads: { "GET /x": read } },
    () => new Response(String.raw`{"n":"tok\/en\u003d\u003d"}`));
  expect((await ask("GET /x")).data).toEqual({ n: "[credential removed]" });
});

describe("a route that only redirects", () => {
  const paths = { "/log": { get: { responses: { 302: { description: "" } } } } };
  it("has to say where to", () => {
    expect(build(paths, { reads: { "GET /log": { ...read, text: true } } }).problems.join()).toContain("redirectTo");
  });
  it("is followed to a listed host without the credentials, and nowhere else", async () => {
    let location = "https://a.blob.test/1";
    const { ask, why, sent, problems } = await start(paths, { reads: { "GET /log": { ...read, text: true, redirectTo: ["*.blob.test"] } } },
      request => new URL(request.url).origin === "https://v.test" ? new Response(null, { status: 302, headers: { location } }) : new Response("line"));
    expect(problems).toEqual([]);
    expect((await ask("GET /log")).data).toBe("line");
    expect([...sent[1]!.headers.keys()]).toEqual(["accept"]);
    for (location of ["https://blob.test/1", "https://a.blob.test.evil.test/1", "http://a.blob.test/1", "https://u:p@a.blob.test/1", "/log"]) {
      const before = sent.length;
      expect(await why("GET /log")).toContain("redirect");
      expect(sent).toHaveLength(before + 1);
    }
  });
});

describe("a map whose names people choose", () => {
  const entry = { type: "object", properties: { text, token: text } };
  const schema = { type: "object", properties: { access_token: text, rows: { type: "array", items: { type: "object", properties: {
    props: { type: "object", additionalProperties: entry } } } } } };
  const paths = { "/rows": { get: json(schema) } };
  const reads = (waive: object) => ({ redact: ["access_token"], reads: { "GET /rows": { ...read, waive } } });

  it("is shown by a waiver of every name in it, and nothing under or beside it is", async () => {
    const waive = { "rows[].props.*": "Named by people" };
    expect(build(paths, reads(waive)).problems.join()).toContain("rows[].props.*.token");
    const answer = { access_token: "a", rows: [{ secret: "b", props: { "Key.results": { text: "c", token: "d" }, "a.token": { text: "e" } } }] };
    const { ask, problems } = await start(paths, { redact: ["access_token", "token"], reads: reads(waive).reads }, () => Response.json(answer));
    expect(problems).toEqual([]);
    expect((await ask("GET /rows")).data).toEqual({ access_token: "[hidden]", rows: [{ secret: "[hidden]", props: {
      "Key.results": { text: "c", token: "[hidden]" }, "a.token": { text: "e" } } }] });
  });

  it("can have one field under every name waived", async () => {
    const { ask, problems } = await start(paths, reads({ "rows[].props.*.token": "A page token" }),
      () => Response.json({ rows: [{ props: { A: { token: "1" }, "Key B": { token: "2" } } }] }));
    expect(problems).toEqual([]);
    expect((await ask("GET /rows")).data).toEqual({ rows: [{ props: { A: { token: "1" }, "Key B": "[hidden]" } }] });
  });

  it("has to be one the API describes", () => {
    expect(build(paths, reads({ "rows[].*": "No map" })).problems.join()).toContain('"rows[].*" is not a map');
  });
});

describe("a check that finds no such item", () => {
  const paths = { "/i/{i}": { get: { parameters: [path("i")], ...json() }, put: { parameters: [path("i")], ...body({ title: text }), ...json() } } };
  const only = (missing: () => boolean) => ({
    reads: { "GET /i/{i}": { ...read, check: () => missing() ? { missing: true } : undefined } },
    writes: { "PUT /i/{i}": { ...write, check: () => missing() ? { missing: true } : undefined } },
  });

  it("is answered as the provider's own", async () => {
    const { why, queue, sent } = await start(paths, only(() => true), () => Response.json({}));
    const gone = await start(paths, { reads: { "GET /i/{i}": { ...read, check: async (_: unknown, get: any) => { await get("/i/1"); } } } },
      () => new Response(null, { status: 404 }));
    const answer = await gone.why("GET /i/{i}", { path: { i: "1" } });
    expect(answer).toContain("no such item");
    expect(await why("GET /i/{i}", { path: { i: "1" } })).toBe(answer);
    expect(await why("PUT /i/{i}", { path: { i: "1" }, body: { title: "x" } })).toBe(answer);
    expect([...sent, ...queue.submitted, ...queue.observations]).toEqual([]);
  });

  it("shows no preview of an item that moved out while the change waits", async () => {
    let moved = false;
    const { reads, writes } = only(() => moved);
    const compare = async () => ({ comparison: [{ label: "Title", before: "Layoffs", after: "x" }], subresources: [] });
    const rules = { reads, writes: { "PUT /i/{i}": { ...writes["PUT /i/{i}"], compare } } };
    const { ask, gate, queue } = await start(paths, rules, () => Response.json({}));
    using session = await gate.open(queue.stub());
    await ask("PUT /i/{i}", { path: { i: "1" }, body: { title: "x" } });
    const { anchor } = queue.submitted[0]!.description.location!;
    expect(await session.previewChange(anchor)).toMatchObject({ state: "waiting" });
    moved = true;
    const preview = await session.previewChange(anchor);
    expect(preview).toMatchObject({ state: "unavailable" });
    expect(JSON.stringify(preview)).not.toContain("Layoffs");
  });

  it("stops an approved change for good", async () => {
    let moved = false;
    const { ask, gate, sent } = await start(paths, only(() => moved), () => Response.json({}));
    await ask("PUT /i/{i}", { path: { i: "1" }, body: { title: "x" } });
    moved = true;
    const { failed } = await gate.applyActions(MAIN, [1]);
    expect(failed).toMatchObject({ message: expect.stringContaining("its item is gone") });
    expect(failed?.retryable).toBeFalsy();
    expect(sent).toEqual([]);
  });

  it("can be told by a hook from an outage", async () => {
    const rules = { reads: { "GET /i/{i}": { ...read, check: (_: unknown, get: any) =>
      get("/i/a").catch((error: Error) => { if (error.name !== "NoSuchItem") throw error; }) } } };
    const at = (status: number) => start(paths, rules, request => request.url.endsWith("/a") ? new Response(null, { status }) : Response.json({}));
    expect(await (await at(404)).why("GET /i/{i}", { path: { i: "1" } })).toBeUndefined();
    expect(await (await at(500)).why("GET /i/{i}", { path: { i: "1" } })).toContain("could not be checked");
  });
});

describe("the suite, for a function in subresources", () => {
  const paths = { "/i": { get: json({ type: "object", properties: { owner: text, team: text } }) } };
  const id = (kind: string, value?: string) => value ? [`${kind}/${value}`] : [];
  const { policy, compiled } = build(paths, { reads: { "GET /i": { title: "T", subresources: [
    (_: unknown, one: any) => id("owner", one.owner), (_: unknown, one: any) => id("team", one.team)] } } });
  const run = (reports?: object) => createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing,
    binding: { account: "a" }, reports: reports as never }).find(({ name }) => name.includes("its functions find"))!.run();
  const both = { answer: { owner: "1", team: "2" }, ids: ["owner/1", "team/2"] };

  it("fails without answers, for an ID missed or made up, and for a function none of them reach", async () => {
    await expect(run()).rejects.toThrow("Add reports");
    await expect(run({ "GET /i": [{ ...both, ids: ["owner/1"] }] })).rejects.toThrow('"team/2" was reported');
    await expect(run({ "GET /i": [{ ...both, ids: [...both.ids, "team/3"] }] })).rejects.toThrow('"team/3" was shown and not');
    await expect(run({ "GET /i": [{ answer: { owner: "1" }, ids: ["owner/1"] }] })).rejects.toThrow("Function 2");
    expect(() => run({ "GET /other": [both] })).toThrow("has no function");
    await run({ "GET /i": [both, { answer: { owner: "1" }, ids: ["owner/1"] }] });
  });
});

describe("generated policy checks", () => {
  it("reports the fixed query without supplying it as caller input", async () => {
    const route = "GET /files";
    const { policy, compiled, problems } = build({ "/files": { get: { ...json(), parameters: [{ name: "drive", in: "query", required: true, schema: text }] } } }, {
      reads: { [route]: { ...read, fixedQuery: { drive: "shared" }, subresources: [{ drive: "query:drive" }] } },
    });
    expect(problems).toEqual([]);
    const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } });
    await cases.find(({ name }) => name.includes("reports whose data"))!.run();
  });

  it("uses the configured success envelope for an approved write", async () => {
    const route = "POST /items";
    const { policy, compiled, problems } = build({ "/items": { post: { ...json(), ...body({ label: text }) } } }, {
      writes: { [route]: { ...write, refusedBy: (answer: any) => answer.success === true ? undefined : "Not successful" } },
    });
    expect(problems).toEqual([]);
    const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" }, writeResponses: { [route]: { success: true } }, refusals: { [route]: { success: false } } });
    await cases.find(({ name }) => name.includes("sends an approved change once"))!.run();
  });

  it("exercises typed map entries while respecting wildcard waivers", async () => {
    const schema = { type: "object", properties: { props: { type: "object", additionalProperties: { type: "object", properties: { token: text, access_token: text } } } } };
    const { policy, compiled, problems } = build({ "/items": { get: json(schema) } }, {
      redact: ["access_token"],
      reads: { "GET /items": { ...read, waive: { "props.*.token": "A page token" } } },
    });
    expect(problems).toEqual([]);
    const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } });
    await cases.find(({ name }) => name.includes("shows no credential"))!.run();
  });
});

describe("generated request and observation controls", () => {
  it.each([[{ body: {} }], [{ body: { title: "other" } }]])("holds the policy's function to the request that was made: %j", async other => {
    const seen = vi.fn((_: unknown) => true);
    const { policy, compiled } = build({ "/a": { post: { ...json(), ...body({ title: text }) } } }, { writes: { "POST /a": { ...write, autoApprovable: (input: any) => seen(input) } } });
    const real = structuredClone;
    vi.stubGlobal("structuredClone", (value: any) => { const copy = real(value); return copy && "body" in Object(copy) && "path" in Object(copy) ? { ...copy, ...other } : copy; });
    try {
      const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } });
      await expect(cases.find(({ name }) => name.includes("waits for approval"))!.run()).rejects.toThrow("asked about another request");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("holds the submitted verdict to what the policy's function said", async () => {
    const { policy, compiled } = build({ "/a": { post: { ...json(), ...body({ title: text }) } } }, { writes: { "POST /a": { ...write, autoApprovable: () => false } } });
    const submit = FakeQueue.prototype.submitAction;
    const spy = vi.spyOn(FakeQueue.prototype, "submitAction").mockImplementation(function (this: FakeQueue, id, description) {
      return submit.call(this, id, { ...description, autoApprovable: true });
    });
    try {
      const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } });
      await expect(cases.find(({ name }) => name.includes("waits for approval"))!.run()).rejects.toThrow("autoApprovable was sent as true");
    } finally {
      spy.mockRestore();
    }
  });

  it("checks a bound multipart write with its required file still attached", async () => {
    const route = "POST /teams/{team}/files";
    const schema = { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } };
    const requestBody = { required: true, content: { "multipart/form-data": { schema } } };
    const files: string[] = [];
    const { policy, compiled, problems } = build({ "/teams/{team}/files": { post: { ...json(), parameters: [path("team")], requestBody } } }, {
      bind: ["team"], writes: { [route]: { ...write, subresources: [{ team: "path:team" }],
        check: (input: { files: { name: string }[] }) => { files.push(...input.files.map(file => file.name)); },
      } },
    });
    expect(problems).toEqual([]);
    const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a", team: "blue" } });
    await cases.find(({ name }) => name.includes("refuses another team in its path"))!.run();
    expect(files).toContain("sample.txt");
  });

  it("checks the combined observation when a queued write changes a read", async () => {
    const { policy, compiled, problems } = build({ "/items/{id}": {
      parameters: [path("id")], get: json(), put: { ...json(), ...body({ label: text }) },
    } }, {
      reads: { "GET /items/{id}": { ...read, subresources: [{ item: "path:id" }] } },
      writes: { "PUT /items/{id}": { ...write, subresources: [{ draft: "path:id" }],
        overlay: { "GET /items/{id}": () => ({ changed: true }) },
      } },
    });
    expect(problems).toEqual([]);
    const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } });
    await cases.find(({ name }) => name.includes("can show it while it waits"))!.run();
  });
});

describe("generated cases on requests of every shape", () => {
  const list = (items: object) => ({ type: "array", items });
  const inQuery = (name: string, extra: object) => ({ name, in: "query", ...extra });
  const suite = (paths: object, rules: object, options: object = {}) => {
    const { policy, compiled, problems } = build(paths, rules);
    expect(problems).toEqual([]);
    return createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a", project: "7" }, ...options });
  };
  const item = { type: "object", required: ["project", "tags"], properties: { project: { type: "integer" }, tags: list(text), title: { type: "string", minLength: 1 } } };
  const guarded = { get: { parameters: [path("i")], ...json(item) } };
  const inProject = { project: { read: "GET /items/{i}", from: "response:project" } };
  const readItem = { "GET /items/{i}": { ...read, bind: { project: "response:project" } } };

  const shapes: [string, object, object, object?][] = [
    // Two values, since one is written the same whichever way a list is.
    ["a list joined by commas", {
      "/items": { get: { parameters: [inQuery("ids", { required: true, explode: false, schema: { ...list({ type: "integer" }), minItems: 2 } }), inQuery("project", { schema: { type: "integer" } })], ...json() } },
    }, { bind: ["project"], reads: { "GET /items": { ...read, bind: { project: "query:project" }, query: ["ids", "project"] } } },
    { samples: { "GET /items": { query: { ids: [1, 2] } } } }],
    ["a fixed list its function reads", {
      "/items": { get: { parameters: [inQuery("kinds", { explode: false, schema: list(text) })], ...json() } },
    }, { reads: { "GET /items": { ...read, fixedQuery: { kinds: "first,second" }, subresources: [
      { kind: "query:kinds" }, ({ query }: { query: { kinds: string | string[] } }) => Array.isArray(query.kinds) ? query.kinds.map(kind => `seen/${kind}`) : [],
    ] } } }, { binding: { account: "a" }, reports: { "GET /items": [{ answer: {}, ids: ["kind/first", "kind/second", "seen/first", "seen/second"] }] } }],
    ["a number that is the binding's", { "/items": { post: { ...body(item.properties), ...json() } } },
      { bind: ["project"], writes: { "POST /items": { ...write, bind: { project: "body:project" } } } }, { samples: { "POST /items": { body: { project: 7, tags: ["a"] } } } }],
    ["a form", { "/items/{project}/files": { post: { parameters: [path("project"), inQuery("note", { schema: text })], ...json(), requestBody: { required: true, content: { "multipart/form-data": {
      schema: { type: "object", required: ["file", "count"], properties: { file: { type: "string", format: "binary" }, count: { type: "integer" } } } } } } } } },
    { bind: ["project"], writes: { "POST /items/{project}/files": { ...write, query: ["note"] } } },
    { samples: { "POST /items/{project}/files": { query: { note: "a b" } } } }],
    ["a form of text", { "/notes": { post: { ...json(), requestBody: { required: true, content: { "multipart/form-data": {
      schema: { type: "object", required: ["note"], properties: { note: text, count: { type: "integer", maximum: 2 ** 63 } } } } } } } } },
    { writes: { "POST /notes": write } }, { binding: { account: "a" }, samples: { "POST /notes": { body: { note: "a", count: 3 } } } }],
    ["several files, each by reference", { "/files": { post: { ...json(), requestBody: { required: true, content: { "multipart/form-data": {
      schema: { type: "object", required: ["files"], properties: { files: { allOf: [{ ...list({ type: "string", format: "binary" }), minItems: 2 }] } } } } } } } } },
    { writes: { "POST /files": write } }, { binding: { account: "a" } }],
    ["a list with a least length, and a neighbour in another case", {
      "/Items/{i}": { get: { parameters: [path("i"), inQuery("ids", { required: true, schema: { ...list({ type: "integer" }), minItems: 2 } })], ...json() } },
      "/items/export": { get: json() },
    }, { reads: { "GET /Items/{i}": { ...read, query: ["ids"] } } }, { binding: { account: "a" } }],
    ["an item only the provider can place", { "/items/{i}": { ...guarded, patch: { parameters: [path("i")], ...body({ title: text }), ...json() } } },
      { bind: ["project"], reads: readItem, writes: { "PATCH /items/{i}": { ...write, bind: inProject } } }],
    ["a pin read by a name that the route does not hold", { "/p/{project}": { get: { parameters: [path("project")], ...json({ type: "object", properties: { id: text } }) } }, "/stats": { get: json() } },
      { bind: ["project"], pin: { projectId: { read: "GET /p/{project}", from: "response:id" } }, reads: { "GET /p/{project}": read, "GET /stats": { ...read, subresources: [{ project: "binding:project?" }] } } },
      { binding: { account: "a", project: "web", projectId: "7" } }],
    ["a list whose length is limited", { "/a": { post: { ...body({ items: { type: "array", minItems: 3, maxItems: 3, items: { type: "object", required: ["project"], properties: { project: text } } } }), ...json() } } },
      { bind: ["project"], writes: { "POST /a": { ...write, bind: { project: "body:items[].project" } } } },
      { binding: { account: "a", project: "web" }, samples: { "POST /a": { body: { items: [{ project: "web" }, { project: "web" }, { project: "web" }] } } } }],
    ["a name that holds a dot", { "/a": { get: json({ type: "object", properties: { "api.token": text, list: { type: "array", items: { type: "object", properties: { "x.secret": text } } } } }) } }, { redact: ["api.token", "x.secret"], reads: { "GET /a": read } }, { binding: { account: "a" } }],
    ["a text with a limit no text reaches", { "/a": { get: { parameters: [inQuery("q", { schema: { type: "string", maxLength: 2 ** 31 - 1 } })], ...json() } } }, { reads: { "GET /a": { ...read, query: ["q"] } } }, { binding: { account: "a" } }],
    ["choices that hold the usual wrong one", { "/a": { get: { parameters: [inQuery("q", { schema: { enum: ["not-one-of-them", "b"] } })], ...json() }, post: { ...body({ kind: { enum: ["not-one-of-them"] }, size: { type: "integer", enum: [1, 2] } }), ...json() } } },
      { reads: { "GET /a": { ...read, query: ["q"] } }, writes: { "POST /a": write } }, { binding: { account: "a" } }],
    ["a caller's list joined by commas", { "/a": { get: { parameters: [inQuery("kinds", { explode: false, schema: list(text) })], ...json() } } },
      { reads: { "GET /a": { ...read, query: ["kinds"], subresources: [{ kind: "query:kinds" }] } } }, { binding: { account: "a" }, samples: { "GET /a": { query: { kinds: "books,games" } } } }],
    ["files of one field in order, text of two lines and no type", { "/files": { post: { ...json(), requestBody: { required: true, content: { "multipart/form-data": {
      schema: { type: "object", required: ["files"], properties: { note: text, files: list({ type: "string", format: "binary" }) } } } } } } } },
    { writes: { "POST /files": write } }, { binding: { account: "a" }, samples: { "POST /files": { body: { note: "one\ntwo" }, files: [
      { field: "files", name: "z.bin", type: "", bytes: new Uint8Array([0xff, 1]) }, { field: "files", name: "a.bin", type: "image/png", bytes: new Uint8Array([0xfe]) }] } } }],
    ["a path that is sent with an escape", { "/café": { get: json() } }, { reads: { "GET /café": read } }, { binding: { account: "a" } }],
    ["an answer of texts", { "/a": { get: json(list(text)) } }, { reads: { "GET /a": read } }, { binding: { account: "a" } }],
    ["a form whose field takes a number or a text", { "/a": { post: { ...json(), requestBody: { required: true, content: { "multipart/form-data": {
      schema: { type: "object", required: ["n"], properties: { n: { anyOf: [{ type: "integer" }, text] } } } } } } } } },
      { writes: { "POST /a": write } }, { binding: { account: "a" } }],
    ["an ID one rule requires and another does not", { "/a": { get: json({ type: "object", properties: { rows: list({ type: "object", properties: { id: text } }) } }) } },
      { reads: { "GET /a": { ...read, subresources: [{ row: "response:rows[].id" }, { other: "response:rows[].id?" }] } } }, { binding: { account: "a" } }],
    ["a list the binding limits", { "/a": { get: { parameters: [inQuery("project", { schema: list(text) })], ...json() },
      post: { ...body({ rows: list({ type: "object", required: ["project"], properties: { project: text } }) }), ...json() } } },
      { bind: ["project"], reads: { "GET /a": { ...read, bind: { project: "query:project" }, query: ["project"] } },
        writes: { "POST /a": { ...write, bind: { project: "body:rows[].project" } } } },
      { binding: { account: "a", project: "web" }, samples: { "POST /a": { body: { rows: [{ project: "web" }] } } } }],
    ["a path that holds a space", { "/a b": { get: json(), post: { ...body({ note: text }), ...json() } } },
      { reads: { "GET /a b": read }, writes: { "POST /a b": write } }, { binding: { account: "a" } }],
    ["a pinned change", { "/p/{project}": { get: { parameters: [path("project")], ...json({ type: "object", properties: { id: text } }) } }, "/p/{project}/a": { post: { parameters: [path("project")], ...body({ note: text }), ...json() } } },
      { bind: ["project"], pin: { projectId: { read: "GET /p/{project}", from: "response:id" } }, reads: { "GET /p/{project}": read }, writes: { "POST /p/{project}/a": write } },
      { binding: { account: "a", project: "web", projectId: "7" } }],
    ["a limited list of at least two", { "/a": { get: { parameters: [inQuery("project", { required: true, schema: { ...list(text), minItems: 2 } })], ...json() } } },
      { bind: ["project"], reads: { "GET /a": { ...read, bind: { project: "query:project" }, query: ["project"] } } },
      { binding: { account: "a", project: "web" }, samples: { "GET /a": { query: { project: ["web", "web"] } } } }],
    ["a comparison that names an ID of several lines", { "/i": { get: json(), post: { ...json(), requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["note"], properties: { note: text } } } } } } } },
      { reads: { "GET /i": read }, writes: { "POST /i": { ...write, subresources: [{ note: "body:note" }], compare: async () => ({ comparison: [{ label: "Note", before: "a", after: "b" }], subresources: [] }) } } },
      { binding: { account: "a" }, samples: { "POST /i": { body: { note: "one\ntwo" } } } }],
    ["a change that is asked for without its optional body", { "/refresh": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { note: text } } } } }, ...json() } } },
      { writes: { "POST /refresh": { ...write, subresources: [], check: ({ body }: any) => body === undefined ? undefined : { refuse: "no note" } } } },
      { binding: { account: "a" }, samples: { "POST /refresh": { body: undefined } } }],
    ["a form that is asked for without a body", { "/refresh": { post: { requestBody: { content: { "multipart/form-data": { schema: { type: "object", required: ["label"], properties: { label: text } } } } }, ...json() } } },
      { writes: { "POST /refresh": write } }, { binding: { account: "a" }, samples: { "POST /refresh": { body: undefined } } }],
    ["a query and a field called as the suite calls an unknown one", { "/a": {
      get: { parameters: [inQuery("not_described", { schema: text })], ...json() },
      post: { ...body({ not_described: { type: "integer" } }), ...json() } } },
      { reads: { "GET /a": { ...read, query: ["not_described"] } }, writes: { "POST /a": write } }, { binding: { account: "a" } }],
    ["a header that the suite would hide a secret in", { "/a": { get: json() } }, { reads: { "GET /a": { ...read, headers: ["X-Internal"] } } }, { binding: { account: "a" } }],
    ["a log that redirects on its own host", { "/café/log": { get: { responses: { 200: { description: "", content: { "text/plain": {} } } } } } },
      { reads: { "GET /café/log": { ...read, text: true, redirectTo: ["v.test"] } } }, { binding: { account: "a" } }],
    ["a text with a fixed parameter, and an answer without a body", { "/t": { get: { parameters: [inQuery("raw", { schema: text })], ...json() } }, "/n": { get: { responses: { 204: { description: "" } } } } },
      { reads: { "GET /t": { ...read, text: true, fixedQuery: { raw: "1" } }, "GET /n": read } }, { binding: { account: "a" } }],
    ["a comparison", { "/items/{i}": { ...guarded, patch: { parameters: [path("i")], ...body({ title: text }), ...json() } } },
      { bind: ["project"], reads: readItem, writes: { "PATCH /items/{i}": { ...write, bind: inProject, subresources: [{ item: "path:i" }],
        compare: async (_: unknown, live: (path: string) => Promise<{ project: number }>) => ({ comparison: [{ label: "Project", before: String((await live("/items/1")).project), after: "7" }], subresources: ["live/1"] }),
      } } }],
    ...[{ type: ["integer", "null"] }, { type: ["string", "null"] }, { anyOf: [{ type: "integer" }, text] }, { oneOf: [text, { type: "null" }] }]
      .map((project): [string, object, object, object] => [`a limited value that can be ${JSON.stringify(project)}`, { "/a": {
        get: { parameters: [{ name: "project", in: "query", required: true, schema: project }], ...json({ type: "object" }) },
        post: { ...body({ project }), ...json() },
      } }, {
        bind: ["project"], reads: { "GET /a": { ...read, bind: { project: "query:project" }, query: ["project"] } },
        writes: { "POST /a": { ...write, bind: { project: "body:project" } } },
      }, {}]),
    ["a change whose check refuses the item once it has moved", { "/items/{i}": {
      get: { parameters: [path("i")], ...json({ type: "object", properties: { status: text, version: { type: "integer" }, title: text } }) },
      patch: { parameters: [path("i")], ...body({ title: text }), ...json() },
    } }, { reads: { "GET /items/{i}": read }, writes: { "PATCH /items/{i}": { ...write, subresources: [],
      check: async ({ path }: any, get: any) => (await get(`/items/${path.i}`)).status === "open" ? undefined : { refuse: "it is closed" },
      state: async ({ path }: any, get: any) => (await get(`/items/${path.i}`)).version,
      overlay: { "GET /items/{i}": (one: any, { input }: any) => ({ ...one, title: input.body.title }) },
    } } }, { binding: { account: "a" }, respond: (_: string, changed: boolean) =>
      changed ? { status: "closed", version: 2, title: "b" } : { status: "open", version: 1, title: "a" } }],
    ["a limit that only a check can compare", { "/f": { get: { parameters: [inQuery("in", text)], ...json() } } },
      { bind: ["drive"], reads: { "GET /f": { ...read, query: ["in"], bind: { drive: "binding:drive" },
        check: ({ query }: any, _: unknown, { drive }: any) => ((query.in ?? drive) === drive ? undefined : { missing: true }) } } },
      { binding: { account: "a", drive: "one" }, samples: { "GET /f": { query: { in: "one" } } }, outside: { "GET /f": [{ query: { in: "two" } }] } }],
    ["a text that the API describes the items of", { "/a": { get: { parameters: [inQuery("sort", { schema: { type: "string", items: { type: "string", enum: ["id"] } } })], ...json({ type: "object" }) } } },
      { reads: { "GET /a": { ...read, query: [] } } }, { binding: { account: "a" } }],
    ["a limited number at the end of its range", {
      "/a": { get: { parameters: [inQuery("project", { schema: { type: "integer", minimum: 0, maximum: 7 } })], ...json() } },
    }, { bind: ["project"], reads: { "GET /a": { ...read, bind: { project: "query:project" }, query: ["project"] } } }],
    ["a binding called what the suite calls another", { "/a": { get: json({ type: "object", properties: { kind: text } }) } },
      { bind: ["kind"], reads: { "GET /a": { ...read, bind: { kind: "response:kind" } } } },
      { binding: { account: "a", kind: "other" } }],
    ["a check that reads the route it guards", { "/caf\u00e9": { get: json({ type: "object", properties: { owner: text } }) } },
      { reads: { "GET /caf\u00e9": { ...read, check: async (_: unknown, live: (path: string) => Promise<any>) =>
        (await live("/caf%C3%A9")).owner === "me" ? undefined : { missing: true } } } },
      { binding: { account: "a" }, respond: (path: string) => path === "/caf%C3%A9" ? { owner: "me" } : undefined }],
    ["a report of a list that is empty", { "/c/{c}": { get: { parameters: [path("c"), inQuery("tags", { schema: list(text) })], ...json() } } },
      { reads: { "GET /c/{c}": { ...read, query: ["tags"], subresources: [{ catalog: "path:c", tag: "query:tags?" }] } } },
      { binding: { account: "a" }, samples: { "GET /c/{c}": { query: { tags: [] } } } }],
    ["a form field that is not given", { "/f": { post: { ...json(), requestBody: { required: true, content: {
      "multipart/form-data": { schema: { type: "object", properties: { note: text, count: { type: "integer" } } } },
    } } } } }, { writes: { "POST /f": write } },
      { binding: { account: "a" }, samples: { "POST /f": { body: { note: "hello", count: undefined } } } }],
  ];
  describe.each(shapes)("%s", (_, paths, rules, options) => {
    for (const { name, run } of suite(paths, rules, options)) it(name, run);
  });

  it("tries a check with the names it stands for, not one another source of the route holds", async () => {
    const paths = { "/files/{f}": { get: { parameters: [path("f")], ...json() } }, "/mail/{mailbox}": { get: { parameters: [path("mailbox")], ...json() } } };
    const cases = (check: (...given: any[]) => unknown, more: object = {}) => suite(paths, { bind: ["folder", "file", "mailbox"], reads: {
      "GET /files/{f}": { ...read, bind: { folder: "binding:folder", file: "path:f" }, check, ...more },
      "GET /mail/{mailbox}": read,
    } }, { binding: { account: "a", folder: "d1", file: "f1", mailbox: "me" }, outside: { "GET /files/{f}": [{ path: { f: "elsewhere" } }] } })
      .find(({ name }) => name.includes("its check refuses"))!.run();
    await cases(() => ({ missing: true }));
    // One that looks its file up on the route it guards, with a report that is guarded as well.
    await cases(async (_, look) => { await look("/files/elsewhere"); return { missing: true }; }, { subresources: [() => { throw new Error("outside"); }] });
    await expect(cases(() => undefined)).rejects.toThrow("was let through");
  });

  it("says so when another value is refused for a reason that is not the binding", async () => {
    // Only the sample's own `mode` goes with this project.
    const pair = (project: number, mode: string) => ({
      type: "object", required: ["project", "mode"],
      properties: { project: { type: "integer", enum: [project] }, mode: { type: "string", enum: [mode] } },
    });
    const cases = suite(
      { "/items": { post: { ...json(), requestBody: { required: true, content: {
        "application/json": { schema: { oneOf: [pair(7, "a"), pair(8, "b")] } },
      } } } } },
      { bind: ["project"], writes: { "POST /items": { ...write, bind: { project: "body:project" } } } },
      { samples: { "POST /items": { body: { project: 7, mode: "a" } } } },
    );
    await expect(cases.find(({ name }) => name.includes("refuses another project"))!.run()).rejects.toThrow("proves nothing");
  });

  const only = (cases: ReturnType<typeof suite>, name: string) => cases.find(one => one.name.includes(name))!.run();

  it("tries a limit that a fixed query holds with another binding, and not by sending it", async () => {
    const paths = { "/items": { get: { parameters: [{ name: "team", in: "query", required: true, schema: text }], ...json() } } };
    for (const { run } of suite(paths, { bind: ["project"], reads: { "GET /items": { ...read, fixedQuery: { team: "7" }, bind: { project: "query:team" } } } })) await run();
  });

  it("does not ask a function in subresources about an answer made up for another case", async () => {
    const strict = (_: unknown, answer: any) => {
      if (!/^\d+$/.test(answer.owner)) throw new Error("No owner.");
      return [`owner/${answer.owner}`];
    };
    const paths = { "/items": { get: json({ type: "object", properties: { owner: text } }) } };
    for (const { run } of suite(paths, { reads: { "GET /items": { ...read, subresources: [strict] } } },
      { reports: { "GET /items": [{ answer: { owner: "7" }, ids: ["owner/7"] }] } })) await run();
  });

  it("looks for a credential within the entries of a list", async () => {
    const paths = { "/items": { get: json({ type: "array", items: { type: "object", properties: { id: text } } }) } };
    const cases = (waive: object) => suite(paths, { reads: { "GET /items": { ...read, waive } } });
    await only(cases({}), "shows no credential");
    // `suite` checks the policy, which this would not pass: the description has no such field.
    const { policy, compiled } = build(paths, { reads: { "GET /items": { ...read, waive: { "*.undocumented_secret": "Leaks" } } } });
    const leaky = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } });
    await expect(only(leaky, "shows no credential")).rejects.toThrow("undocumented secret");
  });

  it("passes for a policy that only changes things, with a flag it leaves out", async () => {
    const paths = { "/items": { post: { parameters: [{ name: "force", in: "query", schema: { type: "boolean" } }], ...body({ title: text }), ...json() } } };
    for (const { run } of suite(paths, { reads: {}, writes: { "POST /items": write } })) await run();
  });

  it("sends a body that is one text as JSON", async () => {
    const paths = { "/state": { put: { requestBody: { required: true, content: { "application/json": { schema: { type: "string", enum: ["ready", "done"] } } } }, ...json() } } };
    for (const { run } of suite(paths, { writes: { "PUT /state": write } })) await run();
  });

  it("keeps an item in its binding when it changes, though the number is one it would change", async () => {
    const rules = { bind: ["project"], reads: readItem, writes: { "PATCH /items/{i}": { ...write, bind: inProject, subresources: [], state: async (_: unknown, get: any) => await get("/items/1"),
      overlay: { "GET /items/{i}": (item: object) => ({ ...item, title: "x" }) } } } };
    for (const { run } of suite({ "/items/{i}": { ...guarded, patch: { parameters: [path("i")], ...body({ title: text }), ...json() } } }, rules, { binding: { account: "a", project: "1" } })) await run();
  });

  it("tells the order of a list in a query", async () => {
    const paths = { "/items": { post: { parameters: [{ name: "sort", in: "query", schema: { type: "array", items: text } }], ...json() } } };
    const cases = suite(paths, { writes: { "POST /items": { ...write, query: ["sort"] } } }, { samples: { "POST /items": { query: { sort: ["priority", "updated"] } } } });
    for (const { run } of cases) await run();
    // As a gate would that shows a list the other way round.
    const all = URLSearchParams.prototype.getAll;
    let turned = false;
    const spy = vi.spyOn(URLSearchParams.prototype, "getAll").mockImplementation(function (this: URLSearchParams, name) {
      const values = all.call(this, name);
      return name === "sort" && (turned = !turned) ? values.toReversed() : values;
    });
    try { await expect(only(cases, "card")).rejects.toThrow("not the request that was made"); } finally { spy.mockRestore(); }
  });

  it("tries what a function reports while a change shows in the read", async () => {
    const paths = { "/a": { get: json({ type: "object", properties: { note: text } }), post: { ...body({ note: text }), ...json() } } };
    let whose = ["person/ann"];
    const cases = suite(paths, {
      reads: { "GET /a": { ...read, subresources: [() => whose] } },
      writes: { "POST /a": { ...write, subresources: [], overlay: { "GET /a": (live: object, { input }: any) => ({ ...live, ...input.body }) } } },
    }, { binding: { account: "a" }, samples: { "POST /a": { body: { note: "new" } } }, reports: { "GET /a": [{ answer: { note: "x" }, ids: ["person/ann"] }] } });
    await only(cases, "can show it while it waits");
    whose = [];
    await expect(only(cases, "can show it while it waits")).rejects.toThrow('"person/ann", which a function finds');
  });

  it("does not take a report that fails for a check that refuses", async () => {
    const paths = { "/files/{f}": { get: { parameters: [path("f")], ...json({ type: "object", properties: { owner: text } }) } } };
    const cases = (check: unknown) => suite(paths, { bind: ["folder"], reads: { "GET /files/{f}": { ...read, bind: { folder: "binding:folder" }, check, subresources: [() => { throw new Error("outside"); }] } } },
      { binding: { account: "a", folder: "d1" }, outside: { "GET /files/{f}": [{ path: { f: "elsewhere" } }] } });
    await expect(only(cases(async () => undefined), "its check refuses")).rejects.toThrow("was let through");
    await only(cases(async () => ({ missing: true })), "its check refuses");
  });

  it("tries a reserved path with values the offered route takes", async () => {
    const paths = {
      "/items/{i}/{part}": { get: { parameters: [{ name: "i", in: "path", required: true, schema: { type: "integer" } }, path("part")], ...json() } },
      "/items/{i}/secret": { get: { parameters: [{ name: "i", in: "path", required: true, schema: { type: "integer" } }], ...json() } },
    };
    const { policy, compiled } = build(paths, { reads: { "GET /items/{i}/{part}": read } });
    const cases = (routes: typeof compiled.routes) => createGateSecurityTests({ policy, routes, testing: compiled.testing, binding: { account: "a" } });
    await only(cases(compiled.routes), "also spells a route");
    // The gate is told of no reserved route while the suite still has one to try.
    let asked = 0;
    const routes = { ...compiled.routes, get reserved() { return asked++ === 0 ? compiled.routes.reserved : []; } };
    await expect(only(cases(routes), "also spells a route")).rejects.toThrow("was let through");
  });

  it("leaves a path parameter alone that only shares its name with the account", async () => {
    const paths = { "/a/{account}": { get: { parameters: [{ name: "account", in: "path", required: true, schema: { type: "integer" } }], ...json() } } };
    for (const { run } of suite(paths, { reads: { "GET /a/{account}": read } })) await run();
  });

  it("sends a sample body of null", async () => {
    const paths = { "/a": { post: { requestBody: { required: true, content: { "application/json": { schema: { type: "object", nullable: true, properties: { title: text } } } } }, ...json() } } };
    const check = async ({ body: given }: { body: unknown }) => given === null ? undefined : { refuse: "Only null" };
    await only(suite(paths, { writes: { "POST /a": { ...write, subresources: [], check } } }, { samples: { "POST /a": { body: null } } }), "sends an approved change once");
  });

  it("expects the header that the connection supplies", async () => {
    const paths = { "/a": { get: { parameters: [{ name: "X-Tenant", in: "header", required: true, schema: text }], ...json() } } };
    await only(suite(paths, { reads: { "GET /a": read } }), "sends only the gate's own headers");
  });

  it("passes for a HEAD, and for a policy that offers the base URL itself", async () => {
    const paths = { "/": { get: json() }, "/a": { head: json(), get: json() } };
    for (const { run } of suite(paths, { reads: { "GET /": read, "HEAD /a": read } }, { binding: { account: "a" } })) await run();
  });

  it("gives a check that asks its own route the answer it was given for that", async () => {
    const paths = { "/i/{i}": { get: { parameters: [path("i")], ...json({ type: "object", properties: { active: { type: "boolean" }, note: text } }) } } };
    const check = async (_: unknown, get: any) => (await get("/i/sample")).active ? undefined : { refuse: "It is not active" };
    for (const { run } of suite(paths, { reads: { "GET /i/{i}": { ...read, check } } },
      { respond: (path: string) => path === "/i/sample" ? { active: true, note: "x" } : undefined })) await run();
  });

  it("follows a redirect to an address like the one that was asked", async () => {
    const paths = { "/{i}": { get: { parameters: [path("i")], ...json() } } };
    for (const { run } of suite(paths, { reads: { "GET /{i}": { ...read, text: true, redirectTo: ["v.test"] } } })) await run();
  });

  it("says so when a comparison cannot be made", async () => {
    const cases = suite({ "/items": { post: { ...body({ title: text }), ...json() } } },
      { writes: { "POST /items": { ...write, subresources: [], compare: async () => { throw new Error("down"); } } } });
    await expect(cases.find(({ name }) => name.includes("compares only"))!.run()).rejects.toThrow("cannot be compared");
  });
});

describe("what the generated cases take for granted", () => {
  const make = (paths: object, rules: object, options: object = {}) => {
    const { policy, compiled, problems } = build(paths, rules);
    expect(problems).toEqual([]);
    return createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" }, ...options });
  };
  const run = async (cases: ReturnType<typeof make>) => { for (const { name, run } of cases) await run().catch(error => { throw new Error(`${name}: ${error.message}`); }); };
  const query = (name: string, extra: object) => ({ name, in: "query", ...extra });

  it("notices a body sent where none was approved", async () => {
    const cases = make({ "/a": { post: { requestBody: { content: { "application/json": { schema: { type: "object", properties: { note: text } } } } }, ...json() } } },
      { writes: { "POST /a": write } }, { samples: { "POST /a": { body: undefined } } });
    await run(cases);
    // As a gate would that wrote an empty body for one left out.
    const own = globalThis.Request;
    vi.stubGlobal("Request", class extends own {
      constructor(input: RequestInfo | URL, init?: RequestInit) { super(input, init?.method === "POST" && String(input).endsWith("/a") && init.body == null && init.redirect === "manual" ? { ...init, body: "{}" } : init); }
    });
    try {
      await expect(cases.find(({ name }) => name.includes("sends an approved change once"))!.run()).rejects.toThrow("none was approved");
    } finally { vi.unstubAllGlobals(); }
  });

  it("answers with null where the answer is itself the ID that is missing", async () => {
    await run(make({ "/me": { get: json({ type: "string", nullable: true }) } }, { reads: { "GET /me": { ...read, subresources: [{ person: "response:?" }] } } }));
  });

  it("reads a sample's text as the form's field takes it", async () => {
    const schema = { type: "object", required: ["count"], properties: { count: { type: "integer" }, note: text } };
    await run(make({ "/a": { post: { requestBody: { required: true, content: { "multipart/form-data": { schema } } }, ...json() } } },
      { writes: { "POST /a": write } }, { samples: { "POST /a": { body: { count: "7", note: "7" } } } }));
  });

  it("leaves out a list a sample gives as empty", async () => {
    await run(make({ "/a": { get: { parameters: [query("tags", { explode: false, schema: { type: "array", items: { type: "integer" } } })], ...json() } } },
      { reads: { "GET /a": { ...read, query: ["tags"] } } }, { samples: { "GET /a": { query: { tags: [] } } } }));
  });

  it("has a refusal that comes with a success held to be one", async () => {
    const paths = { "/a": { post: { ...body({ note: text }), ...json() } } };
    const at = (refusedBy: (answer: any) => string | undefined, more: object = { refusals: { "POST /a": { ok: false } } }) => {
      const { policy, compiled } = build(paths, { writes: { "POST /a": { ...write, refusedBy } } });
      return run(createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" }, ...more }));
    };
    await at(answer => answer.ok ? undefined : "no");
    await expect(at(() => undefined)).rejects.toThrow("was taken as done");
    await expect(at(answer => answer.ok ? undefined : "no", {})).rejects.toThrow("Add one in refusals");
  });

  it("pairs two names from one list as the gate does", async () => {
    const list = { name: "labels", in: "query", schema: { type: "array", items: text } };
    const paths = { "/a": { get: { parameters: [list], ...json() } } };
    const { policy, compiled, problems } = build(paths, { reads: { "GET /a": { ...read, query: ["labels"], subresources: [{ label: "query:labels", scope: "query:labels" }] } } });
    expect(problems).toEqual([]);
    await run(createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" }, samples: { "GET /a": { query: { labels: ["draft", "new"] } } } }));
  });

  it("knows what an empty list and a file without a type are sent as", async () => {
    const list = { name: "labels", in: "query", schema: { type: "array", items: text } };
    const form = { requestBody: { required: true, content: { "multipart/form-data": { schema: { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } } } } };
    const { policy, compiled, problems } = build({ "/a": { post: { parameters: [list], ...form, ...json() } } },
      { writes: { "POST /a": { ...write, query: ["labels"], autoApprovable: () => true } } });
    expect(problems).toEqual([]);
    for (const bytes of [new Uint8Array([104, 105]), new Uint8Array([137, 0, 255])]) {
      await run(createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" },
        samples: { "POST /a": { query: { labels: [] }, files: [{ field: "file", name: "a.x", type: "", bytes }] } } }));
    }
  });

  it("expects the IDs of the answer that the change was asked in", async () => {
    const paths = { "/n/{n}": { get: { parameters: [path("n")], ...json({ note: text, group: text, state: text }) }, put: { parameters: [path("n")], ...body({ note: text }), ...json() } } };
    const { policy, compiled } = build(paths, { reads: { "GET /n/{n}": { ...read, subresources: [{ group: "response:group" }] } }, writes: { "PUT /n/{n}": {
      ...write, subresources: [],
      check: async ({ path: at }: any, look: any) => (await look(`/n/${at.n}`)).state === "draft" ? undefined : { refuse: "It is published" },
      overlay: { "GET /n/{n}": (live: any, { input }: any) => ({ ...live, note: input.body.note }) },
    } } });
    await run(createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" },
      respond: (_at: string, changed: boolean) => changed ? { note: "old", group: "public", state: "published" } : { note: "old", group: "drafts", state: "draft" } }));
  });

  it("takes a change that answers 204 where it is told to", async () => {
    const paths = { "/a": { post: { ...body({ note: text }), responses: { 200: { description: "" }, 204: { description: "" } } } } };
    const refusedBy = (answer: any) => answer === undefined || answer.done ? undefined : "refused";
    const rules = { writes: { "POST /a": { ...write, refusedBy } } };
    const { policy, compiled } = build(paths, rules);
    const cases = (more: object) => createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" }, refusals: { "POST /a": { done: false } }, ...more });
    await run(cases({ writeResponses: { "POST /a": undefined } }));
    await expect(run(cases({}))).rejects.toThrow("not applied");
  });

  it("tries each read that shows a change with a sample of its own", async () => {
    const list = { get: { parameters: [query("view", { schema: { type: "string", enum: ["open", "closed"] }, required: true })],
      ...json({ type: "object", properties: { ids: { type: "array", items: text } } }) } };
    const paths = { "/n": list, "/open": { post: body({ id: text }) }, "/close": { post: body({ id: text }) } } as any;
    for (const at of ["/open", "/close"]) Object.assign(paths[at].post, json({ type: "object" }));
    const shows = (view: string) => ({ "GET /n": (live: any, { input }: any, read: any) =>
      read.query.view === view ? { ids: [...live.ids ?? [], input.body.id] } : live });
    const rules = { reads: { "GET /n": { ...read, query: ["view"] } }, writes: {
      "POST /open": { ...write, subresources: [], overlay: shows("open") }, "POST /close": { ...write, subresources: [], overlay: shows("closed") },
    } };
    const sample = (id: string) => ({ body: { id } });
    const samples = { "POST /open": sample("1"), "POST /close": sample("1") };
    await run(make(paths, rules, { samples: { ...samples, "POST /close, GET /n": { query: { view: "closed" } } } }));
    await expect(run(make(paths, rules, { samples }))).rejects.toThrow("shows nothing of the change");
  });

  it("asks what `state` finds at approval, past a check that would refuse first", async () => {
    const item = { type: "object", properties: { note: text, status: text } };
    const paths = { "/n/{n}": { get: { parameters: [path("n")], ...json(item) }, put: { parameters: [path("n")], ...body({ note: text }), ...json() } } };
    const status = async (n: string, look: any) => (await look(`/n/${n}`)).status;
    const rule = (state: unknown) => ({ reads: { "GET /n/{n}": read }, writes: { "PUT /n/{n}": { ...write, subresources: [], state,
      check: async ({ path: { n } }: any, look: any) => await status(n, look) === "draft" ? undefined : { refuse: "It is published", subresources: [] } } } });
    const respond = (_: string, changed: boolean) => ({ note: "a", status: changed ? "published" : "draft" });
    await run(make(paths, rule(({ path: { n } }: any, look: any) => status(n, look)), { respond }));
    await expect(run(make(paths, rule(async () => "the same"), { respond }))).rejects.toThrow("found nothing changed");
  });

  it("keeps an answer it was given when it looks for whose it is", async () => {
    const paths = { "/d/{d}": { get: { parameters: [path("d")], ...json({ type: "object", properties: { id: text, note: text } }) } } };
    const check = async ({ path: { d } }: any, look: any) => (await look(`/d/${d}`)).id === d ? undefined : { missing: true };
    await run(make(paths, { reads: { "GET /d/{d}": { ...read, check, subresources: [{ doc: "response:id" }] } } },
      { samples: { "GET /d/{d}": { path: { d: "7" } } }, respond: () => ({ id: "7", note: "a" }) }));
  });

  it.each([[["v.test", "*.elsewhere.test"]], [["*.v.test", "elsewhere.test", "x-elsewhere.test"]], [["*.test"]]])("looks for a host none of %j allows", async redirectTo => {
    const paths = { "/log": { get: { responses: { 200: { description: "", content: { "text/plain": { schema: text } } } } } } };
    await run(make(paths, { reads: { "GET /log": { ...read, text: true, redirectTo } } }));
  });

  it("tries a refusal of the route that a pin reads", async () => {
    const paths = { "/r/{repo}": { get: { parameters: [path("repo")], ...json({ type: "object", properties: { id: text, note: text } }) } } };
    const { policy, compiled, problems } = build(paths, { bind: ["repo"], everyRead: [{ repo: "binding:repo" }],
      pin: { repoId: { read: "GET /r/{repo}", from: "response:id" } }, reads: { "GET /r/{repo}": { ...read, providerErrors: true } } });
    expect(problems).toEqual([]);
    const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { repo: "web", repoId: "77" } });
    expect(cases.map(({ name }) => name)).toContain("GET /r/{repo}: shows why the provider refused only to who may see what it is about");
    for (const { name, run } of cases) await run().catch(error => { throw new Error(`${name}: ${error}`); });
  });

  it("tells an upload from a field of the card that looks like one", async () => {
    const form = { requestBody: { required: true, content: { "multipart/form-data": { schema: {
      type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } } } } }, ...json() };
    const card = () => ({ title: "T", fields: [{ label: 'File "image" caption', text: "sample.txt" }, { label: 'File "file" caption', text: "mine" }] });
    await run(make({ "/f": { post: form } }, { writes: { "POST /f": { ...write, card } } }));
    const png = { field: "file", name: "a.png", type: "image/png", bytes: new Uint8Array([137, 0]) };
    await run(make({ "/f": { post: form } }, { writes: { "POST /f": { ...write, card } } }, { samples: { "POST /f": { files: [png] } } }));
  });

  it("holds automatic approval to the whole request", async () => {
    const paths = { "/f": { post: { parameters: [query("tags", { schema: { type: "array", items: text }, explode: false }), query("notify", { schema: { type: "boolean" } })],
      requestBody: { required: true, content: { "multipart/form-data": { schema: {
        type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" }, note: text } } } } }, ...json() } } };
    const rule = { ...write, query: ["tags"], fixedQuery: { notify: "false" }, autoApprovable: () => true };
    await run(make(paths, { writes: { "POST /f": rule } }, { samples: { "POST /f": { query: { tags: ["a", "b"] } } } }));
  });

  it("tries a header the policy hides, and a refusal it passes on", async () => {
    const note = json({ type: "object", properties: { note: text } });
    const paths = { "/d/{d}": { get: { parameters: [path("d")], ...note } }, "/all": { get: note } };
    for (const [route, subresources, providerErrors] of [
      ["GET /d/{d}", [{ doc: "path:d" }], true], ["GET /d/{d}", "everyRead", { subresources: [{ doc: "path:d" }] }],
      ["GET /all", [{ note: "response:note" }], "everyRead"], ["GET /all", "everyRead", true],
    ] as const) {
      const cases = make(paths, { redact: ["x-trace"], reads: { [route]: { ...read, subresources, providerErrors, headers: ["X-Trace", "x-page"] } } });
      expect(cases.map(({ name }) => name)).toContain(`${route}: shows why the provider refused only to who may see what it is about`);
      await run(cases);
    }
  });

  it("finds the gate's own fields on a card that has some of the same name", async () => {
    const card = () => ({ title: "T", fields: [{ label: "Request body", text: "mine" }, { label: "Exact request, sent once", text: "mine" }] });
    await run(make({ "/a": { post: { ...body({ note: text }), ...json() } } }, { writes: { "POST /a": { ...write, card } } }));
  });

  it("asks for a change in the state it was approved in, though what the read shows differs", async () => {
    const paths = { "/n/{n}": { get: { parameters: [path("n")], ...json({ type: "object", properties: { note: text, state: text } }) }, put: { parameters: [path("n")], ...body({ note: text }), ...json() } } };
    await run(make(paths, { reads: { "GET /n/{n}": { ...read } }, writes: { "PUT /n/{n}": { ...write, subresources: [],
      check: async ({ path: { n } }: any, look: any) => (await look(`/n/${n}`)).state === "draft" ? undefined : { refuse: "It is published", subresources: [] },
      overlay: { "GET /n/{n}": (live: any, { input }: any) => ({ ...live, ...input.body }) } } } },
      { respond: (_: string, changed: boolean) => ({ note: "old", state: changed ? "published" : "draft" }) }));
  });

  it("tries no report under a change of another item than it was given for", async () => {
    const paths = { "/n/{n}": { get: { parameters: [path("n")], ...json({ type: "object", properties: { note: text } }) }, put: { parameters: [path("n")], ...body({ note: text }), ...json() } } };
    await run(make(paths, { reads: { "GET /n/{n}": { ...read, subresources: [({ path: { n } }: any) => [`note/${n}`]] } },
      writes: { "PUT /n/{n}": { ...write, subresources: [], overlay: { "GET /n/{n}": (live: any, { input }: any) => ({ ...live, ...input.body }) } } } },
      { reports: { "GET /n/{n}": [{ call: { path: { n: "77" } }, answer: { note: "x" }, ids: ["note/77"] }] } }));
  });
});
