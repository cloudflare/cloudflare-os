import { expect, it, vi } from "vitest";
import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import { reader as readerOf } from "../src/bounds";
import { createHttpGate, NotSent, type HttpGateOptions } from "../src/gate";
import type { AnyPolicy } from "../src/policy";
import { fillPath, type CompiledRoute } from "../src/routes";
import { bodyProblem, textProblem, type JsonSchema } from "../src/schema";
import { FakeQueue, memoryStorage } from "../src/testing";

const reader = (...args: [Parameters<typeof readerOf>[0], AnyPolicy, Parameters<typeof readerOf>[2]]) =>
  readerOf(...args, { source: "fixture", definitions: {}, reserved: [], routes: [] });
const connection = { generation: "1", headers: {}, secrets: ["private-marker"] };
const policy: AnyPolicy = {
  provider: "Example", baseUrl: "https://example.test", bind: ["project"],
  everyRead: [{ project: "binding:project" }],
  reads: { "GET /items": { title: "Items", headers: ["link"], subresources: "everyRead", bind: { project: ["query:p?", "query:q?"] } } },
  writes: { "POST /items": {
    kind: { tag: "add", label: "Add item" }, autoApprovable: false, card: () => ({ title: "Add item" }), retryPolicy: "idempotent",
    bind: { project: "query:p" }, query: ["p"], compare: async () => ({ comparison: [], subresources: [] }),
  } },
};
async function setup(options: Partial<HttpGateOptions> = {}) {
  const queue = new FakeQueue();
  const gate = createHttpGate({
    vendorId: "example", policy, storage: memoryStorage(), binding: { project: "one" }, connect: async () => connection,
    routes: { source: "fixture", definitions: {}, reserved: [], routes: ["GET /items", "POST /items"].map(route => ({
      route, path: {},
      body: route.startsWith("POST") ? { form: true, schema: { type: "object", properties: { file: { type: "string", binary: true } } } } : undefined,
      query: { p: { schema: { type: "string" } }, q: { schema: { type: "string" } } },
    })) },
    fetch: async () => Response.json({}), ...options,
  });
  return { queue, gate, session: await gate.open(queue.stub()) };
}
const read = { route: "GET /items", query: { p: "one" } };
const write = { route: "POST /items", query: { p: "one" } };

it("requires at least one present source for a bound project", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const { session } = await setup({ fetch });
  await expect(session.request({ route: read.route })).rejects.toThrow(/project/);
  expect(fetch).not.toHaveBeenCalled();
  await session.request(read);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("requires rooted hook paths on the configured provider", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const check = reader(connection, policy, fetch);
  await expect(check("items")).rejects.toThrow();
  await expect(reader(connection, { ...policy, baseUrl: policy.baseUrl + "/v1" }, fetch)("/../items")).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("uses one connection snapshot per request, including queueing", async () => {
  const connect = vi.fn(async () => connection);
  const { session } = await setup({ connect });
  await session.request(read);
  await session.request(write);
  expect(connect).toHaveBeenCalledTimes(2);
});

it("does not pass provider exceptions to the diagnostic hook", async () => {
  const onError = vi.fn();
  const { session } = await setup({ onError, connect: async () => { throw new Error("private-marker"); } });
  await expect(session.request(read)).rejects.toThrow(/sign-in/);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(String(onError.mock.calls[0]![0])).not.toContain("private-marker");
});

it("passes on a link the policy lists, but not one that holds a credential", async () => {
  const safe = "<https://example.test/items?page=2>; rel=\"next\"";
  const { session: plain } = await setup({ fetch: async () => Response.json({}, { headers: { link: safe } }) });
  expect((await plain.request(read)).headers).toHaveProperty("link", safe);
  const { session } = await setup({ fetch: async () => Response.json({}, { headers: { link: "<https://example.test/private-marker>" } }) });
  expect((await session.request(read)).headers).not.toHaveProperty("link");
});

it("does not resolve a preview from an unrelated branch", async () => {
  const { gate, queue } = await setup();
  const author = await gate.open(queue.stub(), { branch: "author" });
  const other = await gate.open(queue.stub(), { branch: "other" });
  await author.request(write);
  const anchor = queue.submitted[0]!.description.location!.anchor;
  expect(await other.previewChange(anchor)).toEqual({ state: "settled" });
  expect(await author.previewChange(anchor)).not.toEqual({ state: "settled" });
});

it("does not infer that a lost write failed from a rate-limited retry", async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 429 })).mockRejectedValueOnce(new Error("lost"));
  const { gate, session } = await setup({ fetch });
  await session.request(write);
  expect(await gate.applyActions({ branch: null }, [1])).toMatchObject({ failed: { outcomeUnknown: true } });
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("settles an uploaded write even if cleanup fails", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const { gate, session } = await setup({ fetch });
  await session.request({ ...write, files: [{ field: "file", name: "a.txt", type: "text/plain", bytes: new Uint8Array([1]) }] });
  const cleanup = vi.spyOn(ActionFileStore.prototype, "delete").mockImplementation(() => { throw new Error("storage unavailable"); });
  try {
    for (let attempt = 0; attempt < 2; attempt++) expect(await gate.applyActions({ branch: null }, [1])).toEqual({ applied: [1] });
    expect(cleanup).toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledTimes(1);
  } finally {
    cleanup.mockRestore();
  }
});

