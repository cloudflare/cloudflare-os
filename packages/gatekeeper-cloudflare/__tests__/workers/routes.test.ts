// What a route does when it is put together wrongly. None of these may reach Cloudflare,
// or show what it answered, without the checks the route left out.

import { Hono } from "hono";
import { expect, test, vi } from "vitest";
import {
  accepts,
  bindingsFor,
  forward,
  listsWorkers,
  readsWorker,
  type Gate,
  type Session,
} from "../../src/workers/access";
import { onError } from "../../src/workers/app";
import { readsLogs } from "../../src/workers/logs";
import {
  createDeployment,
  downloadScript,
  getSettings,
  listIssues,
  listLogFields,
  listScripts,
  listWorkers,
  searchLogs,
} from "../../src/workers/generated/operations";
import { ACCOUNT, API_WORKER, world } from "./gate-setup";

const V4 = "https://api.cloudflare.com/client/v4";

/** Runs one request against `routes` in place of the real ones. */
async function ask(
  routes: Hono<Gate>,
  path: string,
  { binding, ...init }: RequestInit & { binding?: typeof API_WORKER } = {},
) {
  const sent: string[] = [];
  const observe = vi.fn<Session["observe"]>(async () => {});
  const answer = { success: true, result: [{ id: "w1", tag: "w1", name: "api", mark: "seen" }] };
  const gate = new Hono<Gate>().route("/client/v4", routes).onError(onError);
  const session = {
    binding: { accountId: ACCOUNT, ...binding },
    connection: {
      token: "the-token",
      generation: "g",
      fetch: async (request: Request) => {
        sent.push(`${request.method} ${request.url.slice(V4.length)}`);
        const one = request.url.includes("/workers/workers/");
        return Response.json(one ? { ...answer, result: answer.result[0] } : answer);
      },
    },
    changes: {},
    canAsk: true,
    observe,
  } as unknown as Session;
  const response = await gate.fetch(
    new Request(`${V4}${path.replace(":account_id", ACCOUNT)}`, init),
    bindingsFor(session),
  );
  return { sent, observe, status: response.status, text: await response.text() };
}

const SCRIPTS = listScripts.path;
const settings = getSettings.path.replace(":script_name", "api");

test("a route put together properly reads, and records it", async () => {
  const routes = new Hono<Gate>().get(
    SCRIPTS,
    accepts(listScripts),
    listsWorkers("Your Workers", "tag"),
    forward,
  );
  const { sent, observe, text } = await ask(routes, SCRIPTS);
  expect(sent).toHaveLength(1);
  expect(text).toContain("seen");
  expect(observe).toHaveBeenCalledOnce();
});

const deploy = createDeployment.path.replace(":script_name", "api");
const DEPLOY = {
  method: "POST",
  body: JSON.stringify({
    strategy: "percentage",
    versions: [{ version_id: "b6e3b1a2-3c4d-4e5f-8a9b-0c1d2e3f4a5b", percentage: 100 }],
  }),
};

const SEARCH = {
  method: "POST",
  body: JSON.stringify({
    queryId: "q",
    dry: true,
    parameters: {},
    timeframe: { from: 1_700_000_000_000, to: 1_700_000_100_000 },
  }),
};

test("a handler finds only what the connection covers in `c.env`", async () => {
  let env: object | undefined;
  const routes = new Hono<Gate>().get(
    SCRIPTS,
    accepts(listScripts),
    listsWorkers("Your Workers", "tag"),
    (c) => {
      env = c.env;
      return forward(c, async () => {});
    },
  );
  const { text } = await ask(routes, SCRIPTS);
  expect(text).toContain("seen");
  expect(Reflect.ownKeys(env!)).toEqual(["binding"]);
});

test.each<[string, string, Hono<Gate>, RequestInit]>([
  [
    "a change",
    deploy,
    new Hono<Gate>().post(
      createDeployment.path,
      accepts(createDeployment),
      readsWorker("W"),
      forward as never,
    ),
    DEPLOY,
  ],
  [
    "a change on a log route",
    deploy,
    new Hono<Gate>().post(
      createDeployment.path,
      accepts(createDeployment),
      readsLogs("Logs"),
      async (c) => c.json(await c.var.logs.read(c.req.valid("json"))),
    ),
    DEPLOY,
  ],
  [
    "a log search on another route",
    searchLogs.path,
    new Hono<Gate>().post(
      searchLogs.path,
      accepts(searchLogs),
      listsWorkers("W", "tag"),
      forward as never,
    ),
    SEARCH,
  ],
])("%s is not sent as a read", async (_, path, routes, init) => {
  const { sent, status, text } = await ask(routes, path, init);
  expect(sent.filter((request) => !request.startsWith("GET "))).toEqual([]);
  expect(status).toBe(422);
  expect(text).toContain("can only read");
});

