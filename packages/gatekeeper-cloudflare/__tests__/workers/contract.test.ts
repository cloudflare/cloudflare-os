// What holds for every route on offer, over each kind of connection.

import cf from "cf/package.json" with { type: "json" };
import { describe as describeIssue } from "@gadgets/forge-hono";
import { describe, expect, test } from "vitest";
import * as operations from "../../src/workers/generated/operations";
import { source } from "../../src/workers/generated/source";
import type { Operation } from "../../src/workers/routes";
import { workers } from "../../src/workers/workers";
import "./workerd-streams";
import { ACCOUNT, API_WORKER, deploy, upload, world, WORKERS } from "./gate-setup";

const ISSUE = "11111111-1111-4111-8111-111111111111";
const SEARCH = { from: 1_798_416_195_000, to: 1_798_419_795_000 };
const BODIES: Record<string, object> = {
  query: { queryId: "q", dry: true, view: "events", timeframe: SEARCH, parameters: {} },
  keys: { datasets: ["cloudflare-workers"] },
  values: { datasets: ["cloudflare-workers"], key: "a", type: "string", timeframe: SEARCH },
};

const pathOf = (route: string, worker = "api") =>
  route
    .split(" ")[1]!
    .replace("{account_id}", ACCOUNT)
    .replace(/\{(script_name|worker_id)\}/, worker)
    .replace("{version_id}", "v1")
    .replace("{deployment_id}", "d1")
    .replace("{issueId}", ISSUE);

function requestFor(
  route: string,
  { worker, query = "" }: { worker?: string; query?: string } = {},
): Request {
  const [method] = route.split(" ") as [string];
  const url = `https://api.cloudflare.com/client/v4${pathOf(route, worker)}${query}`;
  return new Request(url, {
    method,
    ...(method === "POST" && { body: JSON.stringify(BODIES[route.split("/").at(-1)!]) }),
  });
}

const { createDeployment, createVersion, uploadVersion, ...reads } = operations;
/** An operation as Cloudflare's document names it. */
const named = (method: string, path: string) =>
  `${method} ${path.replace(/:(\w+)/g, "{$1}")}`.replace("/client/v4", "");
const routeOf = ({ method, path }: Operation) => named(method, path);
const routes = Object.values(reads).map(routeOf);
const CONTENT = routeOf(reads.getContent);
const DEPLOYMENTS = routeOf(reads.listDeployments);
const LATEST_VERSION = routeOf(reads.getLatestVersion);
/** The lists of Workers, with the field that holds their permanent ID. */
const WORKER_LISTS: Record<string, string> = {
  [routeOf(reads.listScripts)]: "tag",
  [routeOf(reads.searchScripts)]: "id",
  [routeOf(reads.listWorkers)]: "id",
};
const aboutWorker = (route: string) => /\{(script_name|worker_id)\}/.test(route);
const bindings = [
  ["the account", undefined],
  ["one Worker", API_WORKER],
] as const;
/** What each kind of connection covers. */
const offered = bindings.flatMap(([name, binding]) =>
  routes
    .filter((route) => !binding || aboutWorker(route) || route.endsWith("/telemetry/query"))
    .map((route) => [route, name, binding] as const),
);

/** Asks for a route, with `result` as Cloudflare's answer to it. */
async function read(w: ReturnType<typeof world>, route: string, result: unknown, options = {}) {
  const request = requestFor(route, options);
  const own = new URL(request.url).pathname;
  const before = w.respond;
  w.respond = () => {
    const { path, method } = w.asked.at(-1)!;
    const isIt = own.endsWith(`/workers${path.split("?")[0]}`) && method === request.method;
    // The bare lookup of a Worker is the same request as a read of its settings.
    return isIt && !/^\/workers\/(api|w1)$/.test(path)
      ? Response.json({ success: true, result })
      : before?.();
  };
  using open = await w.start().session();
  const response = await open.fetch(request);
  return { response, text: await response.text() };
}

test("the schema is the one `cf` was built from, with every route on offer and no other", () => {
  expect(source.split(" ")[0]).toBe(cf.config.openApiVersion);
  // An approved upload is sent there, so a script may not ask for it.
  const offeredRoutes = workers.routes
    .filter(({ method }) => method !== "ALL")
    .map(({ method, path }) => named(method, path));
  expect([...new Set(offeredRoutes)].toSorted()).toEqual(
    [...routes, routeOf(createDeployment), routeOf(uploadVersion)].toSorted(),
  );
  expect(offeredRoutes).not.toContain(routeOf(createVersion));
});

/** The routes whose answer holds a Worker's code. */
const CODE: string[] = [
  routeOf(reads.downloadScript),
  routeOf(reads.getContent),
  routeOf(reads.getScriptVersion),
  routeOf(reads.getVersion),
];

