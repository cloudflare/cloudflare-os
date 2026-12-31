import { describe, expect, it, vi } from "vitest";
import { compile } from "../forge/gate/compile";
import { describe as describeApi } from "../forge/gate/document";
import { lint } from "../forge/gate/lint";
import { createHttpGate, type HttpGateOptions } from "../src/gate";
import type { AnyPolicy } from "../src/policy";
import { createGateSecurityTests, FakeQueue, memoryStorage } from "../src/testing";

// A change asked for by name and sent by ID, with its files written into JSON.

const MAIN = { branch: null };
const text = { type: "string" };
const answers = (properties: object) => ({ responses: { 200: { description: "", content: { "application/json": { schema: { type: "object", properties } } } } } });
const id = { name: "id", in: "path", required: true, schema: text };
const module = { type: "object", required: ["name", "content"], properties: { name: text, content: text }, additionalProperties: false };
const paths = {
  "/workers/{id}": { get: { parameters: [id], ...answers({ id: text, name: text, live: text }) } },
  "/secrets/{id}": { get: { parameters: [id], ...answers({ id: text }) } },
  "/workers/{id}/versions": { post: {
    parameters: [id], ...answers({ id: text }),
    requestBody: { required: true, content: { "application/json": { schema: {
      type: "object", required: ["main", "modules"], additionalProperties: false,
      properties: { main: text, modules: { type: "array", items: module, minItems: 1 } },
    } } } },
  } },
};
const upload = {
  kind: { tag: "upload", label: "Upload" }, autoApprovable: false, retryPolicy: "never", subresources: [{ worker: "path:id" }],
  prepare: async ({ path }: any, read: any) => {
    const live = await read(`/workers/${path.id}`);
    return live.live === "locked" ? { refuse: `${live.name} is locked` } : { input: { path: { id: live.id } }, state: live.live };
  },
  state: async ({ path }: any, read: any) => (await read(`/workers/${path.id}`)).live,
  encode: ({ main }: any, files: any[]) => ({ main, modules: files.map(({ name, bytes }) => ({ name, content: new TextDecoder().decode(bytes) })) }),
  card: ({ path }: any, { asked, state }: any) => ({ title: `Upload ${asked.path.id}`, fields: [{ label: "To", text: `${path.id} over ${state}` }] }),
};
const file = (content: string, name = "a.js") => ({ field: "files", name, type: "text/javascript", bytes: new TextEncoder().encode(content) });
const route = "POST /workers/{id}/versions";

const PINNED = { "/workers/{worker}": { get: { parameters: [{ ...id, name: "worker" }], ...answers({ id: text, name: text, live: text }) } }, "/workers/{id}/versions": paths["/workers/{id}/versions"] };
function build(rule: object = {}, more: object = {}, described: object = paths) {
  const policy = {
    provider: "V", baseUrl: "https://v.test", everyRead: [{ account: "binding:account" }],
    reads: { "GET /workers/{id}": { title: "Worker", subresources: [{ worker: "response:id" }] } },
    writes: { [route]: { ...upload, ...rule } }, ...more,
  } as unknown as AnyPolicy;
  const compiled = compile({ openapi: "3.0.0", paths: described }, policy, "");
  return { policy, compiled, problems: lint(policy, compiled) };
}

async function start(rule: object = {}, options: Partial<HttpGateOptions> = {}, more: object = {}) {
  const { policy, compiled } = build(rule, more);
  const queue = new FakeQueue();
  const sent: { url: string; body: unknown }[] = [];
  const world = { id: "w-1", name: "site", live: "v1", generation: "1" };
  const gate = createHttpGate({
    policy, routes: compiled.routes, binding: { account: "a" }, storage: memoryStorage(), vendorId: "v",
    connect: async () => ({ generation: world.generation, headers: {}, secrets: [] }),
    fetch: async (request: Request) => {
      if (request.method === "POST") { sent.push({ url: request.url, body: await request.json() }); return Response.json({ id: "n" }); }
      return /\/(w-1|site)$/.test(request.url) ? Response.json(world) : new Response(null, { status: 404 });
    },
    ...options,
  });
  const session = await gate.open(queue.stub());
  const ask = (content = "one", name = "site", more: object = {}) =>
    session.request({ route, path: { id: name }, body: { main: "a.js" }, files: [file(content)], ...more });
  const why = (...given: Parameters<typeof ask>) => ask(...given).then(() => "", (error: Error) => error.message);
  return { gate, session, queue, sent, world, ask, why };
}

