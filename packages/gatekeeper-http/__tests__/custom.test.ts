import type { RpcStub } from "cloudflare:workers";
import type { GitCache } from "@gadgets/workshop-shared/gatekeeper";
import { describe, expect, it, vi } from "vitest";
import { compile } from "../forge/gate/compile";
import { lint } from "../forge/gate/lint";
import { ActionFileStore } from "@gadgets/gatekeeper-kit/action-files";
import { ActionOutcomeUnknownError } from "@gadgets/gatekeeper-kit/actions";
import { createHttpGate, Retry, SendFailed, type GateAction, type GateHost, type HttpGateOptions } from "../src/gate";
import { call } from "../src/caller";
import type { AnyPolicy } from "../src/policy";
import { createGateSecurityTests, FakeQueue, memoryStorage } from "../src/testing";

// Custom actions in the gate's queue, and the policy rules that fix or withhold parts of a request.

const MAIN = { branch: null };
const text = { type: "string" };
const json = { responses: { 200: { description: "", content: { "application/json": { schema: { type: "object", properties: { body: text, version: { type: "integer" }, space: text } } } } } } };
const page = [{ name: "id", in: "path", required: true, schema: text }];
const body = { requestBody: { required: true, content: { "application/json": { schema: { type: "object", properties: { body: text, version: { type: "integer" } } } } } } };
const paths = { "/pages/{id}": { get: { parameters: page, ...json }, put: { parameters: page, ...body, ...json }, delete: { parameters: page, ...json } } };
const write = { kind: { tag: "edit", label: "Edit" }, autoApprovable: true, retryPolicy: "never", card: () => ({ title: "T" }), subresources: [] };
const reads = { "GET /pages/{id}": { title: "Page", subresources: "everyRead" } };
const rules = {
  reads, writes: {
    "PUT /pages/{id}": { ...write, check: ({ path }: any) => path.id === "locked" ? { refuse: "it is locked" } : undefined, overlay: { "GET /pages/{id}": (live: any, { input }: any) => ({ ...live, ...input.body }) } },
    "DELETE /pages/{id}": write,
  },
};
type Actions = { append: { id: string; text: string; before?: string } };
const append: GateAction<Actions["append"]> = {
  kind: { tag: "append", label: "Append" }, autoApprovable: true, delivery: "continue-with-simulation",
  describe: ({ text }) => ({ title: "Append", description: `Adds ${text}`, implementsRevert: true }),
  async apply(payload, gate) {
    const live = await gate.read(`/pages/${payload.id}`) as { body: string; version: number };
    await gate.request({ route: "PUT /pages/{id}", path: { id: payload.id }, body: { body: live.body + payload.text, version: live.version + 1 } });
    return { action: { ...payload, before: live.body } };
  },
  async revert({ id, before }, gate) {
    await gate.request({ route: "PUT /pages/{id}", path: { id }, body: { body: before } });
  },
};

function build(paths: object, rules: object) {
  const policy = { provider: "V", baseUrl: "https://v.test", everyRead: [{ account: "binding:account" }], reads: {}, ...rules } as unknown as AnyPolicy;
  const compiled = compile({ openapi: "3.0.0", paths }, policy, "");
  return { policy, compiled, problems: lint(policy, compiled) };
}
async function start(
  actions: Record<string, GateAction<any>> = { append }, respond?: (request: Request) => Response | undefined,
  options: Partial<HttpGateOptions<any>> = {}, policyRules: object = rules, api: object = paths,
) {
  const { policy, compiled, problems } = build(api, policyRules);
  const world = { generation: "one", page: { body: "a", version: 1 } as Record<string, unknown> };
  const sent: Request[] = [];
  const queue = new FakeQueue();
  const storage = memoryStorage();
  const gate = createHttpGate<any>({
    policy, routes: compiled.routes, binding: { account: "a" }, storage, vendorId: "v", actions,
    connect: async () => ({ generation: world.generation, headers: {}, secrets: [] }),
    fetch: async request => {
      sent.push(request.clone() as Request);
      const own = respond?.(request);
      if (own) return own;
      if (request.method === "PUT") world.page = await request.json();
      return Response.json(world.page);
    },
    ...options,
  });
  const session = await gate.open(queue.stub());
  const put = (body: object, id = "1") => session.request({ route: "PUT /pages/{id}", path: { id }, body });
  const writes = () => sent.filter(({ method }) => method !== "GET").length;
  return { gate, session, queue, sent, world, storage, put, writes, problems };
}
const add = (text: string, id = "1") => () => ({ kind: "append", payload: { id, text } });
const once = (apply: GateAction<any>["apply"]) => ({ append: { ...append, apply } });

