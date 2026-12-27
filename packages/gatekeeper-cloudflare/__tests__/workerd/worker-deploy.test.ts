// Changing a Worker end to end: from the session call, through approval, to what Cloudflare is sent.
import { env, runInDurableObject } from "cloudflare:test";
import { RpcStub, RpcTarget } from "cloudflare:workers";
import type { ActionDescription, GitCache, ObservationDescription } from "@gadgets/workshop-shared/gatekeeper";
import { afterEach, describe, expect, it, vi } from "vitest";
import { persistentScopesForResources } from "../../src/oauth";
import { WORKER_DEPLOY_RESOURCE, WORKER_SCRIPT_RESOURCE, workerDeployUrl, workerScriptUrl, workerSubresourceId } from "../../src/resources";
import type { CloudflareWorkerDeploySession } from "../../src/worker-script-types";
import type { CloudflareWorkerScriptGatekeeper, TestExports, UserAccount } from "../worker.js";

const ACCOUNT_ID = "0123456789abcdef0123456789abcdef";
const WORKER_ID = "a".repeat(32);
const BASE_ID = "11111111-2222-3333-4444-555555555555";
const NEW_ID = "66666666-7777-8888-9999-000000000000";
const SECRET = "do-not-disclose";
const VERSIONS = `workers/${WORKER_ID}/versions`;
const DEPLOYMENTS = "scripts/api-worker/deployments";
const LIVE = `${DEPLOYMENTS}?page=1&per_page=1`;
const BRANCH = { branch: null };

const settings = {
  compatibility_date: "2026-11-01", compatibility_flags: ["nodejs_compat"],
  limits: { cpu_ms: 50 }, placement: { mode: "smart" }, usage_model: "standard",
  cache_options: { enabled: true },
  package_dependencies: [{ name: "hono", packageJsonVersion: "^4", installedVersion: "4.6.0" }],
};
const wasm = { name: "tiny.wasm", content_type: "application/wasm", content_base64: "AGFzbQ==" };
const base = {
  id: BASE_ID, number: 3, created_on: "2026-12-01T00:00:00Z", source: "wrangler", urls: [],
  author_email: "a@example.com", startup_time_ms: 1, main_module: "index.js", ...settings,
  annotations: { "workers/message": "old" }, containers: [],
  bindings: [{ name: "KEY", type: "plain_text", text: SECRET }, { name: "DB", type: "d1", id: "x" }],
  env: { KEY: { type: "plain_text", text: SECRET } },
  modules: [
    { name: "index.js", content_type: "application/javascript+module", content_base64: btoa("old") },
    wasm,
  ],
};
const worker = { id: WORKER_ID, name: "api-worker", updated_on: "2026-12-02T00:00:00Z" };
const live = { id: "d1", created_on: "2026-12-02T00:00:00Z", source: "api", strategy: "percentage",
  versions: [{ version_id: BASE_ID, percentage: 100 }] };

type Sent = { path: string; body: any };
const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
const fail = (status: number, code: number) => Response.json(
  { success: false, errors: [{ code, message: "refused" }], messages: [], result: null }, { status });

/** Answers Cloudflare's API and returns every write it was sent. */
function cloudflare(replies: Record<string, () => Response> = {}): Sent[] {
  const all: Record<string, () => Response> = {
    "workers/api-worker": () => ok(worker),
    [`workers/${WORKER_ID}`]: () => ok(worker),
    [`${VERSIONS}/${BASE_ID}`]: () => ok({ ...base, modules: undefined }),
    [`${VERSIONS}/${BASE_ID}?include=modules%2Csourcemaps`]: () => ok(base),
    [`${VERSIONS}/${NEW_ID}`]: () => ok({ ...base, id: NEW_ID, number: 4, modules: undefined }),
    [LIVE]: () => ok({ deployments: [live] }),
    [`POST ${VERSIONS}?deploy=false`]: () => ok({ ...base, id: NEW_ID, number: 4 }),
    [`POST ${DEPLOYMENTS}`]: () => ok({ ...live, id: "77777777-8888-9999-aaaa-bbbbbbbbbbbb" }),
    ...replies,
  };
  const sent: Sent[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo, init?: RequestInit) => {
    const request = new Request(input, init);
    const { pathname, search } = new URL(request.url);
    const path = (pathname + search).split(`/accounts/${ACCOUNT_ID}/workers/`)[1]!;
    if (request.method !== "GET") sent.push({ path, body: await request.json() });
    return all[request.method === "GET" ? path : `${request.method} ${path}`]?.() ?? fail(404, 10007);
  }));
  return sent;
}

