import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { compile } from "../forge/gate/compile";
import { lint } from "../forge/gate/lint";
import { createHttpGate, type HttpGateOptions } from "../src/gate";
import type { AnyPolicy } from "../src/policy";
import { bodyProblem, queryProblem, type JsonSchema } from "../src/schema";
import { FakeQueue, memoryStorage } from "../src/testing";
import { routes } from "./fixtures/generated/routes";
import { policy } from "./fixtures/policy";

const spec = JSON.parse(readFileSync(join(import.meta.dirname, "fixtures/openapi.json"), "utf8"));
const MAIN = { branch: null };
const LIST = { route: "GET /projects/{project}/issues", path: { project: "web" } };
const CREATE = { route: "POST /projects/{project}/issues", path: { project: "web" }, body: { title: "New" } };
const EDIT = { route: "PATCH /issues/{issue}", path: { issue: "7" }, body: { title: "Renamed" } };

async function start(respond: (request: Request) => Response | Promise<Response>, options: Partial<HttpGateOptions> = {}) {
  const queue = new FakeQueue();
  const sent: Request[] = [];
  const gate = createHttpGate({
    policy, routes, binding: { account: "acme", project: "web" }, storage: memoryStorage(), vendorId: "tracker",
    connect: async () => ({ generation: "one", headers: { authorization: "Bearer t0ken-value" }, secrets: ["t0ken-value"] }),
    fetch: async request => { sent.push(request.clone() as Request); return respond(request); },
    ...options,
  });
  return { gate, queue, sent, session: await gate.open(queue.stub()) };
}
const issue = (title = "Old", project = "web") => ({ id: "7", title, state: "open", project: { id: project } });

