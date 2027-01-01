// Writes a Hono server's operations from an OpenAPI document. Forge's own command runs plugins only as
// WebAssembly, so this runs the plugin here, on what Forge's `parse()` returns.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "@cloudflare/forge";
import { document, type Options } from "./document.ts";
import { plugin } from "./plugin.ts";
import type { Generated } from "./print.ts";

export { document, plugin };
export type { Generated, Options };

export const generate = (given: object, options: Options): Generated[] =>
  plugin.generate(parse(JSON.stringify(document(given, options))));

/** The files in `folder` that differ from what was generated. */
export const stale = (generated: readonly Generated[], folder: string): string[] =>
  generated
    .filter(
      ({ path, content }) =>
        !existsSync(join(folder, path)) || readFileSync(join(folder, path), "utf8") !== content,
    )
    .map(({ path }) => path);

export function write(generated: readonly Generated[], folder: string): void {
  mkdirSync(folder, { recursive: true });
  for (const { path, content } of generated) writeFileSync(join(folder, path), content);
}
