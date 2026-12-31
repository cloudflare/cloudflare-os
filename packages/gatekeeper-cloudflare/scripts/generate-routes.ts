/// <reference types="node" />
// Compiles policy.ts against Cloudflare's OpenAPI schema, at the commit that the `cf` we ship was
// built from. Run it after changing the `cf` version or the policy, and check the diff of
// routes.json for new routes and fields.

import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import cf from "cf/package.json" with { type: "json" };
import { isProductPath } from "../src/workers/products.ts";

type Node = Record<string, unknown>;
type Schema = Node & { paths: Record<string, unknown>; components: Record<string, Record<string, unknown>> };

const { openApiVersion } = cf.config;
const source = `https://raw.githubusercontent.com/cloudflare/api-schemas/${openApiVersion}/openapi.json`;
const response = await fetch(source);
if (!response.ok) throw new Error(`${source} answered HTTP ${response.status}.`);
const whole = (await response.json()) as Schema;

// The compiler reads every operation it is given, and the whole API has thousands.
const slim: Schema = { ...whole, paths: {}, components: {} };
const copied = new Set<string>();
function copyReferences(value: unknown): void {
  if (typeof value !== "object" || value === null) return;
  const { $ref } = value as { $ref?: unknown };
  if (typeof $ref === "string" && !copied.has($ref)) {
    copied.add($ref);
    const [, , kind, name] = $ref.split("/") as [string, string, string, string];
    const found = whole.components[kind]?.[name];
    if (!found) throw new Error(`${$ref} points at nothing.`);
    (slim.components[kind] ??= {})[name] = found;
    copyReferences(found);
  }
  Object.values(value).forEach(copyReferences);
}
for (const [path, item] of Object.entries(whole.paths)) {
  if (!isProductPath(path)) continue;
  slim.paths[path] = item;
  copyReferences(item);
}

const at = (path: string) => fileURLToPath(new URL(path, import.meta.url).href);
const scratch = mkdtempSync(join(tmpdir(), "cloudflare-routes-"));
try {
  const schema = join(scratch, "openapi.json");
  writeFileSync(schema, JSON.stringify(slim));
  const { status } = spawnSync(
    at("../node_modules/.bin/gatekeeper-gate-routes"),
    [
      schema,
      `--policy=${at("../src/workers/policy.ts")}`,
      `--overlay=${at("../src/workers/schema-corrections.json")}`,
      "--session=WorkersSession",
      `--out=${scratch}`,
    ],
    { stdio: "inherit" },
  );
  if (status !== 0) process.exit(1);
  // The rest is a typed client. Scripts have `cf` for that.
  const out = at("../src/workers/routes/");
  mkdirSync(out, { recursive: true });
  for (const name of ["routes.json", "routes.ts", "routes.testing.json", "testing.ts"]) {
    copyFileSync(join(scratch, name), join(out, name));
  }
  writeFileSync(join(out, "source.json"), `${JSON.stringify({ openApiVersion }, null, 2)}\n`);
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