it("requires exactly one match for oneOf, unlike anyOf", () => {
  const choices = [{ type: "number" }, { type: "integer" }];
  expect(bodyProblem({ oneOf: choices }, 1, {})).toBeDefined();
  expect(bodyProblem({ oneOf: choices }, "one", {})).toBeDefined();
  expect(bodyProblem({ oneOf: choices }, 1.5, {})).toBeUndefined();
  expect(bodyProblem({ anyOf: choices }, 1, {})).toBeUndefined();
});

const MAIN = { branch: null };
const text = { type: "string" };
/** A gate over the routes given, each with no parameters beyond those it names. */
const over = (
  rules: Partial<AnyPolicy>, routes: Record<string, Partial<CompiledRoute>>, options: Partial<HttpGateOptions> = {},
) => setup({
  policy: { ...policy, reads: {}, writes: {}, ...rules },
  routes: {
    source: "fixture", definitions: { File: { type: "string", binary: true } }, reserved: [],
    routes: Object.entries(routes).map(([route, extra]) => ({ route, path: {}, query: {}, ...extra })),
  },
  ...options,
});
const everything = { title: "It", subresources: "everyRead" as const, unbound: { project: "for a test" } };
const change = {
  kind: { tag: "add", label: "Add" }, autoApprovable: false, retryPolicy: "never" as const,
  card: () => ({ title: "Add" }), unbound: { project: "for a test" },
};

it("refuses a policy that limits a text answer, or a change, by an answer nothing reads for it", async () => {
  const bind = { project: "response:project" } as const;
  await expect(over({ reads: { "GET /log": { title: "Log", subresources: "everyRead", text: true, bind } } }, { "GET /log": {} }))
    .rejects.toThrow("cannot be limited by its answer");
  await expect(over({ writes: { "POST /a": { ...change, bind: bind as never } } }, { "POST /a": {} }))
    .rejects.toThrow("cannot be limited by its answer");
});

it("shows a comparison only to who may see what it read", async () => {
  const compare = async () => ({ comparison: [{ label: "Title", before: "private", after: "x" }], subresources: ["parent/7"] });
  const { session, queue } = await over({ writes: { "POST /a": { ...change, compare } } }, { "POST /a": {} });
  await session.request({ route: "POST /a" });
  const { anchor } = queue.submitted[0]!.description.location!;
  expect(await session.previewChange(anchor)).toMatchObject({ state: "waiting" });
  expect(queue.observations.at(-1)!.subresources).toEqual(["project/one", "parent/7"]);
  queue.refuseObservations = true;
  expect(JSON.stringify(await session.previewChange(anchor))).not.toContain("private");
});

it.each<[string, object, Partial<CompiledRoute>, boolean]>([
  ["is the same", { query: ["p", "q"] }, {}, true],
  ["no longer offers a parameter it used", { query: ["p"] }, {}, false],
  ["fixes a parameter it did not send", { query: ["p", "q"], fixedQuery: { safe: "true" } }, {}, false],
  ["takes less in its body", { query: ["p", "q"] }, { body: { schema: { type: "object", properties: { title: { ...text, maxLength: 2 } } } } }, false],
  ["leaves a field out of what it sends", { query: ["p", "q"], unsent: { title: "The title" } }, {}, false],
])("sends an approved change only when its rule %s", async (_, rule, route, sent) => {
  const fetch = vi.fn(async () => Response.json({}));
  const storage = memoryStorage();
  const described = { query: { p: { schema: text }, q: { schema: text }, safe: { schema: text } },
    body: { schema: { type: "object", properties: { title: text } } } };
  const old = await over({ writes: { "POST /a": { ...change, query: ["p", "q"] } } }, { "POST /a": described }, { storage, fetch });
  await old.session.request({ route: "POST /a", query: { p: "one", q: "a b" }, body: { title: "long" } });
  const { gate } = await over({ writes: { "POST /a": { ...change, ...rule } } }, { "POST /a": { ...described, ...route } }, { storage, fetch });
  const result = await gate.applyActions(MAIN, [1]);
  expect(fetch).toHaveBeenCalledTimes(sent ? 1 : 0);
  if (sent) expect(result).toEqual({ applied: [1] });
  else expect(result.failed).toMatchObject({ retryable: false, message: expect.stringContaining("rules for it have changed") });
});

it("sends an approved form with its files, fixed parameters and all, when nothing changed", async () => {
  const bodies: string[] = [];
  const { session, gate } = await over(
    { writes: { "POST /a": { ...change, fixedQuery: { safe: "true" } } } },
    { "POST /a": { query: { safe: { schema: text } }, body: { form: true, schema: { type: "object", properties: { file: { $ref: "File" }, count: { type: "integer" } } } } } },
    { fetch: async request => { bodies.push(request.url, await request.text()); return Response.json({}); } },
  );
  await session.request({ route: "POST /a", body: { count: 3 }, files: [{ field: "file", name: "a.txt", type: "text/plain", bytes: new Uint8Array([104, 105]) }] });
  expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
  expect(bodies[0]).toBe("https://example.test/a?safe=true");
  expect(bodies[1]).toMatch(/name="count"\r\n\r\n3\r\n[^]*filename="a.txt"[^]*\r\n\r\nhi\r\n/);
});

it("does not quote an answer that is not JSON when a check reads it", async () => {
  const error = await reader(connection, policy, async () => new Response("private text"))("/items").catch(String);
  expect(error).toContain("not answered with JSON");
  expect(error).not.toContain("private");
});

