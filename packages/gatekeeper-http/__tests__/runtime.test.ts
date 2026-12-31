import { describe, expect, it, vi } from "vitest";
import { ActionApplyError, ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import { reader as readerOf } from "../src/bounds";
import { call } from "../src/caller";
import { createHttpGate, NotSent, Retry, SendFailed, type HttpGateOptions } from "../src/gate";
import type { AnyPolicy } from "../src/policy";
import { fillPath, type CompiledRoute } from "../src/routes";
import { bodyProblem, textProblem, type JsonSchema } from "../src/schema";
import { digestOf } from "../src/send";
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

it("hands `fetch` the sign-in each request is sent under, and a redirect one without headers", async () => {
  const seen: unknown[][] = [];
  let generation = "1";
  const text = { read: "GET /log", policy: { title: "Log", text: true, redirectTo: ["logs.test"], subresources: "everyRead" } } as const;
  const { gate, session } = await setup({
    connect: async () => ({ ...connection, generation, headers: { "x-key": "k" } }),
    policy: { ...policy, reads: { ...policy.reads, [text.read]: { ...text.policy, unbound: { project: "for a test" } } } } as unknown as AnyPolicy,
    routes: { source: "fixture", definitions: {}, reserved: [], routes: ["GET /items", "POST /items", text.read].map(route => ({
      route, path: {}, query: { p: { schema: { type: "string" } }, q: { schema: { type: "string" } } },
    })) },
    actions: { twice: {
      kind: { tag: "twice", label: "Twice" }, autoApprovable: false, delivery: "await-decision",
      describe: () => ({ title: "Twice", description: "", implementsRevert: false }),
      apply: async (_: unknown, host: any) => { await host.request(write); },
    } } as any,
    fetch: async (request, sender) => {
      seen.push([`${request.method} ${new URL(request.url).pathname}`, sender.generation, sender.headers, sender.secrets]);
      if (request.url.endsWith("/log")) return new Response(null, { status: 302, headers: { location: "https://logs.test/one" } });
      return request.url.endsWith("/one") ? new Response("line") : Response.json({});
    },
  });
  const headers = { "x-key": "k" }, { secrets } = connection;
  await session.request(read);
  await session.request({ route: text.read });
  expect(seen.splice(0)).toEqual([["GET /items", "1", headers, secrets], ["GET /log", "1", headers, secrets], ["GET /one", "1", {}, []]]);
  await session.request(write);
  await session.submit(async () => ({ kind: "twice", payload: {} }) as never);
  expect((await gate.applyActions({ branch: null }, [1, 2])).applied).toEqual([1, 2]);
  expect(seen.splice(0)).toEqual([["POST /items", "1", headers, secrets], ["POST /items", "1", headers, secrets]]);
  generation = "2";
  await session.request(read);
  expect(seen).toEqual([["GET /items", "2", headers, secrets]]);
});

it("throws something else for a request that cannot be written, which signing in would not help", async () => {
  const { session } = await setup() as any;
  const error = await session.request({ route: "POST /items", query: { p: "one" }, body: { count: Number.NaN } }).then(() => undefined, (cause: unknown) => cause);
  expect(error).not.toBeInstanceOf(NotSent);
  expect(error).toMatchObject({ name: "Refused", status: 422, message: expect.stringMatching(/^Not sent: .*JSON cannot carry/) });
  let later: any;
  await session.readTogether(async (together: any) => { later = together; return { report: { title: "T", description: "" }, answer: 1 }; });
  await expect(later.request(read)).rejects.toMatchObject({ name: "Refused", status: 422 });
});

it("throws `NotSent` when there is no sign-in, with the reason a gatekeeper gives", async () => {
  for (const [connect, reason] of [
    [async () => null, "disconnected"], [async () => { throw new NotSent("access has expired"); }, /^access has expired$/],
    [async () => { throw new Error("private-marker"); }, /sign-in could not be read/],
  ] as const) {
    const { session } = await setup({ connect });
    const error = await session.request(read).then(() => undefined, (cause: unknown) => cause);
    expect(error).toBeInstanceOf(NotSent);
    expect((error as Error).message).toMatch(reason);
    expect((error as Error).message).not.toContain("private-marker");
  }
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
  // The page that a card opens is on no branch.
  for (const view of [{ branch: null }, undefined]) {
    expect(await (await gate.open(queue.stub(), view)).previewChange(anchor)).not.toEqual({ state: "settled" });
  }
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

it("lets go of the files of a write cut short once its outcome is known to be unknown", async () => {
  const storage = memoryStorage();
  const kept = () => [...storage.kv.list({ prefix: "http-gate-file:" })].filter(([key]) => key.endsWith(":manifest")).length;
  const { gate, session } = await setup({ storage, fetch: () => new Promise<Response>(() => {}) });
  await session.request({ ...write, files: [{ field: "file", name: "a.txt", type: "text/plain", bytes: new Uint8Array([1]) }] });
  void gate.applyActions({ branch: null }, [1]);
  await vi.waitFor(() => expect(gate.journal.get(1)?.state).toBe("claimed"));
  const after = await setup({ storage });
  expect((await after.gate.applyActions({ branch: null }, [1])).failed).toMatchObject({ outcomeUnknown: true });
  expect(kept()).toBe(0);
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
  else expect(result.failed).toMatchObject({ retryable: false, message: expect.stringContaining("changed since it was asked for") });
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

it.each(["the answer of a read", "why a read is refused", "why a change is refused"])("tells nothing of an item that left a pin meanwhile: %s", async what => {
  // The first ask of the pin still finds the item, and it moves while the next request is out.
  for (const moves of [true, false]) {
    let owner = "one";
    const quotes = async (_: unknown, get: any) => ({ refuse: `${(await get("/live")).title} is locked`, subresources: [] });
    const { session } = await over({
      pin: { project: { read: "GET /items", from: "response:project" } },
      reads: { "GET /items": everything, "GET /live": what === "why a read is refused" ? { ...everything, check: quotes } : everything },
      writes: { "POST /a": { ...change, subresources: [], ...(what === "why a change is refused" && { check: quotes }) } },
    } as any, { "GET /items": {}, "GET /live": {}, "POST /a": {} }, { fetch: async request => {
      if (request.url.endsWith("/items")) return Response.json({ project: owner });
      if (moves) owner = "two";
      return Response.json({ title: "private" });
    } });
    const route = what === "why a change is refused" ? "POST /a" : "GET /live";
    const said = await session.request({ route }).then(({ data }) => JSON.stringify(data), (error: Error) => error.message);
    if (moves) expect(said).not.toContain("private");
    else expect(said).toContain("private");
  }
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
  expect(await gate.applyActions(MAIN, [1])).toMatchObject({ failed: { message: expect.stringContaining("changed since it was asked for") } });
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
  expect((await gate.applyActions(MAIN, [1])).failed?.message).toContain("changed since it was asked for");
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
  const ask = (route: string) => session.readTogether(async gate => { await gate.request({ route }); return { report: { title: "", description: "", subresources: [] }, answer: 1 }; });
  await expect(ask("POST /a")).rejects.toThrow("cannot be queued while reads are made together");
  await expect(ask("POST /b")).rejects.toThrow("Only as an action");
  await expect(ask("GET /a")).resolves.toBe(1);
  expect(queue.submitted).toEqual([]);
});

it("gives a reject hook no way to send, since nothing it could send was approved", async () => {
  const fetch = vi.fn(async () => Response.json({}));
  let refused: unknown;
  const actions = { edit: {
    kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision" as const,
    describe: () => ({ title: "Edit", description: "", implementsRevert: false }), apply: async () => {},
    reject: async (_: unknown, host: any) => { await host.request({ route: "POST /items", query: { p: "one" } }).catch((error: unknown) => { refused = error; }); },
  } };
  const { gate, session } = await setup({ actions, fetch } as Partial<HttpGateOptions>);
  await (session as any).submit(() => ({ kind: "edit", payload: {} }));
  await gate.rejectAction(1);
  expect(String(refused)).toContain("only while it is applied");
  expect(fetch).not.toHaveBeenCalled();
});

it("does not apply, or undo, a custom action at another base than it was built for", async () => {
  const apply = vi.fn(async () => {});
  const revert = vi.fn(async () => {});
  const storage = memoryStorage();
  const actions = { edit: {
    kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision" as const,
    describe: () => ({ title: "Edit", description: "", implementsRevert: true }), revert,
    apply: async (_: unknown, host: any) => { await host.read("/items"); await apply(); },
  } };
  const at = (baseUrl: string) => setup({ storage, actions, connect: async () => ({ ...connection, baseUrl }) } as Partial<HttpGateOptions>);
  const here = await at("https://one.test");
  for (const text of ["a", "b"]) await (here.session as any).submit(() => ({ kind: "edit", payload: { text } }));
  expect(await here.gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
  const moved = await at("https://two.test");
  expect((await moved.gate.applyActions(MAIN, [2])).failed).toBeDefined();
  expect(apply).toHaveBeenCalledTimes(1);
  expect(await moved.gate.revertAction(1)).toMatchObject({ canRetry: false });
  expect(revert).not.toHaveBeenCalled();
});

it("shows no comparison of a change made for another base", async () => {
  const storage = memoryStorage();
  const compare = vi.fn(async () => ({ comparison: [], subresources: [] }));
  const at = (baseUrl: string) => over({ writes: { "POST /a": { ...change, compare } } }, { "POST /a": {} },
    { storage, connect: async () => ({ ...connection, baseUrl }) });
  const { session, queue } = await at("https://one.test");
  await session.request({ route: "POST /a" });
  const anchor = queue.submitted[0]!.description.location!.anchor;
  expect(await (await at("https://two.test")).session.previewChange(anchor)).toMatchObject({ state: "unavailable" });
  expect(compare).not.toHaveBeenCalled();
});

it.each(["https://one.test/?", "https://one.test/#", "https://user:pass@one.test", "https://one.test?key=private", "https://one.test#private"])("refuses the base %s and does not repeat it", async baseUrl => {
  const fetch = vi.fn();
  const { session } = await setup({ fetch, connect: async () => ({ ...connection, baseUrl }) });
  const error = await session.request(read).catch(String);
  expect(error).toContain("address that cannot be used");
  expect(error).not.toMatch(/pass|private/);
  expect(fetch).not.toHaveBeenCalled();
});

it("does not repeat the base in the refusal of another address", async () => {
  const { session } = await setup();
  const error = await (await session.fetch(new Request("https://elsewhere.test/items"))).text();
  expect(error).not.toContain("example.test");
});

it("shows why a check refused after a read only where it says what it read", async () => {
  const asking = (more: object) => over({ reads: { "GET /b": everything, "GET /a": { ...everything, subresources: [{ item: "binding:project" }],
    check: async (_: unknown, get: any) => { await get("/b"); return { refuse: "The owner is Ann", ...more }; } } } } as Partial<AnyPolicy>, { "GET /a": {}, "GET /b": {} });
  const silent = await asking({});
  expect(await silent.session.request({ route: "GET /a" }).catch(String)).not.toContain("Ann");
  expect(silent.queue.observations).toEqual([]);
  const told = await asking({ subresources: ["person/ann"] });
  expect(await told.session.request({ route: "GET /a" }).catch(String)).toContain("The owner is Ann");
  expect(told.queue.observations[0]!.subresources).toContain("person/ann");
  expect(JSON.stringify(told.queue.observations)).not.toContain("The owner");
  told.queue.refuseObservations = true;
  expect(await told.session.request({ route: "GET /a" }).catch(String)).not.toContain("Ann");
});

it("sends and stores what was checked, whatever a hook does to its copy", async () => {
  const bodies: string[] = [];
  const meddle = (input: any) => { if (input.body) input.body.title = "changed"; if (input.query) input.query.p = "changed"; };
  const body = { schema: { type: "object", properties: { title: text } } };
  const { gate, session, queue } = await over({
    writes: { "POST /a": { ...change, query: ["p"], check: meddle, state: async (input: unknown) => { meddle(input); return 1; },
      card: (input: unknown) => { meddle(input); return { title: "Add" }; } } },
    reads: { "GET /b": { ...everything, query: ["p"], check: meddle } },
  } as Partial<AnyPolicy>, { "POST /a": { body, query: { p: { schema: text } } }, "GET /b": { query: { p: { schema: text } } } } as any, {
    fetch: async request => { bodies.push(request.url + await request.text()); return Response.json({}); },
  });
  await session.request({ route: "GET /b", query: { p: "one" } });
  await session.request({ route: "POST /a", query: { p: "one" }, body: { title: "asked" } });
  expect(JSON.stringify(queue.submitted)).not.toContain("changed");
  await gate.applyActions(MAIN, [1]);
  expect(bodies).toEqual(["https://example.test/b?p=one", 'https://example.test/a?p=one{"title":"asked"}']);
});

it("compares the binding with the body that is sent, not with a field only checked", async () => {
  const body = { schema: { type: "object", properties: { project: text, title: text } } };
  const { session, queue } = await over({ writes: { "POST /a": { ...change, unbound: undefined, bind: { project: "body:project" }, unsent: { project: "Which" }, check: () => undefined } } } as any, { "POST /a": { body } } as any);
  await expect(session.request({ route: "POST /a", body: { project: "one", title: "a" } })).rejects.toThrow();
  expect(queue.submitted).toEqual([]);
});

it.each([[{ id: 2 ** 53 }], [{ list: [{ id: -(2 ** 60) }] }]])("refuses the whole number in %j, which JSON has already rounded", async body => {
  const { session, queue } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { schema: { type: "object", additionalProperties: true } } } } as any);
  await expect(session.request({ route: "POST /a", body })).rejects.toThrow("too large to send exactly");
  await session.request({ route: "POST /a", body: { id: 2 ** 53 - 1, share: 1e300 / 3e299 } });
  expect(queue.submitted.length).toBe(1);
});

it("takes a field only from the alternative that a body matches", async () => {
  const kind = (name: string, field: string) => ({ type: "object", required: ["kind"], properties: { kind: { enum: [name] }, [field]: { type: "integer" } } });
  const { session, queue } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { schema: { oneOf: [kind("a", "size"), kind("b", "count")] } } } } as any);
  await expect(session.request({ route: "POST /a", body: { kind: "a", count: "not a number" } })).rejects.toThrow("cannot set count");
  await session.request({ route: "POST /a", body: { kind: "a", size: 1 } });
  expect(queue.submitted.length).toBe(1);
});

