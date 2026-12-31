#!/usr/bin/env node
/// <reference types="node" />
// Compiles a gatekeeper's policy against an API's OpenAPI description, for `http-gate`: the routes the
// gate checks requests by, and the session an agent calls. `forge/plugin/index.ts`, a standard Forge
// plugin, writes the session. It runs in this process on what Forge's `parse()` returns, so nothing
// builds it first. The policy is loaded as code. `usage` is the command line.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { parse } from "@cloudflare/forge";
import { parse as parseYaml } from "yaml";
import { compile, isNode, operationsOf, type Node } from "../forge/gate/compile.ts";
import { lint } from "../forge/gate/lint.ts";
import { describe } from "../forge/gate/document.ts";
import { files } from "../forge/plugin/index.ts";
import type { AnyPolicy } from "../src/policy.ts";

const usage = "usage: gatekeeper-gate-routes <openapi.json|yaml> --policy <src/policy.ts> --out <src/generated>\n"
  + "         --session <NameOfSession> [--overlay <file>]\n"
  + "       gatekeeper-gate-routes <openapi.json|yaml> --list [text] [--overlay <file>]";

function fail(message: string): never {
  process.stderr.write(`gatekeeper-gate-routes: ${message}\n`);
  process.exit(1);
}

const { values, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        policy: { type: "string" }, out: { type: "string" }, session: { type: "string" },
        overlay: { type: "string" }, list: { type: "boolean" },
      },
    });
  } catch (error) {
    return fail(`${(error as Error).message}\n${usage}`);
  }
})();

const [spec, filter = ""] = positionals;
if (!spec || (!values.list && !(values.policy && values.out && values.session))) fail(usage);

const scratch = mkdtempSync(join(tmpdir(), "gate-routes-"));
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

const read = (text: string): Node => {
  let doc: unknown;
  try { doc = JSON.parse(text); } catch { doc = JSON.parse(JSON.stringify(parseYaml(text, { merge: true }))); }
  if (!isNode(doc) || !isNode(doc.paths) || !/^3\.[01]\./.test(String(doc.openapi))) fail(`${spec} is not OpenAPI 3.0 or 3.1`);
  return doc;
};

const original = readFileSync(spec, "utf8");
const given = read(original);
let doc = given;
if (values.overlay) {
  const forge = join(dirname(fileURLToPath(import.meta.resolve("@cloudflare/forge/package.json"))), "bin/forge.cjs");
  const { actions = [], ...overlay } = JSON.parse(readFileSync(values.overlay, "utf8")) as { actions?: Node[] };
  // One at a time, since Forge says nothing of an action that matches nothing: a correction the
  // description no longer needs, or one with a typo.
  for (const action of actions) {
    const file = join(scratch, "overlay.json");
    writeFileSync(file, JSON.stringify({ ...overlay, actions: [action] }));
    // By file: Forge now and then waits forever for a description of 14 MB on standard input.
    const before = join(scratch, "before.json");
    const after = join(scratch, "after.json");
    writeFileSync(before, JSON.stringify(doc));
    const { status, stderr } = spawnSync(process.execPath, [forge, "openapi", "overlay", before, file, "--out", after],
      { encoding: "utf8", maxBuffer: Infinity });
    if (status !== 0) fail(`Forge does not apply ${values.overlay}: ${stderr.trim()}`);
    const corrected = read(readFileSync(after, "utf8"));
    if (isDeepStrictEqual(corrected, doc)) fail(`${values.overlay}: the action on ${String(action.target)} changes nothing`);
    doc = corrected;
  }
}

if (values.list) {
  for (const { route, id, node } of operationsOf(doc).values()) {
    const line = `${route}  ${id ?? ""}  ${typeof node.summary === "string" ? node.summary : ""}`;
    if (line.toLowerCase().includes(filter.toLowerCase())) process.stdout.write(`${line}\n`);
  }
  process.exit(0);
}

// A policy is written for a bundler, so its imports may leave out `.ts`, and a helper it shares with
// the Worker may import the Workers runtime, which nothing here calls.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith("cloudflare:")) {
      return { url: "data:text/javascript,export class RpcTarget{};export class DurableObject{};export class WorkerEntrypoint{};export const env={};", shortCircuit: true };
    }
    try {
      return next(specifier, context);
    } catch (error) {
      if (!/^\.{1,2}\//.test(specifier)) throw error;
      return next(`${specifier}.ts`, context);
    }
  },
});
const policyFile = resolve(values.policy!);
let policy: AnyPolicy;
try {
  ({ policy } = await import(pathToFileURL(policyFile).href) as { policy: AnyPolicy });
} catch (error) {
  fail(`${values.policy} could not be loaded: ${(error as Error).message}`);
}
if (!policy?.reads) fail(`${values.policy} has to export \`policy\``);

const compiled = compile(doc, policy, createHash("sha256").update(original).digest("hex"));
const described = describe(doc, policy, compiled, values.session!, given);
const problems = [...lint(policy, compiled), ...described.problems];
for (const note of compiled.notes) process.stderr.write(`note: ${note}\n`);
if (problems.length > 0) fail(`${values.policy} does not fit ${spec}:\n  ${problems.join("\n  ")}`);

const session = (() => {
  try {
    return files(parse(JSON.stringify(described.doc)));
  } catch (error) {
    return fail(`Forge could not write the session: ${(error as Error).message}`);
  }
})();

const out = resolve(values.out!);
mkdirSync(out, { recursive: true });
for (const { path, content } of session) writeFileSync(join(out, path), content);
writeFileSync(join(out, "routes.json"), `${JSON.stringify(compiled.routes, null, 1)}\n`);
// Most definitions are the ones a request uses too, and the tests are given both files.
const own = Object.entries(compiled.testing.definitions)
  .filter(([name, schema]) => JSON.stringify(schema) !== JSON.stringify(compiled.routes.definitions[name]));
const testing = { ...compiled.testing, definitions: Object.fromEntries(own) };
writeFileSync(join(out, "routes.testing.json"), `${JSON.stringify(testing, null, 1)}\n`);
const header = "// Code generated by gatekeeper-gate-routes. DO NOT EDIT.\n\n";
// Typed by hand: TypeScript would otherwise infer a type for every entry of the JSON.
writeFileSync(join(out, "routes.ts"), `${header}import type { CompiledRoutes } from "@gadgets/gatekeeper-http";\n`
  + 'import compiled from "./routes.json";\n\nexport const routes = compiled as unknown as CompiledRoutes;\n');
writeFileSync(join(out, "testing.ts"), `${header}import type { TestingRoutes } from "@gadgets/gatekeeper-http/testing";\n`
  + 'import compiled from "./routes.testing.json";\n\nexport const testing = compiled as unknown as TestingRoutes;\n');
for (const [route, name] of described.names) process.stderr.write(`${name.padEnd(32)} ${route}\n`);
process.stderr.write(`gatekeeper-gate-routes: ${Object.keys(policy.reads).length} reads and `
  + `${Object.keys(policy.writes ?? {}).length} changes; ${compiled.testing.denied.length} other routes stay refused\n`);