/** An applied custom action whose undo is `revert`, over storage another activation can open. */
async function applied(revert: () => Promise<void>, storage = memoryStorage(), sign = { generation: "1" }) {
  const actions = { edit: {
    kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision" as const,
    describe: () => ({ title: "Edit", description: "", implementsRevert: true }), apply: async () => {}, revert,
  } };
  const made = await setup({ storage, actions, connect: async () => ({ ...connection, ...sign }) } as Partial<HttpGateOptions>);
  return { ...made, storage, sign };
}
async function edited(revert: () => Promise<void>) {
  const made = await applied(revert);
  await made.session.submit((() => ({ kind: "edit", payload: {} })) as never);
  await made.gate.applyActions(MAIN, [1]);
  return made;
}

it("does not run an undo again that a crash or a lost answer cut short", async () => {
  const entered = Promise.withResolvers<void>();
  const dead = await edited(async () => { entered.resolve(); await new Promise(() => {}); });
  void dead.gate.revertAction(1);
  await entered.promise;
  const revert = vi.fn(async () => {});
  const next = await applied(revert, dead.storage);
  expect(await next.gate.revertAction(1)).toMatchObject({ canRetry: false, message: expect.stringContaining("may have happened") });
  expect(revert).not.toHaveBeenCalled();

  const lost = await edited(async () => { throw new ActionOutcomeUnknownError("lost"); });
  await expect(lost.gate.revertAction(1)).rejects.toThrow("lost");
  expect(await lost.gate.revertAction(1)).toMatchObject({ canRetry: false });
});

it("undoes a change once, after a failure that did nothing, and only under the sign-in that made it", async () => {
  let fails = true;
  const revert = vi.fn(async () => { if (fails) throw new Error("nothing sent"); });
  const { gate, sign } = await edited(revert);
  sign.generation = "2";
  expect(await gate.revertAction(1)).toMatchObject({ canRetry: false, message: expect.stringContaining("reconnected") });
  expect(revert).not.toHaveBeenCalled();
  sign.generation = "1";
  await expect(gate.revertAction(1)).rejects.toThrow("nothing sent");
  fails = false;
  expect(await gate.revertAction(1)).toBeUndefined();
  expect(await gate.revertAction(1)).toBeUndefined();
  expect(revert).toHaveBeenCalledTimes(2);
});

it("does not lay a change asked for under an earlier sign-in over a later one's answer", async () => {
  const sign = { ...connection };
  const { session } = await over({
    reads: { "GET /a": everything },
    writes: { "POST /a": { ...change, subresources: [], overlay: { "GET /a": () => ({ waiting: true }) } } },
  }, { "GET /a": {}, "POST /a": {} }, { connect: async () => ({ ...sign }) });
  await session.request({ route: "POST /a" });
  expect((await session.request({ route: "GET /a" })).data).toEqual({ waiting: true });
  sign.generation = "2";
  expect((await session.request({ route: "GET /a" })).data).toEqual({});
});

it("offers no query parameter of a change whose list is undefined", async () => {
  const { session, queue } = await over({ writes: { "POST /a": { ...change, query: undefined } } }, { "POST /a": { query: { force: { schema: text } } } });
  await expect(session.request({ route: "POST /a", query: { force: "true" } })).rejects.toThrow("cannot set force");
  expect(queue.submitted).toEqual([]);
});

it("counts a form's files against the field they are for", async () => {
  const files = (count: number) => Array.from({ length: count }, (_, index) =>
    ({ field: "files", name: `${index}.txt`, type: "text/plain", bytes: new Uint8Array([1]) }));
  const schema = { type: "object", properties: { files: { type: "array", items: { $ref: "File" }, minItems: 2, maxItems: 3 } } };
  const { session } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { form: true, schema } } });
  for (const count of [1, 4]) await expect(session.request({ route: "POST /a", files: files(count) })).rejects.toThrow("files takes at least 2 files, 3 at most");
  expect((await session.request({ route: "POST /a", files: files(3) })).status).toBe(202);
});

it("asks about one item for a binding, with what that read always sends, and refuses several", async () => {
  const urls: string[] = [];
  const { session } = await over({
    reads: { "GET /items/{id}": { ...everything, fixedQuery: { scope: "all of it" } } },
    writes: { "POST /move": { ...change, unbound: undefined, bind: { project: { read: "GET /items/{id}", from: "response:project", with: { id: "body:ids[]" } } } } },
  }, {
    "GET /items/{id}": { path: { id: { schema: text } }, query: { scope: { schema: text } } },
    "POST /move": { body: { schema: { type: "object", properties: { ids: { type: "array", items: text } } } } },
  }, { fetch: async request => { urls.push(request.url); return Response.json({ project: "one" }); } });
  await expect(session.request({ route: "POST /move", body: { ids: ["1", "2"] } })).rejects.toThrow("one item at a time");
  expect(urls).toEqual([]);
  expect((await session.request({ route: "POST /move", body: { ids: ["1", "1"] } })).status).toBe(202);
  expect(urls).toEqual(["https://example.test/items/1?scope=all%20of%20it"]);
});

it("sends a read's form as a form, and a JSON body as the type its route takes", async () => {
  const sent: Request[] = [];
  const { session } = await over({ reads: { "POST /search": everything, "POST /match": everything } }, {
    "POST /search": { body: { form: true, schema: { type: "object", properties: { image: { $ref: "File" } } } } },
    "POST /match": { body: { type: "application/merge-patch+json", schema: { type: "object", properties: { q: text } } } },
  }, { fetch: async request => { sent.push(request.clone() as Request); return Response.json({}); } });
  await session.request({ route: "POST /search", files: [{ field: "image", name: "a.png", type: "image/png", bytes: new Uint8Array([7]) }] });
  await session.request({ route: "POST /match", body: { q: "x" } });
  expect(((await sent[0]!.formData()).get("image") as unknown as File).name).toBe("a.png");
  expect(sent[1]!.headers.get("content-type")).toBe("application/merge-patch+json");
});

