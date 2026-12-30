/// <reference types="node" />
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { doc } from "../forge/plugin/types";

const fixture = join(import.meta.dirname, "fixtures");
const bin = join(import.meta.dirname, "..", "bin", "gate-routes.ts");
const dir = mkdtempSync(join(tmpdir(), "gate-routes-test-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const run = (...args: string[]) => spawnSync(process.execPath, [bin, join(fixture, "openapi.json"), ...args], { encoding: "utf8" });
const read = (root: string) => Object.fromEntries(readdirSync(root, { recursive: true, withFileTypes: true })
  .filter(entry => !entry.isDirectory()).map(entry => {
    const path = join(entry.parentPath, entry.name);
    return [path.slice(root.length + 1), readFileSync(path, "utf8")];
  }));

it("keeps what limits a value or a method, and leaves out the rest", () => {
  expect(doc("Rows per page. Shown in a table. The maximum is 100.", "", "limit")).toBe("/** Rows per page. The maximum is 100. */\n");
  expect(doc("List issues.\n\n> [!NOTE]\n> Pull requests are listed too.\n\nSee the site.")).toBe("/** List issues. Note: Pull requests are listed too. */\n");
});

describe("gatekeeper-gate-routes", { timeout: 30_000 }, () => {
  it("writes the committed fixture", () => {
    const out = join(dir, "out");
    const { status, stderr } = run("--policy", join(fixture, "policy.ts"), "--out", out, "--session", "TrackerSession");
    expect(status, stderr).toBe(0);
    expect(read(out)).toEqual(read(join(fixture, "generated")));
  });
  it("lists operations", () => {
    expect(run("--list", "export").stdout).toBe("GET /issues/export  exportIssues  Export every issue\n");
  });
  it("stops at a policy that does not fit, and at an overlay that corrects nothing", () => {
    const policy = join(dir, "policy.ts");
    writeFileSync(policy, `export const policy = { provider: "T", baseUrl: "https://t.test", everyRead: [], reads: { "GET /nope": {} } };`);
    const bad = run("--policy", policy, "--out", join(dir, "bad"), "--session", "S");
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain("GET /nope: the API describes no such route");
    const overlay = join(dir, "overlay.json");
    writeFileSync(overlay, JSON.stringify({ overlay: "1.0.0", info: { title: "x", version: "1" }, actions: [{ target: "$.paths.nope", remove: true }] }));
    expect(run("--list", "--overlay", overlay).status).toBe(1);
  });

  it("keeps what an overlay says whole, and the API's own as short as before", () => {
    const from = join(dir, "long.json"), policy = join(dir, "long.ts"), overlay = join(dir, "guidance.json"), out = join(dir, "long");
    const said = "Finds things. They come in no order.";
    writeFileSync(from, JSON.stringify({ openapi: "3.0.0", paths: { "/x": { get: { operationId: "listThings", tags: ["things"], summary: "List things", description: said,
      parameters: [{ name: "q", in: "query", description: said, schema: { type: "string" } }, { name: "r", in: "query", description: said, schema: { type: "string" } }],
      responses: { 200: { description: "", content: { "application/json": { schema: { type: "object" } } } } } } } } }));
    writeFileSync(policy, `export const policy = { provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], reads: { "GET /x": { title: "T", subresources: "everyRead" } } };`);
    const guidance = "Write one word. Then a colon. Any other shape finds nothing, whatever it says.";
    writeFileSync(overlay, JSON.stringify({ overlay: "1.0.0", info: { title: "x", version: "1" }, actions: [
      { target: "$.paths['/x'].get.parameters[?@.name=='q']", update: { description: guidance } },
      { target: "$.paths['/x'].get", update: { description: "Lists yours only. Ask twice." } }] }));
    const { status, stderr } = spawnSync(process.execPath, [bin, from, "--policy", policy, "--out", out, "--session", "S", "--overlay", overlay], { encoding: "utf8" });
    expect(stderr).not.toContain("does not fit");
    expect(status).toBe(0);
    const types = readFileSync(join(out, "session.d.ts"), "utf8");
    expect(types).toContain("/** List things. Lists yours only. Ask twice. */");
    expect(types).toContain(`/** ${guidance} */`);
    expect(types).toContain("/** Finds things. */\n    r?:");
    expect(types).not.toMatch(/[\uE000\uE001]/);
  });
});

it("keeps an optional body with required fields separate in the generated method", () => {
  const from = join(dir, "optional.json"), policy = join(dir, "optional.ts"), out = join(dir, "optional");
  const schema = { type: "object", required: ["label"], properties: { label: { type: "string" } } };
  const post = { operationId: "recordItems", requestBody: { required: false, content: { "application/json": { schema } } }, responses: { 204: { description: "Done" } } };
  writeFileSync(from, JSON.stringify({ openapi: "3.0.0", paths: { "/items": { post } } }));
  writeFileSync(policy, `export const policy = { provider: "T", baseUrl: "https://t.test", everyRead: [{ account: "binding:account" }], reads: {}, writes: { "POST /items": { kind: { tag: "add", label: "Add item" }, autoApprovable: false, retryPolicy: "never", card: () => ({ title: "Add item" }) } } };`);
  const result = spawnSync(process.execPath, [bin, from, "--policy", policy, "--out", out, "--session", "S"], { encoding: "utf8" });
  expect(result.status, result.stderr).toBe(0);
  expect(readFileSync(join(out, "session.d.ts"), "utf8")).toMatch(/recordItems\(request\?:\s*\{\s*body\?:/);
});