test.each(routes.filter(aboutWorker))("%s is recorded as code if it shows any", async (route) => {
  const w = world();
  const own = pathOf(route).split("/workers").slice(1).join("/workers");
  w.respond = () =>
    w.asked.at(-1)!.path === own && !route.endsWith("{worker_id}")
      ? route.endsWith("/scripts/{script_name}") || route.endsWith("/content/v2")
        ? new Response("export default {}", { headers: { "content-type": "text/javascript" } })
        : Response.json({ success: true, result: { id: "v1" } })
      : undefined;
  using open = await w.start().session();
  expect((await open.fetch(requestFor(route))).status).toBe(200);
  const shown = w.queue.observations.at(-1)!.subresources!;
  expect(shown.includes(`account/${ACCOUNT}/source/w1`)).toBe(CODE.includes(route));
});

test("one Worker's connection asks by its permanent ID, as its name can pass to another", async () => {
  const w = world(undefined, API_WORKER);
  await read(w, routeOf(reads.listVersions), []);
  expect(w.asked.map(({ path }) => path)).toContain("/workers/w1/versions");
  expect(w.asked.map(({ path }) => path)).not.toContain("/workers/api/versions");
});

test("a search cut off by a reconnect says so, and not that the search was wrong", async () => {
  const w = world();
  const route = routeOf(reads.searchLogs);
  let searches = 0;
  w.fetchAs = () => (++searches > 1 ? "replaced" : undefined);
  const empty = { events: { events: [], count: 0 }, run: { status: "COMPLETED", timeframe: SEARCH } };
  const filters = [{ key: "nope", operation: "eq", type: "string", value: "x" }];
  const was = BODIES.query!;
  BODIES.query = { ...was, parameters: { filters } };
  const { text } = await read(w, route, empty).finally(() => (BODIES.query = was));
  expect(searches).toBeGreaterThan(1);
  expect(text).toContain("disconnected or reconnected");
  expect(text).not.toContain("could not be checked");
});

describe.each(offered)("%s, connected to %s", (route, _, binding) => {
  test("is sent as it was checked, and refused before that with a field nobody reviewed", async () => {
    const w = world(undefined, binding);
    const { response } = await read(w, route, undefined, { query: "?unreviewed=1" });
    expect(response.status).toBe(422);
    expect(w.asked).toEqual([]);
    expect(w.queue.observations).toEqual([]);
  });

  test("hides what could be a credential, however deep", async () => {
    const secret = {
      token: "s3cret",
      nested: [{ text: "s3cret", headers: { a: "s3cret" }, api_key: "s3cret" }],
    };
    const item = { id: "w1", tag: "w1", ...secret };
    const w = world(undefined, binding);
    const { text } = await read(w, route, route in WORKER_LISTS ? [item] : item);
    expect(w.asked.length).toBeGreaterThan(0);
    expect(text).not.toContain("s3cret");
    expect(text).not.toContain("the-token");
  });

  test("is withheld when the workspace refuses it", async () => {
    const w = world(undefined, binding);
    w.queue.refuseObservations = true;
    const { response, text } = await read(w, route, [{ id: "w1", tag: "w1", mark: "seen" }]);
    expect(response.status).toBe(422);
    expect(text).not.toContain("seen");
  });

  test("names what it showed", async () => {
    const w = world(undefined, binding);
    await read(w, route, route in WORKER_LISTS ? [{ id: "w7", tag: "w7" }] : {});
    const shown = w.queue.observations.at(-1)!.subresources!;
    expect(shown).toContain(binding ? `account/${ACCOUNT}/worker/w1` : `account/${ACCOUNT}`);
    if (aboutWorker(route)) expect(shown).toContain(`account/${ACCOUNT}/worker/w1`);
    if (route in WORKER_LISTS) expect(shown).toContain(`account/${ACCOUNT}/worker/w7`);
    if (route.includes("/observability/"))
      expect(shown).toContain(`account/${ACCOUNT}/telemetry/workers`);
  });

  if (!aboutWorker(route)) return;
  test("is withheld when its Worker is replaced while it is read", async () => {
    const w = world(undefined, binding);
    let lookups = 0;
    w.respond = () => {
      const isLookup = /^\/workers\/(api|w1)$/.test(w.asked.at(-1)!.path);
      if (isLookup && ++lookups > 1) w.worker = { id: "w2", name: "api" };
      return undefined;
    };
    const { text } = await read(w, route, { mark: "seen" });
    expect(text).toContain("was replaced by another one");
    expect(text).not.toContain("seen");
  });

  if (!binding) return;
  test("is refused for any other Worker, before anything is sent", async () => {
    const w = world(undefined, binding);
    expect((await read(w, route, {}, { worker: "web" })).response.status).toBe(422);
    expect(w.asked).toEqual([]);
  });
});

