/// <reference types="node" />
// Runs a real Vitest, since what it leaves out of its own report is the point.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test } from "vitest";

const VITEST = path.join(
  path.dirname(createRequire(import.meta.url).resolve("vitest/package.json")),
  "vitest.mjs",
);
const REPORTER = fileURLToPath(
  new URL("../scripts/conformance/failures-reporter.ts", import.meta.url).href,
);
const KNOWN = `test("fails with cf too", () => { throw new Error("known"); });`;
let root: string;
afterEach(() => rm(root, { recursive: true, force: true }));

async function run(tests: string, teardown = "") {
  root = await mkdtemp(path.join(tmpdir(), "conformance-failures-"));
  const file = path.join(root, "failures.json");
  await writeFile(path.join(root, "a.test.js"), tests);
  await writeFile(path.join(root, "global.js"), `export function teardown() { ${teardown} }`);
  await writeFile(
    path.join(root, "vitest.config.js"),
    `export default { test: { globals: true, globalSetup: "./global.js" } };`,
  );
  const code = await new Promise((resolve, reject) => {
    spawn(process.execPath, [VITEST, "run", "--root", root, `--reporter=${REPORTER}`], {
      cwd: root,
      env: { PATH: process.env.PATH, CONFORMANCE_FAILURES: file },
      stdio: "ignore",
    })
      .on("error", reject)
      .on("close", resolve);
  });
  return { code, failures: JSON.parse(await readFile(file, "utf8")) as string[] };
}

test("a test that fails is not a failure of the run, as the comparison covers it", async () => {
  expect(await run(`test("passes", () => {}); ${KNOWN}`)).toEqual({ code: 0, failures: [] });
});

test.each([
  ["a file's own hook", `afterAll(() => { throw new Error("broken"); });`, "a.test.js: broken"],
  [
    "a group's hook",
    `describe("group", () => { test("x", () => {}); afterAll(() => { throw new Error("broken"); }); });`,
    "a.test.js > group: broken",
  ],
  [
    "something nothing waits for",
    `test("y", async () => { void Promise.reject(new Error("broken")); });`,
    "The run: broken",
  ],
  ["a file that does not load", `throw new Error("broken");`, "a.test.js: broken"],
])("a failure of %s is told, beside a known one", async (_, broken, told) => {
  const { failures } = await run(`${KNOWN} ${broken}`);
  expect(failures).toEqual([expect.stringContaining(told)]);
});

test("a file whose process ends early is told", async () => {
  const { failures } = await run(`${KNOWN} test("z", () => process.kill(process.pid, "SIGKILL"));`);
  expect(failures).toContainEqual(expect.stringContaining("did not finish"));
});

test("a failure while Vitest closes is left in its exit code", async () => {
  const { code, failures } = await run(KNOWN, `throw new Error("broken");`);
  expect(failures).toEqual([]);
  expect(code).not.toBe(0);
});
