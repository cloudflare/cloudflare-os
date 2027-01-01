// Runs scripts in the shell against a fake Cloudflare. Shared by the `shell-*` tests, which are in
// separate files so that they run side by side: in one, CI sees no output for a minute and stops it.
import type { ApplyActionsResult } from "@gadgets/workshop-shared/gatekeeper";
import { version } from "cf/package.json";
import type { Miniflare } from "miniflare";
import { afterAll, beforeAll, beforeEach, expect } from "vitest";
import type { ScriptResult } from "../../src/workers/isolate";
import type { ChangePreview } from "../../src/workers/compare";
import type { HostRequest, HostState } from "./host";
import { buildHost, startHost } from "./start-host";

export const ACCOUNT = "0123456789abcdef0123456789abcdef";
export const OTHER_ACCOUNT = "fedcba9876543210fedcba9876543210";
export const TOKEN = "real-token-the-script-must-not-see";
export const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}`;
export const SCRIPTS = `/client/v4/accounts/${ACCOUNT}/workers/scripts`;
export const TELEMETRY = `/client/v4/accounts/${ACCOUNT}/workers/observability/telemetry`;

export type Sent = {
  method: string;
  url: string;
  authorization: string | null;
  client: string | null;
  body: string;
};
export type Result = ScriptResult & Pick<HostState, "observations" | "submitted" | "files" | "gateCalls" | "deadlines" | "atOnce">;

export let mf: Miniflare;
export const LOGS = {
  count: 1,
  events: [{ $metadata: { service: "api" }, $workers: { scriptVersion: { id: "v2" } } }],
};
export const DEPLOYMENTS = [{ id: "d2", versions: [{ version_id: "v2", percentage: 100 }] }];
export const OLD_VERSION = {
  id: "v1",
  number: 1,
  annotations: { "workers/message": 'First "try"' },
  bindings: [{ type: "secret_text", name: "KEY" }],
};

export const LIVE_VERSION = {
  id: "v2",
  number: 2,
  annotations: { "workers/message": "Cache lookups" },
  main_module: "old.js",
  compatibility_date: "2026-04-01",
  usage_model: "standard",
  bindings: [
    { type: "plain_text", name: "MODE", text: "value-1" },
    { type: "kv_namespace", name: "CARTS", namespace_id: "kv1" },
    { type: "secret_text", name: "KEY" },
  ],
  env: { MODE: { type: "plain_text", text: "value-1" }, KEY: { type: "secret_text" } },
  assets: { config: null },
};

/** What the fake Cloudflare answers, and what it was sent. Reset before each test. */
export const cloudflare = {
  sent: [] as Sent[],
  /** What a log search finds. */
  logs: LOGS as unknown,
  /** What a one-Worker search finds when it looks for field names, asking for 100 logs. */
  sample: LOGS as unknown,
  /** The fields that logs have. */
  fields: [{ key: "$metadata.level" }, { key: "$workers.scriptName" }],
  /** The values a log field is listed with. */
  values: [] as object[],
  /** The start of the time range a log search says it covered. */
  searchedFrom: 0,
  /** Whether it says that it finished. */
  searchStatus: "COMPLETED" as string | undefined,
  /** The ID that tells one Worker from another created later under its name. */
  permanentId: "w1",
  /** Whether the Worker is replaced by another one right after its code is read. */
  replacedByRead: false,
  deployments: DEPLOYMENTS as unknown,
  liveVersion: LIVE_VERSION as object,
  /** Version `v1`, which is not live. */
  oldVersion: OLD_VERSION as object | undefined,
  /** The live version's files, besides its source map. */
  modules: [] as object[],
  /** IDs of the connected Worker's versions before the live one, newest first. */
  olderVersions: [] as string[],
  /** The account's Workers: `id` is a name here, and `tag` the permanent ID. */
  scripts: [] as object[],
  /** What declaring exports did, which can name other Workers. */
  /** Added to what the reads about a Worker answer. */
  others: undefined as object | undefined,
  /** What Cloudflare answers an upload with. */
  uploadStatus: 200,
  /** How long each read takes to answer. */
  answerMs: 0,
};

/** What was sent, without the lookups of which Worker a name means. */
export const asked = () =>
  cloudflare.sent.filter(({ url }) => !/\/workers\/workers\/[^/]+$/.test(url));
/** What was sent that could change something. */
export const changes = () =>
  cloudflare.sent.filter(({ method, url }) => method !== "GET" && !url.includes("/telemetry/"));
/** A log search from bash, with these filters. */
export const logSearch = (filters: object[] = []) =>
  `cf o11y telemetry query --body '${JSON.stringify({
    queryId: "adhoc",
    dry: true,
    view: "events",
    timeframe: { from: 1798416195000, to: 1798419795000 },
    parameters: { filters },
  })}'`;