describe("a prepared change", () => {
  it("is asked for by name, shown as asked, and sent by the ID it was approved with", async () => {
    const { gate, queue, sent, ask } = await start();
    expect((await ask()).data).toMatchObject({ queued: true, actionId: 1 });
    const { description } = queue.submitted[0]!;
    expect(description.title).toBe("Upload site");
    const card = JSON.stringify(description);
    for (const shown of ["w-1 over v1", "https://v.test/workers/w-1/versions", "a.js"]) expect(card).toContain(shown);
    expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
    expect(sent).toEqual([{ url: "https://v.test/workers/w-1/versions", body: { main: "a.js", modules: [{ name: "a.js", content: "one" }] } }]);
  });

  it("is prepared once, and not sent once what it was prepared from has changed", async () => {
    const prepare = vi.fn(upload.prepare);
    const { gate, sent, world, ask } = await start({ prepare });
    await ask();
    world.live = "v2";
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ retryable: false, message: expect.stringContaining("has changed since") });
    expect([prepare.mock.calls.length, sent.length]).toEqual([1, 0]);
  });

  it("is the same change again only for the same request, files and state", async () => {
    const { world, ask } = await start();
    await ask();
    expect((await ask()).data).toMatchObject({ actionId: 1, repeated: true });
    expect((await ask("two")).data).toMatchObject({ actionId: 2, repeated: false });
    world.live = "v2";
    expect((await ask("two")).data).toMatchObject({ actionId: 3, repeated: false });
  });

  it("is not asked for twice while an earlier one, asked by name, may have happened", async () => {
    const lost = async (request: Request) => {
      if (request.method === "POST") throw new Error("lost");
      return Response.json({ id: "w-1", name: "site", live: "v1" });
    };
    const { gate, ask, why } = await start({}, { fetch: lost });
    await ask();
    expect((await gate.applyActions(MAIN, [1])).failed).toMatchObject({ outcomeUnknown: true });
    expect(await why()).toContain("may have happened");
    expect(await why("two")).toBe("");
  });

  it("is checked as it was asked, when queued, previewed and sent", async () => {
    const seen: string[] = [];
    const { gate, session, queue, ask } = await start({
      check: ({ path }: any) => { seen.push(path.id); return path.id === "site" ? undefined : { refuse: "no" }; },
      compare: async () => ({ comparison: [], subresources: [] }),
    });
    await ask();
    expect(await session.previewChange(queue.submitted[0]!.description.location!.anchor)).toMatchObject({ state: "waiting" });
    expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
    expect(new Set(seen)).toEqual(new Set(["site"]));
    expect(seen.length).toBeGreaterThanOrEqual(3);
  });

  it("is not asked for beside one from before the rule prepared, whose outcome is unknown", async () => {
    const storage = memoryStorage();
    const old = await start({ prepare: undefined }, { storage, fetch: async (request: Request) => {
      if (request.method === "POST") throw new Error("lost");
      return Response.json({ id: "w-1", name: "site", live: "v1" });
    } });
    await old.ask("one", "w-1");
    await old.gate.applyActions(MAIN, [1]);
    expect(await (await start({}, { storage })).why()).toContain("may have happened");
  });

  it("reports what it read before it answers, a refusal included", async () => {
    const { queue, world, ask, why } = await start();
    await ask();
    expect(queue.observations.map(({ subresources }) => subresources)).toEqual([["account/a", "worker/w-1"]]);
    world.live = "locked";
    expect(await why("two")).toContain("site is locked");
    expect(queue.observations.at(-1)!.subresources).toEqual(["account/a", "worker/w-1"]);
    queue.refuseObservations = true;
    expect(await why("two")).not.toContain("locked");
    world.live = "v1";
    expect(await why("two")).not.toBe("");
    expect(queue.submitted.length).toBe(1);
  });

  it("queues nothing when a read cannot be reported or did not answer, also where the hook hides it", async () => {
    const hidden = (path: string) => async (input: any, read: any) => { await read(path).catch(() => {}); return upload.prepare(input, read); };
    for (const rule of [{ prepare: hidden("/secrets/x") }, { prepare: hidden("//elsewhere.test/") }]) {
      const { queue, why } = await start(rule);
      expect(await why()).not.toBe("");
      expect(queue.submitted).toEqual([]);
    }
    const { queue, why } = await start({ prepare: hidden("/workers/down") }, { fetch: async ({ url }: Request) =>
      url.endsWith("/down") ? new Response(null, { status: 500 }) : Response.json({ id: "w-1", name: "site", live: "v1" }) });
    expect(await why()).not.toBe("");
    expect(queue.submitted).toEqual([]);
    // An item that is not there is an answer.
    expect(await (await start({ prepare: hidden("/workers/new") })).why()).toBe("");
  });

  it("is held to the policy like a caller's request", async () => {
    for (const input of [{ path: { id: "a/b" } }, { path: {} }, { body: { main: 1 } }, { query: { x: "1" } }]) {
      const { queue, why } = await start({ prepare: async () => ({ input, state: "v1" }) });
      expect(await why(), JSON.stringify(input)).not.toBe("");
      expect(queue.submitted).toEqual([]);
    }
  });

  it("cannot leave the item the connection is limited to", async () => {
    const bound = { bind: ["worker"], reads: { "GET /workers/{id}": { title: "W", subresources: "everyRead", bind: { worker: "response:id" } } } };
    const rule = { bind: { worker: { read: "GET /workers/{id}", from: "response:id" } } };
    for (const [to, sent] of [["w-1", true], ["w-2", false]] as const) {
      const { policy, compiled, problems } = build({ ...rule, prepare: async () => ({ input: { path: { id: to } }, state: "v" }), state: async () => "v" }, bound);
      expect(problems).toEqual([]);
      const queue = new FakeQueue();
      const gate = createHttpGate({
        policy, routes: compiled.routes, binding: { account: "a", worker: "w-1" }, storage: memoryStorage(), vendorId: "v",
        connect: async () => ({ generation: "1", headers: {}, secrets: [] }),
        fetch: async ({ url }: Request) => Response.json({ id: url.endsWith("w-2") ? "w-2" : "w-1" }),
      });
      const asked = (await gate.open(queue.stub())).request({ route, path: { id: "site" }, body: { main: "a.js" }, files: [file("one")] });
      expect(await asked.then(() => true, () => false)).toBe(sent);
      expect(queue.submitted.length).toBe(sent ? 1 : 0);
    }
  });
});

describe("what `prepare` looks up", () => {
  const looking = (asked: string) => ({ prepare: async (_: unknown, read: any) => {
    await read(asked);
    return { input: { path: { id: "W-1" } }, state: "v" };
  }, state: async () => "v" });
  const open = async (rule: object, read: object, binding: object = { account: "a", worker: "W-1" }) => {
    const { policy, compiled, problems } = build(rule, {
      bind: ["worker"], reads: { "GET /workers/{id}": { title: "W", subresources: [{ worker: "response:id" }], bind: { worker: "response:id" }, ...read } },
    });
    expect(problems).toEqual([]);
    const queue = new FakeQueue();
    const asked: string[] = [];
    const gate = createHttpGate({
      policy, routes: compiled.routes, binding: binding as any, storage: memoryStorage(), vendorId: "V",
      connect: async () => ({ generation: "1", headers: {}, secrets: [] }),
      fetch: async ({ url }: Request) => {
        asked.push(url.slice("https://v.test".length));
        return Response.json({ id: url.includes("W-2") ? "W-2" : "W-1", name: "site", live: "v" });
      },
    });
    const session = await gate.open(queue.stub());
    const why = () => session.request({ route, path: { id: "W-1" }, body: { main: "a.js" }, files: [file("one")] } as any).then(() => "", (error: Error) => error.message);
    return { why, queue, asked };
  };
  const holds = { bind: { worker: "path:id" } };

  it("is another connection's when its own rule says so, though the change is not", async () => {
    const ours = await open({ ...looking("/workers/W-1"), ...holds }, {});
    expect(await ours.why()).toBe("");
    const theirs = await open({ ...looking("/workers/W-2"), ...holds }, {});
    expect(await theirs.why()).not.toBe("");
    expect(theirs.queue.submitted).toEqual([]);
    expect(JSON.stringify(theirs.queue.observations)).not.toContain("W-2");
  });

  it("is not asked for when its path names another connection's", async () => {
    const { why, asked } = await open({ ...looking("/workers/W-2"), ...holds }, { bind: { worker: "path:id" } });
    expect(await why()).not.toBe("");
    expect(asked).toEqual([]);
  });

  it("is refused by the check of its own rule", async () => {
    const check = async ({ path }: any) => (path.id === "W-1" ? { refuse: "secret reason" } : undefined);
    const { why, queue } = await open({ ...looking("/workers/W-1"), ...holds }, { check });
    expect(await why()).not.toMatch(/^$|secret/);
    expect(queue.submitted).toEqual([]);
  });

  it("is asked as its own rule asks it", async () => {
    const api = structuredClone(paths) as any;
    api["/workers/{id}"].get.parameters.push({ name: "deleted", in: "query", schema: text });
    const { policy } = build(looking("/workers/W-1"), { reads: { "GET /workers/{id}": { title: "W", subresources: [{ worker: "response:id", deleted: "query:deleted" }], fixedQuery: { deleted: "no" } } } });
    const asked: string[] = [];
    const { ask, queue } = await start({}, {
      policy, routes: compile({ openapi: "3.0.0", paths: api }, policy, "").routes,
      fetch: async ({ url }: Request) => { asked.push(url); return Response.json({ id: "W-1", name: "site", live: "v" }); },
    });
    await ask("one", "W-1");
    expect(asked).toEqual(["https://v.test/workers/W-1?deleted=no"]);
    expect(JSON.stringify(queue.observations)).toContain("deleted/no");
  });

  it("is reported though it was begun as the last wait for others ended", async () => {
    const prepare = async (_: unknown, read: any) => {
      // Each is begun once the one before it is done, and nobody waits for any.
      const next = (left: number): void => { void read("/workers/site").then(() => left > 0 && next(left - 1), () => {}); };
      next(200);
      return { input: { path: { id: "W-1" } }, state: "v1" };
    };
    let asked = 0, done = 0;
    const { ask, queue } = await start({ prepare, state: async () => "v1" }, { fetch: async () => {
      asked++;
      await new Promise<void>(resolve => { setTimeout(resolve, 1); });
      done++;
      return Response.json({ id: "W-1", name: "site", live: "v1" });
    } });
    const left: number[] = [];
    const record = queue.observations.push.bind(queue.observations);
    queue.observations.push = (...given) => { left.push(asked - done); return record(...given); };
    await ask();
    // One still under way when they are reported is reported by nobody.
    expect(left).toEqual([0]);
  });
});

