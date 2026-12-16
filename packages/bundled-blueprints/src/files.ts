// Reads a bundled blueprint's files: from the files/ tree it is committed as, or out of a
// `.gadget` archive exported from a Workshop.
//
// What the build produces is the file map itself. The Workshop backend makes a git commit of it
// when it installs the blueprint, so nothing here writes an archive; the reader remains for the
// `<name>.gadget` layout a blueprint directory may still use and for importing an export. Archive
// version 1 holds a gzip-compressed Yjs snapshot of the files, which is read here. Version 2
// holds a git packfile, which the importer hands to git.
//
// A blueprint's files/ tree may be authored in TypeScript: `client.ts` and `server.ts` are each
// bundled with their `lib/**/*.ts` imports into the `client.js` / `server.js` the blueprint ships,
// so the running gadget and the agent that later edits it see one JavaScript file per side, as
// they do for a blueprint written in plain JavaScript.

import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { gunzipSync } from "node:zlib";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as Y from "yjs";
import type { Metafile } from "esbuild";
import { type ModuleScan, scanModule } from "./scan.ts";
import pkg from "../package.json" with { type: "json" };

const MAGIC = 0xec2e2d3a2300e317n;
// The archive version whose content is a Yjs snapshot, and the one whose content is a git pack.
const SNAPSHOT_VERSION = 1;
const RELEASE_VERSION = 2;
const PREFIX_BYTES = 24;
const MAX_METADATA_BYTES = 64 * 1024;
const MAX_CONTENT_BYTES = 32 * 1024 * 1024;
const MAX_SOURCE_BYTES = 32 * 1024 * 1024;
const textDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function findInterruptedImportBackups(
  entries: Dirent[],
  label: string,
): Map<string, string> {
  const visibleDirectories = new Set(entries
      .filter(entry => entry.isDirectory() && !entry.name.startsWith("."))
      .map(entry => entry.name));
  const backups = new Map<string, string>();
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const match = /^\.(.+)\.backup-\d+$/su.exec(entry.name);
    const name = match?.[1];
    if (!name || name.startsWith(".") || visibleDirectories.has(name)) continue;
    const existing = backups.get(name);
    if (existing) {
      invalid(label, `multiple interrupted import backups for ${name}: ${existing}, ${entry.name}`);
    }
    backups.set(name, entry.name);
  }
  return backups;
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function invalid(label: string, message: string): never {
  throw new Error(`${label}: ${message}`);
}

/** A `.gadget` archive, taken apart but with its content not yet read. */
export type BlueprintArchive = {
  /**
   * Which form `content` takes: 1 for a snapshot, which {@link extractFiles} reads, or 2 for a
   * git packfile of the release commit that `metadata.commitId` names.
   */
  version: 1 | 2;
  /** The blueprint's metadata as the archive holds it: parsed JSON, otherwise unchecked. */
  metadata: Record<string, unknown>;
  content: Uint8Array;
};

/** Splits a `.gadget` archive of either version into its metadata and its content. */
export function parseArchive(bytes: Uint8Array, label: string): BlueprintArchive {
  if (bytes.byteLength < PREFIX_BYTES) invalid(label, "too short to be a .gadget archive");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getBigUint64(0) !== MAGIC) invalid(label, "not a .gadget archive (bad magic)");
  const version = view.getUint32(8);
  if (version !== SNAPSHOT_VERSION && version !== RELEASE_VERSION) {
    invalid(label, `unsupported archive version ${version}`);
  }

  const metadataLength = view.getUint32(12);
  const contentLength = Number(view.getBigUint64(16));
  if (metadataLength === 0 || metadataLength > MAX_METADATA_BYTES) {
    invalid(label, "metadata size is out of range");
  }
  if (!Number.isSafeInteger(contentLength) || contentLength > MAX_CONTENT_BYTES) {
    invalid(label, "content size is out of range");
  }
  if (PREFIX_BYTES + metadataLength + contentLength !== bytes.byteLength) {
    invalid(label, "lengths in prefix do not match archive size");
  }

  let metadata: Record<string, unknown>;
  try {
    metadata = JSON.parse(textDecoder.decode(
        bytes.subarray(PREFIX_BYTES, PREFIX_BYTES + metadataLength)));
  } catch (err) {
    invalid(label, `metadata is not valid UTF-8 JSON (${errorMessage(err)})`);
  }
  return { version, metadata, content: bytes.subarray(PREFIX_BYTES + metadataLength) };
}

