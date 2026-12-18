// The extractor's compilers: how many it keeps running. `typescript/sync`'s `API` is wrapped here to
// record each compiler the extractor starts and closes.

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { API } from "typescript/sync";
import { afterAll, expect, test, vi } from "vitest";
import { extractSchema } from "../src/extract.ts";

const compilers = vi.hoisted(() => ({ started: [] as API[], open: new Set<API>() }));

vi.mock("typescript/sync", async (importOriginal) => {
  const sync = await importOriginal<typeof import("typescript/sync")>();
  class RecordedAPI extends sync.API {
    constructor(options?: ConstructorParameters<typeof sync.API>[0]) {
      super(options);
      compilers.started.push(this);
      compilers.open.add(this);
    }

    override get close() {
      const close = super.close;
      return Object.assign(() => {
        compilers.open.delete(this);
        close();
      }, { gen: close.gen });
    }
  }
  return { ...sync, API: RecordedAPI };
});

const dir = realpathSync(mkdtempSync(join(tmpdir(), "api-schema-compilers-")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Extracts an `Api` from a package of its own named `name`. */
function extractFrom(name: string) {
  mkdirSync(join(dir, name));
  writeFileSync(join(dir, name, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, types: [] } }));
  writeFileSync(join(dir, name, "api.ts"), "export interface Api { name(): Promise<string>; }\n");
  return extractSchema({ entry: join(dir, name, "api.ts"), tsconfig: join(dir, name, "tsconfig.json"), entryName: "Api" });
}

test("keeps one compiler running, however many config directories it extracts from", () => {
  for (const name of ["a", "b", "c", "d"]) extractFrom(name);
  // The one that reads configs, and the last directory's.
  expect(compilers.started).toHaveLength(5);
  expect(compilers.open).toEqual(new Set([compilers.started[0], compilers.started.at(-1)]));
});