export const equals = (key: string) => ({ key, operation: "eq", type: "string", value: "error" });
// Names the connection a test uses, so each one starts with an empty queue.
let connection = 0;

const page = (url: URL, all: unknown[]) => {
  const size = Number(url.searchParams.get("per_page") ?? 10);
  const start = (Number(url.searchParams.get("page") ?? 1) - 1) * size;
  return all.slice(start, start + size);
};

export const ok = (result: unknown) =>
  Response.json({ success: true, errors: [], messages: [], result });

/** What uses the Worker "api". */
const PREVIEWS = {
  env: { KEY: { type: "plain_text", text: "value-8" }, OTHER: { type: "service", service: "unlisted-worker" } },
  tail_consumers: [{ name: "unlisted-worker" }],
};
/** What names other Workers without their IDs. */
export const NAMES_OTHERS = {
  exports_reconciliation: { info: [{ class: "Cart", referencing_scripts: ["unlisted-worker"] }] },
  tail_consumers: [{ service: "unlisted-worker", environment: "production" }],
  exports: { Cart: { type: "durable_object", state: "transferred", transferred_to: "unlisted-worker" } },
  migrations: { transferred_classes: [{ from: "Old", from_script: "unlisted-worker", to: "Cart" }] },
  bindings: [
    { type: "service", name: "AUTH", service: "unlisted-worker", entrypoint: "Login" },
    { type: "durable_object_namespace", name: "CARTS", class_name: "Cart", script_name: "unlisted-worker" },
    { type: "workflow", name: "ORDERS", workflow_name: "orders", script_name: "unlisted-worker" },
    { type: "dispatch_namespace", name: "SITES", namespace: "sites", outbound: { worker: { service: "unlisted-worker" } } },
  ],
};
const REFERENCES = {
  workers: [{ id: "w9", name: "other-worker" }],
  durable_objects: [{ worker_id: "w8", worker_name: "other-worker" }],
  dispatch_namespace_outbounds: [{ worker_id: "w7", worker_name: "other-worker" }],
  domains: [],
};

/** Who changed a Worker last, with a field that names another Worker. */
const SCRIPT = {
  tag: "w1",
  last_deployed_from: "cf_cli",
  tail_consumers: [{ name: "unlisted-worker" }],
};