describe("custom actions", () => {
  it("share IDs, order and approval with the routes, and leave the gate's reads working", async () => {
    const { gate, session, put, world } = await start();
    await put({ body: "b", version: 2 });
    expect(await session.submit(add("c"))).toBe(2);
    expect(session.pending().map(({ action }) => action.kind)).toEqual(["append"]);
    expect((await session.request({ route: "GET /pages/{id}", path: { id: "1" } })).data).toEqual({ body: "b", version: 2 });
    expect(gate.autoApprovableKinds().map(({ tag }) => tag).toSorted()).toEqual(["append", "edit"]);
    expect(await gate.applyActions(MAIN, [1, 2])).toEqual({ applied: [1, 2] });
    expect(world.page).toEqual({ body: "bc", version: 3 });
  });
  it("do not make a route's repeat of an earlier change look like one already waiting", async () => {
    const { session, put } = await start();
    await put({ body: "x" });
    expect((await put({ body: "x" })).data).toMatchObject({ repeated: true });
    await session.submit(add("c"));
    expect((await put({ body: "x" })).data).toMatchObject({ actionId: 3, repeated: false });
  });
  it("can be undone once, under the sign-in that made it", async () => {
    const { gate, session, world, writes, put } = await start();
    const id = await session.submit(add("b"));
    await put({ body: "z" }, "2");
    await gate.applyActions(MAIN, [id!, 2]);
    world.generation = "two";
    expect(await gate.revertAction(id!)).toMatchObject({ canRetry: false, message: expect.stringContaining("reconnected") });
    expect(writes()).toBe(2);
    world.generation = "one";
    expect(await gate.revertAction(id!)).toBeUndefined();
    expect(world.page).toEqual({ body: "a" });
    expect(await gate.revertAction(id!)).toBeUndefined();
    expect(writes()).toBe(3);
    expect(await gate.revertAction(2)).toMatchObject({ canRetry: false, message: expect.stringContaining("cannot be undone") });
    expect(gate.journal.get(2)).toBeUndefined();
  });
  it("send nothing under another sign-in, even one that changes between two steps", async () => {
    const { gate, session, world, writes } = await start(once(async ({ id }, host) => {
      await host.request({ route: "PUT /pages/{id}", path: { id }, body: { body: "1" } });
      world.generation = "two";
      await host.request({ route: "PUT /pages/{id}", path: { id }, body: { body: "2" } });
    }));
    const id = await session.submit(add("b"));
    const { failed } = await gate.applyActions(MAIN, [id!]);
    expect(failed).toMatchObject({ action: id, outcomeUnknown: true });
    expect(writes()).toBe(1);
  });
  it("read nothing under another sign-in", async () => {
    const { gate, session, world, sent } = await start(once(async ({ id }, host) => {
      world.generation = "two";
      await host.read(`/pages/${id}`);
    }));
    const { failed } = await gate.applyActions(MAIN, [(await session.submit(add("b")))!]);
    expect(failed).toMatchObject({ retryable: false, message: expect.stringContaining("reconnected") });
    expect(sent).toEqual([]);
  });
  it("can hold a files list of their own", async () => {
    const { session, put } = await start();
    await session.submit(() => ({ kind: "append", payload: { id: "1", text: "b", files: [{ name: "mine" }] } }));
    expect((await put({ body: "x" })).status).toBe(202);
  });
  it("are refused when the account reconnects or the session ends while one is prepared", async () => {
    const { session, world, queue } = await start();
    await expect(session.submit(() => { world.generation = "two"; return add("b")(); })).rejects.toThrow("reconnected");
    await expect(session.submit(() => { session[Symbol.dispose](); return add("b")(); })).rejects.toThrow("ended");
    await expect(session.observe({ title: "T", description: "", subresources: [] })).rejects.toThrow("ended");
    expect(queue.submitted).toEqual([]);
    expect(queue.observations).toEqual([]);
  });
  it("keep the route's own check, schema and list of routes", async () => {
    for (const [call, why] of [
      [{ route: "PUT /pages/{id}", path: { id: "locked" }, body: {} }, "rules it out"],
      [{ route: "PUT /pages/{id}", path: { id: "1" }, body: { admin: true } }, "admin"],
      [{ route: "GET /pages/{id}", path: { id: "1" } }, "is a read"],
      [{ route: "POST /users", body: {} }, ""],
    ] as const) {
      const { gate, session, writes } = await start(once(async (_, host) => { await host.request(call); }));
      const { failed } = await gate.applyActions(MAIN, [(await session.submit(add("b")))!]);
      expect(failed?.message).toContain(why);
      expect(writes()).toBe(0);
    }
  });
  it("cannot send while they are described, and say everyRead with what is read beside the gate", async () => {
    const { session, queue, writes } = await start({ append: { ...append, describe: async (_, host) => {
      await host.request({ route: "DELETE /pages/{id}", path: { id: "1" } });
      return { title: "", description: "" } as never;
    } } });
    await expect(session.submit(add("b"))).rejects.toThrow("only while it is applied");
    expect(writes()).toBe(0);
    await session.observe({ title: "Log", description: "", subresources: ["log/1"] });
    expect(queue.observations[0]!.subresources).toEqual(["account/a", "log/1"]);
  });
  it("can send through a generated session class", async () => {
    let answer: unknown;
    const { gate, session, sent } = await start(once(async ({ id, text }, host) => {
      answer = await call(host, { route: "PUT /pages/{id}", change: true, path: ["id"], body: "fields", required: true }, { id, body: text });
    }));
    expect(await gate.applyActions(MAIN, [(await session.submit(add("b")))!])).toEqual({ applied: [1] });
    expect(await sent.at(-1)!.json()).toEqual({ body: "b" });
    // A session answers a change with its receipt instead.
    expect(answer).toEqual({ data: { body: "b" } });
    expect(await call(session, { route: "PUT /pages/{id}", change: true, path: ["id"], body: "fields", required: true }, { id: "1", body: "c" }))
      .toEqual({ queued: true, actionId: 2, repeated: false });
  });
  it("count in one report with the reads a wrapper makes, which shows nothing until it is allowed", async () => {
    const shown = { reads: { "GET /pages/{id}": { title: "Page", subresources: [{ page: "path:id" }] } } };
    const { session, queue } = await start({}, undefined, {}, shown);
    const read = (gate: any, id: string) => gate.request({ route: "GET /pages/{id}", path: { id } });
    const both = () => session.readTogether(async gate => {
      await read(gate, "1"); await read(gate, "2");
      return { report: { title: "Both", description: "", subresources: ["extra/1"] }, answer: "both" };
    });
    expect(await both()).toBe("both");
    expect(queue.observations).toMatchObject([{ title: "Both", subresources: ["account/a", "page/1", "page/2", "extra/1"] }]);
    await expect(session.readTogether(async gate => { await read(gate, "3"); throw new Error("found 3"); })).rejects.toThrow("found 3");
    expect(queue.observations[1]!.subresources).toEqual(["account/a", "page/3"]);
    queue.refuseObservations = true;
    await expect(both()).rejects.toThrow("Refused by the workspace");
    await expect(session.readTogether(async gate => { await read(gate, "3"); throw new Error("found 3"); })).rejects.toThrow("Refused by the workspace");
    queue.refuseObservations = false;
    await expect(session.readTogether(async gate => { session[Symbol.dispose](); await read(gate, "1"); return { report: { title: "", description: "", subresources: [] }, answer: 1 }; })).rejects.toThrow("ended");
    expect(queue.observations.length).toBe(2);
  });
  it("report a read the wrapper did not wait for, and take none after", async () => {
    const rules = { reads: { "GET /pages/{id}": { title: "Page", subresources: [{ page: "path:id" }] } } };
    const { session, queue } = await start({}, undefined, {}, rules);
    const read = (gate: any, id: string) => gate.request({ route: "GET /pages/{id}", path: { id } });
    let late: any;
    const report = { title: "", description: "", subresources: [] };
    await session.readTogether(async gate => {
      late = gate;
      void read(gate, "1").then(() => read(gate, "2"));
      return { report, answer: 1 };
    });
    expect(queue.observations).toMatchObject([{ subresources: ["account/a", "page/1", "page/2"] }]);
    await expect(read(late, "3")).rejects.toThrow("once they are answered");
  });

  it("are described only as the sign-in they were prepared under", async () => {
    let generation = "one";
    const connect = async () => ({ generation, headers: {}, secrets: [] });
    const describe = async (_: unknown, gate: any) => {
      generation = "two";
      return { title: await gate.read("/pages/1"), description: "" };
    };
    const { session, queue } = await start({ append: { ...append, describe } as any }, undefined, { connect });
    await expect(session.submit(add("b"))).rejects.toThrow("reconnected");
    expect(queue.submitted).toEqual([]);
  });

  it("are known to have been received though the account is disconnected", async () => {
    const up = { is: true };
    const connect = async () => up.is ? { generation: "one", headers: {}, secrets: [] } : null;
    const { gate, session, queue } = await start({ append }, undefined, { connect });
    queue.losing = true;
    await expect(session.submit(add("b"))).rejects.toThrow();
    expect(gate.journal.get(1)?.state).toBe("staged");
    up.is = false;
    await gate.applyActions(MAIN, [1]);
    expect(gate.journal.get(1)?.state).toBe("pending");
  });

  it("say the HTTP status a read failed with", async () => {
    const { session } = await start({}, () => Response.json({}, { status: 503 }));
    await expect(session.request({ route: "GET /pages/{id}", path: { id: "1" } })).rejects.toMatchObject({ name: "Refused", status: 503 });
  });
  it("hand a push the git cache of its approval", async () => {
    const cache = {} as RpcStub<GitCache>;
    let given: unknown;
    const { gate, session } = await start(once(async (_payload, _host, ctx) => { given = ctx.gitCache; }));
    await gate.applyActions(MAIN, [(await session.submit(add("b")))!], cache);
    expect(given).toBe(cache);
  });

  const step = (status: number) => async ({ id }: { id: string }, host: any) => { await host.request({ route: "PUT /pages/{id}", path: { id }, body: { body: String(status) } }); };
  it.each<[string, GateAction<any>["apply"], object, boolean]>([
    ["a refusal", step(400), { retryable: false }, false],
    ["a rate limit", step(429), { retryable: true }, true],
    ["a lost answer", step(502), { outcomeUnknown: true }, false],
    ["a refusal after a step that worked", async (p, h) => { await step(200)(p, h); await step(400)(p, h); }, { outcomeUnknown: true }, false],
    ["any error after a step that worked", async (p, h) => { await step(200)(p, h); throw new Error("odd"); }, { outcomeUnknown: true }, false],
    ["a step the handler put back", async (p, h) => { await step(200)(p, h); throw new Retry("put back"); }, { retryable: true, message: "Its own code stopped it (Error)." }, true],
    ["a raw call that says so", async () => { throw new ActionOutcomeUnknownError("lost"); }, { outcomeUnknown: true }, false],
    ["a send whose refusal it takes as done", async (p, h) => { await step(400)(p, h).catch(error => { if (!(error instanceof SendFailed) || error.status !== 400) throw error; }); }, {}, false],
  ])("settle after %s", async (_name, apply, expected, waits) => {
    const { gate, session } = await start(once(apply), undefined, {
      fetch: async request => {
        const status = Number((await request.json() as { body: string }).body);
        return Response.json({}, { status });
      },
    });
    const id = (await session.submit(add("b")))!;
    const { failed } = await gate.applyActions(MAIN, [id]);
    if (Object.keys(expected).length === 0) expect(failed).toBeUndefined();
    else expect(failed).toMatchObject(expected);
    expect(session.pending().length).toBe(waits ? 1 : 0);
  });
});

