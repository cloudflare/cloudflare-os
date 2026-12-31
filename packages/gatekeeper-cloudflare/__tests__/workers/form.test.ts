import { expect, test } from "vitest";
import { readForm } from "../../src/workers/form";

const read = async (bytes: number[]) => {
  const form = new FormData();
  form.set("metadata", "{}");
  form.set("a.txt", new File([new Uint8Array(bytes)], "a.txt", { type: "text/plain" }));
  const request = new Response(form);
  const contentType = request.headers.get("content-type")!;
  return readForm(await request.arrayBuffer(), contentType, "metadata");
};

test("a file reads back byte for byte", async () => {
  // A byte order mark, a CRLF and a two-byte character are the ones a decoder may change.
  const bytes = [0xef, 0xbb, 0xbf, 0x0d, 0x0a, 0xc3, 0xa9];
  expect(await read(bytes)).toEqual({
    json: "{}",
    files: [{ name: "a.txt", type: "text/plain", bytes: new Uint8Array(bytes) }],
  });
});

test("a file the approval card could not show exactly is refused", async () => {
  expect(await read([0xff, 0xfe])).toEqual({ refuse: expect.stringContaining("not UTF-8") });
});

test("a form holds only so many files", async () => {
  const form = new FormData();
  form.set("metadata", "{}");
  const add = (i: number) => form.set(`${i}.txt`, new File(["x"], `${i}.txt`, { type: "text/plain" }));
  const send = async () => {
    const request = new Response(form);
    return readForm(
      await request.clone().arrayBuffer(),
      request.headers.get("content-type")!,
      "metadata",
    );
  };
  for (let i = 0; i < 200; i++) add(i);
  expect(await send()).toHaveProperty("files.length", 200);
  add(200);
  expect(await send()).toEqual({ refuse: expect.stringContaining("at most 200 files") });
});
