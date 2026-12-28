/// <reference types="node" />
// Runs upstream's test files as they are. Only the helper that starts `cf` is
// replaced. A plain object, because Vite+ here is upstream's version, not ours.
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SUITES } from "./expected.ts";

const tests = process.env.CONFORMANCE_TESTS!;
const upstream = (file: string) => path.join(tests, "src/__tests__", file);
const local = (file: string) => fileURLToPath(new URL(file, import.meta.url).href);

export default {
  test: {
    root: tests,
    include: [...SUITES.map((suite) => upstream(suite)), local("cases.test.ts")],
    env: { TZ: "UTC", CI: "false" },
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: "forks",
    isolate: false,
    setupFiles: [upstream("vitest.setup.ts")],
    globalSetup: upstream("vitest.global.ts"),
    globals: true,
    unstubEnvs: true,
    server: { deps: { inline: ["@cloudflare/workers-utils"] } },
  },
  resolve: {
    alias: [
      { find: /^undici$/, replacement: upstream("helpers/undici-mock.ts") },
      { find: /^undici\//, replacement: path.join(tests, "node_modules/undici/") },
      { find: /^vitest$/, replacement: path.join(tests, "node_modules/vite-plus/dist/test/index.js") },
      { find: "shell-quote", replacement: path.join(tests, "node_modules/shell-quote") },
      { find: "@cloudflare/cli-shared-helpers/streams", replacement: local("streams-stub.ts") },
      { find: /^(\.\.?\/)+helpers\/run-wrangler$/, replacement: local("run-wrangler.ts") },
    ],
  },
};