/** Applies `text` in an activation that dies during `apply`, then returns one that has `recover`. */
async function interrupted(
  recover: GateAction<Actions["append"]>["recover"],
  apply: GateAction<Actions["append"]>["apply"] = append.apply,
) {
  const written = Promise.withResolvers<void>();
  const dead = await start({ append: { ...append, ...(recover && { recover }), apply: async (payload, host, ctx) => {
    try { await apply(payload, host, ctx); } finally { written.resolve(); }
    return new Promise(() => {});
  } } });
  const id = (await dead.session.submit(add("b")))!;
  void dead.gate.applyActions(MAIN, [id]);
  await written.promise;
  const next = await start({ append: { ...append, ...(recover && { recover }) } }, undefined, { storage: dead.storage });
  Object.assign(next.world, structuredClone(dead.world));
  return { ...next, id };
}

const landed: NonNullable<GateAction<Actions["append"]>["recover"]> = async ({ id, text }, gate) => {
  const live = await gate.read(`/pages/${id}`) as { body: string };
  return live.body.endsWith(text)
    ? { outcome: "applied", action: { id, text, before: live.body.slice(0, -text.length) } }
    : { outcome: "not-applied" };
};

describe("a custom action cut short", () => {
  it("is found to have happened, is not sent again, and can be undone", async () => {
    const { gate, id, world, writes } = await interrupted(landed);
    expect(world.page).toMatchObject({ body: "ab" });
    expect(await gate.applyActions(MAIN, [id])).toEqual({ applied: [id] });
    expect(writes()).toBe(0);
    expect(await gate.revertAction(id)).toBeUndefined();
    expect(world.page).toMatchObject({ body: "a" });
  });

  it("is applied once more when it is known not to have happened", async () => {
    const { gate, id, world, writes } = await interrupted(landed, async () => {});
    // First it is only looked for: a reconnect in the meantime has to be seen before it is sent.
    expect((await gate.applyActions(MAIN, [id])).failed).toMatchObject({ retryable: true, message: expect.stringContaining("did not take effect") });
    expect(writes()).toBe(0);
    expect(await gate.applyActions(MAIN, [id])).toEqual({ applied: [id] });
    expect([writes(), world.page]).toMatchObject([1, { body: "ab" }]);
  });

  it.each([
    ["it has no way to tell", undefined],
    ["it cannot tell", async () => ({ outcome: "unknown" as const })],
  ])("stays unknown for good when %s", async (_, recover) => {
    const { gate, id, writes } = await interrupted(recover);
    for (let call = 0; call < 2; call++) {
      expect((await gate.applyActions(MAIN, [id])).failed).toMatchObject({ retryable: false, outcomeUnknown: true });
    }
    expect(writes()).toBe(0);
  });

  it("is asked about again after a check that failed, without quoting it", async () => {
    let down = true;
    const { gate, id, writes } = await interrupted(async (...given) => {
      if (down) throw new Error("live text");
      return landed(...given);
    });
    const { failed } = await gate.applyActions(MAIN, [id]);
    expect(failed).toMatchObject({ retryable: true, outcomeUnknown: true });
    expect(failed!.message).not.toContain("live text");
    down = false;
    expect(await gate.applyActions(MAIN, [id])).toEqual({ applied: [id] });
    expect(writes()).toBe(0);
  });

  it("is not looked for as another account", async () => {
    let asked = 0;
    const { gate, id, world, writes } = await interrupted(async () => { asked++; return { outcome: "not-applied" }; });
    world.generation = "two";
    expect((await gate.applyActions(MAIN, [id])).failed).toMatchObject({ retryable: false, outcomeUnknown: true });
    expect([asked, writes()]).toEqual([0, 0]);
  });

  it("cannot be sent by the check itself", async () => {
    const { gate, id, writes } = await interrupted(async ({ id: page }, host) => {
      await host.request({ route: "PUT /pages/{id}", path: { id: page }, body: { body: "x" } });
      return { outcome: "applied" };
    });
    expect((await gate.applyActions(MAIN, [id])).failed).toMatchObject({ retryable: true, outcomeUnknown: true });
    expect(writes()).toBe(0);
  });

  it.each([
    ["landed", true, { applied: [1] }],
    ["did not", false, { failed: { retryable: true } }],
  ])("is asked about at once when an answer is lost and it %s", async (_, lands, expected) => {
    const { gate, session, writes } = await start({ append: {
      ...append, recover: landed,
      async apply(payload, host, ctx) {
        if (lands) await append.apply(payload, host, ctx);
        throw new ActionOutcomeUnknownError("lost");
      },
    } });
    await session.submit(add("b"));
    const result = await gate.applyActions(MAIN, [1]);
    expect(result).toMatchObject(expected);
    expect(result.failed?.outcomeUnknown).toBeUndefined();
    expect(writes()).toBe(lands ? 1 : 0);
  });
});

