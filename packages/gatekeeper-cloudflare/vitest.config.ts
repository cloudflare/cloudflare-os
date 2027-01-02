import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["__tests__/*.test.ts", "__tests__/workers/*.test.ts"],
    // `cf` scripts run in a Miniflare started by the suite.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    environment: "node",
    alias: {
      "cloudflare:workers": fileURLToPath(new URL("./__tests__/stubs/cloudflare-workers.ts", import.meta.url)),
    },
  },
});
