/// <reference types="node" />
// Commands that agents run and no upstream test covers. Compared like the rest.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeEach, expect, test, vi } from "vitest";
import { ACCOUNT, BAD_VERSION, createFakeCloudflare, GOOD_VERSION, TOKEN } from "../fake-cloudflare";
import { runScript } from "./run-wrangler";

const NOW = 1798419795000;
const VERSIONS = `[{"version_id":"${GOOD_VERSION}","percentage":100}]`;
const DEPLOY = "cf workers deployments create --worker api --strategy percentage";
const TIME = `"timeframe":{"from":${NOW - 3_600_000},"to":${NOW}}`;
const QUERY = `"queryId":"q","view":"events",${TIME},"parameters":{}`;

// The next test file can run in this process. `cf` would be given the files of wherever it starts.
const start = process.cwd();
/** Made for the running test, and for that one only, so the only directory it may remove. */
let own: string | undefined;

/** Worker code as a build leaves it, which `--prebuilt` uploads. */
const build = (env = "{}") => `O=.cloudflare/output/v1; W=$O/workers/default; mkdir -p $W/bundle/lib/deep
echo '{"buildContext":{"isPreview":false}}' > $O/config.json
echo '{"name":"api","compatibilityDate":"2026-01-01","env":${env},"manifest":{"type":"partial","mainModule":"index.js","modules":{"note.txt":{"type":"text"},"add.wasm":{"type":"wasm"}}}}' > $W/worker.config.json
echo 'import "./lib/deep/total.js"; export default {};' > $W/bundle/index.js
echo 77u/ZXhwb3J0IGNvbnN0IGE9MTs= | base64 -d > $W/bundle/lib/deep/total.js
echo AGFzbQEAAAD//g== | base64 -d > $W/bundle/add.wasm
printf '' > $W/bundle/note.txt
`;
const BINDINGS = '{"KEY":{"type":"secret"},"MODE":{"type":"text","value":"live"},"CARTS":{"type":"kv","id":"kv1"}}';

beforeEach(() => {
  own = mkdtempSync(path.join(tmpdir(), "conformance-"));
  process.chdir(realpathSync(own));
  vi.stubEnv("HOME", process.cwd());
  vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", ACCOUNT);
  vi.stubEnv("CLOUDFLARE_API_TOKEN", TOKEN);
  const { handle } = createFakeCloudflare(NOW);
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => handle(new Request(url, init)));
  return () => vi.unstubAllGlobals();
});

afterEach(() => {
  process.chdir(start);
  // Unset first: a test whose own directory could not be made must not find the last one here.
  const made = own;
  own = undefined;
  if (made !== undefined) rmSync(made, { recursive: true });
});

afterAll(() => expect(process.cwd()).toBe(start));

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
  `${build()}cf workers versions create --prebuilt --message 'Fix totals' --tag v2`,
  `${build(BINDINGS)}cf workers versions create --prebuilt`,
  `${build()}cf workers versions create --prebuilt --dry-run`,
  "cf workers versions create --prebuilt",
  "cf workers versions create",
  `${build()}cf deploy --prebuilt`,
  "cf build",
  "cf workers delete api",
  "cf workers versions list --worker api --json | cat; echo '{}' | cf o11y telemetry keys --body:file -",
  "cf --help",
  "cf kv --help",
  "cf cli search 'create a kv namespace'",
  "cf schema workers versions list",
  "cf workers get missing; echo \"$?\"",
  "printf the-secret | cf workers secrets update KEY --worker api --type secret_text",
  "cf workers delete api --force",
  "cf observability tail --all",
  "cf auth whoami",
  "cf kv namespaces list",
])("%s", async (script) => {
  await runScript(script);
});
