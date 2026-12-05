/// <reference types="node" />

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { stringify } from "yaml";
import { createOpenAPIClient } from "../src/http";
import type { IssueInput, IssuesApi } from "./fixtures/openapi-schema/expected/issues.d.ts";
import type { UsersApi } from "./fixtures/openapi-schema/expected/users.d.ts";

const fixture = join(import.meta.dirname, "fixtures", "openapi-schema");
const fixtureSpec = join(fixture, "spec.json");
const bin = join(import.meta.dirname, "..", "bin", "openapi-schema.ts");

function generate(spec: string, out: string, ...args: string[]) {
  return spawnSync(process.execPath, [bin, spec, "--out", out, ...args], { encoding: "utf8" });
}

function list(spec: string, ...args: string[]) {
  return spawnSync(process.execPath, [bin, spec, "--list", ...args], { encoding: "utf8" });
}

/** A directory of one test's own, removed when the test ends. */
function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "openapi-schema-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** An OpenAPI Overlay of these actions. */
const overlay = (...actions: object[]): string =>
  JSON.stringify({ overlay: "1.0.0", info: { title: "Corrections", version: "1" }, actions });

/** An --operations file of these operationIds, with nothing else on a line. */
const listing = (...ids: string[]): string => ids.map(operationId => `${JSON.stringify({ operationId })}\n`).join("");

function readTree(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => {
      const path = join(entry.parentPath, entry.name);
      return [path.slice(dir.length + 1), readFileSync(path, "utf8")];
    }));
}

