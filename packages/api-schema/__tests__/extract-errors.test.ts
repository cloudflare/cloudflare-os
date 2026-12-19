// The extractor's errors, in a file of their own: each test file runs in a fresh worker, so no
// extraction has started a compiler in this process's directory before these do, and a failure is
// formatted with nothing set up for it.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";
import { extractSchema } from "../src/extract.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "api-schema-errors-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A package in a directory of its own, as the generator finds each, with `config` as its tsconfig. */
function packageWith(name: string, config: object, api: string): { entry: string; tsconfig: string } {
  const root = join(dir, name);
  mkdirSync(root);
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify(config));
  writeFileSync(join(root, "api.ts"), api);
  return { entry: join(root, "api.ts"), tsconfig: join(root, "tsconfig.json") };
}

test("names a config's error and where it is", () => {
  const files = packageWith("bad-config", { compilerOptions: { strict: "wrong" } }, "export interface Api {}\n");
  expect(() => extractSchema({ ...files, entryName: "Api" })).toThrow(/tsconfig\.json\(\d+,\d+\): error TS5024/);
});

test("names a syntax error in the config and where it is, which the compiler would recover from", () => {
  for (const [name, text] of [["no-brace", '{ "compilerOptions": { "strict": true }\n'], ["no-comma", '{ "compilerOptions": { "strict": true "noEmit": true } }\n']]) {
    const files = packageWith(name, {}, "export interface Api {}\n");
    writeFileSync(files.tsconfig, text!);
    expect(() => extractSchema({ ...files, entryName: "Api" })).toThrow(/tsconfig\.json\(\d+,\d+\): error TS1005/);
  }
});

test("names a type error in the API and where it is", () => {
  const files = packageWith("bad-type", { compilerOptions: { strict: true, skipLibCheck: true, types: [] } },
    "export interface Api { a(): Promise<Missing>; }\n");
  expect(() => extractSchema({ ...files, entryName: "Api" })).toThrow(/api\.ts\(1,\d+\): error TS2304: Cannot find name 'Missing'/);
});
