// The extractor's compilers: how many it keeps running, and how many questions it asks them.
// `typescript/sync`'s `API` is wrapped here to record each compiler the extractor starts and closes,
// and to count each one's requests.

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
      super({ ...options, collectTiming: true });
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

/** Extracts `Api` from `source`, in a package of its own named `name`. */
function extractFrom(name: string, source = "export interface Api { name(): Promise<string>; }\n") {
  mkdirSync(join(dir, name));
  writeFileSync(join(dir, name, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, types: [] } }));
  writeFileSync(join(dir, name, "api.ts"), source);
  return extractSchema({ entry: join(dir, name, "api.ts"), tsconfig: join(dir, name, "tsconfig.json"), entryName: "Api" });
}

test("keeps one compiler running, however many config directories it extracts from", () => {
  for (const name of ["a", "b", "c", "d"]) extractFrom(name);
  // The one that reads configs, and the last directory's.
  expect(compilers.started).toHaveLength(5);
  expect(compilers.open).toEqual(new Set([compilers.started[0], compilers.started.at(-1)]));
});

test("asks nothing ahead about what only a member no service serves reaches", () => {
  // Each `Tree<T>` names another, `Tree<T[]>`, without end, and only the private method reaches one.
  const schema = extractFrom("private", `interface Tree<T> { data: T; children: Tree<T[]>[]; }
export declare class Api { private internal(): Tree<string>; status(): string; }
`);
  expect(schema.services.Api!.methods.map((method) => method.name)).toEqual(["status"]);
  expect(compilers.started.at(-1)!.getTimingInfo().totals.requestCount).toBeLessThan(100);
});

test("asks nothing ahead about the type arguments of a type whose members the walk reads instead", () => {
  // `Wrapper` names a `Tree<T>`, which names a `Tree<T[]>` without end, but has no member that holds one.
  const schema = extractFrom("arguments", `interface Wrapper<T> { name: string }
interface Tree<T> { value: T; children: Tree<T[]>[] }
export interface Api { get(): Promise<Wrapper<Tree<string>>>; }
`);
  expect(schema.shapes.Wrapper).toEqual({ kind: "object", properties: { name: { kind: "string" } } });
  expect(compilers.started.at(-1)!.getTimingInfo().totals.requestCount).toBeLessThan(100);
});
