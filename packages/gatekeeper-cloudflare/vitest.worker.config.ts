import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import capnwebValidate from "capnweb-validate/vite";
import { defineConfig } from "vitest/config";
import type { Plugin } from "vite";
import deployed from "./cloudflare.config.ts";
import { createFakeCloudflare } from "./scripts/fake-cloudflare.ts";

const { compatibilityDate, compatibilityFlags } = deployed.worker;
const fake = createFakeCloudflare();
/** While set, reads of what is live wait for it, so a test can act in the middle of an approval. */
let held: Promise<void> | undefined;
let heldPath = "";
let release = () => {};

async function outbound(request: Request): Promise<Response> {
  const { pathname, searchParams } = new URL(request.url);
  switch (pathname) {
    // Hands tests what Cloudflare received.
    case "/sent":
      return Response.json(fake.sent.splice(0));
    case "/hold":
      heldPath = searchParams.get("path") ?? "/deployments";
      held = new Promise((resolve) => (release = resolve));
      return new Response();
    case "/release":
      release();
      held = undefined;
      return new Response();
  }
  const answer = await fake.handle(request);
  if (request.method === "GET" && pathname.endsWith(heldPath)) await held;
  return answer;
}

/**
 * The preview's `client.txt` is a link to its `client.js`, which Vite would follow and run. Wrangler
 * goes by the path that was imported, and ships the text.
 */
const previewText: Plugin = {
  name: "preview-text",
  enforce: "pre",
  resolveId: (source, importer) =>
    source.endsWith("/client.txt") && importer ? resolve(dirname(importer), source) : undefined,
  load: (id) =>
    id.endsWith("/client.txt")
      ? `export default ${JSON.stringify(readFileSync(id, "utf8"))};`
      : undefined,
};

/**
 * The suite that has to run in workerd, because what it covers -- the approval-queue audit on every
 * read, the collaborator ACL, and stub disposal -- is built on `RpcTarget`, `RpcStub`, and
 * `DurableObject` props. The sibling `vitest.config.ts` keeps the pure-logic tests in Node, where
 * they are far cheaper.
 */
export default defineConfig({
  plugins: [
    previewText,
    capnwebValidate(),
    cloudflareTest({
      main: "./__tests__/worker.ts",
      miniflare: {
        compatibilityDate,
        compatibilityFlags,
        // The isolate bundle is too big to send through the pool, so Miniflare loads it.
        modulesRules: [{ type: "Text", include: ["**/*.txt"] }],
        workerLoaders: { LOADER: {} },
        outboundService: outbound as never,
        // `UserAccount` refuses to refresh without client credentials; the provider itself is stubbed.
        bindings: { CLIENT_ID: "client", CLIENT_SECRET: "secret" },
        durableObjects: {
          USER_ACCOUNT: { className: "UserAccount", useSQLite: true },
          OBSERVABILITY_GATEKEEPER: {
            className: "CloudflareObservabilityGatekeeper",
            useSQLite: true,
          },
          WORKERS_GATEKEEPER: { className: "CloudflareWorkersGatekeeper", useSQLite: true },
          WORKSHOP: { className: "Workshop", useSQLite: true },
          // The gatekeeper DO reads `ctx.props`, and a `DurableObjectClass` carrying props is only
          // reachable through `ctx.facets` -- so the tests drive it from a hook Durable Object,
          // exactly as the overseer does in production, rather than a plain namespace binding.
          TEST_HOOKS: { className: "TestHooks", useSQLite: true },
        },
      },
    }),
  ],
  test: {
    // Vitest's module cache returns `.txt` modules under ids the Text rule cannot load.
    fsModuleCache: false,
    testTimeout: 60_000,
    hookTimeout: 60_000,
    include: ["__tests__/workerd/*.test.ts"],
    // Asserts the pool actually started, rather than trusting a green run to mean workerd.
    setupFiles: ["@gadgets/scripts/assert-workerd"],
  },
});
