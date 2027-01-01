// What a script's HTTP requests get, through a whole gate over a fake Cloudflare.
import { describe, expect, test } from "vitest";
import { ACCOUNT, API_WORKER, CODE, deploy, WORKERS, world } from "./gate-setup";

const TIMEFRAME = { from: 1798416195000, to: 1798419795000 };
/** A log search Cloudflare accepts, with `extra` on top. */
const search = (extra: object = {}) => ({
  queryId: "q", dry: true, view: "events", timeframe: TIMEFRAME, parameters: {}, ...extra,
});


/** Reads of one Worker. */
const ONE_WORKER_READS = [
  "/scripts/api/content/v2",
  "/scripts/api/deployments",
  "/scripts/api/deployments/{id}",
  "/scripts/api/schedules",
  "/scripts/api/script-settings",
  "/scripts/api/settings",
  "/scripts/api/subdomain",
  "/scripts/api/versions/{id}",
  "/workers/w1",
  "/workers/w1/versions",
  "/workers/w1/versions/latest",
  "/workers/w1/versions/{id}",
];

/** Whether anything reached Cloudflare for a request, other than who the Worker is. */
async function reaches(request: Request, binding?: typeof API_WORKER): Promise<boolean> {
  const w = world(undefined, binding);
  using session = await w.start().session();
  await session.fetch(request);
  return w.asked.some(({ path }) => !/^\/workers\/[^/]+$/.test(path));
}

test.each([
  "/scripts/a%2Fb/deployments",
  "/scripts/a%5Cb/deployments",
  "/scripts/a%252Fb/deployments",
  "/scripts/a%3Fb/deployments",
  "/scripts/a%23b/deployments",
  "/scripts/a%00/deployments",
  "/scripts/a%0A/deployments",
  "/scripts//deployments",
  "/scripts/api/",
  "/scripts/%ZZ/deployments",
  "/scripts/../../storage/kv/namespaces",
  "/scripts/api/tails",
  "/scripts/api/secrets/KEY",
  "/workers/api/previews/p/deployments/d?include=modules",
  "/observability/destinations",
  "/observability/issues/i/occurrences",
  "/scripts/api/deployments?include=modules",
])("refuses %s", async (path) => {
  expect(await reaches(new Request(`${WORKERS}${path}`))).toBe(false);
});

test.each([
  WORKERS.replace("https:", "http:"),
  WORKERS.replace(".com", ".com.evil.example"),
  WORKERS.replace(".com", ".com:8443"),
  WORKERS.replace(ACCOUNT, "fedcba9876543210fedcba9876543210"),
])("refuses to leave the account at %s", async (base) => {
  expect(await reaches(new Request(`${base}/scripts`))).toBe(false);
});

test("only GET and HEAD read, except for what searches the logs", async () => {
  expect(await reaches(new Request(`${WORKERS}/scripts`))).toBe(true);
  expect(await reaches(new Request(`${WORKERS}/scripts`, { method: "HEAD" }))).toBe(true);
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
    const body = method === "OPTIONS" ? undefined : "{}";
    expect(await reaches(new Request(`${WORKERS}/scripts/api`, { method, body })), method).toBe(false);
  }
  const query = (body: string) => new Request(`${WORKERS}/observability/telemetry/query`, { method: "POST", body });
  expect(await reaches(query(JSON.stringify(search())))).toBe(true);
  for (const body of ["", "null", "[]", "{}", '{"dry":"true"}', '{"dry":true,"dry":false}', "{"]) {
    expect(await reaches(query(body)), body).toBe(false);
  }
});

test.each([
  ["?force=true", {}],
  ["?bypass_deployment_checks=true", {}],
  ["", { force: true }],
  ["", { id: "d1" }],
])("a deployment cannot set %s %o", async (query, extra) => {
  const w = world();
  expect(await w.start().ask(deploy("v1", query, extra))).toMatch(/^Not sent/);
  expect(w.queue.submitted).toEqual([]);
  expect(w.asked).toEqual([]);
});

