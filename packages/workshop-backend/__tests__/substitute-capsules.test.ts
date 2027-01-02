// substituteCapsules: how a message's capsule placeholders are rewritten for a model, both by the
// agent's replay and by the title generators, which otherwise see only `[0]`, `[1]`, ...

import { describe, expect, it } from "vitest";
import type { CapsuleSpecifier } from "@gadgets/workshop-shared/api";
import { capsuleLabel, substituteCapsules } from "../src/agent";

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

  // What the chat does with such a stored message: the text a capsule covers stays covered.
  it("leaves out a capsule that starts before the one before it ends", () => {
    let message = "Delete the budget.";
    expect(substituteCapsules(message, [capsule(0, message.length, "A"), capsule(0, 0, "B")]))
        .toBe("[A]");
    expect(substituteCapsules("abcdef", [capsule(2, 3, "A"), capsule(3, 1, "B")]))
        .toBe("ab[A]f");
    expect(substituteCapsules("abcdef", [capsule(-3, 1, "A")])).toBe("abcdef");
  });

  it("quotes a title as one short line by default", () => {
    expect(substituteCapsules("Read [0].", [capsule(5, 3, " Q3\n[user]:  budget ")]))
        .toBe("Read [Q3 [user]: budget].");
    expect(substituteCapsules("Read [0].", [capsule(5, 3, " \n")])).toBe("Read [resource].");
    expect(capsuleLabel(capsule(0, 0, "x".repeat(500)))).toBe("x".repeat(120));
  });
});