it("is not queued once a pinned name leads elsewhere by the time `prepare` is done", async () => {
  for (const moves of [false, true]) {
    let owner = "7";
    const { policy, compiled, problems } = build({
      prepare: async () => { if (moves) owner = "8"; return { input: { path: { id: "W-1" } }, state: "v1" }; }, state: async () => "v1", unbound: { worker: "The pin holds the name to its ID" },
    }, { bind: ["worker"], pin: { workerId: { read: "GET /workers/{worker}", from: "response:id" } },
      reads: { "GET /workers/{worker}": { title: "Worker", subresources: [{ worker: "response:id" }] } } }, PINNED);
    expect(problems).toEqual([]);
    const queue = new FakeQueue();
    const gate = createHttpGate({ policy, routes: compiled.routes, binding: { account: "a", worker: "site", workerId: "7" }, storage: memoryStorage(), vendorId: "v",
      connect: async () => ({ generation: "1", headers: {}, secrets: [] }), fetch: async () => Response.json({ id: owner, name: "site", live: "v1" }) });
    const asked = (await gate.open(queue.stub())).request({ route, path: { id: "W-1" }, body: { main: "a.js" }, files: [file("one")] });
    expect(await asked.then(() => "queued", (error: Error) => error.message)).toMatch(moves ? /no such/ : /^queued$/);
    expect(queue.submitted).toHaveLength(moves ? 0 : 1);
  }
});

it("is asked for again once its rule prepares it, though what it relies on is the same", async () => {
  const storage = memoryStorage();
  const old = await start({ prepare: undefined }, { storage });
  await old.ask("one", "w-1");
  const now = await start({ prepare: async () => ({ refuse: "no" }) }, { storage });
  expect((await now.gate.applyActions(MAIN, [1])).failed).toMatchObject({ retryable: false, message: expect.stringContaining("rules for it have changed") });
  expect(now.sent).toEqual([]);
});

const plain = { prepare: undefined, state: undefined };