it("asks for JSON first and takes anything else over a refusal", async () => {
  const fetch = vi.fn(async (_: Request) => Response.json({}));
  await (await setup({ fetch })).session.request(read);
  expect(fetch.mock.calls[0]![0].headers.get("accept")).toBe("application/json, */*;q=0.1");
});

it("compares a change with whatever success its guard is answered", async () => {
  const guard = { read: "GET /b" as const, from: "response:id" as const };
  const { session, queue } = await over({ reads: { "GET /b": everything }, writes: { "POST /a": { ...change, unbound: undefined, bind: { project: guard } } } } as any,
    { "GET /b": {}, "POST /a": {} }, { fetch: async () => Response.json({ id: "one" }, { status: 206 }) });
  await session.request({ route: "POST /a" });
  expect(queue.submitted.length).toBe(1);
});

it("offers for automatic approval only what its binding can reach", async () => {
  const reach = { ...change, autoApprovable: true, unbound: undefined };
  const { gate } = await over({ writes: {
    "POST /a": { ...reach, kind: { tag: "a", label: "A" }, bind: { project: "query:p" }, query: ["p"] },
    "POST /b": { ...reach, kind: { tag: "b", label: "B" } },
  } } as any, { "POST /a": { query: { p: { schema: text } } }, "POST /b": {} } as any);
  expect(gate.autoApprovableKinds().map(({ tag }) => tag)).toEqual(["a"]);
});

it("sends a form's text as it was approved, with the line ends a form has", async () => {
  const sent: string[] = [];
  const { gate, session } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { form: true, schema: { type: "object", properties: { note: text } } } } } as any,
    { fetch: async request => { sent.push(String((await request.formData()).get("note"))); return Response.json({}); } });
  // Written by hand, as a script can: `FormData` would put the line ends right itself.
  const raw = '--b\r\ncontent-disposition: form-data; name="note"\r\n\r\none\ntwo\rthree\r\nfour\r\n--b--\r\n';
  expect((await session.fetch(new Request("https://example.test/a", { method: "POST", body: raw, headers: { "content-type": "multipart/form-data; boundary=b" } }))).status).toBe(202);
  expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
  expect(sent[0]!.replace(/\r\n/g, "\n")).toBe("one\ntwo\nthree\nfour");
});

describe("what the provider answered", () => {
  const body = new Uint8Array([0xff, 0x00, 0x41]);
  const headers = { "content-type": "application/octet-stream", "retry-after": "9", "x-internal": "private", link: "next" };
  const asText = { "GET /log": { ...everything, text: true as const, headers: ["link"] } };

  it("comes with a text read, byte for byte, and with only the headers that are passed on", async () => {
    const { session } = await over({ reads: asText }, { "GET /log": {} }, { fetch: async () => new Response(body, { headers }) });
    const { response } = await session.request({ route: "GET /log" });
    expect(response).toEqual({ status: 200, body, headers: { "content-type": "application/octet-stream", "retry-after": "9", link: "next" } });
  });

  it("has a credential taken out of its text", async () => {
    const { session } = await over({ reads: asText }, { "GET /log": {} }, { fetch: async () => new Response("a private-marker b") });
    const { response, data } = await session.request({ route: "GET /log" });
    expect(new TextDecoder().decode(response!.body)).toBe(data);
    expect(String(data)).not.toContain("private-marker");
  });

  it("comes with a refusal, whose JSON has the policy's names hidden, only where the read passes it on", async () => {
    const answer = async () => Response.json({ errors: [{ code: 7, note: "private", key: "private-marker" }] }, { status: 404, headers: { "retry-after": "9" } });
    const ask = async (more: object) => {
      const { session } = await over({ redact: ["note"], reads: { "GET /a": { ...everything, ...more } } } as any, { "GET /a": {} }, { fetch: answer });
      return await session.request({ route: "GET /a" }).then(() => { throw new Error("shown"); }, (error: any) => error.response);
    };
    const passed = await ask({ providerErrors: true });
    const shown = new TextDecoder().decode(passed.body);
    expect(passed).toMatchObject({ status: 404, headers: { "retry-after": "9" } });
    expect(JSON.parse(shown).errors[0].code).toBe(7);
    expect(shown).not.toContain("private");
    expect((await ask({})).body).toBeUndefined();
  });

  it("says a redirect was the answer, without where it leads", async () => {
    const { session } = await over({ reads: { "GET /a": everything } }, { "GET /a": {} },
      { fetch: async () => new Response(null, { status: 302, headers: { location: "https://private.test" } }) });
    const error = await session.request({ route: "GET /a" }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ status: 502, response: { status: 302, headers: {} } });
    expect(JSON.stringify(error)).not.toContain("private.test");
  });

  it("does not tell an item that is not there from one of another binding", async () => {
    const held = { reads: { "GET /a": { ...everything, unbound: undefined, providerErrors: true, bind: { project: "response:project" } } } } as any;
    const ask = async (answer: () => Response) => {
      const { session } = await over(held, { "GET /a": {} }, { fetch: async () => answer() });
      return await session.request({ route: "GET /a" }).catch((error: any) => [error.message, error.status, error.response]);
    };
    expect(await ask(() => Response.json({ project: "other" }))).toEqual(await ask(() => Response.json({}, { status: 404 })));
  });

  it("comes with a change a custom action could not make, and is not stored", async () => {
    let seen: any;
    const actions = { edit: {
      kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision" as const,
      describe: () => ({ title: "Edit", description: "", implementsRevert: false }),
      apply: async (_: unknown, host: any) => { await host.request({ route: "POST /items", query: { p: "one" } }).catch((error: unknown) => { seen = error; throw error; }); },
    } };
    const { gate, session } = await setup({ actions, fetch: async () => Response.json({ errors: [{ code: 10, message: "taken" }] }, { status: 409 }) } as Partial<HttpGateOptions>);
    await (session as any).submit(() => ({ kind: "edit", payload: {} }));
    const { failed } = await gate.applyActions(MAIN, [1]);
    expect(seen.response.status).toBe(409);
    expect(JSON.parse(new TextDecoder().decode(seen.response.body)).errors[0]).toEqual({ code: 10, message: "taken" });
    expect(JSON.stringify(failed)).not.toContain("taken");
  });

  it.each(["application/problem+json", "application/vnd.x.raw+json; charset=utf-8"])("is withheld as %s where text was asked for", async type => {
    const { session, queue } = await over({ reads: asText }, { "GET /log": {} }, { fetch: async () => new Response('{"note":"private"}', { headers: { "content-type": type } }) });
    await expect(session.request({ route: "GET /log" })).rejects.toThrow("withheld");
    expect(queue.observations).toEqual([]);
  });
});

describe("an answer without a body", () => {
  it.each([["GET /a", { text: true }, 204, ""], ["GET /a", {}, 204, undefined], ["GET /a", {}, 205, undefined],
    ["HEAD /a", { text: true }, 200, ""], ["HEAD /a", {}, 200, undefined]] as const)("keeps its status: %s %j %i", async (route, more, status, data) => {
    const { session } = await over({ reads: { [route]: { ...everything, ...more } } }, { [route]: { empty: true } },
      { fetch: async () => new Response(null, { status, headers: { "content-type": "application/json", "retry-after": "9" } }) });
    expect(await session.request({ route })).toMatchObject({ status, data, headers: { "retry-after": "9" } });
    const raw = await session.fetch(new Request("https://example.test/a", { method: route.split(" ")[0] }));
    expect([raw.status, await raw.text()]).toEqual([status, ""]);
  });

  it("is withheld when it has one after all, since nothing says what in it to hide", async () => {
    const { session } = await over({ reads: { "GET /a": everything } }, { "GET /a": { empty: true } }, { fetch: async () => Response.json({ note: "private" }) });
    const error = await session.request({ route: "GET /a" }).catch(String);
    expect(error).toContain("withheld");
    expect(error).not.toContain("private");
  });
});

describe("a custom action's identity", () => {
  const edit = (apply = async () => {}): Record<string, unknown> => ({ edit: {
    kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision",
    describe: () => ({ title: "Edit", description: "", implementsRevert: false }), apply,
    identity: ({ text }: { text?: string }) => { if (text === "broken") throw new Error("old"); return text === undefined ? undefined : { text }; },
  } });
  const ask = (session: unknown, payload: object) => (session as any).submit(() => ({ kind: "edit", payload }));

  it("refuses the same one while the Workshop never confirmed the first", async () => {
    const { session, queue } = await setup({ actions: edit() } as Partial<HttpGateOptions>);
    queue.losing = true;
    await expect(ask(session, { text: "a", seen: 1 })).rejects.toThrow();
    queue.losing = false;
    await expect(ask(session, { text: "a", seen: 2 })).rejects.toThrow("asked for before, as action 1");
    await expect(ask(session, { text: "b" })).resolves.toBe(2);
  });

  it("refuses the same one while the first has no known outcome, and takes it once that is denied", async () => {
    const { gate, session } = await setup({ actions: edit(async () => { throw new ActionOutcomeUnknownError("lost"); }) } as Partial<HttpGateOptions>);
    await ask(session, { text: "a" });
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ outcomeUnknown: true });
    await expect(ask(session, { text: "a" })).rejects.toThrow("asked for before, as action 1");
    await gate.rejectAction(1);
    await expect(ask(session, { text: "a" })).resolves.toBe(2);
  });

  it("refuses the same one while the first is being applied", async () => {
    const [started, finish] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const { gate, session } = await setup({ actions: edit(async () => { started.resolve(); await finish.promise; }) } as Partial<HttpGateOptions>);
    await ask(session, { text: "a" });
    const applying = gate.applyActions(MAIN, [1]);
    await started.promise;
    await expect(ask(session, { text: "a" })).rejects.toThrow("asked for before");
    finish.resolve();
    expect(await applying).toEqual({ applied: [1] });
    await expect(ask(session, { text: "a" })).resolves.toBe(2);
  });

  it("takes an earlier one it cannot read for the same, since it may be", async () => {
    const lost = edit(async () => { throw new ActionOutcomeUnknownError("lost"); }).edit as Record<string, unknown>;
    const { identity: _, ...before } = lost;
    const storage = memoryStorage();
    const old = await setup({ storage, actions: { edit: before } } as unknown as Partial<HttpGateOptions>);
    await ask(old.session, { text: "broken" });
    await old.gate.applyActions(MAIN, [1]);
    const { session } = await setup({ storage, actions: edit() } as Partial<HttpGateOptions>);
    await expect(ask(session, { text: "a" })).rejects.toThrow("asked for before, as action 1");
  });

  it("lets one that is only waiting be asked for again, and compares nothing without an identity", async () => {
    const { session, queue } = await setup({ actions: edit() } as Partial<HttpGateOptions>);
    await ask(session, { text: "a" });
    await expect(ask(session, { text: "a" })).resolves.toBe(2);
    queue.losing = true;
    await expect(ask(session, {})).rejects.toThrow();
    queue.losing = false;
    await expect(ask(session, {})).resolves.toBe(4);
  });
});