/** Reads the files out of a version 1 archive's content, a gzip-compressed Yjs snapshot. */
export function extractFiles(content: Uint8Array, label: string): Map<string, string> {
  let update: Uint8Array;
  try {
    update = gunzipSync(content, { maxOutputLength: MAX_SOURCE_BYTES });
  } catch (err) {
    invalid(label, `content is not a valid gzip-compressed blueprint (${errorMessage(err)})`);
  }

  const doc = new Y.Doc();
  try {
    Y.applyUpdateV2(doc, update);
  } catch (err) {
    invalid(label, `content is not a valid Yjs V2 update (${errorMessage(err)})`);
  }

  if ([...doc.share.keys()].some(name => name !== "")) {
    invalid(label, "content contains a non-canonical named Yjs root");
  }
  const root = doc.getMap();
  const entries = [...root];
  validateFilePaths(entries.map(([filename]) => filename), label);
  const files = new Map<string, string>();
  for (const [filename, value] of entries) {
    if (!(value instanceof Y.Text)) invalid(label, `${filename} is not text`);
    files.set(filename, value.toString());
  }
  return files;
}

/**
 * Reads a blueprint's files/ tree into the file map the blueprint ships.
 *
 * Every regular file under `filesDir` is read as UTF-8 and validated as a portable path; a tree
 * holding TypeScript is then compiled by {@link bundleTypeScriptSources}, so the returned map is
 * what the installed gadget sees, not what is on disk.
 */
export async function readSourceFiles(
  filesDir: string,
  label: string,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  let totalBytes = 0;
  const root = await lstat(filesDir);
  if (root.isSymbolicLink()) invalid(label, "must not be a symlink");
  if (!root.isDirectory()) invalid(label, "must be a directory");

  const visit = async (directory: string, prefix: string): Promise<void> => {
    for (const entry of (await readdir(directory, { withFileTypes: true }))
        .toSorted((a, b) => compareNames(a.name, b.name))) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      validateFilePath(path, label);
      if (entry.isSymbolicLink()) invalid(label, `${path} must not be a symlink`);
      if (entry.isDirectory()) {
        await visit(join(directory, entry.name), path);
        continue;
      }
      if (!entry.isFile()) invalid(label, `${path} must be a regular file or directory`);
      const bytes = await readFile(join(directory, entry.name));
      totalBytes += bytes.byteLength;
      if (totalBytes > MAX_SOURCE_BYTES) invalid(label, "source files are too large");
      try {
        files.set(path, textDecoder.decode(bytes));
      } catch (err) {
        invalid(label, `${path} is not valid UTF-8 (${errorMessage(err)})`);
      }
    }
  };

  await visit(filesDir, "");
  validateFilePaths(files.keys(), label);
  return await bundleTypeScriptSources(filesDir, files, label);
}

/**
 * The two gadget entry points, each bundled for the runtime that loads it: the client runs as an
 * ES module inside a sandboxed browser iframe, the server as a Durable Object class in workerd.
 *
 * `external` is what that runtime supplies, and it is little, one module a side. The iframe gets
 * `capnweb`, which the page's import map points at the Cap'n Web its RPC session with the frame
 * uses, so a `main(gadget, host)` UI can import `RpcTarget` and `RpcStub` from the same copy that
 * delivered `gadget` and `host` (`UiBundle.modules` in workshop-shared's api.ts). The Durable
 * Object gets `cloudflare:workers`, the one `cloudflare:` module the gadget's worker loader
 * gives it (`loadGadgetWorker` in the backend's overseer.ts: its outbound network is a
 * FetchLoopback with no `connect` handler, so `cloudflare:sockets` is moot, and none of the flags
 * behind the others). Everything else a blueprint imports has to be a file it owns or a gadget
 * library (see {@link auditInputs}), so a
 * bare `import "yjs"` fails this build rather than going missing inside the sandbox -- and so does
 * `cloudflare:test`, which a `BUNDLED_BLUEPRINTS_DIR` tree no tsc program checks could otherwise
 * ship to a Durable Object that fails to instantiate, or `capnweb` on the server, whose module map
 * holds nothing by that name.
 */
const ENTRY_POINTS = [
  { name: "client", platform: "browser", external: ["capnweb"] },
  { name: "server", platform: "neutral", external: ["cloudflare:workers"] },
] as const;

type EntryPoint = (typeof ENTRY_POINTS)[number];

/**
 * This package's name, read from its manifest so that it cannot drift from the `exports` there: a
 * blueprint imports a gadget library as `<PACKAGE_NAME>/libraries/<name>/<side>`, the subpath the
 * manifest exports, which is how tsc, vitest and an editor resolve the import with no alias.
 */
const PACKAGE_NAME: string = pkg.name;

/**
 * This package's root, beside the `src/` this module is in. The build aliases {@link PACKAGE_NAME}
 * to it (see {@link bundleTypeScriptSources}), so a blueprint's library import resolves to the
 * libraries this build ships with whether or not a `node_modules` above the blueprint could resolve
 * the package: the tests' temporary fixtures and a `BUNDLED_BLUEPRINTS_DIR` tree elsewhere have
 * none.
 */
const packageRoot = (): string => resolve(dirname(fileURLToPath(import.meta.url)), "..");

/**
 * The shape of a library import as a blueprint may write it: {@link LIBRARY_PREFIX} and then the
 * library's directory name and the side imported, with no extension -- the two subpath patterns
 * the manifest exports.
 */
