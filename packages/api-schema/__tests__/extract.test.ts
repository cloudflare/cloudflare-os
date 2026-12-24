// The extractor, against the miniature API in `__fixtures__/api.ts` (whose schema is committed as
// `__fixtures__/schema.json`) and against this repository's own `workshop-shared/src/api.ts`.
//
// After changing the fixture or the extractor on purpose, rewrite the expected schema with
// `API_SCHEMA_UPDATE_FIXTURES=1 pnpm --filter @gadgets/api-schema test:run`, and read the diff.

import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { typescriptApi } from "@gadgets/scripts/typescript-api";
import { isInterfaceDeclaration, isMethodSignatureDeclaration } from "typescript/ast";
import { ModuleKind, ModuleResolutionKind, type RawCompilerOptions } from "typescript/sync";
import { afterAll, describe, expect, test } from "vitest";
import { type ExtractOptions, extractSchema, extractSchemaAndSources, normalizeDoc } from "../src/extract.ts";
import { type ApiShape, FORMAT, type Schema, type SchemaService } from "../src/schema.ts";

const PACKAGE = join(import.meta.dirname, "..");
const FIXTURES = join(import.meta.dirname, "__fixtures__");
const FIXTURE: ExtractOptions = {
  entry: join(FIXTURES, "api.ts"),
  tsconfig: join(PACKAGE, "tsconfig.json"),
  entryName: "FixturePublicApi",
  constants: ["SERVICE_SALT"],
};
const EXPECTED_SCHEMA = join(FIXTURES, "schema.json");
/** Options for a one-file API, skipping library checks as the root tsconfig the generator loads does. */
const STRICT: RawCompilerOptions = { strict: true, skipLibCheck: true };

const SHARED = join(PACKAGE, "..", "workshop-shared");
const WORKSHOP_API: ExtractOptions = {
  entry: join(SHARED, "src", "api.ts"),
  tsconfig: join(SHARED, "tsconfig.json"),
  entryName: "PublicApi",
  constants: ["SERVICE_SALT"],
};

describe("the fixture", () => {
  test("extracts the fixture's schema as committed", () => {
    const actual = `${JSON.stringify(extractSchema(FIXTURE), null, 2)}\n`;
    if (process.env.API_SCHEMA_UPDATE_FIXTURES) writeFileSync(EXPECTED_SCHEMA, actual);
    expect(actual).toBe(readFileSync(EXPECTED_SCHEMA, "utf8"));
  });

  test("tells capabilities, callbacks, streams, handles and any tails apart", () => {
    const schema = extractSchema(FIXTURE);
    const method = (service: string, name: string) => {
      const found = schema.services[service]!.methods.find((m) => m.name === name);
      expect(found, `${service}.${name}`).toBeDefined();
      return found!;
    };
    // A Promise<Interface extending RpcTarget> and an RpcStub<Interface> are both capabilities.
    expect(method("FixturePublicApi", "authenticate").returns).toEqual({ kind: "stub", service: "FixtureAuthedApi" });
    expect(method("FixtureAuthedApi", "openNotebook").returns).toEqual({ kind: "stub", service: "Notebook" });
    // A method-only interface behind a nullable stub.
    expect(method("FixtureAuthedApi", "getAdmin").returns)
      .toEqual({ kind: "union", branches: [{ kind: "null" }, { kind: "stub", service: "FixtureAdmin" }] });
    expect(schema.services.FixtureAdmin!.methods.map((m) => m.name)).toEqual(["setBanner"]);
    // RpcStub<{}> is a capability with no methods; RpcStub<any> one with no service.
    expect(method("Notebook", "lock").returns).toEqual({ kind: "stub", service: "{}" });
    expect(schema.services["{}"]!.methods).toEqual([]);
    expect(method("Notebook", "connect").returns).toEqual({ kind: "stub" });
    expect(method("FixturePublicApi", "download").returns).toEqual({ kind: "readableStream", element: { kind: "bytes" } });
    expect(method("FixtureAuthedApi", "importArchive").params[0]!.type)
      .toEqual({ kind: "readableStream", element: { kind: "bytes" } });
    // The client-implemented interface is recorded with every method, and the bare function with
    // its signature.
    expect(method("Notebook", "subscribe").params[0]!.type).toEqual({ kind: "stub", service: "NotesSubscriber" });
    expect(schema.services.NotesSubscriber!.methods.map((m) => [m.name, m.params.map((p) => p.name)]))
      .toEqual([["added", ["note"]], ["edited", ["id", "cursor"]], ["ready", []], ["removed", ["id"]]]);
    expect(method("Notebook", "watchTitle").params[0]!.type).toEqual({
      kind: "function",
      params: [{ name: "title", type: { kind: "string" }, optional: false }],
      returns: { kind: "void" },
    });
  });

  test("keeps optional parameters' types without the undefined they imply", () => {
    const schema = extractSchema(FIXTURE);
    const findNotes = schema.services.FixtureAuthedApi!.methods.find((m) => m.name === "findNotes")!;
    expect(findNotes.params.map(({ name, type, optional }) => ({ name, type, optional }))).toEqual([
      { name: "query", type: { kind: "string" }, optional: false },
      { name: "limit", type: { kind: "number" }, optional: true },
      { name: "url", type: { kind: "string" }, optional: true },
    ]);
    const upload = schema.services.Notebook!.methods.find((m) => m.name === "upload")!;
    expect(upload.params[1]!.type).toEqual({ kind: "boolean" });
  });

  test("hoists named types once, references them by name, and survives recursion", () => {
    const schema = extractSchema(FIXTURE);
    expect(Object.keys(schema.shapes)).toEqual(["Destination", "Mood", "Note", "Outline"]);
    expect(schema.shapes.Outline).toEqual({
      doc: "A recursive named type.",
      kind: "object",
      properties: { children: { kind: "array", element: { kind: "ref", name: "Outline" } }, title: { kind: "string" } },
    });
    const { properties } = schema.shapes.Note as { properties: Record<string, ApiShape> };
    expect([properties.created, properties.size, properties.body])
      .toEqual([{ kind: "date" }, { kind: "bigint" }, { kind: "bytes" }]);
    expect(properties.tags).toEqual({ kind: "union", branches: [{ kind: "array", element: { kind: "string" } },
      { kind: "undefined" }] });
  });

  test("keeps a named type's doc and its properties' docs, with their @deprecated tags", () => {
    const { shapes } = extractSchema(FIXTURE);
    expect(shapes.Mood).toEqual({
      doc: "A string-literal union.",
      kind: "union",
      branches: [{ kind: "literal", value: "busy" }, { kind: "literal", value: "calm" }],
    });
    // Only the documented properties have an entry; a deprecated one keeps its tag in `doc` too.
    expect((shapes.Note as Extract<ApiShape, { kind: "object" }>).propertyDocs).toEqual({
      heading: { doc: "Its first line, from before titles.\n@deprecated Read title.\n@since 1", deprecated: "Read title.",
        tags: { since: "1" } },
      tags: { doc: "Optional, so a union with `undefined`." },
    });
    expect(shapes.Outline).not.toHaveProperty("propertyDocs");
    expect(Object.keys(shapes.Note!)).toEqual(["doc", "kind", "properties", "propertyDocs"]);
  });

  test("records the constants and the docs, @param text on the parameter", () => {
    const schema = extractSchema(FIXTURE);
    expect(schema.constants).toEqual({ SERVICE_SALT: [1, 2, 254, 255] });
    const open = schema.services.FixtureAuthedApi!.methods.find((m) => m.name === "openNotebook")!;
    expect(open.doc).toBe("A capability hop, with an optional callback that is never passed.\n@param id The notebook's ID.");
    expect(open.params[0]!.doc).toBe("The notebook's ID.");
    expect(schema.services.FixtureAuthedApi!.doc).toBe("The authenticated API, as upstream's AuthenticatedApi.");
  });

  test("names its format first", () => {
    const schema = extractSchema(FIXTURE);
    expect(schema.format).toBe(FORMAT);
    expect(Object.keys(schema)).toEqual(["format", "entry", "constants", "services", "shapes"]);
  });

  test("marks which side implements each service", () => {
    const { services } = extractSchema(FIXTURE);
    expect(Object.fromEntries(Object.entries(services).map(([name, service]) => [name, service.direction]))).toEqual({
      // Reached through the parameters of a client-implemented interface and of a function.
      Cursor: "server",
      FixtureAdmin: "server",
      FixtureAuthedApi: "server",
      FixturePublicApi: "server",
      LegacyNotes: "server",
      Notebook: "server",
      NotesSubscriber: "client",
      // Returned as a handle, and passed back to `LegacyNotes.release`.
      "{}": "both",
    });
  });

  test("records properties, @deprecated and @mutates, and omits them when absent", () => {
    const { services } = extractSchema(FIXTURE);
    const method = (service: string, name: string) => services[service]!.methods.find((m) => m.name === name)!;
    expect(services.FixturePublicApi!.properties).toEqual([
      { name: "build", doc: "An optional property.\n@deprecated Read version.", type: { kind: "number" }, optional: true,
        deprecated: "Read version." },
      { name: "version", doc: "A property, read by pipelining.", type: { kind: "string" }, optional: false },
    ]);
    expect(services.FixturePublicApi!.methods.map((m) => m.name)).not.toContain("version");
    expect("properties" in services.Notebook!).toBe(false);

    expect(services.LegacyNotes!.deprecated).toBe("Kept for clients from before accounts.");
    expect(services.LegacyNotes!.doc).toBe("@deprecated Kept for clients from before accounts.");
    expect(method("FixturePublicApi", "legacy").deprecated).toBe("Use authenticate.");
    expect(method("FixturePublicApi", "legacy").doc).toBe("The notes API from before accounts.\n@deprecated Use authenticate.");
    expect(method("LegacyNotes", "list").deprecated).toBe("");
    expect("deprecated" in services.Notebook!).toBe(false);
    expect("deprecated" in method("LegacyNotes", "release")).toBe(false);

    expect(method("Notebook", "file").mutates).toBe(true);
    expect("mutates" in method("Notebook", "upload")).toBe(false);
    // The tags the format does not model; @mutates and @param have fields of their own.
    expect(method("Notebook", "file").tags).toEqual({ since: "2" });
    expect("tags" in method("Notebook", "upload")).toBe(false);
    expect("tags" in method("FixtureAuthedApi", "openNotebook")).toBe(false);
  });

  test("is deterministic across separate programs", () => {
    expect(JSON.stringify(extractSchema(FIXTURE))).toBe(JSON.stringify(extractSchema(FIXTURE)));
  });
});