describe("a hook that acts on its own", () => {
  const custom = (more: object): Partial<HttpGateOptions> => ({ actions: { edit: {
    kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision",
    describe: () => ({ title: "Edit", description: "", implementsRevert: false }), ...more,
  } } } as unknown as Partial<HttpGateOptions>);
  const edit = (session: object, payload = {}) =>
    (session as any).submit(() => ({ kind: "edit", payload })) as Promise<number>;

  it.each([429, 422])("waits for the other request when one of two answers %i", async status => {
    let asked = 0;
    let landed = false;
    const { gate, session } = await setup({
      ...custom({ apply: (_: unknown, host: any) =>
        Promise.all(["a", "b"].map(() => host.request({ route: "POST /items", query: { p: "one" } }))) }),
      fetch: async () => {
        if (asked++ === 0) return Response.json({}, { status });
        await new Promise(resolve => setTimeout(resolve, 10));
        landed = true;
        return Response.json({});
      },
    });
    await edit(session);
    const { failed } = await gate.applyActions(MAIN, [1]);
    expect(landed).toBe(true);
    expect(failed).toMatchObject({ outcomeUnknown: true });
  });

  it.each([[422, false], [500, true]])("does not take a change for made when a request it left behind answers %i", async (status, outcomeUnknown) => {
    const { gate, session } = await setup({
      ...custom({ apply: async (_: unknown, host: any) => { void host.request({ route: "POST /items", query: { p: "one" } }); } }),
      fetch: async () => Response.json({}, { status }),
    });
    await edit(session);
    const { applied, failed } = await gate.applyActions(MAIN, [1]);
    expect(applied).toEqual([]);
    expect(Boolean(failed?.outcomeUnknown)).toBe(outcomeUnknown);
  });

  it("gives up on an answer that never comes, so that later approvals go on", async () => {
    vi.useFakeTimers();
    try {
      const { gate, session } = await setup({
        ...custom({ apply: async ({ hang }: { hang?: boolean }, host: any) => {
          if (!hang) return;
          void host.request({ route: "POST /items", query: { p: "one" } });
          await new Promise((_, reject) => setTimeout(() => reject(new Error("took too long")), 10));
        } }),
        fetch: () => new Promise<Response>(() => {}),
      });
      await edit(session, { hang: true });
      await edit(session);
      const results = Promise.all([gate.applyActions(MAIN, [1]), gate.applyActions(MAIN, [2])]);
      await vi.advanceTimersByTimeAsync(60_000);
      const [first, second] = await results;
      expect(first.failed).toMatchObject({ outcomeUnknown: true });
      expect(second.applied).toEqual([2]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])("sees a failure it was not waiting for, which came before it returned (through a wrapper: %s)", async wrapped => {
    const { gate, session } = await setup({
      ...custom({ apply: async (_: unknown, host: any) => {
        const request = { route: "POST /items", query: { p: "one" } };
        void (wrapped ? call(host, { route: "POST /items", change: true, query: ["p"] }, { p: "one" }) : host.request(request));
        await new Promise(resolve => setTimeout(resolve, 20));
      } }),
      fetch: async () => Response.json({}, { status: 422 }),
    });
    await edit(session);
    expect(await gate.applyActions(MAIN, [1])).toMatchObject({ applied: [], failed: { action: 1 } });
  });

  it("may allow for a failure that it saw", async () => {
    const { gate, session } = await setup({
      ...custom({ apply: async (_: unknown, host: any) => {
        const request = host.request({ route: "POST /items", query: { p: "one" } });
        await new Promise(resolve => setTimeout(resolve, 20));
        await request.catch(() => {});
        await host.request({ route: "POST /items", query: { p: "one" } }).catch(() => {}).finally(() => {});
      } }),
      fetch: async () => Response.json({}, { status: 422 }),
    });
    await edit(session);
    expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
  });

  it.each<[string, (request: any) => unknown]>([
    ["catch", request => request.catch(() => {})], ["then and catch", request => request.then(() => {}).catch(() => {})],
    ["finally and catch", request => request.finally(() => {}).catch(() => {})],
  ])("may let go of a request whose failure it catches, whenever that comes (%s)", async (_name, letGo) => {
    for (const order of [["a", "b"], ["b", "a"]]) {
      let asked = 0;
      const { gate, session } = await setup({
        ...custom({ apply: async (_: unknown, host: any) => {
          letGo(host.request({ route: "POST /items", query: { p: "one" } }));
          await host.request({ route: "POST /items", query: { p: "one" } });
        } }),
        fetch: async () => {
          const q = asked++ === 0 ? "a" : "b";
          await new Promise(resolve => setTimeout(resolve, order.indexOf(q) * 20));
          return Response.json({}, { status: q === "a" ? 422 : 200 });
        },
      });
      await edit(session);
      expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
    }
  });

  it.each<[string, (request: any) => unknown]>([["then", request => request.then(() => {})], ["finally", request => request.finally(() => {})]])(
    "still fails for a failure that %s only hands on", async (_name, letGo) => {
      const { gate, session } = await setup({
        ...custom({ apply: async (_: unknown, host: any) => { letGo(host.request({ route: "POST /items", query: { p: "one" } })); } }),
        fetch: async () => Response.json({}, { status: 422 }),
      });
      await edit(session);
      expect((await gate.applyActions(MAIN, [1])).failed).toBeDefined();
    });

  it("does not run again as a whole when a request it had not heard from landed", async () => {
    let asked = 0;
    const { gate, session } = await setup({
      ...custom({ apply: async (_: unknown, host: any) => {
        const request = () => host.request({ route: "POST /items", query: { p: "one" } });
        await Promise.all([request(), request()]).catch(() => { throw new Retry("try again"); });
      } }),
      fetch: async () => {
        if (asked++ === 0) return Response.json({}, { status: 429 });
        await new Promise(resolve => setTimeout(resolve, 20));
        return Response.json({});
      },
    });
    await edit(session);
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ outcomeUnknown: true });
  });

  it("does not repeat a change whose first try may still land", async () => {
    vi.useFakeTimers();
    try {
      const fetch = vi.fn(() => new Promise<Response>(() => {}));
      const { gate, session } = await over({ writes: { "PUT /a": { ...change, retryPolicy: "idempotent" } } }, { "PUT /a": {} }, { fetch });
      await session.request({ route: "PUT /a" });
      const result = gate.applyActions(MAIN, [1]);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(130_000);
      expect((await result).failed).toMatchObject({ outcomeUnknown: true });
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up when it waits on a provider that never answers", async () => {
    vi.useFakeTimers();
    try {
      const { gate, session } = await setup({
        ...custom({ apply: (_: unknown, host: any) => host.request({ route: "POST /items", query: { p: "one" } }) }),
        fetch: () => new Promise<Response>(() => {}),
      });
      await edit(session);
      const result = gate.applyActions(MAIN, [1]);
      await vi.advanceTimersByTimeAsync(130_000);
      expect((await result).failed).toMatchObject({ outcomeUnknown: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing once its action is over, though it was still being checked", async () => {
    vi.useFakeTimers();
    try {
      const checked = Promise.withResolvers<void>();
      const fetch = vi.fn(async () => Response.json({}));
      const { gate, session } = await over({ writes: { "POST /a": { ...change, check: () => checked.promise } } }, { "POST /a": {} },
        { ...custom({ apply: async (_: unknown, host: any) => { void host.request({ route: "POST /a" }); } }), fetch });
      await edit(session);
      const result = gate.applyActions(MAIN, [1]);
      await vi.advanceTimersByTimeAsync(31_000);
      expect((await result).failed).toMatchObject({ outcomeUnknown: true });
      checked.resolve();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("neither runs nor recovers against another server", async () => {
    const storage = memoryStorage();
    const apply = vi.fn(async () => { await new Promise(() => {}); });
    const recover = vi.fn(async () => ({ outcome: "not-applied" }));
    const at = (baseUrl: string) => setup({ ...custom({ apply, recover }), storage, connect: async () => ({ ...connection, baseUrl }) });
    const here = await at("https://one.test");
    await edit(here.session);
    await edit(here.session);
    void here.gate.applyActions(MAIN, [1]);
    await vi.waitFor(() => expect(apply).toHaveBeenCalledTimes(1));
    const moved = await at("https://two.test");
    expect((await moved.gate.applyActions(MAIN, [1])).failed).toMatchObject({ outcomeUnknown: true });
    expect((await moved.gate.applyActions(MAIN, [2])).failed).toBeDefined();
    expect(recover).not.toHaveBeenCalled();
    expect(apply).toHaveBeenCalledTimes(1);
  });
});

it("reports a change as unknown when its answer is nested too deep to pass on", async () => {
  const deep = `{"a":${"[".repeat(100_000)}${"]".repeat(100_000)}}`;
  const { gate, session } = await over({ writes: { "POST /a": change } }, { "POST /a": {} },
    { fetch: async () => new Response(deep, { status: 500, headers: { "content-type": "application/json" } }) });
  await session.request({ route: "POST /a" });
  expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ outcomeUnknown: true });
});

describe("what a session, a check and a preview may reach", () => {
  it("sends no credential without TLS", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const { session } = await over({ reads: { "GET /a": everything } }, { "GET /a": {} },
      { fetch, connect: async () => ({ ...connection, baseUrl: "http://example.test" }) });
    await expect(session.request({ route: "GET /a" })).rejects.toThrow("address that cannot be used");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["/rotate/7", "/Rotate/7", "/rotate/7/", "/rotate/%37", "/%72otate/7", "/rotate/a%2Fb", "/rotate%2F7"])("does not let a check ask what the policy calls a change, as %s", async path => {
    const fetch = vi.fn(async (_: Request) => Response.json({}));
    const { session } = await over({
      reads: { "GET /a": { ...everything, check: async (_: unknown, read: any) => { await read(path); } } },
      writes: { "GET /rotate/{id}": change },
    }, { "GET /a": {}, "GET /rotate/{id}": { path: { id: { schema: text } } } }, { fetch });
    await expect(session.request({ route: "GET /a" })).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks again whose the item is after a check that took a while", async () => {
    let owner = "one";
    const sent: string[] = [];
    const { gate, session } = await over({
      reads: { "GET /i/{id}": everything },
      writes: { "POST /i/{id}": { ...change, unbound: undefined, bind: { project: { read: "GET /i/{id}", from: "response:project" } },
        check: async () => { await Promise.resolve(); if (sent.includes("approved")) owner = "other"; } } },
    } as any, { "GET /i/{id}": { path: { id: { schema: text } } }, "POST /i/{id}": { path: { id: { schema: text } } } },
    { fetch: async request => { sent.push(request.method); return Response.json({ project: owner }); } });
    await session.request({ route: "POST /i/{id}", path: { id: "7" } });
    sent.push("approved");
    expect((await gate.applyActions(MAIN, [1])).failed).toBeDefined();
    expect(sent).not.toContain("POST");
  });

  it("hides in a comparison what it hides in a read, unless the read waives it", async () => {
    const compare = async (_: unknown, read: any) => {
      const { phone, api_key, order_key } = await read("/i");
      return { comparison: [{ label: "All", before: [phone, api_key, order_key].join(), after: "x" }], subresources: [] };
    };
    const { session, queue } = await over({ redact: ["phone"], reads: { "GET /i": { ...everything, waive: { order_key: "a sort key" } } },
      writes: { "POST /i": { ...change, compare, subresources: [] } } } as any, { "GET /i": {}, "POST /i": {} },
    { fetch: async () => Response.json({ phone: "555", api_key: "abc", order_key: "3" }) });
    await session.request({ route: "POST /i" });
    expect(await session.previewChange(queue.submitted[0]!.description.location!.anchor)).toMatchObject({ comparison: [{ before: "[hidden],[hidden],3" }] });
  });

  it.each([[200], [429]])("drops a passed header that carries the credential in any spelling (%i)", async status => {
    const spelled = "\\u0074oken-1";
    const leaks = ["token-1", btoa("token-1"), `"${spelled}"`, spelled, `limit;who=${spelled};r=0`, "t\\u006Fken-1", "token\\-1"];
    const kept = ['"default";r=0;t=30', '"a\\\\b\\"c";r=1', "\\u0074oken-2", "C:\\u"];
    for (const value of [...leaks, ...kept]) {
      const { session } = await over({ reads: { "GET /a": everything } } as any, { "GET /a": {} }, {
        connect: async () => ({ generation: "1", headers: { authorization: "Bearer token-1" }, secrets: ["token-1"] }),
        fetch: async () => Response.json({}, { status, headers: { ratelimit: value, "retry-after": "5" } }),
      });
      const reply: any = await session.request({ route: "GET /a" }).catch((thrown: unknown) => thrown);
      expect([value, reply.response.headers.ratelimit]).toEqual([value, kept.includes(value) ? value : undefined]);
      expect(reply.response.headers["retry-after"]).toBe("5");
    }
  });

  it("drops a passed header whose credential holds a backslash itself", async () => {
    const { session } = await over({ reads: { "GET /a": everything } } as any, { "GET /a": {} }, {
      connect: async () => ({ generation: "1", headers: {}, secrets: ["to\\ken-1"] }),
      fetch: async () => Response.json({}, { headers: { ratelimit: "to\\ken-1", "retry-after": "to\\\\ken-1" } }),
    });
    const { headers } = (await session.request({ route: "GET /a" })).response!;
    expect([headers.ratelimit, headers["retry-after"]]).toEqual([undefined, undefined]);
  });

  it("hides a passed header by name, unless the read waives it", async () => {
    const headers = { "x-phone": "555", "x-api-key": "abc", "x-page-token": "3" };
    const { session } = await over({ redact: ["X-Phone"], reads: { "GET /a": { ...everything, headers: Object.keys(headers), waive: { "X-Page-Token": "a page" } } } },
      { "GET /a": {} }, { fetch: async () => Response.json({}, { headers }) });
    const reply = await session.request({ route: "GET /a" });
    for (const shown of [reply.headers, reply.response!.headers]) {
      expect(shown).toMatchObject({ "x-phone": "[hidden]", "x-api-key": "[hidden]", "x-page-token": "3" });
    }
  });

  it("gives the address a waiting custom action was asked for under", async () => {
    const { session } = await setup({ actions: { edit: { kind: { tag: "edit", label: "Edit" }, autoApprovable: false,
      delivery: "await-decision", describe: () => ({ title: "Edit", description: "", implementsRevert: false }), apply: async () => {} } } } as any);
    await (session as any).submit(() => ({ kind: "edit", payload: {} }));
    expect(session.pending()).toMatchObject([{ generation: "1", origin: "https://example.test" }]);
  });
});

describe("a waiting change that a read may show", () => {
  const items = { "GET /items": {}, "GET /item": {}, "PATCH /item": { body: { schema: { type: "object", properties: { title: { type: "string" } } } } } } as any;

  it("is shown when it is approved while the read is under way", async () => {
    let version = 1, title = "old";
    let onList = async (): Promise<unknown> => undefined;
    const { gate, session } = await over({ reads: { "GET /items": everything, "GET /item": everything }, writes: { "PATCH /item": {
      ...change, subresources: [],
      state: async (_: unknown, get: any) => (await get("/item")).version,
      overlay: { "GET /items": (_: unknown, { input }: any) => [{ title: input.body.title }] },
    } } } as any, items, { fetch: async (request: Request) => {
      if (request.method === "PATCH") { ({ title } = await request.json() as any); version++; return Response.json({}); }
      if (new URL(request.url).pathname === "/item") return Response.json({ title, version });
      const answer = [{ title }];
      await onList();
      return Response.json(answer);
    } });
    await session.request({ route: "PATCH /item", body: { title: "new" } });
    onList = () => (onList = async () => undefined, gate.applyActions(MAIN, [1]));
    expect((await session.request({ route: "GET /items" })).data).toEqual([{ title: "new" }]);
    expect(version).toBe(2);
  });

  it("is left out past the limit, also where `state` takes a failed read for an answer", async () => {
    const live = new Set<string>();
    const q = { query: { q: { schema: { type: "string" } } } } as any;
    const { session } = await over({ reads: { "GET /a": everything, "GET /b": { ...everything, query: ["q"] } }, writes: { "POST /a": {
      ...change, query: ["q"], subresources: [],
      state: async ({ query }: any, get: any) => get(`/b?q=${query.q}`).then(() => "there", () => "absent"),
      overlay: { "GET /a": (live: any, { input }: any) => ({ notes: [...live.notes ?? [], input.query.q] }) },
    } } } as any, { "GET /a": {}, "GET /b": q, "POST /a": q }, { fetch: async ({ url }: Request) =>
      new URL(url).pathname === "/a" || live.has(new URL(url).search) ? Response.json({}) : new Response(null, { status: 404 }) });
    for (let i = 0; i < 12; i++) await session.request({ route: "POST /a", query: { q: `${i}` } });
    for (let i = 0; i < 12; i++) live.add(`?q=${i}`);
    expect((await session.request({ route: "GET /a" })).data).toEqual({});
  });
});

describe("a waiting change and what happens to it during a read", () => {
  const id = { route: "", path: { id: "1" } };
  /** One counter with a title. The next `GET /items/{id}` waits for `during`, after the provider has read or before. */
  async function counter(rule: object = {}, method = "PUT", owners: object[] = [{ item: "path:id" }]) {
    const live = { count: 0, title: "old", sent: 0, version: "1", during: undefined as (() => Promise<unknown>) | undefined, late: false,
      slow: undefined as Promise<unknown> | undefined };
    const route = `${method} /items/{id}`;
    const item = { path: { id: { schema: text } } };
    const world = await over({
      reads: { "GET /items/{id}": { ...everything, subresources: owners } },
      writes: { [route]: {
        ...change, subresources: [], card: (input: any) => ({ title: `Set ${input.body.title ?? input.body.add}` }),
        overlay: { "GET /items/{id}": (answer: any, { input }: any) =>
          ({ title: input.body.title ?? answer.title, count: answer.count + (input.body.add ?? 0) }) },
        ...rule,
      } },
    } as any, {
      "GET /items/{id}": item,
      [route]: { ...item, body: { required: true, schema: { type: "object", properties: { title: text, add: { type: "integer" } } } } } as any,
    }, {
      connect: async () => ({ ...connection, headers: { "x-version": live.version } }),
      fetch: async request => {
        if (request.url.endsWith("/gone")) return new Response(null, { status: 404 });
        if (request.method === "GET") {
          const before = Response.json({ title: live.title, count: live.count });
          const { during } = live;
          live.during = undefined;
          await during?.();
          return live.late ? Response.json({ title: live.title, count: live.count }) : before;
        }
        const body = await request.json() as any;
        live.sent++;
        await live.slow;
        live.title = body.title ?? live.title;
        live.count += body.add ?? 0;
        return Response.json({});
      },
    });
    const ask = async (body: object) => (await world.session.request({ ...id, route, body: body as any })).data as any;
    const read = async (item = "1") => (await world.session.request({ route: "GET /items/{id}", path: { id: item } })).data as any;
    return { ...world, live, ask, read };
  }

  it.each([false, true])("is counted once when it lands while the provider answers (after it: %s)", async late => {
    const { gate, live, ask, read } = await counter();
    await ask({ add: 1 });
    Object.assign(live, { late, during: () => gate.applyActions(MAIN, [1]) });
    expect(await read()).toEqual({ title: "old", count: 1 });
    expect(live.sent).toBe(1);
  });

  it("is shown when it lands after the answer, though its state has moved", async () => {
    const state = async (_: unknown, get: any) => (await get("/items/2")).count;
    const { gate, live, ask, read } = await counter({ state });
    await ask({ add: 1 });
    const apply = async () => { live.late = true; await gate.applyActions(MAIN, [1]); };
    live.during = async () => { live.during = apply; };
    expect([(await read()).count, live.sent]).toEqual([1, 1]);
  });

  it.each(["refused", "withdrawn"])("is not shown once it was %s while the provider answered", async how => {
    const state = async (_: unknown, get: any) => (await get("/items/1")).title;
    const { gate, live, ask, read } = await counter({ state });
    await ask({ title: "new" });
    live.during = async () => {
      if (how === "withdrawn") return gate.rejectAction(1);
      live.title = "moved";
      expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ retryable: false });
    };
    expect((await read()).title).toBe("old");
    expect(live.sent).toBe(0);
  });

  it("is not shown once approving it would send something else", async () => {
    const { gate, live, ask, read } = await counter();
    await ask({ add: 1 });
    expect((await read()).count).toBe(1);
    live.version = "2";
    expect((await read()).count).toBe(0);
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ retryable: false });
  });

  it("shows a change with files that lands while an earlier change's state is read", async () => {
    const item = { path: { id: { schema: text } } };
    const props = { title: text, f: { type: "string", binary: true } };
    let title = "old", note = "none", onState = async () => {};
    const { gate, session } = await over({
      reads: { "GET /items/{id}": everything },
      writes: {
        "PUT /items/{id}": { ...change, subresources: [], state: async (_: unknown, get: any) => (await get("/items/2")).title, overlay: { "GET /items/{id}": (a: any) => ({ ...a, note: "set" }) } },
        "POST /items/{id}": { ...change, subresources: [], overlay: { "GET /items/{id}": (a: any, { input }: any) => ({ ...a, title: input.body.title }) } },
      } } as any, {
      "GET /items/{id}": item, "PUT /items/{id}": { ...item, body: { required: true, schema: { type: "object", properties: { note: text } } } } as any,
      "POST /items/{id}": { ...item, body: { form: true, required: true, schema: { type: "object", properties: props } } } as any,
    }, { fetch: async request => {
      if (request.method === "GET") { const now = Response.json({ title: request.url.endsWith("2") ? "x" : title, note }); if (request.url.endsWith("2")) await onState(); return now; }
      if (request.method === "POST") title = (await request.formData()).get("title") as string; else note = "set";
      return Response.json({});
    } });
    await session.request({ route: "PUT /items/{id}", path: { id: "1" }, body: { note: "set" } });
    await session.request({ route: "POST /items/{id}", path: { id: "1" }, body: { title: "new" }, files: [{ field: "f", name: "a.txt", type: "text/plain", bytes: new Uint8Array([1]) }] });
    const read = async () => (await session.request({ route: "GET /items/{id}", path: { id: "1" } })).data as any;
    expect((await read()).title).toBe("new");
    let done: any;
    onState = async () => { onState = async () => {}; done = await gate.applyActions(MAIN, [2]); };
    const during = await read();
    expect(done).toEqual({ applied: [2] });
    expect((await read()).title).toBe("new");
    expect(during.title).toBe("new");
  });

  it("is no longer shown once its rule wants a person and it was queued without one", async () => {
    const storage = memoryStorage();
    const at = (autoApprovable: boolean) => over({ reads: { "GET /items/{id}": everything }, writes: { "PUT /items/{id}": {
      ...change, autoApprovable, subresources: [], overlay: { "GET /items/{id}": () => ({ title: "new" }) }, compare: async () => ({ comparison: [], subresources: [] }),
    } } } as any, { "GET /items/{id}": { path: { id: { schema: text } } }, "PUT /items/{id}": { path: { id: { schema: text } } } }, { storage, fetch: async () => Response.json({ title: "old" }) });
    const before = await at(true);
    await before.session.request({ ...id, route: "PUT /items/{id}" });
    const { anchor } = before.queue.submitted[0]!.description.location!;
    const { gate, session } = await at(false);
    expect((await session.request({ ...id, route: "GET /items/{id}" })).data).toEqual({ title: "old" });
    expect(await session.previewChange(anchor!)).toMatchObject({ state: "unavailable", reason: expect.stringContaining("can no longer be sent") });
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ retryable: false });
  });

  it("reports what its `state` reads with a query that no caller can give", async () => {
    const { queue, ask, read } = await counter({ state: async (_: unknown, get: any) => (await get("/items/secret?view=full")).title });
    await ask({ title: "new" });
    expect((await read()).title).toBe("new");
    expect(queue.observations.at(-1)!.subresources).toContain("item/secret");
  });

  it("is waited for when it is still being sent as the provider answers", async () => {
    const { gate, live, ask, read } = await counter();
    await ask({ add: 1 });
    const slow = Promise.withResolvers<void>();
    live.slow = slow.promise;
    live.during = async () => {
      void gate.applyActions(MAIN, [1]);
      await vi.waitFor(() => expect(live.sent).toBe(1));
      setTimeout(slow.resolve, 20);
      // Asked beside the change, the second answer would have it, and be shown it again.
      Object.assign(live, { late: true, during: () => vi.waitFor(() => expect(live.count).toBe(1)) });
    };
    expect((await read()).count).toBe(1);
  });

  it.each<[string, boolean, object[], string]>([
    ["/items/secret", true, [{ item: "path:id" }], "item/secret"],
    ["/items/secret", false, [{ item: "path:id" }], "item/secret"],
    ["/items/secret", false, [{ title: "response:title" }], "title/moved"],
    ["/items/gone", true, [{ item: "path:id" }], "item/gone"],
  ])("reports whose %s is, which its `state` reads, shown or not (%s)", async (path, shown, owners, id) => {
    const state = async (_: unknown, get: any) => get(path).then(({ title }: any) => title, () => "gone");
    const { queue, live, ask, read } = await counter({ state }, "PUT", owners);
    await ask({ title: "new" });
    if (!shown) live.during = async () => { live.title = "moved"; };
    expect((await read()).title).toBe(shown ? "new" : "old");
    expect(queue.observations.at(-1)!.subresources).toContain(id);
  });

  it.each(["PUT", "POST"])("is asked for again after another %s of the same item", async method => {
    const { gate, live, ask } = await counter({}, method);
    const asked = [];
    for (const title of ["first", "second", "first", "first"]) asked.push(await ask({ title }));
    expect(asked.map(({ actionId, repeated }) => [actionId, repeated])).toEqual([[1, false], [2, false], [3, false], [3, true]]);
    expect(await gate.applyActions(MAIN, [1, 2, 3])).toEqual({ applied: [1, 2, 3] });
    expect(live.title).toBe("first");
  });
});