describe("a waiting change", () => {
  it("joins the first page of the list, reported beside what the provider sent", async () => {
    const { session, queue } = await start(() => Response.json({ items: [issue()] }));
    const { data: queued } = await session.request(CREATE);
    expect(queued).toMatchObject({ queued: true, repeated: false });
    const { data } = await session.request(LIST);
    expect((data as { items: { title: string }[] }).items.map(({ title }) => title)).toEqual(["New", "Old"]);
    expect(queue.observations.at(-1)?.subresources).toEqual(["account/acme", "project/web", "project/web/issue/7"]);
    const { data: later } = await session.request({ ...LIST, query: { page: 2 } });
    expect((later as { items: unknown[] }).items).toHaveLength(1);
  });

  it("is reported only in a list it changes", async () => {
    const edit = policy.writes!["PATCH /issues/{issue}"]!;
    const listed: AnyPolicy["writes"] = { ...policy.writes, "PATCH /issues/{issue}": { ...edit, overlay: {
      "GET /projects/{project}/issues": (list: any, { input }: any) =>
        ({ ...list, items: list.items.map((item: any) => item.id === input.path.issue ? { ...item, ...input.body } : item) }),
    } } };
    let id = "8";
    const { session, queue } = await start(request => Response.json(new URL(request.url).pathname.endsWith("/issues/7")
      ? issue() : { items: [{ ...issue(), id }] }), { policy: { ...policy, writes: listed } });
    await session.request(EDIT);
    await session.request(LIST);
    expect(queue.observations.at(-1)?.subresources).not.toContain("issue/7");
    id = "7";
    expect((await session.request(LIST)).data).toMatchObject({ items: [{ title: "Renamed" }] });
    expect(queue.observations.at(-1)?.subresources).toContain("issue/7");
  });

  it("shows in neither another item nor a session on another branch", async () => {
    const { gate, session, queue } = await start(() => Response.json(issue()));
    await session.request(EDIT);
    expect((await session.request({ route: "GET /issues/{issue}", path: { issue: "7" } })).data).toMatchObject({ title: "Renamed" });
    expect((await session.request({ route: "GET /issues/{issue}", path: { issue: "8" } })).data).toMatchObject({ title: "Old" });
    const other = await gate.open(queue.stub(), { branch: "b2" as never });
    expect(await other.request({ route: "GET /issues/{issue}", path: { issue: "8" } })).toMatchObject({ data: { title: "Old" } });
  });

  it("can say either marker in text, and a read can look for one", async () => {
    const { session, sent } = await start(() => Response.json(issue()));
    for (const title of ["The [hidden] costs", "See waiting-for-approval-1", "waiting-for-approval-1\n[hidden]"]) {
      expect((await session.request({ ...EDIT, body: { title } })).data).toMatchObject({ queued: true });
    }
    for (const issue of ["[hidden]", "waiting-for-approval-1"]) {
      await session.request({ route: "GET /issues/{issue}", path: { issue } });
    }
    expect(sent.slice(-2).map(({ method, url }) => `${method} ${url.split("/").at(-1)}`))
      .toEqual(["GET %5Bhidden%5D", "GET waiting-for-approval-1"]);
  });

  it("cannot be named by another request, and a hidden value cannot be sent back", async () => {
    const { session, sent } = await start(() => Response.json(issue()));
    await expect(session.request({ ...EDIT, path: { issue: "waiting-for-approval-1" } })).rejects.toThrow("waiting for approval");
    await expect(session.request({ ...EDIT, body: { title: "waiting-for-approval-1" } })).rejects.toThrow("waiting for approval");
    await expect(session.request({ ...EDIT, body: { title: "[hidden]" } })).rejects.toThrow("not shown");
    expect(sent).toEqual([]);
  });

  it("is asked for again after an edit in between, and is the same while it is the latest", async () => {
    const { session } = await start(() => Response.json(issue()));
    const edit = async (title: string) => (await session.request({ ...EDIT, body: { title } })).data;
    expect(await edit("a")).toMatchObject({ actionId: 1, repeated: false });
    expect(await edit("b")).toMatchObject({ actionId: 2, repeated: false });
    expect(await edit("b")).toMatchObject({ actionId: 2, repeated: true });
    expect(await edit("a")).toMatchObject({ actionId: 3, repeated: false });
  });

  it("is compared with what is live only for people who may see it, and is stale once that changes", async () => {
    let title = "Old";
    const { session, queue } = await start(() => Response.json(issue(title)));
    await session.request(EDIT);
    const anchor = queue.submitted[0]!.description.location!.anchor;
    expect(JSON.stringify(queue.submitted[0])).not.toContain("Old");
    title = "Newer";
    expect(await session.previewChange(anchor)).toEqual({
      state: "waiting", title: "Edit 7", stale: true, comparison: [{ label: "Title", before: "Newer", after: "Renamed" }],
    });
    queue.refuseObservations = true;
    expect(await session.previewChange(anchor)).toMatchObject({ state: "unavailable" });
    expect(await session.previewChange("change-0")).toEqual({ state: "settled" });
  });

  it("asks before one that a request makes riskier, under the same rule", async () => {
    const { session, queue, gate } = await start(() => Response.json(issue()));
    await session.request(EDIT);
    await session.request({ ...EDIT, body: { state: "closed" } });
    expect(queue.submitted.map(({ description }) => description.autoApprovable)).toEqual([true, false]);
    expect(gate.autoApprovableKinds().map(({ tag }) => tag).toSorted()).toEqual(["create-issue", "edit-issue"]);
  });
});

it("sends a form's files as they were approved, and drops them when it is denied", async () => {
  const storage = memoryStorage();
  const { gate, session, queue, sent } = await start(() => Response.json(issue()), { storage });
  const attach = (bytes: Uint8Array) => session.request({
    route: "POST /issues/{issue}/attachments", path: { issue: "7" }, body: { comment: "Logs" },
    files: [{ field: "file", name: "a.txt", type: "text/plain", bytes }],
  });
  await attach(new TextEncoder().encode("hello"));
  expect(JSON.stringify(queue.submitted[0]!.description.fields)).toContain("hello");
  await attach(new Uint8Array([0xff, 0xfe]));
  expect(queue.submitted[1]!.description.descriptionIsComplete).toBeUndefined();
  await gate.rejectAction(2);
  expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
  const form = await sent.at(-1)!.formData();
  expect(form.get("comment")).toBe("Logs");
  expect(await (form.get("file") as File).text()).toBe("hello");
  expect([...storage.kv.list({ prefix: "http-gate-file:" })]).toEqual([]);
});