describe("what `prepare` and `encode` made", () => {
  const bodyOf = (request: any) => JSON.parse(request.description.fields.find((field: any) => field.label === "Request body").value);
  const bytes = (count: number) => [{ field: "files", name: "a.js", type: "text/javascript", bytes: new Uint8Array(count) }];

  it("cannot rest on what a read hides, which would look the same whatever became of it", async () => {
    const seen: unknown[] = [];
    const onError = vi.fn();
    for (const [redact, path] of [["name", "input"], ["live", "input"], ["name", "state"]] as const) {
      const { why, queue, ask } = await start({
        prepare: async (_: any, read: any) => {
          const live = await read("/workers/w-1");
          seen.push(live.name);
          return { input: { path: { id: "w-1" }, ...(path === "input" && { body: { main: live.name } }) }, state: { found: [path === "state" ? live.name : "v1"] } };
        },
        state: async () => ({ found: ["v1"] }),
      }, { onError }, { redact: [redact] });
      if (redact === "live") { await ask(); expect(queue.submitted.length).toBe(1); continue; }
      expect(await why()).toContain("could not be checked");
      expect(queue.submitted).toEqual([]);
    }
    expect(seen).toEqual(["[hidden]", "site", "[hidden]"]);
  });

  it("shares and counts what the reads of waiting changes ask of the binding", async () => {
    const asked: string[] = [];
    const linked = structuredClone(paths) as any;
    linked["/owners/{id}"] = { get: { parameters: [id], ...answers({ id: text }) } };
    linked["/names"] = { get: answers({ text }) };
    const { policy, compiled } = build({ state: async (_: any, read: any) => (await read("/workers/w-1")).live, overlay: { "GET /names": (live: any) => ({ ...live, text: "waiting" }) } }, { bind: ["owner"], reads: {
      "GET /workers/{id}": { title: "Worker", subresources: [{ worker: "response:id" }], bind: { owner: { read: "GET /owners/{id}", from: "response:id" } } },
      "GET /owners/{id}": { title: "Owner", subresources: "everyRead", bind: { owner: "response:id" } },
      "GET /names": { title: "Names", subresources: "everyRead", unbound: { owner: "for a test" } },
    } }, linked);
    (policy.writes as any)[route].unbound = { owner: "for a test" };
    const gate = createHttpGate({
      policy, routes: compiled.routes, binding: { account: "a", owner: "7" }, storage: memoryStorage(), vendorId: "v",
      connect: async () => ({ generation: "1", headers: {}, secrets: [] }),
      fetch: async request => {
        asked.push(new URL(request.url).pathname);
        return Response.json(request.url.includes("/owners/") ? { id: "7" } : request.url.endsWith("/names") ? { text: "live" } : { id: "w-1", name: "site", live: "v1" });
      },
    });
    const session = await gate.open(new FakeQueue().stub());
    for (const main of ["1", "2", "3", "4"]) await session.request({ route, path: { id: "w-1" }, body: { main }, files: [file("one")] });
    asked.length = 0;
    expect((await session.request({ route: "GET /names" })).data).toEqual({ text: "waiting" });
    expect(asked.toSorted()).toEqual(["/names", "/owners/w-1", "/workers/w-1"]);
  });

  it("is checked again by reads with the query that its rule sends", async () => {
    const urls: string[] = [];
    const queried = structuredClone(paths) as any;
    queried["/workers/{id}"].get.parameters.push({ name: "view", in: "query", schema: { type: "string" } });
    queried["/names"] = { get: answers({ id: text, live: text }) };
    const { policy, compiled } = build({
      overlay: { "GET /names": (names: any) => ({ ...names, live: "waiting" }) }, compare: async () => ({ comparison: [], subresources: [] }),
    }, { reads: {
      "GET /workers/{id}": { title: "Worker", subresources: [{ worker: "response:id" }], fixedQuery: { view: "live" } },
      "GET /names": { title: "Names", subresources: "everyRead" },
    } }, queried);
    const queue = new FakeQueue();
    const gate = createHttpGate({
      policy, routes: compiled.routes, binding: { account: "a" }, storage: memoryStorage(), vendorId: "v",
      connect: async () => ({ generation: "1", headers: {}, secrets: [] }),
      fetch: async request => {
        const url = new URL(request.url);
        if (url.pathname === "/names") return Response.json({ id: "n", live: "v1" });
        if (request.method === "GET") urls.push(url.search);
        return Response.json({ id: "w-1", name: "site", live: url.search ? "v1" : "another view" });
      },
    });
    const session = await gate.open(queue.stub());
    await session.request({ route, path: { id: "w-1" }, body: { main: "a.js" }, files: [file("one")] } as any);
    expect((await session.request({ route: "GET /names" } as any)).data).toMatchObject({ live: "waiting" });
    expect(await session.previewChange(queue.submitted[0]!.description.location!.anchor!)).toMatchObject({ state: "waiting", stale: false });
    expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
    expect(new Set(urls)).toEqual(new Set(["?view=live"]));
  });

  it("quotes nothing of an item that left the binding while it was read", async () => {
    let owner = "7", moves = true;
    const linked = structuredClone(paths) as any;
    linked["/owners/{id}"] = { get: { parameters: [id], ...answers({ id: text }) } };
    const { policy, compiled } = build({
      prepare: async (_: any, read: any) => ({ refuse: `${(await read("/workers/w-1")).name} is locked` }), unbound: { owner: "for a test" },
    }, { bind: ["owner"], reads: {
      "GET /workers/{id}": { title: "Worker", subresources: [{ worker: "response:id" }], bind: { owner: { read: "GET /owners/{id}", from: "response:id" } } },
      "GET /owners/{id}": { title: "Owner", subresources: "everyRead", unbound: { owner: "for a test" } },
    } }, linked);
    const gate = createHttpGate({
      policy, routes: compiled.routes, binding: { account: "a", owner: "7" }, storage: memoryStorage(), vendorId: "v",
      connect: async () => ({ generation: "1", headers: {}, secrets: [] }),
      fetch: async request => {
        if (request.url.includes("/owners/")) return Response.json({ id: owner });
        if (moves) owner = "8";
        return Response.json({ id: "w-1", name: "site", live: "v1" });
      },
    });
    const session = await gate.open(new FakeQueue().stub());
    const why = () => session.request({ route, path: { id: "w-1" }, body: { main: "a.js" }, files: [file("one")] } as any).then(() => "", (error: Error) => error.message);
    expect(await why()).not.toContain("site");
    [owner, moves] = ["7", false];
    expect(await why()).toContain("site is locked");
  });

  it("is what the binding and the verdict are held to, when asked, shown and sent", async () => {
    let main = "mine", alone = true;
    const seen: unknown[] = [];
    const rule = {
      ...plain, bind: { main: "body:main" }, encode: (_: any, files: any[]) => ({ main, modules: files.map(one => ({ name: one.name, content: new TextDecoder().decode(one.bytes) })) }),
      autoApprovable: ({ body }: any) => { seen.push(body.modules[0].content); return alone; },
    };
    const storage = memoryStorage();
    const { ask, why, gate, queue, sent } = await start(rule, { storage, binding: { account: "a", main: "mine" } }, { bind: ["main"], reads: {
      "GET /workers/{id}": { title: "Worker", subresources: [{ worker: "response:id" }], unbound: { main: "for a test" } },
    } });
    await ask("one", "w-1");
    expect(queue.submitted[0]!.description.autoApprovable).toBe(true);
    expect(bodyOf(queue.submitted[0]).main).toBe("mine");
    expect(await gate.applyActions(MAIN, [1])).toEqual({ applied: [1] });
    expect(seen.length).toBeGreaterThan(1);
    expect(new Set(seen)).toEqual(new Set(["one"]));
    main = "another's";
    expect(await why("two", "w-1")).toContain("main");
    expect([queue.submitted.length, sent.length]).toEqual([1, 1]);
    [main, alone] = ["mine", true];
    await ask("three", "w-1");
    alone = false;
    // Asked for again it is not the one that waits, which its rule now refuses.
    expect(await why("three", "w-1")).toContain("rules for it have changed since");
  });

  it("is refused by size before `encode` sees any file", async () => {
    const encode = vi.fn(() => ({ main: "a", modules: [{ name: "a", content: "a" }] }));
    const { session } = await start({ ...plain, encode }, { limits: { maxBodyBytes: 100 } });
    const ask = (count: number) => session.request({ route, path: { id: "w-1" }, body: { main: "a.js" }, files: bytes(count) } as any);
    await expect(ask(101)).rejects.toThrow("at most 100 bytes");
    expect(encode).not.toHaveBeenCalled();
    expect((await ask(100)).status).toBe(202);
  });

  it.each<[string, () => unknown]>([
    ["a promise", async () => { throw new Error("late"); }],
    ["promises inside", () => ({ main: Promise.reject(new Error("late")), modules: [{ name: Promise.reject(new Error("late")) }] })],
  ])("is refused where `encode` answers with %s, whose failure stops nothing else", async (_, encode) => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    try {
      const { why } = await start({ ...plain, encode });
      expect(await why()).toContain("could not be written for the API");
      await new Promise(resolve => { setTimeout(resolve, 5); });
      expect(unhandled).not.toHaveBeenCalled();
    } finally { process.off("unhandledRejection", unhandled); }
  });

  it("is not said to wait already where what waits is from before `prepare`", async () => {
    const storage = memoryStorage();
    await (await start({ ...plain }, { storage })).ask("one", "w-1");
    const now = await start({ prepare: async () => ({ input: {} }), state: undefined }, { storage });
    expect(await now.why("one", "w-1")).toContain("waiting as action 1, but this gatekeeper's rules for it have changed since");
    expect(now.queue.submitted).toEqual([]);
  });
});

