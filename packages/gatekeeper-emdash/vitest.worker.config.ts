import { cloudflareTest } from "@cloudflare/vitest-plugin";
import capnwebValidate from "capnweb-validate/vite";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    // Keep the types.txt symlink as a text module just as Wrangler does.
    {
      name: "emdash-types",
      enforce: "pre",
      resolveId(id) {
        if (id === "./types.txt")
          return new URL("./src/types.d.ts", import.meta.url).pathname + "?raw";
      },
    },
    capnwebValidate(),
    cloudflareTest({
      main: "./__tests__/worker-fixture.js",
      additionalExports: {
        GatekeeperVendor: "WorkerEntrypoint",
        GatekeeperUserImpl: "WorkerEntrypoint",
        EmDashVerifier: "WorkerEntrypoint",
        Callback: "WorkerEntrypoint",
      },
      miniflare: {
        bindings: { BASE_URL: "https://workshop.example.org/gatekeeper/emdash///" },
        compatibilityDate: "2026-09-04",
        compatibilityFlags: ["allow_irrevocable_stub_storage", "global_fetch_strictly_public"],
        modulesRules: [
          { type: "Text", include: ["**/*.txt", "**/*.svg"] },
          { type: "CompiledWasm", include: ["**/*.wasm"] },
        ],
        durableObjects: {
          TEST: { className: "Test", useSQLite: true },
          ACCOUNT: { className: "EmDashAccount", useSQLite: true },
          FACET: { className: "EmDashGatekeeper", useSQLite: true },
        },
      },
    }),
  ],
  test: {
    include: ["__tests__/worker.test.js"],
    setupFiles: ["../../scripts/assert-workerd.ts"],
    // The MCP scenario exercises the branch harness and all 26 bindings in one Worker.
    testTimeout: 20_000,
    unstubGlobals: true,
  },
});