// Each case runs the bin, and Forge in it, as a process.
describe("gatekeeper-openapi-schema", { timeout: 30_000 }, () => {
  it("generates the committed fixture output", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    const result = generate(fixtureSpec, out, "--group-by", "tag");
    expect(result.status, result.stderr).toBe(0);
    expect(readTree(out)).toEqual(readTree(join(fixture, "expected")));
  });

  it("keeps only the listed operations, and refuses one the document lacks or a list of none", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    writeFileSync(join(dir, "ops.jsonl"), listing("users/get"));
    const kept = generate(fixtureSpec, out, "--group-by", "tag",
      "--operations", join(dir, "ops.jsonl"));
    expect(kept.status, kept.stderr).toBe(0);
    expect(Object.keys(readTree(out))).toEqual(["users.d.ts"]);
    expect(readTree(out)["users.d.ts"]).toContain("export type SimpleUser =");

    writeFileSync(join(dir, "ops.jsonl"), listing("users/get", "users/missing"));
    const missing = generate(fixtureSpec, out, "--operations", join(dir, "ops.jsonl"));
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain("the document has no operation users/missing");

    const before = readTree(out);
    writeFileSync(join(dir, "ops.jsonl"), "\n");
    const none = generate(fixtureSpec, out, "--operations", join(dir, "ops.jsonl"));
    expect(none.status).toBe(1);
    expect(none.stderr).toContain("ops.jsonl lists no operation");
    expect(readTree(out)).toEqual(before);
  });

  it("drops the header parameters --omit-header names, in any case", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    const result = generate(fixtureSpec, out, "--group-by", "tag",
      "--omit-header", "x-request-id");
    expect(result.status, result.stderr).toBe(0);
    const issues = readTree(out)["issues.d.ts"];
    expect(issues).not.toContain("X-Request-Id");
    expect(issues).toContain("body: IssueInput;");
  });

  it("sends the properties --writable names, although the document marks them readOnly", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    const result = generate(fixtureSpec, out, "--group-by", "tag", "--writable", "id");
    expect(result.status, result.stderr).toBe(0);
    const index = readTree(out)["index.d.ts"];
    // `id` was SimpleUser's only readOnly field, so it needs no request type of its own.
    expect(index).not.toContain("SimpleUserInput");
    expect(readTree(out)["issues.d.ts"]).toContain("export type IssueInput =");
  });

  it("applies overlays to the document first, in order, and refuses one that changes nothing", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    const file = join(dir, "overlay.json");
    writeFileSync(file, overlay(
      { target: "$.components.schemas.reactions.properties", update: { heart: { type: "integer" } },
        description: "The API returns a heart count." },
      { target: "$.components.schemas.issue.properties.labels.items", update: { type: "integer" },
        description: "Labels are numeric ids." },
      { target: "$.components.schemas['simple-user'].properties.name", remove: true,
        description: "The API never sends it." },
    ));
    const overlaid = generate(fixtureSpec, out, "--group-by", "tag", "--overlay", file);
    expect(overlaid.status, overlaid.stderr).toBe(0);
    const tree = readTree(out);
    expect(tree["issues.d.ts"]).toContain("heart?: number;");
    expect(tree["issues.d.ts"]).toContain("labels?: number[];");
    expect(tree["index.d.ts"]).not.toContain("name?:");

    // The second overlay works on what the first left.
    writeFileSync(join(dir, "later.yaml"), stringify(JSON.parse(overlay(
      { target: "$.components.schemas.reactions.properties.heart", update: { type: "string" },
        description: "The count is sent as a string." },
    ))));
    const twice = generate(fixtureSpec, out, "--group-by", "tag",
      "--overlay", file, "--overlay", join(dir, "later.yaml"));
    expect(twice.status, twice.stderr).toBe(0);
    expect(readTree(out)["issues.d.ts"]).toContain("heart?: string;");

    writeFileSync(file, overlay({ target: "$.components.schemas.nope", remove: true, description: "It is not there." }));
    const refused = generate(fixtureSpec, out, "--overlay", file);
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("overlay.json changes nothing in ");

    writeFileSync(file, overlay(
      { target: "$.components.schemas['simple-user'].properties.name", remove: true, description: " " },
    ));
    const unexplained = generate(fixtureSpec, out, "--overlay", file);
    expect(unexplained.status).toBe(1);
    expect(unexplained.stderr).toContain("action 0 needs a description");

    // What Forge says of an overlay it refuses is passed on.
    writeFileSync(file, JSON.stringify({ overlay: "1.0.0", actions: [] }));
    const malformed = generate(fixtureSpec, out, "--overlay", file);
    expect(malformed.status).toBe(1);
    expect(malformed.stderr).toContain(`Forge does not apply ${file}: forge: ${file}: `);
    expect(malformed.stderr).toContain("`info`");
  });

  it("reads a YAML document and overlay as it does without Forge, and passes on what Forge warns of", () => {
    const dir = tempDir();
    // Forge reads these bare words as booleans. Written out: `stringify` could come to quote them.
    writeFileSync(join(dir, "spec.yaml"), [
      "openapi: 3.0.3",
      "info: { title: Things, version: '1' }",
      "paths:",
      "  /things:",
      "    get:",
      "      operationId: things/list",
      "      parameters:",
      "        - { name: mode, in: query, schema: { type: string, enum: [on, off] } }",
      "      responses: { '204': { description: Done. } }",
      "",
    ].join("\n"));
    // A version later than Forge knows, which it warns of and applies.
    writeFileSync(join(dir, "overlay.yaml"), [
      "overlay: 1.3.0",
      "info: { title: Corrections, version: '1' }",
      "actions:",
      "  - target: $.paths['/things'].get.parameters",
      "    update: { name: archived, in: query, schema: { type: string, enum: [yes, no] } }",
      "    description: The API also filters by it.",
      "",
    ].join("\n"));
    const out = join(dir, "out");
    const result = generate(join(dir, "spec.yaml"), out, "--overlay", join(dir, "overlay.yaml"));
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toContain("overlay version 1.3.x is newer than this build");
    const schema = readTree(out)["index.d.ts"];
    expect(schema).toContain('mode?: "on" | "off";');
    expect(schema).toContain('archived?: "yes" | "no";');
  });

  it("takes an Overlay 1.2 file as Forge does: where it is, with its reusable actions, and by what it changes", () => {
    const dir = tempDir();
    const spec = join(dir, "spec.json");
    writeFileSync(spec, JSON.stringify({
      openapi: "3.2.0", $self: pathToFileURL(spec).href, info: { title: "Things", version: "1" },
      paths: { "/things": { get: { operationId: "things/list", tags: ["things"], responses: { 204: { description: "Done." } } } } },
    }));
    const file = join(dir, "overlay.json");
    const listWith = (overlay: object) => {
      writeFileSync(file, JSON.stringify({ overlay: "1.2.0", info: { title: "Corrections", version: "1" }, ...overlay }));
      return list(spec, "--overlay", file);
    };
    const summarize = { target: "$.paths['/things'].get", update: { summary: "Lists things." }, description: "It has no summary." };

    // A relative `extends` names the document from the overlay's own directory.
    const beside = listWith({ extends: "./spec.json", actions: [summarize] });
    expect(beside.status, beside.stderr).toBe(0);
    expect(beside.stdout).toContain('"summary":"Lists things."');
    const elsewhere = listWith({ extends: "./other.json", actions: [summarize] });
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.stderr).toContain(`${pathToFileURL(join(dir, "other.json")).href}" does not match`);
    // One with a scheme is compared as written: here in a spelling a URL parser would rewrite.
    const spelled = join(dir, "spelled.json");
    const identity = `file://localhost${pathToFileURL(spelled).pathname}`;
    writeFileSync(spelled, readFileSync(spec, "utf8").replace(pathToFileURL(spec).href, identity));
    writeFileSync(file, JSON.stringify({ overlay: "1.2.0", info: { title: "Corrections", version: "1" }, extends: identity, actions: [summarize] }));
    const absolute = list(spelled, "--overlay", file);
    expect(absolute.status, absolute.stderr).toBe(0);

    // A use of a reusable action says why in that action's words, unless it has its own.
    const reusable = (fields: object) => ({ components: { actions: { summarize: { fields: { update: { summary: "Lists things." }, ...fields } } } } });
    const use = { $ref: "#/components/actions/summarize", target: "$.paths['/things'].get" };
    const reused = listWith({ ...reusable({ description: "It has no summary." }), actions: [use] });
    expect(reused.status, reused.stderr).toBe(0);
    expect(reused.stdout).toContain('"summary":"Lists things."');
    const unexplained = listWith({ ...reusable({}), actions: [use] });
    expect(unexplained.status).toBe(1);
    expect(unexplained.stderr).toContain("action 0 needs a description");
    const blank = listWith({ ...reusable({ description: "It has no summary." }), actions: [{ ...use, description: " " }] });
    expect(blank.status).toBe(1);
    expect(blank.stderr).toContain("action 0 needs a description");

    // An array is replaced by removing it and putting another: here the one it had, which moves a key.
    const same = listWith({ actions: [
      { target: "$.paths['/things'].get.tags", remove: true, description: "The tags are wrong." },
      { target: "$.paths['/things'].get", update: { tags: ["things"] }, description: "It lists things." },
    ] });
    expect(same.status).toBe(1);
    expect(same.stderr).toContain("overlay.json changes nothing in ");
  });

  it("writes one schema of every operation unless asked to group by tag", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    // Forge reads a group from a dot in an operationId, and names an aliased operation's method for its alias.
    writeFileSync(join(dir, "overlay.json"), overlay(
      { target: "$.paths['/users/{username}'].get", update: { operationId: "users.get" },
        description: "Tests an operationId with a dot." },
      { target: "$.paths['/repos/{owner}/{repo}/issues'].get",
        update: { "x-forge-aliases": [{ "x-forge-group-name": "tickets", "x-forge-method-name": "list" }] },
        description: "Tests an operation with an alias." },
    ));
    writeFileSync(join(dir, "ops.jsonl"), listing("users.get", "issues/list", "issues/delete"));
    const result = generate(fixtureSpec, out, "--overlay", join(dir, "overlay.json"),
      "--operations", join(dir, "ops.jsonl"));
    expect(result.status, result.stderr).toBe(0);
    const tree = readTree(out);
    expect(Object.keys(tree)).toEqual(["index.d.ts"]);
    expect(tree["index.d.ts"]).toContain("export type Api = {");
    for (const path of ["/users/{username}", "/repos/{owner}/{repo}/issues", "/repos/{owner}/{repo}/issues/{issue_number}"]) {
      expect(tree["index.d.ts"]).toContain(`      path: "${path}";`);
    }
  });

  it("takes the lines --list prints as its --operations file, and refuses one that has moved", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    const listed = list(fixtureSpec);
    const chosen = listed.stdout.split("\n").filter(line => line.includes('"users/get"'));
    expect(chosen).toHaveLength(1);
    writeFileSync(join(dir, "ops.jsonl"), `${chosen[0]}\n\n`);
    const kept = generate(fixtureSpec, out, "--operations", join(dir, "ops.jsonl"));
    expect(kept.status, kept.stderr).toBe(0);
    expect(readTree(out)["index.d.ts"]).toContain('      path: "/users/{username}";');

    writeFileSync(join(dir, "ops.jsonl"), chosen[0].replace("/users/{username}", "/people/{username}"));
    const moved = generate(fixtureSpec, out, "--operations", join(dir, "ops.jsonl"));
    expect(moved.status).toBe(1);
    expect(moved.stderr).toContain(
      "users/get is GET /users/{username} in the document, not GET /people/{username} as");

    writeFileSync(join(dir, "ops.jsonl"), "users/get\n");
    const text = generate(fixtureSpec, out, "--operations", join(dir, "ops.jsonl"));
    expect(text.status).toBe(1);
    expect(text.stderr).toContain("ops.jsonl line 1 is not JSON");

    writeFileSync(join(dir, "ops.jsonl"), `${chosen[0].replace("/users/{username}", "/people/{username}")}\n${chosen[0]}\n`);
    const twice = generate(fixtureSpec, out, "--operations", join(dir, "ops.jsonl"));
    expect(twice.status).toBe(1);
    expect(twice.stderr).toContain("ops.jsonl line 2 lists users/get again");
  });

  it("refuses a listed operation that a schema cannot hold", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    writeFileSync(join(dir, "ops.jsonl"), listing("issues/list", "issues/upload", "users/avatar"));
    const result = generate(fixtureSpec, out, "--operations", join(dir, "ops.jsonl"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "issues/upload, POST /repos/{owner}/{repo}/issues/{issue_number}/attachments cannot be in a schema: " +
      "its request body is not `application/json` (application/octet-stream). Take it out of");
    expect(result.stderr).toContain("users/avatar, GET /users/{username}/avatar cannot be in a schema");
    expect(result.stderr).not.toContain("issues/list");
    expect(readdirSync(dir)).toEqual(["ops.jsonl"]);
  });

  it("checks the document's SHA-256, which a URL needs", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    const spec = fixtureSpec;
    const sha256 = createHash("sha256").update(readFileSync(spec)).digest("hex");
    expect(generate(spec, out, "--sha256", sha256.toUpperCase()).status).toBe(0);

    const changed = generate(spec, out, "--sha256", "0".repeat(64));
    expect(changed.status).toBe(1);
    expect(changed.stderr).toContain(`has SHA-256 ${sha256}, not ${"0".repeat(64)}`);

    // Refused before any request is made.
    const unpinned = generate("https://example.invalid/openapi.json", out);
    expect(unpinned.status).toBe(1);
    expect(unpinned.stderr).toContain("a URL needs --sha256");
  });

  it("lists every operation of the document with --list, and writes nothing", () => {
    const listed = list(fixtureSpec);
    expect(listed.status, listed.stderr).toBe(0);
    const lines = listed.stdout.replace(/\n$/, "").split("\n").map(line => JSON.parse(line) as Record<string, string>);
    expect(lines.map(({ operationId, method, path, tag }) => [operationId, method, path, tag])).toEqual([
      ["issues/list", "GET", "/repos/{owner}/{repo}/issues", "issues"],
      ["issues/create", "POST", "/repos/{owner}/{repo}/issues", "issues"],
      ["issues/delete", "DELETE", "/repos/{owner}/{repo}/issues/{issue_number}", "issues"],
      ["issues/upload", "POST", "/repos/{owner}/{repo}/issues/{issue_number}/attachments", "issues"],
      ["users/get", "GET", "/users/{username}", "users"],
      ["users/avatar", "GET", "/users/{username}/avatar", "users"],
      ["users/list-keys", "GET", "/users/{username}/keys/{kind}", "users"],
    ]);
    expect(lines.every(line => Object.keys(line).join() === "operationId,method,path,tag,summary")).toBe(true);

    const both = generate(fixtureSpec, join(tmpdir(), "unused"), "--list");
    expect(both.status).toBe(1);
    expect(both.stderr).toContain("usage:");
  });

  it("refuses a document of a version Forge does not read, before it lists an operation", () => {
    const dir = tempDir();
    const file = join(dir, "swagger.json");
    const paths = { "/status": { get: { operationId: "status", responses: { 200: { description: "Up." } } } } };
    // A version with no patch is one Forge refuses too.
    for (const version of [{ swagger: "2.0" }, { openapi: "3.0" }]) {
      writeFileSync(file, JSON.stringify({ ...version, info: { title: "Old", version: "1" }, paths }));
      const listed = list(file);
      expect(listed.status).toBe(1);
      expect(listed.stdout).toBe("");
      expect(listed.stderr).toContain("is not OpenAPI 3.0, 3.1 or 3.2");
    }
  });

  it("names the scopes an operation declares in its comment, from security or a named extension", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    writeFileSync(join(dir, "overlay.json"), overlay({
      target: "$.paths['/users/{username}'].get",
      update: {
        security: [{ oauth: ["users:read", "users:admin"] }, { key: [] }, { other: ["profile"] }],
        "x-scope": "users.read",
        "x-groups": ["Users Read", "Users Write"],
      },
      description: "Tests declared scopes, and an extension.",
    }));
    writeFileSync(join(dir, "ops.jsonl"), listing("users/get"));
    const args = ["--overlay", join(dir, "overlay.json"), "--operations", join(dir, "ops.jsonl")];
    expect(generate(fixtureSpec, out, ...args).status).toBe(0);
    expect(readTree(out)["index.d.ts"])
      .toContain("     * Scopes the description declares: `users:read`, `users:admin` or `profile`\n");

    expect(generate(fixtureSpec, out, ...args, "--scopes-extension", "x-scope").status).toBe(0);
    expect(readTree(out)["index.d.ts"]).toContain("     * Scopes the description declares: `users.read`\n");

    // Several extensions each hold a kind of scope: each is named, and one the operation lacks is not.
    const kinds = ["x-scope", "x-missing", "x-groups"].flatMap(name => ["--scopes-extension", name]);
    expect(generate(fixtureSpec, out, ...args, ...kinds).status).toBe(0);
    expect(readTree(out)["index.d.ts"]).toContain(
      "     * Scopes the description declares: `users.read` in `x-scope`; `Users Read`, `Users Write` in `x-groups`\n");
  });

  it("reads a path item that is a $ref, and leaves out an operation the client cannot send", () => {
    const dir = tempDir();
    const responses = { 204: { description: "Done." } };
    const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
    const strings = { type: "array", items: { type: "string" } };
    const body = (type: string, required: boolean) =>
      ({ required, content: { [type]: { schema: { type: "object", properties: { q: { type: "string" } } } } } });
    const spec = {
      openapi: "3.1.0",
      info: { title: "Things", version: "1" },
      paths: {
        "/status": { $ref: "#/components/pathItems/Status" },
        "/things": { get: { operationId: "things/find", requestBody: body("application/json", false), responses } },
        "/tenants": {
          get: { operationId: "tenants/list", parameters: [{ name: "tenant", in: "query", schema: {} }], responses },
        },
        "/things/search": { get: { operationId: "things/search", requestBody: body("application/json", true), responses } },
        "/things/owned": {
          get: {
            operationId: "things/owned", responses,
            parameters: [
              { name: "owner", in: "query", schema: { anyOf: [ref("Id"), ref("Handle")] } },
              { name: "name", in: "query", schema: ref("Name") },
              { name: "either", in: "query", schema: ref("Either") },
              { name: "layered", in: "query", schema: { anyOf: [ref("Either"), ref("Name")] } },
              { name: "tag", in: "query", schema: { anyOf: [{ type: "string" }, ref("Name"), strings] } },
              { name: "joined", in: "query", explode: false, schema: { anyOf: [{ type: "integer" }, strings] } },
            ],
          },
        },
        "/things/within": {
          get: { operationId: "things/within", parameters: [{ name: "group", in: "query", schema: ref("Group") }], responses },
        },
        "/things/around": {
          get: { operationId: "things/around", parameters: [{ name: "ring", in: "query", schema: ref("Ring") }], responses },
        },
        "/things/{id}": {
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          patch: { operationId: "things/patch", requestBody: body("application/merge-patch+json", true), responses },
        },
      },
      components: {
        pathItems: { Status: { get: { operationId: "status/get", responses } } },
        schemas: {
          Id: { type: "string", format: "uuid" },
          Handle: { anyOf: [ref("Id"), { type: "integer" }] },
          Name: { type: ["string", "null"] },
          Either: { anyOf: [ref("Name"), { type: "integer" }] },
          Group: { anyOf: [ref("Group"), { type: "string" }] },
          Ring: ref("Loop"),
          Loop: ref("Ring"),
        },
      },
    };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec));
    // An overlay's change to the path item that is referenced reaches the path that references
    // it, and an id is listed as written, so that the line chooses it.
    writeFileSync(join(dir, "overlay.json"), overlay({
      target: "$.components.pathItems.Status.get", update: { operationId: "status  get" },
      description: "The test's own.",
    }));
    const listed = list(file, "--overlay", join(dir, "overlay.json"));
    expect(listed.stdout).toContain('{"operationId":"status  get","method":"GET","path":"/status"');

    const out = join(dir, "out");
    const result = generate(file, out);
    expect(result.status, result.stderr).toBe(0);
    const schema = readTree(out)["index.d.ts"];
    expect(schema).toContain('path: "/status";');
    // An optional body a GET cannot carry is not offered.
    expect(schema).toMatch(/path: "\/things";\n\s+response: undefined;/);
    expect(schema).toContain("GET /things/search (things/search): it requires a request body, which a GET cannot send.");
    // A value of no type has no query string form, and would fail the whole schema's type.
    expect(schema).toContain("GET /tenants (tenants/list): query parameter `tenant` is not a scalar or an array of scalars.");
    // A scalar reached twice, down two branches, is still one, and a referenced one that allows
    // null is sent as the rest of it, alone or among others, and once however many layers name
    // it. A model within itself is no scalar, whether in what it names or as another name for it.
    expect(schema).toMatch(
      /path: "\/things\/owned";\n\s+query: \{\n\s+owner\?: Id \| Handle;\n\s+name\?: string;\n\s+either\?: string \| number;\n\s+layered\?: string \| number;/);
    // One value or a list of them is either, each as it is sent.
    expect(schema).toMatch(/tag\?: string \| readonly string\[\];\n\s+joined\?: number \| string;/);
    for (const [path, name] of [["within", "group"], ["around", "ring"]]) {
      expect(schema).toContain(`GET /things/${path} (things/${path}): query parameter \`${name}\` is not a scalar or an array of scalars.`);
    }
    expect(schema).toContain("PATCH /things/{id} (things/patch): its request body is not `application/json` " +
      "(application/merge-patch+json).");

    writeFileSync(file, JSON.stringify({ ...spec, paths: { "/status": { $ref: "other.json#/Status" } } }));
    const elsewhere = generate(file, out);
    expect(elsewhere.status).toBe(1);
    expect(elsewhere.stderr).toContain('/status is a $ref to "other.json#/Status", which is not a path item of the document');
  });

  it("reads a YAML document as it reads the same one in JSON", () => {
    const dir = tempDir();
    const out = join(dir, "out");
    writeFileSync(join(dir, "spec.yaml"), stringify(JSON.parse(readFileSync(fixtureSpec, "utf8"))));
    const result = generate(join(dir, "spec.yaml"), out, "--group-by", "tag");
    expect(result.status, result.stderr).toBe(0);
    expect(readTree(out)).toEqual(readTree(join(fixture, "expected")));

    writeFileSync(join(dir, "spec.yaml"), "paths: [unclosed");
    const neither = generate(join(dir, "spec.yaml"), out);
    expect(neither.status).toBe(1);
    expect(neither.stderr).toContain("spec.yaml is neither JSON nor YAML: ");
    expect(neither.stderr).not.toContain("    at ");

    // An alias is its anchor's object: the two paths are named apart, and the overlay reaches only B.
    writeFileSync(join(dir, "spec.yaml"), [
      "openapi: 3.0.3",
      "info: { title: Things, version: '1' }",
      "paths:",
      "  /a: { get: &get { responses: { '200': { description: Found., content: { application/json: { schema: { $ref: '#/components/schemas/A' } } } } } } }",
      "  /b: { get: *get }",
      "  /c: { get: { responses: { '200': { description: Found., content: { application/json: { schema: { $ref: '#/components/schemas/B' } } } } } } }",
      "components:",
      "  schemas:",
      "    A: &thing { type: object, properties: { x: { type: string } } }",
      "    B: *thing",
    ].join("\n"));
    writeFileSync(join(dir, "overlay.json"), overlay(
      { target: "$.components.schemas.B.properties.x", update: { type: "number" }, description: "Only B's is a number." },
    ));
    const aliased = generate(join(dir, "spec.yaml"), out, "--overlay", join(dir, "overlay.json"));
    expect(aliased.status, aliased.stderr).toBe(0);
    const schema = readTree(out)["index.d.ts"];
    expect(schema).toContain("export type A = {\n  x?: string;");
    expect(schema).toContain("export type B = {\n  x?: number;");
    expect(schema).toContain('path: "/b";');
  });

  it("leaves out an operation with a parameter Forge does not read, and generates the rest", () => {
    const dir = tempDir();
    const responses = { 204: { description: "Done." } };
    const filter = { name: "filter", in: "query", style: "deepObject", schema: { type: "object" } };
    const spec = {
      openapi: "3.1.0",
      info: { title: "Things", version: "1" },
      paths: {
        "/things": { get: { operationId: "things/list", parameters: [{ $ref: "#/components/parameters/Filter" }], responses } },
        "/things/{id}": {
          parameters: [{ name: "id", in: "path", required: true, style: "label", schema: { type: "string" } }],
          get: { operationId: "things/get", responses },
        },
        "/search": {
          get: {
            operationId: "search",
            parameters: [{ name: "q", in: "query", content: { "application/json": { schema: { type: "object" } } } }],
            responses,
          },
        },
        "/status": {
          get: { operationId: "status", parameters: [{ name: "tags", in: "query", style: "form", schema: { type: "string" } }], responses },
        },
      },
      components: { parameters: { Filter: filter } },
    };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec));
    const out = join(dir, "out");
    const result = generate(file, out);
    expect(result.status, result.stderr).toBe(0);
    const schema = readTree(out)["index.d.ts"];
    expect(schema).toContain("GET /things (things/list): query parameter `filter` has style `deepObject`, which the client does not send.");
    expect(schema).toContain("GET /things/{id} (things/get): path parameter `id` has style `label`, which the client does not send.");
    expect(schema).toContain("GET /search (search): query parameter `q` is declared with `content`, which the client does not send.");
    expect(schema).toContain('path: "/status";');

    writeFileSync(join(dir, "ops.jsonl"), listing("things/list"));
    const listed = generate(file, out, "--operations", join(dir, "ops.jsonl"));
    expect(listed.status).toBe(1);
    expect(listed.stderr).toContain("things/list, GET /things cannot be in a schema: query parameter `filter` has style `deepObject`");
  });

  it("writes a schema that parses for shapes real descriptions have", () => {
    const dir = tempDir();
    const json = (schema: object) => ({ content: { "application/json": { schema } } });
    const ok = (name: string) => ({ 200: { description: "Found.", ...json({ $ref: `#/components/schemas/${name}` }) } });
    const responses = { 204: { description: "Done." } };
    const spec = {
      openapi: "3.0.3",
      info: { title: "Things", version: "1" },
      paths: {
        "/grid": {
          put: {
            operationId: "grid/put",
            requestBody: json({ type: "object", properties: { rows: { type: "array", items: { type: "array", items: { type: "number" } } } } }),
            responses,
          },
        },
        "/kinds": {
          get: {
            operationId: "kinds/list",
            parameters: [{ name: "kind", in: "query", schema: { type: "array", items: { type: "string", nullable: true } } }],
            responses,
          },
        },
        "/blob": { post: { operationId: "blob/post", requestBody: { content: { "*/*": {} } }, responses } },
        "/a": { get: { operationId: "a/get", responses: ok("job-result") } },
        "/b": { get: { operationId: "b/get", responses: ok("job_result") } },
        "/tone": {
          get: {
            operationId: "tone/get",
            responses: { 200: { description: "Found.", ...json({ allOf: [
              { type: "string", enum: ["a", "b"] }, { type: "string", enum: ["b", "c"] },
            ] }) } },
          },
        },
        "/rows": {
          get: {
            operationId: "rows/list",
            responses: { 200: { description: "Found.", ...json({ type: "array", items: {
              type: "object", required: ["id"], properties: { id: { type: "integer" } }, additionalProperties: { type: "string" },
            } }) } },
          },
        },
      },
      components: {
        schemas: {
          "job-result": { type: "object", properties: { a: { type: "string" } } },
          job_result: { type: "object", properties: { b: { type: "number" } } },
        },
      },
    };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec));
    const out = join(dir, "out");
    const result = generate(file, out);
    expect(result.status, result.stderr).toBe(0);
    const schema = readTree(out)["index.d.ts"];
    // `readonly` takes one array type.
    expect(schema).toContain("rows?: readonly (readonly number[])[];");
    // A query string has no null, and one in the type fails the whole schema's.
    expect(schema).toContain("kind?: readonly string[];");
    // The media type would otherwise end the comment it is named in.
    expect(schema).toContain("its request body is not `application/json` (*\\/*).");
    // Two models of one name are told apart.
    expect(schema).toContain("export type JobResult = {");
    expect(schema).toContain("export type JobResult2 = {");
    expect(schema).toMatch(/path: "\/b";\n\s+response: JobResult2;/);
    // `&` would otherwise take one value of each enum.
    expect(schema).toContain('response: ("a" | "b") & ("b" | "c");');
    // `[]` would otherwise take the index signature alone.
    expect(schema).toMatch(/response: \(\{\n\s+id: number;\n\s+\} & \{\n\s+\[key: string\]: string;\n\s+\}\)\[\];/);
  });

  it("aliases an import whose name the group's file declares", () => {
    const dir = tempDir();
    const json = (name: string) => ({ content: { "application/json": { schema: { $ref: `#/components/schemas/${name}` } } } });
    const create = (tag: string, response: string) => ({
      tags: [tag], operationId: `${tag}/create`, requestBody: { required: true, ...json("UserInput") },
      responses: { 200: { description: "Made.", ...json(response) } },
    });
    // Both groups use `UserInput` and `UsersApi`, so the root declares them, and `users` imports
    // them beside its own `UserInput`, which is `User` as a request sends it, and its own schema.
    const spec = {
      openapi: "3.0.3",
      info: { title: "Users", version: "1" },
      paths: { "/users": { post: create("users", "User") }, "/admin/users": { post: create("admin", "UsersApi") },
        "/users/api": { get: { tags: ["users"], operationId: "users/api", responses: { 200: { description: "Found.", ...json("UsersApi") } } } } },
      components: {
        schemas: {
          User: { type: "object", properties: { id: { type: "string", readOnly: true }, name: { type: "string" } } },
          UserInput: { type: "object", properties: { name: { type: "string" } } },
          UsersApi: { type: "object", properties: { version: { type: "string" } } },
        },
      },
    };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec));
    const out = join(dir, "out");
    const result = generate(file, out, "--group-by", "tag");
    expect(result.status, result.stderr).toBe(0);
    const users = readTree(out)["users.d.ts"];
    expect(users).toContain("export type UserInput = {");
    expect(users).toContain("export type UsersApi = {");
    expect(users).toContain("body: UserInput$;");
    expect(users).toContain("response: UsersApi$;");
  });

  it("gives a group's schema its name before a model, as an identifier", () => {
    const dir = tempDir();
    const spec = {
      openapi: "3.0.3",
      info: { title: "Users", version: "1" },
      paths: {
        "/2fa": { get: { tags: ["2FA"], operationId: "2fa/get", responses: { 204: { description: "Done." } } } },
        "/users": { get: { tags: ["users"], operationId: "users/get", responses: { 200: { description: "Found.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/UsersApi" } } } } } } },
      },
      components: { schemas: { UsersApi: { type: "object", properties: { version: { type: "string" } } } } },
    };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec));
    const out = join(dir, "out");
    const result = generate(file, out, "--group-by", "tag");
    expect(result.status, result.stderr).toBe(0);
    const tree = readTree(out);
    expect(tree["2Fa.d.ts"]).toContain("export type _2FaApi = {");
    expect(tree["users.d.ts"]).toContain("export type UsersApi = {\n  get: [");
    expect(tree["users.d.ts"]).toContain("export type UsersApi2 = {\n  version?: string;");
    expect(tree["users.d.ts"]).toContain("response: UsersApi2;");
  });

  it("passes over an operation marked x-forge-skip or aliased under no name, as Forge does, unless a live alias names it or an overlay clears the mark", () => {
    const dir = tempDir();
    const operation = (operationId: string, extensions = {}) =>
      ({ operationId, "x-forge-skip": true, ...extensions, responses: { 204: { description: "Done." } } });
    const alias = (extensions = {}) =>
      ({ "x-forge-aliases": [{ "x-forge-group-name": "people", "x-forge-method-name": "rename", ...extensions }] });
    const spec = {
      openapi: "3.0.3",
      info: { title: "Users", version: "1" },
      paths: { "/users": {
        delete: operation("users/purge"), patch: operation("users/rename", alias()),
        put: operation("users/replace", alias({ "x-forge-skip": true })),
        // Not marked itself, but its aliases stand in for it, and the only one is.
        post: operation("users/invite", { "x-forge-skip": false, ...alias({ "x-forge-skip": true }) }),
        // Nor of an alias that names no method, which Forge makes none of.
        get: operation("users/list", { "x-forge-skip": false, "x-forge-aliases": [{ "x-forge-group-name": "people" }] }),
      } },
    };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec));
    const lines = (...args: string[]) => list(file, ...args).stdout;
    expect(lines()).toContain("users/rename");
    expect(lines()).not.toContain("users/purge");
    expect(lines()).not.toContain("users/replace");
    expect(lines()).not.toContain("users/invite");
    expect(lines()).not.toContain("users/list");
    const out = join(dir, "out");
    expect(generate(file, out).status).toBe(0);
    expect(readTree(out)["index.d.ts"]).toContain("patch: [");
    expect(readTree(out)["index.d.ts"]).not.toContain("delete: [");

    writeFileSync(join(dir, "operations.jsonl"), listing("users/purge"));
    const listed = generate(file, out, "--operations", join(dir, "operations.jsonl"));
    expect(listed.status).toBe(1);
    expect(listed.stderr).toContain("the document has no operation users/purge, or marks it x-forge-skip");

    writeFileSync(join(dir, "overlay.json"), overlay(
      { target: "$.paths['/users'].delete['x-forge-skip']", remove: true, description: "The gatekeeper purges users." },
    ));
    expect(lines("--overlay", join(dir, "overlay.json"))).toContain("users/purge");
    expect(generate(file, out, "--overlay", join(dir, "overlay.json")).status).toBe(0);
    expect(readTree(out)["index.d.ts"]).toContain("delete: [");
  });

  it("says what Forge's extensions do of an operation and a field, and refuses a hidden operation not listed as hidden", () => {
    const dir = tempDir();
    const operation = (operationId: string, extensions = {}) =>
      ({ operationId, ...extensions, responses: { 204: { description: "Done." } } });
    const token = { type: "string", description: "The zone's token.", "x-forge-sensitive": true };
    const spec = {
      openapi: "3.0.3",
      info: { title: "Zones", version: "1" },
      paths: { "/zones": {
        delete: operation("zones/delete", {
          "x-forge-require-confirmation": "This deletes the zone and every record in it.",
          "x-forge-hidden": true, "x-forge-availability": "beta",
        }),
        // Its aliases stand in for it, and one is not hidden. What it asks for itself still counts.
        patch: operation("zones/edit", { "x-forge-hidden": true, "x-forge-require-confirmation": "", "x-forge-aliases": [
          { operationId: "zones.edit" },
          { operationId: "zones.pause", "x-forge-hidden": true },
        ] }),
        // Forge makes a method only of the alias that names one, and that one is hidden.
        post: operation("zones/purge", { "x-forge-aliases": [
          { operationId: "zones.purge", "x-forge-hidden": true },
          { "x-forge-group-name": "zones" },
        ] }),
        put: operation("zones/replace", {
          "x-forge-availability": "generally-available",
          requestBody: { content: { "application/json": { schema: { type: "object", properties: { token } } } } },
        }),
      } },
    };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec));
    const lines = list(file).stdout.trim().split("\n");
    expect(lines).toEqual([
      '{"operationId":"zones/replace","method":"PUT","path":"/zones","tag":"","summary":""}',
      '{"operationId":"zones/purge","method":"POST","path":"/zones","tag":"","summary":"","hidden":true}',
      '{"operationId":"zones/delete","method":"DELETE","path":"/zones","tag":"","summary":"","hidden":true,' +
        '"confirmation":"This deletes the zone and every record in it.","availability":"beta"}',
      '{"operationId":"zones/edit","method":"PATCH","path":"/zones","tag":"","summary":"","confirmation":""}',
    ]);

    const out = join(dir, "out");
    const result = generate(file, out);
    expect(result.status, result.stderr).toBe(0);
    const schema = readTree(out)["index.d.ts"];
    expect(schema).toContain([
      "     * `zones/delete`",
      "     *",
      "     * Asks for confirmation: This deletes the zone and every record in it.",
      "     * Hidden from the description's listings.",
      "     * Availability: beta.",
      "     */",
    ].join("\n"));
    expect(schema).toContain("     * `zones/edit`\n     *\n     * Asks for confirmation.\n     */");
    expect(schema).toContain("    /** `zones/replace` */");
    expect(schema).toContain("         * The zone's token.\n         *\n         * A secret: keep it out of logs and errors.\n");

    writeFileSync(join(dir, "ops.jsonl"), listing("zones/delete", "zones/edit"));
    const unsaid = generate(file, out, "--operations", join(dir, "ops.jsonl"));
    expect(unsaid.status).toBe(1);
    expect(unsaid.stderr).toContain("zones/delete is hidden in the document (x-forge-hidden)");
    expect(unsaid.stderr).not.toContain("zones/edit");

    writeFileSync(join(dir, "ops.jsonl"), `${lines[2]}\n`);
    const said = generate(file, out, "--operations", join(dir, "ops.jsonl"));
    expect(said.status, said.stderr).toBe(0);
  });

  it("declares each path parameter with its comment: required, and of the strings listed for it or any string or number", () => {
    const dir = tempDir();
    const parameter = (name: string, schema: object, rest = {}) => ({ name, in: "path", required: true, schema, ...rest });
    const spec = {
      openapi: "3.0.3",
      info: { title: "Packages", version: "1" },
      paths: { "/{owner}/{kind}/{visibility}/{level}/{version}/{flag}/{token}": {
        parameters: [parameter("owner", { type: "string" }, { description: "The account that owns the package." })],
        get: {
          operationId: "packages/get",
          parameters: [
            parameter("kind", { $ref: "#/components/schemas/kind" }),
            parameter("visibility", { oneOf: [{ $ref: "#/components/schemas/visibility" }, { type: "string", enum: ["internal"] }] }),
            parameter("level", { type: "integer", enum: [1, 2] }),
            parameter("version", { type: "integer" }, { required: false }),
            parameter("flag", { type: "boolean", enum: [true] }),
            parameter("token", { type: "string", "x-forge-sensitive": true }),
          ],
          responses: { 204: { description: "Done." } },
        },
      } },
      components: { schemas: {
        // A path has no way to send the `null`, so the name that allows it is not used.
        kind: { type: "string", enum: ["npm", "maven"], nullable: true },
        visibility: { type: "string", enum: ["public", "private"] },
      } },
    };
    writeFileSync(join(dir, "spec.json"), JSON.stringify(spec));
    const out = join(dir, "out");
    const result = generate(join(dir, "spec.json"), out);
    expect(result.status, result.stderr).toBe(0);
    expect(readTree(out)["index.d.ts"]).toContain([
      "      pathParams: {",
      "        /** The account that owns the package. */",
      "        owner: string | number;",
      '        kind: "npm" | "maven";',
      '        visibility: Visibility | "internal";',
      "        level: string | number;",
      "        version: string | number;",
      "        flag: string | number;",
      "        /** A secret: keep it out of logs and errors. */",
      "        token: string | number;",
      "      };",
    ].join("\n"));
  });

  it("refuses two groups that would be one file, and leaves the output as it was", () => {
    const dir = tempDir();
    const operation = (operationId: string, tags?: string[]) => ({ operationId, tags, responses: { 204: { description: "Done." } } });
    const spec = {
      openapi: "3.0.3",
      info: { title: "Users", version: "1" },
      paths: { "/plain": { get: operation("plain") }, "/tagged": { get: operation("tagged", ["Index"]) } },
    };
    const file = join(dir, "spec.json");
    writeFileSync(file, JSON.stringify(spec));
    const out = join(dir, "out");
    expect(generate(file, out).status).toBe(0);
    const before = readTree(out);
    const result = generate(file, out, "--group-by", "tag");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("two groups would both be index.d.ts");
    expect(readTree(out)).toEqual(before);

    // Nor two that differ only in case, which are one file where a disk ignores it.
    const paths = { "/spaced": { get: operation("spaced", ["web hooks"]) }, "/joined": { get: operation("joined", ["webhooks"]) } };
    writeFileSync(file, JSON.stringify({ ...spec, paths }));
    const cased = generate(file, out, "--group-by", "tag");
    expect(cased.status).toBe(1);
    expect(cased.stderr).toContain("two groups would both be webhooks.d.ts, which is webHooks.d.ts where case is ignored");
    expect(readTree(out)).toEqual(before);
  });

  it("refuses to replace an output directory holding a file it did not generate", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "handwritten.ts"), "export const x = 1;\n");
    const result = generate(fixtureSpec, dir, "--group-by", "tag");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("handwritten.ts was not generated");
    expect(readFileSync(join(dir, "handwritten.ts"), "utf8")).toBe("export const x = 1;\n");

    // Nor what another of Forge's generators wrote, under the same first line.
    rmSync(join(dir, "handwritten.ts"));
    writeFileSync(join(dir, "client.ts"), "// Code generated by forge. DO NOT EDIT.\nexport const x = 1;\n");
    const sdk = generate(fixtureSpec, dir, "--group-by", "tag");
    expect(sdk.status).toBe(1);
    expect(sdk.stderr).toContain("client.ts was not generated");
    expect(readdirSync(dir)).toEqual(["client.ts"]);

    // Nor a link, which the replacement would delete unread.
    rmSync(join(dir, "client.ts"));
    symlinkSync(fixtureSpec, join(dir, "linked.json"));
    const linked = generate(fixtureSpec, dir, "--group-by", "tag");
    expect(linked.status).toBe(1);
    expect(linked.stderr).toContain("linked.json was not generated");
    expect(readdirSync(dir)).toContain("linked.json");
  });
});

