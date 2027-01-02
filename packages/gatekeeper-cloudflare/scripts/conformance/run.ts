/// <reference types="node" />
// Runs `cf`'s own command tests twice, with the published `cf` and with our
// shell in front of a gate that lets everything through, and reports every
// difference. What the gate refuses or holds is tested in `__tests__`.
//
//   pnpm conformance
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildHost } from "../../__tests__/workers/start-host.ts";
import { compare, testName, type Side, type TestResult } from "./compare.ts";
import { cleanEnvironment } from "./environment.ts";
import type { Run } from "./run-wrangler.ts";
import { OUT_OF_SCOPE } from "./suites.ts";

const PACKAGE = fileURLToPath(new URL("../../", import.meta.url).href);
const CACHE = path.join(PACKAGE, ".conformance");
// In no public registry. The tests we run need only one of them, for two
// streams that streams-stub.ts provides.
const PRIVATE = ["@cloudflare/cli-shared-helpers", "@cloudflare/containers-shared"];

type Manifest = { version: string; devDependencies: Record<string, string> };
const readJson = async <T>(file: string) => JSON.parse(await readFile(file, "utf8")) as T;

/** Runs a program with no input, so that nothing can stop to ask a question. */
const run = (cwd: string, env: NodeJS.ProcessEnv, command: string, ...args: string[]) =>
  new Promise<number | null>((resolve, reject) => {
    spawn(command, args, { cwd, env, stdio: ["ignore", "inherit", "inherit"] })
      .on("error", reject)
      .on("close", resolve);
  });

const must = async (cwd: string, command: string, ...args: string[]) => {
  const code = await run(cwd, process.env, command, ...args);
  if (code !== 0) throw new Error(`${command} ${args[0]} exited with ${code}.`);
};

/** The tests of the `cf` release we ship, from its tag, with that release installed. */
async function fetchTests(version: string): Promise<string> {
  const target = path.join(CACHE, `cf-${version}`);
  const tests = "packages/wrangler-tests";
  if (existsSync(target)) return path.join(target, tests);
  const checkout = `${target}.partial`;
  await rm(checkout, { recursive: true, force: true });
  await mkdir(CACHE, { recursive: true });
  const repository = "https://github.com/cloudflare/cf.git";
  const tag = `cf@${version}`;
  await must(CACHE, "git", "-c", "advice.detachedHead=false", "clone", "-q", "--depth=1", "--sparse",
    "--branch", tag, repository, checkout);
  await must(checkout, "git", "sparse-checkout", "set", tests);
  const file = path.join(checkout, tests, "package.json");
  const manifest = await readJson<Manifest>(file);
  for (const name of PRIVATE) delete manifest.devDependencies[name];
  manifest.devDependencies.cf = version;
  await writeFile(file, JSON.stringify(manifest, null, 2));
  // It covers `cf`'s own source too, which needs more packages we cannot get.
  await rm(path.join(checkout, "pnpm-lock.yaml"));
  await must(checkout, "pnpm", "install", "--filter=./packages/wrangler-tests", "--no-frozen-lockfile");
  // Named last, so that an interrupted download is not taken for a whole one.
  await rename(checkout, target);
  return path.join(target, tests);
}

type Report = {
  testResults: {
    name: string;
    message: string;
    assertionResults: { fullName: string; status: string; failureMessages?: string[] }[];
  }[];
};

async function runSide(name: "cf" | "ours", tests: string, out: string): Promise<Side> {
  const file = (suffix: string) => path.join(out, `${name}${suffix}`);
  const home = await mkdtemp(path.join(tmpdir(), "conformance-home-"));
  const env = {
    ...cleanEnvironment(process.env, home),
    CONFORMANCE_SIDE: name,
    CONFORMANCE_OUT: out,
    CONFORMANCE_RUNS: file(".jsonl"),
    CONFORMANCE_FAILURES: file(".failures.json"),
    CONFORMANCE_TESTS: tests,
  };
  const config = fileURLToPath(new URL("vitest.config.ts", import.meta.url).href);
  await writeFile(file(".jsonl"), "");
  const reporter = fileURLToPath(new URL("failures-reporter.ts", import.meta.url).href);
  const code = await run(tests, env, "node_modules/.bin/vp", "test", "run", "-c", config,
    "--reporter=json", `--outputFile=${file(".json")}`, `--reporter=${reporter}`);
  await rm(home, { recursive: true, force: true });
  // Some tests always fail, which the comparison covers. Nothing else may.
  const failures = await readJson<string[]>(file(".failures.json"));
  if (code !== 0) failures.push(`Vitest exited with ${code} after its tests.`);
  if (failures.length) throw new Error(`The tests of ${name} broke:\n${failures.join("\n")}`);
  const report = await readJson<Report>(file(".json"));
  const results: TestResult[] = [];
  for (const suite of report.testResults) {
    if (suite.assertionResults.length === 0) {
      throw new Error(`${suite.name} did not load: ${suite.message}`);
    }
    for (const { fullName, status, failureMessages } of suite.assertionResults) {
      if (status !== "passed" && status !== "failed") continue;
      results.push({
        test: testName(suite.name, fullName),
        passed: status === "passed",
        message: failureMessages?.join("\n"),
      });
    }
  }
  const lines = (await readFile(file(".jsonl"), "utf8")).split("\n").filter(Boolean);
  return { results, runs: lines.map((line) => JSON.parse(line) as Run) };
}

const require = createRequire(import.meta.url);
const { version } = await readJson<Manifest>(require.resolve("cf/package.json"));
const tests = await fetchTests(version);
const out = path.join(CACHE, "last-run");
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const [name, text] of Object.entries(await buildHost())) await writeFile(path.join(out, name), text);
const real = await runSide("cf", tests, out);
const ours = await runSide("ours", tests, out);
const { summary, problems } = compare(real, ours, OUT_OF_SCOPE);
console.log(`\ncf ${version}\n${summary.join("\n")}`);
for (const problem of problems) console.error(`\nPROBLEM ${problem}`);
console.log(`\n${problems.length} problems. Every command and request: ${path.relative(process.cwd(), out)}`);
process.exitCode = problems.length ? 1 : 0;