test("a one-Worker connection refuses log fields and values", async () => {
  for (const name of ["keys", "values"]) {
    const request = new Request(`${WORKERS}/observability/telemetry/${name}`, { method: "POST", body: "{}" });
    expect(await reaches(request, API_WORKER)).toBe(false);
  }
});

test.each(["GET", "HEAD"])("a Worker's files come as Cloudflare sent them, for %s", async (method) => {
  for (const binding of [undefined, API_WORKER]) {
    using session = await world(undefined, binding).start().session();
    const got = await session.fetch(new Request(`${WORKERS}/scripts/api/content/v2`, { method }));
    expect(got.headers.get("content-type")).toBe(CODE.type);
    const bytes = new Uint8Array(await got.arrayBuffer());
    expect(bytes).toEqual(method === "HEAD" ? new Uint8Array() : CODE.bytes);
  }
});

test("a Worker is withheld when another one it names has no ID to check access by", async () => {
  const w = world();
  w.worker = { id: "w1", name: "api", references: { workers: [{ name: "other-worker" }] } };
  using session = await w.start().session();
  const got = await session.fetch(new Request(`${WORKERS}/workers/api`));
  expect(got.status).toBe(502);
  expect(await got.text()).not.toContain("other-worker");
});

test.each(["GET", "HEAD"])("a Worker that only has assets is answered as having no code, for %s", async (method) => {
  for (const binding of [undefined, API_WORKER]) {
    const w = world(undefined, binding);
    w.noCode = true;
    using session = await w.start().session();
    const got = await session.fetch(new Request(`${WORKERS}/scripts/api/content/v2`, { method }));
    expect(got.status).toBe(204);
    expect(await got.text()).toBe("");
    expect(w.queue.observations).toHaveLength(1);
  }
});

test.each([200, 404])("no header of an HTTP %s answer passes on the token", async (status) => {
  const w = world();
  using session = await w.start().session();
  w.respond = () => Response.json({ result: [] }, { status, headers: { "retry-after": "the-token", ratelimit: "9" } });
  const got = await session.fetch(new Request(`${WORKERS}/scripts`));
  expect(got.status).toBe(status);
  expect(JSON.stringify([...got.headers])).not.toContain("the-token");
  expect(got.headers.get("ratelimit")).toBe("9");
});

test.each([200, 429])("a one-Worker connection is told when to retry, and no counts of requests (HTTP %s)", async (status) => {
  const quota = { ratelimit: '"default";r=7;t=60', "ratelimit-policy": '"default";q=1200;w=300' };
  const answered = async (binding?: typeof API_WORKER) => {
    const w = world(undefined, binding);
    using session = await w.start().session();
    w.respond = () =>
      w.asked.at(-1)!.path.includes("/deployments")
        ? Response.json({ result: { deployments: [] } }, { status, headers: { "retry-after": "5", ...quota } })
        : undefined;
    const { headers } = await session.fetch(new Request(`${WORKERS}/scripts/api/deployments`));
    return Object.fromEntries(["retry-after", ...Object.keys(quota)].map((name) => [name, headers.get(name)]));
  };
  expect(await answered(API_WORKER)).toEqual({ "retry-after": "5", ratelimit: null, "ratelimit-policy": null });
  expect(await answered()).toEqual({ "retry-after": "5", ...quota });
});

test.each([
  ["before it is sent", 0],
  ["while Cloudflare answers", 1],
  ["while the Workshop is asked", 1],
])("Stop ends a session's reads: %s", async (when, sent) => {
  const w = world();
  using session = await w.start().session();
  const read = () => session.fetch(new Request(`${WORKERS}/scripts`));
  w.respond = () => {
    if (when.includes("answers")) w.queue.stop();
    return Response.json({ success: true, errors: [], messages: [], result: ["the-answer"] });
  };
  if (when.includes("asked")) w.queue.authorizeObservation = async () => w.queue.stop();
  if (when.includes("before")) w.queue.stop();
  for (const answer of [await read(), await read()]) {
    expect(answer.status).toBe(422);
    const text = await answer.text();
    expect(text).toContain("this session has ended");
    expect(text).not.toContain("the-answer");
  }
  expect(w.asked).toHaveLength(sent);
});