describe("a path parameter that can hold symbols", () => {
  const page = { title: "Page", subresources: "everyRead" };
  const read = (session: { request(call: object): Promise<unknown> }, id: string) =>
    session.request({ route: "GET /pages/{id}", path: { id } });

  it("sends each percent-encoded, and only where the policy says so", async () => {
    const named = await start({}, undefined, {}, { reads: { "GET /pages/{id}": { ...page, symbols: ["id"] } } });
    for (const id of ["fix#1", "50%", "a?b=c"]) await read(named.session, id);
    expect(named.sent.map(({ url }) => url.replace("https://v.test", "")))
      .toEqual(["/pages/fix%231", "/pages/50%25", "/pages/a%3Fb%3Dc"]);
    const plain = await start({}, undefined, {}, { reads: { "GET /pages/{id}": page } });
    for (const id of ["fix#1", "50%", "a?b=c"]) await expect(read(plain.session, id)).rejects.toThrow("cannot contain");
    expect(plain.sent).toEqual([]);
  });

  it("still refuses what could leave its segment", async () => {
    const { session, sent } = await start({}, undefined, {}, { reads: { "GET /pages/{id}": { ...page, symbols: ["id"], slashes: ["id"] } } });
    for (const id of ["%2F", "a%2e%2E", "%252e", "..", "a/../b", "a//b", "a\\b", "a\0b", "#/.."]) {
      await expect(read(session, id)).rejects.toThrow();
    }
    expect(sent).toEqual([]);
  });

  it("is tested by the generated suite for what each kind refuses", async () => {
    for (const symbols of [[], ["id"]]) {
      const { policy, compiled } = build(paths, { reads: { "GET /pages/{id}": { ...page, symbols } } });
      const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" } });
      await cases.find(({ name }) => name.includes("refuses a malformed request"))!.run();
    }
  });

  it("has to be in the path", () => {
    expect(build(paths, { reads: { "GET /pages/{id}": { ...page, symbols: ["ref"] } } }).problems.join())
      .toContain('symbols names "ref"');
  });
});