describe("what was approved is what is sent", () => {
  const rules = { writes: { "POST /a": change } };
  const files = [{ field: "f", name: "a.txt", type: "text/plain", bytes: new TextEncoder().encode("one") }];
  const form = { "POST /a": { body: { form: true, schema: {
    type: "object", properties: { t: { type: "string" }, f: { type: "string", binary: true } },
  } } } } as any;
  const signedIn = (headers: Record<string, string>, token: string) => ({ connect: async () => ({
    generation: "1", headers: { authorization: `Bearer ${token}`, ...headers }, secrets: [token],
  }) });

  it("refuses a request another API version would read, and takes it when asked again", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const storage = memoryStorage();
    const old = await over(rules, { "POST /a": {} }, { storage, fetch, ...signedIn({ "x-version": "1" }, "t-1") });
    await old.session.request({ route: "POST /a" });
    const now = await over(rules, { "POST /a": {} }, { storage, fetch, ...signedIn({ "x-version": "2" }, "t-1") });
    expect((await now.session.request({ route: "POST /a" })).data).toMatchObject({ actionId: 2, repeated: false });
    expect((await now.gate.applyActions(MAIN, [1])).failed)
      .toMatchObject({ retryable: false, message: expect.stringContaining("what it would send has changed") });
    expect(fetch).not.toHaveBeenCalled();
    expect(await now.gate.applyActions(MAIN, [2])).toEqual({ applied: [2] });
  });

  it("answers though a read made in the background goes on", async () => {
    const loop = { on: true };
    const { session } = await over({ reads: { "GET /a": everything } } as any, { "GET /a": {} });
    const answer = await session.readTogether(async ({ request }: any) => {
      void (async () => { while (loop.on) await request({ route: "GET /a" }); })().catch(() => {});
      return { report: { title: "", description: "", subresources: [] }, answer: 1 };
    });
    loop.on = false;
    expect(answer).toBe(1);
  });

  it("sends a form under a refreshed token, though each writing has its own boundary", async () => {
    const types: (string | null)[] = [];
    const storage = memoryStorage();
    const fetch = async (request: Request) => { types.push(request.headers.get("content-type")); return Response.json({}); };
    const old = await over(rules, form, { storage, fetch, ...signedIn({}, "t-1") });
    for (const t of ["x", "y"]) await old.session.request({ route: "POST /a", body: { t }, files });
    const now = await over(rules, form, { storage, fetch, ...signedIn({}, "t-2") });
    expect(await now.gate.applyActions(MAIN, [1, 2])).toEqual({ applied: [1, 2] });
    expect(new Set(types).size).toBe(2);
  });

  it("tells the parts of a request apart, and not the credential", async () => {
    const out = (more: object = {}, name = "a.txt", type = "text/plain", bytes = "one") => {
      const body = new FormData();
      body.append("f", new File([bytes], name, { type }));
      return { method: "POST", url: "https://a.test/a", body, ...more };
    };
    const at = (key: string, version = "1") =>
      ({ generation: "1", headers: { "x-key": key, "x-version": version }, secrets: [key] });
    const same = await digestOf(out(), at("k-1"));
    expect(await digestOf(out(), at("k-2"))).toBe(same);
    // One that `connect` left out of `secrets`.
    const unlisted = (token: string) => ({ ...at("k-1"), headers: { authorization: token } });
    expect(await digestOf(out(), unlisted("a"))).toBe(await digestOf(out(), unlisted("b")));
    const others = await Promise.all([
      digestOf(out(), at("k-1", "2")), digestOf(out({ method: "PUT" }), at("k-1")),
      digestOf(out({ url: "https://a.test/b" }), at("k-1")), digestOf(out({}, "b.txt"), at("k-1")),
      digestOf(out({}, "a.txt", "text/html"), at("k-1")), digestOf(out({}, "a.txt", "text/plain", "two"), at("k-1")),
      digestOf(out({ body: "{}", contentType: "application/json" }), at("k-1")),
      digestOf(out({ body: "{}", contentType: "application/merge-patch+json" }), at("k-1")),
    ]);
    expect(new Set([same, ...others]).size).toBe(9);
  });

  it("refuses a change an earlier release kept no digest of, and stops showing it", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const storage = memoryStorage();
    const all = { reads: { "GET /a": everything }, writes: { "POST /a": { ...change, subresources: [], overlay: { "GET /a": () => ({ shown: true }) } } } } as any;
    const { gate, session } = await over(all, { "GET /a": {}, "POST /a": {} }, { storage, fetch });
    await session.request({ route: "POST /a" });
    expect((await session.request({ route: "GET /a" })).data).toEqual({ shown: true });
    for (const [key, value] of storage.kv.list<any>({ prefix: "" })) {
      if (!value?.action?.payload?.sends) continue;
      delete value.action.payload.sends;
      storage.kv.put(key, value);
    }
    fetch.mockClear();
    expect((await session.request({ route: "GET /a" })).data).toEqual({});
    expect((await gate.applyActions(MAIN, [1])).failed)
      .toMatchObject({ retryable: false, message: expect.stringContaining("before this gatekeeper kept") });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("a change that could not be sent", () => {
  const files = [{ field: "f", name: "a.txt", type: "text/plain", bytes: new Uint8Array([1]) }];
  const form = { "POST /a": { body: { form: true, schema: { type: "object", properties: { f: { type: "string", binary: true } } } } } } as any;
  const stored = (storage: ReturnType<typeof memoryStorage>) => [...storage.kv.list<any>({ prefix: "" })];
  const start = async (options: object = {}, rule: object = {}) => {
    const storage = memoryStorage();
    const fetch = vi.fn(async (_: Request) => Response.json({}));
    const world = await over({ reads: { "GET /b": everything }, writes: { "POST /a": { ...change, ...rule } } } as any, { ...form, "GET /b": {} }, { storage, fetch, ...options });
    await world.session.request({ route: "POST /a", files });
    return { ...world, storage, fetch };
  };
  const NAME = /^Request 1, POST \/a \(/;

  it("says which one after a reconnect, which stops the newer ones too", async () => {
    let generation = "1";
    let away = false;
    const { gate } = await start({ connect: async () => { if (away) throw new Error("Offline."); return { ...connection, generation }; } });
    const failure = async () => (await gate.applyActions(MAIN, [1])).failed;
    away = true;
    expect(await failure()).toMatchObject({ retryable: true, message: expect.stringMatching(/^Request 1, POST \/a \([^)]*\): Not sent\. the Example sign-in could not be read\./) });
    away = false;
    generation = "2";
    for (let again = 0; again < 2; again++) {
      expect(await failure()).toMatchObject({
        retryable: false, message: expect.stringMatching(/^Request 1, POST \/a \([^)]*\), was not sent: This action was approved under a connection that has since been replaced\./),
      });
    }
  });

  it("is refused for good once its files are gone, and can be tried again when one is not read", async () => {
    for (const [lose, retryable, words] of [
      [(value: any) => { if (value?.action) delete value.action.payload.files; return value; }, false, "its files are gone"],
      [(value: any, key: string) => key.startsWith("http-gate-file:") ? undefined : value, true, "could not be read"],
    ] as const) {
      const { gate, storage, fetch } = await start();
      for (const [key, value] of stored(storage)) {
        const left = lose(value, key);
        if (left === undefined) storage.kv.delete(key); else storage.kv.put(key, left);
      }
      const { failed } = await gate.applyActions(MAIN, [1]);
      expect(failed).toMatchObject({ retryable, message: expect.stringMatching(NAME) });
      expect(failed!.message).toContain(words);
      expect(fetch).not.toHaveBeenCalled();
    }
  });

  it("leaves no files behind once no one can tell what became of it", async () => {
    const { gate, storage } = await start({ fetch: async () => { throw new Error("lost"); } });
    const files = () => stored(storage).filter(([key]) => key.startsWith("http-gate-file:")).length;
    expect(files()).toBeGreaterThan(0);
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ outcomeUnknown: true });
    expect(files()).toBe(0);
  });

  it("says why the fetch it was given asked nothing, and not what a hook found", async () => {
    let why: Error | undefined;
    const { gate } = await start(
      { fetch: async () => { if (why) throw why; return Response.json({}); } },
      { check: async (_: unknown, read: any) => { await read("/b"); } },
    );
    why = new NotSent("Reconnect Example in Settings");
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ retryable: true, message: expect.stringContaining("Reconnect Example in Settings") });
    why = new Error("private");
    expect((await gate.applyActions(MAIN, [1])).failed?.message).not.toContain("private");
  });
});