class TestQueue extends RpcTarget {
  readonly submitted: { id: number; description: ActionDescription }[] = [];
  readonly observed: string[] = [];
  refuseReads = false;
  async authorizeObservation({ subresources }: ObservationDescription): Promise<void> {
    if (this.refuseReads) throw new Error("Not everyone here may see this.");
    this.observed.push(...subresources ?? []);
  }
  async submitAction(id: number, description: ActionDescription): Promise<void> {
    this.submitted.push({ id, description });
  }
  async holdsAction(id: number): Promise<boolean> {
    return this.submitted.some(action => action.id === id);
  }
}

class NoGitCache extends RpcTarget {}

let accounts = 0;

type Opened = {
  session: CloudflareWorkerDeploySession;
  queue: TestQueue;
  gatekeeper: CloudflareWorkerScriptGatekeeper;
  /** Approves everything submitted, and returns what applying it reported. */
  attempt(): Promise<unknown>;
  /** Approves everything submitted, all of which must succeed. */
  approve(): Promise<void>;
};

/** Connects the Worker at `url` for an account granted `scopes`. */
function connected<R>(
  test: (opened: Opened) => Promise<R>,
  { url = workerDeployUrl(ACCOUNT_ID, "api-worker"), scopes = persistentScopesForResources([WORKER_DEPLOY_RESOURCE.urlPattern]) } = {},
): Promise<R> {
  return runInDurableObject(env.USER_ACCOUNT.getByName(`worker-deploy-${accounts++}`),
    async (_: UserAccount, { storage, exports, facets, id }) => {
      storage.kv.put("refreshToken", "refresh-1");
      storage.kv.put("accessToken", { token: "access-1", expires: Date.now() + 86_400_000 });
      storage.kv.put("grantedScopes", scopes);
      const user = (exports as unknown as TestExports)
        .GatekeeperUserImpl({ props: { userObjectId: id.toString() } });
      const { class: cls } = await user.getGatekeeperClassFor(url);
      const gatekeeper = facets.get<CloudflareWorkerScriptGatekeeper>("gatekeeper",
        () => ({ class: cls as DurableObjectClass<CloudflareWorkerScriptGatekeeper> }));
      const queue = new TestQueue();
      using session = await gatekeeper.startSession(new RpcStub(queue) as never, BRANCH);
      const attempt = async () => await gatekeeper.applyActions(BRANCH,
        queue.submitted.map(({ id: action }) => action),
        new RpcStub(new NoGitCache()) as unknown as RpcStub<GitCache>);
      return await test({
        session: session as unknown as CloudflareWorkerDeploySession,
        queue,
        gatekeeper: gatekeeper as unknown as CloudflareWorkerScriptGatekeeper,
        attempt,
        approve: async () => expect(await attempt()).not.toHaveProperty("failed"),
      });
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

const change = {
  baseVersionId: BASE_ID, modules: [{ name: "index.js", content: "export default 'é'" }],
  message: "Fix it",
};

afterEach(() => vi.unstubAllGlobals());

describe("connecting a Worker to deploy it", () => {
  it("needs the permission to edit Workers", async () => {
    cloudflare();
    expect(await failure(() => connected(async () => {}, {
      scopes: persistentScopesForResources([WORKER_SCRIPT_RESOURCE.urlPattern]) })))
      .toContain("Reconnect Cloudflare to allow uploading");
  });

  it("gives a read-only connection nothing to change the Worker with", async () => {
    const sent = cloudflare();
    await connected(async ({ session, gatekeeper, queue }) => {
      expect((await gatekeeper.describe()).tsType).toBe("CloudflareWorkerScriptSession");
      await failure(() => session.uploadVersion(change));
      await failure(() => session.deployVersion({ versionId: NEW_ID, message: "Ship" }));
      expect(queue.submitted).toEqual([]);
    }, { url: workerScriptUrl(ACCOUNT_ID, "api-worker") });
    expect(sent).toEqual([]);
  });
});

describe("uploading a version", () => {
  it("sends only the new code once approved, keeping everything else", async () => {
    const sent = cloudflare();
    await connected(async ({ session, queue, approve, gatekeeper }) => {
      expect((await gatekeeper.describe()).tsType).toBe("CloudflareWorkerDeploySession");
      await session.uploadVersion(change);
      expect(sent).toEqual([]);
      const { description } = queue.submitted[0]!;
      expect(description).toMatchObject({
        actionKind: { tag: "worker.version.upload" }, autoApprovable: false, awaitDecision: true });
      expect(JSON.stringify(description)).toContain("export default 'é'");
      expect(JSON.stringify(description)).toContain('"value":"index.js"');
      expect(JSON.stringify(description)).not.toContain(SECRET);
      await approve();
    });
    expect(sent).toEqual([{
      path: `${VERSIONS}?deploy=false`,
      body: {
        ...settings,
        main_module: "index.js",
        modules: [
          { ...base.modules[0], content_base64: btoa("export default '\u00c3\u00a9'") }, wasm,
        ],
        bindings: [
          { type: "inherit", name: "KEY", version_id: BASE_ID },
          { type: "inherit", name: "DB", version_id: BASE_ID },
        ],
        annotations: { "workers/message": "Fix it" },
      },
    }]);
  });

  it.each([
    ["assets", { config: {} }], ["migration_tag", "v1"], ["exports", { A: {} }],
    ["containers", [{ class_name: "A" }]], ["a_setting_added_later", true],
  ])("refuses a Worker whose %s would be lost", async (key, value) => {
    cloudflare({ [`${VERSIONS}/${BASE_ID}?include=modules%2Csourcemaps`]: () => ok({ ...base, [key]: value }) });
    await connected(async ({ session, queue }) => {
      expect(await failure(() => session.uploadVersion(change))).toContain(key);
      expect(queue.submitted).toEqual([]);
    });
  });

  it("gives only the upload itself longer to finish", async () => {
    const sent = cloudflare();
    const limits = vi.spyOn(AbortSignal, "timeout");
    try {
      await connected(async ({ session, approve }) => {
        await session.uploadVersion(change);
        await approve();
      });
      expect(sent).toHaveLength(1);
      const used = limits.mock.calls.map(([ms]) => ms);
      expect(used.pop()).toBe(60_000);
      expect(new Set(used)).toEqual(new Set([30_000]));
    } finally {
      limits.mockRestore();
    }
  });

  it("keeps the source maps of the modules it doesn't replace", async () => {
    const map = (name: string) =>
      ({ name, content_type: "application/source-map", content_base64: btoa("{}") });
    const other = { ...base.modules[0]!, name: "other.js" };
    const sent = cloudflare({ [`${VERSIONS}/${BASE_ID}?include=modules%2Csourcemaps`]: () => ok({
      ...base, modules: [...base.modules, map("index.js.map"), other, map("other.js.map")] }) });
    await connected(async ({ session, approve }) => {
      await session.uploadVersion(change);
      await approve();
      await session.uploadVersion({
        ...change, modules: [...change.modules, { name: "index.js.map", content: "new" }] });
      await approve();
    });
    expect(sent[0]!.body.modules.map(({ name }: { name: string }) => name))
      .toEqual(["index.js", "tiny.wasm", "other.js", "other.js.map"]);
    expect(sent[1]!.body.modules).toContainEqual({ ...map("index.js.map"), content_base64: btoa("new") });
  });

  it("keeps a module that is only named like a source map", async () => {
    const data = { name: "index.js.map", content_type: "text/plain", content_base64: btoa("x") };
    const sent = cloudflare({ [`${VERSIONS}/${BASE_ID}?include=modules%2Csourcemaps`]: () =>
      ok({ ...base, modules: [...base.modules, data] }) });
    await connected(async ({ session, approve }) => {
      await session.uploadVersion(change);
      await approve();
    });
    expect(sent[0]!.body.modules).toContainEqual(data);
  });

  it.each([
    ["no module", { modules: [] }, "at least one module"],
    ["an unknown module", { modules: [{ name: "x.js", content: "" }] }, "no module by that name"],
    ["a binary module", { modules: [{ name: "tiny.wasm", content: "text" }] }, "binary module"],
    ["a module twice", { modules: [change.modules[0]!, change.modules[0]!] }, "only once"],
    ["too much code", { modules: [{ name: "index.js", content: "x".repeat(900_001) }] }, "900,000"],
    ["more than it could read back", { modules: [{ name: "index.js", content: "字".repeat(700_000) }] }, "2 MB"],
    ["no message", { message: " " }, "1 to 100"],
  ])("refuses %s", async (_, input, message) => {
    cloudflare();
    await connected(async ({ session, queue }) => {
      expect(await failure(() => session.uploadVersion({ ...change, ...input }))).toContain(message);
      expect(queue.submitted).toEqual([]);
    });
  });

  it("isn't stopped by a source map larger than the code may be", async () => {
    const map = { name: "index.js.map", content_type: "application/source-map" };
    const maps = [map, { ...map, name: "tiny.wasm.map" }]
      .map(module => ({ ...module, content_base64: "A".repeat(3 * 1024 * 1024) }));
    const sent = cloudflare({ [`${VERSIONS}/${BASE_ID}?include=modules%2Csourcemaps`]: () =>
      ok({ ...base, modules: [...base.modules, ...maps] }) });
    await connected(async ({ session, queue, approve }) => {
      await session.uploadVersion(change);
      expect(JSON.stringify(queue.submitted[0]!.description)).toContain("loses its old source map");
      await approve();
    });
    expect(sent[0]!.body.modules).toHaveLength(3);
  });

  it("stores the most code it accepts, whatever the alphabet", async () => {
    const sent = cloudflare();
    await connected(async ({ session, approve }) => {
      await session.uploadVersion(
        { ...change, modules: [{ name: "index.js", content: "ж".repeat(900_000) }] });
      await approve();
    });
    expect(sent).toHaveLength(1);
  });
});

describe("deploying a version", () => {
  const ship = { versionId: NEW_ID, message: "Ship it" };

  it("sends all traffic to it once approved", async () => {
    const sent = cloudflare();
    await connected(async ({ session, queue, approve }) => {
      await session.deployVersion(ship);
      expect(sent).toEqual([]);
      const { description } = queue.submitted[0]!;
      expect(description).toMatchObject({
        actionKind: { tag: "worker.deployment.deploy" }, autoApprovable: false, awaitDecision: true });
      expect(JSON.stringify(description)).toContain(`${BASE_ID} (100% of traffic)`);
      await approve();
    });
    expect(sent).toEqual([{ path: DEPLOYMENTS, body: {
      strategy: "percentage", versions: [{ version_id: NEW_ID, percentage: 100 }],
      annotations: { "workers/message": "Ship it" },
    } }]);
  });

  it("changes nothing when something else was deployed while it waited", async () => {
    let id = "d1";
    const sent = cloudflare({ [LIVE]: () => ok({ deployments: [{ ...live, id }] }) });
    await connected(async ({ session, attempt }) => {
      await session.deployVersion(ship);
      id = "hotfix";
      expect(JSON.stringify(await attempt())).toContain("Another version was deployed");
    });
    expect(sent).toEqual([]);
  });

  it("makes the first deployment of a Worker", async () => {
    const sent = cloudflare({ [LIVE]: () => ok({ deployments: [] }) });
    await connected(async ({ session, approve }) => {
      await session.deployVersion(ship);
      await approve();
    });
    expect(sent).toHaveLength(1);
  });

  it("refuses a version whose Durable Object migrations haven't run", async () => {
    const migrations = { new_tag: "v2", deleted_classes: ["Room"] };
    let version: object = { ...base, id: NEW_ID, modules: undefined, migrations };
    cloudflare({ [`${VERSIONS}/${NEW_ID}`]: () => ok(version) });
    await connected(async ({ session, queue }) => {
      expect(await failure(() => session.deployVersion(ship))).toContain("can delete stored data");
      expect(queue.submitted).toEqual([]);
      version = { ...version, migration_tag: "v2" };
      await session.deployVersion(ship);
      expect(queue.submitted).toHaveLength(1);
    });
  });

  it("refuses a version that is already live", async () => {
    cloudflare();
    await connected(async ({ session, queue }) => {
      expect(await failure(() => session.deployVersion({ ...ship, versionId: BASE_ID })))
        .toContain("already serves");
      expect(queue.submitted).toEqual([]);
    });
  });
});

describe("what a change reads", () => {
  const missing = { ...change, modules: [{ name: "x.js", content: "" }] };

  it("is recorded before a prompt or an error shows it", async () => {
    cloudflare();
    await connected(async ({ session, queue }) => {
      const worker = { accountId: ACCOUNT_ID, workerId: WORKER_ID };
      await failure(() => session.uploadVersion(missing));
      expect(queue.observed).toEqual(
        [workerSubresourceId({ ...worker, kind: "worker-source", versionId: BASE_ID })]);
      await session.deployVersion({ versionId: NEW_ID, message: "Ship" });
      expect(queue.observed.slice(1)).toEqual(
        [workerSubresourceId({ ...worker, kind: "worker-version" })]);
    });
  });

  it("stays private when someone in the workspace may not see it", async () => {
    cloudflare();
    await connected(async ({ session, queue }) => {
      queue.refuseReads = true;
      for (const call of [
        () => session.uploadVersion(missing), () => session.uploadVersion(change),
        () => session.deployVersion({ versionId: NEW_ID, message: "Ship" }),
        () => session.deployVersion({ versionId: BASE_ID, message: "Ship" }),
      ]) expect(await failure(call)).toContain("Not everyone here may see this.");
      expect(queue.submitted).toEqual([]);
    });
  });
});

describe("when Cloudflare doesn't confirm a change", () => {
  it.each([
    ["uploadVersion", change, `POST ${VERSIONS}?deploy=false`],
    ["deployVersion", { versionId: NEW_ID, message: "Ship" }, `POST ${DEPLOYMENTS}`],
  ] as const)("doesn't send %s twice", async (method, input, route) => {
    const sent = cloudflare({ [route]: () => new Response("", { status: 502 }) });
    await connected(async ({ session, attempt }) => {
      await session[method](input as never);
      expect(await attempt()).toMatchObject({ failed: { outcomeUnknown: true } });
      await attempt();
    });
    expect(sent).toHaveLength(1);
  });

  it("ends an upload whose base version was deleted while it waited", async () => {
    let deleted = false;
    const sent = cloudflare({ [`${VERSIONS}/${BASE_ID}?include=modules%2Csourcemaps`]:
      () => deleted ? fail(404, 10222) : ok(base) });
    await connected(async ({ session, attempt }) => {
      await session.uploadVersion(change);
      deleted = true;
      expect(JSON.stringify(await attempt())).toContain("was deleted, so nothing was uploaded");
      // Finished, so approving again must not upload even if the version could be read.
      deleted = false;
      await attempt();
      expect(sent).toEqual([]);
    });
  });

  it("can be approved again when the reads before the change fail", async () => {
    let down = false;
    const sent = cloudflare({ [`${VERSIONS}/${BASE_ID}?include=modules%2Csourcemaps`]:
      () => down ? new Response("", { status: 503 }) : ok(base) });
    await connected(async ({ session, attempt, approve }) => {
      await session.uploadVersion(change);
      down = true;
      await attempt();
      expect(sent).toEqual([]);
      down = false;
      await approve();
    });
    expect(sent).toHaveLength(1);
  });
});