const LIBRARY_PREFIX = `${PACKAGE_NAME}/libraries/`;
const LIBRARY_SUBPATH = /^([a-z][a-z0-9-]*)\/(client|server)$/u;

/**
 * Whether `path` is `directory` or under it. `relative` answers with a `..` first segment when it
 * is not, or with an absolute path when the two are on different drives, which is outside too.
 */
function contains(directory: string, path: string): boolean {
  const rel = relative(directory, path);
  return !isAbsolute(rel) && rel.split(/[\\/]/u)[0] !== "..";
}

/** Where a blueprint's TypeScript modules live; everything under it is an input to the entries. */
const LIB_PREFIX = "lib/";

/** The ECMAScript level both gadget runtimes accept, and what the blueprint tsconfigs target. */
const GADGET_TARGET = "es2022";

/**
 * Declaration files carry no code: dropped rather than compiled. Only the plain spelling: a
 * `.d.mts` or `.d.cts` describes a module flavour the blueprint cannot hold, so it is refused with
 * the sources it would describe (see {@link UNSUPPORTED_TYPESCRIPT_PATTERN}).
 */
const DECLARATION_PATTERN = /\.d\.ts$/u;

/**
 * TypeScript spellings a gadget module may not use, declarations included. Each would type-check
 * but reach the blueprint as raw TypeScript or not at all, so they are rejected rather than
 * half-supported: JSX has no runtime here (the client is hand-written DOM code), and the ESM/CJS
 * variants say nothing a blueprint needs -- both bundles are ES modules.
 */
const UNSUPPORTED_TYPESCRIPT_PATTERN = /\.(?:tsx|mts|cts)$/u;

/**
 * A module: a file that can name another. What a blueprint holding TypeScript may not also hold in
 * JavaScript, and what a JavaScript blueprint ships as written (see {@link checkShippedImports}).
 */
const MODULE_PATTERN = /\.[cm]?[jt]s$/u;

/**
 * A reference to `require` that survived bundling. Both bundles are ES modules and neither gadget
 * runtime supplies `require`, so esbuild rewrites any reference it could not resolve at build time
 * -- a call with a computed path, or a literal one, since the entry's externals are ES module
 * imports; `require.resolve(...)`; `typeof require`; a bare `require` passed along -- to its
 * `__require` shim, which throws "Dynamic require ... is not supported" when called. It reports no
 * warning and, for a computed path, records no import in the metafile, so the output is scanned for
 * the shim instead. The same name is the inner function of esbuild's `__commonJS` wrapper, emitted
 * around a module it took for CommonJS -- one assigning `module.exports`, or, under a package.json
 * above the tree that says `"type": "commonjs"`, one with imports but no export -- whose shape is
 * not what the type check saw either, so the one test refuses both. A source identifier of that
 * name is refused with them rather than told apart. Comments cannot trip this: esbuild drops
 * ordinary ones from the output.
 */
const RESIDUAL_REQUIRE_PATTERN = /\b__require\b/u;

/**
 * esbuild's comment naming the module whose code follows, as a path relative to `absWorkingDir`.
 * Ordinary comments are dropped from a bundle, so this is the only `// ` line one holds.
 */
const MODULE_COMMENT_PATTERN = /^\/\/ (.+)$/gmu;

/**
 * The extensions TypeScript resolves as written: `./lib/blocks.ts` and `./data.json` name those
 * files and nothing else, where any other spelling is completed (see {@link resolveWithinFiles}).
 */
const RESOLVED_AS_WRITTEN = /\.(?:ts|json)$/u;

/**
 * The JavaScript extension TypeScript rewrites to a source one, i.e. `./lib/blocks.js` naming
 * `lib/blocks.ts`. It is the only such rewrite a gadget module can need: the other dialects
 * TypeScript spells this way are rejected before any specifier is resolved (see
 * {@link UNSUPPORTED_TYPESCRIPT_PATTERN}).
 */
const JAVASCRIPT_EXTENSION = /\.js$/u;

