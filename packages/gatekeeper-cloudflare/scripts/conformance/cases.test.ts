/// <reference types="node" />
// Commands that agents run and no upstream test covers. Compared like the rest.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test, vi } from "vitest";
import { ACCOUNT, BAD_VERSION, createFakeCloudflare, GOOD_VERSION, TOKEN } from "../fake-cloudflare";
import { runScript } from "./run-wrangler";

const NOW = 1798419795000;
const VERSIONS = `[{"version_id":"${GOOD_VERSION}","percentage":100}]`;
const DEPLOY = "cf workers deployments create --worker api --strategy percentage";
const TIME = `"timeframe":{"from":${NOW - 3_600_000},"to":${NOW}}`;
const QUERY = `"queryId":"q","view":"events",${TIME},"parameters":{}`;

beforeEach(() => {
  process.chdir(realpathSync(mkdtempSync(path.join(tmpdir(), "conformance-"))));
  vi.stubEnv("HOME", process.cwd());
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", ACCOUNT);
  vi.stubEnv("CLOUDFLARE_API_TOKEN", TOKEN);
  const { handle } = createFakeCloudflare(NOW);
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => handle(new Request(url, init)));
  return () => vi.unstubAllGlobals();
});

afterEach(() => {
  const own = process.cwd();
  process.chdir(tmpdir());
  rmSync(own, { recursive: true });
});

test.each([
  "cf workers list",
  "cf workers get api",
  "cf workers list --quiet",
  "cf workers list --nope",
  "cf workers nonsense",
  "cf workers versions get --help",
  "cf workers scripts search",
  "cf workers deployments list --worker api",
  "cf workers deployments list --worker missing",
  "cf workers versions list --worker api > a.json; jq -r '.[0].id' a.json",
  `cf workers versions get ${BAD_VERSION} --worker api --include modules`,
  `cf workers versions get ${BAD_VERSION} --worker api --include modules,sourcemaps`,
  `cf o11y telemetry query --body '{"dry":true,${QUERY}}'`,
  `echo '{"dry":true,${QUERY}}' > q.json; cf o11y telemetry query --body:file q.json`,
  `cf o11y telemetry query --body '{${QUERY}}'`,
  `cf o11y telemetry keys --body '{}'`,
  `${DEPLOY} --versions '${VERSIONS}'`,
  `${DEPLOY} --versions '${VERSIONS}' --dry-run`,
  `${DEPLOY} --versions '${VERSIONS}' --bypass-deployment-checks`,
  `${DEPLOY} --versions '${VERSIONS}' --durable-objects-code-update-mode deferred`,
  `echo '${VERSIONS}' > v.json; ${DEPLOY} --versions:file v.json`,
  "echo 'export default {}' > main.js; upload-version --worker api main.js",
  "printf the-secret | cf workers secrets update KEY --worker api --type secret_text",
  "cf workers delete api --force",
  "cf observability tail --all",
  "cf auth whoami",
  "cf kv namespaces list",
])("%s", async (script) => {
  await runScript(script);
});
