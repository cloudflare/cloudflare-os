// The Worker binding end to end: from the URL a user picks, through reads of a stubbed Cloudflare, to
// what the approval queue records and which collaborators may then see it.

import { env, runInDurableObject } from "cloudflare:test";
import { RpcStub, RpcTarget } from "cloudflare:workers";
import type { GatekeeperUserVerifier } from "@gadgets/workshop-shared/gatekeeper";
import { afterEach, describe, expect, it, vi } from "vitest";
import { persistentScopesForResources } from "../../src/oauth";
import { WORKER_OBSERVABILITY_RESOURCE, WORKER_SCRIPT_RESOURCE, workerScriptUrl, type WorkerSubresource } from "../../src/resources";
import { CloudflareWorkerScriptConfiguratorUI } from "../../src/cloudflare-configurators";
import type { CloudflareWorkerScriptSession } from "../../src/worker-script-types";
import type { CloudflareWorkerScriptGatekeeper, TestExports, UserAccount } from "../worker.js";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const WORKER_ID = "a".repeat(32);
const VERSION_ID = "11111111-2222-3333-4444-555555555555";
const WORKER = `account/${ACCOUNT_ID}/worker/${WORKER_ID}`;
const CONFIGURATION = `account/${ACCOUNT_ID}/worker-version/${WORKER_ID}`;
const SOURCE = `account/${ACCOUNT_ID}/worker-source/${WORKER_ID}/version/${VERSION_ID}`;
const SECRET = "do-not-disclose";

const worker = {
  id: WORKER_ID, name: "api-worker", observability: { enabled: true }, updated_on: "2026-12-02T00:00:00Z",
  subdomain: { enabled: true, previews_enabled: false, url: "https://api-worker.me.workers.dev" },
  previews_base_config: { env: { KEY: { type: "plain_text", text: SECRET } } },
};
const version = {
  id: VERSION_ID, number: 3, created_on: "2026-12-01T00:00:00Z", source: "wrangler", urls: [],
  annotations: { "workers/message": "ship it" }, main_module: "index.js",
  compatibility_date: "2026-11-01", limits: { cpu_ms: 50 }, assets: { jwt: SECRET },
  env: { KEY: { type: "plain_text", text: SECRET } },
  bindings: [{ name: "KEY", type: "plain_text", text: SECRET }],
};
const module = (name: string, content_type: string, content: string) =>
  ({ name, content_type, content_base64: btoa(content) });
const source = {
  ...version,
  modules: [
    module("index.js", "application/javascript+module", "export default {}"),
    module("tiny.wasm", "application/wasm", "\0asm\x01\0\0\0"),
    module("logo.png", "application/octet-stream", "\x89PNG"),
  ],
};
const deployment = {
  id: "d1", created_on: "2026-12-02T00:00:00Z", source: "api", strategy: "percentage",
  versions: [{ version_id: VERSION_ID, percentage: 100 }],
};

const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
const fail = (status: number, code: number) => Response.json(
  { success: false, errors: [{ code, message: "refused" }], messages: [], result: null }, { status });

/** Answers reads by their path after `/workers/`, query included, or with Cloudflare's 404. */
function cloudflare(replies: Record<string, () => Response>): string[] {
  const asked: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo, init?: RequestInit) => {
    const { pathname, search } = new URL(new Request(input, init).url);
    const path = (pathname + search).split(`/accounts/${ACCOUNT_ID}/workers/`)[1]!;
    asked.push(path);
    return replies[path]?.() ?? fail(404, path.includes("/versions/") ? 10222 : 10007);
  }));
  return asked;
}
const BASE = `workers/${WORKER_ID}`;
const DEPLOYMENTS = "scripts/api-worker/deployments?page=1&per_page=20";
const healthy = {
  "workers/api-worker": () => ok(worker),
  [BASE]: () => ok(worker),
  [`${BASE}/versions/latest`]: () => ok(version),
  [`${BASE}/versions/latest?include=modules`]: () => ok(source),
  [`${BASE}/versions/${VERSION_ID}`]: () => ok(version),
  [`${BASE}/versions/${VERSION_ID}?include=modules`]: () => ok(source),
  [`${BASE}/versions?page=1&per_page=20`]: () => ok([version]),
  [DEPLOYMENTS]: () => ok({ deployments: [deployment] }),
};