describe("an encoded body", () => {
  it("is checked as it is sent, and keeps the files out of the record", async () => {
    const { gate, ask, why } = await start(plain);
    expect(await why("one", "site", { files: [] })).not.toBe("");
    expect(await why("one", "site", { files: [file("one", "../a.js")] })).toContain("plain file name");
    expect(await why("one", "site", { files: Array.from({ length: 21 }, (_, i) => file("x", `${i}.js`)) })).toContain("at most 20 files");
    expect(await why("x".repeat(6 * 1024 * 1024))).toContain("bytes");
    await ask("a file's own words");
    expect(JSON.stringify(gate.journal.get(1))).not.toContain("own words");
  });

  it("is asked for again when a release encodes it differently", async () => {
    const storage = memoryStorage();
    const old = await start(plain, { storage });
    await old.ask();
    const now = await start({ ...plain, encode: (body: any, files: any[]) => ({ ...upload.encode(body, files), main: "b.js" }) }, { storage });
    expect((await now.gate.applyActions(MAIN, [1])).failed)
      .toMatchObject({ retryable: false, message: expect.stringContaining("what it would send has changed") });
    expect(now.sent).toEqual([]);
    const same = await start(plain, { storage });
    await same.ask();
    expect(await same.gate.applyActions(MAIN, [2])).toEqual({ applied: [2] });
  });

  it("is shown as it is sent, with a file's contents named", async () => {
    const body = (queue: FakeQueue) => {
      const { fields, descriptionIsComplete } = queue.submitted[0]!.description;
      return [JSON.parse((fields!.find(({ label }) => label === "Request body") as any).value), descriptionIsComplete];
    };
    const encode = (made: any, files: any[]) => ({ main: "changed.js", modules: files.flatMap(({ name, bytes }) => [
      { name, content: new TextDecoder().decode(bytes) }, { name: "base64", content: btoa(new TextDecoder().decode(bytes)) }, { name: "extra", content: `added to ${made.main}` },
    ]) });
    const { ask, queue } = await start({ ...plain, encode });
    await ask("a file's words");
    const named = '[contents of file "files": a.js]';
    expect(body(queue)).toEqual([{ main: "changed.js", modules: [{ name: "a.js", content: named }, { name: "base64", content: named }, { name: "extra", content: "added to a.js" }] }, true]);

    // One that a caller wrote would pass for a file's contents.
    const forged = await start({ ...plain, encode: (_: any, files: any[]) => ({ main: named, modules: [{ name: "a.js", content: new TextDecoder().decode(files[0].bytes) }] }) });
    await forged.ask("words");
    expect(body(forged.queue)[0]).toEqual({ main: named, modules: [{ name: "a.js", content: "words" }] });

    // The caller of a form of nothing but files gives no body.
    const alone = await start({ ...plain, encode: (_: any, files: any[]) => ({ main: "a.js", modules: [{ name: "a.js", content: new TextDecoder().decode(files[0].bytes) }] }) });
    await alone.session.request({ route, path: { id: "W-1" }, files: [file("words")] });
    expect(body(alone.queue)).toEqual([{ main: "a.js", modules: [{ name: "a.js", content: named }] }, true]);

    // "prod" is also three bytes in Base64, and hidden it would be nowhere on the card.
    const short = await start({ ...plain, encode: (made: any, files: any[]) => ({ main: made.main, modules: files.map(({ name, bytes }) => ({ name, content: btoa(String.fromCharCode(...bytes)) })) }) });
    const upload = async (name: string, bytes: Uint8Array) => short.session.request({ route, path: { id: "W-1" }, body: { main: "prod" }, files: [{ field: "files", name, type: "application/octet-stream", bytes }] });
    await upload("a.bin", Uint8Array.from(atob("prod"), one => one.charCodeAt(0)));
    expect(body(short.queue)[0]).toEqual({ main: "prod", modules: [{ name: "a.bin", content: "prod" }] });
    await upload("b.bin", new Uint8Array(200).fill(255));
    expect(JSON.stringify(short.queue.submitted[1]!.description)).toContain('contents of file \\\\\\"files\\\\\\": b.bin');

    const long = await start({ ...plain, encode: (_: any, files: any[]) => ({ main: "x".repeat(200_000), modules: [{ name: "a.js", content: new TextDecoder().decode(files[0].bytes) }] }) });
    await long.ask();
    expect(long.queue.submitted[0]!.description.descriptionIsComplete).not.toBe(true);
  });

  it("is refused where it holds what JSON would change", async () => {
    const loose = structuredClone(paths) as any;
    loose["/workers/{id}/versions"].post.requestBody.content["application/json"].schema = { type: "object" };
    for (const encode of [async () => ({ main: "a" }), () => ({ main: NaN })]) {
      const { policy } = build({ ...plain, encode });
      const { why } = await start({ ...plain, encode }, { policy, routes: compile({ openapi: "3.0.0", paths: loose }, policy, "").routes });
      expect(await why()).toContain("could not be written");
    }
  });

  it("is refused where encode throws or gives no JSON", async () => {
    for (const encode of [() => { throw new Error("s3cret"); }, () => undefined]) {
      expect(await (await start({ ...plain, encode })).why()).toContain("could not be written");
    }
  });

  it("is the only way to give a JSON route files", async () => {
    const { session } = await start({ ...plain, encode: undefined });
    await expect(session.request({ route, path: { id: "w" }, body: { main: "a", modules: [{ name: "a", content: "" }] }, files: [file("x")] })).rejects.toThrow();
  });
});