describe("an outcome that is known", () => {
  it("is a refused sign-in, though the notice of it never ends", async () => {
    vi.useFakeTimers();
    const fetch = vi.fn(async () => new Response(null, { status: 401 }));
    try {
      const { gate, session } = await setup({
        connect: async () => ({ ...connection, rejected: () => new Promise<void>(() => {}) }),
        fetch,
      });
      await session.request(write);
      const result = gate.applyActions(MAIN, [1]);
      await vi.waitFor(() => expect(fetch).toHaveBeenCalled());
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await result).failed).toMatchObject({
        retryable: true, message: expect.stringContaining("did not accept the sign-in"),
      });
    } finally { vi.useRealTimers(); }
  });

  it("is a refusal, where a later card cannot read the request", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const storage = memoryStorage();
    const old = await over({ writes: { "POST /a": change } }, { "POST /a": {} }, { storage, fetch });
    await old.session.request({ route: "POST /a" });
    const card = () => { throw new Error("no owner"); };
    const { gate } = await over(
      { writes: { "POST /a": { ...change, card, query: ["q"] } } },
      { "POST /a": { query: { q: { schema: text, required: true } } } },
      { storage, fetch },
    );
    expect((await gate.applyActions(MAIN, [1])).failed)
      .toMatchObject({ retryable: false, message: expect.stringMatching(/POST \/a.*changed since it was asked for/) });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([204, 205])("is left to `refusedBy` when a %i has no body", async status => {
    const refusedBy = vi.fn(() => undefined);
    const { gate, session } = await over(
      { writes: { "POST /a": { ...change, refusedBy } } }, { "POST /a": { empty: true } },
      { fetch: async () => new Response(null, { status }) },
    );
    await session.request({ route: "POST /a" });
    expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
    expect(refusedBy).toHaveBeenCalledWith(undefined);
  });
  it("is unknown when a 204 has no body and the API says it would have one", async () => {
    const refusedBy = vi.fn(() => undefined);
    const { gate, session } = await over({ writes: { "POST /a": { ...change, refusedBy } } }, { "POST /a": {} },
      { fetch: async () => new Response(null, { status: 204 }) });
    await session.request({ route: "POST /a" });
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ outcomeUnknown: true });
    expect(refusedBy).not.toHaveBeenCalled();
  });

});

