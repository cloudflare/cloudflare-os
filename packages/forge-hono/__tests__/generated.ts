// Writes the operations the tests are typed by. Run it after changing the generator, and check the diff.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { generate, write } from "../generate/index.ts";

export const edge = () =>
  JSON.parse(readFileSync(new URL("edge.json", import.meta.url), "utf8")) as { [key: string]: any };
export const OPERATIONS = {
  getItem: "getItem",
  createItem: "createItem",
  patchItem: "patchItem",
  putFile: "putFile",
  getFile: "getFile",
  uploadItem: "uploadItem",
};
export const folder = fileURLToPath(new URL("generated", import.meta.url));
export const options = { operations: OPERATIONS, source: "edge.json" };
if (process.argv[1] === fileURLToPath(import.meta.url)) write(generate(edge(), options), folder);
