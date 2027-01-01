// Enough of Cloudflare for the real Cloudflare gatekeeper to sign in, read one Worker and change it.
// It keeps every request that changes something, which is what a test of an approval asks about.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { RpcStub } from "capnweb";
import type { AuthenticatedApi } from "@gadgets/workshop-shared/api";
import type { GatekeeperSpec, Harness } from "../src/harness.js";
import { listConnectedAccounts, waitFor } from "../src/rpc-client.js";

const CLOUDFLARE_DIR = resolve(import.meta.dirname, "../../gatekeeper-cloudflare");
const BASE_URL = "https://workshop.test/gatekeeper/cloudflare";
const ACCOUNT = "0123456789abcdef0123456789abcdef";

/** What a user picks to let agents run `cf` on the whole account. */
export const ACCOUNT_WORKERS_URL = `https://dash.cloudflare.com/${ACCOUNT}/workers-and-pages`;
const WORKERS_RESOURCES = ["account-workers", "worker"];

/** The Cloudflare gatekeeper, from the tree `build:integration-worker` validated. */
export function cloudflareGatekeeper(): GatekeeperSpec {
  const entry = join(CLOUDFLARE_DIR, ".wrangler/validate/src/cloudflare.ts");
  if (!existsSync(entry)) {
    throw new Error(`No validated Cloudflare gatekeeper at ${entry}: run ` +
      "`vp run -F @gadgets/cloudflare-gatekeeper build:integration-worker` first.");
  }
  return {
    binding: "CLOUDFLARE",
    dir: CLOUDFLARE_DIR,
    patch: config => {
      delete config.build;
      config.vars = { ...config.vars, BASE_URL, CLIENT_ID: "fake-client", CLIENT_SECRET: "fake-secret" };
    },
  };
}

/** Connects Cloudflare with access to Workers, through the gatekeeper's own sign-in. */
export async function connectCloudflare(harness: Harness, api: RpcStub<AuthenticatedApi>) {
  const { url, nonce } = await api.connectAccount("cloudflare", WORKERS_RESOURCES);
  const begun = await harness.fetchWorker("gatekeeper-cloudflare", url, { redirect: "manual" });
  const consent = new URL(begun.headers.get("Location")!);
  // The fake grants whatever was asked for, so the code it hands back names that.
  const back = new URLSearchParams({
    code: consent.searchParams.get("scope")!,
    state: consent.searchParams.get("state")!,
  });
  const page = await harness.fetchWorker("gatekeeper-cloudflare", `${BASE_URL}/oauth?${back}`);
  const ticket = /var ticket = (".*?");\n/.exec(await page.text());
  if (!ticket) throw new Error("The handoff page carried no ticket");
  await api.completeConnectHandoff(JSON.parse(ticket[1]!), nonce);
  return await waitFor("the connected Cloudflare account", async () =>
    (await listConnectedAccounts(api)).find(account => account.vendorId === "cloudflare") ?? null);
}

const ok = (result: unknown) => Response.json({ success: true, errors: [], messages: [], result });
const notFound = () => Response.json(
  { success: false, errors: [{ code: 10007, message: "Not found" }], messages: [], result: null },
  { status: 404 });

type Version = { id: string; number: number; main_module: string; modules: unknown[]; [field: string]: unknown };

const version = (id: string, number: number): Version => ({
  id, number, bindings: [], compatibility_date: "2026-01-01", main_module: "main.js",
  modules: [{
    name: "main.js", content_type: "application/javascript+module",
    content_base64: btoa(`export default { fetch: () => new Response("${number}") };\n`),
  }],
});

/** One account with one Worker, `shop`, whose second version is live. */
export class FakeCloudflare {
  readonly versions = [
    version("b2000000-0000-4000-8000-000000000002", 2),
    version("b1000000-0000-4000-8000-000000000001", 1),
  ];
  readonly deployments = [this.#deployment(this.versions[0]!.id)];
  /** Every request that changed something, as `deploy <version>` or `upload <files>`. */
  readonly changes: string[] = [];

  #deployment(version_id: string) {
    return {
      id: crypto.randomUUID(), created_on: "2026-01-01T00:00:00Z", source: "api",
      strategy: "percentage", versions: [{ version_id, percentage: 100 }],
    };
  }

  /** The version visitors get. */
  live(): string {
    return this.deployments[0]!.versions[0]!.version_id;
  }

  readonly handler = async (
    url: URL, method: string, _headers: Headers, request: Request,
  ): Promise<Response | null> => {
    if (url.href === "https://dash.cloudflare.com/oauth2/token") {
      const scope = new URLSearchParams(await request.text()).get("code");
      return Response.json({
        access_token: "fake-token", refresh_token: "fake-refresh", expires_in: 3600, scope,
      });
    }
    if (url.hostname !== "api.cloudflare.com") return null;
    const path = url.pathname.replace("/client/v4", "");
    if (path === "/user") return ok({ id: "u1", email: "ada@example.com" });
    if (path === "/accounts") return ok([{ id: ACCOUNT, name: "Shop" }]);

    const worker = { id: "w1", name: "shop", references: {} };
    const [name, resource, id] = path.replace(`/accounts/${ACCOUNT}/workers/`, "").split("/").slice(1);
    if (name !== worker.id && name !== worker.name) return notFound();
    // What `cf` asks before it uploads.
    if (path.includes("/workers/services/")) {
      const script = { tag: worker.id, last_deployed_from: "cf_cli" };
      return ok({ default_environment: { environment: "production", script } });
    }
    if (resource === "settings") return ok({ bindings: [] });
    if (resource === undefined) return ok(worker);
    if (method === "POST") {
      const body = await request.json() as
        { modules: { name: string }[]; main_module: string; versions: { version_id: string }[] };
      if (resource === "deployments") {
        const [{ version_id }] = body.versions as [{ version_id: string }];
        this.changes.push(`deploy ${version_id}`);
        this.deployments.unshift(this.#deployment(version_id));
        return ok(this.deployments[0]);
      }
      this.changes.push(`upload ${body.modules.map(module => module.name).join(" ")}`);
      this.versions.unshift({ ...body, id: crypto.randomUUID(), number: this.versions.length + 1 });
      return ok(this.versions[0]);
    }
    if (resource === "deployments") return ok({ deployments: this.deployments });
    return id === undefined
      ? ok(this.versions)
      : ok(this.versions.find(({ id: known }) => known === id));
  };
}