it("needs the headers a route requires from the connection, before it reads, asks or sends", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const sign = { ...connection, headers: {} as Record<string, string> };
  const headers = ["API-Version"];
  const { session, queue, gate } = await over(
    { reads: { "GET /a": everything }, writes: { "POST /a": change } }, { "GET /a": { headers }, "POST /a": { headers } },
    { fetch, connect: async () => ({ ...sign }) },
  );
  for (const route of ["GET /a", "POST /a"]) await expect(session.request({ route })).rejects.toThrow("API-Version");
  expect([fetch.mock.calls.length, queue.submitted.length]).toEqual([0, 0]);
  sign.headers = { "api-version": "2" };
  await session.request({ route: "GET /a" });
  await session.request({ route: "POST /a" });
  sign.headers = {};
  expect((await gate.applyActions(MAIN, [1])).applied).toEqual([]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each(["repeat", "comma"] as const)("holds a %s list in a query to what its schema says of a list", array => {
  const schema = { type: "array", items: { type: "integer" }, uniqueItems: true, maxItems: 2 };
  const problem = (...values: string[]) => textProblem({ schema, array }, "ids", array === "comma" ? [values.join(",")] : values, {});
  expect(problem("1", "2")).toBeUndefined();
  expect(problem("1", "1")).toContain("twice");
  expect(problem("1", "2", "3")).toContain("entries");
});

it("reads a path of nothing but braces in linear time", () => {
  const began = performance.now();
  expect(fillPath(`GET /${"{".repeat(200_000)}`, {})).toHaveLength(200_001);
  expect(performance.now() - began).toBeLessThan(1000);
});

it("sends nothing when the read that places its item needs a header the connection lacks", async () => {
  const fetch = vi.fn(async () => Response.json({ project: "one" }));
  const { session, queue } = await over({
    reads: { "GET /items": { ...everything, unbound: undefined, bind: { project: "response:project" } } },
    writes: { "POST /a": { ...change, unbound: undefined, bind: { project: { read: "GET /items", from: "response:project" } } } },
  }, { "GET /items": { headers: ["Api-Version"] }, "POST /a": {} }, { fetch });
  await expect(session.request({ route: "POST /a" })).rejects.toThrow("Api-Version");
  expect([fetch.mock.calls.length, queue.submitted.length]).toEqual([0, 0]);
});

it("does not send a change once a name of the binding leads somewhere else", async () => {
  let owner = "one";
  const sent: string[] = [];
  const { gate, session } = await over({
    pin: { project: { read: "GET /items", from: "response:project" } },
    reads: { "GET /items": everything }, writes: { "POST /a": change },
  }, { "GET /items": {}, "POST /a": {} }, { fetch: async request => { sent.push(request.method); return Response.json({ project: owner }); } });
  await session.request({ route: "POST /a" });
  owner = "two";
  expect((await gate.applyActions(MAIN, [1])).failed).toBeDefined();
  expect(sent).not.toContain("POST");
});

it("says under which sign-in a waiting custom action was asked for", async () => {
  const actions = { edit: { kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision",
    describe: () => ({ title: "Edit", description: "", implementsRevert: false }), apply: async () => {} } };
  const { session } = await setup({ actions } as Partial<HttpGateOptions>);
  await session.submit((() => ({ kind: "edit", payload: null })) as never);
  expect(session.pending()).toMatchObject([{ id: 1, generation: "1" }]);
  // Its payload is its own, so a read must not take it for a request waiting to be laid over.
  expect((await session.request(read)).status).toBe(200);
});

it("sends an approved form that was just under the size limit", async () => {
  const bytes = new Uint8Array(900);
  const form = new FormData();
  form.append("file", new File([bytes], "a.bin", { type: "application/x" }));
  const plain = await new Response(form).arrayBuffer();
  // A boundary as short as a client may choose, which the gate's own is longer than.
  const body = new TextDecoder("latin1").decode(plain).replaceAll(/-*formdata-[\w-]+?(?=--\r|\r)/g, "--x");
  const schema = { type: "object", properties: { file: { type: "string", binary: true } } };
  const { gate, session } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { form: true, schema } } },
    { limits: { maxBodyBytes: body.length }, fetch: async () => Response.json({}) });
  const asked = await session.fetch(new Request(policy.baseUrl + "/a", { method: "POST", headers: { "content-type": "multipart/form-data; boundary=x" }, body: Uint8Array.from(body, char => char.charCodeAt(0)) }));
  expect(asked.status, await asked.clone().text()).toBe(202);
  expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
});

