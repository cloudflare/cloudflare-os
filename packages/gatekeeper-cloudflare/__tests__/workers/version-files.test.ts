import { createHash } from "node:crypto";
import { expect, test } from "vitest";
import { measureFile, withoutContents } from "../../src/workers/version-files";
import { upload, stub, world } from "./gate-setup";
import "./workerd-streams";

const base64 = (text: string) => Buffer.from(text).toString("base64");

/** Reads a version that arrives in pieces of a size, giving its JSON and each file's contents. */
async function read(text: string, size: number, wanted: (i: number) => boolean = () => true) {
  const bytes = Buffer.from(text);
  const pieces = async function* () {
    for (let at = 0; at < bytes.length; at += size) yield bytes.subarray(at, at + size);
  };
  const files = new Map<number, string>();
  const json: unknown = await new Response(
    withoutContents(pieces(), (i) =>
      wanted(i)
        ? (piece) => void files.set(i, (files.get(i) ?? "") + Buffer.from(piece).toString("latin1"))
        : undefined,
    ),
  ).json();
  const text_ = (latin1: string) => Buffer.from(latin1, "latin1").toString();
  return { json, files: [...files].map(([i, file]) => [i, text_(file)] as const) };
}

const moduleOf = (text: string, i: number) => ({ name: `${i}.js`, content_base64: base64(text) });

test.each([1, 2, 3, 5, 7, 64, 1e6])("takes files out of pieces of %s bytes", async (size) => {
  const texts = ["a", "ab", "", "abc", "\u{feff}日本語 // \u{1f600}".repeat(9)];
  const version = {
    // A script chooses these, so they must not be taken for a file, or hide one.
    bindings: [
      { name: "a", json: { result: { modules: [{ content_base64: "not a file" }] } } },
      { name: '"content_base64":"', text: '\\"}]},{"modules":[{"content_base64":"x' },
    ],
    modules: texts.map(moduleOf),
    after: { modules: [{ content_base64: "nor this" }] },
  };
  const { json, files } = await read(JSON.stringify({ result: version, success: true }), size);
  const emptied = texts.map((_, i) => ({ name: `${i}.js`, content_base64: "" }));
  expect(json).toEqual({ result: { ...version, modules: emptied }, success: true });
  expect(files).toEqual([...texts.entries()].filter(([, text]) => text !== ""));
});

test.each([1, 4, 1e6])("reads spaced and escaped JSON in pieces of %s bytes", async (size) => {
  const file = "ÿþ?>ÿ???".repeat(3);
  expect(base64(file)).toContain("/");
  const content = base64(file).replaceAll("/", "\\/");
  const text = `{ "result" : { "modules" : [ { "content_base64" : "${content}" , "name" : "a" } ] } }`;
  const { json, files } = await read(text, size);
  expect(json).toEqual({ result: { modules: [{ content_base64: "", name: "a" }] } });
  expect(files).toEqual([[0, file]]);
});

test("a file that is not wanted is left out, and the others keep their places", async () => {
  const text = JSON.stringify({ result: { modules: ["a", "b", "c"].map(moduleOf) } });
  const { files } = await read(text, 5, (i) => i !== 1);
  expect(files).toEqual([
    [0, "a"],
    [2, "c"],
  ]);
});

test.each(["YWJ", "YW!j", "YQ==YWJj", "YW\\u004a", "YWJj="])(
  "contents that are not base64 fail: %s",
  async (content) => {
    const text = `{"result":{"modules":[{"content_base64":"${content}"}]}}`;
    for (const size of [1, 4, 1e6]) await expect(read(text, size)).rejects.toThrow();
  },
);

test.each([
  [Buffer.from(""), 0, true],
  [Buffer.from("a"), 1, true],
  [Buffer.from("a\n"), 1, true],
  [Buffer.from("a\n\nb"), 3, true],
  [Buffer.from("日本"), 1, true],
  [Buffer.from([0xff, 10, 1]), 2, false],
  // Cut short inside a character.
  [Buffer.from("日").subarray(0, 2), 1, false],
])("measures %j", async (bytes, lines, isText) => {
  const { write, end } = measureFile();
  for (const byte of bytes) await write(new Uint8Array([byte]));
  const digest = createHash("sha256").update(bytes).digest("hex");
  expect(await end()).toEqual({ size: bytes.length, lines, isText, digest });
});

test.each<[string, (files: object[]) => object[]]>([
  ["the same", (files) => files],
  ["another order of", (files) => files.toReversed()],
  ["fewer of", (files) => files.slice(1)],
  ["more of", (files) => [...files, { ...files[0], name: "new.js" }]],
  ["another type for one of", ([first, ...rest]) => [{ ...first, content_type: "text/plain" }, ...rest]],
])("a preview that reads %s the files the second time shows no file under another's name", async (how, second) => {
  const w = world();
  const type = "application/javascript+module";
  const modules = ["a", "b"].map((name) => ({ name: `${name}.js`, content_type: type, content_base64: base64(`old ${name}\n`) }));
  let reads = 0;
  w.respond = () => {
    if (!w.asked.at(-1)!.path.includes("include=modules")) return undefined;
    const listed = ++reads === 2 ? second(modules) : modules;
    return Response.json({ success: true, errors: [], messages: [], result: { id: "v0", number: 1, bindings: [], modules: listed } });
  };
  const { gate, ask } = w.start();
  await ask(upload("a.js", "b.js"));
  reads = 0;
  const preview = await gate.preview(stub(w.queue), w.queue.submitted[0]!.description.location!.anchor);
  expect(reads).toBe(2);
  if (how !== "the same") return expect(preview).toEqual({ state: "unavailable", reason: expect.stringContaining("could not be read") });
  expect(preview).toMatchObject({
    files: ["a", "b"].map((name) => ({ name: `${name}.js`, diff: expect.stringContaining(`-old ${name}`) })),
  });
});

test("a Worker with more live code than an answer may hold can be updated", async () => {
  const w = world();
  const type = "application/javascript+module";
  const vendor = `${"x".repeat(99)}\n`.repeat(120_000);
  const modules = [
    { name: "vendor.js", content_type: type, content_base64: base64(vendor) },
    { name: "a.js", content_type: type, content_base64: base64("old\n") },
    { name: "gone.js", content_type: type, content_base64: base64("bye\n") },
  ];
  w.respond = () =>
    w.asked.at(-1)!.path.includes("include=modules")
      ? Response.json({
          success: true,
          errors: [],
          messages: [],
          result: { id: "v0", number: 1, bindings: [], modules },
        })
      : undefined;
  const { gate, ask } = w.start();
  await ask(upload("a.js"));
  const { description } = w.queue.submitted[0]!;
  expect(description.fields).toContainEqual(
    expect.objectContaining({
      label: "Files removed: live now, and not in the new version",
      items: ["vendor.js", "gone.js"],
    }),
  );
  const preview = await gate.preview(stub(w.queue), description.location!.anchor);
  expect(preview).toMatchObject({
    state: "waiting",
    files: [
      { name: "a.js", status: "changed", diff: expect.stringContaining("-old") },
      { name: "vendor.js", status: "removed", lines: { added: 0, removed: 120_000 } },
      { name: "gone.js", status: "removed", lines: { added: 0, removed: 1 } },
    ],
  });
});