/**
 * Replaces the TypeScript in a files/ tree with the JavaScript the blueprint ships.
 *
 * `client.ts` and `server.ts` each become `client.js` / `server.js`, bundling whatever they import
 * from `lib/`; those `lib/` modules are inputs to the bundles and are not stored themselves.
 * `.d.ts` files carry no code and are dropped. Every other file passes through unchanged -- a
 * bundle inlining one (a JSON data file, say) does not remove it, because a module the blueprint
 * still ships may import it too -- so a blueprint written in JavaScript builds exactly as it did
 * before TypeScript was allowed here.
 *
 * A gadget library is inlined the same way. The blueprint imports it by this package's name
 * (`<PACKAGE_NAME>/libraries/<name>/<side>`), and esbuild is given that name as an alias for the
 * package root, so the import resolves to the libraries beside this module without a
 * `node_modules` above the blueprint: a `BUNDLED_BLUEPRINTS_DIR` tree elsewhere builds against the
 * libraries this build ships with. The blueprint stays self-contained -- a gadget created from the
 * blueprint carries its own copy of the library as of its instantiation, and nothing resolves the
 * package name at runtime.
 *
 * Bundles are readable rather than minified, because the agent edits the installed file, and
 * tree-shaking annotations are ignored, so a `"sideEffects": false` in an enclosing package.json
 * cannot drop a side-effect-only import (see the option below). The only imports that survive are
 * the ones the entry's runtime supplies (see {@link ENTRY_POINTS}); every other specifier has to
 * resolve to a file the blueprint owns or to a gadget library. esbuild enforces that for bare
 * specifiers, which it resolves or fails on, but not for URLs: `import x from "https://..."` is
 * left in the output as an external without a word, so the bundle's surviving imports are checked
 * against the entry's allowlist here.
 *
 * Rejected, rather than silently mis-shipped: a JavaScript module in a tree that holds TypeScript,
 * which would ship as written beside bundles it cannot share code with -- a blueprint is written in
 * one or the other; a `package.json` inside a TypeScript tree, whose `browser` field or `imports`
 * map would steer the bundler's resolution of the blueprint's own modules away from what the type
 * check saw, and a module the bundler resolved to another of the blueprint's files by way of a
 * `package.json` above the tree, which the in-tree refusal cannot see (see {@link auditInputs});
 * a `.ts` file that is neither an entry nor under `lib/`; a TypeScript
 * dialect the blueprint has no place for (see {@link UNSUPPORTED_TYPESCRIPT_PATTERN}); a `lib/`
 * module no entry imports, which would be dropped from the blueprint; an input the bundle inlined that is
 * neither one of the blueprint's own files nor a library reached by its package subpath, from the
 * right side, which would inline code the blueprint does not own (see {@link auditInputs}); a
 * dynamic `import()` or `require()` of anything but a string literal, refused from the source
 * before the bundler could expand a pattern into every file it matches (see {@link scanModule}),
 * and again in the output should one reach it through a library (see {@link auditInputs}); a
 * module that binds the name `require`, which the scan would read as the module loader and the
 * bundler would not (see {@link ModuleScan.rebindsRequire}); a
 * generated `client.js` or `server.js` that collides with a file or directory the tree already
 * holds; a reference to `require` the bundler could not resolve away, which would throw when
 * reached (see {@link RESIDUAL_REQUIRE_PATTERN}); and, in a JavaScript module the blueprint ships
 * as written, an import of a gadget library, which only the bundle can inline (see
 * {@link checkShippedImports}).
 */