class TestQueue extends RpcTarget {
  readonly reported: Array<string[] | undefined> = [];
  constructor(private readonly refuse = false) { super(); }
  async authorizeObservation(entry: { subresources?: string[] }): Promise<void> {
    if (this.refuse) throw new Error("not recorded");
    this.reported.push(entry.subresources);
  }
}

afterEach(() => vi.unstubAllGlobals());

let accounts = 0;
/** Runs `test` in an account that granted every resource, or `scopes`. */
function inAccount<R>(
  test: (account: UserAccount, state: DurableObjectState) => Promise<R>,
  scopes = persistentScopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern]),
): Promise<R> {
  return runInDurableObject(env.USER_ACCOUNT.getByName(`worker-script-${accounts++}`),
    async (account: UserAccount, state) => {
      state.storage.kv.put("refreshToken", "refresh-1");
      state.storage.kv.put("accessToken", { token: "access-1", expires: Date.now() + 86_400_000 });
      state.storage.kv.put("grantedScopes", scopes);
      return test(account, state);
    });
}

/** Connects the Worker a user picked by URL and opens the gatekeeper that binding would use. */
async function connect({ exports, facets, id }: DurableObjectState) {
  const user = (exports as unknown as TestExports)
    .GatekeeperUserImpl({ props: { userObjectId: id.toString() } });
  const { class: cls, resource } =
    await user.getGatekeeperClassFor(workerScriptUrl(ACCOUNT_ID, "api-worker"));
  expect(resource.id).toBe("worker-script");
  return facets.get<CloudflareWorkerScriptGatekeeper>("gatekeeper",
    () => ({ class: cls as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }));
}

function inSession<R>(
  test: (session: CloudflareWorkerScriptSession, queue: TestQueue) => Promise<R>,
  queue = new TestQueue(),
): Promise<R> {
  return inAccount(async (_, state) => {
    const gatekeeper = await connect(state);
    using session = await gatekeeper.startSession(
      new RpcStub(queue) as never);
    return await test(session as unknown as CloudflareWorkerScriptSession, queue);
  });
}

/** The message a call over RPC fails with. Awaited directly, since `rejects` leaves it unhandled. */
async function failure(call: () => Promise<unknown>): Promise<string> {
  try {
    await call();
  } catch (error) {
    return (error as Error).message;
  }
  throw new Error("Expected a failure.");
}

