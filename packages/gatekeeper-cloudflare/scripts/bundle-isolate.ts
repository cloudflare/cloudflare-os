/// <reference types="node" />
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { isProductPath } from "../src/workers/products.ts";
import compiled from "../src/workers/routes/routes.json" with { type: "json" };

// Local build tools `cf` imports, and its own modules that only drive them. None
// can run in a Worker.
const LOCAL_TOOLS =
  /^(miniflare|blake3-wasm|@cloudflare\/(build-output-utils|config|runtime-types)|\.\/(wrangler-migration|autoconfig|containers)-[\w-]{8}\.mjs)(\/|$)/;

/** A module of `cf`, as its build names them: what it holds, then a hash. */
const CF_MODULE = /^\.\/(.+)-[\w-]{8}\.mjs$/;

/** Importing a local tool works. Using one throws, and says what to do instead. */
const stub = (name: string) => `
  const fail = (key) => { throw new Error(${JSON.stringify(
    `This command needs "${name}", which builds or runs code on a local machine and is not ` +
      "available here. Nothing was sent by this step. To upload Worker code, run " +
      "`upload-version`. For the rest, `cf --help` lists the API commands.",
  )} + " (" + String(key) + ")"); };
  module.exports = Object.create(new Proxy({}, {
    get: (_, key) => typeof key === "symbol" || key === "then" || key === "__esModule"
      ? undefined
      : function () { fail(key); },
  }));`;

type Commands = {
  commands: {
    command: string;
    fullPath: string[];
    summary: string;
    httpMethod?: string;
    apiPath?: string;
  }[];
  descriptions: Record<string, string>;
};
type Schemas = { schemas: Record<string, { path: string }> };

/** `cf` commands for the shell itself, which send nothing. */
const SHELL_GROUPS = ["cli", "schema"];

/**
 * What `cf cli search` and `cf schema` read from `_meta/` beside the running
 * module, cut to the commands whose requests the gate knows. A Worker sees its
 * own modules as files under `/bundle`.
 */
async function readMeta(dist: string) {
  const read = async <T>(name: string) =>
    JSON.parse(await readFile(fileURLToPath(new URL(`_meta/${name}`, dist).href), "utf8")) as T;
  const all = await read<Commands>("commands.json");
  const local = await read<Commands>("hand-written-commands.json");
  const schemas = await read<Schemas>("schemas.json");

  const known = Object.entries(schemas.schemas).filter(([, { path }]) => isProductPath(path));
  const names = new Set(known.map(([name]) => `cf ${name}`));
  const kept = new Set([...known.map(([name]) => name.split(" ")[0]!), ...SHELL_GROUPS]);
  const offered = new Set(compiled.routes.map(({ route }) => route));
  const deletes = all.commands.filter(
    ({ fullPath, httpMethod, apiPath }) =>
      kept.has(fullPath[0]!) && httpMethod === "DELETE" && !offered.has(`DELETE ${apiPath}`),
  );
  const cut = (meta: Commands) => ({
    ...meta,
    commands: meta.commands.filter(
      ({ command, fullPath }) => names.has(command) || SHELL_GROUPS.includes(fullPath[0]!),
    ),
    descriptions: Object.fromEntries(
      Object.entries(meta.descriptions).filter(([name]) => kept.has(name.split(" ")[0]!)),
    ),
  });
  return {
    kept,
    refusedDeletes: Object.fromEntries(
      deletes.map(({ fullPath, summary }) => [fullPath.join(" "), summary]),
    ),
    groups: new Set(all.commands.map(({ fullPath }) => fullPath[0]!)),
    files: {
      "_meta/commands.json": JSON.stringify(cut(all)),
      "_meta/hand-written-commands.json": JSON.stringify(cut(local)),
      "_meta/schemas.json": JSON.stringify({ ...schemas, schemas: Object.fromEntries(known) }),
    },
  };
}

/** Stands in for a product's commands, which `cf` loads when one is run. */
const droppedGroup = (group: string, kept: Set<string>) => {
  const others = [...kept].map((name) => `"cf ${name}"`).join(", ");
  const message =
    `"cf ${group}" is not available in this shell, so nothing was sent. ` +
    `It has ${others}. "cf cli search <task>" finds a command.`;
  // JSON leaves these alone, though they can mean something else inside a script.
  const text = JSON.stringify(message).replaceAll(
    /[<>\u2028\u2029]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  return `const fail = () => { throw new Error(${text}); };
export default { builder: fail, handler: fail };`;
};

/**
 * Bundles the shell and `cf` into the modules each script's isolate loads.
 * After changing the `cf` version, run `pnpm conformance`: this package's tests
 * do not notice when a command behaves differently.
 */
export async function bundleIsolate(): Promise<Record<string, string>> {
  const { kept, refusedDeletes, groups, files } = await readMeta(new URL(".", import.meta.resolve("cf")).href);
  const seen = new Set<string>();
  const result = await build({
    entryPoints: [fileURLToPath(new URL("../src/workers/isolate.ts", import.meta.url).href)],
    bundle: true,
    write: false,
    minify: true,
    format: "esm",
    platform: "node",
    target: "esnext",
    conditions: ["workerd", "worker", "import"],
    external: ["cloudflare:*"],
    loader: { ".wasm": "empty", ".node": "empty" },
    define: {
      "import.meta.url": '"file:///bundle/isolate.js"',
      REFUSED_DELETES: JSON.stringify(refusedDeletes),
    },
    banner: {
      js:
        'import { createRequire as __createRequire } from "node:module";' +
        'const require = __createRequire("file:///bundle/isolate.js");',
    },
    logLevel: "error",
    plugins: [
      {
        name: "stub-local-tools",
        setup(b) {
          // Without the `.mjs`, which would make esbuild read the stub as an ES module.
          b.onResolve({ filter: LOCAL_TOOLS }, ({ path }) => ({
            path: path.replace(CF_MODULE, "$1"),
            namespace: "stub",
          }));
          b.onLoad({ filter: /.*/, namespace: "stub" }, ({ path }) => ({ contents: stub(path) }));
        },
      },
      {
        // Only what each product's commands import is left out, so what they share stays.
        name: "drop-products",
        setup(b) {
          b.onResolve({ filter: CF_MODULE }, ({ path, kind }) => {
            const group = CF_MODULE.exec(path)![1]!;
            if (kind !== "dynamic-import" || !groups.has(group)) return undefined;
            seen.add(group);
            return kept.has(group) ? undefined : { path: group, namespace: "dropped" };
          });
          b.onLoad({ filter: /.*/, namespace: "dropped" }, ({ path }) => ({
            contents: droppedGroup(path, kept),
          }));
        },
      },
    ],
  });
  // A `cf` release that names its modules differently would silently ship every product again.
  const missing = [...kept].filter((group) => !seen.has(group));
  if (missing.length) throw new Error(`cf no longer loads ${missing.join(", ")} as expected.`);
  return { "isolate.js": result.outputFiles[0].text, ...files };
}

// The Worker imports the result as text. ASCII only: a release refuses a bundle that holds
// characters above U+00FF.
if (import.meta.main) {
  const text = JSON.stringify(await bundleIsolate()).replace(
    /[\u007f-\uffff]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
  const outDir = fileURLToPath(new URL("../src/generated/", import.meta.url).href);
  await mkdir(outDir, { recursive: true });
  await writeFile(`${outDir}isolate.txt`, text);
}