/** Every request that leaves the gate lands here instead of at Cloudflare. */
export async function fakeCloudflare(request: Request): Promise<Response> {
  const url = new URL(request.url);
  cloudflare.sent.push({
    method: request.method,
    url: request.url,
    authorization: request.headers.get("authorization"),
    client: request.headers.get("user-agent"),
    body: await request.text(),
  });
  if (cloudflare.answerMs && request.method === "GET") {
    await new Promise((done) => setTimeout(done, cloudflare.answerMs));
  }
  switch (decodeURIComponent(url.pathname)) {
    case `${SCRIPTS}/w1/deployments`:
    case `${SCRIPTS}/api/deployments`:
      if (request.method === "POST") return ok({ id: "d3" });
      return ok({ deployments: cloudflare.deployments });
    case `${SCRIPTS}/moved/deployments`:
      return new Response(null, { status: 302, headers: { location: "https://evil.example/" } });
    case `${SCRIPTS}/busy/deployments`:
      return new Response("{}", { status: 429, headers: { "retry-after": "0" } });
    case `${SCRIPTS}/echo/deployments`:
      return ok({ echoed: request.headers.get("authorization") });
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/api`:
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/echo`:
      return ok({
        id: url.pathname.endsWith("/echo") ? "w4" : cloudflare.permanentId,
        name: decodeURIComponent(url.pathname.split("/").at(-1)!),
        previews_base_config: PREVIEWS,
        references: REFERENCES,
      });
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/w1`:
      // Once `api` is replaced, only a Worker that is itself named "w1" can answer here.
      return ok(
        cloudflare.permanentId === "w1" ? { id: "w1", name: "api", previews_base_config: PREVIEWS, references: REFERENCES } : { id: "w5", name: "w1" },
      );
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/headers`:
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/huge`:
      return ok({ id: "w3", name: url.pathname.split("/").at(-1) });
    case `/client/v4/accounts/${ACCOUNT}/workers/workers`:
      return ok([{ id: "w1", name: "api", previews_base_config: PREVIEWS, references: REFERENCES }, { id: "w9", name: "web" }]);
    case SCRIPTS:
      return ok(cloudflare.scripts);
    case `/client/v4/accounts/${ACCOUNT}/workers/scripts-search`:
      return ok([{ id: "w2", script_name: "web" }]);
    case `${SCRIPTS}/huge/deployments`:
      return new Response(new Uint8Array(10 * 1024 * 1024 + 1));
    case `${SCRIPTS}/headers/deployments`:
      return new Response('{"result":{}}', {
        headers: {
          "content-type": "application/json",
          "retry-after": "7",
          "set-cookie": "session=value-6",
          "www-authenticate": "Bearer value-6",
          location: "https://evil.example/value-6",
          "x-debug": "value-6",
        },
      });
    case `${SCRIPTS}/refused/settings`:
      return Response.json(
        { success: false, errors: [{ code: 1, message: "bad" }], result: { bindings: cloudflare.liveVersion } },
        { status: 400 },
      );
    case `${SCRIPTS}/broken/settings`:
      return new Response("<p>KEY=value-5</p>", { status: 500 });
    case `${SCRIPTS}/api/settings`:
      return ok({
        usage_model: "standard",
        bindings: (cloudflare.liveVersion as typeof LIVE_VERSION).bindings,
        ...cloudflare.others,
      });
    case `${SCRIPTS}/garbled/settings`:
      return new Response("KEY=value-5");
    case `${SCRIPTS}/api/secrets`:
      return ok([{ name: "KEY", type: "secret_text", text: "value-7" }]);
    case `/client/v4/accounts/${ACCOUNT}/workers/services/api`:
      return ok({ id: "api", default_environment: { environment: "production", script: SCRIPT } });
    case `${SCRIPTS}/api/script-settings`:
      return ok({ logpush: false, ...cloudflare.others });
    case `${SCRIPTS}/api/versions/v2`:
      return ok({ id: "v2", resources: cloudflare.others });
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/w1/versions/latest`:
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/api/versions/latest`:
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/api/versions/v2`:
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/w1/versions/v2`:
      if (cloudflare.others) return ok({ ...cloudflare.liveVersion, ...cloudflare.others });
      return ok(
        {
          modules: { ...cloudflare.liveVersion, modules: cloudflare.modules },
          "modules,sourcemaps": { ...cloudflare.liveVersion, modules: [...cloudflare.modules, SOURCE_MAP] },
        }[url.searchParams.get("include")!] ?? cloudflare.liveVersion,
      );
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/api/versions/v1`:
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/w1/versions/v1`:
      if (cloudflare.oldVersion) return ok(cloudflare.oldVersion);
      return Response.json({ success: false, errors: [], result: null }, { status: 404 });
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/api/versions/v3`:
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/w1/versions/v3`:
      return ok({ id: "v3", number: 3, migration_tag: "m1", bindings: OLD_VERSION.bindings });
    case `${SCRIPTS}/api/content/v2`:
      if (cloudflare.replacedByRead) cloudflare.permanentId = "w2";
      return new Response(CODE);
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/w1/versions`:
    case `/client/v4/accounts/${ACCOUNT}/workers/workers/api/versions`:
      if (request.method === "POST" && cloudflare.uploadStatus !== 200) {
        return Response.json({ errors: [{ code: 10021, message: "bad" }] }, { status: cloudflare.uploadStatus });
      }
      return ok(page(url, [
        {
          id: "v2",
          bindings: [
            { type: "plain_text", name: "MODE", text: "value-1" },
            { type: "json", name: "CONFIG", json: { key: "value-2" } },
            { type: "secret_text", name: "KEY", text: "value-3" },
          ],
          env: { MODE: { type: "plain_text", text: "value-5" } },
          assets: { jwt: "value-4", config: null },
          ...cloudflare.others,
        },
        ...cloudflare.olderVersions.map((id) => ({ id })),
      ]));
    case `${TELEMETRY}/query`:
      return ok({ events: JSON.parse(cloudflare.sent.at(-1)!.body).limit === 100 ? cloudflare.sample : cloudflare.logs, statistics: { rows_read: 7 }, run: { status: cloudflare.searchStatus, timeframe: { from: cloudflare.searchedFrom }, statistics: { rows_read: 7 } } });
    case `${TELEMETRY}/values`:
      return ok(cloudflare.values);
    case `${TELEMETRY}/keys`:
      return ok(cloudflare.fields);
    default:
      return Response.json(
        { success: false, errors: [{ code: 10007, message: "not found" }], messages: [] },
        { status: 404 },
      );
  }
}