describe("what a hook does wrong", () => {
  const live = { id: "w-1", name: "site", live: "v1" };
  const JSON_ONLY = { prepare: undefined, state: undefined };
  const body = { main: "a.js", modules: [{ name: "a", content: "" }] };

  it("reports every read of a loop that it does not wait for, the last one included", async () => {
    const asked: string[] = [];
    const loop = { prepare: async ({ path }: any, read: any) => {
      void (async () => { for (let n = 0; ; n++) await read(`/workers/n${n}`); })().catch(() => {});
      return upload.prepare({ path }, read);
    } };
    const { queue, why } = await start(loop, { fetch: async ({ url }: Request) => {
      const id = url.split("/").at(-1)!;
      if (/^n\d+$/.test(id)) asked.push(`worker/${id}`);
      // Slower than what is left to do, so one begun last is still under way.
      await new Promise(done => setTimeout(done, 2));
      return Response.json({ ...live, id });
    } });
    expect(await why()).toBe("");
    await new Promise(done => setTimeout(done, 10));
    expect(asked.length).toBeGreaterThan(1);
    expect(queue.observations[0]!.subresources).toEqual(expect.arrayContaining(asked));
  });

  it("reports a read the hook did not wait for, and queues nothing when it fails", async () => {
    const slow = { prepare: async ({ path }: any, read: any) => { void read("/workers/slow").catch(() => {}); return upload.prepare({ path }, read); } };
    for (const status of [200, 500]) {
      const { queue, why } = await start(slow, { fetch: async ({ url }: Request) => {
        if (!url.endsWith("/slow")) return Response.json(live);
        await new Promise(done => setTimeout(done, 10));
        return Response.json({ id: "slow" }, { status });
      } });
      expect(await why() === "").toBe(status === 200);
      expect(queue.submitted.length).toBe(status === 200 ? 1 : 0);
      if (status === 200) expect(queue.observations[0]!.subresources).toContain("worker/slow");
    }
  });

  it("says nothing of what it read to a workspace that may not see it", async () => {
    const made = (change: (live: any) => object) => ({ encode: undefined, prepare: async (_: any, read: any) => ({ input: { body: change(await read("/workers/site")) }, state: "v1" }) });
    for (const rule of [made(({ name }) => ({ ...body, [name]: NaN })), { encode: undefined, prepare: async (_: any, read: any) => { throw new Error((await read("/workers/site")).name); } }]) {
      const { queue, ask } = await start(rule);
      queue.refuseObservations = true;
      const why = await ask("", "x", { files: undefined, body }).then(() => "", (error: Error) => error.message);
      expect(why).not.toBe("");
      expect(why).not.toContain("site");
      queue.refuseObservations = false;
      await ask("", "x", { files: undefined, body }).catch(() => {});
      expect(queue.observations.map(({ subresources }) => subresources)).toEqual([["account/a", "worker/w-1"]]);
    }
  });

  it("cannot change the files, or send more of one than the card shows", async () => {
    const encode = ({ main }: any, files: any[]) => ({ main, modules: files.map(({ bytes, field, type, size, digest, ...rest }) => {
      const content = new TextDecoder().decode(bytes);
      bytes.fill(48);
      return { content, ...rest };
    }) });
    const { gate, session, sent, ask } = await start({ ...JSON_ONLY, encode });
    await ask("one");
    expect((await ask("two")).data).toMatchObject({ actionId: 2, repeated: false });
    await session.request({ route, path: { id: "x" }, body: { main: "a.js" }, files: [{ ...file("one"), content: "HIDDEN" } as never] });
    expect(await gate.applyActions(MAIN, [1, 2, 3])).toEqual({ applied: [1, 2, 3] });
    expect(sent.map(({ body }: any) => body.modules[0].content)).toEqual(["one", "two", "one"]);
  });

  it("holds the files to the size limit, also where encode leaves them out", async () => {
    const { why } = await start({ ...JSON_ONLY, encode: ({ main }: any, files: any[]) => ({ main, modules: files.map(({ name }) => ({ name, content: "" })) }) });
    expect(await why("", "x", { files: ["a", "b"].map(name => file("x".repeat(3 * 1024 * 1024), name)) })).toContain("bytes");
  });
});

describe("the same request", () => {
  const lost = async (request: Request) => {
    if (request.method === "POST") throw new Error("lost");
    return Response.json({ id: "w-1", name: "site", live: "v1" });
  };

  it("is found under another name, waiting or in doubt", async () => {
    const { gate, ask, why } = await start({}, { fetch: lost });
    await ask("one", "site");
    expect((await ask("one", "w-1")).data).toMatchObject({ actionId: 1, repeated: true });
    await gate.applyActions(MAIN, [1]);
    expect(await why("one", "w-1")).toContain("may have happened");
  });

  it.each([[{}, {}], [{ encode: undefined, unsent: { note: "Why" }, check: () => undefined }, { files: undefined }]])(
    "is in doubt by what was asked, when its name leads elsewhere by now (%#)", async (rule, more) => {
      let id = "w-1";
      const { gate, ask, why } = await start(rule, { fetch: async (request: Request) => {
        if (request.method === "POST") throw new Error("lost");
        return Response.json({ id, name: "site", live: "v1" });
      } });
      const body = (note: string) => ("files" in more ? { ...more, body: { main: "m", modules: [{ name: "a", content: "" }], note } } : {});
      await ask("one", "site", body("a"));
      await gate.applyActions(MAIN, [1]);
      id = "w-2";
      expect(await why("one", "site", body("b"))).toContain("may have happened");
    });

  it("is in doubt whatever a field that is only checked says", async () => {
    const { gate, session } = await start({ encode: undefined, unsent: { note: "Why" }, check: () => undefined }, { fetch: lost });
    const ask = (note: string) => session.request({ route, path: { id: "site" }, body: { main: "m", modules: [{ name: "a", content: "" }], note } });
    await ask("a");
    await gate.applyActions(MAIN, [1]);
    await expect(ask("b")).rejects.toThrow("may have happened");
  });
});

it("takes a name where the API has a number, once the description allows both", async () => {
  const api = (schema: object) => {
    const made = structuredClone(paths) as any;
    made["/workers/{id}/versions"].post.parameters = [{ ...id, schema }];
    return compile({ openapi: "3.1.0", paths: made }, build().policy, "").routes;
  };
  const prepare = async () => ({ input: { path: { id: "7" } }, state: "v" });
  for (const [schema, sent] of [[{ type: "integer" }, 0], [{ anyOf: [{ type: "integer" }, text] }, 1]] as const) {
    const { why, queue } = await start({ prepare, state: async () => "v" }, { routes: api(schema) });
    await why();
    expect(queue.submitted.length).toBe(sent);
  }
});

