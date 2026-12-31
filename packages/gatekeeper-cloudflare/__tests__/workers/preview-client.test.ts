/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { MAX_DIFF_LINES } from "../../src/workers/compare";

afterEach(() => vi.unstubAllGlobals());

const CODE = readFileSync(
  fileURLToPath(new URL("../../src/workers/preview/client.txt", import.meta.url).href),
  "utf8",
);

const load = () => import(/* @vite-ignore */ `data:text/javascript,${encodeURIComponent(CODE)}`);

/** As much of an element as the preview uses. Like a page's, a fragment is replaced by what it holds. */
class FakeElement {
  children: FakeElement[] = [];
  className = "";
  textContent = "";
  constructor(readonly tag: string) {}
  append(...added: FakeElement[]) {
    // A browser runs out of stack at fewer arguments than Node does.
    if (added.length > 1_000) throw new RangeError("Maximum call stack size exceeded");
    for (const child of added) {
      if (child.tag !== "#fragment") this.children.push(child);
      else for (const inner of child.children) this.children.push(inner);
    }
  }
  replaceChildren(...added: FakeElement[]) {
    this.children = [];
    this.append(...added);
  }
  all(tag: string): FakeElement[] {
    return this.children.flatMap((child) => [...(child.tag === tag ? [child] : []), ...child.all(tag)]);
  }
  querySelector = (tag: string) => this.all(tag)[0] ?? null;
  setAttribute() {}
  addEventListener(_: string, listener: () => void) {
    this.toggle = listener;
  }
  toggle = () => {};
  open = false;
}

test("the longest diff the server returns is drawn in full", async () => {
  const body = new FakeElement("body");
  vi.stubGlobal("document", {
    head: new FakeElement("head"),
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement("#fragment"),
  });
  const file = {
    name: "index.js",
    status: "changed",
    lines: { added: MAX_DIFF_LINES, removed: 0 },
    notes: [],
    diff: Array.from({ length: MAX_DIFF_LINES }, (_, i) => `+${i}`).join("\n"),
  };
  const preview = { state: "waiting", title: "Upload", live: "v1", files: [file], settings: [], bindings: [] };
  await (await load()).default.main(
    { previewChange: async () => preview },
    { onNavigate: (show: (anchor: string) => Promise<boolean>) => show("change-1"), reportFocus() {} },
  );
  const [details] = body.all("details");
  // As when the reader opens the file: one this long starts closed.
  details!.open = true;
  details!.toggle();
  const lines = details!.querySelector("pre")!.all("span");
  expect(lines).toHaveLength(MAX_DIFF_LINES);
  expect(lines.at(-1)).toMatchObject({ className: "added", textContent: `+${MAX_DIFF_LINES - 1}` });
});

test("the preview's code loads by itself, as the page that runs it needs", async () => {
  // The page has no network, and a release cannot hold a character above U+00FF.
  expect(CODE).not.toMatch(/\bimport\b|https?:|\binnerHTML\b/);
  expect([...CODE].filter((character) => character > "~")).toEqual([]);
  const client = await load();
  expect(client.default.main).toBeTypeOf("function");
});