describe("reading a Worker", () => {
  it("reads the settings of a Worker with as many variables as Cloudflare allows", async () => {
    const env = Object.fromEntries(Array.from({ length: 128 }, (_, i) =>
      [`VAR_${i}`, { type: "plain_text", text: "x".repeat(5_000) }]));
    const bindings = Object.entries(env).map(([name, value]) => ({ name, ...value }));
    cloudflare({ ...healthy, [`${BASE}/versions/latest`]: () => ok({ ...version, env, bindings }) });
    await inSession(async session =>
      expect((await session.getSettings()).bindings).toHaveLength(128));
  });

  it("replaces a token Cloudflare rejects before it expires", async () => {
    cloudflare(healthy);
    await inSession(async session => {
      const answer = fetch;
      let refreshes = 0;
      vi.stubGlobal("fetch", async (input: RequestInfo, init?: RequestInit) => {
        const request = new Request(input, init);
        if (request.url.endsWith("/oauth2/token")) {
          refreshes++;
          return Response.json({ access_token: "access-2", token_type: "bearer", expires_in: 3600 });
        }
        return request.headers.get("authorization") === "Bearer access-2"
          ? answer(input, init) : fail(401, 10000);
      });
      expect(await session.getSettings()).toMatchObject({ scriptName: "api-worker" });
      expect(refreshes).toBe(1);
    });
  });

  it("doesn't connect a Worker unless the grant covers its source too", async () => {
    const asked = cloudflare(healthy);
    await inAccount(async (_, state) => {
      expect(await failure(() => connect(state))).toContain("Reconnect Cloudflare");
    }, persistentScopesForResources([WORKER_OBSERVABILITY_RESOURCE.urlPattern]));
    expect(asked).toEqual([]);
  });

  it.each<[string, (session: CloudflareWorkerScriptSession) => Promise<unknown>, string, unknown]>([
    ["settings", s => s.getSettings(), CONFIGURATION, {
      versionId: VERSION_ID,
      scriptName: "api-worker", logsEnabled: true,
      compatibilityDate: "2026-11-01", compatibilityFlags: [], limits: { cpuMs: 50 },
      bindings: [{ name: "KEY", type: "plain_text" }],
    }],
    ["workers.dev status", s => s.getSubdomain(), WORKER, {
      enabled: true, previewsEnabled: false, url: "https://api-worker.me.workers.dev",
    }],
    ["versions", s => s.listVersions(), WORKER, [{
      id: VERSION_ID, number: 3, createdOn: "2026-12-01T00:00:00Z", source: "wrangler",
      message: "ship it",
    }]],
    ["a version", s => s.getVersion(VERSION_ID), CONFIGURATION, {
      id: VERSION_ID, number: 3, createdOn: "2026-12-01T00:00:00Z", source: "wrangler",
      message: "ship it", compatibilityDate: "2026-11-01", compatibilityFlags: [],
      limits: { cpuMs: 50 }, bindings: [{ name: "KEY", type: "plain_text" }],
    }],
    ["deployments", s => s.listDeployments(), WORKER, [{
      id: "d1", createdOn: "2026-12-02T00:00:00Z", source: "api",
      versions: [{ versionId: VERSION_ID, percentage: 100 }],
    }]],
    ["source", s => s.getScriptContent(), SOURCE, {
      versionId: VERSION_ID, mainModule: "index.js", modules: [
        { name: "index.js", contentType: "application/javascript+module", sizeBytes: 17,
          content: "export default {}" },
        { name: "tiny.wasm", contentType: "application/wasm", sizeBytes: 8 },
        { name: "logo.png", contentType: "application/octet-stream", sizeBytes: 4 },
      ],
    }],
  ])("returns %s without binding values, and only once recorded", async (_, read, id, expected) => {
    cloudflare(healthy);
    await inSession(async (session, queue) => {
      expect(await read(session)).toEqual(expected);
      expect(queue.reported).toEqual([[id]]);
    });
    await inSession(async session =>
      expect(await failure(() => read(session))).toBe("not recorded"), new TestQueue(true));
  });

  it("reads a Worker with nothing uploaded yet as empty", async () => {
    cloudflare({ "workers/api-worker": () => ok(worker), [BASE]: () => ok(worker) });
    await inSession(async (session, queue) => {
      expect(await session.getScriptContent()).toEqual({ modules: [] });
      expect(await session.getSettings()).toMatchObject({ compatibilityFlags: [], bindings: [] });
      expect(await session.listVersions()).toEqual([]);
      expect(await session.listDeployments()).toEqual([]);
      expect(queue.reported).toEqual([[WORKER], [WORKER], [WORKER], [WORKER]]);
    });
  });

  it("refuses rather than reading as empty once the Worker is gone", async () => {
    cloudflare({ "workers/api-worker": () => ok(worker) });
    await inSession(async (session, queue) => {
      for (const read of [
        () => session.getScriptContent(), () => session.getSettings(),
        () => session.listVersions(), () => session.listDeployments(),
      ]) expect(await failure(read)).toContain("This Worker was deleted");
      expect(queue.reported).toEqual([]);
    });
  });

  it("refuses to read another Worker whose name is this one's ID", async () => {
    cloudflare({ ...healthy, [BASE]: () => ok({ ...worker, id: "b".repeat(32), name: WORKER_ID }) });
    await inSession(async (session, queue) => {
      for (const read of [
        () => session.getScriptContent(), () => session.getSettings(), () => session.getSubdomain(),
        () => session.listVersions(), () => session.getVersion(VERSION_ID),
        () => session.listDeployments(),
      ]) expect(await failure(read)).toContain("This Worker was deleted");
      expect(queue.reported).toEqual([]);
    });
  });

  it("reports no source for a Worker of static assets alone", async () => {
    cloudflare({ ...healthy,
      [`${BASE}/versions/latest?include=modules`]: () => ok({ ...version, modules: [] }) });
    await inSession(async (session, queue) => {
      expect((await session.getScriptContent()).modules).toEqual([]);
      expect(queue.reported).toEqual([[CONFIGURATION]]);
    });
  });

  it.each([
    [{ enabled: true, logs: { enabled: false } }, false],
    [{ logs: { enabled: true } }, true],
    [{ logs: { enabled: true, persist: false } }, false],
    [{ enabled: true, logs: { persist: false } }, false],
    [{}, false],
  ])("reads the logs setting from %j", async (observability, logsEnabled) => {
    cloudflare({ ...healthy, [BASE]: () => ok({ ...worker, observability }) });
    await inSession(async session =>
      expect(await session.getSettings()).toMatchObject({ logsEnabled }));
  });

  it.each([
    ["has lost its name", ["renamed", "renamed"], 'no longer named "api-worker"'],
    ["got its name back during the read", ["renamed", "api-worker"], 'no longer named "api-worker"'],
    ["lost its name during the read", ["api-worker", "renamed"], 'no longer named "api-worker"'],
    ["changed during the read", ["api-worker", "api-worker"], "changed while"],
  ])("refuses deployments listed by name when the Worker %s", async (_, names, message) => {
    let reads = 0;
    cloudflare({ ...healthy, [BASE]: () =>
      ok({ ...worker, name: names[reads], updated_on: `2026-12-03T00:00:0${reads++}Z` }) });
    await inSession(async (session, queue) => {
      expect(await failure(() => session.listDeployments())).toContain(message);
      expect(queue.reported).toEqual([]);
    });
  });

  it("doesn't ask for the deployments of a name the Worker has lost", async () => {
    const asked = cloudflare({ ...healthy, [BASE]: () => ok({ ...worker, name: "renamed" }) });
    await inSession(async session => { await failure(() => session.listDeployments()); });
    expect(asked).not.toContain(DEPLOYMENTS);
  });

  it("refuses deployments when Cloudflare doesn't say when the Worker changed", async () => {
    cloudflare({ ...healthy, [BASE]: () => ok({ ...worker, updated_on: undefined }) });
    await inSession(async session =>
      expect(await failure(() => session.listDeployments())).toContain("changed while"));
  });

  it("asks Cloudflare only for a full version ID", async () => {
    const asked = cloudflare(healthy);
    await inSession(async session => {
      for (const id of ["latest", "..", VERSION_ID.slice(0, 8)]) {
        expect(await failure(() => session.getVersion(id))).toContain("full ID");
      }
    });
    expect(asked).toEqual(["workers/api-worker"]);
  });
});