// Compile-time checks of the generated schemas against the client; never called.
async function typeChecks(owner: string, repo: string) {
  const issues = createOpenAPIClient<IssuesApi>({ baseUrl: "https://api.example.com" });
  const users = createOpenAPIClient<UsersApi>({ baseUrl: "https://api.example.com" });

  const { data: list } = await issues.get("/repos/{owner}/{repo}/issues", {
    path: { owner, repo }, query: { state: "open", labels: ["bug"] },
  });
  const number: number | undefined = list[0].number;
  const login: string | undefined = list[0].user?.login;
  const created = await issues.post("/repos/{owner}/{repo}/issues", {
    path: { owner, repo }, headers: { "X-Request-Id": "1" }, body: { title: "Hi" },
  });
  const { data: deleted }: { data: undefined } = await issues.delete("/repos/{owner}/{repo}/issues/{issue_number}", {
    path: { owner, repo, issue_number: 1 },
  });
  const { data: user } = await users.get("/users/{username}", { path: { username: "octocat" } });
  const { data: keys } = await users.get("/users/{username}/keys/{kind}", { path: { username: "octocat", kind: "ssh" } });
  void [number, login, created, deleted, user.id, keys];

  // @ts-expect-error a request leaves out readOnly fields
  const input: IssueInput = { title: "Hi", number: 1 };
  void input;
  // @ts-expect-error the required header is missing
  await issues.post("/repos/{owner}/{repo}/issues", { path: { owner, repo }, body: { title: "Hi" } });
  // @ts-expect-error the upload has a non-JSON body, so it was left out
  await issues.post("/repos/{owner}/{repo}/issues/{issue_number}/attachments");
  // @ts-expect-error the state is an enum
  await issues.get("/repos/{owner}/{repo}/issues", { path: { owner, repo }, query: { state: "all" } });
  // @ts-expect-error and so is the kind of key, in the path
  await users.get("/users/{username}/keys/{kind}", { path: { username: "octocat", kind: "rsa" } });
}
void typeChecks;
