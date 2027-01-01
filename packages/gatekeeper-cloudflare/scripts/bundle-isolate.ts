/// <reference types="node" />
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { pack } from "../src/workers/isolate-modules.ts";

// Local tools `cf` imports, none of which can run in a Worker.
const LOCAL_TOOLS = /^(miniflare|blake3-wasm|@cloudflare\/runtime-types)(\/|$)/;

/** Importing a local tool works. Using one throws, and says what to do instead. */
const stub = (name: string) => `
  const fail = (key) => { throw new Error(${JSON.stringify(
    `This command needs "${name}", which builds or runs code on a local machine and is not ` +
      "available here. Nothing was sent by this step.",
  )} + " (" + String(key) + ")"); };
  module.exports = Object.create(new Proxy({}, {
    get: (_, key) => typeof key === "symbol" || key === "then" || key === "__esModule"
      ? undefined
      : function () { fail(key); },
  }));`;

/** What everything imports as `node:fs`, except this file itself. */
const LIMITED_FS = fileURLToPath(new URL("../src/workers/limited-fs.ts", import.meta.url).href);

/**
 * Where a Worker's Node modules ignore what `cf` is told: relative paths skip the current directory,
 * and the home directory skips `HOME`.
 */
const SHELL_AWARE: Record<string, string> = {
  path: `
    import path from "node:path";
    export * from "node:path";
    export const resolve = (...parts) => path.resolve(process.cwd(), ...parts);
    export const relative = (from, to) => path.relative(resolve(from), resolve(to));
    const own = { ...path, resolve, relative };
    export const posix = own;
    own.posix = own;
    export default own;`,
  os: `
    import os from "node:os";
    export * from "node:os";
    export const homedir = () => process.env.HOME ?? os.homedir();
    export default { ...os, homedir };`,
};

/** What `cf cli search` and `cf schema` read beside the running module, which a Worker sees under `/bundle`. */
const META = ["commands.json", "hand-written-commands.json", "schemas.json"];

/**
 * Bundles the shell and `cf` into the modules each script's isolate loads.
 * After changing the `cf` version, run `pnpm conformance`: this package's tests
 * do not notice when a command behaves differently.
 */
export async function bundleIsolate(): Promise<Record<string, string>> {
  const dist = new URL(".", import.meta.resolve("cf"));
  const files = Object.fromEntries(
    await Promise.all(
      META.map(async (name) => [`_meta/${name}`, await readFile(fileURLToPath(new URL(`_meta/${name}`, dist).href), "utf8")] as const),
    ),
  );
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/workers/isolate.ts", import.meta.url).href)],
    bundle: true,
    write: false,
    // `cf` loads each product when it is asked for. In one file, V8 would compile them all each time.
    splitting: true,
    outdir: "/bundle",
    minify: true,
    format: "esm",
    platform: "node",
    target: "esnext",
    external: ["cloudflare:*"],
    define: {
      "import.meta.url": '"file:///bundle/isolate.js"',
    },
    logLevel: "error",
    plugins: [
      {
        name: "follow-the-shell",
        setup(b) {
          b.onResolve({ filter: /^(node:)?(path|os)$/ }, ({ path, namespace }) => {
            const name = path.replace("node:", "");
            return namespace === "shell" ? { path: `node:${name}`, external: true } : { path: name, namespace: "shell" };
          });
          b.onLoad({ filter: /.*/, namespace: "shell" }, ({ path }) => ({ contents: SHELL_AWARE[path] }));
        },
      },
      {
        name: "limit-files",
        setup(b) {
          b.onResolve({ filter: /^(node:)?fs(\/promises)?$/ }, ({ path, importer }) => {
            if (importer === LIMITED_FS) return { path, external: true };
            return path.endsWith("/promises")
              ? { path, namespace: "promises" }
              : { path: LIMITED_FS };
          });
          b.onLoad({ filter: /.*/, namespace: "promises" }, () => ({
            contents: `
              import { promises } from "node:fs";
              export const { access, constants, cp, lstat, mkdir, mkdtemp, open } = promises;
              export const { readdir, readFile, realpath, rename, rm, stat, unlink } = promises;
              export const { writeFile } = promises;
              export default promises;`,
          }));
        },
      },
      {
        name: "stub-local-tools",
        setup(b) {
          b.onResolve({ filter: LOCAL_TOOLS }, ({ path }) => ({ path, namespace: "stub" }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stub(path) }));
        },
      },
    ],
  });
  // ASCII only. V8 holds other text at two bytes a character, which for this much is a fifth of a
  // Worker's memory, and a release refuses a bundle that has characters above U+00FF. esbuild leaves
  // those in regular expressions, template strings and comments, where an escape means the same, as
  // it does in JSON.
  const modules = {
    ...Object.fromEntries(result.outputFiles.map(({ path: file, text }) => [path.basename(file), text])),
    ...files,
  };
  return Object.fromEntries(
    Object.entries(modules).map(([name, text]) => [
      name,
      text.replace(
        /[\u007f-\uffff]/g,
        (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
      ),
    ]),
  );
}

if (import.meta.main) {
  const outDir = fileURLToPath(new URL("../src/generated/", import.meta.url).href);
  await mkdir(outDir, { recursive: true });
  await writeFile(`${outDir}isolate.txt`, pack(await bundleIsolate()));
}