test("a session that is closed is not watched any more", async () => {
  const w = world();
  const session = await w.start().session();
  expect(w.queue.watchers.size).toBe(1);
  session[Symbol.dispose]();
  expect(w.queue.watchers.size).toBe(0);
});

test("what Cloudflare is sent carries the token, and nothing about how it got there", async () => {
  const w = world();
  using session = await w.start().session();
  await session.fetch(new Request(`${WORKERS}/scripts/api/deployments`, { headers: { cookie: "a", "x-mine": "b" } }));
  for (const { headers } of w.asked) {
    expect(Object.fromEntries(headers)).toEqual({ accept: "application/json, */*;q=0.1", authorization: "Bearer the-token" });
  }
});

test.each([
  ["base64", btoa("the-token")],
  ["JSON escapes", "\\u0074he-token"],
])("a credential that Cloudflare echoes in %s is taken out of what it answers", async (_, echo) => {
  const w = world();
  using open = await w.start().session();
  for (const [status, path] of [[400, "/scripts"], [200, "/scripts/api/content/v2"]] as const) {
    w.respond = () => new Response(`{"errors":[{"code":1,"message":"${echo}"}]}`, { status });
    const text = await (await open.fetch(new Request(WORKERS + path))).text();
    expect.soft(text, `body of a ${status}`).not.toContain(echo);
    expect.soft(text, `body of a ${status}`).not.toContain("the-token");
  }
  for (const status of [400, 429]) {
    for (const value of [echo, `"${echo}"`]) {
      w.respond = () => new Response("{}", { status, headers: { ratelimit: value, "retry-after": "5" } });
      const { headers } = await open.fetch(new Request(`${WORKERS}/scripts`));
      expect.soft(headers.get("ratelimit"), `${value} on a ${status}`).toBeNull();
      expect.soft(headers.get("retry-after")).toBe("5");
    }
  }
});

test.each(ONE_WORKER_READS)("%s passes on the code of a refusal, which cf acts on", async (path) => {
  const w = world();
  using open = await w.start().session();
  path = path.replace("{id}", "11111111-1111-4111-8111-111111111111");
  w.respond = () => Response.json({ success: false, errors: [{ code: 10007, message: "why" }] }, { status: 404 });
  const refused = await open.fetch(new Request(WORKERS + path));
  expect(refused.status).toBe(404);
  expect(await refused.json()).toMatchObject({ errors: [{ code: 10007, message: "why" }] });
});

const LOGS = `account/${ACCOUNT}/telemetry/workers`;
const post = (path: string, body: object) => ["POST", path, JSON.stringify(body)] as const;
/** Reads whose request names no Worker, and what a refusal of each is recorded as beside the account. */
const NAMES_NO_WORKER = [
  [["GET", "/scripts"], []],
  [["GET", "/scripts-search"], []],
  [["GET", "/workers"], []],
  [["GET", "/observability/issues"], [LOGS]],
  [["GET", "/observability/issues/summary"], [LOGS]],
  [["GET", "/observability/issues/11111111-1111-4111-8111-111111111111"], [LOGS]],
  [post("/observability/telemetry/query", search()), [LOGS]],
  [post("/observability/telemetry/keys", { datasets: ["cloudflare-workers"] }), [LOGS]],
  [
    post("/observability/telemetry/values", {
      key: "$metadata.level", type: "string", datasets: ["cloudflare-workers"], timeframe: TIMEFRAME,
    }),
    [LOGS],
  ],
] as const;
const WHY = [{ code: 10007, message: "why" }, { code: 7003, message: "and why else" }];