async function bundleTypeScriptSources(
  filesDir: string,
  files: Map<string, string>,
  label: string,
): Promise<Map<string, string>> {
  const output = new Map<string, string>();
  const libSources = new Set<string>();
  const entries: EntryPoint[] = [];
  // Each TypeScript module's imports, read once and shared with the reachability walk below.
  const scans = new Map<string, ModuleScan>();
  const typescript = [...files.keys()]
    .some(path => path.endsWith(".ts") && !DECLARATION_PATTERN.test(path));
  for (const [path, source] of files) {
    if (DECLARATION_PATTERN.test(path)) {
      // Ships no code, but can name a `lib/` module in type position (see importedModules).
      scans.set(path, scanModule(path, source));
      continue;
    }
    if (UNSUPPORTED_TYPESCRIPT_PATTERN.test(path)) {
      invalid(label, `${path} is not a gadget module: gadget TypeScript is plain .ts, not .tsx, ` +
          `.mts or .cts`);
    }
    if (!path.endsWith(".ts")) {
      if (typescript && MODULE_PATTERN.test(path)) {
        invalid(label, `${path} is a JavaScript module in a TypeScript blueprint; a blueprint is ` +
            `written in one or the other, since a module that ships as written cannot import ` +
            `what the bundle compiled away`);
      }
      if (typescript && path.split("/").at(-1) === "package.json") {
        invalid(label, `${path} is a package.json in a TypeScript blueprint; the bundler would ` +
            `read it, and its browser field or imports map can send an import of one of the ` +
            `blueprint's modules to another, so the tree ships none`);
      }
      output.set(path, source);
      continue;
    }
    const scan = scanModule(path, source);
    scans.set(path, scan);
    if (scan.rebindsRequire) {
      invalid(label, `${path} binds the name require; a bare require(...) is read as the module ` +
          `loader, which the bundler leaves alone once the name is rebound, so a module may not ` +
          `rebind it`);
    }
    if (scan.dynamic) {
      invalid(label, `${path} contains ${scan.dynamic}(...): a dynamic import whose path is not ` +
          `a string literal; the bundler would expand a pattern into every file it matches, or ` +
          `leave a computed path unchecked`);
    }
    if (path.startsWith(LIB_PREFIX)) {
      libSources.add(path);
      continue;
    }
    const entry = ENTRY_POINTS.find(candidate => `${candidate.name}.ts` === path);
    if (!entry) {
      invalid(label, `${path} is not a gadget module: only client.ts, server.ts and ` +
          `${LIB_PREFIX}**/*.ts are compiled`);
    }
    entries.push(entry);
  }
  if (entries.length === 0) {
    const [orphan] = libSources;
    if (orphan) invalid(label, `${orphan} has no client.ts or server.ts to bundle it`);
    // A JavaScript blueprint: its modules ship as written, so what they import is checked here.
    for (const [path, source] of output) {
      if (MODULE_PATTERN.test(path)) checkShippedImports(path, source, label);
    }
    return output;
  }

  // Loaded on demand: esbuild drives a native binary, and the JavaScript-only path through here
  // (the importer's, for one) never needs it.
  const { build } = await import("esbuild");
  // esbuild reports every path it touches with symlinks resolved (a temporary directory on macOS
  // sits under one), so the roots it is compared against, and the root it is given to resolve the
  // package name to, are resolved the same way.
  const [rootDir, packageDir] = await Promise.all([realpath(filesDir), realpath(packageRoot())]);
  const librariesDir = join(packageDir, "libraries");
  // Every input esbuild inlined into some bundle, as a shipped path: what the bundles can witness
  // of a `lib/` module being wanted.
  const bundled = new Set<string>();
  await Promise.all(entries.map(async entry => {
    let metafile: Metafile;
    let text: string;
    try {
      const result = await build({
        absWorkingDir: rootDir,
        entryPoints: [`${entry.name}.ts`],
        bundle: true,
        external: [...entry.external],
        alias: { [PACKAGE_NAME]: packageDir },
        format: "esm",
        platform: entry.platform,
        target: GADGET_TARGET,
        charset: "utf8",
        minify: false,
        // A `"sideEffects": false` in whatever package.json encloses the tree applies to the
        // package's own relative imports too, so esbuild would drop `import "./lib/setup.ts"` from
        // the output with only a warning, which the silent log level swallows and the audit cannot
        // see: the source names the module, so it counts as imported, and a dropped input is
        // simply absent from the metafile. Blueprints and libraries write no `@__PURE__`
        // annotations, so nothing else is kept.
        ignoreAnnotations: true,
        sourcemap: false,
        write: false,
        metafile: true,
        logLevel: "silent",
        // A blueprint's compile must not pick up whichever tsconfig sits above its directory --
        // BUNDLED_BLUEPRINTS_DIR can name a tree anywhere.
        tsconfigRaw: {},
      });
      metafile = result.metafile;
      text = result.outputFiles[0]!.text;
    } catch (err) {
      invalid(label, `${entry.name}.ts failed to bundle: ${errorMessage(err)}`);
    }
    for (const input of auditInputs(metafile, entry, files, rootDir, librariesDir, label)) {
      bundled.add(input);
    }
    for (const bundle of Object.values(metafile.outputs)) {
      for (const imported of bundle.imports) {
        if (imported.external && !matchesExternal(imported.path, entry.external)) {
          invalid(label, `${entry.name}.ts imports ${imported.path}, which the ${entry.name} ` +
              `runtime does not supply`);
        }
      }
      // The page loads client.js by the Workshop backend's UI rules (`buildUiBundle` in its
      // ui-bundle.ts), which refuse what survives to here: an import() in UI code at all -- only an
      // external's can survive, the bundle inlines the rest -- and an import in a client.js with no
      // default export, which the page would run as a legacy UI that cannot import.
      if (entry.name !== "client") continue;
      const dynamic = bundle.imports.find(imported => imported.kind === "dynamic-import");
      if (dynamic) {
        invalid(label, `client.ts imports ${dynamic.path} with import(), which UI code cannot ` +
            `use; import it statically`);
      }
      const [first] = bundle.imports;
      if (first && !bundle.exports.includes("default")) {
        invalid(label, `client.ts imports ${first.path}, so it must start the UI from a default ` +
            `export: \`export default { main(gadget, host) { ... } }\``);
      }
    }
    if (scanModule(`${entry.name}.js`, text).dynamic === "import") {
      invalid(label, `${entry.name}.ts contains a dynamic import whose path is not a string ` +
          `literal; the bundler cannot check it`);
    }
    if (RESIDUAL_REQUIRE_PATTERN.test(text)) {
      invalid(label, `${entry.name}.ts references require: a require(...) the bundler could not ` +
          `resolve, or a module it took for CommonJS (a module.exports assignment, or a ` +
          `package.json above the blueprint with "type": "commonjs"); the bundle is an ES module ` +
          `and the gadget runtime has no require`);
    }
    output.set(`${entry.name}.js`, nameLibraryModules(text, metafile, rootDir, librariesDir));
  }));
  // A `lib/` module is wanted if some bundle inlined it, or if the source names it. Types are
  // erased before the bundle is written, so a module holding only the shared contract is inlined
  // nowhere and only the source can witness it (see importedModules); the metafile is kept beside
  // it so that a module the bundler reached by a path the parse did not attribute to an import is
  // still vouched for, rather than reported as unimported by a build that shipped it.
  const imported = importedModules(files, scans, entries.map(entry => `${entry.name}.ts`));
  for (const lib of libSources) {
    if (!imported.has(lib) && !bundled.has(lib)) {
      invalid(label, `${lib} is not imported by any entry point`);
    }
  }
  // The bundle added client.js / server.js, which the on-disk check never saw: a client.js/
  // directory of non-modules would otherwise ship.
  const shipped = new Map([...output].toSorted(([a], [b]) => compareNames(a, b)));
  validateFilePaths(shipped.keys(), label);
  return shipped;
}