// A handler holds a client for its own operation. Each of these tries to get more out of it.
const readsSettings = (handler: (c: any) => Promise<Response>) =>
  new Hono<Gate>().get(getSettings.path, accepts(getSettings), readsWorker("W"), handler);
test.each<[string, (c: any) => Promise<Response>]>([
  ["names another operation", async (c) => c.json(await c.var.cloudflare.read(listScripts))],
  ["names one for a file", async (c) => c.json(await c.var.cloudflare.file(downloadScript))],
  [
    "replaces the operation",
    async (c) => {
      c.set("operation", listScripts);
      return c.json(await c.var.cloudflare.read());
    },
  ],
  [
    "replaces the query",
    async (c) => {
      c.req.raw = new Request(`${c.req.url}?include=modules`);
      return c.json(await c.var.cloudflare.read());
    },
  ],
])("a read whose handler %s still sends only its own", async (_, handler) => {
  const { sent } = await ask(readsSettings(handler), settings, { binding: API_WORKER });
  const own = `GET ${settings.replace(":account_id", ACCOUNT)}`;
  expect(sent.filter((request) => !request.includes("/workers/workers/"))).toEqual([own]);
});

test("a log route's client is for its own operation", async () => {
  const routes = new Hono<Gate>().get(
    listIssues.path,
    accepts(listIssues),
    readsLogs("Logs"),
    async (c: any) => {
      c.set("operation", listScripts);
      return c.json(await c.var.logs.read(listScripts));
    },
  );
  const { sent, observe } = await ask(routes, listIssues.path);
  expect(sent).toEqual([`GET ${listIssues.path.replace(":account_id", ACCOUNT)}`]);
  expect(observe).toHaveBeenCalledOnce();
});

test.each([
  // A search's body would limit a search to one Worker, but these names are of the account.
  ["for one Worker, with a search's body", { binding: API_WORKER }, JSON.parse(SEARCH.body)],
  ["without its body, which limits it to logs of Workers", {}, undefined],
])("the names of log fields are not read %s", async (_, connection, body) => {
  const routes = new Hono<Gate>().post(
    listLogFields.path,
    accepts(listLogFields),
    readsLogs("Logs"),
    async (c) => c.json(await c.var.logs.read(body)),
  );
  const init = { method: "POST", body: "{}", ...connection };
  const { sent, status, observe } = await ask(routes, listLogFields.path, init);
  expect(sent).toEqual([]);
  expect(status).toBeGreaterThanOrEqual(400);
  expect(observe).not.toHaveBeenCalled();
});

test("all that a handler reads is recorded at once, with every Worker it was shown", async () => {
  const routes = new Hono<Gate>().get(
    SCRIPTS,
    accepts(listScripts),
    listsWorkers("Your Workers", "tag"),
    async (c) => {
      await c.var.cloudflare.read();
      return c.json(await c.var.cloudflare.read());
    },
  );
  const { sent, observe } = await ask(routes, SCRIPTS);
  expect(sent).toHaveLength(2);
  expect(observe).toHaveBeenCalledOnce();
  expect(new Set(observe.mock.calls[0]![0].workers)).toEqual(new Set(["w1"]));
});