describe("connecting a Worker", () => {
  it.each([
    ["it can't find", {}],
    // The lookup takes an ID as well as a name, and reports the name it found.
    ["found under another name", { "workers/api-worker": () => ok({ ...worker, name: "other" }) }],
  ])("refuses a Worker %s", async (_, replies) => {
    cloudflare(replies);
    await inAccount(async (_account, state) =>
      expect(await failure(() => connect(state))).toContain('No Worker named "api-worker"'));
  });

  it("offers each Worker once, searching by name", async () => {
    const asked = cloudflare({
      "scripts-search?name=api&order_by=name&per_page=100": () =>
        ok([{ script_name: "api-worker" }, { script_name: "api-worker" }, { script_name: "api-2" }]),
    });
    const picker = new CloudflareWorkerScriptConfiguratorUI(async () => "access-1");
    expect((await picker.listWorkers(ACCOUNT_ID, " api ")).map(({ value }) => value))
      .toEqual(["api-worker", "api-2"]);
    expect(asked).toHaveLength(1);
  });
});

describe("collaborators", () => {
  const ids = { accountId: ACCOUNT_ID, workerId: WORKER_ID };
  const all: WorkerSubresource[] = [
    { ...ids, kind: "worker" }, { ...ids, kind: "worker-version" },
    { ...ids, kind: "worker-source", versionId: VERSION_ID },
  ];
  const latest = `${BASE}/versions/latest`;
  const latestSource = `${latest}?include=modules`;
  const withSource = `${BASE}/versions/${VERSION_ID}?include=modules`;
  const refused = () => fail(403, 10000);
  const gone = () => fail(404, 10222);
  const oversized = () => new Response("x".repeat(4_000_000));

  it.each<[string, Record<string, () => Response>, boolean[]]>([
    ["can read everything", healthy, [true, true, true]],
    ["may not read versions", { ...healthy, [latest]: refused, [withSource]: refused },
      [true, false, false]],
    ["may not read the source", { ...healthy, [withSource]: refused }, [true, true, false]],
    ["is sent a version without its source", { ...healthy, [withSource]: () => ok(version) },
      [true, true, false]],
    ["can read what was read, though the latest is too large",
      { ...healthy, [latestSource]: oversized }, [true, true, true]],
    ["can read the latest source, the one read being gone", { ...healthy, [withSource]: gone },
      [true, true, true]],
    ["may not read the latest source, the one read being gone",
      { ...healthy, [withSource]: gone, [latestSource]: refused }, [true, true, false]],
    ["is sent an empty source list",
      { ...healthy, [withSource]: () => ok({ ...version, modules: [] }) }, [true, true, false]],
    ["is sent modules without their content",
      { ...healthy, [withSource]: () => ok({ ...version, modules: [{ name: "index.js" }] }) },
      [true, true, false]],
    ["finds another Worker whose name is this one's ID",
      { ...healthy, [BASE]: () => ok({ ...worker, id: "b".repeat(32) }) }, [false, false, false]],
    ["can't see the Worker", {}, [false, false, false]],
    ["is refused the Worker", { [BASE]: refused }, [false, false, false]],
  ])("answers for a collaborator who %s", async (_, replies, allowed) => {
    const asked = cloudflare(replies);
    await inAccount(async account => {
      expect(await account.checkWorkerAccess(all)).toEqual(allowed);
      const { length } = asked;
      expect(await account.checkWorkerAccess(all)).toEqual(allowed);
      expect(asked).toHaveLength(length);
    });
  });

  it.each<[string, Record<string, () => Response>]>([
    ["an error", { [BASE]: () => new Response("", { status: 500 }) }],
    ["more than it will read", { ...healthy, [withSource]: oversized }],
    ["a refusal beside an error it can't read", { [BASE]: () => Response.json({
      success: false, errors: [{ code: 10000, message: "refused" }, { message: "unknown" }], messages: [], result: null,
    }, { status: 403 }) }],
    ["a broken reply", { ...healthy, [withSource]: () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("reset")); },
    })) }],
  ])("fails rather than answers when Cloudflare sends %s", async (_, replies) => {
    cloudflare(replies);
    await inAccount(account => expect(account.checkWorkerAccess(all)).rejects.toThrow());
  });

  it.each([
    ["source", ["workers-scripts.metadata_read"], [true, true, false]],
    ["Worker", ["workers-observability.read"], [false, false, false]],
  ])("denies a connection that never granted %s access, without asking", async (_, scopes, allowed) => {
    const asked = cloudflare(healthy);
    await inAccount(async account => {
      expect(await account.checkWorkerAccess(all)).toEqual(allowed);
    }, scopes);
    expect(asked.filter(path => path.includes("modules"))).toEqual([]);
    if (!allowed.includes(true)) expect(asked).toEqual([]);
  });

  it("stops reusing an answer when a refresh mid-check drops its scope", async () => {
    const [metadata, , source] = all;
    await inAccount(async (account, { storage }) => {
      cloudflare(healthy);
      expect(await account.checkWorkerAccess([source!])).toEqual([true]);
      cloudflare({ ...healthy, [BASE]: () => {
        storage.kv.put("grantedScopes", ["workers-scripts.metadata_read"]);
        return ok(worker);
      } });
      expect(await account.checkWorkerAccess([metadata!, source!])).toEqual([true, false]);
    });
  });

  it("withdraws an answer when the scopes narrow while it was being given", async () => {
    const [, , source] = all;
    await inAccount(async (account, { storage }) => {
      cloudflare({ ...healthy, [BASE]: () => {
        storage.kv.put("grantedScopes", ["workers-scripts.metadata_read"]);
        return ok(worker);
      } });
      expect(await account.checkWorkerAccess([source!])).toEqual([false]);
    });
  });

  it("checks each collaborator's own connection for what was read", async () => {
    cloudflare(healthy);
    await inAccount(async (_, state) => {
      const gatekeeper = await connect(state);
      const { CloudflareVerifier } = state.exports as unknown as TestExports;
      const observer = (id: string, userObjectId: string) => ({
        id,
        verifier: CloudflareVerifier({ props: { userObjectId } }) as unknown as
          Fetcher<GatekeeperUserVerifier>,
      });
      const stranger = env.USER_ACCOUNT.idFromName("worker-script-stranger").toString();
      const observers = [observer("alice", state.id.toString()), observer("bob", stranger)];

      expect(await gatekeeper.verifyObserverAccess(observers, [WORKER, CONFIGURATION, SOURCE]))
        .toEqual({ allowedObserverIds: ["alice"] });
      expect(await failure(() =>
        gatekeeper.verifyObserverAccess(observers, [`account/${ACCOUNT_ID}`])))
        .toContain("Not a Cloudflare Worker subresource");
    });
  });
});