/**
 * Walks what esbuild inlined into an entry's bundle, import by import, and rejects anything that is
 * not the blueprint's own or a gadget library reached the one way a blueprint may reach one.
 * Returns the blueprint's own files the bundle inlined, as shipped paths.
 *
 * The walk starts at the entry and follows `metafile.inputs[*].imports`, so every input is met as
 * the edge that brought it in and an error names the importer and the specifier as written. An
 * import written in a blueprint file that lands outside the blueprint's files has to be a library
 * import: spelled `<PACKAGE_NAME>/libraries/<name>/<side>` (see {@link LIBRARY_SUBPATH}), of the
 * entry's own side -- a client that imported a library's server side would drag a Durable Object
 * into the iframe -- and resolved to exactly that library's `<side>.ts`, since esbuild's extension
 * probing would otherwise also accept a `client/index.ts` or a `client.tsx` beside it. Any other
 * spelling -- a relative path that climbs out of files/, an absolute path, a bare specifier some
 * `node_modules` above the blueprint happens to satisfy, the package root or one of its `src/`
 * modules -- is refused, so the package subpath is the libraries' only door and a library's `src/`
 * is not reachable from a blueprint by any path. An import written inside a library may reach any
 * module under `libraries/`, but never `node_modules`: a library's npm dependency would be inlined
 * into a blueprint nothing audits. An input inside files/ that a blueprint module imported must be
 * the one module its specifier names (see {@link resolveWithinFiles}), so a `browser` field or
 * `imports` map in a `package.json` above the blueprint cannot swap one of the blueprint's modules
 * for another behind the type check's back. An external import is not an input and is not walked;
 * the bundle's surviving imports are checked against the entry's runtime in
 * {@link bundleTypeScriptSources}.
 *
 * One kind of edge is external without being an import the runtime will see: a dynamic `import()`
 * of a template literal with substitutions, which esbuild expands into a glob -- every `.js` under
 * `lib/`, for `` import(`./lib/${name}.js`) `` -- and records as an external edge with the wildcard
 * path, while the files it matched -- anywhere the pattern reaches, including outside files/ --
 * become inputs no edge points at, and the output calls a glob helper rather than `import()`. The
 * walk rejects the wildcard edge, and then requires that it met every input the metafile lists, so
 * a bundle that inlines something no import brought in is refused whatever produced it. The edge
 * is reached only from a library's code: a blueprint's own files are refused before the build (see
 * {@link scanModule}), which is the first line; this is the backstop.
 *
 * Types are erased before esbuild builds this graph, so an `import type` of the wrong side is not
 * seen here and not an error: nothing of it reaches the bundle.
 */
function auditInputs(
  metafile: Metafile,
  entry: EntryPoint,
  files: ReadonlyMap<string, string>,
  rootDir: string,
  librariesDir: string,
  label: string,
): Set<string> {
  const own = new Set<string>();
  const entryPath = `${entry.name}.ts`;
  const seen = new Set([entryPath]);
  const queue = [entryPath];
  for (let importer = queue.pop(); importer !== undefined; importer = queue.pop()) {
    if (files.has(importer)) own.add(importer);
    for (const imported of metafile.inputs[importer]?.imports ?? []) {
      if (imported.external) {
        if (imported.path.includes("*")) {
          invalid(label, `${importer} imports ${imported.path}: a dynamic import of a template ` +
              `literal, which the bundler expands to every file the pattern matches and cannot ` +
              `check`);
        }
        continue;
      }
      const input = imported.path;
      const specifier = imported.original ?? input;
      if (!files.has(input)) {
        // Inputs are relative to files/.
        const absolute = resolve(rootDir, input);
        if (files.has(importer)) {
          if (specifier !== PACKAGE_NAME && !specifier.startsWith(`${PACKAGE_NAME}/`)) {
            invalid(label, `${importer} imports ${specifier}, which is outside the blueprint's ` +
                `files`);
          }
          const library = specifier.startsWith(LIBRARY_PREFIX)
              ? LIBRARY_SUBPATH.exec(specifier.slice(LIBRARY_PREFIX.length))
              : null;
          if (!library) {
            invalid(label, `${importer} imports ${specifier}, which is not a library import ` +
                `(${LIBRARY_PREFIX}<name>/client or ${LIBRARY_PREFIX}<name>/server)`);
          }
          const [, name, side] = library;
          if (side !== entry.name) {
            invalid(label, `${importer} imports ${specifier} from the ${entry.name} side`);
          }
          if (absolute !== join(librariesDir, name, `${side}.ts`)) {
            invalid(label, `${importer} imports ${specifier}, which does not resolve to the ` +
                `library's ${side}.ts`);
          }
        } else if (!contains(librariesDir, absolute) ||
            absolute.split(/[\\/]/u).includes("node_modules")) {
          invalid(label, `${importer} imports ${specifier}, which is outside the gadget libraries`);
        }
      } else if (files.has(importer) &&
          (!isRelative(specifier) || resolveWithinFiles(files, importer, specifier) !== input)) {
        invalid(label, `${importer} imports ${specifier}, which the bundler resolved to ${input} ` +
            `rather than the module TypeScript resolves the specifier to; a package.json above ` +
            `the blueprint is steering it, or the bundler prefers a file TypeScript never reads ` +
            `(one without an extension, say)`);
      }
      if (!seen.has(input)) {
        seen.add(input);
        queue.push(input);
      }
    }
  }
  for (const input of Object.keys(metafile.inputs)) {
    if (!seen.has(input)) {
      invalid(label, `${entryPath} inlined ${input}, which no import the audit followed reaches`);
    }
  }
  return own;
}