test.each<[string, string, Hono<Gate>, RequestInit?]>([
  [
    "no check of the request",
    SCRIPTS,
    new Hono<Gate>().get(SCRIPTS, listsWorkers("W", "tag"), forward),
  ],
  [
    "nothing that says what it shows",
    SCRIPTS,
    new Hono<Gate>().get(SCRIPTS, accepts(listScripts), forward as never),
  ],
  [
    "the check after the read",
    SCRIPTS,
    new Hono<Gate>().get(SCRIPTS, listsWorkers("W", "tag"), forward, accepts(listScripts)),
  ],
  [
    "the check of another operation",
    SCRIPTS,
    new Hono<Gate>().get(SCRIPTS, accepts(listWorkers) as never, listsWorkers("W", "tag"), forward),
  ],
  [
    "a change that nothing lets it ask for",
    createDeployment.path.replace(":script_name", "api"),
    new Hono<Gate>().post(createDeployment.path, accepts(createDeployment), ((c: any) =>
      c.var.propose("deployment", "api", {})) as never),
    {
      method: "POST",
      body: JSON.stringify({
        strategy: "percentage",
        versions: [{ version_id: "v1", percentage: 100 }],
      }),
    },
  ],
  [
    "a search through the client for everything else",
    searchLogs.path,
    new Hono<Gate>().post(
      searchLogs.path,
      accepts(searchLogs),
      readsLogs("Logs"),
      forward as never,
    ),
    { method: "POST", body: JSON.stringify({ queryId: "q", timeframe: { from: 1, to: 2 } }) },
  ],
])("a route with %s sends and shows nothing", async (_, path, routes, init) => {
  const { sent, status, text } = await ask(routes, path, init);
  expect(sent).toEqual([]);
  expect(status).toBeGreaterThanOrEqual(400);
  expect(text).not.toContain("seen");
});

test("a list of Workers does not open to one Worker's connection, whatever it is called", async () => {
  const routes = new Hono<Gate>().get(
    SCRIPTS,
    accepts(listScripts),
    listsWorkers("W", "tag"),
    forward,
  );
  const { sent, text } = await ask(routes, SCRIPTS, { binding: API_WORKER });
  expect(sent).toEqual([]);
  expect(text).toContain("reads the whole account");
});

test("a list registered as a read of one Worker is refused, as no Worker is in its path", async () => {
  const routes = new Hono<Gate>().get(SCRIPTS, accepts(listScripts), readsWorker("W"), forward);
  const { text } = await ask(routes, SCRIPTS);
  expect(text).not.toContain("seen");
});

test.each(["latest", "v1"])("version %s is read by its own route", async (version) => {
  const w = world();
  using open = await w.start().session();
  await open.fetch(
    new Request(`${V4}/accounts/${ACCOUNT}/workers/workers/api/versions/${version}`),
  );
  const sent = w.asked.map(({ path }) => path).filter((path) => path.includes("/versions/"));
  expect(sent).toEqual([`/workers/api/versions/${version}`]);
  // Only the latest one comes without its files, so people who cannot see code may read it.
  const shown = w.queue.observations.at(-1)!.subresources!;
  expect(shown.some((id) => id.includes("/source/"))).toBe(version === "v1");
});

test.each([
  ["PUT", "/workers/scripts/api", "change"],
  ["DELETE", "/workers/scripts/api", "change"],
  ["PATCH", "/workers/scripts/api/settings", "change"],
  ["OPTIONS", "/workers/scripts", "change"],
  ["POST", "/workers/scripts/api", "change"],
  ["POST", "/workers/workers/api/versions", "change"],
  ["GET", "/workers/scripts/api/", "read"],
  ["GET", "/storage/kv/namespaces", "read"],
  ["GET", "/workers/scripts/a%2Fb/settings", "read"],
  ["GET", "/workers//scripts", "read"],
])("%s %s is not offered, so nothing is sent", async (method, path, kind) => {
  const w = world();
  using open = await w.start().session();
  const response = await open.fetch(new Request(`${V4}/accounts/${ACCOUNT}${path}`, { method }));
  expect(response.status).toBe(422);
  if (method !== "HEAD") expect(await response.text()).toContain(`is not a ${kind}`);
  expect(w.asked).toEqual([]);
  expect(w.queue.observations).toEqual([]);
});

test.each(["/user", "/accounts", `/zones/${ACCOUNT}`, `/accounts/other/workers/scripts`])(
  "%s is outside the connected account, so nothing is sent",
  async (path) => {
    const w = world();
    using open = await w.start().session();
    const response = await open.fetch(new Request(V4 + path));
    expect(response.status).toBe(422);
    expect(w.asked).toEqual([]);
  },
);

test("a HEAD request is recorded like its GET, and answered without the body", async () => {
  const w = world();
  using open = await w.start().session();
  const url = V4 + settings.replace(":account_id", ACCOUNT);
  const response = await open.fetch(new Request(url, { method: "HEAD" }));
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("");
  expect(w.queue.observations).toHaveLength(1);
});
