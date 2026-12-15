import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { defineConfig, type Plugin } from "vitest/config";

function textModulePlugin(): Plugin {
  const SUFFIX = "?cf-text-module";
  return {
    name: "cloudflare-text-modules",
    enforce: "pre",
    resolveId(source, importer) {
      if (source.endsWith("types.txt") && importer) {
        return `${resolve(dirname(importer), source)}${SUFFIX}`;
      }
      return null;
    },
    load(id) {
      if (id.endsWith(SUFFIX)) {
        const content = readFileSync(id.slice(0, -SUFFIX.length), "utf8");
        return `export default ${JSON.stringify(content)};`;
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [textModulePlugin()],
  test: {
    include: ["__tests__/*.test.ts"],
    environment: "node",
  },
});
