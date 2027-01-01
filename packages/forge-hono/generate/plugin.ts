// The plugin, in Forge's own `Plugin` interface. It reads nothing but the `forge` it is given and uses
// no Node API, so whatever runs Forge plugins can run it: `index.ts` does so in this process.

import { prepare, type Given } from "./prepare.ts";
import { files, type Generated } from "./print.ts";
import type { Forge, Plugin } from "@cloudflare/forge/plugin";

export const plugin = {
  generate(forge: Forge): Generated[] {
    const given = forge.extension("x-hono") as Given | undefined;
    if (given === undefined) throw new Error("The document has no x-hono: `document()` adds it.");
    return files(forge, prepare(given));
  },
} satisfies Plugin;