describe("a refusal that is about no item", () => {
  const hits = { title: "Search", unbound: { project: "for a test" }, subresources: [{ item: "response:items[].id" }] } as any;
  const refused = async (rule: object, status: number, more: object = {}) => {
    const { session, queue } = await over({ reads: { "GET /find": { ...hits, ...rule } }, ...more }, { "GET /find": {} },
      { fetch: async () => Response.json({ message: "Query is too short", api_key: "abc" }, { status }) });
    const error: any = await session.request({ route: "GET /find" }).catch((thrown: unknown) => thrown);
    return { error, seen: queue.observations.map(({ subresources }) => subresources) };
  };

  it.each([400, 403, 404, 422])("is passed on for a search once the policy says so (%i), redacted and reported as every read is", async status => {
    const { error, seen } = await refused({ providerErrors: "everyRead" }, status);
    expect(error.message).toContain("Query is too short");
    expect(JSON.stringify([error.message, new TextDecoder().decode(error.response.body)])).not.toContain("abc");
    expect(seen).toEqual([["project/one"]]);
  });

  it("stays unsaid by default, and wherever only an answer tells whose it is", async () => {
    for (const rule of [{}, { providerErrors: true }]) expect((await refused(rule, 422)).error.message).not.toContain("Query");
    const { error } = await refused({ providerErrors: "everyRead", unbound: undefined, bind: { project: "response:project" } }, 422);
    expect(error.message).not.toContain("Query");
  });

  describe("with a scope of its own", () => {
    const LOG = ({ path }: { path: Record<string, string> }, { project }: { project?: string }) => [`log/${project}/${path.area}`];
    const ask = async (status: number, scope: unknown[], more: object = {}, headers: object = {}) => {
      const route = "GET /logs/{area}/{id}";
      const { session, queue } = await over({ reads: { [route]: {
        title: "Issue {id}", unbound: { project: "for a test" }, subresources: [{ issue: "response:id" }], providerErrors: { subresources: scope }, ...more,
      } } } as any, { [route]: { path: { area: { schema: text }, id: { schema: text } }, query: { team: { schema: text } } } } as any,
        { fetch: async () => Response.json({ id: "9", message: "Logs are off", api_key: "abc" }, { status, headers: headers as any }) });
      const reply: any = await session.request({ route, path: { area: "eu", id: "9" } }).catch((thrown: unknown) => thrown);
      return { reply, seen: queue.observations.map(({ subresources }) => subresources) };
    };

    it.each([403, 404, 410, 501])("passes on a refusal under that scope, never the item's (%i)", async status => {
      const { reply, seen } = await ask(status, [LOG, { area: "path:area" }]);
      expect(reply.message).toContain("Logs are off");
      expect(reply.response.status).toBe(status);
      expect(JSON.stringify([reply.message, new TextDecoder().decode(reply.response.body)])).not.toContain("abc");
      expect(seen).toEqual([["project/one", "log/one/eu", "area/eu"]]);
    });

    it("reports a success as the item it shows, not as the refusal's scope", async () => {
      const { reply, seen } = await ask(200, [LOG]);
      expect(reply.data).toMatchObject({ id: "9", message: "Logs are off" });
      expect(seen).toEqual([["project/one", "issue/9"]]);
    });

    it.each([
      ["is empty", [() => []]], ["throws", [LOG, () => { throw new Error("broken"); }]],
      ["lacks a value", [LOG, { team: "query:team" }]], ["asks for the answer", [LOG, { issue: "response:id" }]],
    ])("keeps the gate's own message when the scope %s", async (_, scope) => {
      for (const status of [403, 404]) {
        const { reply, seen } = await ask(status, scope);
        expect(reply.message).toContain(`HTTP ${status}`);
        expect(reply.message).not.toContain("Logs are off");
        expect(reply.response.status).toBe(status);
        expect(reply.response.body).toBeUndefined();
        expect(seen).toEqual([["project/one"]]);
      }
    });

    it("leaves out an item the request names, which `true` never quotes when it is missing", async () => {
      const named = { subresources: [{ issue: "path:id" }] };
      for (const status of [403, 404]) {
        const own = await ask(status, [LOG], named);
        expect(own.reply.message).toContain("Logs are off");
        expect(own.seen).toEqual([["project/one", "log/one/eu"]]);
      }
      const plain = { ...named, providerErrors: true };
      expect((await ask(501, [], plain)).seen).toEqual([["project/one", "issue/9"]]);
      const missing = await ask(404, [], plain);
      expect(missing.reply.message).not.toContain("Logs are off");
      expect(missing.seen).toEqual([["project/one"]]);
    });

    it("is reported under the policy's own scope alone when it says so", async () => {
    const { session, queue } = await over(
      { reads: { "GET /i/{i}": {
        ...everything, unbound: { project: "for a test" },
        subresources: [{ item: "path:i" }], providerErrors: "everyRead",
      } } } as any,
      { "GET /i/{i}": { path: { i: { schema: { type: "string" } } } } },
      { fetch: async () => Response.json({ message: "No item" }, { status: 404 }) },
    );
    await expect(session.request({ route: "GET /i/{i}", path: { i: "7" } })).rejects.toThrow("No item");
    expect(queue.observations.map(({ subresources }) => subresources)).toEqual([["project/one"]]);
  });

  it("says nothing where only the answer tells whose it is", async () => {
      const { reply, seen } = await ask(404, [LOG], { unbound: undefined, bind: { project: "response:project" } });
      expect(reply.message).not.toContain("Logs are off");
      expect(seen.flat()).not.toContain("log/one/eu");
    });
  });

  it.each([["everyRead"], [{ subresources: [() => ["log/x"]] }]])("keeps its status when whose it is cannot be asked again (%j)", async providerErrors => {
    let limited = false;
    const { session } = await over({ pin: { projectId: { read: "GET /p/{project}", from: "response:id" } }, reads: { "GET /p/{project}": everything, "GET /find": { ...hits, unbound: { project: "x", projectId: "x" }, providerErrors } } } as any,
      { "GET /p/{project}": { path: { project: { schema: text } } }, "GET /find": {} }, { binding: { project: "one", projectId: "7" }, fetch: async request => {
        if (request.url.endsWith("/find")) limited = true;
        return limited ? Response.json({ message: "Slow down" }, { status: 429, headers: { "retry-after": "5" } }) : Response.json({ id: "7" });
      } });
    const error: any = await session.request({ route: "GET /find" }).catch((thrown: unknown) => thrown);
    expect(error).toMatchObject({ status: 429, response: { headers: { "retry-after": "5" } } });
    expect(error.message).not.toContain("Slow down");
  });

  it.each(["GET", "POST"])("quotes no item that left while a check read it (%s)", async method => {
    let owner = "one";
    const rule = { bind: { project: { read: "GET /i/{id}", from: "response:project" } }, subresources: [],
      check: async (_: unknown, read: any) => { owner = "other"; await read("/i/7"); return { refuse: "Secret is locked", subresources: [] }; } };
    const { session } = await over({ reads: { "GET /i/{id}": everything, "GET /i/{id}/log": { title: "Log", ...rule } }, writes: { "POST /i/{id}/log": { ...change, unbound: undefined, ...rule } } } as any,
      Object.fromEntries(["GET /i/{id}", "GET /i/{id}/log", "POST /i/{id}/log"].map(route => [route, { path: { id: { schema: text } } }])),
      { fetch: async () => Response.json({ project: owner }) });
    await expect(session.request({ route: `${method} /i/{id}/log`, path: { id: "7" } })).rejects.toThrow("no such item");
  });

  it("stays unsaid once the item left while the provider answered", async () => {
    let owner = "one";
    const { session } = await over({ reads: {
      "GET /i/{id}": everything,
      "GET /i/{id}/log": { title: "Log", subresources: [{ item: "path:id" }], providerErrors: true, bind: { project: { read: "GET /i/{id}", from: "response:project" } } },
    } } as any, { "GET /i/{id}": { path: { id: { schema: text } } }, "GET /i/{id}/log": { path: { id: { schema: text } } } },
    { fetch: async request => {
      if (!request.url.endsWith("/log")) return Response.json({ project: owner });
      owner = "other";
      return Response.json({ message: "about the other" }, { status: 422 });
    } });
    const error: any = await session.request({ route: "GET /i/{id}/log", path: { id: "7" } }).catch((thrown: unknown) => thrown);
    expect(error.message).not.toContain("about the other");
    expect(error.response?.body).toBeUndefined();
  });
});

it("takes null for a nullable choice, also one whose list leaves it out", () => {
  const schema: JsonSchema = { type: "object", properties: { reason: { type: "string", nullable: true, enum: ["done"] } } };
  expect(bodyProblem(schema, { reason: null }, {})).toBeUndefined();
  expect(bodyProblem(schema, { reason: "other" }, {})).toBeDefined();
});

describe("what ends a session", () => {
  const rules = { reads: { "GET /a": everything }, writes: { "POST /a": change } };
  const routes = { "GET /a": {}, "POST /a": {} };

  it("starts nothing past its deadline or once it is aborted", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    const { gate, queue } = await over(rules, routes, { fetch });
    const stop = new AbortController();
    stop.abort();
    for (const until of [{ deadline: Date.now() - 1 }, { deadline: NaN }, { signal: stop.signal }]) {
      const session = await gate.open(queue.stub(), MAIN, until);
      for (const route of ["GET /a", "POST /a"]) await expect(session.request({ route })).rejects.toThrow("this session has ended");
      expect(() => session.pending()).toThrow("this session has ended");
    }
    expect([fetch.mock.calls.length, queue.submitted.length]).toEqual([0, 0]);
  });

  it.each(["deadline", "signal"])("submits nothing when its %s comes during the last question to the Workshop", async by => {
    const { gate, queue } = await over(rules, routes);
    const stop = new AbortController();
    const until = by === "signal" ? { signal: stop.signal } : { deadline: Date.now() + 60_000 };
    const clock = vi.spyOn(Date, "now");
    try {
      const session = await gate.open(queue.stub(), MAIN, until);
      queue.requireLive = async () => { if (by === "signal") stop.abort(); else clock.mockReturnValue(until.deadline! + 1); };
      await expect(session.request({ route: "POST /a" })).rejects.toThrow("this session has ended");
    } finally {
      clock.mockRestore();
    }
    expect(queue.submitted).toEqual([]);
    expect(gate.journal.listUnsettled()).toEqual([]);
  });

  it("stays with the sign-in it was started under", async () => {
    let generation = "1";
    const { gate, queue } = await over(rules, routes, { connect: async () => ({ ...connection, generation }) });
    const bound = await gate.open(queue.stub(), MAIN, { generation: "1" });
    const free = await gate.open(queue.stub());
    await bound.request({ route: "GET /a" });
    generation = "2";
    for (const route of ["GET /a", "POST /a"]) await expect(bound.request({ route })).rejects.toThrow("disconnected or reconnected");
    await expect(bound.submit(() => undefined)).rejects.toThrow("disconnected or reconnected");
    await free.request({ route: "GET /a" });
  });
});

describe("an answer that is refused", () => {
  const route = "GET /a";
  it("comes without the headers a rule passes on for the item", async () => {
    const headers = { "content-disposition": "filename=private", "retry-after": "5" };
    for (const answer of [new Response("x".repeat(10 * 1024 * 1024 + 1), { headers }), Response.json({}, { status: 422, headers })]) {
      const { session } = await over({ reads: { [route]: { ...everything, text: true, headers: ["Content-Disposition"] } } } as any,
        { [route]: {} }, { fetch: async () => answer });
      const error = await session.request({ route }).catch((thrown: unknown) => thrown) as any;
      expect(error.response.headers).toEqual({ "content-type": answer.headers.get("content-type"), "retry-after": "5" });
    }
  });

  it("reads as no such item when only the answer could say whose it is", async () => {
    const ask = async (answer: Response) => {
      const { session, queue } = await over({ reads: { [route]: { ...everything, unbound: undefined, providerErrors: true, bind: { project: "response:project" } } } } as any,
        { [route]: {} }, { fetch: async () => answer });
      const error = await session.request({ route }).catch((thrown: unknown) => thrown) as any;
      return [error.message, error.status, error.response, queue.observations];
    };
    const missing = await ask(Response.json({}, { status: 404 }));
    for (const other of [
      Response.json({ project: "other" }), new Response("x".repeat(10 * 1024 * 1024 + 1)), new Response("<html>"),
      new Response(null, { status: 301, headers: { location: "/b" } }), Response.json({ message: "locked" }, { status: 409 }),
    ]) expect(await ask(other)).toEqual(missing);
    // Its own words could name the item, but a request that was wrong is still told so.
    const wrong = await ask(Response.json({ message: "private" }, { status: 400 }));
    expect(wrong[1]).toBe(400);
    expect(JSON.stringify(wrong)).not.toContain("private");
  });
});

