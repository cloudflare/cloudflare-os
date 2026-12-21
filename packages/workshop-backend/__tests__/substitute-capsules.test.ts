// substituteCapsules: how a message's capsule placeholders are rewritten for a model, both by the
// agent's replay and by the title generators, which otherwise see only `[0]`, `[1]`, ...

import { describe, expect, it } from "vitest";
import type { CapsuleSpecifier } from "@gadgets/workshop-shared/api";
import { substituteCapsules } from "../src/agent";

function capsule(position: number, length: number, title: string): CapsuleSpecifier {
  return {
    position, length, gatekeeperId: position,
    description: {url: "https://example.com", title, snippet: "", suggestedBindingName: "DOC",
                  tsType: "Doc"},
  };
}

describe("substituteCapsules", () => {
  it("replaces each placeholder with the capsule's title by default", () => {
    let message = "Compare [0] with [1].";
    expect(substituteCapsules(message, [capsule(8, 3, "Q3 Budget"), capsule(17, 3, "Q4 Plan")]))
        .toBe("Compare [Q3 Budget] with [Q4 Plan].");
  });

  it("locates capsules by position regardless of order or placeholder text", () => {
    let message = "Compare XX with Y.";
    expect(substituteCapsules(message, [capsule(16, 1, "B"), capsule(8, 2, "A")]))
        .toBe("Compare [A] with [B].");
  });

  it("uses a custom renderer", () => {
    expect(substituteCapsules("[0]", [capsule(0, 3, "Notes")], c => `<${c.description.title}>`))
        .toBe("<Notes>");
  });

  it("returns the message unchanged without capsules", () => {
    expect(substituteCapsules("hello [0]", undefined)).toBe("hello [0]");
    expect(substituteCapsules("hello [0]", [])).toBe("hello [0]");
  });
});
