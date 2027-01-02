import { cloudflareTest } from "@cloudflare/vitest-plugin";
import capnwebValidate from "capnweb-validate/vite";
import { defineConfig } from "vitest/config";
import deployed from "./cloudflare.config.ts";

const { compatibilityDate, compatibilityFlags } = deployed.worker;

/**
 * The workerd project: the account Durable Object's credentials and identity, and the gatekeeper
 * Durable Object reached through `TestHooks` (subclassing `GatekeeperTestHost`), as the overseer
 * reaches it. The `@validateRpc()` decorators are applied in-memory by the capnweb-validate plugin,
 * since `.wrangler/validate` is not built for tests.
 */
export default defineConfig({
  plugins: [
    capnwebValidate(),
    cloudflareTest({
      main: "./__tests__/worker.ts",
      miniflare: {
        compatibilityDate,
        compatibilityFlags,
        modulesRules: [{ type: "Text", include: ["**/*.txt", "**/*.svg"] }],
        durableObjects: {
          USER_ACCOUNT: { className: "UserAccount", useSQLite: true },
          TEST_GATEKEEPER: { className: "TestGatekeeper", useSQLite: true },
          TEST_HOOKS: { className: "TestHooks", useSQLite: true },
        },
        bindings: {
          BASE_URL: "http://localhost:8787/gatekeeper/cbinsights",
        },
      },
    }),
  ],
  test: {
    include: ["__tests__/*.test.ts"],
    setupFiles: ["@gadgets/scripts/assert-workerd"],
  },
});