/**
 * Names each library module inlined into `text` by its package path rather than by the path
 * esbuild wrote, which is relative to the blueprint's files/ and so, for a tree outside this
 * package, climbs to the filesystem root and spells out where the checkout that built it lives.
 * What ships stays a function of its sources: the same blueprint builds the same files anywhere,
 * and its fingerprint with them. Only a path the metafile lists as an input is rewritten; a template
 * literal whose own line spells exactly such a path would be rewritten with it, which the README
 * lists among the build's limits.
 */
function nameLibraryModules(
  text: string,
  metafile: Metafile,
  rootDir: string,
  librariesDir: string,
): string {
  return text.replace(MODULE_COMMENT_PATTERN, (comment, path: string) => {
    if (!Object.hasOwn(metafile.inputs, path)) return comment;
    const absolute = resolve(rootDir, path);
    if (!contains(librariesDir, absolute)) return comment;
    const subpath = relative(librariesDir, absolute).split(/[\\/]/u).join("/");
    return `// ${PACKAGE_NAME}/libraries/${subpath}`;
  });
}

/** Whether `specifier` is one of the `external` modules of an entry point. */
function matchesExternal(specifier: string, externals: readonly string[]): boolean {
  return externals.includes(specifier);
}

/**
 * Rejects an import in `source`, a module the blueprint ships as written, that names a gadget
 * library by this package's name: the build inlines a library into a TypeScript entry only, so a
 * shipped module's copy of the specifier would be resolved against nothing. The specifier is
 * compared decoded (see {@link scanModule}), so spelling the name with an escape does not get it
 * past the check. A relative import needs no check: a shipped module can only sit in a JavaScript
 * blueprint, where every module it could name ships beside it.
 *
 * A direct edge is enough: a chain through another shipped module is caught when that module is
 * read in turn. Static `import`/`export ... from` declarations and a literal `import()` or
 * `require()` are what fail module instantiation; a dynamic import of a computed path in shipped
 * JavaScript resolves at runtime and is not checked, as it never was.
 */
function checkShippedImports(path: string, source: string, label: string): void {
  for (const specifier of scanModule(path, source).specifiers) {
    if (specifier === PACKAGE_NAME || specifier.startsWith(`${PACKAGE_NAME}/`)) {
      invalid(label, `${path} imports ${specifier}: a gadget library is inlined by the build ` +
          `into a TypeScript entry only; ${path} ships as written, and the runtime has nothing ` +
          `to resolve the package name against`);
    }
  }
}

/**
 * The blueprint's own files reachable from `entryPaths` by following import specifiers, as read
 * from each module's syntax tree in `scans`.
 *
 * It exists to prove that a `lib/` module is wanted, so it has to see every import the compiler
 * sees, and it does: an `import type` declaration and a type-position `import("...")` are nodes
 * like any other, so a module imported only for its types is counted, which no compiled output can
 * witness. It is exact in the other direction too -- a specifier-shaped string in a comment is not
 * an import. A module the bundler inlined by some path this does not follow is vouched for by the
 * bundle instead, in {@link bundleTypeScriptSources}.
 */
function importedModules(
  files: ReadonlyMap<string, string>,
  scans: ReadonlyMap<string, ModuleScan>,
  entryPaths: string[],
): Set<string> {
  const reached = new Set(entryPaths);
  const queue = [...entryPaths];
  for (let path = queue.pop(); path !== undefined; path = queue.pop()) {
    for (const specifier of scans.get(path)?.specifiers ?? []) {
      if (!isRelative(specifier)) continue;
      const imported = resolveWithinFiles(files, path, specifier);
      if (imported === undefined || reached.has(imported)) continue;
      reached.add(imported);
      queue.push(imported);
    }
  }
  return reached;
}

/** Whether `specifier` is spelled relative to its importer, the only way to name a file of the blueprint's own. */
const isRelative = (specifier: string): boolean =>
    specifier.startsWith("./") || specifier.startsWith("../");