it("refuses to read through a name that now leads elsewhere", async () => {
  let id = "1";
  const pinned: AnyPolicy = { ...policy, pin: { projectId: { read: "GET /projects/{project}", from: "response:id" } } };
  const { session } = await start(
    request => Response.json(request.url.endsWith("/web") ? { id } : { items: [] }),
    { policy: pinned, binding: { account: "acme", project: "web", projectId: "1" } });
  expect((await session.request(LIST)).status).toBe(200);
  id = "2";
  await expect(session.request(LIST)).rejects.toThrow("no such item");
});

describe("request schemas", () => {
  const closed = (field: string): JsonSchema =>
    ({ type: "object", properties: { [field]: { type: "string" } }, additionalProperties: false });
  const cases: [JsonSchema, unknown, string | undefined][] = [
    [{ oneOf: [closed("page"), closed("database")] }, { database: "d" }, undefined],
    [{ oneOf: [closed("page"), closed("database")] }, { page: "p", database: "d" }, "must match exactly one alternative"],
    [{ ...closed("page"), allOf: [{ properties: { database: {} } }] }, { page: "p", database: "d" }, "database cannot be set"],
    [{ ...closed("page"), allOf: [{ required: ["page"] }] }, { page: "p" }, undefined],
    [{ anyOf: [closed("page"), { properties: { database: {} } }] }, { page: "p", database: "d" }, "cannot set page"],
    [{ ...closed("page"), anyOf: [{ properties: { icon: {} } }] }, { page: "p", icon: "i" }, "icon cannot be set"],
    [{ type: "object", additionalProperties: true }, JSON.parse(`${'{"a":'.repeat(40)}1${"}".repeat(40)}`), "nested more than"],
    [{ type: "object", properties: { id: { type: "string", readOnly: true } }, required: ["id"] }, {}, undefined],
    [{ allOf: [{ properties: { a: { type: "string" } } }, { properties: { b: { type: "integer" } } }] }, { a: "x", b: 1 }, undefined],
    [{ allOf: [{ properties: { a: { type: "string" } } }, { properties: { b: { type: "integer" } } }] }, { a: "x", c: 1 }, "cannot set c"],
    [{ type: "number", exclusiveMaximum: 1, multipleOf: 0.1 }, 0.3, undefined],
    [{ type: "number", exclusiveMaximum: 1 }, 1, "outside"],
    [{ type: "string", maxLength: 1 }, "\u{1F600}", undefined],
    [{ type: "object", properties: { ["__proto__x"]: {} } }, JSON.parse('{"__proto__": {"a": 1}}'), "cannot set __proto__"],
  ];
  it.each(cases)("%j checks %j", (schema, value, problem) => {
    const found = bodyProblem(schema, value, {});
    if (problem === undefined) expect(found).toBeUndefined(); else expect(found).toContain(problem);
  });
  it("reads a number only as it is usually written", () => {
    const params = { n: { schema: { type: "integer" } } };
    expect(queryProblem(params, new URLSearchParams("n=10"), {})).toBeUndefined();
    for (const text of ["1e1", "010", "0x10", " 10", ""]) expect(queryProblem(params, new URLSearchParams({ n: text }), {})).toBeDefined();
    expect(queryProblem(params, new URLSearchParams("n=1&n=2"), {})).toContain("more than once");
  });
});

