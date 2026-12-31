import { createGateSecurityTests } from "@gadgets/gatekeeper-http/testing";
import cf from "cf/package.json";
import { describe, expect, test } from "vitest";
import { CREATE_DEPLOYMENT, CREATE_VERSION, policy, TELEMETRY_KEYS, TELEMETRY_QUERY, TELEMETRY_VALUES, workerPolicy } from "../../src/workers/policy";
import { subresourceId } from "../../src/workers/resources";
import { routes } from "../../src/workers/routes/routes";
import source from "../../src/workers/routes/source.json";
import { testing } from "../../src/workers/routes/testing";
import { prepareQuery } from "../../src/workers/telemetry";
import { ACCOUNT, API_WORKER, CODE, deploy, WORKERS, world } from "./gate-setup";

const TIMEFRAME = { from: 1798416195000, to: 1798419795000 };
/** A log search Cloudflare accepts, with `extra` on top. */
const search = (extra: object = {}) => ({
  queryId: "q", dry: true, view: "events", timeframe: TIMEFRAME, parameters: {}, ...extra,
});

/** A connection to one Worker is refused the rest, which these tests would take for a mistake. */
const namesWorker = Object.entries(workerPolicy.reads).filter(([, { unbound }]) => unbound);

const WORKER_ID = "820263ff000000000000000000000001";
const VERSION = "820263ff-0000-4000-8000-000000000002";

describe.each([
  ["a connection to the account", policy],
  ["a connection to one Worker", { ...workerPolicy, reads: Object.fromEntries(namesWorker) }],
])("the gate's generated security tests, for %s", (_, policy) => {
  const logs = Object.keys(policy.reads).filter((route) => route.includes("/observability/"));
  const offered = { ...policy.reads, ...policy.writes };
  const cases = createGateSecurityTests({
    policy,
    routes: { ...routes, routes: routes.routes.filter(({ route }) => Object.hasOwn(offered, route)) },
    testing,
    binding: { account_id: ACCOUNT, script_name: "api", worker_id: WORKER_ID },
    samples: {
      [CREATE_DEPLOYMENT]: {
        body: { strategy: "percentage", versions: [{ version_id: VERSION, percentage: 100 }] },
      },
      [CREATE_VERSION]: {
        path: { worker_id: WORKER_ID },
        body: { main_module: "a.js" },
        files: [{ field: "a.js", name: "a.js", type: "text/plain", bytes: new TextEncoder().encode("a") }],
      },
      [TELEMETRY_QUERY]: { body: search() },
      [TELEMETRY_KEYS]: { body: { datasets: ["cloudflare-workers"] } },
      [TELEMETRY_VALUES]: {
        body: { key: "$metadata.level", type: "string", datasets: ["cloudflare-workers"], timeframe: TIMEFRAME },
      },
    },
    lookups: { [CREATE_DEPLOYMENT]: [subresourceId({ accountId: ACCOUNT, workerId: WORKER_ID })] },
    // What `prepare` and `state` read.
    respond: (path, changed) => {
      const deployments = [{ id: changed ? "d2" : "d1", versions: [{ version_id: VERSION, percentage: 100 }] }];
      if (path.endsWith("/deployments")) return { result: { deployments } };
      if (path.includes("/versions/")) return { result: { id: VERSION, bindings: [], modules: [] } };
      // By name or by ID, like Cloudflare.
      const asked = /\/workers\/workers\/([^/]+)$/.exec(path)?.[1];
      if (!asked) return undefined;
      const known = [WORKER_ID, "api"];
      if (known.includes(asked)) return { result: { id: WORKER_ID, name: "api" } };
      return { result: /^[0-9a-f]{32}$/.test(asked) ? { id: asked, name: asked } : { id: WORKER_ID, name: asked } };
    },
    reports: Object.fromEntries(
      logs.map((route) => [route, [{ answer: { result: [] }, ids: [`account/${ACCOUNT}/telemetry/workers`] }]]),
    ),
  });
  for (const { name, run } of cases) test(name, run);
});

test("the routes come from the schema that cf was built from", () => {
  // If this fails, run `pnpm generate:routes` and check the diff of routes.json.
  expect(source.openApiVersion).toBe(cf.config.openApiVersion);
});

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
  "/scripts/api/secrets",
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

test("the policy itself refuses a search that would be saved", async () => {
  const check = (body: object) =>
    policy.reads[TELEMETRY_QUERY]!.check!({ body } as never, undefined as never, {} as never);
  expect(await check(search())).toBeUndefined();
  for (const dry of [false, "true", undefined]) expect(await check(search({ dry }))).toHaveProperty("refuse");
});

const refusal = (body: object, worker?: string) => {
  const prepared = prepareQuery(body as Record<string, unknown>, worker);
  return "refuse" in prepared ? prepared.refuse : undefined;
};

test.each([
  ["no parameters", { parameters: undefined }, '"parameters": {}'],
  ["no timeframe", { timeframe: undefined }, '"timeframe" needs'],
  ["seconds", { timeframe: { from: 1798416195, to: 1798419795 } }, "milliseconds"],
])("a log search with %s is refused with the fix", (_, extra, reason) => {
  expect(refusal(search(extra))).toContain(reason);
});

test("a log search with too many fields is refused, since each one can cost a request", () => {
  const own = { kind: "filter", operation: "eq", type: "string", value: "x" };
  const filters = (count: number) => ({
    parameters: { filters: Array.from({ length: count }, (_, i) => ({ ...own, key: `k${i}` })) },
  });
  expect(refusal(search(filters(20)))).toBeUndefined();
  expect(refusal(search(filters(21)))).toContain("at most 20");
});

test("a one-Worker log search is limited to that Worker, whatever its own filters say", () => {
  const own = { kind: "filter", key: "$metadata.service", operation: "eq", type: "string", value: "api" };
  const other = { ...own, value: "web" };
  const sent = (parameters: object) => {
    const prepared = prepareQuery(search({ parameters }), "api");
    if ("refuse" in prepared) throw new Error(prepared.refuse);
    return prepared.body.parameters;
  };
  expect(sent({ filterCombination: "or", filters: [other] })).toEqual({
    datasets: ["cloudflare-workers"],
    filterCombination: "and",
    filters: [own, { kind: "group", filterCombination: "or", filters: [other] }],
  });
  expect(sent({ filterCombination: "or" })).toEqual({
    datasets: ["cloudflare-workers"],
    filterCombination: "and",
    filters: [own],
  });
});

test.each([
  ["totals", { view: "calculations" }],
  ["a comparison", { compare: true }],
  ["groups", { parameters: { groupBys: [] } }],
  ["filters that are not a list", { parameters: { filters: {} } }],
])("a one-Worker log search refuses %s", (_, extra) => {
  expect(refusal(search(extra), "api")).toBeTruthy();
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

test.each(namesWorker.map(([route]) => route).filter((route) => route.startsWith("GET")))("%s passes on the code of a refusal, which cf acts on", async (route) => {
  const w = world();
  using open = await w.start().session();
  const id = "11111111-1111-4111-8111-111111111111";
  const path = route.replace("GET ", "").replace("{account_id}", ACCOUNT).replace("{script_name}", "api")
    .replace("{worker_id}", "w1").replace(/\{\w+\}/, id);
  w.respond = () => Response.json({ success: false, errors: [{ code: 10007, message: "why" }] }, { status: 404 });
  const refused = await open.fetch(new Request(`https://api.cloudflare.com/client/v4${path}`));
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