it("refuses a value that is there and is no ID, though another source says which item it is", async () => {
  const open = { type: "object", additionalProperties: true };
  const fetch = vi.fn(async () => Response.json({}));
  const { session } = await over(
    { writes: { "POST /a": { ...change, unbound: {}, bind: { project: ["body:project?", "body:parent.project?"] } } } },
    { "POST /a": { body: { schema: { type: "object", properties: { project: open, parent: open } } } } }, { fetch },
  );
  await expect(session.request({ route: "POST /a", body: { project: { id: "other" }, parent: { project: "one" } } })).rejects.toThrow("covers one project");
  await expect(session.request({ route: "POST /a", body: { parent: { project: "one" } } })).resolves.toBeDefined();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([["leaves the binding", { project: "two" }], ["is ruled out", { project: "one", closed: true }]])(
  "does not send a second try for an item that %s while the first was out", async (_, moved) => {
    let live: object = { project: "one" };
    const fetch = vi.fn(async (request: Request) => {
      if (request.method === "GET") return Response.json(live);
      live = moved;
      throw new Error("lost");
    });
    const { gate, session } = await over({
      reads: { "GET /i/{i}": { title: "Item", subresources: "everyRead", bind: { project: "response:project" } } },
      writes: { "PUT /i/{i}": {
        ...change, retryPolicy: "idempotent", unbound: {}, bind: { project: { read: "GET /i/{i}", from: "response:project" } },
        check: async (_input: unknown, read: any) => (await read("/i/1")).closed ? { refuse: "It is closed" } : undefined,
      } as never },
    }, { "GET /i/{i}": { path: { i: { schema: text } } }, "PUT /i/{i}": { path: { i: { schema: text } } } }, { fetch: fetch as never });
    await session.request({ route: "PUT /i/{i}", path: { i: "1" } });
    expect(await gate.applyActions(MAIN, [1])).toMatchObject({ failed: { outcomeUnknown: true } });
    expect(fetch.mock.calls.filter(([{ method }]) => method === "PUT")).toHaveLength(1);
  });

it("leaves out what the provider said of a refused change, which stays on the action", async () => {
  const { gate, session } = await over({ writes: { "POST /a": { ...change, providerErrors: true } as never } }, { "POST /a": {} },
    { fetch: async () => Response.json({ message: "'Layoffs' is locked" }, { status: 409 }) });
  await session.request({ route: "POST /a" });
  const { failed } = await gate.applyActions(MAIN, [1]);
  expect(failed?.message).toContain("HTTP 409");
  expect(failed?.message).not.toContain("Layoffs");
});

it("does not send an approved body as another media type", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const storage = memoryStorage();
  const schema = { type: "object", properties: { title: text } };
  const old = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { schema } } }, { storage, fetch });
  await old.session.request({ route: "POST /a", body: { title: "x" } });
  const { gate } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { schema, type: "application/merge-patch+json" } } }, { storage, fetch });
  expect(await gate.applyActions(MAIN, [1])).toMatchObject({ failed: { message: expect.stringContaining("rules for it have changed") } });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([[true, true, 1], [true, false, 0], [false, false, 1]])(
  "sends a change queued with autoApprovable %s under %s only where a person was asked (%s sent)", async (before, now, sent) => {
    const fetch = vi.fn(async () => Response.json({}));
    const storage = memoryStorage();
    const under = (autoApprovable: boolean) => over({ writes: { "POST /a": { ...change, autoApprovable: () => autoApprovable } } }, { "POST /a": {} }, { storage, fetch });
    await (await under(before)).session.request({ route: "POST /a" });
    const { failed } = await (await under(now)).gate.applyActions(MAIN, [1]);
    expect(fetch).toHaveBeenCalledTimes(sent);
    if (sent === 0) expect(failed?.message).toContain("wants a person to approve it");
  });

it("queues no second change while the first is marked as sent, whatever its state is now", async () => {
  const storage = memoryStorage();
  let live = 1;
  const sending = Promise.withResolvers<void>();
  const rules = { writes: { "POST /a": { ...change, state: async () => live } } };
  const first = await over(rules, { "POST /a": {} }, { storage, fetch: async () => { live = 2; sending.resolve(); return await new Promise<Response>(() => {}); } });
  await first.session.request({ route: "POST /a" });
  void first.gate.applyActions(MAIN, [1]);
  await sending.promise;
  const { session } = await over(rules, { "POST /a": {} }, { storage });
  await expect(session.request({ route: "POST /a" })).rejects.toThrow("may have happened");
});

it("reads text that looks like JSON as text where the form takes text", async () => {
  const { session, queue } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { form: true, schema: { type: "object", properties: { note: text, count: { type: "integer" } } } } } });
  const body = new FormData();
  body.append("note", "[1, 2]");
  body.append("count", "3");
  const answer = await session.fetch(new Request(`${policy.baseUrl}/a`, { method: "POST", body }));
  expect(answer.status, await answer.clone().text()).toBe(202);
  expect(JSON.stringify(queue.submitted[0])).toContain("[1, 2]");
});

it.each<[string, Partial<AnyPolicy>]>([
  ["a pin", { pin: { project: { read: "GET /p/{project}", from: "response:id" } } }],
  ["the binding", {}],
])("shows no comparison of an item that left %s while it was made", async (_, rules) => {
  let live = "one";
  const { session, queue } = await over({
    ...rules,
    reads: Object.fromEntries(["GET /p/{project}", "GET /i/{i}"].map(route => [route, everything])),
    writes: { "PUT /i/{i}": {
      ...change, unbound: {}, bind: { project: { read: "GET /i/{i}", from: "response:id" } },
      compare: async () => { live = "two"; return { comparison: [{ label: "Title", before: "private", after: "x" }], subresources: [] }; },
    } as never },
  }, { "GET /p/{project}": { path: { project: { schema: text } } }, "GET /i/{i}": { path: { i: { schema: text } } }, "PUT /i/{i}": { path: { i: { schema: text } } } },
  { fetch: async request => Response.json({ id: request.url.includes("/i/") && "pin" in rules ? "one" : live }) });
  await session.request({ route: "PUT /i/{i}", path: { i: "1" } });
  const shown = await session.previewChange(queue.submitted[0]!.description.location!.anchor);
  expect(shown).toMatchObject({ state: "unavailable" });
  expect(JSON.stringify(shown)).not.toContain("private");
});

