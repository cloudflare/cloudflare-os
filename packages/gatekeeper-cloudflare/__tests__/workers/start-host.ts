/// <reference types="node" />
// Builds and starts host.ts, for the shell's tests and for the conformance run.
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";
import { bundleIsolate } from "../../scripts/bundle-isolate.ts";
import { pack } from "../../src/workers/isolate-modules.ts";

export type HostModules = { "host.js": string; "isolate-modules.txt": string };

export async function buildHost(): Promise<HostModules> {
  const host = await build({
    entryPoints: [fileURLToPath(new URL("./host.ts", import.meta.url).href)],
    bundle: true,
    write: false,
    format: "esm",
    target: "es2022",
    external: ["cloudflare:*", "node:*", "isolate-modules.txt"],
  });
  return { "host.js": host.outputFiles[0]!.text, "isolate-modules.txt": pack(await bundleIsolate()) };
}

/** `outbound` answers every request that leaves the gate. */
export const startHost = (modules: HostModules, TOKEN: string, outbound: (request: Request) => Promise<Response>) =>
  new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          name: "host",
          compatibilityDate: "2026-09-04",
          compatibilityFlags: ["nodejs_compat"],
          modules: [
            { type: "ESModule", path: "host.js", contents: modules["host.js"] },
            { type: "Text", path: "isolate-modules.txt", contents: modules["isolate-modules.txt"] },
          ],
          bindings: { TOKEN },
          workerLoaders: { LOADER: {} },
          durableObjects: { CONNECTION: { className: "Connection", useSQLite: true } },
          outboundService: outbound as never,
        },
      ],
    } as never),
  );