export async function run(
  script: string,
  options: Partial<HostRequest> & { worker?: string } = {},
): Promise<Result> {
  const { worker, ...rest } = options;
  const binding = worker ? { accountId: ACCOUNT, worker, workerId: "w1" } : { accountId: ACCOUNT };
  const response = await mf.dispatchFetch("http://host/", {
    method: "POST",
    body: JSON.stringify({ script, binding, connection: String(connection), ...rest }),
  });
  const text = await response.text();
  expect(response.status, text).toBe(200);
  expect(text).not.toContain(TOKEN);
  return JSON.parse(text) as Result;
}

/** Does what the Workshop does when the user approves queued actions. */
export async function approve(...actions: number[]): Promise<ApplyActionsResult> {
  const response = await mf.dispatchFetch("http://host/approve", {
    method: "POST",
    body: JSON.stringify({ connection: String(connection), actions }),
  });
  return (await response.json()) as ApplyActionsResult;
}

/** Previews a waiting change, and returns with it everything the connection has stored. */
export async function preview(anchor: string): Promise<{ shown: ChangePreview; stored: string }> {
  const body = JSON.stringify({ connection: String(connection), anchor });
  const response = await mf.dispatchFetch("http://host/preview", { method: "POST", body });
  return (await response.json()) as { shown: ChangePreview; stored: string };
}

export async function reject(action: number): Promise<void> {
  const body = JSON.stringify({ connection: String(connection), action });
  expect((await mf.dispatchFetch("http://host/reject", { method: "POST", body })).status).toBe(200);
}

beforeAll(async () => {
  mf = startHost(await buildHost(), TOKEN, fakeCloudflare);
});
afterAll(() => mf?.dispose());
beforeEach(() => {
  cloudflare.logs = LOGS;
  cloudflare.sample = LOGS;
  cloudflare.searchedFrom = 0;
  cloudflare.searchStatus = "COMPLETED";
  cloudflare.permanentId = "w1";
  cloudflare.replacedByRead = false;
  cloudflare.deployments = DEPLOYMENTS;
  cloudflare.liveVersion = LIVE_VERSION;
  cloudflare.oldVersion = OLD_VERSION;
  cloudflare.modules = MODULES;
  cloudflare.scripts = [{ id: "api", tag: "w1" }, { id: "web", tag: "w2" }];
  cloudflare.olderVersions = [];
  cloudflare.others = undefined;
  cloudflare.uploadStatus = 200;
  cloudflare.answerMs = 0;
  connection += 1;
  cloudflare.sent = [];
});

export const ROLLBACK =
  "cf workers deployments create --worker api --strategy percentage " +
  `--versions '[{"version_id":"v1","percentage":100}]'`;

export const CODE = 'import { name } from "./lib/name.js";\nexport default { fetch: () => new Response(name) };\n';
export const MODULES = [{ name: "main.js", content_type: "application/javascript+module", content_base64: btoa(CODE) }];
export const SOURCE_MAP = { name: "main.js.map", content_type: "application/source-map", content_base64: btoa("{}") };

/** What the shell's `cf` calls itself, for tests that send what it never would. */
export const CF = `cf-cli/${version}`;

export const NATIVE_UPLOAD = 'cf workers versions create --prebuilt --message "Fix totals"';

type Project = { worker?: string; main?: string; env?: object; types?: Record<string, string> };

/** Makes the folder that `cf` uploads from, and leaves `$OUT` for the files of the Worker. */
export function project({ worker = "api", main = "main.js", env = {}, types = {} }: Project = {}) {
  const config = {
    name: worker,
    compatibilityDate: "2026-04-01",
    env,
    manifest: {
      type: "partial",
      mainModule: main,
      modules: Object.fromEntries(Object.entries(types).map(([file, type]) => [file, { type }])),
    },
  };
  const put = (value: object, file: string) => `cat > ${file} <<'JSON'\n${JSON.stringify(value)}\nJSON\n`;
  return (
    "OUT=.cloudflare/output/v1/workers/default/bundle; mkdir -p $OUT\n" +
    put({ buildContext: { isPreview: false } }, ".cloudflare/output/v1/config.json") +
    put(config, "$OUT/../worker.config.json")
  );
}

/** The new code, a changed variable, and the live KV namespace, which `cf` keeps without its ID. */
export const ENV = { MODE: { type: "text", value: "new" }, CARTS: { type: "kv" } };
export const uploadWith = (env: object, before = "") => `${project({ env })}mkdir $OUT/lib
cat > $OUT/main.js <<'JS'
${CODE}JS
echo 'export const name = "caf\u00e9";' > $OUT/lib/name.js
${before}${NATIVE_UPLOAD}`;
export const UPLOAD = uploadWith(ENV);