describe.each(NAMES_NO_WORKER)("a refusal of %j", ([method, path, body], scope) => {
  const ask = async (w: ReturnType<typeof world>) => {
    using open = await w.start().session();
    return await open.fetch(
      new Request(WORKERS + path, { method, body, headers: body ? { "content-type": "application/json" } : {} }),
    );
  };

  test.each([403, 404, 501])("passes on what Cloudflare said, for HTTP %i", async (status) => {
    const w = world();
    w.respond = () => Response.json({ success: false, errors: WHY, messages: [], result: null }, { status });
    const refused = await ask(w);
    expect(refused.status).toBe(status);
    expect(await refused.json()).toMatchObject({ success: false, errors: WHY });
    expect(w.queue.observations.map(({ subresources }) => subresources)).toEqual([[`account/${ACCOUNT}`, ...scope]]);
  });

  test.each([403, 404, 501])("on a one-Worker connection says nothing of the account, for HTTP %i", async (status) => {
    const w = world(undefined, API_WORKER);
    w.respond = () =>
      w.asked.at(-1)!.path === path
        ? Response.json({ success: false, errors: WHY, messages: [], result: null }, { status })
        : undefined;
    const refused = await ask(w);
    const seen = w.queue.observations.map(({ subresources }) => subresources);
    if (path === "/observability/telemetry/query") {
      expect(refused.status).toBe(status);
      expect(await refused.json()).toMatchObject({ errors: WHY });
      expect(seen).toEqual([[`account/${ACCOUNT}/worker/w1`, LOGS]]);
    } else {
      expect(refused.status).toBe(422);
      expect(await refused.text()).toContain("reads the whole account");
      expect(w.asked).toEqual([]);
      expect(seen).toEqual([]);
    }
  });
});