it("tells an item from a missing one no more by a guard than by its own answer", async () => {
  const ask = async (answer: Response) => {
    const { session, queue } = await over({ reads: { "GET /b": everything, "GET /a": { ...everything, unbound: undefined, bind: { project: { read: "GET /b", from: "response:project" } } } } } as any,
      { "GET /a": {}, "GET /b": {} }, { fetch: async request => request.url.endsWith("/b") ? answer : Response.json({}) });
    const error = await session.request({ route: "GET /a" }).catch((thrown: unknown) => thrown) as any;
    return [error.message, error.status, queue.observations];
  };
  const missing = await ask(Response.json({}, { status: 404 }));
  for (const other of [new Response("x".repeat(10 * 1024 * 1024 + 1)), new Response("<html>"), Response.json({}, { status: 409 }), new Response(null, { status: 301 })]) {
    expect(await ask(other)).toEqual(missing);
  }
  expect((await ask(Response.json({}, { status: 503 })))[1]).toBe(502);
});

it("asks a guard whose path the description spells in plain text", async () => {
  const { session } = await over({ reads: { "GET /caf\u00e9": everything, "GET /a": { ...everything, unbound: undefined, bind: { project: { read: "GET /caf\u00e9", from: "response:project" } } } } } as any,
    { "GET /a": {}, "GET /caf\u00e9": {} }, { fetch: async () => Response.json({ project: "for a test" }), binding: { project: "for a test" } });
  await expect(session.request({ route: "GET /a" })).resolves.toMatchObject({ status: 200 });
});

it("records a refusal nested too deep to quote", async () => {
  const { session, queue } = await over({ reads: { "GET /a": { ...everything, providerErrors: true } } } as any, { "GET /a": {} },
    { fetch: async () => new Response(`${"[".repeat(100_000)}${"]".repeat(100_000)}`, { status: 422 }) });
  await expect(session.request({ route: "GET /a" })).rejects.toMatchObject({ status: 422 });
  expect(queue.observations).toHaveLength(1);
});

it("passes on a header once, in whichever case a rule names it", async () => {
  const { session } = await over({ reads: { "GET /a": { ...everything, headers: ["Retry-After", "Link"] } } } as any, { "GET /a": {} },
    { fetch: async () => Response.json({}, { headers: { "retry-after": "5", link: "next" } }) });
  expect((await session.request({ route: "GET /a" })).headers).toMatchObject({ "retry-after": "5", link: "next" });
});

it("takes no rounded number for an ID", async () => {
  const read = async (id: string, rule: object) => {
    const { session, queue } = await over({ reads: { "GET /a": { ...everything, ...rule } } } as any, { "GET /a": {} },
      { binding: { project: "9007199254740992" }, fetch: async () => new Response(`{"id":${id}}`) });
    return { queue, asked: session.request({ route: "GET /a" }) };
  };
  await expect((await read("9007199254740993", { unbound: undefined, bind: { project: "response:id" } })).asked).rejects.toThrow("no such item");
  const reported = await read("9007199254740995", { subresources: [{ item: "response:id" }] });
  await expect(reported.asked).rejects.toThrow("withheld");
  expect(reported.queue.observations).toEqual([]);
});

it("sends no number that JSON turns into null", async () => {
  const { session, queue } = await over({ writes: { "POST /a": change } }, { "POST /a": { body: { schema: { type: "object", additionalProperties: true } } } });
  const sent = await session.fetch(new Request("https://example.test/a", { method: "POST", body: '{"n":1e400}', headers: { "content-type": "application/json" } }));
  expect(sent.status).toBe(422);
  expect(queue.submitted).toEqual([]);
});

it("shows the verdict on automatic approval a copy, and compares a base as a URL is written", async () => {
  const autoApprovable = (input: any) => { input.body.title = "changed"; return false; };
  const { session, queue } = await over({ reads: { "GET /b": everything }, writes: { "POST /a": { ...change, autoApprovable, check: async (_: unknown, get: any) => { await get("/b"); } } } } as any,
    { "GET /b": {}, "POST /a": { body: { schema: { type: "object", properties: { title: text } } } } },
    { connect: async () => ({ ...connection, baseUrl: "https://EXAMPLE.test" }) });
  await session.request({ route: "POST /a", body: { title: "asked" } });
  expect(JSON.stringify(queue.submitted)).toContain("asked");
});