test("normalizes doc text", () => {
  expect(normalizeDoc("  first  \r\nsecond\t\r\n\r\n\r\n\n third\n")).toBe("first\nsecond\n\n third");
  expect(normalizeDoc("")).toBe("");
});

// A gatekeeper's src/app-api.ts re-exports its app UI's interface as AppApi (scripts/generate.ts), which the
// checker reads as the interface itself.
test("follows a re-exported entry to the interface it names, which keeps its own name", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "api-schema-reexport-")));
  try {
    writeFileSync(join(dir, "types.ts"), "export interface PanelApi { open(): Promise<string>; }\n");
    writeFileSync(join(dir, "app-api.ts"), 'export type { PanelApi as AppApi } from "./types";\n');
    const schema = extractSchema({ entry: join(dir, "app-api.ts"), compilerOptions: STRICT, entryName: "AppApi", constants: [] });
    expect(schema.entry).toBe("PanelApi");
    expect(Object.keys(schema.services)).toEqual(["PanelApi"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// What the generator hashes to tell when its files are stale: a config the tsconfig extends can change
// the schema (`strictNullChecks` drops a result's `null`) as surely as a source can.
test("reports the files it read: the tsconfig, the configs it extends, and every source loaded", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "api-schema-sources-")));
  try {
    writeFileSync(join(dir, "base.json"), JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true } }));
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: "./base.json", compilerOptions: { types: [] } }));
    writeFileSync(join(dir, "names.ts"), "export type Name = string;\n");
    writeFileSync(join(dir, "api.ts"), 'import type { Name } from "./names";\nexport interface Api { name(): Promise<Name | null>; }\n');
    const { sources } = extractSchemaAndSources({ entry: join(dir, "api.ts"), tsconfig: join(dir, "tsconfig.json"), entryName: "Api" });
    // Relative, as the compiler writes a path with forward slashes on every platform.
    const own = sources.map((path) => relative(dir, path)).filter((path) => !path.startsWith("..") && !isAbsolute(path));
    expect(own.toSorted()).toEqual(["api.ts", "base.json", "names.ts", "tsconfig.json"]);
    expect(sources.some((path) => /[\\/]lib\.[\w.]*\.d\.ts$/.test(path))).toBe(true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// A config extends a package's as tsc resolves it, here by the `tsconfig` field of its package.json, and
// what the resolution read is reported too.
test("reads a config extending a package's, by tsc's resolution", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "api-schema-extends-")));
  try {
    const shared = join(dir, "node_modules", "shared-config");
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, "package.json"), JSON.stringify({ name: "shared-config", tsconfig: "strict.json" }));
    writeFileSync(join(shared, "strict.json"), JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true } }));
    writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ extends: "shared-config", compilerOptions: { types: [] } }));
    writeFileSync(join(dir, "api.ts"), "export interface Api { name(): Promise<string | null>; }\n");
    const { schema, sources } = extractSchemaAndSources({ entry: join(dir, "api.ts"), tsconfig: join(dir, "tsconfig.json"), entryName: "Api" });
    // `strict` came from the package's config: without it, the result's `null` is dropped.
    expect(schema.services.Api!.methods[0]!.returns).toEqual({ kind: "union", branches: [{ kind: "null" }, { kind: "string" }] });
    expect(sources.map((path) => relative(dir, path))).toEqual(expect.arrayContaining([
      "tsconfig.json", relative(dir, join(shared, "package.json")), relative(dir, join(shared, "strict.json")),
    ]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The entry is a path from the caller's directory, wherever the tsconfig is.
test("reads a relative entry from the caller's directory", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "api-schema-relative-")));
  try {
    mkdirSync(join(dir, "pkg"));
    writeFileSync(join(dir, "pkg", "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true, skipLibCheck: true, types: [] } }));
    writeFileSync(join(dir, "pkg", "api.ts"), "export interface Api { name(): Promise<string>; }\n");
    const entry = relative(process.cwd(), join(dir, "pkg", "api.ts"));
    const schema = extractSchema({ entry, tsconfig: join(dir, "pkg", "tsconfig.json"), entryName: "Api" });
    expect(schema.entry).toBe("Api");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Only the global type of a built-in's name is the built-in: not a namespace's that is itself named
// `global`, while `declare global` adds to the global one.
test("takes only the global Date for the built-in", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "api-schema-global-")));
  try {
    writeFileSync(join(dir, "api.ts"), `declare global { interface Date { readonly extra?: string } }
export namespace global { export interface Date { at: string } }
export interface Api { theirs(): Promise<global.Date>; builtin(): Promise<Date>; }
`);
    const schema = extractSchema({ entry: join(dir, "api.ts"), compilerOptions: STRICT, entryName: "Api" });
    const returns = Object.fromEntries(schema.services.Api!.methods.map((m) => [m.name, m.returns]));
    expect(returns.builtin).toEqual({ kind: "date" });
    expect(returns.theirs).toMatchObject({ kind: "ref" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("refuses what the schema cannot describe, naming it", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-schema-extract-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let files = 0;
  const extract = (source: string, entryName = "Api") => {
    const entry = join(dir, `api-${files++}.ts`);
    writeFileSync(entry, source);
    return () => extractSchema({ entry, compilerOptions: STRICT, entryName, constants: [] });
  };

  test("an overloaded method", () => {
    expect(extract("export interface Api { a(x: string): void; a(x: number): void; }")).toThrow(/Api\.a: overloaded/);
  });
  test("a rest parameter", () => {
    expect(extract("export interface Api { a(...xs: string[]): void; }")).toThrow(/Api\.a: rest parameter xs/);
  });
  test("a tuple element after the variadic one", () => {
    expect(extract("export interface Api { a(): Promise<[...string[], number]>; }"))
      .toThrow(/\[\.\.\.string\[\], number\]: an element after the variadic one/);
    expect(extract("export interface Api { a(): Promise<[boolean, ...string[], number]>; }"))
      .toThrow(/an element after the variadic one/);
  });
  test("a missing entry interface", () => {
    expect(extract("export interface Other { a(): void; }")).toThrow(/no exported Api/);
  });
  test("a constant that is not a byte array", () => {
    expect(() => extractSchema({ ...FIXTURE, constants: ["Mood"] })).toThrow(/Mood is not an exported `new Uint8Array/);
  });
  // An unresolved type would read as `any`: a capability quietly turned into an untyped value.
  test("an API that does not type-check", () => {
    expect(extract('import type { Missing } from "./nowhere.ts";\nexport interface Api { a(): Promise<Missing>; }'))
      .toThrow(/does not type-check[\s\S]*nowhere/);
  });
});

describe("members, tags and streams", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-schema-members-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let files = 0;
  const extract = (source: string) => {
    const entry = join(dir, `api-${files++}.ts`);
    writeFileSync(entry, source);
    return extractSchema({ entry, compilerOptions: STRICT, entryName: "Api", constants: [] });
  };

  // As tsc's language service gives them: the checker inherits only a comment, and only through `extends`.
  test("a member without a comment or tags of its own, or tagged @inheritDoc, takes its base member's", () => {
    const { services, shapes } = extract(`interface Base {
  /**
   * Replaces it.
   * @mutates
   */
  replace(): void;
  /** Reads. @deprecated use other */
  read(): void;
  /** Base tagged. @mutates */
  tagged(): void;
  /** Base inherit. @secret */
  inherit(): void;
}
interface Other {
  /** From other. @secret */
  replace(): void;
  /** Only other. @mutates */
  other(): void;
}
interface Mid extends Base { replace(): void; }
interface Overloaded {
  /** One way. @mutates */
  pick(by: string): void;
  /** Another. */
  pick(by: number): void;
}
interface Single {
  /** Single pick. @secret */
  pick(by: string | number): void;
}
interface Named {
  /** The name. @secret */
  name: string;
}
interface Label {
  /** The label. @secret */
  label: string;
}
interface Labelled extends Label { label: string; }
interface Labelled extends Label { label: string; }
export interface Api extends Mid, Other, Overloaded, Single {
  replace(): void;
  read(): void;
  /** Mine. */
  tagged(): void;
  /** Mine, and more. @inheritDoc */
  inherit(): void;
  other(): void;
  pick(by: string | number): void;
  impl(): Impl;
  named(): NamedValue;
  labelled(): Labelled;
}
class NamedValue implements Named {
  constructor(public name: string) {}
}
class Root {
  /** Static root. @mutates */
  static make(): void {}
  /** Instance root. */
  make(): void {}
}
export class Impl extends Root implements Base {
  /** Static. */
  static make(): void {}
  make(): void {}
  replace(): void {}
  read() {}
  tagged() {}
  inherit() {}
}
`);
    const docs = (name: string) => Object.fromEntries(services[name]!.methods.map((method) => [method.name, method.doc]));
    expect(docs("Api")).toEqual({
      impl: "",
      inherit: "Base inherit.\nMine, and more.\n@secret\n@inheritDoc",
      labelled: "",
      named: "",
      other: "Only other.\n@mutates",
      // The comment of the first base that has the member; the tags of the first that declares it once.
      pick: "One way.\nAnother.\n@secret",
      read: "Reads.\n@deprecated use other",
      replace: "Replaces it.\n@mutates",
      tagged: "Mine.\n@mutates",
    });
    expect(services.Api!.methods.find((method) => method.name === "replace")!.mutates).toBe(true);
    expect(services.Api!.methods.find((method) => method.name === "read")!.deprecated).toBe("use other");
    expect(docs("Impl")).toEqual({
      inherit: "Base inherit.\n@secret",
      make: "Instance root.",
      read: "Reads.\n@deprecated use other",
      replace: "Replaces it.\n@mutates",
      tagged: "Base tagged.\n@mutates",
    });
    // A constructor's parameter declares its class's property, which takes the property it implements.
    expect(shapes.NamedValue).toMatchObject({ propertyDocs: { name: { doc: "The name.\n@secret" } } });
    // Declared twice, by a merged interface, but inherited once.
    expect(shapes.Labelled).toMatchObject({ propertyDocs: { label: { doc: "The label.\n@secret" } } });
  });

  test("an accessor takes its base member's accessors' of its kind, or the whole member's when they have none", () => {
    const { shapes } = extract(`interface Base {
  /** The token. @secret */
  get token(): string;
  /** Sets the token. @mutates */
  set token(value: string);
  get key(): string;
  /** Writes the key. @secret */
  set key(value: string);
}
export interface Config extends Base { get token(): string; get key(): string; }
export interface Plain extends Base { token: string; }
export interface Api { config(): Config; plain(): Plain; }
`);
    // Its tags mark where a CLI argument holds a secret.
    expect(shapes.Config).toMatchObject({
      propertyDocs: {
        key: { doc: "Writes the key.\n@secret", tags: { secret: "" } },
        token: { doc: "The token.\n@secret", tags: { secret: "" } },
      },
    });
    // A property is no accessor: it takes the comment of both, and the tags of neither, as it is declared twice.
    expect(shapes.Plain).toMatchObject({ propertyDocs: { token: { doc: "The token.\nSets the token." } } });
  });

  test("a @param tag's nested property tags follow it, as deep as they go", () => {
    const { services } = extract(`export interface Api {
  /**
   * Looks up.
   * @param {object} options Lookup options.
   * @param {string} options.key The record key.
   * @param {object} options.deep Deeper.
   * @param {number} options.deep.n The n.
   * @param {Object[]} rows The rows.
   * @param {string} rows[].id A row's id.
   * @returns The record.
   */
  find(options: { key: string; deep: { n: number } }, rows: { id: string }[]): string;
}
`);
    // As tsc's language service lists them, each nested tag after the one whose object type holds it.
    expect(services.Api!.methods[0]!.doc).toBe(["Looks up.", "@param options Lookup options.", "@param options.key The record key.",
      "@param options.deep Deeper.", "@param options.deep.n The n.", "@param rows The rows.", "@param rows[].id A row's id.",
      "@returns The record."].join("\n"));
    expect(services.Api!.methods[0]!.params.map((param) => param.doc)).toEqual(["Lookup options.", "The rows."]);
  });

  test("a block that defines a type and documents no parameter or return is no member's comment", () => {
    const { services, shapes } = extract(`interface Base {
  /** Rotates the current credential. @mutates */
  rotate(): void;
  /** Base keeps. */
  keep(x: string): void;
}
interface Shape {
  /** Base alias. */
  alias: string;
}
interface Named extends Shape {
  /** A type alias. @typedef {string} Alias */
  alias: string;
}
export interface Api extends Base {
  /** Arguments accepted by the notification callback. @callback OnRotation */
  rotate(): void;
  /** A local type. @typedef {string} Local @param x The x. */
  keep(x: string): void;
  named(): Named;
}
`);
    // As tsc's language service gives each: the block describes the type it defines, so the member
    // inherits, unless the block documents the member's parameters too.
    expect(Object.fromEntries(services.Api!.methods.map((method) => [method.name, method.doc]))).toEqual({
      rotate: "Rotates the current credential.\n@mutates",
      keep: "A local type.\n@typedef Local\n@param x The x.",
      named: "",
    });
    expect(shapes.Named).toMatchObject({ propertyDocs: { alias: { doc: "Base alias." } } });
  });

  test("a JavaScript @typedef is documented by its tag's text, then its block's, and has no tags", () => {
    writeFileSync(join(dir, "typedefs.js"), `/**
 * Block prose.
 * @typedef {object} Config Configuration settings.
 * @property {string} name The name.
 * @deprecated use Other
 */

/**
 * Shared prose.
 * @typedef {object} First The first.
 * @property {string} a The a.
 * @typedef {object} Second The second.
 * @property {number} b The b. @secret
 */

/**
 * @typedef {object} Bare
 * @property {string} id The id.
 */

/** Same. @typedef {object} Dup Same. @property {string} q The q. */

/** Mixed prose. @typedef {object} Mixed The mixed. @property {string} m The m. @param x The x. */

export {};
`);
    const entry = join(dir, `api-${files++}.ts`);
    writeFileSync(entry, `import type { Config, First, Second, Bare, Dup, Mixed } from "./typedefs.js";
export interface Api { configure(config: Config, first: First, second: Second, bare: Bare, dup: Dup, mixed: Mixed): void; }
`);
    const { shapes } = extractSchema({ entry, compilerOptions: { ...STRICT, allowJs: true }, entryName: "Api", constants: [] });
    // As tsc's language service gives each.
    expect(Object.fromEntries(Object.entries(shapes).map(([name, shape]) => [name, (shape as { doc?: string }).doc])))
      .toEqual({
        Config: "Configuration settings.\nBlock prose.",
        First: "The first.\nShared prose.",
        Second: "The second.\nShared prose.",
        Bare: undefined,
        Dup: "Same.",
        Mixed: "The mixed.\nMixed prose.",
      });
    expect(shapes.Config).not.toHaveProperty("deprecated");
    expect(shapes.Second).toMatchObject({ propertyDocs: { b: { doc: "The b." } } });
    expect(shapes.Second).not.toHaveProperty("tags");
    expect(shapes.Mixed).not.toHaveProperty("tags");
  });

  test("a declaration's JSDoc is found where tsc's language service finds it", () => {
    writeFileSync(join(dir, "placed.ts"), `/** The answer. */
export const answer = 42;
/** @overload */
/** Overloaded. */
export const lone = 1;
/** Pair. */
export const p1 = 1, p2 = 2;
export const owned = /** Owned doc. @secret @type {{ x: number }} */ ({ x: 1 });
/** Typed. @type {number} */
export const typed = 1;
export function make() {
  /** The maker's product. */
  return { run(): void {} };
}
export class H {
  /** Inner doc. */
  inner = { go(): void {} };
}
`);
    writeFileSync(join(dir, "placed-default.ts"), `/** The default's doc. */
export default { act(): void {} };
`);
    const entry = join(dir, `api-${files++}.ts`);
    writeFileSync(entry, `import * as Placed from "./placed.js";
import Default from "./placed-default.js";
export interface Api {
  placed(): typeof Placed;
  made(): ReturnType<typeof Placed.make>;
  inner(): Placed.H["inner"];
  default(): typeof Default;
}
`);
    const { services, shapes } = extractSchema({ entry, compilerOptions: STRICT, entryName: "Api", constants: [] });
    // As tsc's language service gives each: a variable's from its statement, but only the first's; a
    // value's from what holds it (a return, a field, a default export); an earlier block's
    // `@overload` tag; and of a block before a parenthesized value, only the tags that are not the
    // value's `@type`, while a variable's own `@type` stays.
    expect(Object.fromEntries(Object.entries(services).map(([name, service]) => [name, service.doc]))).toEqual({
      Api: "",
      "{ act(): void; }": "The default's doc.",
      "{ go(): void; }": "Inner doc.",
      "{ run(): void; }": "The maker's product.",
    });
    const placed = Object.values(shapes).find((shape) => "propertyDocs" in shape && "answer" in shape.propertyDocs!);
    expect(placed).toMatchObject({
      propertyDocs: {
        answer: { doc: "The answer." },
        lone: { doc: "Overloaded.\n@overload", tags: { overload: "" } },
        owned: { doc: "@secret", tags: { secret: "" } },
        p1: { doc: "Pair." },
        typed: { doc: "Typed.\n@type {number}", tags: { type: "{number}" } },
      },
    });
    expect((placed as { propertyDocs: object }).propertyDocs).not.toHaveProperty("p2");
  });

  test("a dotted namespace takes the JSDoc before its first name", () => {
    const { shapes } = extract(`/** The auth settings. @secret */
export namespace Settings.Auth { export const token: string = ""; }
/** Deep. @secret */
export namespace A.B.C { export const key: string = ""; }
export interface Api { auth(auth: typeof Settings.Auth, deep: typeof A.B.C): void; }
`);
    // As tsc's language service gives each: its tags mark where a CLI argument holds a secret.
    expect(shapes.Auth).toMatchObject({ doc: "The auth settings.\n@secret", tags: { secret: "" } });
    expect(shapes.C).toMatchObject({ doc: "Deep.\n@secret", tags: { secret: "" } });
  });

  test("a function assigned to an export takes its @param tags from the assignment's JSDoc", () => {
    writeFileSync(join(dir, "records.js"), `/**
 * Looks up a record.
 * @param {string} key The record key.
 */
exports.lookup = (key) => key;

/**
 * Finds one.
 * @param {string} id The id.
 */
module.exports.find = function (id) { return id; };

/** Either. @param {string} name The name. */
exports.first = exports.second = function (name) { return name; };
`);
    const entry = join(dir, `api-${files++}.ts`);
    writeFileSync(entry, `import * as Records from "./records.js";
export interface Api { records(): typeof Records; }
`);
    const { services } = extractSchema({ entry, compilerOptions: { ...STRICT, allowJs: true }, entryName: "Api", constants: [] });
    const records = Object.values(services).find((service) => service.methods.some((method) => method.name === "lookup"))!;
    // As tsc's language service gives each.
    expect(Object.fromEntries(records.methods.map((method) => [method.name, [method.doc, ...method.params.map((param) => param.doc)]])))
      .toEqual({
        find: ["Finds one.\n@param id The id.", "The id."],
        first: ["Either.\n@param name The name.", "The name."],
        lookup: ["Looks up a record.\n@param key The record key.", "The record key."],
        second: ["Either.\n@param name The name.", "The name."],
      });
  });

  test("an @inheritDoc in a block that defines a type still takes the base's docs", () => {
    const { shapes } = extract(`interface Base {
  /** The base token. @secret */
  token: string;
  /** The base key. @secret */
  key: string;
  /** The base id. @secret */
  id: string;
}
export interface Config extends Base {
  /** @typedef {string} Label @inheritDoc */
  token: string;
  /** @typedef {string} Other */
  key: string;
  /** @typedef {string} Ix @inheritDoc Its own. */
  id: string;
}
export interface Config {
  /** @since 1 */
  token: string;
  /** @since 2 */
  key: string;
  /** Own id. @since 3 */
  id: string;
}
export interface Api { config(): Config; }
`);
    // As tsc's language service gives each: the block's tags and text are the type's, its marker the
    // member's.
    expect((shapes.Config as { propertyDocs: unknown }).propertyDocs).toEqual({
      token: { doc: "The base token.\n@secret\n@since 1", tags: { secret: "", since: "1" } },
      key: { doc: "The base key.\n@since 2", tags: { since: "2" } },
      id: { doc: "The base id.\nOwn id.\n@secret\n@since 3", tags: { secret: "", since: "3" } },
    });
  });

  test("an accessor's tags are its own declarations', less a block that defines a type and documents no parameter", () => {
    const { shapes } = extract(`interface Base {
  /** @typedef {string} Alias */
  get alias(): string;
  /** Sets the alias. @secret */
  set alias(value: string);
  /** @typedef {string} Token */
  set token(value: string);
  /** The token. @secret @since 1 */
  get token(): string;
  /** The key. @secret */
  get key(): string;
  /** @typedef {Object} Shape @param value The value. */
  set shaped(value: string);
  get shaped(): string;
  /** @typedef {string} Ret @returns The ret. */
  get ret(): string;
  /** @callback Done @returns {void} */
  get done(): string;
}
export interface Config extends Base {
  get alias(): string;
  get token(): string;
  /** @typedef {string} Key */
  get key(): string;
  set shaped(value: string);
  get ret(): string;
  get done(): string;
}
export interface Api { config(): Config; }
`);
    // As tsc's language service gives each of Config's accessors.
    expect((shapes.Config as { propertyDocs: unknown }).propertyDocs).toEqual({
      alias: { doc: "Sets the alias.\n@secret", tags: { secret: "" } },
      token: { doc: "The token.\n@secret\n@since 1", tags: { secret: "", since: "1" } },
      key: { doc: "The key.\n@secret", tags: { secret: "" } },
      shaped: { doc: "@typedef Shape\n@param value The value.", tags: { typedef: "Shape" } },
      ret: { doc: "@typedef Ret\n@returns The ret.", tags: { typedef: "Ret" } },
    });
  });

  test("a static member takes its docs from the base class's static member, not its instance's", () => {
    const { services } = extract(`class Base {
  /** Instance token. */
  token = "";
  /** The token. @secret */
  static get token(): string { return ""; }
}
export class Derived extends Base {
  static override get token(): string { return ""; }
}
export interface Api { configure(options: Pick<typeof Derived, "token">): void; }
`);
    // Its tags mark where a CLI argument holds a secret.
    expect(services.Api!.methods[0]!.params[0]!.type).toMatchObject({
      propertyDocs: { token: { doc: "The token.\n@secret", tags: { secret: "" } } },
    });
  });

  test("a member that is its own base, through an interface extending the class that implements it, inherits nothing", () => {
    const { services } = extract(`export class Api implements Contract {
  ping(): void {}
  /** Mine. */
  pong(): void {}
}
interface Contract extends Api {}
`);
    expect(services.Api!.methods.map((method) => [method.name, method.doc])).toEqual([["ping", ""], ["pong", "Mine."]]);
    const declaredTwice = extract(`interface Contract extends Api { status(): string }
export declare class Api implements Contract { status(): string }
`);
    expect(declaredTwice.services.Api!.methods.map((method) => [method.name, method.doc])).toEqual([["status", ""]]);
  });

  test("a member's docs read while its base's are below do not stand for its own", () => {
    const source = (params: string) => `interface Documented extends Credentials {
  /** @secret */
  token: string;
}
export class Credentials implements Documented {
  token = "";
}
export interface Api { configure(${params}): void; }
`;
    // Reading Documented's token reads Credentials' token with Documented's below it, which a later
    // read of Credentials' own token must not take for its docs.
    for (const params of ["credentials: Credentials, documented: Documented", "documented: Documented, credentials: Credentials"]) {
      const { shapes } = extract(source(params));
      for (const name of ["Credentials", "Documented"]) {
        expect(shapes[name], `${name} of ${params}`).toMatchObject({ propertyDocs: { token: { doc: "@secret", tags: { secret: "" } } } });
      }
    }
    // Further down: Documented's token reads Sub's, which reads Credentials' getter for Sub's getter.
    const accessors = (params: string) => `interface Documented extends Sub {
  /** @secret */
  readonly token: string;
}
export class Credentials implements Documented {
  get token(): string { return ""; }
}
export class Sub extends Credentials {
  override get token(): string { return ""; }
}
export interface Api { configure(${params}): void; }
`;
    // The lookups run side by side, so Sub is reached deeper, at some depth after the walk through
    // Documented has read Credentials' getter with Documented left out.
    for (let depth = 0; depth <= 12; depth++) {
      const params = `first: Documented, later: ${"{ next: ".repeat(depth)}Sub${" }".repeat(depth)}`;
      const { shapes } = extract(accessors(params));
      expect(shapes.Sub, params).toMatchObject({ propertyDocs: { token: { doc: "@secret", tags: { secret: "" } } } });
    }
  });

  test("a destructured parameter takes the @param tag at its position", () => {
    const { services } = extract(`export interface Api {
  /**
   * @param options The options to open with.
   * @param mode How.
   */
  open({ key }: { key: string }, [mode]: [string]): void;
  /**
   * @param first One.
   * @param second.inner Nested.
   * @param third Three.
   */
  pair(first: string, { b }: { b: string }, third: string): void;
  /** @param a Only. */
  many(a: string, { c }: { c: string }): void;
}
`);
    expect(Object.fromEntries(services.Api!.methods.map((method) => [method.name, method.params.map((param) => param.doc)]))).toEqual({
      many: ["Only.", ""],
      open: ["The options to open with.", "How."],
      // Each `@param` tag counts, a nested one too, as in tsc's language service.
      pair: ["One.", "Nested.", "Three."],
    });
  });

  test("docs are read where the compiler finds them, before what declares a member, with @inheritDoc's text", () => {
    const { services } = extract(`export function make() {
  return {
    /** @param key The record key. */
    lookup: (key: string): string => key,
    /** Finds. @param id Which. */
    find(id: string): string { return id; },
  };
}
interface Base {
  /** Base. */
  more(): void;
}
export interface Api extends Base {
  open(): ReturnType<typeof make>;
  /** Mine. @inheritDoc And more. */
  more(): void;
}
`);
    const docs = Object.values(services).flatMap((service) => service.methods)
      .map((method) => [method.name, method.doc, method.params.map((param) => param.doc)]);
    expect(docs).toEqual(expect.arrayContaining([
      ["find", "Finds.\n@param id Which.", ["Which."]],
      ["lookup", "@param key The record key.", ["The record key."]],
      ["more", "Base.\nMine.And more.\n@inheritDoc And more.", []],
    ]));
  });

  test("a module's namespace is a capability, its exports its members", () => {
    writeFileSync(join(dir, "records.ts"), "/** Looks a record up. */\nexport function lookup(key: string): string { return key; }\n");
    const { services } = extract(`import * as Records from "./records.js";
export interface Api { open(): typeof Records; }
`);
    const records = Object.values(services).find((service) => service !== services.Api)!;
    expect(records.methods.map((method) => [method.name, method.doc])).toEqual([["lookup", "Looks a record up."]]);
  });

  test("a JSDoc block before a property's value documents it, its tags rendered as the checker renders tags", () => {
    const { services } = extract(`export const defaults = {
  token: /** @secret */ ("" as string),
  /** Named. @mutates */
  name: /** Inner. @deprecated old */ ("" as string),
  /**
   * @example
   *   code here
   * @see {@link Api | the api} and more
   * @see Api.configure
   * @see https://example.com/docs the docs
   * @throws {TypeError} If the ID is invalid.
   * @throws Bare.
   * @template T, U the types
   * @param x The x.
   */
  plain: "" as string,
  inner: /**
   * @example
   *   code here
   * @see {@link Api | the api} and more
   * @see Api.configure
   * @see https://example.com/docs the docs
   * @throws {TypeError} If the ID is invalid.
   * @throws Bare.
   * @template T, U the types
   * @param x The x.
   */ ("" as string),
};
export interface Api { configure(options: typeof defaults): void; }
`);
    const options = services.Api!.methods[0]!.params[0]!.type;
    if (options.kind !== "object") throw new Error(`options: ${options.kind}`);
    const docs = options.propertyDocs!;
    // Its tags mark where a CLI argument holds a secret.
    expect(docs.token).toEqual({ doc: "@secret", tags: { secret: "" } });
    expect(docs.name).toEqual({ doc: "Inner.\nNamed.\n@deprecated old\n@mutates", deprecated: "old" });
    expect(docs.inner).toEqual(docs.plain);
    expect(docs.plain!.doc).toBe([
      "@example   code here",
      "@see {@link Api | the api} and more",
      "@see Api.configure",
      "@see https://example.com/docs the docs",
      "@throws {TypeError} If the ID is invalid.",
      "@throws Bare.",
      "@template T, U the types",
      "@param x The x.",
    ].join("\n"));
  });

  test("a file named like one of TypeScript's libraries is the API's own, its members inheriting docs", () => {
    writeFileSync(join(dir, "lib.config.d.ts"), `export interface Base {
  /** The token. @secret */
  token: string;
}
export interface Config extends Base { token: string; }
`);
    const { services, shapes } = extract(`import type { Config } from "./lib.config.js";
export interface Api { configure(config: Config): void; }
`);
    const config = shapes.Config ?? services.Api!.methods[0]!.params[0]!.type;
    expect(config).toMatchObject({ propertyDocs: { token: { doc: "The token.\n@secret", tags: { secret: "" } } } });
  });

  test("a variable's inline type takes the variable statement's docs, whichever variable it types", () => {
    const { services } = extract(`/** Earlier. */
/** The status capability. */
export declare const status: { getState(): string };
/** The first. */
export declare const first: { one(): void }, second: { two(): void };
export interface Api { status(): typeof status; first(): typeof first; second(): typeof second; }
`);
    // As tsc's language service gives each.
    expect(Object.fromEntries(Object.entries(services).map(([name, service]) => [name, service.doc]))).toEqual({
      Api: "",
      "{ getState(): string; }": "The status capability.",
      "{ one(): void; }": "The first.",
      "{ two(): void; }": "The first.",
    });
  });

  test("a non-method member is a property, an optional method still a method", () => {
    const { services } = extract(`export interface Sub { ping(): void; }
export interface Api { a(): void; b?(): void; readonly c: string; d?: Sub | null; get e(): number; }
`);
    expect(services.Api!.methods.map((m) => m.name)).toEqual(["a", "b"]);
    expect(services.Api!.properties).toEqual([
      { name: "c", doc: "", type: { kind: "string" }, optional: false },
      { name: "d", doc: "", type: { kind: "union", branches: [{ kind: "null" }, { kind: "stub", service: "Sub" }] },
        optional: true },
      { name: "e", doc: "", type: { kind: "number" }, optional: false },
    ]);
    // A property's value comes from the side implementing the service.
    expect(services.Sub!.direction).toBe("server");
  });

  // capnweb serves an `RpcTarget`'s prototype, not its instance: a field, even one holding a
  // function, cannot be read or called over RPC, while a getter can.
  test("a class's surface is its prototype's members: its getters and methods, not its fields", () => {
    const { services } = extract(`export class Api {
  constructor(readonly id: string) {}
  readonly kind = "api";
  handler = () => 1;
  get size(): number { return 0; }
  ping(): void {}
}
`);
    expect(services.Api!.methods.map((m) => m.name)).toEqual(["ping"]);
    expect(services.Api!.properties).toEqual([{ name: "size", doc: "", type: { kind: "number" }, optional: false }]);
  });

  test("the entry reached again is a stub of it, whatever its members", () => {
    for (const member of ["b: string;", "b?(): void;"]) {
      const { services, shapes } = extract(`export interface Api { a(): Promise<Api>; ${member} }\n`);
      expect(services.Api!.methods[0]!.returns).toEqual({ kind: "stub", service: "Api" });
      expect(shapes).toEqual({});
    }
  });

  test("a stream's element type, absent when undeclared or any", () => {
    const { services } = extract(`export interface Api {
  a(): Promise<ReadableStream<string>>; b(): Promise<ReadableStream>; c(): Promise<ReadableStream<any>>;
  d(): Promise<WritableStream<Uint8Array>>;
}
`);
    expect(services.Api!.methods.map((m) => m.returns)).toEqual([
      { kind: "readableStream", element: { kind: "string" } },
      { kind: "readableStream" },
      { kind: "readableStream" },
      { kind: "writableStream", element: { kind: "bytes" } },
    ]);
  });

  test("a tuple's rest element, an array of arrays as one, a variadic type parameter as its element", () => {
    const { services } = extract(`export interface Api {
  a(): [string, ...number[]]; b(): [string, ...number[][]]; c<T extends boolean[]>(): [string, ...T];
}
`);
    expect(services.Api!.methods.map((m) => m.returns)).toEqual([
      { kind: "tuple", elements: [{ kind: "string" }], rest: { kind: "number" } },
      { kind: "tuple", elements: [{ kind: "string" }], rest: { kind: "array", element: { kind: "number" } } },
      { kind: "tuple", elements: [{ kind: "string" }], rest: { kind: "boolean" } },
    ]);
  });

  test("@mutates and @deprecated, read from the tag wherever it is in the comment", () => {
    const method = extract(`export interface Api {
  /**
   * Saves.
   * @deprecated Use
   * saveAll.
   * @mutates
   */
  save(): void;
}
`).services.Api!.methods[0]!;
    expect(method).toEqual({ name: "save", doc: "Saves.\n@deprecated Use\nsaveAll.\n@mutates", params: [],
      returns: { kind: "void" }, deprecated: "Use\nsaveAll.", mutates: true });
  });

  test("every other tag, by name, on services, methods, properties, named types and object properties", () => {
    const { services, shapes } = extract(`/** @audience agents */
export interface Api {
  /**
   * Opens.
   * @param id Which.
   * @returns The thing.
   * @throws When it is missing.
   * @example api.open("a")
   * @see close
   * @mutates
   * @category files
   * @beta
   * @since 2
   * @since and again
   */
  open(id: string): Promise<Config>;
  /** @since 3 */
  readonly version: string;
  /** No tags. */
  close(): void;
}
/** A configuration. @since 1 */
export type Config = {
  /**
   * The token.
   * @secret
   */
  token: string;
  /** Plain. */
  name: string;
};
`);
    const [close, open] = services.Api!.methods;
    expect(services.Api!.tags).toEqual({ audience: "agents" });
    // Sorted by name; a repeated tag's texts joined; a bare one "". The doc keeps every tag.
    expect(open!.tags).toEqual({ beta: "", category: "files", since: "2\nand again" });
    expect(Object.keys(open!.tags!)).toEqual(["beta", "category", "since"]);
    expect(open!.doc).toContain("@throws When it is missing.");
    expect(open!.mutates).toBe(true);
    expect("tags" in close!).toBe(false);
    expect(services.Api!.properties![0]!.tags).toEqual({ since: "3" });
    expect(shapes.Config).toMatchObject({ tags: { since: "1" } });
    expect((shapes.Config as Extract<ApiShape, { kind: "object" }>).propertyDocs).toEqual({
      name: { doc: "Plain." },
      token: { doc: "The token.\n@secret", tags: { secret: "" } },
    });
  });

  test("links in docs as written, only from the block that documents, inherited ones too", () => {
    const { services, shapes } = extract(`interface Base {
  /** Closes; see {@link Api.open}. */
  close(): void;
}
/** Reached from {@link Config}. */
export interface Api extends Base {
  /**
   * Was {@link Base}.
   * @param id Was {@link Config}.
   */
  /**
   * Opens {@link Config.token}, {@link Config.name | its name} or {@linkcode Base}.
   * Also {@link https://example.com the site}.
   * @param id Which {@linkplain Config | config}.
   * @deprecated use {@link Api.close | close}
   */
  open(id: string): Config;
  close(): void;
}
/** Holds a {@link Config.token}. */
export type Config = {
  /** Matches {@link Config.name}. */
  token: string;
  /** Was {@link Config.token}. */
  /** The name. */
  name: string;
};
`);
    const [close, open] = services.Api!.methods;
    expect(services.Api!.doc).toBe("Reached from {@link Config}.");
    expect(open!.doc).toBe("Opens {@link Config.token}, {@link Config.name | its name} or {@linkcode Base}.\n"
      + "Also {@link https://example.com the site}.\n@param id Which {@linkplain Config | config}.\n"
      + "@deprecated use {@link Api.close | close}");
    expect(open!.params[0]!.doc).toBe("Which {@linkplain Config | config}.");
    expect(open!.deprecated).toBe("use {@link Api.close | close}");
    expect(close!.doc).toBe("Closes; see {@link Api.open}.");
    expect(shapes.Config).toMatchObject({ doc: "Holds a {@link Config.token}." });
    expect((shapes.Config as Extract<ApiShape, { kind: "object" }>).propertyDocs).toEqual({
      token: { doc: "Matches {@link Config.name}." },
      name: { doc: "The name." },
    });
  });
});

describe("which side implements each service", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-schema-direction-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  let files = 0;
  const directions = (source: string) => {
    const entry = join(dir, `api-${files++}.ts`);
    writeFileSync(entry, source);
    const { services } = extractSchema({ entry, compilerOptions: STRICT, entryName: "Api", constants: [] });
    return Object.fromEntries(Object.entries(services).map(([name, service]) => [name, service.direction]));
  };
  // Method-only interfaces are capabilities, so these need no capnweb.
  const SERVICES = `export interface Handle { close(): void; }
export interface Reply { send(text: string): void; }
`;

  test("a result is the implementer's, a parameter the other side's, swapped across a client service", () => {
    expect(directions(`${SERVICES}export interface Sub { event(handle: Handle): Promise<Reply>; }
export interface Api { open(): Promise<Handle>; subscribe(sub: Sub): void; }
`)).toEqual({ Api: "server", Handle: "server", Reply: "client", Sub: "client" });
  });

  test("a function swaps the same way, as a parameter or as a result", () => {
    expect(directions(`${SERVICES}export interface Api { watch(callback: (handle: Handle) => Reply): void; }
`)).toEqual({ Api: "server", Handle: "server", Reply: "client" });
    expect(directions(`${SERVICES}export interface Api { sender(): Promise<(reply: Reply) => Handle>; }
`)).toEqual({ Api: "server", Handle: "server", Reply: "client" });
  });

  test("through named shapes, collections and writable streams' elements", () => {
    expect(directions(`${SERVICES}export type Wrapped = { handles: Map<string, Handle[]>; replies?: [Reply] };
export interface Api {
  give(wrapped: Wrapped): void; take(): Promise<Wrapped>; feed(): Promise<WritableStream<Reply>>;
  drain(): Promise<ReadableStream<Handle>>;
}
`)).toEqual({ Api: "server", Handle: "both", Reply: "both" });
    expect(directions(`${SERVICES}export interface Api { feed(): Promise<WritableStream<Reply>>; }
`)).toEqual({ Api: "server", Reply: "client" });
  });

  // Whichever way it is reached first, a service reached both ways is walked as each side's, so what
  // it reaches is too.
  test("a service reached both ways, and what it reaches", () => {
    const thing = "export interface Thing { listen(reply: Reply): void; open(): Promise<Handle>; }\n";
    const expected = { Api: "server", Handle: "both", Reply: "both", Thing: "both" };
    expect(directions(`${SERVICES}${thing}export interface Api { a(thing: Thing): void; b(): Promise<Thing>; }
`)).toEqual(expected);
    expect(directions(`${SERVICES}${thing}export interface Api { a(): Promise<Thing>; b(thing: Thing): void; }
`)).toEqual(expected);
  });
});

/** `RpcStub<RpcTarget>` read as untyped, with no `RpcTarget` service beside `Api` and `Sub`. */
function expectUntypedRpcTarget(schema: Schema) {
  expect(Object.keys(schema.services)).toEqual(["Api", "Sub"]);
  expect(schema.services.Api!.methods.map((m) => m.returns)).toEqual([{ kind: "stub" }, { kind: "stub", service: "Sub" }]);
}

// capnweb's base types are recognised by where they are installed, or by `isRuntimeFile`: TypeScript
// reads a linked package at its real path, which has no `node_modules/capnweb/` in it, and capnweb's
// own fixtures import its sources directly.
describe("recognises capnweb's declarations", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-schema-runtime-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const installed = realpathSync(join(PACKAGE, "node_modules", "capnweb"));
  for (const copy of ["checkout/capnweb", "vendor/capnweb"]) {
    mkdirSync(join(dir, copy, "dist"), { recursive: true });
    cpSync(join(installed, "package.json"), join(dir, copy, "package.json"));
    cpSync(join(installed, "dist", "index.d.ts"), join(dir, copy, "dist", "index.d.ts"));
  }
  mkdirSync(join(dir, "node_modules"));
  symlinkSync(installed, join(dir, "node_modules", "capnweb"), "dir");
  const options = { strict: true, module: ModuleKind.NodeNext, moduleResolution: ModuleResolutionKind.NodeNext,
    // capnweb's declarations import `node:http`, which this directory has no types for.
    skipLibCheck: true };
  const extract = (from: string, isRuntimeFile?: (fileName: string) => boolean) => {
    const entry = join(dir, `api-${from.replace(/\W+/g, "-")}${isRuntimeFile ? "-named" : ""}.ts`);
    writeFileSync(entry, `import type { RpcStub, RpcTarget } from ${JSON.stringify(from)};
export interface Sub extends RpcTarget { ping(): Promise<void>; }
export interface Api extends RpcTarget { any(): Promise<RpcStub<RpcTarget>>; sub(): Promise<RpcStub<Sub>>; }
`);
    return extractSchema({ entry, entryName: "Api", compilerOptions: options, ...(isRuntimeFile ? { isRuntimeFile } : {}) });
  };
  test("an installed package", () => {
    expectUntypedRpcTarget(extract("capnweb"));
  });
  test("a vendored copy, named by the isRuntimeFile option", () => {
    expectUntypedRpcTarget(extract("./vendor/capnweb/dist/index.js", (file) => file.includes("/vendor/capnweb/")));
  });
  test("an RpcTarget from a copy not named is taken for the API's own, an empty service", () => {
    const schema = extract("./checkout/capnweb/dist/index.js");
    expect(schema.services.Api!.methods[0]!.returns).toEqual({ kind: "stub", service: "RpcTarget" });
  });
  // capnweb types a declared RpcPromise<X> result as it does Promise<X>: X's own shape.
  test("an RpcPromise result, the shape of what it resolves to", () => {
    const entry = join(dir, "api-rpc-promise.ts");
    writeFileSync(entry, `import type { RpcPromise, RpcTarget } from "capnweb";
export interface Sub extends RpcTarget { ping(): Promise<void>; }
export interface Api extends RpcTarget {
  count(): RpcPromise<number>; record(): RpcPromise<{ title: string }>; sub(): RpcPromise<Sub>;
}
`);
    const schema = extractSchema({ entry, entryName: "Api", compilerOptions: options });
    expect(Object.keys(schema.services)).toEqual(["Api", "Sub"]);
    expect(schema.services.Api!.methods.map((m) => m.returns)).toEqual([
      { kind: "number" },
      { kind: "object", properties: { title: { kind: "string" } } },
      { kind: "stub", service: "Sub" },
    ]);
  });
  // capnweb accepts RpcStub<X> for an unbranded X, which the graph may already hold as a value.
  test("a value type also used as a capability, refused naming it", () => {
    const entry = join(dir, "api-value-stub.ts");
    writeFileSync(entry, `import type { RpcStub, RpcTarget } from "capnweb";
export interface X { a(): void; b: string; }
export interface Api extends RpcTarget { get(): Promise<X>; stub(): Promise<RpcStub<X>>; }
`);
    expect(() => extractSchema({ entry, entryName: "Api", compilerOptions: options }))
      .toThrow(/X: a value elsewhere in the graph, so it cannot also be a capability/);
  });
  test("a capability also used as a value, refused whichever is reached first", () => {
    const entry = join(dir, "api-stub-value.ts");
    writeFileSync(entry, `import type { RpcStub, RpcTarget } from "capnweb";
export interface X { a(): void; b: string; }
export interface Api extends RpcTarget { get(): Promise<RpcStub<X>>; stub(): Promise<X>; }
`);
    expect(() => extractSchema({ entry, entryName: "Api", compilerOptions: options }))
      .toThrow(/X: a capability elsewhere in the graph, so it cannot also be a value/);
  });
  // `RpcStub<{}>` and a value `{}` are one type to TypeScript.
  test("an anonymous type both a stub's target and a value, inlined whichever is reached first", () => {
    const entry = join(dir, "api-anonymous-stub-value.ts");
    writeFileSync(entry, `import type { RpcStub, RpcTarget } from "capnweb";
export interface Api extends RpcTarget { a(): Promise<RpcStub<{}>>; b(): Promise<{ input: {} }>; }
export interface Api2 extends RpcTarget { a(): Promise<{ input: {} }>; b(): Promise<RpcStub<{}>>; }
`);
    for (const [entryName, stub, value] of [["Api", 0, 1], ["Api2", 1, 0]] as const) {
      const methods = extractSchema({ entry, entryName, compilerOptions: options }).services[entryName]!.methods;
      expect(methods[stub]!.returns).toEqual({ kind: "stub", service: "{}" });
      expect(methods[value]!.returns)
        .toEqual({ kind: "object", properties: { input: { kind: "object", properties: {} } } });
    }
  });
  // An API's own augmentation of capnweb merges into its interfaces, but its members are the API's.
  test("an augmentation of the runtime module, whose members are the API's own", () => {
    const entry = join(dir, "api-augmented.ts");
    writeFileSync(entry, `import type { RpcStub, RpcTarget } from "capnweb";
declare module "capnweb" { interface RpcTarget { extra(): Promise<string>; } }
export interface Sub extends RpcTarget { ping(): Promise<void>; }
export interface Api extends RpcTarget { own(): Promise<number>; sub(): Promise<RpcStub<Sub>>; }
`);
    const schema = extractSchema({ entry, entryName: "Api", compilerOptions: options });
    expect(schema.services.Api!.methods.map((m) => m.name)).toEqual(["extra", "own", "sub"]);
    expect(schema.services.Sub!.methods.map((m) => m.name)).toEqual(["extra", "ping"]);
  });
});

// The Workers runtime's types reach an API through workers-types' global declarations, which a
// `types` entry loads as a script rather than as a module: their members are the runtime's too.
describe("recognises the Workers runtime's global types", () => {
  const dir = mkdtempSync(join(tmpdir(), "api-schema-workers-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "node_modules", "@cloudflare"), { recursive: true });
  symlinkSync(realpathSync(join(PACKAGE, "node_modules", "capnweb")), join(dir, "node_modules", "capnweb"), "dir");
  symlinkSync(realpathSync(join(PACKAGE, "node_modules", "@cloudflare", "workers-types")),
    join(dir, "node_modules", "@cloudflare", "workers-types"), "dir");
  const options = { strict: true, module: ModuleKind.NodeNext, moduleResolution: ModuleResolutionKind.NodeNext,
    skipLibCheck: true, lib: ["lib.esnext.d.ts"], types: ["@cloudflare/workers-types/experimental"] };
  const extract = (name: string, source: string, isRuntimeFile?: (fileName: string) => boolean) => {
    const entry = join(dir, `${name}.ts`);
    writeFileSync(entry, `import type { RpcStub, RpcTarget } from "capnweb";\n${source}`);
    return extractSchema({ entry, entryName: "Api", compilerOptions: options, ...(isRuntimeFile ? { isRuntimeFile } : {}) });
  };
  test("an interface extending the global DurableObject keeps only its own methods", () => {
    const schema = extract("api", `export interface Room extends DurableObject { greet(name: string): Promise<string>; }
export interface Api extends RpcTarget { room(): Promise<RpcStub<Room>>; binding(): Promise<Fetcher>;
  object(): Promise<RpcStub<DurableObject>>; }
`);
    expect(schema.services.Room!.methods.map((m) => m.name)).toEqual(["greet"]);
    expect(schema.services.Api!.methods.find((m) => m.name === "object")!.returns).toEqual({ kind: "stub" });
    const binding = schema.services.Api!.methods.find((m) => m.name === "binding")!.returns;
    expect(binding.kind === "stub" && binding.service && schema.services[binding.service]!.methods).toEqual([]);
    expect(Object.keys(schema.services).toSorted()).toEqual(["Api", "Room", (binding as { service: string }).service]
      .toSorted());
  });
  test("with workers-types not recognised, its members are taken for the API's own", () => {
    const schema = extract("api-unnamed", `export interface Room extends DurableObject { greet(name: string): Promise<string>; }
export interface Api extends RpcTarget { room(): Promise<RpcStub<Room>>; }
`, (file) => file.includes("/node_modules/capnweb/"));
    expect(schema.services.Room!.methods.map((m) => m.name)).toContain("alarm");
  });
  test("a global augmentation of the runtime's interface, whose members are the API's own", () => {
    const schema = extract("api-augmented", `declare global { interface DurableObject { extra(): Promise<string>; } }
export interface Room extends DurableObject { greet(name: string): Promise<string>; }
export interface Api extends RpcTarget { room(): Promise<RpcStub<Room>>; }
`);
    expect(schema.services.Room!.methods.map((m) => m.name)).toEqual(["extra", "greet"]);
  });
});

/** The method names of each interface `file` declares, read from the syntax alone. */
function declaredMethods(file: string): Map<string, string[]> {
  using source = typescriptApi().createSourceFile(file, readFileSync(file, "utf8"));
  return new Map(source.sourceFile.statements.filter(isInterfaceDeclaration).map((declaration) => [
    declaration.name.text,
    declaration.members.filter(isMethodSignatureDeclaration).map((member) => member.name.getText()).toSorted(),
  ]));
}

test("workshop-shared's API: the whole graph, and every subscriber's full method list", () => {
  const schema = extractSchema(WORKSHOP_API);
  const method = (service: string, name: string) => schema.services[service]?.methods.find((m) => m.name === name);
  expect(method("PublicApi", "authenticate")?.returns).toEqual({ kind: "stub", service: "AuthenticatedApi" });
  expect(method("AuthenticatedApi", "openWorkspace")?.returns).toEqual({ kind: "stub", service: "Overseer" });
  expect(method("Overseer", "getGadget")?.returns).toEqual({ kind: "stub", service: "GadgetClient" });
  expect(method("GadgetClient", "connectToGadget")?.returns).toEqual({ kind: "stub" });
  expect(schema.constants.SERVICE_SALT?.length).toBe(16);
  for (const name of ["PublicApi", "AuthenticatedApi", "Overseer"]) expect(schema.services[name]?.direction, name).toBe("server");

  const methods = Object.values(schema.services).reduce((n, service: SchemaService) => n + service.methods.length, 0);
  expect(methods, `${methods} methods`).toBeGreaterThan(150);

  const subscribers = new Map<string, string>();
  let functions = 0;
  for (const [service, { methods: list }] of Object.entries(schema.services)) {
    for (const m of list.filter((x) => x.name.startsWith("subscribe"))) {
      const callback = m.params.find(p => p.type.kind === "function" || p.type.kind === "stub")!.type;
      if (callback.kind === "function") {
        functions++;
        expect(callback.params.map((p) => p.name), `${service}.${m.name}`).toEqual(["metadata"]);
      } else {
        expect(callback.kind, `${service}.${m.name}`).toBe("stub");
        subscribers.set(`${service}.${m.name}`, (callback as { service: string }).service);
      }
    }
  }
  expect(functions).toBe(1);
  expect([...new Set(subscribers.values())].toSorted()).toEqual([
    "ActionsSubscriber", "AiChatSubscriber", "ConnectedAccountsSubscriber", "ConsoleLogSubscriber",
    "NotificationSubscriber", "OutputsSubscriber", "OwnBlueprintsSubscriber", "PresenceSubscriber",
    "UnreadStateSubscriber", "UserPreferencesSubscriber", "WorkpiecesSubscriber",
    "WorkspaceHooksSubscriber", "WorkspaceSummarySubscriber", "WorkspacesSubscriber",
  ]);
  // A client-implemented interface keeps every method it declares, so the client can implement it
  // from the schema alone.
  const declared = declaredMethods(WORKSHOP_API.entry);
  for (const name of subscribers.values()) {
    expect(declared.has(name), `${name} in ${WORKSHOP_API.entry}`).toBe(true);
    expect(schema.services[name]!.methods.map((m) => m.name), name).toEqual(declared.get(name));
    expect(schema.services[name]!.direction, name).toBe("client");
  }
  expect(schema.services.AiChatSubscriber!.methods.some((m) => m.name === "changeApplied")).toBe(true);
});
