import { expect, test } from "vitest";
import { compareFiles as compareMeasured, displayable, type Files } from "../../src/workers/compare";
import { upload } from "../../src/workers/upload";
import { measureFile } from "../../src/workers/version-files";
import "./workerd-streams";

const JS = "application/javascript+module";
const file = (name: string, text: string | Uint8Array, type = JS) => ({
  name,
  type,
  bytes: typeof text === "string" ? new TextEncoder().encode(text) : text,
});

type TestFile = ReturnType<typeof file>;
const measure = async (files: TestFile[]): Promise<Files> => ({
  measured: await Promise.all(
    files.map(async ({ name, type, bytes }) => {
      const { write, end } = measureFile();
      if (bytes.length) await write(bytes);
      return { name, type, ...(await end()) };
    }),
  ),
  read: async (names) =>
    new Map(files.filter(({ name }) => names.has(name)).map(({ name, bytes }) => [name, bytes])),
});
const compareFiles = async (files: TestFile[], live: TestFile[], main?: string) =>
  compareMeasured(await measure(files), await measure(live), main);

test("says what happened to every file, and shows only the lines around a change", async () => {
  const lines = Array.from({ length: 1000 }, (_, i) => `line ${i}`);
  const changes = await compareFiles(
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

test("a lost newline at the end of a file is a change", async () => {
  const [change] = await compareFiles([file("a.js", "x")], [file("a.js", "x\n")]);
  expect(change!.diff).toBe("@@ -1 +1 @@\n-x\n+x\n\\ No newline at end of file");
});

test.each([
  ["bytes", "x".repeat(5 * 1024 * 1024)],
  ["lines", "\n".repeat(150_000)],
])("a file with too many %s is named, not compared", async (_, text) => {
  const changes = await compareFiles(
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

test("many files that each fit are not all compared", async () => {
  const files = Array.from({ length: 5 }, (_, i) => file(`${i}.js`, "x".repeat(1024 * 1024)));
  const skipped = (await compareFiles(files, [])).filter(({ notes }) => notes.join().startsWith("not compared"));
  expect(skipped.map(({ name }) => name)).toEqual(["4.js"]);
});

test("a removed file is counted without comparing it, whatever its size", async () => {
  expect(await compareFiles([], [file("gone.js", "\n".repeat(1_000_000))])).toEqual([
    { name: "gone.js", status: "removed", lines: { added: 0, removed: 1_000_000 }, notes: [] },
  ]);
});

const kilobytes = (count: number) => "x".repeat(count * 1024);
const shown = async (files: TestFile[], main: string) =>
  (await compareFiles(files, [], main)).map(
    ({ name, notes, diff }): [string, string] => [name, diff ? "shown" : notes.join()],
  );

test("a large file does not keep the small ones after it from being compared", async () => {
  const files = [
    file("vendor.js", kilobytes(4095)),
    file("a.js", kilobytes(1)),
    file("main.js", kilobytes(2)),
  ];
  expect(await shown(files, "main.js")).toEqual([
    ["vendor.js", "not compared, as the other files used up what one preview can show"],
    ["a.js", "shown"],
    ["main.js", "shown"],
  ]);
});

test("many lines do not keep the small files after them from being compared either", async () => {
  const files = [file("vendor.js", "\n".repeat(99_999)), file("main.js", "a\nb\n")];
  expect((await shown(files, "main.js")).map(([, what]) => what)).toEqual([
    "not compared, as the other files used up what one preview can show",
    "shown",
  ]);
});

test("the file a Worker starts in is compared before smaller ones, unless it would crowd them out", async () => {
  const small = Array.from({ length: 30 }, (_, i) => file(`${i}.js`, kilobytes(130)));
  const first = new Map(await shown([...small, file("main.js", kilobytes(1500))], "main.js"));
  expect(first.get("main.js")).toBe("shown");
  const big = new Map(await shown([...small, file("main.js", kilobytes(3500))], "main.js"));
  expect(small.every(({ name }) => big.get(name) === "shown")).toBe(true);
  expect(big.get("main.js")).toContain("not compared");
});

test("a file too large for any preview is told apart from one there was no room left for", async () => {
  const files = [file("huge.js", kilobytes(5000)), file("a.js", kilobytes(2100)), file("b.js", kilobytes(2200))];
  expect(await shown(files, "a.js")).toEqual([
    ["huge.js", "too large to compare"],
    ["a.js", "shown"],
    ["b.js", "not compared, as the other files used up what one preview can show"],
  ]);
});

test("smaller files go first whatever order they were uploaded in", async () => {
  const files = [file("vendor.js", kilobytes(4000)), file("a.js", kilobytes(200)), file("main.js", kilobytes(1))];
  expect((await shown(files, "main.js")).map(([name, what]) => [name, what === "shown"])).toEqual([
    ["vendor.js", false],
    ["a.js", true],
    ["main.js", true],
  ]);
});

test("the preview of an upload makes room for the file its Worker starts in", async () => {
  const files = [
    ...Array.from({ length: 30 }, (_, i) => file(`${i}.js`, kilobytes(130))),
    file("main.js", kilobytes(1500)),
  ];
  const worker = { state: async () => ({ deployment: "none", live: [] }) };
  const compared = await upload.compare!(
    worker as never,
    { main_module: "main.js", bindings: [] },
    files.map(({ name, type, bytes }) => ({
      name,
      type,
      open: async () => new Blob([bytes]).stream(),
    })),
  );
  expect(compared).toMatchObject({
    files: expect.arrayContaining([expect.objectContaining({ name: "main.js", diff: expect.any(String) })]),
  });
});

const shownDiff = async (live: string, text: string) => {
  const files = await compareFiles([file("main.js", text)], [file("main.js", live)]);
  const shown = displayable({ state: "waiting", title: "", stale: false, files, settings: [], bindings: [] });
  return (shown as { files: { diff?: string }[] }).files[0]!.diff;
};

test.each([
  ["a carriage return", "\r", "\\u000d"],
  ["U+2028", "\u2028", "\\u2028"],
  ["U+2029", "\u2029", "\\u2029"],
])("code that %s puts after a comment is not shown as part of it", async (_, character, written) => {
  const code = `// safe${character}globalThis.ran = true;`;
  expect(new Function(`${code} return delete globalThis.ran;`)()).toBe(true);
  expect(await shownDiff("1;\n", `${code}\n`)).toContain(`\n+// safe${written}globalThis.ran = true;`);
});

test("only a carriage return with no line feed after it is written out", async () => {
  expect(await shownDiff("a\r\nb\r\n", "a\r\nc\r\n")).toBe("@@ -1,2 +1,2 @@\n a\r\n-b\r\n+c\r");
  expect(await shownDiff("a\n", "a\r")).toBe("@@ -1 +1 @@\n-a\n+a\\u000d\n\\ No newline at end of file");
  const settled = displayable({ state: "unavailable", reason: "x\r\ny\r" });
  expect(settled).toEqual({ state: "unavailable", reason: "x\r\ny\\u000d" });
});
