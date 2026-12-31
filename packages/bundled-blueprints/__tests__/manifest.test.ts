import { describe, expect, it } from "vitest";
import { parseBundledBlueprintManifest } from "../src/manifest.ts";

const output = {id: "example", noun: "Example", plural: "Examples", icon: "appWindow"};
const template = {
  blueprintId: "template.example",
  title: "Example",
  description: "An example template.",
  author: {type: "user", name: "Test", id: "test@example.com"},
  revision: 1,
  created: "2026-01-01T00:00:00.000Z",
  version: 1,
  lastUpdated: "2026-01-01T00:00:00.000Z",
  bindings: {},
};

const parse = (manifest: object) =>
  parseBundledBlueprintManifest("example", JSON.stringify(manifest));

describe("a bundled blueprint's output", () => {
  it("is kept when declared", () => {
    expect(parse({...template, output})).toStrictEqual({...template, output});
  });

  it("may be left out, by a template that is not an output format", () => {
    expect(parse(template)).toStrictEqual(template);
  });

  it.each<[string, unknown, string]>([
    ["null", null, "output must be an object"],
    ["a string", "Example", "output must be an object"],
    ["an unknown key", {...output, colour: "red"}, "unknown output keys: colour"],
    ["an unknown icon", {...output, icon: "robot"}, "output.icon must be one of"],
    ["no noun", {...output, noun: undefined}, "output.noun must be a non-empty string"],
    ["a blank id", {...output, id: " "}, "output.id must be a non-empty string"],
  ])("is refused with %s", (_what, malformed, problem) => {
    expect(() => parse({...template, output: malformed}))
        .toThrow(`example/blueprint.json: ${problem}`);
  });
});