/**
 * The one shipped path a relative `specifier` written in `importer` names, or `undefined` when it
 * names none of `files`.
 *
 * The spellings are tried in TypeScript's order, and the first that exists wins, since that is the
 * module the type check read and so the only one the bundle may ship. A path with an extension
 * TypeScript resolves as written (`.ts`, `.json`) names that file alone; a JavaScript extension
 * names the source or declaration behind it (`./lib/blocks.js` is `lib/blocks.ts`); anything else
 * -- an omitted extension, or one TypeScript has no module for -- names the source, the
 * declaration, or a directory's index module, never a file spelled that way: `./lib/foo` is
 * `lib/foo.ts` even beside a file `lib/foo`, which esbuild would take first and ship where the
 * type check read something else. With both `lib/foo.ts` and `lib/foo/index.ts` present, `./lib/foo`
 * is `lib/foo.ts` and nothing else. A specifier reaching above files/ resolves to nothing here --
 * the bundle rejects that as an import outside the blueprint (see {@link auditInputs}).
 */
function resolveWithinFiles(
  files: ReadonlyMap<string, string>,
  importer: string,
  specifier: string,
): string | undefined {
  const segments = importer.split("/").slice(0, -1);
  for (const segment of specifier.split("/")) {
    if (segment === "" || segment === ".") continue;
    if (segment !== "..") {
      segments.push(segment);
      continue;
    }
    if (segments.length === 0) return undefined;
    segments.pop();
  }
  const path = segments.join("/");
  if (path === "") return undefined;
  const candidates = RESOLVED_AS_WRITTEN.test(path) ? [path]
      : JAVASCRIPT_EXTENSION.test(path)
      ? [path.replace(JAVASCRIPT_EXTENSION, ".ts"), path.replace(JAVASCRIPT_EXTENSION, ".d.ts"), path]
      : [`${path}.ts`, `${path}.d.ts`, `${path}/index.ts`, `${path}/index.d.ts`];
  return candidates.find(candidate => files.has(candidate));
}

function validateFilePaths(paths: Iterable<string>, label: string): void {
  const allPaths = [...paths];
  if (allPaths.length === 0) invalid(label, "blueprint must contain at least one source file");
  validatePortablePaths(allPaths, label);
}

export function validatePortablePaths(paths: Iterable<string>, label: string): void {
  const portablePaths = new Map<string, string>();
  const portableDirectories = new Map<string, string>();
  for (const path of paths) {
    validateFilePath(path, label);
    const portable = portablePath(path);
    const existing = portablePaths.get(portable);
    if (existing) {
      invalid(label, `${path} aliases ${existing} on case-insensitive filesystems`);
    }
    const conflictingDirectory = portableDirectories.get(portable);
    if (conflictingDirectory) {
      invalid(label, `${path} conflicts with directory ${conflictingDirectory} on ` +
          `case-insensitive filesystems`);
    }
    portablePaths.set(portable, path);

    const segments = path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const directory = segments.slice(0, i).join("/");
      const portableDirectory = portablePath(directory);
      const existingDirectory = portableDirectories.get(portableDirectory);
      if (existingDirectory && existingDirectory !== directory) {
        invalid(label, `${directory} aliases directory ${existingDirectory} on ` +
            `case-insensitive filesystems`);
      }
      const existingFile = portablePaths.get(portableDirectory);
      if (existingFile) {
        invalid(label, `${path} conflicts with file ${existingFile} on ` +
            `case-insensitive filesystems`);
      }
      portableDirectories.set(portableDirectory, directory);
    }
  }

  for (const [portable, path] of portablePaths) {
    let slash = portable.indexOf("/");
    while (slash !== -1) {
      const parent = portablePaths.get(portable.slice(0, slash));
      if (parent) {
        invalid(label, `${path} conflicts with file ${parent}`);
      }
      slash = portable.indexOf("/", slash + 1);
    }
  }
}

function validateFilePath(path: string, label: string): void {
  if (typeof path !== "string" || path.includes("\\") || path.includes("\0") ||
      path.split("/").some(segment => segment === "" || segment === "." || segment === "..")) {
    invalid(label, `unsafe blueprint file path ${JSON.stringify(path)}`);
  }
  for (const segment of path.split("/")) {
    if ([...segment].some(char => char.codePointAt(0)! <= 0x1f) || /[<>:"|?*]/u.test(segment) ||
        /[. ]$/u.test(segment) ||
        /^(con|prn|aux|nul|com[1-9\u00b9\u00b2\u00b3]|lpt[1-9\u00b9\u00b2\u00b3])(?:\.|$)/iu
            .test(segment) ||
        /^\.git(?:ignore)?$/iu.test(segment)) {
      invalid(label, `non-portable blueprint file path ${JSON.stringify(path)}`);
    }
  }
}

function portablePath(path: string): string {
  return path.normalize("NFC").toLowerCase().toUpperCase().toLowerCase().normalize("NFC");
}

function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
