import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import capnwebValidate from "capnweb-validate/vite";
import { defineConfig, type Plugin } from "vitest/config";
import deployed from "./cloudflare.config.ts";

const { compatibilityDate, compatibilityFlags } = deployed.worker;

/**
 * Matches Wrangler's `{ type: "Text", globs: ["**\/*.txt"] }` rule for symlinked
 * `*-types.txt -> *-types.d.ts` files, which Vite otherwise resolves to `.d.ts` and strips
 * to an empty module.
 */
function textModulePlugin(): Plugin {
  const SUFFIX = "?cf-text-module";
  return {
    name: "cloudflare-text-modules",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.endsWith("types.txt") && importer) {
        return `${resolve(dirname(importer), source)}${SUFFIX}`;
      }
      return null;
    },
    load(id) {
      if (id.endsWith(SUFFIX)) {
        const content = readFileSync(id.slice(0, -SUFFIX.length), "utf8");
        return `export default ${JSON.stringify(content)};`;
      }
      return null;
    },
  };
}

/**
 * The suite that has to run in workerd, because what it covers -- the approval-queue audit on every
 * read, the collaborator ACL, and stub disposal -- is built on `RpcTarget`, `RpcStub`, and
 * `DurableObject` props. The sibling `vitest.config.ts` keeps the pure-logic tests in Node, where
 * they are far cheaper.
 */
export default defineConfig({
  plugins: [
    textModulePlugin(),
    capnwebValidate(),
    cloudflareTest({
      main: "./__tests__/worker.ts",
      miniflare: {
        compatibilityDate,
        compatibilityFlags,
        // `cloudflare.config.ts`'s Text-module rules, which `.txt`/`.svg` imports rely on.
        modulesRules: [{ type: "Text", include: ["**/*.txt", "**/*.svg"] }],
        // `UserAccount` refuses to refresh without client credentials; the provider itself is stubbed.
        bindings: { CLIENT_ID: "client", CLIENT_SECRET: "secret" },
        durableObjects: {
          USER_ACCOUNT: { className: "UserAccount", useSQLite: true },
          OBSERVABILITY_GATEKEEPER: {
            className: "CloudflareObservabilityGatekeeper",
            useSQLite: true,
          },
          WORKER_SCRIPT_GATEKEEPER: {
            className: "CloudflareWorkerScriptGatekeeper",
            useSQLite: true,
          },
          INSPECTABLE_WORKER_SCRIPT_GATEKEEPER: {
            className: "TestInspectableWorkerScriptGatekeeper",
            useSQLite: true,
          },
          // The gatekeeper DO reads `ctx.props`, and a `DurableObjectClass` carrying props is only
          // reachable through `ctx.facets` -- so the tests drive it from a hook Durable Object,
          // exactly as the overseer does in production, rather than a plain namespace binding.
          TEST_HOOKS: { className: "TestHooks", useSQLite: true },
        },
      },
    }),
  ],
  test: {
    include: ["__tests__/workerd/*.test.ts"],
    // Asserts the pool actually started, rather than trusting a green run to mean workerd.
    setupFiles: ["@gadgets/scripts/assert-workerd"],
  },
});