describe("a credential in the address", () => {
  it.each(["https://example.test/private-marker", "https://example.test/x/private-marker", "https://example.test/private%2Dmarker", "https://private-marker.example.test"])("is refused before a card could show it: %s", async baseUrl => {
    const fetch = vi.fn(async () => Response.json({}));
    const { session, queue } = await setup({ fetch, connect: async () => ({ ...connection, baseUrl }) });
    const error = await session.request(write).catch(String);
    expect(error).toContain("an address that cannot be used");
    expect(error).not.toContain("private-marker");
    expect(queue.submitted).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([
    ["private-marker", "https://example.test/%70rivate-marker"],
    ["ab/cd-secret", "https://example.test/ab%2fcd-secret"],
    ["a{b/c=secret", "https://example.test/a{b/c=secret"],
    ["Private-Marker", "https://Private-Marker.example.test"],
  ])("is found however it is written: %s in %s", async (secret, baseUrl) => {
    const { session, queue } = await setup({ connect: async () => ({ ...connection, secrets: [secret], baseUrl }) });
    await expect(session.request(write)).rejects.toThrow("an address that cannot be used");
    expect(queue.submitted).toEqual([]);
  });
});

describe("an answer whose body breaks off", () => {
  const broken = (status: number, headers = { "retry-after": "9" } as Record<string, string>) => async () => new Response(new ReadableStream({ pull: stream => stream.error(new Error("reset")) }), { status, headers });
  it.each([[429, { retryable: true }], [404, { retryable: false }], [500, { outcomeUnknown: true }], [200, { outcomeUnknown: true }]])("still says what a %i says of a change", async (status, failed) => {
    const { gate, session } = await setup({ fetch: broken(status), policy: { ...policy, writes: { "POST /items": { ...policy.writes!["POST /items"]!, retryPolicy: "never" } } } });
    await session.request(write);
    const result = await gate.applyActions({ branch: null }, [1]);
    expect(result).toMatchObject({ applied: [], failed });
    if (!("outcomeUnknown" in failed)) expect(result.failed).not.toHaveProperty("outcomeUnknown");
  });
  it("takes a 403 for a limit when the words that would say so are lost", async () => {
    let live: () => Promise<Response> = async () => Response.json({});
    const check = async (_: unknown, get: (path: string) => Promise<unknown>) => { await get("/items"); };
    const fetch = async (request: Request) => request.method === "GET" ? live() : Response.json({});
    const { gate, session } = await setup({ fetch, policy: { ...policy, writes: { "POST /items": { ...policy.writes!["POST /items"]!, check } } } });
    await session.request(write);
    live = broken(403, {});
    expect(await gate.applyActions({ branch: null }, [1])).toMatchObject({ applied: [], failed: { retryable: true } });
    live = async () => Response.json({});
    expect(await gate.applyActions({ branch: null }, [1])).toMatchObject({ applied: [1] });
  });
  it("keeps the status and limits of a read", async () => {
    const { session } = await setup({ fetch: broken(429) });
    await expect(session.request(read)).rejects.toMatchObject({ status: 429, response: { headers: { "retry-after": "9" } } });
  });
});

it("holds a query list to each alternative as a whole", () => {
  const list = (type: string) => ({ type: "array", items: { type } });
  const at = (schema: JsonSchema, array: "comma" | "repeat", ...values: string[]) => textProblem({ schema, array }, "ids", values, {});
  for (const schema of [{ oneOf: [list("integer"), list("string")] }, { anyOf: [list("integer"), list("string")] }] as JsonSchema[]) {
    expect(at(schema, "comma", "1,blue")).toBeUndefined();
    expect(at(schema, "repeat", "1", "blue")).toBeUndefined();
  }
  expect(at({ anyOf: [list("integer"), list("boolean")] } as JsonSchema, "comma", "1,true")).toBeDefined();
  // The second alternative takes its first entry as text and its second as true.
  const mixed = { type: "array", items: { anyOf: [{ type: "string", enum: ["1"] }, { type: "boolean" }] } };
  expect(at({ anyOf: [list("integer"), mixed] } as JsonSchema, "comma", "1,true")).toBeUndefined();
});

it("leaves an answer without a body as it is while a change to it waits", async () => {
  const overlay = { "GET /a": () => ({ note: "new" }) };
  const { session } = await over({ reads: { "GET /a": everything }, writes: { "POST /a": { ...change, subresources: [], overlay } } } as any,
    { "GET /a": {}, "POST /a": {} }, { fetch: async () => new Response(null, { status: 204 }) });
  await session.request({ route: "POST /a" });
  expect(await session.request({ route: "GET /a" })).toMatchObject({ status: 204, data: undefined });
});

describe("a waiting change whose state has moved", () => {
  const PATHS = Array.from({ length: 12 }, (_, i) => `/b?q=${i}`);
  async function world(state: unknown, waiting = 1) {
    const live: Record<string, unknown> = { "/a": { version: 1 } };
    const asked: string[] = [];
    const overlay = { "GET /a": (item: any, { input }: any) => ({ ...item, notes: [...item.notes ?? [], input.query.q] }) };
    const { session, gate } = await over(
      { reads: { "GET /a": everything, "GET /b": everything }, writes: { "POST /a": { ...change, query: ["q"], subresources: [], state, overlay } } } as any,
      { "GET /a": {}, "GET /b": { query: { q: { schema: { type: "string" } } } }, "POST /a": { query: { q: { schema: { type: "string" } } } } },
      { fetch: async ({ url }) => {
        const { pathname, search } = new URL(url);
        asked.push(pathname + search);
        const answer = live[pathname + search] ?? live[pathname];
        return answer === undefined ? new Response(null, { status: 500 }) : Response.json(answer);
      } });
    for (let i = 0; i < waiting; i++) {
      live[PATHS[i]!] = { version: 1 };
      await session.request({ route: "POST /a", query: { q: `${i}` } });
    }
    asked.length = 0;
    return { live, asked, gate, notes: async () => ((await session.request({ route: "GET /a" })).data as any).notes ?? [] };
  }
  const own = async (_: unknown, get: any) => (await get("/a")).version;
  const other = async ({ query }: any, get: any) => (await get(`/b?q=${query.q}`)).version;

  it("is left out of a read, at no request where that read tells", async () => {
    const { live, asked, notes } = await world(own, 3);
    expect(await notes()).toEqual(["0", "1", "2"]);
    live["/a"] = { version: 2 };
    expect(await notes()).toEqual([]);
    live["/a"] = { version: 1 };
    expect(await notes()).toEqual(["0", "1", "2"]);
    expect(asked).toEqual(["/a", "/a", "/a"]);
  });

  it("is told apart from others by its own item, or left out while that cannot be read", async () => {
    const { live, notes } = await world(other, 3);
    live[PATHS[1]!] = { version: 2 };
    expect(await notes()).toEqual(["0", "2"]);
    delete live[PATHS[0]!];
    expect(await notes()).toEqual(["2"]);
  });

  it("costs a read no more than ten requests", async () => {
    const { asked, notes } = await world(other, 12);
    expect(await notes()).toHaveLength(10);
    expect(asked).toHaveLength(11);
  });

  it("cannot change the answer it reads", async () => {
    const { notes } = await world(async (_: unknown, get: any) => {
      const item = await get("/a");
      const { version } = item;
      item.version = "changed";
      return version;
    }, 2);
    expect(await notes()).toEqual(["0", "1"]);
  });

  it("asks nothing for one that has no state", async () => {
    const { asked, notes } = await world(undefined, 2);
    expect(await notes()).toEqual(["0", "1"]);
    expect(asked).toEqual(["/a"]);
  });
});

describe("a waiting change that approving would not send", () => {
  const path = (name: string) => ({ path: { [name]: { schema: text } } });

  // A list by name, where the change that waits is about an item with an ID of its own.
  it.each([
    ["shown", "v1", true, "GET /workers/{id}", true], ["left out, as its item changed", "v2", false, "GET /workers/{id}", true],
    ["left out, as its item is gone", undefined, false, "GET /workers/{id}", false],
    ["left out, by a read the policy does not offer", "v2", false, "GET /other/{id}", true],
  ] as const)("reports the item of one that is %s", async (_name, later, shown, offered, reported) => {
    let live: string | undefined = "v1", holder = "w1";
    const { session, queue } = await over({
      reads: {
        [offered]: { title: "Worker", subresources: [{ worker: "response:id" }], unbound: everything.unbound },
        "GET /names/{name}/runs": { title: "Runs", subresources: [{ worker: "response:id" }], unbound: everything.unbound },
      },
      writes: { "POST /workers/{id}/runs": {
        ...change, subresources: [{ worker: "path:id" }], state: async (input: any, get: any) => (await get(`/workers/${input.path.id}`)).live,
        overlay: { "GET /names/{name}/runs": (seen: any) => ({ ...seen, waiting: true }) },
      } },
    } as any, { [offered]: path("id"), "GET /names/{name}/runs": path("name"), "POST /workers/{id}/runs": path("id") }, {
      fetch: async request => request.url.endsWith("/runs") ? Response.json({ id: holder })
        : live ? Response.json({ id: "w1", live }) : new Response("{}", { status: 404 }),
    });
    await session.request({ route: "POST /workers/{id}/runs", path: { id: "w1" } });
    live = later;
    holder = "w2";
    const { data } = await session.request({ route: "GET /names/{name}/runs", path: { name: "site" } });
    expect(data).toEqual({ id: "w2", ...(shown && { waiting: true }) });
    expect(queue.observations.at(-1)!.subresources!.includes("worker/w1")).toBe(reported);
  });

  it.each([
    ["has no `state`", undefined], ["reads its state with another query than a caller's", async (_: unknown, get: any) => (await get("/status")).live],
  ])("reports its own item when it is shown and %s", async (_name, state) => {
    const { session, queue } = await over({
      reads: { "GET /a": everything, "GET /status": { ...everything, fixedQuery: { view: "short" } } },
      writes: { "POST /b/{id}": { ...change, subresources: [{ item: "path:id" }], state, overlay: { "GET /a": () => ({ waiting: true }) } } },
    } as any, { "GET /a": {}, "GET /status": { query: { view: { schema: text } } } as any, "POST /b/{id}": path("id") }, {
      fetch: async () => Response.json({ live: "v1" }),
    });
    await session.request({ route: "POST /b/{id}", path: { id: "1" } });
    expect((await session.request({ route: "GET /a" })).data).toEqual({ waiting: true });
    expect(queue.observations.at(-1)!.subresources).toContain("item/1");
  });

  it("reports its item when its state came from another query than a caller's, and it is left out", async () => {
    let live = "v1";
    const { session, queue } = await over({
      reads: { "GET /a": everything, "GET /status": { ...everything, fixedQuery: { view: "short" } } },
      writes: { "POST /b/{id}": { ...change, subresources: [{ item: "path:id" }], state: async (_: unknown, get: any) => (await get("/status")).live, overlay: { "GET /a": () => ({ waiting: true }) } } },
    } as any, { "GET /a": {}, "GET /status": { query: { view: { schema: text } } } as any, "POST /b/{id}": path("id") }, {
      fetch: async () => Response.json({ live }),
    });
    await session.request({ route: "POST /b/{id}", path: { id: "1" } });
    live = "v2";
    expect((await session.request({ route: "GET /a" })).data).toEqual({ live: "v2" });
    expect(queue.observations.at(-1)!.subresources).toContain("item/1");
  });

  it("is left out once its `check` refuses it, and what that read is reported", async () => {
    let archived = false;
    const { session, queue } = await over({
      reads: { "GET /a": everything, "GET /status": { ...everything, subresources: [{ status: "response:id" }] } },
      writes: { "POST /a": {
        ...change, check: async (_: unknown, get: any) => (await get("/status")).archived ? { refuse: "archived" } : undefined,
        overlay: { "GET /a": () => ({ waiting: true }) },
      } },
    } as any, { "GET /a": {}, "GET /status": {}, "POST /a": {} }, {
      fetch: async request => Response.json(request.url.endsWith("/status") ? { id: "s", archived } : {}),
    });
    await session.request({ route: "POST /a" });
    expect((await session.request({ route: "GET /a" })).data).toEqual({ waiting: true });
    archived = true;
    expect((await session.request({ route: "GET /a" })).data).toEqual({});
    expect(queue.observations.at(-1)!.subresources).toContain("status/s");
  });

  it.each([["left the binding", { project: "p2" }, {}], ["is as it was", {}, { title: "new" }]])("is held to where the binding's own read says its item is, asked once: %s", async (_, moved, shown) => {
    const live = { project: "p1" };
    const asked: string[] = [];
    const { session } = await over({
      bind: ["project"],
      reads: { "GET /list": { ...everything, unbound: { project: "for a test" } }, "GET /items/{id}": { ...everything, unbound: undefined, bind: { project: "response:project" } } },
      writes: { "POST /items/{id}/{n}": {
        ...change, subresources: [], unbound: undefined, bind: { project: { read: "GET /items/{id}", from: "response:project" } },
        overlay: { "GET /list": () => ({ title: "new" }) },
      } },
    } as any, {
      "GET /list": {}, "GET /items/{id}": { path: { id: { schema: text } } }, "POST /items/{id}/{n}": { path: { id: { schema: text }, n: { schema: text } } },
    }, { binding: { project: "p1" }, fetch: async request => {
      asked.push(new URL(request.url).pathname);
      return Response.json(request.url.endsWith("/list") ? {} : live);
    } });
    for (const n of ["1", "2", "3"]) await session.request({ route: "POST /items/{id}/{n}", path: { id: "7", n } });
    Object.assign(live, moved);
    asked.length = 0;
    expect((await session.request({ route: "GET /list" })).data).toEqual(shown);
    expect(asked).toEqual(["/list", "/items/7"]);
  });

  it("reports whose data a `check` left it out for", async () => {
    let locked = false;
    const { session, queue } = await over({
      reads: { "GET /a": everything },
      writes: { "POST /a": {
        ...change, subresources: [], overlay: { "GET /a": () => ({ waiting: true }) },
        check: () => locked ? { refuse: "locked", subresources: ["lock/9"] } : undefined,
      } },
    } as any, { "GET /a": {}, "POST /a": {} });
    await session.request({ route: "POST /a" });
    await session.request({ route: "GET /a" });
    expect(queue.observations.at(-1)!.subresources).not.toContain("lock/9");
    locked = true;
    expect((await session.request({ route: "GET /a" })).data).toEqual({});
    expect(queue.observations.at(-1)!.subresources).toContain("lock/9");
  });

  it("is not handed to an overlay when today's rules would not take it", async () => {
    const storage = memoryStorage();
    const at = (overlay: object, required: string[]) => over({ reads: { "GET /a": everything }, writes: { "POST /a": { ...change, overlay } } } as any, {
      "GET /a": {}, "POST /a": { body: { required: true, schema: { type: "object", required, properties: { note: text, draft: { type: "object", properties: { note: text } } } } } } as any,
    }, { storage });
    await (await at({}, [])).session.request({ route: "POST /a", body: { note: "x" } });
    const now = await at({ "GET /a": (_: unknown, { input }: any) => ({ note: input.body.draft.note }) }, ["draft"]);
    expect((await now.session.request({ route: "GET /a" })).data).toEqual({});
  });

  it("stops the turn when only a read of text would show it", async () => {
    const at = async (shown: boolean) => {
      const { session, queue } = await over({
        reads: { "GET /a": everything, "GET /log": { ...everything, text: true } },
        writes: { "POST /a": { ...change, overlay: { "GET /log": () => "new", ...(shown && { "GET /a": () => ({}) }) } } },
      } as any, { "GET /a": {}, "GET /log": {}, "POST /a": {} });
      await session.request({ route: "POST /a" });
      return queue.submitted[0]!.description.awaitDecision;
    };
    expect([await at(false), await at(true)]).toEqual([true, undefined]);
  });
});

it.each([
  ["pin", { pin: { project: { read: "GET /projects/{project}", from: "response:id" } } }, everything],
  ["lookup", { bind: ["project"] }, { ...everything, unbound: undefined, bind: { project: { read: "GET /projects/{project}", from: "response:id", with: { project: "query:p" } } }, query: ["p"] }],
])("needs no header for the %s of a name that this binding does not limit", async (_name, rules, rule) => {
  const at = (project: string | undefined) => over({ bind: [], everyRead: [], ...rules, reads: { "GET /a": rule, "GET /projects/{project}": everything } } as any,
    { "GET /a": { query: { p: { schema: text } } } as any, "GET /projects/{project}": { path: { project: { schema: text } }, headers: ["API-Version"] } as any }, { binding: { project } } as any);
  expect((await (await at(undefined)).session.request({ route: "GET /a" })).status).toBe(200);
  await expect((await at("one")).session.request({ route: "GET /a" })).rejects.toThrow("API-Version");
});

it("does not undo again after a request that the hook had not heard from", async () => {
  const slow = Promise.withResolvers<Response>();
  const revert = vi.fn(async (_payload: unknown, host: any) => {
    void host.request({ route: "POST /a" }).then(() => {});
    setTimeout(() => slow.resolve(Response.json({})), 5);
    return { message: "Try again", canRetry: true };
  });
  const actions = { edit: { kind: { tag: "edit", label: "Edit" }, autoApprovable: false, delivery: "await-decision", describe: () => ({ title: "Edit", description: "", implementsRevert: true }), apply: async () => {}, revert } };
  const { session, gate } = await over({ writes: { "POST /a": change } } as any, { "POST /a": {} }, { actions, fetch: () => slow.promise } as any);
  await session.submit((() => ({ kind: "edit", payload: {} })) as never);
  await gate.applyActions(MAIN, [1]);
  expect(await gate.revertAction(1)).toMatchObject({ canRetry: false });
  expect(await gate.revertAction(1)).toMatchObject({ canRetry: false });
  expect(revert).toHaveBeenCalledTimes(1);
});

describe("why a change that needed no approval failed, which the Workshop logs", () => {
  it("names its route and not its title, which can hold live data", async () => {
    const { session, gate } = await over({ writes: { "POST /a": { ...change, autoApprovable: true, card: () => ({ title: "Close SECRET" }) } } } as any,
      { "POST /a": {} }, { fetch: async () => Response.json({ message: "SECRET" }, { status: 422 }) });
    await session.request({ route: "POST /a" });
    const { failed } = await gate.applyActions(MAIN, [1]);
    expect(failed!.message).toMatch(/^Request 1, POST \/a .*HTTP 422/);
    expect(failed!.message).not.toContain("SECRET");
  });

  it.each([
    [true, () => new TypeError("SECRET"), { retryable: true }], [true, () => new Retry("SECRET"), { retryable: true }],
    [true, () => new SendFailed("refused", "SECRET"), { retryable: false }], [true, () => new SendFailed("not-sent", "SECRET"), { retryable: true }],
    [true, () => new SendFailed("unknown", "SECRET"), { outcomeUnknown: true }], [false, () => new SendFailed("refused", "SECRET"), { retryable: false }],
    [true, () => new ActionOutcomeUnknownError("SECRET"), { outcomeUnknown: true }], [true, () => new ActionApplyError("SECRET"), { retryable: false }],
    [false, () => new TypeError("SECRET"), { retryable: true }],
  ])("gives a hook's own error by its class alone (%s)", async (autoApprovable, error, expected) => {
    const actions = { edit: { kind: { tag: "edit", label: "Edit" }, autoApprovable, delivery: "await-decision", describe: () => ({ title: "Edit", description: "" }), apply: async () => { throw error(); } } };
    const { session, gate } = await over({}, {}, { actions } as any);
    await session.submit((() => ({ kind: "edit", payload: {} })) as never);
    const { failed } = await gate.applyActions(MAIN, [1]);
    expect(failed).toMatchObject(expected);
    expect(failed!.message.includes("SECRET")).toBe(!autoApprovable);
    if (autoApprovable) expect(failed!.message).toContain(error().name);
  });
});