describe("a one-Worker log search", () => {
  /** A log that names the Worker, and comes from the version with this ID. */
  const log = (id: string, version: string) => ({
    $metadata: { id, service: "api" },
    $workers: { scriptVersion: { id: version } },
  });
  const old = (page: number) => [log(`old-${page}a`, "gone"), log(`old-${page}b`, "gone")];

  /** Searches with `pages` of logs there, each of which follows the last log of the one before. */
  async function searching(
    pages: object[][], extra: object = {}, versions = ["v1"], status = (_page: number) => "COMPLETED",
  ) {
    const w = world(undefined, API_WORKER);
    const searches: Record<string, unknown>[] = [];
    w.respond = () => {
      const { path, body } = w.asked.at(-1)!;
      if (path.startsWith("/workers/w1/versions?"))
        return Response.json({ success: true, result: versions.map((id) => ({ id })) });
      if (path !== "/observability/telemetry/query") return undefined;
      const sent = JSON.parse(body) as { offset?: string };
      searches.push(sent);
      const before = sent.offset
        ? pages.findIndex((page) => (page.at(-1) as ReturnType<typeof log>).$metadata.id === sent.offset)
        : -1;
      const run = { status: status(before + 1), timeframe: TIMEFRAME, query: { offset: sent.offset } };
      return Response.json({ success: true, result: { run, events: { events: pages[before + 1] ?? [] } } });
    };
    using open = await w.start().session();
    const answer = await open.fetch(
      new Request(`${WORKERS}/observability/telemetry/query`, {
        method: "POST",
        body: JSON.stringify(search(extra)),
        headers: { "content-type": "application/json" },
      }),
    );
    return { w, searches, status: answer.status, text: await answer.text() };
  }
  const NONE = [[]];

  test("goes past pages that hold only an earlier Worker's logs", async () => {
    const mine = log("mine", "v1");
    const { w, searches, status, text } = await searching([old(1), old(2), [mine, ...old(3)], old(4)]);
    expect(status).toBe(200);
    expect(JSON.parse(text).result.events.events).toEqual([mine]);
    expect(text).not.toContain("old-");
    expect(searches.map(({ offset }) => offset)).toEqual([undefined, "old-1b", "old-2b"]);
    // Each is the same search, so what limits it to the Worker is in all of them.
    for (const sent of searches) expect({ ...sent, offset: undefined }).toEqual({ ...searches[0], offset: undefined });
    expect(w.queue.observations.map(({ subresources }) => subresources)).toEqual([
      [`account/${ACCOUNT}/worker/w1`, LOGS],
    ]);
    // The Worker's versions are not listed again for each page.
    expect(w.asked.filter(({ path }) => path.includes("/versions"))).toHaveLength(1);
  });

  test.each([{}, { offset: "mine" }])("answers alike at the end, at its bound and for no logs, with %j", async (extra) => {
    const start = "offset" in extra ? [[log("mine", "v1")]] : [];
    const none = await searching([...start, ...NONE], extra);
    const ended = await searching([...start, old(1), old(2), ...NONE], extra);
    const many = Array.from({ length: 30 }, (_, i) => old(i));
    const bounded = await searching([...start, ...many, [log("later", "v1")]], extra);
    expect(none.status).toBe(200);
    expect(JSON.parse(none.text).result.events.events).toEqual([]);
    expect(JSON.parse(none.text).result.events.note).toContain("shorter time range");
    for (const { status, text, w } of [ended, bounded]) {
      expect({ status, text }).toEqual({ status: none.status, text: none.text });
      expect(w.queue.observations).toEqual(none.w.queue.observations);
    }
    expect(ended.searches).toHaveLength(3);
    expect(bounded.searches).toHaveLength(10);
  });

  test("gives the same note with logs as without", async () => {
    const [some, none] = await Promise.all([searching([[log("mine", "v1")]]), searching(NONE)]);
    const noteOf = ({ text }: { text: string }) => JSON.parse(text).result.events.note;
    expect(noteOf(some)).toBe(noteOf(none));
  });

  test("withholds the answer if a later page is not limited to the Worker", async () => {
    const other = { $metadata: { id: "x", service: "web", message: "other-secret" } };
    const { status, text } = await searching([old(1), [log("mine", "v1"), other]]);
    expect(status).toBe(400);
    expect(text).toContain("withheld");
    expect(text).not.toMatch(/other-secret|old-/);
  });

  test.each([0, 1, 2])("never says that nothing matched when page %s was not searched in full", async (cut) => {
    const status = (page: number) => (page === cut ? "STARTED" : "COMPLETED");
    const none = await searching([old(1), old(2), []], {}, undefined, status);
    expect(none.status).toBe(400);
    expect(none.text).toContain("did not say that it finished");
    const found = await searching([old(1), old(2), [log("mine", "v1")]], {}, undefined, status);
    expect(JSON.parse(found.text).result.events.events).toHaveLength(1);
  });

  test("leaves out a log without a version, even if a listed version has no ID", async () => {
    const { $metadata } = log("unknown", "");
    const page = [{ $metadata, $workers: {} }, ...old(1)];
    const { text } = await searching([page], {}, [undefined as never, "v1"]);
    expect(JSON.parse(text).result.events.events).toEqual([]);
  });

  test("stops between pages once its session has ended", async () => {
    const w = world(undefined, API_WORKER);
    const open = await w.start().session();
    let searches = 0;
    w.respond = () => {
      const { path } = w.asked.at(-1)!;
      if (path.includes("/versions")) return Response.json({ success: true, result: [{ id: "v1" }] });
      searches += 1;
      if (searches === 2) open[Symbol.dispose]();
      return Response.json({ success: true, result: { run: {}, events: { events: old(searches) } } });
    };
    const answer = await open.fetch(
      new Request(`${WORKERS}/observability/telemetry/query`, {
        method: "POST", body: JSON.stringify(search()), headers: { "content-type": "application/json" },
      }),
    );
    expect(await answer.text()).toContain("this session has ended");
    expect(searches).toBe(2);
  });
});

test.each(["/scripts/api/deployments", "/workers/w1/versions"])(
  "a read whose answer is cut short gives the script none of it: %s",
  async (path) => {
    const w = world();
    w.respond = () =>
      w.asked.at(-1)!.path === path
        ? new Response(
            new ReadableStream({ pull: (controller) => controller.error(new Error("lost-secret")) }),
          )
        : undefined;
    using open = await w.start().session();
    const answer = await open.fetch(new Request(WORKERS + path));
    expect(answer.ok).toBe(false);
    expect(await answer.text()).not.toMatch(/lost-secret|too large/i);
  },
);
