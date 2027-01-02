import { expect, test } from "vitest";
import { uploadedFiles } from "../../src/workers/form";

const read = (bytes: number[]) =>
  uploadedFiles({ "a.txt": new File([new Uint8Array(bytes)], "a.txt", { type: "text/plain" }) });

test("a file reads back byte for byte", async () => {
  // A byte order mark, a CRLF and a two-byte character are the ones a decoder may change.
  const bytes = [0xef, 0xbb, 0xbf, 0x0d, 0x0a, 0xc3, 0xa9];
  const files = await read(bytes);
  if ("refuse" in files) throw new Error(files.refuse);
  expect(files).toMatchObject([{ name: "a.txt", type: "text/plain" }]);
  expect(new Uint8Array(await files[0]!.part.arrayBuffer())).toEqual(new Uint8Array(bytes));
});

test("a file the approval card could not show exactly is refused", async () => {
  expect(await read([0xff, 0xfe])).toEqual({ refuse: expect.stringContaining("not UTF-8") });
});

test("a form holds only so many files", async () => {
  const some = (count: number) =>
    Object.fromEntries(
      Array.from({ length: count }, (_, i) => `${i}.txt`).map((name) => [
        name,
        new File(["x"], name, { type: "text/plain" }),
      ]),
    );
  expect(await uploadedFiles(some(200))).toHaveLength(200);
  expect(await uploadedFiles(some(201))).toEqual({
    refuse: expect.stringContaining("at most 200 files"),
  });
});

test.each(["../a.js", "/a.js", "a//b.js", "a b.js", 'a".js'])(
  "a file cannot be named %s",
  async (name) => {
    const file = new File(["x"], name, { type: "text/plain" });
    expect(await uploadedFiles({ [name]: file })).toEqual({
      refuse: expect.stringContaining(`"${name}" has a name that cannot be uploaded`),
    });
  },
);

test("two files cannot share a name, even where the document takes a list", async () => {
  const file = new File(["x"], "files", { type: "text/plain" });
  expect(await uploadedFiles({ files: [file, file] })).toEqual({
    refuse: expect.stringContaining("more than once"),
  });
});