describe("what a policy fixes or withholds", () => {
  const query = (...names: string[]) => names.map(name => ({ name, in: "query", schema: text }));
  const api = { "/files": { get: { parameters: query("q", "fields", "alt", "drives"), ...json }, post: { parameters: query("notify", "drives"), ...body, ...json } } };
  const read = { title: "Files", subresources: "everyRead" };
  it("takes a marker as a search, and refuses one as a change's value", async () => {
    const { session, sent } = await start({}, undefined, {}, {
      reads: { "GET /files": { ...read, query: ["q"] } },
      writes: { "POST /files": { ...write, query: ["notify"] } },
    }, api);
    await session.request({ route: "GET /files", query: { q: "[hidden]" } });
    await session.request({ route: "GET /files", query: { q: "waiting-for-approval-2" } });
    expect(sent.length).toBe(2);
    for (const notify of ["[hidden]", "waiting-for-approval-2"]) {
      await expect(session.request({ route: "POST /files", query: { notify }, body: { body: "x" } }))
        .rejects.toThrow(/not shown|waiting for approval/);
    }
  });

  it("refuses a waiting ID as one segment of a longer path", async () => {
    const { put } = await start({}, undefined, {}, { ...rules, writes: { "PUT /pages/{id}": { ...write, slashes: ["id"] } } });
    await expect(put({ body: "x" }, "docs/waiting-for-approval-1")).rejects.toThrow("waiting for approval");
    expect((await put({ body: "x" }, "docs/on-waiting-for-approval-1")).data).toMatchObject({ queued: true });
  });

  it("offers a read's parameters only from its list, which one that shapes the answer needs", async () => {
    expect(build(api, { reads: { "GET /files": read } }).problems.join()).toMatch(/takes "fields".*takes "alt"/);
    const listed = { reads: { "GET /files": { ...read, query: ["q"], fixedQuery: { drives: "true" } } } };
    const { session, sent, problems } = await start({}, undefined, {}, listed, api);
    expect(problems).toEqual([]);
    await session.request({ route: "GET /files", query: { q: "x" } });
    expect(sent[0]!.url).toBe("https://v.test/files?drives=true&q=x");
    for (const name of ["fields", "alt", "drives"]) {
      await expect(session.request({ route: "GET /files", query: { [name]: "true" } })).rejects.toThrow(`cannot set ${name}`);
    }
    expect(sent.length).toBe(1);
    const open = await start({}, undefined, {}, { reads: { "GET /files": { ...read, fixedQuery: { drives: "true" } } } }, api);
    await expect(open.session.request({ route: "GET /files", query: { drives: "false" } })).rejects.toThrow('always "true"');
  });
  it("shows a change's fixed values on its card, and sends them", async () => {
    const { gate, session, sent, queue } = await start({}, undefined, {}, { writes: { "POST /files": { ...write, fixedQuery: { drives: "true" } } } }, api);
    await session.request({ route: "POST /files", body: { body: "x" } });
    expect(JSON.stringify(queue.submitted[0])).toContain("/files?drives=true");
    await gate.applyActions(MAIN, [1]);
    expect(sent[0]!.url).toBe("https://v.test/files?drives=true");
    expect(build(api, { writes: { "POST /files": { ...write, query: ["drives"], fixedQuery: { drives: "1", nope: "1" } } } }).problems.length).toBe(2);
  });
  const confirmed = { reads, writes: { "DELETE /pages/{id}": { ...write, unsent: { confirm: "The page's name" }, check: ({ body }: any) => body?.confirm === "Home" ? undefined : { refuse: "confirm has to be its name" } } } };
  it("checks a field it does not send, says so on the card, and does not count it as another change", async () => {
    const { gate, session, sent, queue, problems } = await start({}, undefined, {}, confirmed);
    expect(problems).toEqual([]);
    const ask = (body?: object) => session.request({ route: "DELETE /pages/{id}", path: { id: "1" }, body });
    await expect(ask()).rejects.toThrow("confirm has to be");
    await ask({ confirm: "Home" });
    const { fields } = queue.submitted[0]!.description;
    expect(fields?.map(({ label }) => label)).toContain("Checked, not sent: confirm");
    expect(fields?.some(({ label }) => label === "Request body")).toBe(false);
    expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
    expect(await sent[0]!.text()).toBe("");
  });
  it("refuses an unsent field the API takes, or that nothing checks", () => {
    const put = (rule: object) => build(paths, { reads, writes: { "PUT /pages/{id}": { ...write, ...rule } } }).problems.join();
    expect(put({ unsent: { body: "x" }, check: () => undefined })).toContain("a field the API takes");
    expect(put({ unsent: { confirm: "x" } })).toContain("only a check can use");
    expect(put({ unsent: { confirm: "x" }, check: () => undefined })).toBe("");
  });
  it("wants a check, and an example it refuses, where bind names the binding itself", async () => {
    const make = (check?: unknown) => build(paths, { bind: ["space"], reads: { "GET /pages/{id}": { ...reads["GET /pages/{id}"], bind: { space: "binding:space" }, ...(check ? { check } : {}) } } });
    expect(make().problems.join()).toContain("compares the binding with itself");
    const { policy, compiled, problems } = make(({ path }: any) => path.id === "other" ? { refuse: "it is elsewhere" } : undefined);
    expect(problems).toEqual([]);
    const run = async (outside?: object) => {
      const cases = createGateSecurityTests({ policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a", space: "s" }, ...outside });
      await cases.find(({ name }) => name.includes("its check refuses"))!.run();
    };
    await expect(run()).rejects.toThrow("Add outside");
    await expect(run({ outside: { "GET /pages/{id}": [{}] } })).rejects.toThrow("without check");
    await expect(run({ outside: { "GET /pages/{id}": [{ path: { id: "1" } }] } })).rejects.toThrow("let through");
    await run({ outside: { "GET /pages/{id}": [{ path: { id: "other" } }] } });
  });
});

describe("a custom action that waits while things change", () => {
  const strict = { ...append, autoApprovable: false };
  it.each([
    ["is refused once a release wants a person for it", append, strict, 0],
    ["is applied where the release asks no more than it did", append, append, 1],
    ["is applied where a person was wanted all along", strict, strict, 1],
    ["is applied where a person was wanted, and is no longer", strict, append, 1],
  ])("%s", async (_, asked, now, sent) => {
    const storage = memoryStorage();
    const id = (await (await start({ append: asked }, undefined, { storage })).session.submit(add("b")))!;
    const { gate, writes } = await start({ append: now }, undefined, { storage });
    const result = await gate.applyActions(MAIN, [id]);
    expect(writes()).toBe(sent);
    if (sent > 0) return expect(result).toEqual({ applied: [id] });
    expect(result).toMatchObject({ applied: [], failed: { retryable: false, message: expect.stringContaining("wants a person to approve") } });
  });

  const switched = () => {
    const at = { up: true };
    return { at, connect: async () => at.up ? { generation: "one", headers: {}, secrets: [] } : null };
  };
  it("is acknowledged as applied when the account is disconnected by the time it is asked again", async () => {
    const { at, connect } = switched();
    const { gate, session, writes } = await start({ append }, undefined, { connect });
    const [first, second] = [await session.submit(add("b")), await session.submit(add("c"))] as [number, number];
    expect(await gate.applyActions(MAIN, [first])).toEqual({ applied: [first] });
    at.up = false;
    expect(await gate.applyActions(MAIN, [first])).toEqual({ applied: [first] });
    expect(await gate.applyActions(MAIN, [first, second])).toMatchObject(
      { applied: [first], failed: { action: second, retryable: true, message: expect.stringContaining("Not sent. the V account is disconnected") } });
    at.up = true;
    expect(await gate.applyActions(MAIN, [first, second])).toEqual({ applied: [first, second] });
    expect(writes()).toBe(2);
  });
  it("stays of unknown outcome while no one can ask, and is settled once connected", async () => {
    const { at, connect } = switched();
    const { gate, session } = await start({ append: { ...once(async () => { at.up = false; throw new ActionOutcomeUnknownError("No answer."); }).append,
      recover: async (_: unknown, host: any) => { await host.read("/pages/1"); return { outcome: "applied" as const }; } } }, undefined, { connect });
    const id = (await session.submit(add("b")))!;
    const unsure = await gate.applyActions(MAIN, [id]);
    expect(unsure.applied).toEqual([]);
    expect(unsure.failed?.message).not.toContain("Not sent");
    const again = await gate.applyActions(MAIN, [id]);
    expect(again).toMatchObject({ applied: [], failed: { outcomeUnknown: true } });
    expect(again.failed?.message).not.toContain("Not sent");
    at.up = true;
    expect(await gate.applyActions(MAIN, [id])).toEqual({ applied: [id] });
  });
});

describe("an action from before the gate", () => {
  it("is never taken for a new one, once the counter is past its journal's", async () => {
    const storage = memoryStorage();
    storage.kv.put("http-gate:nextActionId", 8);
    const { gate, session, writes } = await start({ append }, undefined, { storage });
    expect(await session.submit(add("c"))).toBe(8);
    // Neither applied nor failed: the Workshop then closes it as no longer held.
    expect(await gate.applyActions(MAIN, [7])).toEqual({ applied: [] });
    expect(writes()).toBe(0);
    expect(await gate.applyActions(MAIN, [8])).toEqual({ applied: [8] });
  });

  it("whose file the gatekeeper stored itself is given none, and can be refused for good", async () => {
    const { gate, session, writes } = await start({ append: { ...append, autoApprovable: false,
      async apply(_: unknown, host: GateHost) {
        if ((await host.files()).length === 0) throw new SendFailed("refused", "Upload it again.");
      } } });
    const id = (await session.submit(() => ({ kind: "append",
      payload: { id: "1", text: "b", file: { handle: "own", size: 1, digest: "d" } } })))!;
    expect((await gate.applyActions(MAIN, [id])).failed)
      .toMatchObject({ retryable: false, message: expect.stringContaining("Upload it again.") });
    expect(writes()).toBe(0);
  });
});

describe("the files of a custom action", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);
  const file = (text: string, name = "a.txt") => ({ name, type: "text/plain", bytes: bytes(text) });
  const texts = async (host: any) => (await host.files()).map((one: any) => [one.name, one.type, new TextDecoder().decode(one.bytes)]);
  const upload = (...files: ReturnType<typeof file>[]) => () => ({ kind: "append", payload: { id: "1", text: "b" }, files });
  const kept = (storage: ReturnType<typeof memoryStorage>) =>
    [...storage.kv.list({ prefix: "http-gate-file:" })].filter(([key]) => key.endsWith(":manifest")).length;
  const put = (host: any) => host.request({ route: "PUT /pages/{id}", path: { id: "1" }, body: { body: "z" } });

  it("are given back to describe and apply, and deleted once it is applied", async () => {
    const seen: unknown[] = [];
    const action = {
      ...append,
      async describe(_: unknown, host: any) { seen.push(await texts(host)); return { title: "T", description: "", implementsRevert: false }; },
      async apply(_: unknown, host: any) { seen.push(await texts(host)); await put(host); },
    };
    const { gate, session, storage } = await start({ append: action } as any);
    const id = (await session.submit(upload(file("one"), file("two", "b.txt"))))!;
    expect(kept(storage)).toBe(2);
    expect(session.pending()[0]!.action.payload).toEqual({ id: "1", text: "b" });
    expect(await gate.applyActions(MAIN, [id])).toEqual({ applied: [id] });
    const both = [["a.txt", "text/plain", "one"], ["b.txt", "text/plain", "two"]];
    expect(seen).toEqual([both, both]);
    expect(kept(storage)).toBe(0);
  });

  it.each<[string, (host: any) => Promise<unknown>, number, object]>([
    ["is refused for good", async host => { await put(host); }, 0, { retryable: false }],
    ["is to be tried again", async () => { throw new Retry("Later."); }, 1, { retryable: true }],
    ["may have happened", async () => { throw new ActionOutcomeUnknownError("No answer."); }, 0, { outcomeUnknown: true }],
  ])("are kept only while one that %s could need them", async (_, apply, left, result) => {
    const { gate, session, storage } = await start({ append: { ...append, apply: (_: unknown, host: any) => apply(host) } } as any,
      request => (request.method === "PUT" ? new Response(null, { status: 422 }) : undefined));
    const id = (await session.submit(upload(file("one"))))!;
    expect((await gate.applyActions(MAIN, [id])).failed).toMatchObject(result);
    expect(kept(storage)).toBe(left);
    // A later change sweeps only what nothing can need.
    await session.submit(add("later"));
    expect(kept(storage)).toBe(left);
  });

  it("are deleted when it is denied, before its own hook runs", async () => {
    const left: number[] = [];
    const { gate, session, storage } = await start({ append: { ...append, reject: async () => { left.push(kept(storage)); throw new Error("Broken."); } } } as any);
    const id = (await session.submit(upload(file("one"))))!;
    await gate.rejectAction(id);
    expect([...left, kept(storage)]).toEqual([0, 0]);
  });

  it("outlive an interrupted submission by an hour, and no longer", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const { session, storage } = await start();
      const waiting = (await session.submit(upload(file("one"))))!;
      const options = { filePrefix: "http-gate-file:", allocationPrefix: "http-gate-file-allocation:", maxFileBytes: 100, maxTotalBytes: 1000 };
      await new ActionFileStore(storage, options).capture(bytes("orphan"));
      for (const [minutes, left] of [[59, 2], [2, 1]] as const) {
        vi.setSystemTime(Date.now() + minutes * 60_000);
        await session.submit(add("later"));
        expect(kept(storage)).toBe(left);
      }
      expect(session.pending().some(({ id }) => id === waiting)).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it.each<[string, () => Promise<object>, number]>([
    ["happened", async () => ({ outcome: "applied" }), 0],
    ["may have happened", async () => ({ outcome: "unknown" }), 0],
    ["did not happen", async () => ({ outcome: "not-applied" }), 1],
    ["cannot be looked up yet", async () => { throw new Error("Offline."); }, 1],
  ])("are kept for one cut short only while it could be sent again: it %s", async (what, recover, left) => {
    const seen: unknown[] = [];
    const answers = [async () => { throw new ActionOutcomeUnknownError("No answer."); }, async (host: any) => { seen.push(await texts(host)); }];
    const { gate, session, storage } = await start({ append: { ...append, apply: (_: unknown, host: any) => answers.shift()!(host), recover } } as any);
    const id = (await session.submit(upload(file("one"))))!;
    await gate.applyActions(MAIN, [id]);
    expect(kept(storage)).toBe(left);
    await gate.applyActions(MAIN, [id]);
    expect(seen).toEqual(what === "did not happen" ? [[["a.txt", "text/plain", "one"]]] : []);
  });

  it("are kept when the Workshop may hold the action, and not when it does not", async () => {
    const { session, queue, storage } = await start();
    queue.losing = true;
    await expect(session.submit(upload(file("one")))).rejects.toThrow();
    expect(kept(storage)).toBe(1);
    queue.losing = false;
    queue.stopped = true;
    await expect(session.submit(upload(file("two")))).rejects.toThrow();
    expect(kept(storage)).toBe(1);
  });

  it("make it another change when they differ", async () => {
    const action = { ...append, identity: ({ text }: { text: string }) => text, apply: async () => { throw new ActionOutcomeUnknownError("No answer."); } };
    const { gate, session } = await start({ append: action } as any);
    const id = (await session.submit(upload(file("one"))))!;
    await gate.applyActions(MAIN, [id]);
    await expect(session.submit(upload(file("one")))).rejects.toThrow("may have happened");
    for (const other of [upload(file("two")), upload(file("one", "b.txt")), upload()]) expect(await session.submit(other)).toBeTypeOf("number");
  });

  it("make it the same change when an earlier release kept no list of them", async () => {
    const action = { ...append, identity: ({ text }: { text: string }) => text, apply: async () => { throw new ActionOutcomeUnknownError("No answer."); } };
    const { gate, session, storage } = await start({ append: action } as any);
    const id = (await session.submit(upload(file("one"))))!;
    await gate.applyActions(MAIN, [id]);
    for (const [key, value] of storage.kv.list<any>({ prefix: "" })) {
      if (value?.action?.kind === "append") storage.kv.put(key, { ...value, files: undefined });
    }
    await expect(session.submit(upload(file("one")))).rejects.toThrow("may have happened");
    // One that says it had none is another change.
    const other = await start({ append: action } as any);
    await other.gate.applyActions(MAIN, [(await other.session.submit(async () => ({ kind: "append", payload: { id: "1", text: "b" } })))!]);
    expect(await other.session.submit(upload(file("one")))).toBeTypeOf("number");
  });

  it("are compared beside the payload that is queued, whatever the caller changes meanwhile", async () => {
    const action = { ...append, identity: ({ text }: { text: string }) => text, apply: async () => { throw new ActionOutcomeUnknownError("No answer."); } };
    const { gate, session } = await start({ append: action } as any);
    await gate.applyActions(MAIN, [(await session.submit(upload(file("one"))))!]);
    const payload = { id: "1", text: "other" };
    const asked = session.submit(async () => ({ kind: "append", payload, files: [file("one")] }));
    // Late enough for the comparison to be done, and early enough for its files to be under way.
    for (let i = 0; i < 200; i++) { await Promise.resolve(); if (i === 40) payload.text = "b"; }
    const id = await asked;
    expect(session.pending().find(one => one.id === id)!.action.payload).toEqual({ id: "1", text: "other" });
  });

  it.each(["a custom action", "a route"])("are let go of when the kit refuses %s for good after a reconnect", async what => {
    const form = { type: "object", required: ["file"], properties: { file: { type: "string", format: "binary" } } };
    const { gate, session, storage, world } = await start({ append } as any, undefined, {}, { ...rules, writes: { "POST /up": {
      kind: { tag: "up", label: "Up" }, autoApprovable: false, retryPolicy: "never", subresources: [], card: () => ({ title: "Up" }),
    } } }, { ...paths, "/up": { post: { requestBody: { required: true, content: { "multipart/form-data": { schema: form } } }, responses: { 200: { description: "", content: { "application/json": { schema: { type: "object" } } } } } } } });
    const id = what === "a route"
      ? ((await session.request({ route: "POST /up", files: [{ field: "file", ...file("one") }] })).data as any).actionId : (await session.submit(upload(file("one"))))!;
    expect(kept(storage)).toBe(1);
    world.generation = "two";
    expect((await gate.applyActions(MAIN, [id])).failed).toMatchObject({ retryable: false });
    expect(kept(storage)).toBe(0);
  });

  it("are shown while the change is being sent, and to no session that ended meanwhile", async () => {
    const reached = Promise.withResolvers<void>(), go = Promise.withResolvers<void>();
    const { gate, session } = await start({ append: { ...append, apply: async () => { reached.resolve(); await go.promise; } } } as any);
    const id = (await session.submit(upload(file("one"))))!;
    const sending = gate.applyActions(MAIN, [id]);
    await reached.promise;
    expect((await session.files(id)).map(one => new TextDecoder().decode(one.bytes))).toEqual(["one"]);
    const late = session.files(id);
    session[Symbol.dispose]();
    await expect(late).rejects.toThrow("this session has ended");
    go.resolve();
    await sending;
  });

  it("cannot be read by a hook that may run after they are gone", async () => {
    let host: any;
    const { gate, session } = await start({ append: { ...append, apply: async (_: unknown, given: any) => { host = given; await put(given); } } } as any);
    const id = (await session.submit(upload(file("one"))))!;
    await gate.applyActions(MAIN, [id]);
    await expect(host.files()).rejects.toThrow("only while it is described or applied");
  });

  const corrupt = (storage: ReturnType<typeof memoryStorage>) => {
    const key = [...storage.kv.list({ prefix: "http-gate-file:" })].map(([key]) => key).find(key => key.includes(":chunk:"))!;
    const chunk = storage.kv.get(key);
    storage.kv.put(key, bytes("two"));
    return () => storage.kv.put(key, chunk);
  };

  it.each<[string, (host: any) => Promise<unknown>]>([
    ["reads them last", async host => { await put(host); await host.files(); }],
    ["never reads them", put],
  ])("stop a change that %s while one is not as it was stored", async (_, apply) => {
    const { gate, session, storage, writes } = await start({ append: { ...append, apply: (_: unknown, host: any) => apply(host).then(() => {}) } } as any);
    const id = (await session.submit(upload(file("one"))))!;
    const restore = corrupt(storage);
    const { failed } = await gate.applyActions(MAIN, [id]);
    expect(failed).toMatchObject({ retryable: true, message: expect.stringContaining("Not sent.") });
    expect([writes(), kept(storage)]).toEqual([0, 1]);
    restore();
    expect(await gate.applyActions(MAIN, [id])).toEqual({ applied: [id] });
    expect([writes(), kept(storage)]).toEqual([1, 0]);
    expect(await session.files(id)).toEqual([]);
  });

  it("are swept when a change can no longer be sent and its hook never ran", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const storage = memoryStorage();
      const action = { append: { ...append, apply: () => new Promise(() => {}) } } as any;
      const { gate, session } = await start(action, undefined, { storage });
      const id = (await session.submit(upload(file("one"))))!;
      void gate.applyActions(MAIN, [id]);
      await vi.waitFor(() => expect(gate.journal.get(id)?.state).toBe("claimed"));
      const later = await start(action, undefined, { storage });
      expect((await later.gate.applyActions(MAIN, [id])).failed).toMatchObject({ outcomeUnknown: true });
      vi.setSystemTime(Date.now() + 61 * 60_000);
      await later.session.submit(add("later"));
      expect(kept(storage)).toBe(0);
    } finally { vi.useRealTimers(); }
  });

  it("are the ones given, though the caller uses its buffer again", async () => {
    let free!: () => void;
    const held = new Promise<void>(resolve => { free = resolve; });
    const seen: unknown[] = [];
    const describe = async ({ text }: any, host: any) => {
      if (text === "slow") await held;
      seen.push(await texts(host));
      return { title: "T", description: "", implementsRevert: false };
    };
    const { session } = await start({ append: { ...append, describe } } as any);
    const slow = session.submit(add("slow"));
    const given = file("one");
    const next = session.submit(upload(given));
    await new Promise(resolve => setTimeout(resolve, 10));
    given.bytes.set(bytes("two"));
    free();
    await Promise.all([slow, next]);
    expect(seen).toEqual([[], [["a.txt", "text/plain", "one"]]]);
  });

  it("leave an identity of null apart from none at all", async () => {
    const { gate, session } = await start({ append: {
      ...append, identity: ({ text }: any) => [text === "none" ? undefined : null][0], apply: async () => { throw new ActionOutcomeUnknownError("No answer."); },
    } } as any);
    await gate.applyActions(MAIN, [(await session.submit(add("none")))!]);
    expect(await session.submit(add("other"))).toBeTypeOf("number");
  });

  it("can be told apart and read while it waits, and not once it is settled", async () => {
    const { gate, session, storage } = await start();
    const id = (await session.submit(upload(file("one"))))!;
    const [{ files }] = session.pending() as any;
    const stored = await session.files(id);
    expect(stored).toEqual([{ ...file("one"), digest: files[0].file.digest }]);
    expect(stored[0]!.digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await (await start({ append }, undefined, { storage })).session.files(id)).toEqual(stored);
    await gate.rejectAction(id);
    expect(await session.files(id)).toEqual([]);
  });

  it("are read only by who can see the change, once the Workshop has it", async () => {
    const { gate, queue } = await start({ append });
    const open = (branch: string | null) => gate.open(queue.stub(), { branch } as any);
    const [author, other, page] = [await open("one"), await open("two"), await open(null)];
    const id = (await author.submit(upload(file("one"))))!;
    expect((await Promise.all([author, other, page].map(session => session.files(id)))).map(files => files.length)).toEqual([1, 0, 1]);
    queue.losing = true;
    await expect(author.submit(upload(file("two")))).rejects.toThrow();
    queue.losing = false;
    expect(await page.files(id + 1)).toEqual([]);
  });

  it("are gone once a change cut short is denied, though nothing can tell what became of it", async () => {
    const recover = async () => { throw new Error("down"); };
    const storage = memoryStorage();
    const { gate, session } = await start({ append: { ...append, recover, apply: async () => new Promise<void>(() => {}) } }, undefined, { storage });
    const id = (await session.submit(upload(file("one"))))!;
    void gate.applyActions(MAIN, [id]);
    await vi.waitFor(() => expect(gate.journal.get(id)?.state).toBe("claimed"));
    const after = await start({ append: { ...append, recover } }, undefined, { storage });
    expect((await after.gate.applyActions(MAIN, [id])).failed).toMatchObject({ retryable: true });
    expect(kept(storage)).toBe(1);
    await after.gate.rejectAction(id);
    expect(kept(storage)).toBe(0);
  });

  it("are what they were when submitted, also from a Buffer that is used again", async () => {
    const bytes = Buffer.from("one");
    // `identity` runs once the files are taken over, before they are stored.
    const { session } = await start({ append: { ...append, identity: () => { bytes.fill(0); return null; } } });
    const id = (await session.submit(upload({ ...file("one"), bytes })))!;
    expect(new TextDecoder().decode((await session.files(id))[0]!.bytes)).toBe("one");
  });

  it("can be larger than a request when the gate allows it", async () => {
    const { session, storage } = await start(undefined, undefined, { limits: { maxBodyBytes: 4, maxActionBytes: 100 } });
    for (const name of ["a", "b"]) await session.submit(upload(file("x".repeat(100), name)));
    expect(kept(storage)).toBe(2);
    await expect(session.submit(upload(file("x".repeat(101))))).rejects.toThrow("at most 100 bytes");
  });

  it("are none for one that was queued without them", async () => {
    let given: unknown;
    const { gate, session } = await start({ append: { ...append, apply: async (_: unknown, host: any) => { given = await host.files(); } } } as any);
    const id = (await session.submit(add("b")))!;
    await gate.applyActions(MAIN, [id]);
    expect(given).toEqual([]);
  });

  it("are refused over the gate's limits, with nothing stored", async () => {
    const { session, storage, queue } = await start(undefined, undefined, { limits: { maxBodyBytes: 4, maxFiles: 2 } });
    await expect(session.submit(upload(file("123"), file("45")))).rejects.toThrow("at most 4 bytes");
    await expect(session.submit(upload(file("1"), file("2"), file("3")))).rejects.toThrow("at most 2 files");
    expect([kept(storage), queue.submitted.length]).toEqual([0, 0]);
  });
});