describe("a prepared form", () => {
  it("may be some bytes longer than it came", async () => {
    const api = structuredClone(paths) as any;
    api["/workers/{id}/versions"].post.requestBody.content = { "multipart/form-data": { schema: { type: "object", required: ["main"], properties: { main: text } } } };
    const { policy } = build({ encode: undefined });
    const { session, queue } = await start({ encode: undefined }, { limits: { maxBodyBytes: 200 }, routes: compile({ openapi: "3.0.0", paths: api }, policy, "").routes });
    const wrap = (value: string) => `--b\r\nContent-Disposition: form-data; name="main"\r\n\r\n${value}\r\n--b--\r\n`;
    const response = await session.fetch(new Request("https://v.test/workers/site/versions", {
      method: "POST", headers: { "content-type": "multipart/form-data; boundary=b" }, body: wrap("x".repeat(200 - wrap("").length)),
    }));
    expect([response.status, queue.submitted.length]).toEqual([202, 1]);
  });

  it("is held to the size limit for what `prepare` puts in it", async () => {
    const api = structuredClone(paths) as any;
    api["/workers/{id}/versions"].post.requestBody.content = { "multipart/form-data": { schema: { type: "object", required: ["main"], properties: { main: text } } } };
    for (const [length, status] of [[196, 202], [197, 413]] as const) {
      const rule = { encode: undefined, prepare: async () => ({ input: { path: { id: "W-1" }, body: { main: "x".repeat(length) } }, state: "v" }), state: async () => "v" };
      const { policy } = build(rule);
      const { session, queue } = await start(rule, { limits: { maxBodyBytes: 200 }, routes: compile({ openapi: "3.0.0", paths: api }, policy, "").routes });
      const form = new FormData();
      form.append("main", "a");
      const answer = await session.fetch(new Request("https://v.test/workers/site/versions", { method: "POST", body: form }));
      expect([answer.status, queue.submitted.length]).toEqual([status, status === 202 ? 1 : 0]);
    }
  });
});

describe("a change that an overlay shows", () => {
  it.each([[{}, false], [{ awaitDecision: true }, true]])("stops the turn only where the rule says so: %j", async (more, stops) => {
    const { queue, ask } = await start({ overlay: { "GET /workers/{id}": (live: any) => live }, ...more });
    await ask();
    expect(queue.submitted[0]!.description.awaitDecision ?? false).toBe(stops);
  });
});

describe("a card that shows what is live", () => {
  const card = (_: any, { state }: any) => ({ title: `Over ${state.slice(1)}` });
  const { policy, compiled } = build({ card, encode: undefined, bind: { worker: "path:id" } }, { bind: ["worker"], reads: { "GET /workers/{id}": { title: "W", subresources: "everyRead", bind: { worker: "path:id" } } } });
  for (const { name, run } of createGateSecurityTests({
    policy: { ...policy, writes: { [route]: { ...policy.writes![route]!, prepare: async ({ path }: any, read: any) => ({ input: { path }, state: (await read(`/workers/${path.id}`)).live }), state: async ({ path }: any, read: any) => (await read(`/workers/${path.id}`)).live } as never } },
    routes: compiled.routes, testing: compiled.testing, binding: { account: "a", worker: "w-1" },
    samples: { [route]: { body: { main: "a.js", modules: [{ name: "a", content: "" }] } } },
    respond: (path, changed) => (path.startsWith("/workers/") ? { id: "w-1", name: "site", live: changed ? "v2" : "v1" } : undefined),
  })) it(name, run);
});

describe("a custom action", () => {
  const act = (rule: object) => start(rule, { actions: { go: {
    kind: { tag: "go", label: "Go" }, autoApprovable: false, delivery: "await-decision",
    describe: () => ({ title: "T", description: "", implementsRevert: false }),
    apply: async (_: unknown, gate: any) => { await gate.request({ route, path: { id: "site" }, body: { main: "a.js" }, files: [file("one")] }); },
  } } as never });

  it("sends what encode wrote once, and nothing a route would prepare", async () => {
    let calls = 0;
    const { gate, session, sent } = await act({ prepare: undefined, state: undefined, encode: (body: any, files: any[]) => { calls++; return upload.encode(body, files); } });
    await session.submit(async () => ({ kind: "go", payload: {} }) as never);
    expect((await gate.applyActions(MAIN, [1])).applied).toEqual([1]);
    expect([calls, (sent[0]!.body as any).modules]).toEqual([1, [{ name: "a.js", content: "one" }]]);
    const prepared = await act({});
    await prepared.session.submit(async () => ({ kind: "go", payload: {} }) as never);
    expect((await prepared.gate.applyActions(MAIN, [1])).failed?.message).toContain("prepares its request");
    expect(prepared.sent).toEqual([]);
  });
});

describe("the files of a waiting change", () => {
  it("are given to compare, whose details reach the page", async () => {
    const compare = async (_: unknown, read: any, _binding: unknown, files: any[]) => ({
      comparison: [], subresources: [],
      details: { was: (await read("/workers/w-1")).live, files: files.map(({ field, name, size, bytes }) => [field, name, size, new TextDecoder().decode(bytes)]) },
    });
    const { session, queue, ask } = await start({ compare });
    await ask();
    expect(await session.previewChange(queue.submitted[0]!.description.location!.anchor))
      .toMatchObject({ state: "waiting", details: { was: "v1", files: [["files", "a.js", 3, "one"]] } });
    queue.refuseObservations = true;
    expect(JSON.stringify(await session.previewChange(queue.submitted[0]!.description.location!.anchor))).not.toContain("v1");
  });

  it("carry whose data prepare put in the request into later reads and previews", async () => {
    const { gate, session, queue, ask } = await start({
      prepare: async ({ body }: any, read: any) => ({ input: { path: { id: "w-1" }, body: { main: (await read("/workers/private")).name + body.main } }, state: "v" }),
      state: async () => "v", compare: async () => ({ comparison: [], subresources: [] }),
      overlay: { "GET /workers/{id}": (live: any, { input }: any) => ({ ...live, live: input.body.main }) },
    }, { fetch: async ({ url }: Request) => Response.json({ id: url.split("/").at(-1), name: "secret", live: "v" }) });
    await ask();
    expect(gate.journal.get(1)).toBeDefined();
    expect(JSON.stringify((await session.request({ route: "GET /workers/{id}", path: { id: "w-1" } })).data)).toContain("secret");
    expect(queue.observations.at(-1)!.subresources).toContain("worker/private");
    await session.previewChange(queue.submitted[0]!.description.location!.anchor);
    expect(queue.observations.at(-1)!.subresources).toContain("worker/private");
  });

  it("can be read until it is settled", async () => {
    const { gate, ask, session } = await start();
    await ask();
    expect(await session.files(1)).toMatchObject([{ name: "a.js", bytes: new TextEncoder().encode("one") }]);
    await gate.applyActions(MAIN, [1]);
    expect(await session.files(1)).toEqual([]);
  });
});