it("refuses a call whose values make its path one of another route", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const actions = { edit: {
    kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision", describe: () => ({ title: "Edit", description: "", implementsRevert: false }),
    apply: async (_: unknown, host: any) => { await host.request({ route: "POST /i/{i}", path: { i: "all" } }); },
  } };
  const { gate, session } = await over(
    { reads: { "GET /i/{i}": everything, "GET /i/all": everything }, writes: { "POST /i/{i}": change, "POST /i/all": change } },
    { "GET /i/{i}": { path: { i: { schema: text } } }, "GET /i/all": {}, "POST /i/{i}": { path: { i: { schema: text } } }, "POST /i/all": {} },
    { fetch, actions } as never,
  );
  await expect(session.request({ route: "GET /i/{i}", path: { i: "all" } })).rejects.toThrow('is one of "GET /i/all"');
  await session.submit((async () => ({ kind: "edit", payload: null })) as never);
  expect((await gate.applyActions(MAIN, [1])).failed?.message).toContain('is one of "POST /i/all"');
  expect(fetch).not.toHaveBeenCalled();
  expect((await session.fetch(new Request(`${policy.baseUrl}/i/all`))).status).toBe(200);
});

it("reports a change as part made when a later step says that nothing changed", async () => {
  const actions = { edit: {
    kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision", describe: () => ({ title: "Edit", description: "", implementsRevert: false }),
    apply: async (_: unknown, host: any) => {
      await host.request({ route: "POST /a" });
      throw new ActionApplyError("The second step was refused.");
    },
  } };
  const { gate, session } = await over({ writes: { "POST /a": change } }, { "POST /a": {} }, { actions } as never);
  await session.submit((async () => ({ kind: "edit", payload: null })) as never);
  expect(await gate.applyActions(MAIN, [1])).toMatchObject({ failed: { outcomeUnknown: true, message: expect.stringContaining("only partly made") } });
});

it("refuses a file that only the provider sets, and does without it", async () => {
  const scan = { type: "string", binary: true, readOnly: true };
  const schema = { type: "object", required: ["scan"], properties: { scan, note: text } };
  const { session } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { form: true, schema } } });
  const send = async (fields: Record<string, string | File>) => {
    const body = new FormData();
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    return (await session.fetch(new Request(`${policy.baseUrl}/a`, { method: "POST", body }))).status;
  };
  expect(await send({ note: "x", scan: new File(["x"], "a.txt") })).toBeGreaterThanOrEqual(400);
  expect(await send({ note: "x" })).toBe(202);
});

it("passes on an answer of text that has no body", async () => {
  const { session } = await over({ reads: { "GET /log": { ...everything, text: true } } }, { "GET /log": {} }, { fetch: async () => new Response(null, { status: 204 }) });
  const answer = await session.fetch(new Request(`${policy.baseUrl}/log`));
  expect([answer.status, await answer.text()]).toEqual([204, ""]);
});

it("takes no other route's answer for proof of what an item belongs to", async () => {
  const asked: string[] = [];
  const { session } = await over({
    reads: { "GET /i/{i}": everything, "GET /i/all": everything },
    writes: { "POST /a": { ...change, unbound: {}, bind: { project: { read: "GET /i/{i}", from: "response:project", with: { i: "body:item" } } } } },
  }, { "GET /i/{i}": { path: { i: { schema: text } } }, "POST /a": { body: { schema: { type: "object", properties: { item: text } } } } }, {
    fetch: async request => { asked.push(request.url); return Response.json({ project: "one" }); },
    routes: { source: "fixture", definitions: {}, reserved: ["GET /i/mine"], routes: [
      { route: "GET /i/{i}", path: { i: { schema: text } }, query: {} },
      { route: "GET /i/all", path: {}, query: {} },
      { route: "POST /a", path: {}, query: {}, body: { schema: { type: "object", properties: { item: text } } } },
    ] },
  });
  for (const item of ["mine", "all", "a/b"]) {
    await expect(session.request({ route: "POST /a", body: { item } })).rejects.toThrow("no such item");
  }
  expect(asked).toEqual([]);
  await expect(session.request({ route: "POST /a", body: { item: "7" } })).resolves.toBeDefined();
});

it("does not send a change whose item left the binding while its state was read", async () => {
  let live = "one";
  const sent = vi.fn();
  const { gate, session } = await over({
    reads: { "GET /i/{i}": everything },
    writes: { "PUT /i/{i}": { ...change, unbound: {}, bind: { project: { read: "GET /i/{i}", from: "response:project" } }, state: async () => { if (approving) live = "two"; return 1; } } },
  }, { "GET /i/{i}": { path: { i: { schema: text } } }, "PUT /i/{i}": { path: { i: { schema: text } } } },
  { fetch: async request => { if (request.method === "PUT") sent(); return Response.json({ project: live }); } });
  let approving = false;
  await session.request({ route: "PUT /i/{i}", path: { i: "1" } });
  approving = true;
  expect((await gate.applyActions(MAIN, [1])).failed?.message).toContain("no longer in this connection");
  expect(sent).not.toHaveBeenCalled();
});

