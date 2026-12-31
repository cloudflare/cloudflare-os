import { expect, test } from "vitest";
import { compareFiles } from "../../src/workers/compare";

const JS = "application/javascript+module";
const file = (name: string, text: string | Uint8Array, type = JS) => ({
  name,
  type,
  bytes: typeof text === "string" ? new TextEncoder().encode(text) : text,
});

test("says what happened to every file, and shows only the lines around a change", () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
  const changes = compareFiles(
    [
      file("main.js", [...lines, "added", ""].join("\n")),
      file("same.js", "same\n"),
      file("new.js", "a\nb\n"),
      file("typed.js", "same\n", "text/plain"),
      file("data.js", "text\n"),
      file("empty.js", ""),
    ],
    [
      file("main.js", [...lines, ""].join("\n")),
      file("same.js", "same\n"),
      file("typed.js", "same\n"),
      file("data.js", new Uint8Array([0xff, 0xfe])),
      file("old.js", "a\nb\nc\n"),
      file("old.wasm", new Uint8Array([0, 0xff])),
    ],
  );
  expect(changes).toEqual([
    {
      name: "main.js",
      status: "changed",
      lines: { added: 1, removed: 0 },
      notes: [],
      diff: "@@ -998,3 +998,4 @@\n line 997\n line 998\n line 999\n+added",
    },
    { name: "same.js", status: "unchanged", notes: [] },
    { name: "new.js", status: "new", lines: { added: 2, removed: 0 }, notes: [], diff: "@@ -0,0 +1,2 @@\n+a\n+b" },
    { name: "typed.js", status: "changed", notes: [`type changed from ${JS} to text/plain`] },
    {
      name: "data.js",
      status: "changed",
      lines: { added: 1, removed: 0 },
      notes: ["replaces a file that is not text"],
      diff: "@@ -0,0 +1 @@\n+text",
    },
    { name: "empty.js", status: "new", lines: { added: 0, removed: 0 }, notes: ["empty"] },
    { name: "old.js", status: "removed", lines: { added: 0, removed: 3 }, notes: [] },
    { name: "old.wasm", status: "removed", notes: ["2 bytes, not text"] },
  ]);
});

test("a lost newline at the end of a file is a change", () => {
  const [change] = compareFiles([file("a.js", "x")], [file("a.js", "x\n")]);
  expect(change!.diff).toBe("@@ -1 +1 @@\n-x\n+x\n\\ No newline at end of file");
});

test.each([
  ["bytes", "x".repeat(5 * 1024 * 1024)],
  ["lines", "\n".repeat(150_000)],
])("a file with too many %s is named, not compared", (_, text) => {
  const changes = compareFiles(
    [file("big.js", text), file("new.js", text), file("same.js", text), file("small.js", "b\n")],
    [file("big.js", `${text}old\n`), file("same.js", text), file("small.js", "a\n"), file("gone.js", "a\nb")],
  );
  expect(changes.map(({ name, status, notes, diff }) => [name, status, notes.join(), Boolean(diff)])).toEqual([
    ["big.js", "changed", "too large to compare", false],
    ["new.js", "new", "too large to compare", false],
    ["same.js", "unchanged", "", false],
    ["small.js", "changed", "", true],
    ["gone.js", "removed", "", false],
  ]);
});

test("many files that each fit are not all compared", () => {
  const files = Array.from({ length: 5 }, (_, i) => file(`${i}.js`, "x".repeat(1024 * 1024)));
  const skipped = compareFiles(files, []).filter(({ notes }) => notes.includes("too large to compare"));
  expect(skipped.map(({ name }) => name)).toEqual(["4.js"]);
});

test("a removed file is counted without comparing it, whatever its size", () => {
  expect(compareFiles([], [file("gone.js", "\n".repeat(1_000_000))])).toEqual([
    { name: "gone.js", status: "removed", lines: { added: 0, removed: 1_000_000 }, notes: [] },
  ]);
});
