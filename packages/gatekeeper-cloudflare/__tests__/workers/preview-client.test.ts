/// <reference types="node" />
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, expect, test, vi } from "vitest";
import { MAX_DIFF_LINES, type ChangePreview } from "../../src/workers/compare";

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
  onclick = () => {};
  hidden = false;
  constructor(readonly tag: string) {}
  /** As in a browser, an element that leaves the page loses the focus. */
  static focused: FakeElement | undefined;
  focus() {
    FakeElement.focused = this;
  }
  append(...added: FakeElement[]) {
    // A browser runs out of stack at fewer arguments than Node does.
    if (added.length > 1_000) throw new RangeError("Maximum call stack size exceeded");
    for (const child of added) {
      if (child.tag !== "#fragment") this.children.push(child);
      else for (const inner of child.children) this.children.push(inner);
    }
  }
  replaceChildren(...added: FakeElement[]) {
    const { focused } = FakeElement;
    if (focused && this.all(focused.tag).includes(focused)) FakeElement.focused = undefined;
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

/** Opens the preview of one change, which answers these in turn, and returns the page it draws. */
async function draw(...previews: ChangePreview[]): Promise<FakeElement> {
  const body = new FakeElement("body");
  vi.stubGlobal("document", {
    head: new FakeElement("head"),
    body,
    createElement: (tag: string) => new FakeElement(tag),
    createDocumentFragment: () => new FakeElement("#fragment"),
  });
  await (await load()).default.main(
    { previewChange: async () => previews.shift() },
    { onNavigate: (show: (anchor: string) => Promise<boolean>) => show("change-1"), reportFocus() {} },
  );
  return body;
}

test.each([
  [false, "This change was not made"],
  [true, "This change may or may not have happened"],
])("a change that failed is never called decided (unknown: %s)", async (isUnknown, heading) => {
  const reason = "Cloudflare said no.";
  const body = await draw({ state: "failed", title: "Upload", reason, isUnknown });
  expect(body.all("h1").map((h) => h.textContent)).toEqual([heading]);
  const words = body.all("p").map((p) => p.textContent);
  expect(words).toEqual([reason, expect.stringContaining("stays open until you deny it")]);
  expect(words.join()).not.toMatch(/already approved/);
});

test("checking again keeps the focus on the button that asked for it", async () => {
  const waiting = (title: string): ChangePreview => ({
    state: "waiting", title, stale: false, files: [], settings: [], bindings: [],
  });
  const body = await draw(waiting("First"), waiting("Second"), { state: "settled" });
  const [button] = body.all("button");
  const refreshed = async () => {
    button!.focus();
    button!.onclick();
    // While it compares and after.
    expect(FakeElement.focused).toBe(button);
    await vi.waitFor(() => expect(body.all("h1")).toHaveLength(1));
    return body.all("h1")[0]!.textContent;
  };
  expect(button!.hidden).toBe(false);
  expect(await refreshed()).toBe("Second");
  expect(FakeElement.focused).toBe(button);
  expect(body.all("button")).toEqual([button]);
  expect(await refreshed()).toBe("No longer waiting for approval");
  expect(button!.hidden).toBe(true);
});

test("the longest diff the server returns is drawn in full", async () => {
  const file = {
    name: "index.js",
    status: "changed" as const,
    lines: { added: MAX_DIFF_LINES, removed: 0 },
    notes: [],
    diff: Array.from({ length: MAX_DIFF_LINES }, (_, i) => `+${i}`).join("\n"),
  };
  const body = await draw({
    state: "waiting", title: "Upload", stale: false, live: "v1", files: [file], settings: [], bindings: [],
  });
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