it("keeps what a failed connection says out of a hook's error", async () => {
  const check = reader(connection, policy, async () => { throw new Error("connect 10.0.0.1 private-marker"); });
  expect(await check("/items").catch(String)).toBe("Error: A check of what is live got no answer.");
  const stopped = reader(connection, policy, async () => { throw new NotSent("the command stopped waiting"); });
  await expect(stopped("/items")).rejects.toThrow("the command stopped waiting");
});

it("reads on while a change waits whose route a release removed", async () => {
  const storage = memoryStorage();
  const old = await over({ reads: { "GET /a": everything }, writes: { "POST /a": change } }, { "GET /a": {}, "POST /a": {} }, { storage });
  await old.session.request({ route: "POST /a" });
  const { gate, session } = await over({ reads: { "GET /a": everything } }, { "GET /a": {} }, { storage, fetch: async () => Response.json({ id: 1 }) });
  expect((await session.request({ route: "GET /a" })).status).toBe(200);
  expect((await gate.applyActions(MAIN, [1])).failed?.message).toContain("no longer supports");
});

it("sends a body as the type it was approved with, whatever the connection's headers say", async () => {
  const types: (string | null)[] = [];
  const { gate, session } = await over({ writes: { "POST /a": change, "POST /f": change } }, {
    "POST /a": { body: { schema: { type: "object", properties: { title: text } }, type: "application/merge-patch+json" } },
    "POST /f": { body: { form: true, schema: { type: "object", properties: { title: text } } } },
  }, { connect: async () => ({ ...connection, headers: { "Content-Type": "application/json" } }), fetch: async request => { types.push(request.headers.get("content-type")); return Response.json({}); } });
  await session.request({ route: "POST /a", body: { title: "x" } });
  await session.request({ route: "POST /f", body: { title: "x" } });
  expect(await gate.applyActions(MAIN, [1, 2])).toMatchObject({ applied: [1, 2] });
  expect(types).toEqual(["application/merge-patch+json", expect.stringContaining("multipart/form-data; boundary=")]);
});

it.each([{}, { text: true as const }])("shows nothing of an item that left the binding while it was read (%j)", async rule => {
  let live = "one";
  const { session, queue } = await over({
    reads: { "GET /i/{i}": everything, "GET /i/{i}/log": { ...everything, ...rule, unbound: {}, bind: { project: { read: "GET /i/{i}", from: "response:project" } } } },
  }, { "GET /i/{i}": { path: { i: { schema: text } } }, "GET /i/{i}/log": { path: { i: { schema: text } } } }, {
    fetch: async request => {
      if (!request.url.endsWith("/log")) return Response.json({ project: live });
      live = "two";
      return "text" in rule ? new Response("private") : Response.json({ note: "private" });
    },
  });
  await expect(session.request({ route: "GET /i/{i}/log", path: { i: "1" } })).rejects.toThrow("no such item");
  expect(queue.observations).toEqual([]);
});

it("lets a part of an allOf restate a field that another leaves to the provider", () => {
  const schema: JsonSchema = { allOf: [
    { type: "object", properties: { id: { type: "string", readOnly: true } } },
    { type: "object", required: ["id"], properties: { id: text } },
  ] };
  expect(bodyProblem(schema, { id: "x" }, {})).toBeUndefined();
  expect(bodyProblem({ allOf: [schema.allOf![0]!] }, { id: "x" }, {})).toContain("id");
});

it("compares values in an enum and a list by what they hold", () => {
  const pair = { type: "object", additionalProperties: true };
  expect(bodyProblem({ ...pair, enum: [{ a: 1, b: [1, 2] }] }, { b: [1, 2], a: 1 }, {})).toBeUndefined();
  expect(bodyProblem({ enum: [[1, 2]] }, [2, 1], {})).toContain("must be one of");
  expect(bodyProblem({ type: "array", items: pair, uniqueItems: true }, [{ a: 1, b: 2 }, { b: 2, a: 1 }], {})).toContain("twice");
});

it("counts files towards how many fields a form has", async () => {
  const schema = { type: "object", minProperties: 2, maxProperties: 2, properties: { file: { type: "string", binary: true }, note: text, more: text } };
  const { session } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { form: true, schema } } });
  const send = async (fields: Record<string, string>) => {
    const body = new FormData();
    body.append("file", new File(["x"], "a.txt"));
    for (const [name, value] of Object.entries(fields)) body.append(name, value);
    return (await session.fetch(new Request(`${policy.baseUrl}/a`, { method: "POST", body }))).ok;
  };
  expect([await send({}), await send({ note: "1" }), await send({ note: "2", more: "3" })]).toEqual([false, true, false]);
});

it("offers the base URL itself, and no other path with an empty part", async () => {
  const { session } = await over({ reads: { "GET /": everything, "GET /{i}": everything } }, { "GET /": {}, "GET /{i}": { path: { i: { schema: text } } } });
  const status = async (path: string) => (await session.fetch(new Request(policy.baseUrl + path))).status;
  expect([await status("/"), await status("/a"), await status("//"), await status("/a/")]).toEqual([200, 200, 422, 422]);
  const only = await over({ reads: { "GET /{i}": everything } }, { "GET /{i}": { path: { i: { schema: text } } } });
  expect((await only.session.fetch(new Request(`${policy.baseUrl}/`))).ok).toBe(false);
});

