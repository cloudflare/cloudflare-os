import { cloudflareTest } from "@cloudflare/vitest-plugin";
import capnwebValidate from "capnweb-validate/vite";
import { defineConfig } from "vitest/config";

/** These suites require workerd-only APIs and persistent verifier-stub storage. */
export default defineConfig({
  plugins: [capnwebValidate(), cloudflareTest({
    main: "./__tests__/workerd/worker.ts",
    miniflare: {
      compatibilityDate: "2026-09-04",
      compatibilityFlags: ["allow_irrevocable_stub_storage"],
      durableObjects: {
        TRACKER_HOST: { className: "TrackerHost", useSQLite: true },
        HOOK_HOST: { className: "HookHost", useSQLite: true },
        CONFORMANCE_ACCOUNT: { className: "ConformanceAccount", useSQLite: true },
        CONFORMANCE_RESOURCE: { className: "ConformanceResource", useSQLite: true },
        BRANCH_GATEKEEPER: { className: "BranchGatekeeper", useSQLite: true },
        SCRIPTED_FACET: { className: "ScriptedGatekeeperFacet", useSQLite: true },
        TEST_HOST: { className: "TestHostFixture", useSQLite: true },
        STORAGE_HOST: { className: "StorageHost", useSQLite: true },
      },
    },
  })],
  test: {
    include: ["__tests__/workerd/*.test.ts"],
    setupFiles: ["@gadgets/scripts/assert-workerd"],
  },
});