test.each(routes.filter((route) => !offered.some(([one, , binding]) => one === route && binding)))(
  "%s reads the whole account, so one Worker's connection refuses it",
  async (route) => {
    const w = world(undefined, API_WORKER);
    expect((await read(w, route, {})).text).toContain("reads the whole account");
    expect(w.asked).toEqual([]);
  },
);

test.each([
  ["deployment", () => deploy()],
  ["upload", () => upload("index.js")],
])("a waiting %s is refused to an app, which has no one to approve it", async (_, make) => {
  const w = world();
  using open = await w.start().session(w.queue, false);
  expect(await (await open.fetch(make())).text()).toContain("needs someone's approval");
  expect(w.asked).toEqual([]);
});

const VERSION = { version_id: "v1", percentage: 100 };
test.each([
  ["a field the schema does not list", { force: true }, "json/force: unknown field"],
  [
    "one deep in it",
    { versions: [{ ...VERSION, note: "x" }] },
    "json/versions/0/note: unknown field",
  ],
  ["the wrong type", { versions: "v1" }, 'json/versions: type "array"'],
  [
    "a number out of range",
    { versions: [{ ...VERSION, percentage: 101 }] },
    "json/versions/0/percentage: maximum 100",
  ],
  ["a value not on the list", { strategy: "all" }, 'json/strategy: enum ["percentage"]'],
  [
    "fields of two alternatives",
    { code_update_strategy: { mode: "immediate", max_delay: 5 } },
    "code_update_strategy",
  ],
  [
    "a number JSON cannot hold",
    { versions: [{ ...VERSION, percentage: 2 ** 60 }] },
    "a number too large to keep exactly",
  ],
  ["nothing that is required", { versions: undefined }, "json/versions: required"],
])("a deployment with %s does not fit", (_, change, why) => {
  const body = JSON.parse(
    JSON.stringify({ strategy: "percentage", versions: [VERSION], ...change }),
  );
  expect(createDeployment.checkJson(body).map(describeIssue).join()).toContain(why);
  expect(createDeployment.checkJson({ strategy: "percentage", versions: [VERSION] })).toEqual([]);
});

test("a field set twice in the query is refused, since Cloudflare may read either", async () => {
  const w = world();
  const { text: why } = await read(
    w,
    LATEST_VERSION,
    {},
    { query: "?include=modules&include=modules" },
  );
  expect(why).toContain("more than once");
  expect(w.asked).toEqual([]);
});

test.each([
  ["no timeframe", { timeframe: undefined }, "json/timeframe: required"],
  ["filters that are not a list", { parameters: { filters: {} } }, "json/parameters/filters: type"],
  [
    "datasets that are not a list",
    { parameters: { datasets: "x" } },
    "json/parameters/datasets: type",
  ],
])("a log search with %s is refused before it is read", async (_, change, why) => {
  for (const binding of [undefined, API_WORKER]) {
    const w = world(undefined, binding);
    using open = await w.start().session();
    const body = JSON.stringify({ ...BODIES.query, ...change });
    const url = `${WORKERS}/observability/telemetry/query`;
    const response = await open.fetch(new Request(url, { method: "POST", body }));
    expect(await response.text()).toContain(why);
    expect(w.asked).toEqual([]);
  }
});

test("the latest version is not recorded as code, unless its files are asked for", async () => {
  const w = world();
  await read(w, LATEST_VERSION, { id: "v0" });
  expect(w.queue.observations.at(-1)!.subresources).not.toContain(`account/${ACCOUNT}/source/w1`);
  await read(w, LATEST_VERSION, { id: "v0" }, { query: "?include=modules" });
  expect(w.queue.observations.at(-1)!.subresources).toContain(`account/${ACCOUNT}/source/w1`);
});

test("whether a credential is set is shown, since that is not its value", async () => {
  const set = { has_token: true, api_key: null };
  const { text: shown } = await read(world(), DEPLOYMENTS, set);
  expect(JSON.parse(shown)).toMatchObject({ result: set });
});

test("nothing is asked of a Worker that took the connected one's name", async () => {
  const w = world(undefined, API_WORKER);
  w.worker = { id: "w2", name: "api" };
  const { text: why } = await read(w, CONTENT, {});
  expect(why).toContain("was replaced by another one");
  expect(new Set(w.asked.map(({ path }) => path))).toEqual(new Set(["/workers/api"]));
});

test("a Worker that is not there is recorded as looked for, since the refusal says so", async () => {
  const w = world();
  w.respond = () => new Response(null, { status: 404 });
  expect(await w.start().ask(deploy())).toContain("No Worker has that name");
  expect(w.queue.observations.map(({ subresources }) => subresources)).toEqual([
    [`account/${ACCOUNT}`],
  ]);
});