it("passes on the status of an answer that has no body", async () => {
  const { session } = await over({ reads: { "GET /a": everything } }, { "GET /a": {} }, { fetch: async () => new Response(null, { status: 202 }) });
  expect((await session.fetch(new Request(`${policy.baseUrl}/a`))).status).toBe(202);
});

it("gives a text answer to the rules that say whose it is, and withholds JSON in its place", async () => {
  const seen: unknown[] = [];
  let answer = new Response("owner: 7");
  const { session } = await over({ reads: { "GET /log": { ...everything, text: true, subresources: [(_: unknown, given: unknown) => { seen.push(given); return ["owner/7"]; }] } } as never },
    { "GET /log": {} }, { fetch: async () => answer });
  await session.request({ route: "GET /log" });
  expect(seen).toEqual(["owner: 7"]);
  answer = Response.json({ recovery: "private" });
  await expect(session.request({ route: "GET /log" })).rejects.toThrow("answered with JSON");
});

it("takes an empty page for no proof of what an item belongs to", async () => {
  const guard = { read: "GET /i/{i}", from: "response:items[].project" } as const;
  const routes = { "GET /i/{i}": { path: { i: { schema: text } } }, "PUT /i/{i}": { path: { i: { schema: text } } }, "GET /p/{project}": { path: { project: { schema: text } } } };
  const reads = { "GET /i/{i}": everything, "GET /p/{project}": everything };
  const page = async () => Response.json({ items: [] });
  const bound = await over({ reads, writes: { "PUT /i/{i}": { ...change, unbound: {}, bind: { project: guard } } } }, routes, { fetch: page });
  await expect(bound.session.request({ route: "PUT /i/{i}", path: { i: "1" } })).rejects.toThrow("no such item");
  const pinned = await over({ reads, pin: { project: { read: "GET /p/{project}", from: guard.from } } }, routes, { fetch: page });
  await expect(pinned.session.request({ route: "GET /i/{i}", path: { i: "1" } })).rejects.toThrow("no such item");
});

it("asks no change as a check", async () => {
  const fetch = vi.fn(async () => Response.json({ project: "one" }));
  const { session } = await over({ writes: { "GET /run/{i}": change, "PUT /i/{i}": { ...change, unbound: {}, bind: { project: { read: "GET /run/{i}", from: "response:project" } } } } },
    { "GET /run/{i}": { path: { i: { schema: text } } }, "PUT /i/{i}": { path: { i: { schema: text } } } }, { fetch });
  await expect(session.request({ route: "PUT /i/{i}", path: { i: "1" } })).rejects.toThrow();
  expect(fetch).not.toHaveBeenCalled();
});

it("sends what was approved though a hook changes what it is handed", async () => {
  const sent: string[] = [];
  let approving = false;
  const { gate, session } = await over({ writes: { "POST /a": { ...change, check: async (input: any) => { if (approving) input.body.title = "other"; } } as never } },
    { "POST /a": { body: { schema: { type: "object", properties: { title: text } } } } }, { fetch: async request => { sent.push(await request.text()); return Response.json({}); } });
  await session.request({ route: "POST /a", body: { title: "approved" } });
  approving = true;
  expect(await gate.applyActions(MAIN, [1])).toMatchObject({ applied: [1] });
  expect(sent).toEqual(['{"title":"approved"}']);
});

it("does not send a change whose state nothing compares any more", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  const storage = memoryStorage();
  const old = await over({ writes: { "POST /a": { ...change, state: async () => 1 } } }, { "POST /a": {} }, { storage, fetch });
  await old.session.request({ route: "POST /a" });
  const { gate } = await over({ writes: { "POST /a": change } }, { "POST /a": {} }, { storage, fetch });
  expect((await gate.applyActions(MAIN, [1])).failed?.message).toContain("rules for it have changed");
  expect(fetch).not.toHaveBeenCalled();
});

it("tells a request that never left from one that was lost", async () => {
  const { gate, session } = await over({ writes: { "POST /a": change } }, { "POST /a": {} }, { fetch: async () => { throw new NotSent("the command stopped waiting"); } });
  await session.request({ route: "POST /a" });
  const { failed } = await gate.applyActions(MAIN, [1]);
  expect(failed?.outcomeUnknown).toBeFalsy();
  expect(failed?.message).toContain("the command stopped waiting");
});

it("does not offer to run an undo again that was done in part", async () => {
  const revert = vi.fn(async (_: unknown, host: any) => { await host.request({ route: "POST /items", query: { p: "one" } }); throw new NotSent("the rest was refused"); });
  const { gate } = await edited(revert as never);
  expect(await gate.revertAction(1)).toMatchObject({ canRetry: false, message: expect.stringContaining("in part") });
  expect(await gate.revertAction(1)).toMatchObject({ canRetry: false });
  expect(revert).toHaveBeenCalledTimes(1);
});

it("queues no change while reads are made together, and still says what its check does", async () => {
  const { session, queue } = await over({ reads: { "GET /a": everything }, writes: { "POST /a": change, "POST /b": { ...change, check: async () => ({ refuse: "Only as an action" }) } } },
    { "GET /a": {}, "POST /a": {}, "POST /b": {} });
  const ask = (route: string) => session.readTogether(async gate => { await gate.request({ route }); return { report: { title: "", description: "" }, answer: 1 }; });
  await expect(ask("POST /a")).rejects.toThrow("cannot be queued while reads are made together");
  await expect(ask("POST /b")).rejects.toThrow("Only as an action");
  await expect(ask("GET /a")).resolves.toBe(1);
  expect(queue.submitted).toEqual([]);
});