describe("the provider's own words for a failed change", () => {
  const refusal = { errors: [{ message: "Name is taken" }], token: "hidden-field" };
  const direct = { ...append, apply: async (_: unknown, host: any) => { await host.request({ route: "PUT /pages/{id}", path: { id: "1" }, body: { body: "z" } }); } };
  const asking = (auto: boolean, more = {}) =>
    ({ ...rules, writes: { "PUT /pages/{id}": { ...rules.writes["PUT /pages/{id}"], autoApprovable: auto, ...more } } });
  const failure = async (kind: "route" | "custom", status: number, explain?: any, onError?: any, auto = false) => {
    const { gate, session } = await start({ append: { ...direct, autoApprovable: auto } } as any, request => (request.method === "PUT" ? Response.json(refusal, { status }) : undefined), {
      connect: async () => ({ generation: "one", headers: { authorization: "s3cret-value" }, secrets: ["s3cret-value"] }),
      ...(explain && { explain }), ...(onError && { onError }),
    }, asking(auto));
    const id = kind === "custom" ? (await session.submit(add("b")))!
      : ((await session.request({ route: "PUT /pages/{id}", path: { id: "1" }, body: { body: "z" } })).data as { actionId: number }).actionId;
    return (await gate.applyActions(MAIN, [id])).failed as any;
  };
  const words = (response: any) => (JSON.parse(new TextDecoder().decode(response.body)) as typeof refusal).errors[0]!.message;

  for (const kind of ["route", "custom"] as const) {
    it.each(["route", "custom"] as const)("are left out of a %s change that needs no approval, whose failure is logged", async kind => {
    const explain = vi.fn(words);
    const failed = await failure(kind, 422, explain, undefined, true);
    expect(failed).toMatchObject({ retryable: false });
    expect(failed.message).not.toContain("taken");
    expect(explain).not.toHaveBeenCalled();
  });

  it.each([401, 403, 408, 409, 422, 429, 500, 503])(`are added to what the gate says of a ${kind} change, and change nothing else, for %s`, async status => {
      const { message, ...plain } = await failure(kind, status);
      const { message: explained, ...same } = await failure(kind, status, words);
      expect(same).toEqual(plain);
      expect(explained.replace(" V said: Name is taken.", "")).toBe(message);
      expect(explained).toContain("V said: Name is taken.");
    });
  }

  it("come from an answer with what is hidden still hidden", async () => {
    const all = await failure("custom", 422, (response: any) => new TextDecoder().decode(response.body));
    expect(all.message).toContain("Name is taken");
    expect(all.message).not.toContain("hidden-field");
  });

  it.each<[string, (response: any) => unknown]>([
    ["throws", () => { throw new Error("s3cret-value"); }],
    ["says nothing", () => undefined],
    ["answers later", async () => "Later"],
    ["fails later", async () => { throw new Error("Later."); }],
    ["quotes the credential", () => "Bad key s3cret-value"],
    ["quotes the credential as a URL would", () => "Bad key %53%33cret-value"],
    ["changes the answer", response => { response.status = 429; response.headers["retry-after"] = "1"; }],
  ])("are left out when explain %s", async (_, explain) => {
    const onError = vi.fn();
    expect(await failure("custom", 422, explain, onError)).toEqual(await failure("custom", 422));
    for (const [error] of onError.mock.calls) expect(String(error)).not.toContain("s3cret-value");
  });

  it("are not missed when there are none", async () => {
    const onError = vi.fn();
    await failure("custom", 422, () => undefined, onError);
    expect(onError).not.toHaveBeenCalled();
  });

  it.each([422, 500])("cannot change the outcome when both hooks throw, for %s", async status => {
    const fail = () => { throw new Error("Broken."); };
    expect(await failure("custom", status, fail, vi.fn(fail))).toEqual(await failure("custom", status));
  });

  it("are worked out on a copy of the answer", async () => {
    const seen: unknown[] = [];
    const apply = async (_: unknown, host: any) => {
      await host.request({ route: "PUT /pages/{id}", path: { id: "1" }, body: { body: "z" } }).catch((error: any) => { seen.push(error.response.status); throw error; });
    };
    const { gate, session } = await start({ append: { ...append, apply } } as any, request => (request.method === "PUT" ? Response.json(refusal, { status: 422 }) : undefined),
      { explain: (response: any) => { response.status = 429; return "No."; } });
    await gate.applyActions(MAIN, [(await session.submit(add("b")))!]);
    expect(seen).toEqual([422]);
  });

  it("are added to a refusal inside a 200", async () => {
    const refusing = asking(false, { refusedBy: ({ errors }: any) => (errors ? "it said no" : undefined) });
    const { gate, session } = await start({ append: { ...direct, autoApprovable: false } } as any, request => (request.method === "PUT" ? Response.json(refusal) : undefined), { explain: words }, refusing);
    const id = (await session.submit(add("b")))!;
    expect((await gate.applyActions(MAIN, [id])).failed).toMatchObject({ retryable: false, message: expect.stringContaining("V said: Name is taken.") });
  });

  it("leave room for what the gate says after them", async () => {
    const { message } = await failure("custom", 422, () => "x".repeat(5000));
    expect(message).toContain("Deny this request before approving newer ones.");
  });
});
