/// <reference types="node" />
// Checks every Worker call against Cloudflare's API description and our metadata file. Scopes are
// read from the comments of the generated types, so nothing here restates them.

import { readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript6";
import { describe, expect, it } from "vitest";
import { CF_CONNECTIONS, CF_OPERATIONS, CF_PLATFORM_OPERATIONS } from "../src/metadata/routes.js";

const WORKER_SCRIPT_SCOPES = CF_CONNECTIONS["worker-script"].scopes;

const SRC = path.resolve(import.meta.dirname, "../src");
const VERBS = ["get", "post", "put", "patch", "delete"];
const parse = (file: string) =>
  ts.createSourceFile(file, readFileSync(path.join(SRC, file), "utf8"), ts.ScriptTarget.Latest, true);
const walk = (node: ts.Node, visit: (node: ts.Node) => void): void => {
  visit(node);
  node.forEachChild(child => walk(child, visit));
};

/** What the description says about each call the generated client can make. */
const described = new Map<string, string[]>();
const api = parse("openapi/index.d.ts");
walk(api, node => {
  if (!ts.isTypeLiteralNode(node) || !ts.isTupleTypeNode(node.parent)) return;
  const route = node.members.find(member => member.name?.getText() === "path");
  const method = (node.parent.parent as ts.PropertySignature).name?.getText();
  if (!route || !method) return;
  const note = api.text.slice(node.getFullStart(), node.getStart());
  const scopes = [...(/Scopes the description declares: (.*)/.exec(note)?.[1] ?? "")
    .matchAll(/`([^`]+)`/g)].map(match => match[1]!);
  const template = (route as ts.PropertySignature).type!.getText().slice(1, -1);
  described.set(`${method.toUpperCase()} ${template}`, scopes);
});

/** The methods that call Cloudflare, with the calls each one makes. */
const methods = new Map<string, string[]>();
for (const file of ["worker-script-api.ts", "cloudflare-configurators.ts"]) walk(parse(file), node => {
  if (!ts.isMethodDeclaration(node)) return;
  const calls: string[] = [];
  walk(node, call => {
    if (!ts.isCallExpression(call) || !ts.isPropertyAccessExpression(call.expression)) return;
    const verb = call.expression.name.text;
    const [target] = call.arguments;
    if (VERBS.includes(verb) && target && ts.isStringLiteral(target)) {
      calls.push(`${verb.toUpperCase()} ${target.text}`);
    }
  });
  if (calls.length > 0) methods.set(node.name.getText(), calls);
});
const calls = [...methods].flatMap(([name, made]) => made.map(call => ({ name, call })));

describe("Cloudflare's description of each Worker call", () => {
  it("is read at all", () => {
    expect(calls.length).toBeGreaterThan(3);
  });

  it.each(calls)("$name asks for a scope that allows $call", ({ call }) => {
    const declared = described.get(call);
    expect(declared, `${call} declares no scope, so OAuth may be refused`).not.toEqual([]);
    expect(
      WORKER_SCRIPT_SCOPES.some(scope => declared?.includes(scope)),
      `${WORKER_SCRIPT_SCOPES} is none of ${declared}`,
    ).toBe(true);
  });

  it("has a reply check for every call the client can make, and no others", () => {
    const listed = Object.entries(CF_OPERATIONS).filter(([, route]) => route.openapiClient !== false);
    expect([...listed.map(([call]) => call), ...Object.keys(CF_PLATFORM_OPERATIONS)].toSorted())
      .toEqual([...described.keys()].toSorted());
    for (const [call, route] of Object.entries(CF_PLATFORM_OPERATIONS)) {
      expect(route.responseShape, call).toBeDefined();
    }
    for (const [call, route] of listed) {
      expect(route.responseShape, call).toBeDefined();
      expect(route.access, `${call} restates its method`).toBeUndefined();
    }
  });
});

it.each(["types", "worker-script-types"])("gives agents the declarations in %s", (name) => {
  const read = (file: string) => readFileSync(path.join(SRC, file), "utf8");
  // The .txt is a symlink. Committed as a regular file, it holds only the other file's name.
  expect(read(`${name}.txt`)).toBe(read(`${name}.d.ts`));
});