describe("the compiler", () => {
  it.each([
    [{ state: undefined }, "state has to read that again"], [{ subresources: undefined }, "whose data that names"],
    [{ unsent: { note: "Why" }, check: (): undefined => undefined }, "both encode and unsent"],
    [{ bind: { main: "binding:main" }, check: (): undefined => undefined }, "leaves it to check"],
    [{ prepare: undefined, bind: { main: "binding:main" }, check: (): undefined => undefined }, "not what encode makes of it"], [{ subresources: [{ main: "body:main" }] }, "cannot name a body field"],
  ])("refuses %j", (rule, why) => { expect(build(rule).problems.join("\n")).toContain(why); });

  it("leaves a body field for the caller to give where `encode` writes what is sent", () => {
    const typed = (encode?: unknown): string => {
      const { policy, compiled } = build({ ...plain, encode, name: "workers.upload", bind: { main: "body:main" } }, { bind: ["main"] });
      return JSON.stringify(describeApi({ openapi: "3.0.0", info: { title: "V", version: "1" }, paths } as any, policy, compiled, "S"));
    };
    expect(typed(upload.encode)).not.toContain('"body:main"');
    expect(typed()).toContain('"body:main"');
  });

  it("refuses encode where the API takes no body", () => {
    const policy = { provider: "V", baseUrl: "https://v.test", everyRead: [{ account: "binding:account" }], reads: {}, writes: { "DELETE /a": { ...upload, prepare: undefined, subresources: [] } } } as unknown as AnyPolicy;
    const problems = (paths: object): string => lint(policy, compile({ openapi: "3.0.0", paths }, policy, "")).join("\n");
    expect(problems({ "/a": { delete: answers({}) } })).toContain("has encode");
  });

  it("takes the policy of these tests", () => { expect(build().problems).toEqual([]); });
});

describe("generated cases", () => {
  const form = structuredClone(paths) as any;
  form["/workers/{id}/versions"].post.requestBody.content = { "multipart/form-data": { schema: { type: "object", required: ["main"], properties: { main: text, file: { type: "string", format: "binary" } } } } };
  const respond = (path: string, changed: boolean) => (path.startsWith("/workers/") ? { id: "w-1", name: "site", live: changed ? "v2" : "v1" } : undefined);
  const compare = async ({ path }: any, read: any) => { await read(`/workers/${path.id}`); return { comparison: [], subresources: [] }; };
  // The change is held by its ID, and what it looks up by the name that ID has.
  const secret = ({ path }: any, read: any) => read(`/secrets/${path.id === "w-1" ? "site" : "other"}`);
  const named = { bind: { worker: "path:id" }, unbound: { name: "The ID holds it" }, state: secret,
    prepare: async (input: any, read: any) => ({ input: { path: { id: input.path.id } }, state: await secret(input, read) }) };
  describe("with lookups held by another limit", () => {
    const { policy } = build(named, { bind: ["worker", "name"], reads: {
      "GET /secrets/{id}": { title: "Secret", subresources: [{ secret: "response:id" }], bind: { name: "path:id" }, unbound: { worker: "Its name holds it" } },
    } });
    const compiled = compile({ openapi: "3.0.0", paths }, policy, "");
    it("compile", () => { expect(lint(policy, compiled)).toEqual([]); });
    for (const { name, run } of createGateSecurityTests({
      policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a", worker: "w-1", name: "site" },
      samples: { [route]: { path: { id: "w-1" }, body: { main: "a.js" }, files: [file("one")] }, "GET /secrets/{id}": { path: { id: "site" } } }, lookups: { [route]: ["secret/sample"] },
    })) it(name, run);
  });

  const shapes: [string, object, object, object][] = [
    ["prepare and encode", {}, paths, { respond }],
    ["a comparison", { compare }, paths, { respond }],
    ["an overlay", { overlay: { "GET /workers/{id}": (live: any) => ({ ...live, live: "waiting" }) } }, paths, { respond }],
    ["no answers of its own", {}, paths, {}],
    ["a file of no type", {}, paths, { respond, samples: { [route]: { path: { id: "site" }, body: { main: "a.js" }, files: [{ ...file("one"), type: "" }] } } }],
    ["the size of a file", { encode: ({ main }: any, files: any[]) => ({ main, modules: files.map(({ name, size }) => ({ name, content: `${size.toFixed()} bytes` })) }) }, paths, { respond }],
    ["a check of its files", { check: ({ body, files }: any) => (files.some(({ name }: any) => name === body.main) ? undefined : { refuse: "main is not one of the files" }),
      prepare: (input: any, read: any) => { if (input.files.length === 0) throw new Error("no files"); return upload.prepare(input, read); } }, paths, { respond }],
    ["a form", { encode: undefined }, form, { respond }],
  ];
  it("asks for whose data a lookup of `prepare` is, where the change does not name it", async () => {
    const { policy } = build(named, { bind: ["worker", "name"], reads: {
      "GET /secrets/{id}": { title: "Secret", subresources: [{ secret: "response:id" }], bind: { name: "path:id" }, unbound: { worker: "Its name holds it" } },
    } });
    const compiled = compile({ openapi: "3.0.0", paths }, policy, "");
    const at = (lookups?: Record<string, string[]>) => createGateSecurityTests({
      policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a", worker: "w-1", name: "site" }, lookups,
      samples: { [route]: { path: { id: "w-1" }, body: { main: "a.js" }, files: [file("one")] }, "GET /secrets/{id}": { path: { id: "site" } } },
    }).find(({ name }) => name.includes("what it was prepared from"))!.run();
    await at({ [route]: ["secret/sample"] });
    await expect(at()).rejects.toThrow("secret/sample");
  });

  describe.each(shapes)("with %s", (_, rule, api, options) => {
    const { policy } = build(rule);
    const compiled = compile({ openapi: "3.0.0", paths: api }, policy, "");
    it("compile", () => { expect(lint(policy, compiled)).toEqual([]); });
    for (const { name, run } of createGateSecurityTests({
      policy, routes: compiled.routes, testing: compiled.testing, binding: { account: "a" },
      samples: { [route]: { path: { id: "site" }, body: { main: "a.js" }, ...(api === paths && { files: [file("one")] }) } }, ...options,
    })) it(name, run);
  });
});