describe("the build", () => {
  const problems = (change: (policy: any) => void): string => {
    const copy = { ...policy, reads: { ...policy.reads }, writes: { ...policy.writes } };
    for (const rules of [copy.reads, copy.writes] as Record<string, object>[]) {
      for (const [route, rule] of Object.entries(rules)) rules[route] = { ...rule };
    }
    change(copy);
    return lint(copy, compile(spec, copy, "")).join("\n");
  };
  it("accepts the policy", () => expect(problems(() => {})).toBe(""));
  it.each<[string, (policy: any) => void, string]>([
    ["a route the API lacks", p => { p.reads["GET /projects/{id}"] = p.reads["GET /projects"]; }, "It has GET /projects/{project}"],
    ["an uncovered credential", p => { p.redact = ["api_token"]; }, "[].webhook_secret"],
    ["a credential in a schema that holds itself", p => { delete p.reads["GET /projects"].waive; }, "[].key"],
    ["a waiver for nothing", p => { p.reads["GET /projects"].waive = { "*.key": "x", "*.token": "x" }; }, 'waive."*.token" matches nothing'],
    ["no subresources", p => { delete p.reads["GET /issues/{issue}"].subresources; }, "whose data it shows"],
    ["an ID the response lacks", p => { p.reads["GET /issues/{issue}"].subresources = [{ issue: "response:number" }]; }, '"response:number" is not in the response'],
    ["a change bound by its own answer", p => { p.writes["PATCH /issues/{issue}"].bind = { project: "response:project.id" }; }, "only once the change is made"],
    ["errors passed on from a response-bound read", p => { p.reads["GET /issues/{issue}"].providerErrors = true; }, "cannot pass on providerErrors"],
    ["no autoApprovable", p => { delete p.writes["PATCH /issues/{issue}"].autoApprovable; }, "no autoApprovable"],
    ["no retryPolicy", p => { delete p.writes["PATCH /issues/{issue}"].retryPolicy; }, "no retryPolicy"],
    ["no card", p => { delete p.writes["PATCH /issues/{issue}"].card; }, "no card"],
  ])("refuses %s", (_, change, message) => expect(problems(change)).toContain(message));
});

describe("OpenAPI policy boundaries", () => {
  const route = "GET /items/{id}";
  const rules: AnyPolicy = { provider: "Test", baseUrl: "https://example.test", everyRead: [{ account: "binding:account" }], reads: { [route]: { title: "Item", subresources: "everyRead" } } };
  const build = (operation: object, extra = {}) => compile({ openapi: "3.1.0", paths: { "/items/{id}": { get: operation }, ...extra } }, rules, "");
  it("rejects mixed parameter segments only on overlapping routes", () => {
    expect(build({}, { "/items/{id}.json": { get: {} } }).problems.join()).toContain("whole segment");
    expect(build({}, { "/other/{id}.json": { get: {} } }).problems).toEqual([]);
  });
  it("checks later success schemas and alternate JSON media for write-only fields", () => {
    const field = (name: string) => ({ schema: { type: "object", properties: { [name]: { type: "string", writeOnly: true } } } });
    const result = build({ responses: { 200: { content: { "application/json": field("first") } }, 202: { content: { "application/json": field("second"), "application/vnd.item+json": field("third") } } } });
    const problems = lint(rules, result).join();
    for (const name of ["first", "second", "third"]) expect(problems).toContain(name);
  });
  it("requires a real observer baseline", () => {
    expect(lint({ ...rules, everyRead: [{}] }, build({})).join()).toContain("everyRead:");
  });
  it("checks null as a type alongside sibling constraints", () => {
    const check = (schema: object, value: unknown) => {
      const { testing } = build({ responses: { 200: { content: { "application/json": { schema } } } } });
      return bodyProblem(testing.responses[route]!, value, testing.definitions);
    };
    const only = { type: ["null"] };
    const limited = { type: ["number", "null"], enum: [2] };
    expect(check(only, null)).toBeUndefined();
    expect(check(only, "text")).toBeDefined();
    expect(check(limited, null)).toBeDefined();
    expect(check(limited, 2)).toBeUndefined();
  });
  it("does not discard required parameters the gate cannot encode", () => {
    for (const parameter of [{ in: "query", content: {} }, { in: "query", style: "deepObject" }, { in: "path", style: "matrix" }]) {
      expect(build({ parameters: [{ name: "id", required: true, ...parameter }] }).problems.join()).toContain("cannot check");
    }
  });
});
